/**
 * Undo for tasks that edit a folder in place, git repository or not. Each turn is kept as two trees (before and
 * after) in a git store of the bot's own, so the folder's `.git`, index, stash and branches are never touched.
 * Undo changes only files that still are as the turn left them; anything edited since stays and is listed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPanelCustomId, truncate, type DiscordMessagePayload } from '../discord/cards.ts';
import type { PanelActionEvent, PanelActionOutcome } from '../discord/gateway.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { AssistantStore } from '../store/sqlite-store.ts';
import { gitOk, isSensitive, lines } from './worktree-diff.ts';

const KEEP_TURNS = 20;
const MAX_FILES = 20_000;
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Rebuilt by tools; a folder without its own .gitignore would otherwise be copied with all of them. */
const EXCLUDE = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.cache/', '.git-*/', '.worktrees/', '.DS_Store'];

export interface Snapshot {
  dir: string;
  tree: string;
  /** Files left out because they are secret or too big. */
  skipped: number;
}

interface TurnRecord {
  id: string;
  dir: string;
  before: string;
  after: string;
  files: number;
  skipped: number;
  status: 'done' | 'undone';
  /** The task that made the edit; /improve looks at what was undone. */
  taskId?: string;
  kept?: string[];
}

export interface CheckpointDeps {
  store: AssistantStore;
  /** Where the git stores live; must be outside every project. */
  root: string;
  withLock: <T>(dir: string, fn: () => Promise<T>) => Promise<T>;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

const key = (id: string) => `checkpoint:${id}`;
const literal = { GIT_LITERAL_PATHSPECS: '1' };

export function buildCheckpointCard(rec: TurnRecord): DiscordMessagePayload {
  const undone = rec.status === 'undone';
  const kept = rec.kept ?? [];
  return {
    content: '',
    embeds: [{
      title: undone ? '↩️ Đã hoàn tác lượt này' : `💾 Lượt này sửa ${rec.files} file ngay trong thư mục gốc`,
      description: truncate([
        `\`${path.basename(rec.dir)}\``,
        ...(kept.length > 0
          ? [`Giữ nguyên ${kept.length} file đã đổi sau đó:`, ...kept.slice(0, 10).map((f) => `• \`${redactSecrets(f)}\``)]
          : []),
        ...(rec.skipped > 0 ? [`Không gồm ${rec.skipped} file nhạy cảm hoặc quá lớn.`] : []),
      ].join('\n'), 2000),
      color: undone ? 0x95a5a6 : 0x5865f2,
      fields: [],
      footer: { text: 'File bạn sửa sau lượt này luôn được giữ. Không gồm file bị .gitignore và repo git nằm bên trong.' },
      timestamp: new Date().toISOString(),
    }],
    components: [{
      type: 1,
      components: [
        undone
          ? { type: 2, style: 2, label: '↪ Làm lại', custom_id: buildPanelCustomId('checkpoint', 'redo', rec.id) }
          : { type: 2, style: 2, label: '↩ Hoàn tác', custom_id: buildPanelCustomId('checkpoint', 'undo', rec.id) },
      ],
    }],
  };
}

export class Checkpoints {
  private readonly deps: CheckpointDeps;

  constructor(deps: CheckpointDeps) {
    this.deps = deps;
  }

  /** The folder as it is now; null when it is too big to copy on every turn. */
  async snapshot(workdir: string): Promise<Snapshot | null> {
    const dir = fs.realpathSync(workdir);
    const listed = lines(await this.git(dir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']));
    // A trailing slash is a git repository of its own; git cannot store its files here.
    const all = [...new Set(listed)].filter((f) => !f.endsWith('/'));
    if (all.length > MAX_FILES) return this.tooBig(dir, `${all.length} files`);
    let total = 0;
    let skipped = 0;
    const leftOut: string[] = [];
    const files = all.filter((file) => {
      const stat = fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false });
      // Gone since the last turn: still listed, so that the index drops it.
      if (!stat) return true;
      if (stat.isDirectory() || stat.size > MAX_FILE_BYTES || isSensitive(file)) {
        if (!stat.isDirectory()) skipped += 1;
        leftOut.push(file);
        return false;
      }
      total += stat.size;
      return true;
    });
    if (total > MAX_TOTAL_BYTES) return this.tooBig(dir, `${Math.round(total / 1024 / 1024)} MB`);
    // An older copy in the index would make a file that changed since look untouched.
    if (leftOut.length > 0) {
      await this.withList(leftOut, (list) => this.git(dir, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', ...list], literal));
    }
    if (files.length > 0) await this.withList(files, (list) => this.git(dir, ['add', '-A', ...list], literal));
    return { dir, tree: (await this.git(dir, ['write-tree'])).trim(), skipped };
  }

  /** Compares with the state before the turn and returns the card to post; null when nothing changed. */
  async finish(before: Snapshot, taskId: string): Promise<DiscordMessagePayload | null> {
    const after = await this.snapshot(before.dir);
    if (!after || after.tree === before.tree) return null;
    const files = (await this.changed(before.dir, before.tree, after.tree)).length;
    const rec: TurnRecord = {
      id: `cp_${crypto.randomBytes(6).toString('hex')}`,
      dir: before.dir, before: before.tree, after: after.tree, files, skipped: after.skipped, status: 'done', taskId,
    };
    // Refs keep the trees from being collected; the time sorts them.
    const ref = `refs/turns/${String(Date.now()).padStart(15, '0')}-${rec.id}`;
    await this.git(rec.dir, ['update-ref', `${ref}/before`, rec.before]);
    await this.git(rec.dir, ['update-ref', `${ref}/after`, rec.after]);
    this.deps.store.setDaemonState(key(rec.id), JSON.stringify(rec));
    this.deps.onLog?.('info', 'checkpoint_saved', `Task ${taskId}: ${files} file(s) can be undone (${rec.id}).`);
    await this.prune(rec.dir);
    return buildCheckpointCard(rec);
  }

  async decide(event: Pick<PanelActionEvent, 'action' | 'target'>): Promise<PanelActionOutcome> {
    const raw = event.target ? this.deps.store.getDaemonState(key(event.target)) : null;
    if (!raw) return { accepted: false, message: `Mốc này đã bị dọn (chỉ giữ ${KEEP_TURNS} lượt gần nhất mỗi thư mục).` };
    if (event.action !== 'undo' && event.action !== 'redo') {
      return { accepted: false, message: `Hành động không hợp lệ: ${event.action}` };
    }
    const { dir } = JSON.parse(raw) as TurnRecord;
    const undo = event.action === 'undo';
    try {
      return await this.deps.withLock(dir, async () => {
        // Read again under the lock: a second click must see what the first one did.
        const rec = JSON.parse(this.deps.store.getDaemonState(key(event.target!)) ?? raw) as TurnRecord;
        if ((rec.status === 'undone') !== undo) {
          const kept = await this.move(rec.dir, undo ? rec.after : rec.before, undo ? rec.before : rec.after);
          rec.status = undo ? 'undone' : 'done';
          rec.kept = kept;
          this.deps.store.setDaemonState(key(rec.id), JSON.stringify(rec));
          this.deps.onLog?.('info', `checkpoint_${event.action}`, `${rec.id}: ${rec.files - kept.length} file(s) restored, ${kept.length} kept.`);
        }
        return { accepted: true, updatedCard: buildCheckpointCard(rec) };
      });
    } catch (err) {
      return { accepted: false, message: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500) };
    }
  }

  /** Takes every file that is still as in `from` to its state in `to`; returns the files left alone. */
  private async move(dir: string, from: string, to: string): Promise<string[]> {
    const now = await this.snapshot(dir);
    if (!now) throw new Error('Thư mục đã quá lớn để hoàn tác an toàn.');
    const wanted = await this.changed(dir, from, to);
    const edited = new Set(await this.changed(dir, from, now.tree));
    const safe = wanted.filter((f) => !edited.has(f));
    const exists = new Set(lines(await this.git(dir, ['ls-tree', '-r', '--name-only', '-z', to])));
    for (const file of safe.filter((f) => !exists.has(f))) {
      fs.rmSync(path.join(dir, file), { force: true });
      for (let parent = path.dirname(file); parent !== '.'; parent = path.dirname(parent)) {
        try {
          fs.rmdirSync(path.join(dir, parent));
        } catch {
          break; // Not empty.
        }
      }
    }
    const restore = safe.filter((f) => exists.has(f));
    if (restore.length > 0) await this.withList(restore, (list) => this.git(dir, ['checkout', to, ...list], literal));
    const differs = new Set(await this.changed(dir, to, now.tree));
    return wanted.filter((f) => edited.has(f) && differs.has(f));
  }

  private async changed(dir: string, a: string, b: string): Promise<string[]> {
    return lines(await this.git(dir, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', a, b]));
  }

  private tooBig(dir: string, size: string): null {
    this.deps.onLog?.('info', 'checkpoint_skipped', `${path.basename(dir)} is too big to snapshot (${size}); its turns cannot be undone.`);
    return null;
  }

  private async withList(files: readonly string[], use: (args: string[]) => Promise<unknown>): Promise<void> {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-checkpoint-'));
    try {
      const list = path.join(tmp, 'files');
      fs.writeFileSync(list, files.join('\0'));
      await use([`--pathspec-from-file=${list}`, '--pathspec-file-nul']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  private async prune(dir: string): Promise<void> {
    const refs = (await this.git(dir, ['for-each-ref', '--sort=refname', '--format=%(refname)', 'refs/turns']))
      .split('\n').filter((r) => r.endsWith('/after')).map((r) => r.slice(0, -'/after'.length));
    const old = refs.slice(0, -KEEP_TURNS);
    for (const ref of old) {
      await this.git(dir, ['update-ref', '-d', `${ref}/before`]);
      await this.git(dir, ['update-ref', '-d', `${ref}/after`]);
      this.deps.store.deleteDaemonState(key(ref.slice(ref.indexOf('-') + 1)));
    }
    if (old.length > 0) await this.git(dir, ['gc', '--auto', '--quiet']);
  }

  /** Git on the bot's own store for this folder, created on first use. */
  private async git(dir: string, args: string[], env: Record<string, string> = {}): Promise<string> {
    const gitDir = path.join(this.deps.root, `${crypto.createHash('sha256').update(dir).digest('hex').slice(0, 24)}.git`);
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
      fs.mkdirSync(gitDir, { recursive: true, mode: 0o700 });
      await gitOk(gitDir, ['init', '-q', '--bare', '.']);
      fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
      fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), `${EXCLUDE.join('\n')}\n`);
      // Bytes go in and out unchanged: no line-ending conversion, no LFS or other filters.
      fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n');
    }
    return gitOk(dir, [
      '-c', 'core.autocrlf=false', '-c', 'core.bare=false', '-c', 'gc.pruneExpire=1.hour.ago', '-c', 'gc.autoDetach=false', '-c', 'advice.addEmbeddedRepo=false', ...args,
    ], { GIT_DIR: gitDir, GIT_WORK_TREE: dir, ...env });
  }
}

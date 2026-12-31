/**
 * Small web server for the phone: review a worktree diff, comment on lines, and receive GitHub
 * webhooks. Links carry an HMAC that changes on every daemon start.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { redactSecrets } from '../policy/redact.ts';
import type { WorktreeRecord } from '../store/sqlite-store.ts';
import { vscodeUri } from './editor-link.ts';
import type { RepoChange } from './repo-changes.ts';
import { PublishGate, type GateReport, type PublishOutcome } from './quality-gate.ts';
import { readWorktreeDiff } from './worktree-diff.ts';

export interface ReviewComment {
  file: string;
  line: string;
  text: string;
}

export interface GithubTaskRequest {
  projectName: string;
  repo: string;
  number: number;
  title: string;
  body: string;
}

export interface ReviewServerOptions {
  host: string;
  port: number;
  /** Public base URL used in Discord links (Tailscale/LAN name). */
  baseUrl?: string;
  /** Expose the Merge and PR buttons. Anyone holding a link can press them. */
  allowPublish?: boolean;
  /** `local` or an SSH host for the "Open in VS Code" link. */
  vscodeHost?: string;
  /** Runs Merge/PR exclusively; throws while a task is using the same thread or checkout. */
  withPublishLock?: (wt: WorktreeRecord, publish: () => Promise<PublishOutcome>) => Promise<PublishOutcome>;
  /** Time for the repository's own tests before Merge or PR; 0 runs none and only looks at the diff. */
  publishCheckMs?: number;
  /** The checks ran for this commit, whether or not it was published. */
  onChecked?: (wt: WorktreeRecord, report: GateReport) => void | Promise<void>;
  getWorktree: (id: string) => WorktreeRecord | null;
  listSiblings: (wt: WorktreeRecord) => WorktreeRecord[];
  onComments: (wt: WorktreeRecord, comments: ReviewComment[]) => string | Promise<string>;
  /** The PR button opened or updated this pull request. */
  onPullRequest?: (wt: WorktreeRecord, prNumber: number) => void;
  github?: {
    secret: string;
    /** `owner/repo` -> bound project name. */
    repos: ReadonlyMap<string, string>;
    label: string;
    onTask: (request: GithubTaskRequest) => string;
    /** Failed CI and PR comments; returns null when the event is something else. */
    onFeedback?: (projectName: string, event: string, body: Record<string, any>) => string | null;
  };
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderDiffRows(diff: string): string {
  let file = '';
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const rows: string[] = [];
  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) {
      file = text.slice(text.lastIndexOf(' b/') + 3);
      inHunk = false;
      rows.push(`<h3>${escapeHtml(file)}</h3>`);
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      rows.push(`<pre class="h">${escapeHtml(text)}</pre>`);
      continue;
    }
    if (!inHunk || text === '' || text.startsWith('\\')) continue;
    const kind = text[0] === '+' ? 'a' : text[0] === '-' ? 'd' : '';
    const line = kind === 'd' ? `-${oldNo}` : String(newNo);
    if (kind !== 'a') oldNo += 1;
    if (kind !== 'd') newNo += 1;
    rows.push(`<pre class="l ${kind}" data-f="${escapeHtml(file)}" data-n="${line}">${escapeHtml(text) || ' '}</pre>`);
  }
  return rows.join('\n');
}

const PAGE_SCRIPT = `
const notes = [];
const out = document.getElementById('out');
document.querySelectorAll('pre.l').forEach((el) => el.addEventListener('click', () => {
  const text = prompt('Comment ' + el.dataset.f + ':' + el.dataset.n);
  if (!text) return;
  notes.push({ file: el.dataset.f, line: el.dataset.n, text });
  el.classList.add('c');
  el.title = text;
  document.getElementById('count').textContent = notes.length;
}));
async function post(action, body) {
  out.textContent = action === 'comment' ? '...' : 'Đang chạy test, có thể mất vài phút...';
  const res = await fetch(location.pathname + '/' + action, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-review': '1' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  out.textContent = data.message;
  if (data.canForce && confirm(data.message + '\\n\\nVẫn tiếp tục?')) return post(action, { force: true });
  return res.ok;
}
document.getElementById('send').onclick = async () => {
  if (notes.length && await post('comment', { comments: notes })) notes.length = 0;
};
for (const id of ['pr', 'merge']) {
  const button = document.getElementById(id);
  if (button) button.onclick = () => confirm(button.textContent + '?') && post(id, {});
}
`;

const MAX_CHANGE_PAGES = 50;

export class ReviewServer {
  private readonly options: ReviewServerOptions;
  private readonly key = crypto.randomBytes(32);
  /** Read-only pages for changes outside a worktree; like the links, they last until a restart. */
  private readonly changes = new Map<string, RepoChange>();
  private readonly gate: PublishGate;
  private server: http.Server | null = null;
  private port = 0;

  constructor(options: ReviewServerOptions) {
    this.options = options;
    this.gate = new PublishGate(options.publishCheckMs ?? 0);
  }

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        const message = redactSecrets(err instanceof Error ? err.message : String(err));
        this.options.onLog?.('warn', 'review_request_failed', message);
        this.send(res, 400, { message });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, this.options.host, resolve);
    });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  linkFor(worktreeId: string): string {
    const base = (this.options.baseUrl || `http://${this.options.host}:${this.port}`).replace(/\/+$/, '');
    return `${base}/r/${encodeURIComponent(worktreeId)}/${this.sign(worktreeId)}`;
  }

  linkForChange(change: RepoChange): string {
    const id = `repo_${crypto.randomBytes(6).toString('hex')}`;
    this.changes.set(id, change);
    if (this.changes.size > MAX_CHANGE_PAGES) this.changes.delete(this.changes.keys().next().value!);
    return this.linkFor(id);
  }

  private sign(id: string): string {
    return crypto.createHmac('sha256', this.key).update(id).digest('hex').slice(0, 32);
  }

  private send(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
    if (res.writableEnded) return;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async readBody(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 512_000) throw new Error('Payload too large.');
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = (req.url ?? '').split('?')[0];
    if (url === '/github' && req.method === 'POST') {
      await this.handleGithub(req, res);
      return;
    }
    const match = /^\/r\/([^/]+)\/([0-9a-f]{32})(?:\/(comment|pr|merge))?$/.exec(url);
    const id = match ? decodeURIComponent(match[1]) : '';
    const valid = match && crypto.timingSafeEqual(Buffer.from(match[2]), Buffer.from(this.sign(id)));
    const change = valid ? this.changes.get(id) : undefined;
    if (change) {
      if (req.method === 'GET' && !match![3]) this.sendPage(res, change.name, this.renderDiff(change));
      else this.send(res, 405, { message: 'Read-only page.' });
      return;
    }
    const wt = valid ? this.options.getWorktree(id) : null;
    if (!match || !wt || wt.status !== 'active') {
      this.send(res, 404, { message: 'Link expired or worktree removed.' });
      return;
    }
    const action = match[3];
    if (req.method === 'GET' && !action) {
      await this.renderPage(res, wt);
      return;
    }
    // The custom header forces a CORS preflight, so other sites cannot post on the user's behalf.
    if (req.method !== 'POST' || !action || req.headers['x-review'] !== '1') {
      this.send(res, 405, { message: 'Not allowed.' });
      return;
    }
    const body = JSON.parse((await this.readBody(req)).toString('utf8') || '{}') as { comments?: unknown; force?: unknown };
    if (action === 'comment') {
      const comments = (Array.isArray(body.comments) ? body.comments : [])
        .slice(0, 50)
        .map((c: Partial<ReviewComment>) => ({
          file: String(c.file ?? '').slice(0, 300),
          line: String(c.line ?? '').slice(0, 12),
          text: String(c.text ?? '').trim().slice(0, 1000),
        }))
        .filter((c) => c.text);
      if (comments.length === 0) throw new Error('No comments to send.');
      this.send(res, 200, { message: await this.options.onComments(wt, comments) });
      return;
    }
    if (!this.options.allowPublish) {
      this.send(res, 403, { message: 'Publishing is disabled (THE_ASSISTANT_REVIEW_ALLOW_PUBLISH).' });
      return;
    }
    const publish = () => this.gate.publish(wt, action as 'merge' | 'pr', body.force === true);
    const outcome = this.options.withPublishLock ? await this.options.withPublishLock(wt, publish) : await publish();
    const { message } = outcome;
    if (outcome.report) {
      await Promise.resolve(this.options.onChecked?.(wt, outcome.report)).catch((err) =>
        this.options.onLog?.('warn', 'review_checked_failed', redactSecrets(String(err))));
    }
    if (!outcome.done) {
      this.options.onLog?.('info', `review_${action}_held`, `${action} for worktree ${wt.id} stopped by its checks`);
      this.send(res, 409, { message, canForce: outcome.canForce === true });
      return;
    }
    const prNumber = action === 'pr' ? Number(/\/pull\/(\d+)/.exec(message)?.[1]) : 0;
    if (prNumber) this.options.onPullRequest?.(wt, prNumber);
    this.options.onLog?.('info', `review_${action}`, `${action} for worktree ${wt.id}`);
    this.send(res, 200, { message });
  }

  private async renderPage(res: http.ServerResponse, wt: WorktreeRecord): Promise<void> {
    const { diff, hidden } = await readWorktreeDiff(wt);
    const siblings = this.options.listSiblings(wt)
      .map((s) => `<a href="${escapeHtml(this.linkFor(s.id))}">${escapeHtml(s.harness ?? s.branchName)}</a>`)
      .join(' · ');
    const publish = this.options.allowPublish
      ? '<button id="pr">Tạo PR</button> <button id="merge">Merge</button>'
      : '';
    const editor = vscodeUri(wt.worktreePath, this.options.vscodeHost);
    this.sendPage(res, wt.branchName, `${editor ? `<p><a href="${escapeHtml(editor)}">Mở trong VS Code</a></p>` : ''}
${siblings ? `<p>So sánh: ${siblings}</p>` : ''}
${this.renderDiff({ diff, hidden })}
<footer><button id="send">Gửi comment (<span id="count">0</span>)</button> ${publish}<div id="out">Chạm vào dòng để comment.</div></footer>`, PAGE_SCRIPT);
  }

  private renderDiff({ diff, hidden }: { diff: string; hidden: string[] }): string {
    return `${hidden.length ? `<p>Ẩn ${hidden.length} file nhạy cảm.</p>` : ''}
${renderDiffRows(diff) || '<p>Không có thay đổi.</p>'}`;
  }

  private sendPage(res: http.ServerResponse, title: string, body: string, script = ''): void {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'`,
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    });
    res.end(`<!doctype html><html lang="vi"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style nonce="${nonce}">body{font:14px system-ui;margin:0 8px 90px;background:#111;color:#ddd}pre{margin:0;white-space:pre-wrap;word-break:break-all;padding:1px 4px}
.a{background:#12331c}.d{background:#3b1618}.c{outline:2px solid #e3b341}.h{color:#8ab4f8}a{color:#8ab4f8}#out{white-space:pre-wrap;max-height:40vh;overflow:auto}footer{position:fixed;bottom:0;left:0;right:0;background:#222;padding:8px}button{padding:10px}</style>
<h2>${escapeHtml(title)}</h2>
${body}
${script ? `<script nonce="${nonce}">${script}</script>` : ''}</html>`);
  }

  private async handleGithub(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const github = this.options.github;
    if (!github) {
      this.send(res, 404, { message: 'Webhook disabled.' });
      return;
    }
    const raw = await this.readBody(req);
    const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', github.secret).update(raw).digest('hex')}`);
    const given = Buffer.from(String(req.headers['x-hub-signature-256'] ?? ''));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      this.send(res, 401, { message: 'Bad signature.' });
      return;
    }
    const event = String(req.headers['x-github-event'] ?? '');
    const body = JSON.parse(raw.toString('utf8')) as Record<string, any>;
    const item = event === 'issues' ? body.issue : event === 'pull_request' ? body.pull_request : null;
    const repo = String(body.repository?.full_name ?? '');
    const projectName = github.repos.get(repo.toLowerCase());
    const feedback = projectName ? github.onFeedback?.(projectName, event, body) : null;
    if (feedback) {
      this.send(res, 200, { message: feedback });
      return;
    }
    // Only people with triage rights can add a label, so the label is the opt-in.
    if (!item || !projectName || body.action !== 'labeled' || body.label?.name !== github.label) {
      this.send(res, 202, { message: 'Ignored.' });
      return;
    }
    const taskId = github.onTask({
      projectName,
      repo,
      number: Number(item.number),
      title: String(item.title ?? '').slice(0, 300),
      body: String(item.body ?? '').slice(0, 6000),
    });
    this.send(res, 200, { message: taskId });
  }
}

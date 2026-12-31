/** Edits asked for outside Discord (review page, GitHub): the thread gets a card and nothing runs until Run is pressed. */
import crypto from 'node:crypto';
import { buildMentionContent, buildPanelCustomId, truncate, type DiscordMessagePayload } from '../discord/cards.ts';
import type { PanelActionEvent, PanelActionOutcome } from '../discord/gateway.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { AssistantStore, TaskQueueRecord, WorktreeRecord } from '../store/sqlite-store.ts';

export interface EditRequest {
  /** Card title, such as "📬 GitHub". */
  source: string;
  prompt: string;
  /** What was asked, one line each, for the card. */
  lines: string[];
  /** Recorded on the task when it runs without a click. */
  requestedBy: string;
  /** Wait for a click even when requests normally run at once. */
  hold?: boolean;
}

interface EditRequestRecord extends EditRequest {
  id: string;
  worktreeId: string;
  branchName: string;
  status: 'pending' | 'queued' | 'skipped';
  taskId?: string;
  decidedBy?: string;
}

export interface EditRequestsDeps {
  store: AssistantStore;
  enqueue: (wt: WorktreeRecord, prompt: string, requestedBy: string) => TaskQueueRecord | null;
  send: (channelId: string, payload: DiscordMessagePayload) => Promise<unknown>;
  /** Run at once and only announce it. */
  autorun?: boolean;
  mentionUserIds?: readonly string[];
}

const MAX_LINES = 6;
const key = (id: string) => `edit_request:${id}`;

export function buildEditRequestCard(rec: EditRequestRecord, mentionUserIds?: readonly string[]): DiscordMessagePayload {
  const shown = rec.lines.slice(0, MAX_LINES).map((l) => `• ${truncate(l, 400)}`);
  if (rec.lines.length > MAX_LINES) shown.push(`• … và ${rec.lines.length - MAX_LINES} mục khác`);
  const pending = rec.status === 'pending';
  const state = pending
    ? 'chờ bạn duyệt'
    : rec.status === 'queued' ? `đã xếp hàng (${rec.taskId})` : 'đã bỏ qua';
  return {
    ...(pending ? buildMentionContent(`🔔 Có ${rec.lines.length} phản hồi chờ duyệt`, mentionUserIds) : { content: '' }),
    embeds: [{
      title: `${rec.source}: ${rec.lines.length} phản hồi, ${state}`,
      description: truncate(redactSecrets(shown.join('\n')), 3500),
      color: pending ? 0xf1c40f : rec.status === 'queued' ? 0x2ecc71 : 0x95a5a6,
      fields: [],
      footer: { text: truncate(`${rec.branchName}${rec.decidedBy ? ` • bởi ${rec.decidedBy}` : ''}`, 200) },
      timestamp: new Date().toISOString(),
    }],
    components: pending
      ? [{
          type: 1,
          components: [
            { type: 2, style: 3, label: '▶ Chạy sửa', custom_id: buildPanelCustomId('feedback', 'run', rec.id) },
            { type: 2, style: 2, label: '✖ Bỏ qua', custom_id: buildPanelCustomId('feedback', 'skip', rec.id) },
          ],
        }]
      : [],
  };
}

export class EditRequests {
  private readonly deps: EditRequestsDeps;

  constructor(deps: EditRequestsDeps) {
    this.deps = deps;
  }

  /** Returns what to tell the sender; null when the worktree has no thread to answer in. */
  async submit(wt: WorktreeRecord, request: EditRequest): Promise<string | null> {
    if (!wt.threadId || !wt.taskQueueId) return null;
    const rec: EditRequestRecord = {
      ...request,
      id: `er_${crypto.randomBytes(6).toString('hex')}`,
      worktreeId: wt.id,
      branchName: wt.branchName,
      status: 'pending',
    };
    if (this.deps.autorun && !request.hold) {
      const task = this.deps.enqueue(wt, request.prompt, request.requestedBy);
      if (!task) return null;
      rec.status = 'queued';
      rec.taskId = task.id;
    }
    this.save(rec); // before the card, so its buttons always find the request
    await this.deps.send(wt.threadId, buildEditRequestCard(rec, this.deps.mentionUserIds));
    return rec.taskId
      ? `Đã xếp hàng ${rec.taskId} với ${rec.lines.length} mục.`
      : `Đã gửi ${rec.lines.length} mục vào thread. Bấm "Chạy sửa" trong Discord để bắt đầu.`;
  }

  /** Synchronous on purpose: two quick clicks cannot queue the same request twice. */
  decide(event: Pick<PanelActionEvent, 'action' | 'target' | 'userId' | 'username'>): PanelActionOutcome {
    const raw = event.target ? this.deps.store.getDaemonState(key(event.target)) : null;
    const rec = raw ? (JSON.parse(raw) as EditRequestRecord) : null;
    if (!rec) return { accepted: false, message: 'Không tìm thấy yêu cầu sửa này.' };
    if (rec.status !== 'pending') return { accepted: true, updatedCard: buildEditRequestCard(rec) };
    if (event.action !== 'run' && event.action !== 'skip') {
      return { accepted: false, message: `Hành động không hợp lệ: ${event.action}` };
    }
    rec.decidedBy = event.username ?? event.userId;
    if (event.action === 'skip') {
      rec.status = 'skipped';
    } else {
      const wt = this.deps.store.getWorktree(rec.worktreeId);
      if (!wt || wt.status !== 'active') return { accepted: false, message: 'Worktree này đã bị dọn, không sửa tiếp được.' };
      let task: TaskQueueRecord | null;
      try {
        task = this.deps.enqueue(wt, rec.prompt, event.userId);
      } catch (err) {
        return { accepted: false, message: redactSecrets(err instanceof Error ? err.message : String(err)) };
      }
      if (!task) return { accepted: false, message: 'Không tìm thấy thread gốc của worktree này.' };
      rec.status = 'queued';
      rec.taskId = task.id;
    }
    this.save(rec);
    return { accepted: true, updatedCard: buildEditRequestCard(rec) };
  }

  private save(rec: EditRequestRecord): void {
    this.deps.store.setDaemonState(key(rec.id), JSON.stringify(rec));
  }
}

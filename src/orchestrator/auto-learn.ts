/**
 * Runs /learn by itself on a thread that has rested and where the owner had to step in since its
 * last /learn. Saves what is safe to save and can be undone; the rest waits on a review card.
 */
import type { AssistantStore, ThreadRecord } from '../store/sqlite-store.ts';
import { LOOK_BACK_DAYS, listOwnerEvents, type OwnerEvent } from './self-improve.ts';

export const LEARN_SOURCE = 'discord:learn';
export const AUTO_LEARN_REQUESTER = 'auto';
export const AUTO_LEARN_IDLE_MS = 60 * 60_000;
export const AUTO_LEARN_DAILY_LIMIT = 6;
export const AUTO_LEARN_CHECK_MS = 10 * 60_000;
const STATE_KEY = 'auto_learn';
const DAY_MS = 24 * 60 * 60_000;

/** On unless the owner turned it off. */
export function isAutoLearnEnabled(store: AssistantStore): boolean {
  return store.getDaemonState(STATE_KEY) !== 'off';
}

export function setAutoLearnEnabled(store: AssistantStore, on: boolean): void {
  store.setDaemonState(STATE_KEY, on ? 'on' : 'off');
}

export function countAutoLearns(store: AssistantStore, nowMs: number): number {
  return store.countTasksBy(LEARN_SOURCE, AUTO_LEARN_REQUESTER, new Date(nowMs - DAY_MS).toISOString());
}

/** Where the part of the thread that has not been learned from begins. */
export function learnSince(store: AssistantStore, threadId: string, nowMs: number): string {
  const floor = new Date(nowMs - LOOK_BACK_DAYS * DAY_MS).toISOString();
  const learned = store.getThreadActivity(threadId).learnedAt ?? '';
  return learned > floor ? learned : floor;
}

/** /compact is routine, and stopping a /learn says nothing about the thread's work. */
const isLearnSignal = (event: OwnerEvent) => event.kind !== 'compacted' && event.source !== LEARN_SOURCE;

export function threadSignals(store: AssistantStore, threadId: string, nowMs: number): OwnerEvent[] {
  const since = learnSince(store, threadId, nowMs);
  return listOwnerEvents(store, Date.parse(since))
    .filter((e) => e.threadId === threadId && e.at > since && isLearnSignal(e));
}

/** Rested threads with something new to learn from, longest waiting first. */
export function listDueThreads(store: AssistantStore, nowMs: number): ThreadRecord[] {
  const events = listOwnerEvents(store, nowMs - LOOK_BACK_DAYS * DAY_MS)
    .filter(isLearnSignal)
    .sort((a, b) => a.at.localeCompare(b.at));
  const checked = new Set<string>();
  const due: ThreadRecord[] = [];
  for (const { threadId, at } of events) {
    if (!threadId || checked.has(threadId)) continue;
    const { open, lastAt, learnedAt, learnFailedAt } = store.getThreadActivity(threadId);
    if (learnedAt && at <= learnedAt) continue;
    checked.add(threadId);
    if (open > 0 || (lastAt && nowMs - Date.parse(lastAt) < AUTO_LEARN_IDLE_MS)) continue;
    // Tried again the next day, so one thread that keeps failing does not use up the daily limit.
    if (learnFailedAt && nowMs - Date.parse(learnFailedAt) < DAY_MS) continue;
    const thread = store.getThread(threadId);
    if (thread) due.push(thread);
  }
  return due;
}

export function buildLearnPrompt(focus: string, auto = false): string {
  return [
    'Rà soát lại các lượt hội thoại gần đây trong `thread_history` của phiên này để rút trích các quy ước, sửa lỗi hoặc bài học tái sử dụng được:',
    '- Đặt quyết định kèm lý do, quy tắc, lệnh đã chạy được và cách đã thử nhưng hỏng của project (<= 280 chars, tối đa 3 mục, đọc riêng vẫn hiểu) vào `memoryProposals`; quy tắc phải luôn tuân theo thì bắt đầu bằng `[rule] `, mục chủ máy nói áp dụng cho mọi project thì bắt đầu bằng `[global] `.',
    '- Đặt các thói quen lâu dài của chủ máy (nếu có rõ ràng) vào `habitProposals`.',
    '- Đặt các bài học kỹ thuật / engineering patterns đã kiểm chứng (tối đa 2 mục gồm `title`, `content`, `tags`, `verified`) vào `lessonProposals`. Bài học về ngôn ngữ, thư viện, framework hay công cụ mà project khác cũng dùng được thì thêm `"scope": "global"` và viết không kèm tên file, tên hàm của project này.',
    '- Điều chỉ đúng với project này (nghiệp vụ, file, quy ước riêng) thì ghi vào `memoryProposals`, không đưa vào `lessonProposals`. Mỗi ý chỉ nằm ở một chỗ; không có bài học code nào thì để `lessonProposals` rỗng.',
    ...(focus ? [`Tập trung rút trích về: ${focus}`] : []),
    ...(auto
      ? [
          'Ưu tiên: (1) lỗi mà một model bỏ sót và model khác tìm ra (mỗi lượt có ghi worker đã trả lời); (2) chỗ chủ máy phải nhắc lại hoặc sửa ý bot.',
          '`owner_signals` là những lần chủ máy phải dừng, hoàn tác, hoặc kết quả không đạt kể từ lần học trước. Tự đổi model là cách làm việc bình thường, không phải lỗi.',
          'Chỉ đặt `"verified": true` khi lịch sử cho thấy cách sửa đã được chạy và đạt. Không có gì mới đáng lưu thì để mọi danh sách rỗng.',
          'Không sửa file, không chạy lệnh. `summary` chỉ ghi số mục tìm được, không nhắc lại lệnh.',
        ]
      : [
          'Không sửa file, không tự ghi nhớ — hệ thống sẽ gửi thẻ duyệt lên Discord. Nếu không có gì mới đáng lưu, trả mảng rỗng và giải thích ngắn trong `reply`.',
        ]),
  ].join('\n');
}

/** What one automatic run saved without asking, so that exactly that can be removed again. */
export interface AutoLearnRecord {
  id: string;
  projectId: string;
  notes: string[];
  lessons: Array<{ id: string; title: string }>;
  undone: boolean;
}

export function saveAutoLearnRecord(store: AssistantStore, record: AutoLearnRecord): void {
  store.setDaemonState(`auto_learn:${record.id}`, JSON.stringify(record));
}

export function getAutoLearnRecord(store: AssistantStore, id: string): AutoLearnRecord | null {
  const raw = store.getDaemonState(`auto_learn:${id}`);
  return raw ? (JSON.parse(raw) as AutoLearnRecord) : null;
}

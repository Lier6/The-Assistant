import { logActivity, payloadText } from '../activity.ts';
import { redactSecrets } from '../policy/redact.ts';
import {
  COPY_COMMAND_CUSTOM_ID,
  DISCORD_MESSAGE_CONTENT_MAX_LEN,
  buildHandoffCardPayload,
  buildProposalResolvedCardUpdate,
  buildResolvedCardUpdate,
  parseHitlCustomId,
  parsePreExecCustomId,
  parsePanelCustomId,
  parseProposalCustomId,
  parseTaskStopCustomId,
  splitDiscordMarkdown,
  truncate,
  unframeCommand,
  type DiscordMessagePayload,
  type HandoffCardInput,
  type HitlButtonAction,
  type PanelScope,
  type PreservedEmbedInput,
  type ProposalButtonAction,
} from './cards.ts';
import {
  parseDiscordMessageAttachments,
  type DiscordMessageAttachment,
  type OutboundDiscordAttachment,
} from './attachments.ts';
import { SLASH_COMMAND_NAMES, type SlashCommandName } from './commands.ts';
import { DiscordConfigError, type DiscordConfig } from './config.ts';

export interface HitlDecisionEvent {
  hitlId: string;
  action: HitlButtonAction;
  userId: string;
  username?: string;
  interactionId: string;
  interactionToken: string;
}

export interface HitlDecisionOutcome {
  accepted: boolean;
  decision?: 'approved' | 'rejected' | 'paused' | 'expired';
  reason?: string;
}

export interface ProposalDecisionEvent {
  proposalId: string;
  action: ProposalButtonAction;
  values?: string[];
  channelId: string;
  messageId?: string;
  userId: string;
  username?: string;
  interactionId: string;
  interactionToken: string;
}

export interface ProposalDecisionOutcome {
  accepted: boolean;
  decision?:
    | 'approved'
    | 'partial_approved'
    | 'merged'
    | 'idea_merged'
    | 'benchmark_planned'
    | 'implementing'
    | 'confirmed'
    | 'cleaned'
    | 'task_created'
    | 'skill_staged'
    | 'rejected'
    | 'reviewing'
    | 'updated';
  title?: string;
  reason?: string;
  updatedCard?: DiscordMessagePayload;
}

export interface PanelActionEvent {
  /** Discord language of the user, e.g. `vi` or `en-US`. */
  locale?: string;
  scope: PanelScope;
  action: string;
  target?: string;
  values?: string[];
  channelId: string;
  messageId?: string;
  messageContent?: string;
  userId: string;
  username?: string;
  interactionId: string;
  interactionToken: string;
}

export interface PanelActionOutcome {
  accepted: boolean;
  message?: string;
  updatedCard?: DiscordMessagePayload | Record<string, unknown>;
  ephemeralCard?: DiscordMessagePayload;
}

export interface SlashCommandEvent {
  /** Discord language of the user, e.g. `vi` or `en-US`. */
  locale?: string;
  commandName: SlashCommandName;
  subcommand?: string;
  options: Record<string, string>;
  guildId: string;
  channelId: string;
  userId: string;
  username?: string;
  interactionId: string;
  interactionToken: string;
  applicationId: string;
}

export interface SlashCommandResponse {
  content: string;
  /** Send long content as several messages instead of cutting it. */
  split?: boolean;
  ephemeral?: boolean;
  embeds?: Record<string, unknown>[];
  components?: Array<Record<string, unknown> | { type: 1; components: unknown[] }>;
}

export interface DiscordMessageCreateEvent {
  messageId: string;
  channelId: string;
  guildId?: string;
  authorId: string;
  authorUsername?: string;
  content: string;
  attachments?: DiscordMessageAttachment[];
}

export interface DiscordChannelInfo {
  id: string;
  type?: number;
  parentId: string | null;
  name?: string;
}

export interface TaskStopEvent {
  taskId: string;
  channelId: string;
  messageId?: string;
  userId: string;
  username?: string;
  interactionId: string;
  interactionToken: string;
}

export interface TaskStopOutcome {
  accepted: boolean;
  status?: 'cancelled' | 'completed' | 'failed' | 'not_found';
  message?: string;
  updatedCard?: DiscordMessagePayload;
}

export interface ExpireHandoffCardInput {
  channelId: string;
  messageId: string;
  hitlId: string;
  note?: string;
  originalEmbed?: PreservedEmbedInput;
  signal?: AbortSignal;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxRetryAfterMs?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type ExpireHandoffCardOutcome =
  | { ok: true; status: number; attempts: number }
  | {
      ok: false;
      kind: 'permanent' | 'transient' | 'aborted';
      status?: number;
      discordCode?: number;
      attempts: number;
      error: string;
    };

export interface HitlNotifier {
  sendHandoffCard(
    card: HandoffCardInput,
    targetChannelId?: string,
  ): Promise<{ channelId: string; messageId: string }>;
  expireHandoffCard?(input: ExpireHandoffCardInput): Promise<ExpireHandoffCardOutcome>;
}

export interface WebSocketMessageEventLike {
  data: unknown;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;
export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export interface DiscordGatewayClientOptions {
  config: DiscordConfig;
  onHitlDecision: (event: HitlDecisionEvent) => Promise<HitlDecisionOutcome> | HitlDecisionOutcome;
  onProposalDecision?: (event: ProposalDecisionEvent) => Promise<ProposalDecisionOutcome> | ProposalDecisionOutcome;
  onPanelAction?: (event: PanelActionEvent) => Promise<PanelActionOutcome> | PanelActionOutcome;
  onSlashCommand?: (event: SlashCommandEvent) => Promise<SlashCommandResponse> | SlashCommandResponse;
  onMessageCreate?: (event: DiscordMessageCreateEvent) => Promise<void> | void;
  onTaskStop?: (event: TaskStopEvent) => Promise<TaskStopOutcome> | TaskStopOutcome;
  /** Returns false when the request is no longer waiting. */
  onPreExecDecision?: (requestId: string, approved: boolean, userId: string) => boolean;
  isAllowedChannel?: (channelId: string) => boolean | Promise<boolean>;
  onReady?: () => void;
  onHitlResolved?: (event: HitlDecisionEvent, outcome: HitlDecisionOutcome) => void;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
  /** Called when the Gateway closes with a code that only an operator can fix. */
  onFatal?: (code: number) => void;
  webSocketFactory?: WebSocketFactory;
  fetchImpl?: FetchLike;
  intents?: number;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  reconnectJitterRatio?: number;
  randomFn?: () => number;
  channelCacheTtlMs?: number;
  /** Time limit for one attempt of a message edit. */
  editTimeoutMs?: number;
}

interface GatewayPayload {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
}

const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;
const DEFAULT_RECONNECT_DELAY_MS = 3_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_RECONNECT_JITTER_RATIO = 0.2;
const DISCORD_UNKNOWN_MESSAGE_CODE = 10008;
const VALID_SLASH_COMMANDS = new Set<string>(SLASH_COMMAND_NAMES);
const EPHEMERAL_DEFER_SLASH_COMMANDS = new Set<string>([
  'help',
  'status',
  'usage',
  'fleet',
  'model',
]);
export const DEFAULT_DISCORD_GATEWAY_INTENTS = 33281; // GUILDS (1) | GUILD_MESSAGES (512) | MESSAGE_CONTENT (32768)
const FATAL_GATEWAY_CLOSE_HINTS: Readonly<Record<number, string>> = {
  4004: 'Authentication failed: check DISCORD_BOT_TOKEN.',
  4013: 'Invalid intents value.',
  4014: 'Disallowed intents: enable "Message Content Intent" in Discord Developer Portal > Bot > Privileged Gateway Intents.',
};
const DEFAULT_CHANNEL_CACHE_TTL_MS = 5 * 60_000;
const CHANNEL_CACHE_MAX_SIZE = 500;
const DISCORD_THREAD_NAME_MAX_LEN = 100;
const DEFAULT_EDIT_TIMEOUT_MS = 10_000;

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  }
  const delay = Math.max(0, Math.floor(ms));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, delay);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function extractOriginalEmbedFromMessage(message: unknown): PreservedEmbedInput | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const embeds = (message as { embeds?: unknown }).embeds;
  if (!Array.isArray(embeds) || embeds.length === 0) return undefined;
  const first = embeds[0];
  if (!first || typeof first !== 'object') return undefined;
  const rec = first as { title?: unknown; description?: unknown; fields?: unknown };
  const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title : undefined;
  const description = typeof rec.description === 'string' && rec.description.trim() ? rec.description : undefined;
  const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
  if (Array.isArray(rec.fields)) {
    for (const raw of rec.fields) {
      if (!raw || typeof raw !== 'object') continue;
      const f = raw as { name?: unknown; value?: unknown; inline?: unknown };
      if (typeof f.name === 'string' && typeof f.value === 'string') {
        fields.push({
          name: f.name,
          value: f.value,
          ...(typeof f.inline === 'boolean' ? { inline: f.inline } : {}),
        });
      }
    }
  }
  if (!title && !description && fields.length === 0) return undefined;
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(fields.length > 0 ? { fields } : {}),
  };
}

function parseErrorMeta(rawText: string): { discordCode?: number; retryAfterSec?: number } {
  try {
    const parsed = JSON.parse(rawText) as { code?: unknown; retry_after?: unknown };
    const discordCode = typeof parsed?.code === 'number' && Number.isFinite(parsed.code)
      ? parsed.code
      : undefined;
    const retryAfterSec = typeof parsed?.retry_after === 'number' && Number.isFinite(parsed.retry_after) && parsed.retry_after >= 0
      ? parsed.retry_after
      : undefined;
    return { discordCode, retryAfterSec };
  } catch {
    return {};
  }
}

function parseRetryAfterHeaderSec(headers?: { get(name: string): string | null }): number | undefined {
  const raw = headers?.get('retry-after')?.trim();
  if (!raw) return undefined;
  const num = Number(raw);
  if (Number.isFinite(num) && num >= 0) {
    return num;
  }
  return undefined;
}

/** Logs every call that changes something on Discord, and every one that fails. */
function withActivityLog(fetchImpl: FetchLike): FetchLike {
  return async (input, init) => {
    const method = init?.method ?? 'GET';
    // Interaction and webhook URLs carry a token that lets anyone answer.
    const where = `${method} ${new URL(String(input)).pathname.replace(/^\/api\/v\d+/, '').replace(/(\/(?:webhooks|interactions)\/[^/]+\/)[^/]+/, '$1***')}`;
    const startedAt = Date.now();
    try {
      const res = await fetchImpl(input, init);
      if (method !== 'GET' || !res.ok) {
        logActivity('discord_call', `${where} → ${res.status} ${Date.now() - startedAt}ms ${bodyText(init?.body)}`);
      }
      return res;
    } catch (err) {
      logActivity('discord_call', `${where} → ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  };
}

function bodyText(body: unknown): string {
  try {
    if (typeof body === 'string') return payloadText(JSON.parse(body));
    if (!(body instanceof FormData)) return '';
    const files = [...body.values()].flatMap((value) => (typeof value === 'string' ? [] : [value.name]));
    return `files=${files.join(', ')} ${payloadText(JSON.parse(String(body.get('payload_json') ?? '{}')))}`;
  } catch {
    return '';
  }
}

const RATE_LIMIT_MAX_RETRIES = 4;
const RATE_LIMIT_MAX_WAIT_MS = 15_000;

/**
 * Waits and resends on HTTP 429. Discord did not process a rate-limited request,
 * so resending cannot duplicate a message. Longer waits are returned to the caller.
 */
function withRateLimitRetry(fetchImpl: FetchLike): FetchLike {
  return async (input, init) => {
    for (let retry = 0; ; retry += 1) {
      const res = await fetchImpl(input, init);
      if (res.status !== 429 || retry >= RATE_LIMIT_MAX_RETRIES) return res;
      const text = await res.text();
      const waitSec = parseErrorMeta(text).retryAfterSec ?? parseRetryAfterHeaderSec(res.headers) ?? 1;
      const waitMs = Math.ceil(waitSec * 1000) + 50;
      if (waitMs > RATE_LIMIT_MAX_WAIT_MS) {
        // The body can be read only once: hand back what was read.
        return { ok: false, status: 429, headers: res.headers, text: async () => text, json: async () => JSON.parse(text) };
      }
      await sleepWithAbort(waitMs, init?.signal ?? undefined);
    }
  };
}

const EDIT_MESSAGE_MAX_ATTEMPTS = 3;
const EDIT_MESSAGE_RETRY_BASE_MS = 250;

/**
 * Retries idempotent Discord message edits on transient network errors (such as dropped
 * keep-alive sockets / "fetch failed") and 5xx responses, with bounded backoff.
 */
async function fetchIdempotentWithRetry(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
): Promise<Awaited<ReturnType<FetchLike>>> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetchImpl(url, init);
      if (res.ok || res.status < 500 || attempt >= EDIT_MESSAGE_MAX_ATTEMPTS) {
        return res;
      }
      await res.text().catch(() => '');
    } catch (err) {
      if (isAbortError(err) || attempt >= EDIT_MESSAGE_MAX_ATTEMPTS) {
        throw err;
      }
    }
    await sleepWithAbort(EDIT_MESSAGE_RETRY_BASE_MS * 2 ** (attempt - 1), init.signal ?? undefined);
  }
}

export class DiscordGatewayClient implements HitlNotifier {
  private readonly config: DiscordConfig;
  private readonly onHitlDecision: DiscordGatewayClientOptions['onHitlDecision'];
  private readonly onProposalDecision?: DiscordGatewayClientOptions['onProposalDecision'];
  private readonly onPanelAction?: DiscordGatewayClientOptions['onPanelAction'];
  private readonly onSlashCommand?: DiscordGatewayClientOptions['onSlashCommand'];
  private readonly onMessageCreate?: DiscordGatewayClientOptions['onMessageCreate'];
  private readonly onTaskStop?: DiscordGatewayClientOptions['onTaskStop'];
  private readonly onPreExecDecision?: DiscordGatewayClientOptions['onPreExecDecision'];
  private readonly isAllowedChannel?: DiscordGatewayClientOptions['isAllowedChannel'];
  private readonly onReady?: () => void;
  private readonly onHitlResolved?: DiscordGatewayClientOptions['onHitlResolved'];
  private readonly onLog: NonNullable<DiscordGatewayClientOptions['onLog']>;
  private readonly onFatal?: DiscordGatewayClientOptions['onFatal'];
  private readonly webSocketFactory: WebSocketFactory;
  private readonly fetchImpl: FetchLike;
  /** Without the 429 retry, for callers that run their own. */
  private readonly rawFetch: FetchLike;
  /** For message edits: every request has its own time limit; 429 waits are outside it. */
  private readonly editFetch: FetchLike;
  /** Last queued edit of each message, so that an older retry cannot overwrite a newer edit. */
  private readonly editQueues = new Map<string, Promise<unknown>>();
  private readonly intents: number;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly reconnectJitterRatio: number;
  private readonly randomFn: () => number;
  private readonly channelCacheTtlMs: number;
  private readonly channelInfoCache = new Map<string, { info: DiscordChannelInfo; fetchedAtMs: number }>();

  private ws: WebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatAcked = true;
  private lastSeq: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private reconnectAttempt = 0;
  private closedByUser = false;

  constructor(options: DiscordGatewayClientOptions) {
    if (options.onSlashCommand) {
      if (!options.config.applicationId) {
        throw new DiscordConfigError(
          'MISSING_ENV',
          'Missing required config: applicationId (DISCORD_APPLICATION_ID) for Slash Commands',
        );
      }
      if (!options.config.guildId) {
        throw new DiscordConfigError(
          'MISSING_ENV',
          'Missing required config: guildId (DISCORD_GUILD_ID) for Slash Commands',
        );
      }
    }
    this.config = options.config;
    this.onHitlDecision = options.onHitlDecision;
    this.onProposalDecision = options.onProposalDecision;
    this.onPanelAction = options.onPanelAction;
    this.onSlashCommand = options.onSlashCommand;
    this.onMessageCreate = options.onMessageCreate;
    this.onTaskStop = options.onTaskStop;
    this.onPreExecDecision = options.onPreExecDecision;
    this.isAllowedChannel = options.isAllowedChannel;
    this.onReady = options.onReady;
    this.onHitlResolved = options.onHitlResolved;
    this.onLog = options.onLog ?? (() => {});
    this.onFatal = options.onFatal;
    this.webSocketFactory = options.webSocketFactory
      ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
    this.rawFetch = withActivityLog(options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
    this.fetchImpl = withRateLimitRetry(this.rawFetch);
    const editTimeoutMs = options.editTimeoutMs ?? DEFAULT_EDIT_TIMEOUT_MS;
    this.editFetch = withRateLimitRetry((input, init) =>
      this.rawFetch(input, { ...init, signal: AbortSignal.timeout(editTimeoutMs) }));
    this.intents = options.intents ?? options.config.gatewayIntents ?? DEFAULT_DISCORD_GATEWAY_INTENTS;
    const rawDelay = options.reconnectDelayMs;
    this.reconnectDelayMs = typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay >= 0
      ? rawDelay
      : DEFAULT_RECONNECT_DELAY_MS;
    const rawMaxDelay = options.maxReconnectDelayMs;
    this.maxReconnectDelayMs = typeof rawMaxDelay === 'number'
      && Number.isFinite(rawMaxDelay)
      && rawMaxDelay >= this.reconnectDelayMs
      ? rawMaxDelay
      : Math.max(DEFAULT_MAX_RECONNECT_DELAY_MS, this.reconnectDelayMs);
    const rawJitter = options.reconnectJitterRatio;
    this.reconnectJitterRatio = typeof rawJitter === 'number' && Number.isFinite(rawJitter)
      ? Math.min(1, Math.max(0, rawJitter))
      : DEFAULT_RECONNECT_JITTER_RATIO;
    this.randomFn = options.randomFn ?? Math.random;
    this.channelCacheTtlMs = options.channelCacheTtlMs ?? DEFAULT_CHANNEL_CACHE_TTL_MS;
  }

  connect(): void {
    this.closedByUser = false;
    if (this.ws && (this.ws.readyState === WS_CONNECTING || this.ws.readyState === WS_OPEN)) {
      return;
    }
    this.clearReconnectTimer();
    this.ws = null;

    const url = this.resolveConnectUrl();
    let ws: WebSocketLike;
    try {
      ws = this.webSocketFactory(url);
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('warn', 'discord_ws_connect_failed', `Failed to open Discord Gateway WebSocket: ${safeMsg}`);
      if (this.resumeGatewayUrl) {
        this.resumeGatewayUrl = null;
      }
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      void this.handleRawMessage((event as WebSocketMessageEventLike).data);
    });
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      this.handleSocketClose(event);
    });
    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.onLog('warn', 'discord_ws_error', 'Discord Gateway WebSocket error event received.');
    });
  }

  disconnect(): void {
    this.closedByUser = true;
    this.reconnectAttempt = 0;
    this.stopHeartbeat();
    this.clearReconnectTimer();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close(1000, 'shutdown');
      } catch {
        // Ignore close errors on already-closing sockets.
      }
    }
  }

  async sendHandoffCard(
    card: HandoffCardInput,
    targetChannelId?: string,
  ): Promise<{ channelId: string; messageId: string }> {
    const channelId = targetChannelId?.trim() || this.config.channelId;
    const url = `${this.config.apiBaseUrl}/channels/${channelId}/messages`;
    const body = buildHandoffCardPayload({
      ...card,
      mentionUserIds: card.mentionUserIds ?? [...this.config.allowedUserIds],
    });
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.config.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = redactSecrets((await res.text()).slice(0, 300));
      throw new Error(`Discord API send message failed (HTTP ${res.status}): ${errText}`);
    }

    const data = await res.json() as { id?: unknown; channel_id?: unknown };
    if (typeof data?.id !== 'string' || !data.id) {
      throw new Error('Discord API returned invalid message JSON without string "id".');
    }

    return {
      channelId: typeof data.channel_id === 'string' ? data.channel_id : channelId,
      messageId: data.id,
    };
  }

  private async checkChannelAllowed(channelId: string): Promise<boolean> {
    if (!channelId) return false;
    if (channelId === this.config.channelId) return true;
    if (!this.isAllowedChannel) return false;
    if (await this.isAllowedChannel(channelId)) return true;
    const chInfo = await this.getChannelInfo(channelId);
    if (chInfo?.parentId) {
      if (chInfo.parentId === this.config.channelId) return true;
      if (await this.isAllowedChannel(chInfo.parentId)) return true;
    }
    return false;
  }

  async expireHandoffCard(input: ExpireHandoffCardInput): Promise<ExpireHandoffCardOutcome> {
    const maxAttempts = Number.isInteger(input.maxAttempts) && (input.maxAttempts ?? 0) >= 1
      ? input.maxAttempts!
      : 3;
    const baseBackoffMs = Number.isFinite(input.baseBackoffMs) && (input.baseBackoffMs ?? 0) >= 0
      ? input.baseBackoffMs!
      : 250;
    const maxRetryAfterMs = Number.isFinite(input.maxRetryAfterMs) && (input.maxRetryAfterMs ?? 0) >= baseBackoffMs
      ? input.maxRetryAfterMs!
      : Math.max(5_000, baseBackoffMs);
    const sleepImpl = input.sleepImpl ?? sleepWithAbort;

    const url = `${this.config.apiBaseUrl}/channels/${input.channelId}/messages/${input.messageId}`;
    const body = buildResolvedCardUpdate({
      hitlId: input.hitlId,
      decision: 'expired',
      decidedBy: 'system:timeout',
      note: input.note ?? 'HITL request expired (timeout).',
      ...(input.originalEmbed ? { originalEmbed: input.originalEmbed } : {}),
    });
    const serializedBody = JSON.stringify(body);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (input.signal?.aborted) {
        return { ok: false, kind: 'aborted', attempts: attempt - 1, error: 'Aborted' };
      }

      let res: Awaited<ReturnType<FetchLike>>;
      try {
        const init: RequestInit = {
          method: 'PATCH',
          headers: {
            Authorization: `Bot ${this.config.botToken}`,
            'Content-Type': 'application/json',
          },
          body: serializedBody,
          ...(input.signal ? { signal: input.signal } : {}),
        };
        res = await this.rawFetch(url, init);
      } catch (err) {
        if (input.signal?.aborted || isAbortError(err)) {
          return { ok: false, kind: 'aborted', attempts: attempt, error: 'Aborted' };
        }
        const safeErr = redactSecrets((err instanceof Error ? err.message : String(err)).slice(0, 300));
        if (attempt < maxAttempts) {
          const delayMs = Math.min(baseBackoffMs * 2 ** (attempt - 1), maxRetryAfterMs);
          try {
            await sleepImpl(delayMs, input.signal);
          } catch (sleepErr) {
            if (input.signal?.aborted || isAbortError(sleepErr)) {
              return { ok: false, kind: 'aborted', attempts: attempt, error: 'Aborted' };
            }
            throw sleepErr;
          }
          continue;
        }
        this.onLog('error', 'discord_expire_card_failed', `Network error after ${attempt} attempt(s): ${safeErr}`);
        return { ok: false, kind: 'transient', attempts: attempt, error: safeErr };
      }

      if (res.ok) {
        return { ok: true, status: res.status, attempts: attempt };
      }

      let rawText = '';
      try {
        rawText = await res.text();
      } catch {
        rawText = '';
      }
      const errText = redactSecrets(rawText.slice(0, 300));
      const { discordCode, retryAfterSec: bodyRetryAfterSec } = parseErrorMeta(rawText);
      const isPermanent =
        res.status === 404
        || res.status === 403
        || res.status === 400
        || discordCode === DISCORD_UNKNOWN_MESSAGE_CODE
        || (res.status >= 400 && res.status < 500 && res.status !== 429);

      if (isPermanent) {
        this.onLog(
          'warn',
          'discord_expire_card_permanent_error',
          `HTTP ${res.status}${discordCode !== undefined ? ` (code=${discordCode})` : ''}: ${errText}`,
        );
        return {
          ok: false,
          kind: 'permanent',
          status: res.status,
          ...(discordCode !== undefined ? { discordCode } : {}),
          attempts: attempt,
          error: errText || `HTTP ${res.status}`,
        };
      }

      // Transient: HTTP 429 or 5xx
      if (attempt < maxAttempts) {
        let delayMs = Math.min(baseBackoffMs * 2 ** (attempt - 1), maxRetryAfterMs);
        if (res.status === 429) {
          const headerRetrySec = parseRetryAfterHeaderSec(res.headers);
          const retrySec = headerRetrySec ?? bodyRetryAfterSec;
          if (retrySec !== undefined) {
            delayMs = Math.min(Math.max(Math.ceil(retrySec * 1000), baseBackoffMs), maxRetryAfterMs);
          }
        }
        try {
          await sleepImpl(delayMs, input.signal);
        } catch (sleepErr) {
          if (input.signal?.aborted || isAbortError(sleepErr)) {
            return { ok: false, kind: 'aborted', attempts: attempt, error: 'Aborted' };
          }
          throw sleepErr;
        }
        continue;
      }

      this.onLog(
        'error',
        'discord_expire_card_failed',
        `HTTP ${res.status}${discordCode !== undefined ? ` (code=${discordCode})` : ''} after ${attempt} attempt(s): ${errText}`,
      );
      return {
        ok: false,
        kind: 'transient',
        status: res.status,
        ...(discordCode !== undefined ? { discordCode } : {}),
        attempts: attempt,
        error: errText || `HTTP ${res.status}`,
      };
    }

    return { ok: false, kind: 'transient', attempts: maxAttempts, error: 'Max retry attempts reached' };
  }

  private async handleRawMessage(rawData: unknown): Promise<void> {
    const text = typeof rawData === 'string'
      ? rawData
      : rawData instanceof ArrayBuffer
        ? new TextDecoder().decode(rawData)
        : String(rawData ?? '');

    let payload: GatewayPayload;
    try {
      payload = JSON.parse(text) as GatewayPayload;
    } catch {
      this.onLog('warn', 'discord_ws_bad_json', 'Ignored malformed Discord Gateway frame.');
      return;
    }

    if (typeof payload.s === 'number') {
      this.lastSeq = payload.s;
    }

    switch (payload.op) {
      case OP_HELLO: {
        const d = payload.d as { heartbeat_interval?: number } | null;
        const intervalMs = typeof d?.heartbeat_interval === 'number' && d.heartbeat_interval > 0
          ? d.heartbeat_interval
          : 41_250;
        this.startHeartbeat(intervalMs);
        this.sendIdentifyOrResume();
        break;
      }
      case OP_HEARTBEAT_ACK: {
        this.heartbeatAcked = true;
        break;
      }
      case OP_HEARTBEAT: {
        this.sendJson({ op: OP_HEARTBEAT, d: this.lastSeq });
        break;
      }
      case OP_RECONNECT: {
        this.onLog('info', 'discord_ws_reconnect', 'Gateway requested reconnect.');
        this.requestReconnect(4000, 'reconnect');
        break;
      }
      case OP_INVALID_SESSION: {
        const resumable = payload.d === true;
        if (!resumable) {
          this.sessionId = null;
          this.lastSeq = null;
          this.resumeGatewayUrl = null;
        }
        this.onLog('warn', 'discord_ws_invalid_session', `Gateway invalid session (resumable=${String(resumable)}).`);
        this.requestReconnect(4000, 'invalid_session');
        break;
      }
      case OP_DISPATCH: {
        await this.handleDispatch(payload.t ?? '', payload.d);
        break;
      }
      default:
        break;
    }
  }

  private async handleDispatch(eventType: string, data: unknown): Promise<void> {
    if (eventType === 'READY' && data && typeof data === 'object') {
      const rec = data as { session_id?: unknown; resume_gateway_url?: unknown };
      if (typeof rec.session_id === 'string') {
        this.sessionId = rec.session_id;
      }
      if (typeof rec.resume_gateway_url === 'string') {
        this.resumeGatewayUrl = this.normalizeResumeGatewayUrl(rec.resume_gateway_url);
      }
      this.reconnectAttempt = 0;
      this.onLog('info', 'discord_ready', 'Connected to Discord Gateway (outbound).');
      this.onReady?.();
      return;
    }

    if (eventType === 'RESUMED') {
      this.reconnectAttempt = 0;
      this.onLog('info', 'discord_resumed', 'Resumed Discord Gateway session (outbound).');
      return;
    }

    if (eventType === 'INTERACTION_CREATE' && data && typeof data === 'object') {
      await this.handleInteraction(data as Record<string, unknown>);
      return;
    }

    if (eventType === 'THREAD_CREATE' && data && typeof data === 'object') {
      const rec = data as {
        id?: unknown;
        type?: unknown;
        parent_id?: unknown;
        name?: unknown;
      };
      if (typeof rec.id === 'string' && rec.id.trim()) {
        this.cacheChannelInfo({
          id: rec.id.trim(),
          ...(typeof rec.type === 'number' ? { type: rec.type } : {}),
          parentId: typeof rec.parent_id === 'string' && rec.parent_id.trim()
            ? rec.parent_id.trim()
            : null,
          ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
        });
      }
      return;
    }

    if (eventType === 'MESSAGE_CREATE' && data && typeof data === 'object') {
      await this.handleMessageCreate(data as Record<string, unknown>);
    }
  }

  private cacheChannelInfo(info: DiscordChannelInfo): void {
    if (this.channelInfoCache.size >= CHANNEL_CACHE_MAX_SIZE && !this.channelInfoCache.has(info.id)) {
      const oldestKey = this.channelInfoCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.channelInfoCache.delete(oldestKey);
      }
    }
    this.channelInfoCache.set(info.id, { info, fetchedAtMs: Date.now() });
  }

  private normalizeOutboundMessagePayload(
    payload: string | Record<string, unknown> | DiscordMessagePayload,
  ): Record<string, unknown> {
    if (typeof payload === 'string') {
      return { content: truncate(payload, DISCORD_MESSAGE_CONTENT_MAX_LEN) };
    }
    const obj = payload as unknown as Record<string, unknown>;
    if (typeof obj.content === 'string') {
      return {
        ...obj,
        content: truncate(obj.content, DISCORD_MESSAGE_CONTENT_MAX_LEN),
      };
    }
    return obj;
  }

  async sendMessageToChannel(
    channelId: string,
    payload: string | Record<string, unknown> | DiscordMessagePayload,
    files?: readonly OutboundDiscordAttachment[],
  ): Promise<{ channelId: string; messageId: string }> {
    const targetChannelId = channelId.trim();
    if (!targetChannelId) {
      throw new Error('sendMessageToChannel requires a non-empty channelId.');
    }
    const url = `${this.config.apiBaseUrl}/channels/${targetChannelId}/messages`;
    const body = this.normalizeOutboundMessagePayload(payload);
    let init: RequestInit;
    if (files && files.length > 0) {
      const form = new FormData();
      form.append('payload_json', JSON.stringify(body));
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i]!;
        const bytes = Buffer.from(file.data);
        form.append(
          `files[${i}]`,
          new Blob([bytes], { type: file.contentType }),
          file.filename,
        );
      }
      init = {
        method: 'POST',
        headers: {
          Authorization: `Bot ${this.config.botToken}`,
        },
        body: form,
      };
    } else {
      init = {
        method: 'POST',
        headers: {
          Authorization: `Bot ${this.config.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      };
    }
    const res = await this.fetchImpl(url, init);

    if (!res.ok) {
      const errText = redactSecrets((await res.text()).slice(0, 300));
      throw new Error(`Discord API send message failed (HTTP ${res.status}): ${errText}`);
    }

    const data = await res.json() as { id?: unknown; channel_id?: unknown };
    if (typeof data?.id !== 'string' || !data.id) {
      throw new Error('Discord API returned invalid message JSON without string "id".');
    }

    return {
      channelId: typeof data.channel_id === 'string' ? data.channel_id : targetChannelId,
      messageId: data.id,
    };
  }

  /** Runs edits of one message in call order, each after the previous one has finished retrying. */
  private async inEditOrder<T>(url: string, edit: () => Promise<T>): Promise<T> {
    const current = (this.editQueues.get(url) ?? Promise.resolve()).then(edit);
    const tail = current.catch(() => {});
    this.editQueues.set(url, tail);
    try {
      return await current;
    } finally {
      if (this.editQueues.get(url) === tail) this.editQueues.delete(url);
    }
  }

  async editChannelMessage(
    channelId: string,
    messageId: string,
    payload: string | Record<string, unknown> | DiscordMessagePayload,
  ): Promise<boolean> {
    const targetChannelId = channelId.trim();
    const targetMessageId = messageId.trim();
    if (!targetChannelId || !targetMessageId) {
      return false;
    }
    const url = `${this.config.apiBaseUrl}/channels/${targetChannelId}/messages/${targetMessageId}`;
    const body = this.normalizeOutboundMessagePayload(payload);
    try {
      const res = await this.inEditOrder(url, () => fetchIdempotentWithRetry(this.editFetch, url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${this.config.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }));
      if (!res.ok) {
        const errText = redactSecrets((await res.text()).slice(0, 200));
        this.onLog('error', 'discord_edit_message_failed', `HTTP ${res.status}: ${errText}`);
        return false;
      }
      return true;
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'discord_edit_message_failed', `Network error: ${errMsg}`);
      return false;
    }
  }

  async createForumChannel(input: {
    guildId?: string;
    name: string;
    parentId?: string;
    topic?: string;
  }): Promise<{ channelId: string; name: string; type: number; parentId: string | null }> {
    const guildId = input.guildId?.trim() || this.config.guildId?.trim();
    if (!guildId) {
      throw new Error('Cannot create Forum channel: missing guildId.');
    }
    const safeSlug = input.name
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 100) || 'project-forum';

    const parentId = input.parentId?.trim() || undefined;
    const topic = input.topic?.trim() ? truncate(input.topic.trim(), 1024) : undefined;
    const url = `${this.config.apiBaseUrl}/guilds/${guildId}/channels`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.config.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: safeSlug,
        type: 15,
        ...(parentId ? { parent_id: parentId } : {}),
        ...(topic ? { topic } : {}),
      }),
    });

    if (res.status === 403) {
      throw new Error(
        'Missing Discord "Manage Channels" permission to create Forum channel (create the Forum manually and run /project bind with channel option).',
      );
    }

    if (!res.ok) {
      const errText = redactSecrets((await res.text()).slice(0, 300));
      throw new Error(`Discord API create forum channel failed (HTTP ${res.status}): ${errText}`);
    }

    const data = await res.json() as {
      id?: unknown;
      name?: unknown;
      type?: unknown;
      parent_id?: unknown;
    };
    if (typeof data?.id !== 'string' || !data.id) {
      throw new Error('Discord API returned invalid forum channel JSON without string "id".');
    }

    const resolvedName = typeof data.name === 'string' && data.name ? data.name : safeSlug;
    const resolvedParentId = typeof data.parent_id === 'string' && data.parent_id
      ? data.parent_id
      : (parentId ?? null);
    const resolvedType = typeof data.type === 'number' ? data.type : 15;

    this.cacheChannelInfo({
      id: data.id,
      type: resolvedType,
      parentId: resolvedParentId,
      name: resolvedName,
    });

    return {
      channelId: data.id,
      name: resolvedName,
      type: resolvedType,
      parentId: resolvedParentId,
    };
  }

  async listGuildChannels(guildId?: string): Promise<DiscordChannelInfo[]> {
    const resolvedGuildId = guildId?.trim() || this.config.guildId?.trim();
    if (!resolvedGuildId) {
      throw new Error('Cannot list guild channels: missing guildId.');
    }
    const url = `${this.config.apiBaseUrl}/guilds/${resolvedGuildId}/channels`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bot ${this.config.botToken}`,
      },
    });
    if (!res.ok) {
      const errText = redactSecrets((await res.text()).slice(0, 300));
      throw new Error(`Discord API list guild channels failed (HTTP ${res.status}): ${errText}`);
    }
    const raw = await res.json();
    if (!Array.isArray(raw)) {
      throw new Error('Discord API returned invalid guild channels payload (expected array).');
    }
    const out: DiscordChannelInfo[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as {
        id?: unknown;
        type?: unknown;
        parent_id?: unknown;
        name?: unknown;
      };
      if (typeof rec.id !== 'string' || !rec.id.trim()) continue;
      const info: DiscordChannelInfo = {
        id: rec.id.trim(),
        ...(typeof rec.type === 'number' ? { type: rec.type } : {}),
        parentId: typeof rec.parent_id === 'string' && rec.parent_id.trim()
          ? rec.parent_id.trim()
          : null,
        ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
      };
      this.cacheChannelInfo(info);
      out.push(info);
    }
    return out;
  }

  async createForumPost(
    forumChannelId: string,
    name: string,
    payload: string | Record<string, unknown> | DiscordMessagePayload,
  ): Promise<{ threadId: string; parentId: string; messageId: string; name: string }> {
    const targetForumId = forumChannelId.trim();
    if (!targetForumId) {
      throw new Error('createForumPost requires a non-empty forumChannelId.');
    }
    const safeName = truncate(name.trim() || 'Skill Proposal', DISCORD_THREAD_NAME_MAX_LEN);
    const url = `${this.config.apiBaseUrl}/channels/${targetForumId}/threads`;
    const body = {
      name: safeName,
      message: this.normalizeOutboundMessagePayload(payload),
    };
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.config.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = redactSecrets((await res.text()).slice(0, 300));
      throw new Error(`Discord API create forum post failed (HTTP ${res.status}): ${errText}`);
    }

    const data = await res.json() as {
      id?: unknown;
      parent_id?: unknown;
      name?: unknown;
      type?: unknown;
      message?: { id?: unknown } | null;
    };
    if (typeof data?.id !== 'string' || !data.id) {
      throw new Error('Discord API returned invalid forum post JSON without string "id".');
    }

    const threadId = data.id;
    const parentId = typeof data.parent_id === 'string' && data.parent_id
      ? data.parent_id
      : targetForumId;
    const resolvedName = typeof data.name === 'string' && data.name ? data.name : safeName;
    const messageId = typeof data.message?.id === 'string' && data.message.id
      ? data.message.id
      : threadId;
    const resolvedType = typeof data.type === 'number' ? data.type : 11;

    this.cacheChannelInfo({
      id: threadId,
      type: resolvedType,
      parentId,
      name: resolvedName,
    });

    return {
      threadId,
      parentId,
      messageId,
      name: resolvedName,
    };
  }

  async createThreadFromMessage(
    channelId: string,
    messageId: string,
    name: string,
  ): Promise<{ threadId: string; parentId: string; name: string }> {
    const targetChannelId = channelId.trim();
    const targetMessageId = messageId.trim();
    if (!targetChannelId || !targetMessageId) {
      throw new Error('createThreadFromMessage requires non-empty channelId and messageId.');
    }
    const safeName = truncate(name.trim() || 'Task Thread', DISCORD_THREAD_NAME_MAX_LEN);
    const url = `${this.config.apiBaseUrl}/channels/${targetChannelId}/messages/${targetMessageId}/threads`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.config.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: safeName }),
    });

    if (!res.ok) {
      const errText = redactSecrets((await res.text()).slice(0, 300));
      throw new Error(`Discord API create thread failed (HTTP ${res.status}): ${errText}`);
    }

    const data = await res.json() as { id?: unknown; parent_id?: unknown; name?: unknown; type?: unknown };
    if (typeof data?.id !== 'string' || !data.id) {
      throw new Error('Discord API returned invalid thread JSON without string "id".');
    }

    const parentId = typeof data.parent_id === 'string' && data.parent_id
      ? data.parent_id
      : targetChannelId;
    const threadName = typeof data.name === 'string' && data.name ? data.name : safeName;
    this.cacheChannelInfo({
      id: data.id,
      type: typeof data.type === 'number' ? data.type : 11,
      parentId,
      name: threadName,
    });

    return {
      threadId: data.id,
      parentId,
      name: threadName,
    };
  }

  async createThreadInChannel(
    channelId: string,
    name: string,
  ): Promise<{ threadId: string; parentId: string; name: string }> {
    const targetChannelId = channelId.trim();
    if (!targetChannelId) {
      throw new Error('createThreadInChannel requires a non-empty channelId.');
    }
    const safeName = truncate(name.trim() || 'Task Thread', DISCORD_THREAD_NAME_MAX_LEN);
    const url = `${this.config.apiBaseUrl}/channels/${targetChannelId}/threads`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.config.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: safeName,
        type: 11,
        auto_archive_duration: 1440,
      }),
    });

    if (!res.ok) {
      const errText = redactSecrets((await res.text()).slice(0, 300));
      throw new Error(`Discord API create thread failed (HTTP ${res.status}): ${errText}`);
    }

    const data = await res.json() as { id?: unknown; parent_id?: unknown; name?: unknown; type?: unknown };
    if (typeof data?.id !== 'string' || !data.id) {
      throw new Error('Discord API returned invalid thread JSON without string "id".');
    }

    const parentId = typeof data.parent_id === 'string' && data.parent_id
      ? data.parent_id
      : targetChannelId;
    const threadName = typeof data.name === 'string' && data.name ? data.name : safeName;
    this.cacheChannelInfo({
      id: data.id,
      type: typeof data.type === 'number' ? data.type : 11,
      parentId,
      name: threadName,
    });

    return {
      threadId: data.id,
      parentId,
      name: threadName,
    };
  }

  async getChannelInfo(channelId: string): Promise<DiscordChannelInfo | null> {
    const targetChannelId = channelId.trim();
    if (!targetChannelId) return null;

    const cached = this.channelInfoCache.get(targetChannelId);
    if (cached && (Date.now() - cached.fetchedAtMs) < this.channelCacheTtlMs) {
      return cached.info;
    }

    const url = `${this.config.apiBaseUrl}/channels/${targetChannelId}`;
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bot ${this.config.botToken}`,
        },
      });
      if (!res.ok) {
        const errText = redactSecrets((await res.text()).slice(0, 200));
        this.onLog('warn', 'discord_get_channel_failed', `HTTP ${res.status}: ${errText}`);
        return null;
      }
      const data = await res.json() as {
        id?: unknown;
        type?: unknown;
        parent_id?: unknown;
        name?: unknown;
      };
      const info: DiscordChannelInfo = {
        id: typeof data?.id === 'string' && data.id ? data.id : targetChannelId,
        ...(typeof data?.type === 'number' ? { type: data.type } : {}),
        parentId: typeof data?.parent_id === 'string' && data.parent_id ? data.parent_id : null,
        ...(typeof data?.name === 'string' && data.name ? { name: data.name } : {}),
      };
      this.cacheChannelInfo(info);
      return info;
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('warn', 'discord_get_channel_failed', `Network error: ${errMsg}`);
      return null;
    }
  }

  private async handleMessageCreate(msg: Record<string, unknown>): Promise<void> {
    if (!this.onMessageCreate) return;
    if (msg.webhook_id !== undefined && msg.webhook_id !== null && msg.webhook_id !== '') {
      return;
    }

    const author = msg.author as { id?: unknown; username?: unknown; bot?: unknown } | undefined;
    if (!author || author.bot === true) {
      return;
    }

    const content = typeof msg.content === 'string' ? msg.content.trim() : '';
    const attachments = parseDiscordMessageAttachments(msg.attachments);
    if (!content && attachments.length === 0) {
      return;
    }

    const messageId = typeof msg.id === 'string' ? msg.id : '';
    const channelId = typeof msg.channel_id === 'string' ? msg.channel_id : '';
    const guildId = typeof msg.guild_id === 'string' && msg.guild_id ? msg.guild_id : undefined;
    const authorId = typeof author.id === 'string' ? author.id : '';
    const authorUsername = typeof author.username === 'string' && author.username
      ? author.username
      : undefined;

    if (!messageId || !channelId) {
      return;
    }

    if (guildId && this.config.guildId && guildId !== this.config.guildId) {
      this.onLog('warn', 'discord_message_wrong_guild', `Ignored MESSAGE_CREATE from unexpected guild ${guildId}.`);
      return;
    }

    // Fail-closed authorization: only allowlisted users may drive tasks via MESSAGE_CREATE.
    if (!authorId || !this.config.allowedUserIds.has(authorId)) {
      this.onLog(
        'warn',
        'discord_message_unauthorized',
        `Blocked MESSAGE_CREATE from unauthorized user ${authorId || 'unknown'}.`,
      );
      return;
    }

    try {
      await this.onMessageCreate({
        messageId,
        channelId,
        ...(guildId ? { guildId } : {}),
        authorId,
        ...(authorUsername ? { authorUsername } : {}),
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'discord_message_handler_error', `MESSAGE_CREATE handler failed: ${safeMsg}`);
    }
  }

  async sendChannelMessage(content: string): Promise<boolean> {
    const url = `${this.config.apiBaseUrl}/channels/${this.config.channelId}/messages`;
    const safeContent = truncate(content, DISCORD_MESSAGE_CONTENT_MAX_LEN);
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${this.config.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: safeContent }),
      });
      if (!res.ok) {
        const errText = redactSecrets((await res.text()).slice(0, 200));
        this.onLog('error', 'discord_send_message_failed', `HTTP ${res.status}: ${errText}`);
        return false;
      }
      return true;
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'discord_send_message_failed', `Network error: ${errMsg}`);
      return false;
    }
  }

  async editOriginalInteractionMessage(
    interactionToken: string,
    payload: Record<string, unknown>,
    opts: { applicationId?: string } = {},
  ): Promise<boolean> {
    const appId = opts.applicationId?.trim() || this.config.applicationId;
    if (!appId || !interactionToken) {
      this.onLog('warn', 'discord_edit_original_missing_target', 'Cannot edit original interaction response without applicationId and interactionToken.');
      return false;
    }
    const url = `${this.config.apiBaseUrl}/webhooks/${appId}/${interactionToken}/messages/@original`;
    try {
      const res = await this.inEditOrder(url, () => fetchIdempotentWithRetry(this.editFetch, url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }));
      if (!res.ok) {
        const errText = redactSecrets((await res.text()).slice(0, 200));
        this.onLog('error', 'discord_edit_original_failed', `HTTP ${res.status}: ${errText}`);
        return false;
      }
      return true;
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'discord_edit_original_failed', `Network error: ${errMsg}`);
      return false;
    }
  }

  async sendFollowupMessage(
    interactionToken: string,
    content: string,
    opts: {
      applicationId?: string;
      ephemeral?: boolean;
      embeds?: Record<string, unknown>[];
      components?: Array<Record<string, unknown> | { type: 1; components: unknown[] }>;
    } = {},
  ): Promise<boolean> {
    const appId = opts.applicationId?.trim() || this.config.applicationId;
    if (!appId || !interactionToken) {
      this.onLog('warn', 'discord_followup_missing_target', 'Cannot send follow-up without applicationId and interactionToken.');
      return false;
    }
    const url = `${this.config.apiBaseUrl}/webhooks/${appId}/${interactionToken}`;
    const safeContent = truncate(content, DISCORD_MESSAGE_CONTENT_MAX_LEN);
    const body: Record<string, unknown> = {
      content: safeContent,
      ...(opts.embeds && opts.embeds.length > 0 ? { embeds: opts.embeds } : {}),
      ...(opts.components && opts.components.length > 0 ? { components: opts.components } : {}),
      ...(opts.ephemeral ? { flags: 64 } : {}),
    };
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errText = redactSecrets((await res.text()).slice(0, 200));
        this.onLog('error', 'discord_followup_failed', `HTTP ${res.status}: ${errText}`);
        return false;
      }
      return true;
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'discord_followup_failed', `Network error: ${errMsg}`);
      return false;
    }
  }

  private async handleInteraction(interaction: Record<string, unknown>): Promise<void> {
    if (interaction.type === 2) {
      await this.handleSlashCommand(interaction);
      return;
    }
    // Only handle message component button clicks (type 3).
    if (interaction.type !== 3) return;

    const interactionId = typeof interaction.id === 'string' ? interaction.id : '';
    const interactionToken = typeof interaction.token === 'string' ? interaction.token : '';
    const data = interaction.data as { custom_id?: unknown } | undefined;
    const customId = typeof data?.custom_id === 'string' ? data.custom_id : '';
    if (!interactionId || !interactionToken || !customId) {
      return;
    }

    const memberUser = (interaction.member as { user?: { id?: unknown; username?: unknown; bot?: unknown } } | undefined)?.user;
    const directUser = interaction.user as { id?: unknown; username?: unknown; bot?: unknown } | undefined;
    const isBot = memberUser?.bot === true || directUser?.bot === true;
    const actorId = typeof memberUser?.id === 'string'
      ? memberUser.id
      : typeof directUser?.id === 'string'
        ? directUser.id
        : '';
    const username = typeof memberUser?.username === 'string'
      ? memberUser.username
      : typeof directUser?.username === 'string'
        ? directUser.username
        : undefined;
    const channelId = typeof interaction.channel_id === 'string' ? interaction.channel_id : '';

    if (customId === COPY_COMMAND_CUSTOM_ID) {
      // Reads the command back from the message itself, so the button keeps working after a restart.
      const allowed = !isBot && actorId !== '' && this.config.allowedUserIds.has(actorId);
      const command = unframeCommand((interaction.message as { content?: unknown } | undefined)?.content);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64 | 4, // only the clicker sees it; no link previews
          content: !allowed
            ? 'Unauthorized: your Discord user ID is not in DISCORD_ALLOWED_USER_IDS.'
            : command ?? 'Không đọc được lệnh trong tin nhắn này.',
          allowed_mentions: { parse: [] },
        },
      });
      return;
    }

    const parsedStop = parseTaskStopCustomId(customId);
    if (parsedStop) {
      if (isBot) {
        this.onLog('warn', 'discord_task_stop_bot_blocked', `Blocked task stop click from bot user ${actorId || 'unknown'}.`);
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Rejected: bot accounts are not permitted to stop tasks.',
          },
        });
        return;
      }

      const guildId = typeof interaction.guild_id === 'string' ? interaction.guild_id : '';
      if (guildId && this.config.guildId && guildId !== this.config.guildId) {
        this.onLog('warn', 'discord_task_stop_wrong_guild', `Blocked task stop click from unexpected guild ${guildId}.`);
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Invalid guild: task actions are restricted to the configured guild.',
          },
        });
        return;
      }

      if (this.isAllowedChannel && (!channelId || !(await this.checkChannelAllowed(channelId)))) {
        this.onLog(
          'warn',
          'discord_task_stop_wrong_channel',
          `Blocked task stop click from unexpected channel ${channelId || 'unknown'}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Invalid channel: task stop actions are only allowed in configured or bound channels.',
          },
        });
        return;
      }

      if (!actorId || !this.config.allowedUserIds.has(actorId)) {
        this.onLog('warn', 'discord_task_stop_unauthorized', `Blocked task stop click from unauthorized user ${actorId || 'unknown'}.`);
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Unauthorized: your Discord user ID is not in DISCORD_ALLOWED_USER_IDS.',
          },
        });
        return;
      }

      if (!this.onTaskStop) {
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Task stop handler is not enabled on this instance.',
          },
        });
        return;
      }

      const msgObj = interaction.message as { id?: unknown } | undefined;
      const messageId = typeof msgObj?.id === 'string' && msgObj.id ? msgObj.id : undefined;

      const outcome = await this.onTaskStop({
        taskId: parsedStop.taskId,
        channelId,
        ...(messageId ? { messageId } : {}),
        userId: actorId,
        ...(username ? { username } : {}),
        interactionId,
        interactionToken,
      });

      if (outcome.accepted && outcome.updatedCard) {
        await this.respondInteraction(interactionId, interactionToken, {
          type: 7,
          data: outcome.updatedCard,
        });
        return;
      }

      const content = truncate(
        outcome.message ?? (outcome.accepted
          ? `Stop requested for task ${parsedStop.taskId}.`
          : `Task ${parsedStop.taskId} cannot be stopped.`),
        DISCORD_MESSAGE_CONTENT_MAX_LEN,
      );
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content,
        },
      });
      return;
    }

    const parsedPanel = parsePanelCustomId(customId);
    if (parsedPanel) {
      if (isBot) {
        this.onLog(
          'warn',
          'discord_panel_bot_blocked',
          `Blocked panel interaction from bot user ${actorId || 'unknown'}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Rejected: bot accounts are not permitted to use control panels.',
          },
        });
        return;
      }

      const guildId = typeof interaction.guild_id === 'string' ? interaction.guild_id : '';
      if (guildId && this.config.guildId && guildId !== this.config.guildId) {
        this.onLog(
          'warn',
          'discord_panel_wrong_guild',
          `Blocked panel interaction from unexpected guild ${guildId}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Invalid guild: panel actions are restricted to the configured guild.',
          },
        });
        return;
      }

      if (!channelId || !(await this.checkChannelAllowed(channelId))) {
        this.onLog(
          'warn',
          'discord_panel_wrong_channel',
          `Blocked panel interaction from unexpected channel ${channelId || 'unknown'}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Invalid channel: panel actions are only allowed in configured or bound channels.',
          },
        });
        return;
      }

      if (!actorId || !this.config.allowedUserIds.has(actorId)) {
        this.onLog(
          'warn',
          'discord_panel_unauthorized',
          `Blocked panel interaction from unauthorized user ${actorId || 'unknown'}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Unauthorized: your Discord user ID is not in DISCORD_ALLOWED_USER_IDS.',
          },
        });
        return;
      }

      if (!this.onPanelAction) {
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Panel action handler is not enabled on this instance.',
          },
        });
        return;
      }

      const msgObj = interaction.message as { id?: unknown; content?: unknown } | undefined;
      const messageId = typeof msgObj?.id === 'string' && msgObj.id ? msgObj.id : undefined;
      const messageContent = typeof msgObj?.content === 'string' ? msgObj.content : undefined;
      const rawValues = (interaction.data as { values?: unknown } | undefined)?.values;
      const values = Array.isArray(rawValues)
        ? rawValues.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined;

      const actionPromise = Promise.resolve(this.onPanelAction({
        scope: parsedPanel.scope,
        ...(typeof interaction.locale === 'string' ? { locale: interaction.locale } : {}),
        action: parsedPanel.action,
        ...(parsedPanel.target ? { target: parsedPanel.target } : {}),
        ...(values && values.length > 0 ? { values } : {}),
        channelId,
        ...(messageId ? { messageId } : {}),
        ...(messageContent !== undefined ? { messageContent } : {}),
        userId: actorId,
        ...(username ? { username } : {}),
        interactionId,
        interactionToken,
      }));

      let deferred = false;
      let outcome: PanelActionOutcome;
      const canDefer = Boolean(this.config.applicationId && interactionToken);
      if (canDefer) {
        const DEFER_SENTINEL = Symbol('defer');
        let deferTimer: ReturnType<typeof setTimeout> | undefined;
        const raced = await Promise.race([
          actionPromise,
          new Promise<typeof DEFER_SENTINEL>((resolve) => {
            deferTimer = setTimeout(() => resolve(DEFER_SENTINEL), 1_500);
            deferTimer.unref?.();
          }),
        ]);
        if (deferTimer) clearTimeout(deferTimer);
        if (raced === DEFER_SENTINEL) {
          deferred = true;
          await this.respondInteraction(interactionId, interactionToken, { type: 6 });
          outcome = await actionPromise;
        } else {
          outcome = raced;
        }
      } else {
        outcome = await actionPromise;
      }

      const sendEphemeralCardFollowup = (card: DiscordMessagePayload) =>
        this.sendFollowupMessage(interactionToken, card.content ?? '', {
          ephemeral: true,
          ...(card.embeds ? { embeds: card.embeds as Record<string, unknown>[] } : {}),
          ...(card.components ? { components: card.components as Array<Record<string, unknown>> } : {}),
        });

      if (deferred) {
        if (outcome.accepted && outcome.updatedCard) {
          await this.editOriginalInteractionMessage(
            interactionToken,
            outcome.updatedCard as Record<string, unknown>,
          );
          if (outcome.ephemeralCard) {
            await sendEphemeralCardFollowup(outcome.ephemeralCard);
          } else if (outcome.message) {
            await this.sendFollowupMessage(interactionToken, outcome.message, { ephemeral: true });
          }
        } else if (outcome.ephemeralCard) {
          await sendEphemeralCardFollowup(outcome.ephemeralCard);
        } else if (outcome.message) {
          await this.sendFollowupMessage(interactionToken, outcome.message, { ephemeral: true });
        }
        return;
      }

      if (outcome.accepted && outcome.updatedCard) {
        await this.respondInteraction(interactionId, interactionToken, {
          type: 7,
          data: outcome.updatedCard,
        });
        if (outcome.ephemeralCard) {
          await sendEphemeralCardFollowup(outcome.ephemeralCard);
        } else if (outcome.message) {
          await this.sendFollowupMessage(interactionToken, outcome.message, { ephemeral: true });
        }
        return;
      }

      if (outcome.ephemeralCard) {
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            ...outcome.ephemeralCard,
            flags: 64,
          },
        });
        return;
      }

      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: truncate(
            outcome.message ?? (outcome.accepted ? 'Đã cập nhật.' : 'Thao tác không hợp lệ.'),
            DISCORD_MESSAGE_CONTENT_MAX_LEN,
          ),
        },
      });
      return;
    }

    const parsedProposal = parseProposalCustomId(customId);
    if (parsedProposal) {
      if (isBot) {
        this.onLog(
          'warn',
          'discord_proposal_bot_blocked',
          `Blocked proposal click from bot user ${actorId || 'unknown'}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Rejected: bot accounts are not permitted to decide proposals.',
          },
        });
        return;
      }

      const guildId = typeof interaction.guild_id === 'string' ? interaction.guild_id : '';
      if (guildId && this.config.guildId && guildId !== this.config.guildId) {
        this.onLog(
          'warn',
          'discord_proposal_wrong_guild',
          `Blocked proposal click from unexpected guild ${guildId}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Invalid guild: proposal actions are restricted to the configured guild.',
          },
        });
        return;
      }

      if (!channelId || !(await this.checkChannelAllowed(channelId))) {
        this.onLog(
          'warn',
          'discord_proposal_wrong_channel',
          `Blocked proposal click from unexpected channel ${channelId || 'unknown'}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Invalid channel: proposal actions are only allowed in configured or bound channels.',
          },
        });
        return;
      }

      if (!actorId || !this.config.allowedUserIds.has(actorId)) {
        this.onLog(
          'warn',
          'discord_proposal_unauthorized',
          `Blocked proposal click from unauthorized user ${actorId || 'unknown'}.`,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Unauthorized: your Discord user ID is not in DISCORD_ALLOWED_USER_IDS.',
          },
        });
        return;
      }

      if (!this.onProposalDecision) {
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: 'Proposal decision handler is not enabled on this instance.',
          },
        });
        return;
      }

      const msgObj = interaction.message as { id?: unknown } | undefined;
      const messageId = typeof msgObj?.id === 'string' && msgObj.id ? msgObj.id : undefined;
      const rawValues = (interaction.data as { values?: unknown } | undefined)?.values;
      const values = Array.isArray(rawValues)
        ? rawValues.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined;

      const decisionPromise = Promise.resolve(this.onProposalDecision({
        proposalId: parsedProposal.proposalId,
        action: parsedProposal.action,
        ...(values && values.length > 0 ? { values } : {}),
        channelId,
        ...(messageId ? { messageId } : {}),
        userId: actorId,
        ...(username ? { username } : {}),
        interactionId,
        interactionToken,
      }));

      let deferred = false;
      let outcome: ProposalDecisionOutcome;
      const canDefer = Boolean(this.config.applicationId && interactionToken);
      if (canDefer) {
        const DEFER_SENTINEL = Symbol('defer');
        let deferTimer: ReturnType<typeof setTimeout> | undefined;
        const raced = await Promise.race([
          decisionPromise,
          new Promise<typeof DEFER_SENTINEL>((resolve) => {
            deferTimer = setTimeout(() => resolve(DEFER_SENTINEL), 1_500);
            deferTimer.unref?.();
          }),
        ]);
        if (deferTimer) clearTimeout(deferTimer);
        if (raced === DEFER_SENTINEL) {
          deferred = true;
          await this.respondInteraction(interactionId, interactionToken, { type: 6 });
          outcome = await decisionPromise;
        } else {
          outcome = raced;
        }
      } else {
        outcome = await decisionPromise;
      }

      if (deferred) {
        if (!outcome.accepted || !outcome.decision) {
          const prefix = 'Từ chối thao tác đề xuất: ';
          const safeReason = truncate(
            outcome.reason ?? 'đề xuất không còn ở trạng thái chờ duyệt.',
            DISCORD_MESSAGE_CONTENT_MAX_LEN - prefix.length,
          );
          await this.sendFollowupMessage(interactionToken, `${prefix}${safeReason}`, {
            ephemeral: true,
          });
          return;
        }
        const patchCard =
          outcome.updatedCard
          ?? (outcome.decision !== 'reviewing' && outcome.decision !== 'updated'
            ? buildProposalResolvedCardUpdate({
                proposalId: parsedProposal.proposalId,
                title: outcome.title ?? parsedProposal.proposalId,
                decision: outcome.decision,
                decidedBy: actorId,
                ...(outcome.reason ? { note: outcome.reason } : {}),
              })
            : undefined);
        if (patchCard) {
          await this.editOriginalInteractionMessage(interactionToken, patchCard);
        } else if (outcome.reason) {
          await this.sendFollowupMessage(interactionToken, outcome.reason, { ephemeral: true });
        }
        return;
      }

      if (!outcome.accepted || !outcome.decision) {
        const prefix = 'Từ chối thao tác đề xuất: ';
        const safeReason = truncate(
          outcome.reason ?? 'đề xuất không còn ở trạng thái chờ duyệt.',
          DISCORD_MESSAGE_CONTENT_MAX_LEN - prefix.length,
        );
        await this.respondInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            flags: 64,
            content: `${prefix}${safeReason}`,
          },
        });
        return;
      }

      if (outcome.decision === 'reviewing' || outcome.decision === 'updated') {
        if (outcome.updatedCard) {
          await this.respondInteraction(interactionId, interactionToken, {
            type: 7,
            data: outcome.updatedCard,
          });
        } else {
          await this.respondInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              flags: 64,
              content: outcome.reason ?? 'Đang nhờ Antigravity thẩm định ảnh hưởng...',
            },
          });
        }
        return;
      }

      const updatedCard = outcome.updatedCard ?? buildProposalResolvedCardUpdate({
        proposalId: parsedProposal.proposalId,
        title: outcome.title ?? parsedProposal.proposalId,
        decision: outcome.decision,
        decidedBy: actorId,
        ...(outcome.reason ? { note: outcome.reason } : {}),
      });
      await this.respondInteraction(interactionId, interactionToken, {
        type: 7,
        data: updatedCard,
      });
      return;
    }

    const preExec = parsePreExecCustomId(customId);
    const parsed = preExec ? null : parseHitlCustomId(customId);
    if (!parsed && !preExec) {
      return;
    }

    if (isBot) {
      this.onLog('warn', 'discord_hitl_bot_blocked', `Blocked HITL click from bot user ${actorId || 'unknown'}.`);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Rejected: bot accounts are not permitted to resolve HITL actions.',
        },
      });
      return;
    }

    const hitlGuildId = typeof interaction.guild_id === 'string' ? interaction.guild_id : '';
    if (hitlGuildId && this.config.guildId && hitlGuildId !== this.config.guildId) {
      this.onLog('warn', 'discord_hitl_wrong_guild', `Blocked HITL click from unexpected guild ${hitlGuildId}.`);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Invalid guild: HITL actions are restricted to the configured guild.',
        },
      });
      return;
    }

    // Fail-closed channel check: allow configured channel or tracked bound project channels/threads.
    if (!channelId || !(await this.checkChannelAllowed(channelId))) {
      this.onLog(
        'warn',
        'discord_hitl_wrong_channel',
        `Blocked HITL click from unexpected channel ${channelId || 'unknown'}.`,
      );
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Invalid channel: HITL actions are only allowed in the configured channel.',
        },
      });
      return;
    }

    // Fail-closed authorization: only explicitly allowlisted Discord user IDs may resolve HITL.
    if (!actorId || !this.config.allowedUserIds.has(actorId)) {
      this.onLog('warn', 'discord_hitl_unauthorized', `Blocked HITL click from unauthorized user ${actorId || 'unknown'}.`);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Unauthorized: your Discord user ID is not in DISCORD_ALLOWED_USER_IDS.',
        },
      });
      return;
    }

    if (preExec) {
      const accepted = this.onPreExecDecision?.(preExec.requestId, preExec.approved, actorId) === true;
      await this.respondInteraction(interactionId, interactionToken, accepted
        ? {
            type: 7,
            data: {
              content: `${preExec.approved ? '✅ Đã cho chạy' : '🚫 Đã từ chối'} bởi <@${actorId}>.`,
              components: [],
            },
          }
        : { type: 4, data: { flags: 64, content: 'Yêu cầu này đã hết hạn hoặc đã được xử lý.' } });
      return;
    }
    if (!parsed) return;

    const decisionEvent: HitlDecisionEvent = {
      hitlId: parsed.hitlId,
      action: parsed.action,
      userId: actorId,
      ...(username ? { username } : {}),
      interactionId,
      interactionToken,
    };

    const outcome = await this.onHitlDecision(decisionEvent);

    if (!outcome.accepted || !outcome.decision) {
      const prefix = 'HITL action ignored: ';
      const safeReason = truncate(
        outcome.reason ?? 'item is no longer pending.',
        DISCORD_MESSAGE_CONTENT_MAX_LEN - prefix.length,
      );
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: `${prefix}${safeReason}`,
        },
      });
      return;
    }

    const originalEmbed = extractOriginalEmbedFromMessage(interaction.message);
    await this.respondInteraction(interactionId, interactionToken, {
      type: 7,
      data: buildResolvedCardUpdate({
        hitlId: parsed.hitlId,
        decision: outcome.decision,
        decidedBy: actorId,
        ...(originalEmbed ? { originalEmbed } : {}),
      }),
    });
    this.onHitlResolved?.(decisionEvent, outcome);
  }

  private async handleSlashCommand(interaction: Record<string, unknown>): Promise<void> {
    const interactionId = typeof interaction.id === 'string' ? interaction.id : '';
    const interactionToken = typeof interaction.token === 'string' ? interaction.token : '';
    if (!interactionId || !interactionToken) {
      this.onLog('warn', 'discord_slash_invalid_frame', 'Ignored type=2 interaction missing id or token.');
      return;
    }

    if (!this.onSlashCommand || !this.config.guildId || !this.config.applicationId) {
      this.onLog('warn', 'discord_slash_disabled', 'Blocked slash command: slash commands are disabled or misconfigured.');
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Slash commands are disabled on this instance.',
        },
      });
      return;
    }

    const memberUser = (interaction.member as { user?: { id?: unknown; username?: unknown; bot?: unknown } } | undefined)?.user;
    const directUser = interaction.user as { id?: unknown; username?: unknown; bot?: unknown } | undefined;
    const isBot = memberUser?.bot === true || directUser?.bot === true;
    const actorId = typeof memberUser?.id === 'string'
      ? memberUser.id
      : typeof directUser?.id === 'string'
        ? directUser.id
        : '';
    const username = typeof memberUser?.username === 'string'
      ? memberUser.username
      : typeof directUser?.username === 'string'
        ? directUser.username
        : undefined;

    if (isBot) {
      this.onLog('warn', 'discord_slash_bot_blocked', `Blocked slash command from bot user ${actorId || 'unknown'}.`);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Rejected: bot accounts are not permitted to invoke commands.',
        },
      });
      return;
    }

    const guildId = typeof interaction.guild_id === 'string' ? interaction.guild_id : '';
    if (!guildId || guildId !== this.config.guildId) {
      this.onLog('warn', 'discord_slash_wrong_guild', `Blocked slash command from unexpected guild ${guildId || 'unknown'}.`);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Invalid guild: slash commands are restricted to the configured guild.',
        },
      });
      return;
    }

    const data = interaction.data as {
      name?: unknown;
      options?: unknown;
    } | undefined;
    const rawName = typeof data?.name === 'string' ? data.name.trim().toLowerCase() : '';

    let subcommand: string | undefined;
    const parsedOptions: Record<string, string> = {};
    if (Array.isArray(data?.options)) {
      for (const opt of data.options) {
        if (!opt || typeof opt !== 'object') continue;
        const rec = opt as { name?: unknown; type?: unknown; value?: unknown; options?: unknown };
        if (rec.type === 1 && typeof rec.name === 'string') {
          subcommand = rec.name.trim().toLowerCase();
          if (Array.isArray(rec.options)) {
            for (const subOpt of rec.options) {
              if (!subOpt || typeof subOpt !== 'object') continue;
              const srec = subOpt as { name?: unknown; value?: unknown };
              if (typeof srec.name === 'string' && typeof srec.value === 'string') {
                parsedOptions[srec.name] = srec.value;
              }
            }
          }
        } else if (typeof rec.name === 'string' && typeof rec.value === 'string') {
          parsedOptions[rec.name] = rec.value;
        }
      }
    }

    const channelId = typeof interaction.channel_id === 'string' ? interaction.channel_id : '';
    const isBindOrForum =
      rawName === 'help' ||
      (rawName === 'project' && (subcommand === 'bind' || subcommand === 'forum'));
    const channelAllowed = isBindOrForum
      ? Boolean(channelId)
      : await this.checkChannelAllowed(channelId);
    if (!channelAllowed) {
      this.onLog('warn', 'discord_slash_wrong_channel', `Blocked slash command from unexpected channel ${channelId || 'unknown'}.`);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Invalid channel: slash commands are only allowed in the configured channel.',
        },
      });
      return;
    }

    if (!actorId || !this.config.allowedUserIds.has(actorId)) {
      this.onLog('warn', 'discord_slash_unauthorized', `Blocked slash command from unauthorized user ${actorId || 'unknown'}.`);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: 'Unauthorized: your Discord user ID is not in DISCORD_ALLOWED_USER_IDS.',
        },
      });
      return;
    }

    if (!VALID_SLASH_COMMANDS.has(rawName)) {
      this.onLog('warn', 'discord_slash_unknown_command', `Blocked unknown slash command "${redactSecrets(rawName || 'empty')}".`);
      await this.respondInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          flags: 64,
          content: `Unknown command. Supported: ${SLASH_COMMAND_NAMES.map((n) => `/${n}`).join(', ')}.`,
        },
      });
      return;
    }

    const applicationId = typeof interaction.application_id === 'string' && interaction.application_id
      ? interaction.application_id
      : this.config.applicationId;

    const shouldDeferEphemeral =
      EPHEMERAL_DEFER_SLASH_COMMANDS.has(rawName) ||
      (rawName === 'project' && (
        subcommand === 'kanban' ||
        (subcommand === 'config' && !parsedOptions.mode && !parsedOptions.isolation && !parsedOptions.busy)
      )) ||
      (rawName === 'worktree' && (subcommand === 'list' || subcommand === 'inspect')) ||
      (rawName === 'memory' && (
        subcommand === 'view' ||
        subcommand === 'find' ||
        (subcommand === 'profile' && (!parsedOptions.action || parsedOptions.action === 'view' || parsedOptions.action === 'proposals'))
      )) ||
      (rawName === 'skills' && (subcommand === 'list' || subcommand === 'audit' || subcommand === 'candidates' || subcommand === 'preview')) ||
      (rawName === 'radar' && (subcommand === 'status' || subcommand === 'list'));

    // Immediately send deferred ACK (type 5) well within Discord's 3-second deadline.
    await this.respondInteraction(
      interactionId,
      interactionToken,
      shouldDeferEphemeral ? { type: 5, data: { flags: 64 } } : { type: 5 },
    );

    const event: SlashCommandEvent = {
      commandName: rawName as SlashCommandName,
      ...(typeof interaction.locale === 'string' ? { locale: interaction.locale } : {}),
      ...(subcommand ? { subcommand } : {}),
      options: parsedOptions,
      guildId,
      channelId,
      userId: actorId,
      ...(username ? { username } : {}),
      interactionId,
      interactionToken,
      applicationId,
    };

    try {
      const response = await this.onSlashCommand(event);
      const parts = response.split ? splitDiscordMarkdown(response.content, 1900) : [response.content];
      for (const part of parts.slice(0, -1)) {
        await this.sendFollowupMessage(interactionToken, part, { applicationId, ephemeral: response.ephemeral });
      }
      await this.sendFollowupMessage(interactionToken, parts.at(-1) ?? response.content, {
        applicationId,
        ephemeral: response.ephemeral,
        embeds: response.embeds,
        components: response.components,
      });
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'discord_slash_handler_error', `Slash command /${rawName} failed: ${safeMsg}`);
      await this.sendFollowupMessage(
        interactionToken,
        `Command /${rawName} failed: ${safeMsg}`,
        { applicationId, ephemeral: true },
      );
    }
  }

  private async respondInteraction(
    interactionId: string,
    interactionToken: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const url = `${this.config.apiBaseUrl}/interactions/${interactionId}/${interactionToken}/callback`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errText = redactSecrets((await res.text()).slice(0, 200));
      this.onLog('error', 'discord_interaction_callback_failed', `HTTP ${res.status}: ${errText}`);
    }
  }

  private sendIdentifyOrResume(): void {
    if (this.sessionId && this.lastSeq !== null) {
      this.sendJson({
        op: OP_RESUME,
        d: {
          token: this.config.botToken,
          session_id: this.sessionId,
          seq: this.lastSeq,
        },
      });
      return;
    }

    this.sendJson({
      op: OP_IDENTIFY,
      d: {
        token: this.config.botToken,
        intents: this.intents,
        properties: {
          os: process.platform,
          browser: 'the-assistant',
          device: 'the-assistant',
        },
      },
    });
  }

  private startHeartbeat(intervalMs: number): void {
    this.stopHeartbeat();
    this.heartbeatAcked = true;
    this.sendJson({ op: OP_HEARTBEAT, d: this.lastSeq });

    const timer = setInterval(() => {
      if (!this.heartbeatAcked) {
        this.onLog('warn', 'discord_heartbeat_timeout', 'Missed Discord heartbeat ACK; reconnecting.');
        this.requestReconnect(4001, 'heartbeat_timeout');
        return;
      }
      this.heartbeatAcked = false;
      this.sendJson({ op: OP_HEARTBEAT, d: this.lastSeq });
    }, intervalMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.heartbeatTimer = timer;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private requestReconnect(closeCode: number, reason: string): void {
    if (this.closedByUser) return;
    this.stopHeartbeat();
    const socket = this.ws;
    // Detach immediately so stale close/message events from the old socket cannot interfere
    // or spawn duplicate reconnect loops, while still closing the old socket cleanly.
    this.ws = null;
    if (socket && socket.readyState !== WS_CLOSED) {
      try {
        socket.close(closeCode, reason);
      } catch {
        // Ignore close errors on already-closing/broken sockets.
      }
    }
    this.scheduleReconnect();
  }

  private handleSocketClose(event: unknown): void {
    const closeEvent = event as { code?: unknown; reason?: unknown } | null | undefined;
    const code = typeof closeEvent?.code === 'number' ? closeEvent.code : undefined;
    const reason = typeof closeEvent?.reason === 'string' && closeEvent.reason
      ? redactSecrets(closeEvent.reason.slice(0, 120))
      : undefined;

    if (code === 4007 || code === 4009) {
      this.sessionId = null;
      this.lastSeq = null;
      this.resumeGatewayUrl = null;
    }

    const fatalHint = code === undefined ? undefined : FATAL_GATEWAY_CLOSE_HINTS[code];
    if (!this.closedByUser && fatalHint) {
      // Retrying cannot succeed until the operator fixes the configuration and restarts.
      this.clearReconnectTimer();
      this.onLog('error', 'discord_ws_fatal', `Discord Gateway closed (code=${code}). ${fatalHint} Not reconnecting; restart after fixing.`);
      this.onFatal?.(code!);
      return;
    }

    if (!this.closedByUser) {
      this.onLog(
        'warn',
        'discord_ws_closed',
        `Discord Gateway WebSocket closed${code !== undefined ? ` (code=${code})` : ''}${reason ? `: ${reason}` : ''}.`,
      );
      this.scheduleReconnect();
    }
  }

  private resolveConnectUrl(): string {
    if (this.resumeGatewayUrl && this.sessionId && this.lastSeq !== null) {
      return this.resumeGatewayUrl;
    }
    return this.config.gatewayUrl;
  }

  private normalizeResumeGatewayUrl(rawUrl: string): string | null {
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      const isAllowed =
        parsed.protocol === 'wss:'
        || (parsed.protocol === 'ws:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'));
      if (!isAllowed) {
        return null;
      }
      if (!parsed.search) {
        try {
          const base = new URL(this.config.gatewayUrl);
          if (base.search) {
            parsed.search = base.search;
          }
        } catch {
          // Keep parsed resume URL as-is if base gatewayUrl lacks a valid search string.
        }
      }
      return parsed.toString();
    } catch {
      return null;
    }
  }

  private computeReconnectDelayMs(attempt: number): number {
    const exponent = Math.min(Math.max(0, attempt), 10);
    const baseDelay = Math.min(
      this.reconnectDelayMs * 2 ** exponent,
      this.maxReconnectDelayMs,
    );
    if (baseDelay <= 0 || this.reconnectJitterRatio <= 0) {
      return Math.floor(baseDelay);
    }
    const rawRand = this.randomFn();
    const rand = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0;
    const jitter = Math.floor(baseDelay * this.reconnectJitterRatio * rand);
    return Math.min(Math.floor(baseDelay) + jitter, this.maxReconnectDelayMs);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closedByUser) return;
    const attempt = this.reconnectAttempt;
    this.reconnectAttempt += 1;

    if (this.reconnectAttempt > 2 && this.resumeGatewayUrl) {
      this.resumeGatewayUrl = null;
    }

    const delayMs = this.computeReconnectDelayMs(attempt);
    this.onLog(
      'info',
      'discord_ws_reconnect_scheduled',
      `Scheduled Discord Gateway reconnect attempt ${attempt + 1} in ${delayMs}ms.`,
    );

    // Keep this timer ref'd (do NOT call timer.unref()) so the Node.js event loop stays alive
    // while waiting to reconnect after the WebSocket closes. disconnect() clears this timer.
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser) {
        this.connect();
      }
    }, delayMs);

    this.reconnectTimer = timer;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }
}

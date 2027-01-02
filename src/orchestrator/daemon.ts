import { QuotaHeadroom, isAgyNativeBucket, isClaudeSharedBucket } from './quota-headroom.ts';
import path from 'node:path';
import { ClaudeCodeCliAdapter } from '../adapters/claude-code-cli-adapter.ts';
import {
  AgyCliAdapter,
  CoreCliAdapter,
  type AgyCliAdapterOptions,
  type ClaudeCodeCliAdapterOptions,
  type CodexCliAdapterOptions,
} from '../adapters/index.ts';
import { AdapterRegistry, normalizeDriverKey } from '../adapters/registry.ts';
import type { CommandRunner, WorkerAdapter } from '../adapters/types.ts';
import {
  DiscordGatewayClient,
  type DiscordConfig,
  type FetchLike,
  type WebSocketFactory,
} from '../discord/index.ts';
import {
  FleetIngestServer,
  FleetMonitor,
  formatFleetAlertEmbed,
  type FleetConfig,
} from '../fleet/index.ts';
import { PolicyGate } from '../policy/policy-gate.ts';
import { RadarSandboxManager } from '../policy/radar-sandbox.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { WorkdirPolicy } from '../policy/workdir.ts';
import type { WorktreePolicy } from '../policy/worktree.ts';
import {
  AssistantStore,
  type PinnedModelPolicy,
  type RoutingCapabilityMode,
} from '../store/sqlite-store.ts';
import { TaskExecutionEngine } from './execution-engine.ts';
import { HitlTimeoutScheduler, type HitlSchedulerConfig } from './hitl-scheduler.ts';
import { TheAssistantOrchestrator } from './orchestrator.ts';
import { HotRepoRadarScheduler, type RadarSchedulerConfig } from './radar-scheduler.ts';
import { SingleFlightTaskQueue } from './task-queue.ts';
import type { FeatureConfig } from './features.ts';
import { Checkpoints } from '../review/checkpoints.ts';
import { EditRequests } from '../review/edit-requests.ts';
import { GithubFeedbackRouter } from '../review/github-feedback.ts';
import {
  createRepoFollowup,
  createWorktreeFollowup,
  reportPublishChecks,
  enqueueGithubTask,
  enqueueWorktreeEdit,
  submitReviewComments,
  type ReviewDeps,
} from '../review/worktree-followup.ts';
import { ReviewServer } from '../review/review-server.ts';
import { PreExecGate, setActivePreExecGate } from '../policy/preexec-gate.ts';
import { GenericCliAdapter } from '../adapters/generic-cli-adapter.ts';
import { WorktreeManager } from './worktree-manager.ts';
import { AUTO_LEARN_CHECK_MS } from './auto-learn.ts';
import { logActivity, payloadText, startActivityLog } from '../activity.ts';

const WORKTREE_SWEEP_INTERVAL_MS = 3_600_000;

export interface AutoLearningOptions {
  enabled?: boolean;
  minNewLessons?: number;
  cooldownMs?: number;
  skillForumName?: string;
  skillForumChannelId?: string;
  fallbackChannelId?: string;
  guildId?: string;
}

export interface DaemonAssistantOptions {
  soulPath?: string;
  userProfilePath?: string;
  personalMemoryPath?: string;
  extraSkillRoots?: readonly string[];
  dynamicSkillsDir?: string;
  geminiConfigDir?: string;
  defaultBoundMode?: 'plan' | 'accept-edits' | 'turbo';
  autoLearning?: AutoLearningOptions;
}

export interface DaemonRuntimeOptions {
  discordConfig: DiscordConfig;
  dbPath: string;
  logDir: string;
  maxConsecutiveErrors: number;
  hitlSchedulerConfig: HitlSchedulerConfig;
  workdirPolicy: WorkdirPolicy;
  worktreePolicy?: WorktreePolicy;
  /** Parallel slots, approval gate, review server and other opt-ins. Omitted = all off. */
  features?: FeatureConfig;
  agyCliBin?: string;
  agyOptions?: Omit<AgyCliAdapterOptions, 'bin' | 'cooldownStore'>;
  claudeCliBin?: string;
  claudeOptions?: Omit<ClaudeCodeCliAdapterOptions, 'bin' | 'cooldownStore'>;
  codexCliBin?: string;
  codexOptions?: Omit<CodexCliAdapterOptions, 'bin' | 'cooldownStore'>;
  contextOptions?: DaemonAssistantOptions;
  radarOptions?: RadarSchedulerConfig;
  radarSandboxManager?: RadarSandboxManager;
  radarSandboxRunner?: CommandRunner;
  fleetOptions?: FleetConfig;
  coreEntryPath?: string;
  coreBin?: string;
  coreRootDir?: string;
  coreAdapter?: CoreCliAdapter;
  defaultPinnedModelPolicy?: PinnedModelPolicy;
  defaultCapabilityMode?: RoutingCapabilityMode;
  adapterOverrides?: Readonly<Record<string, WorkerAdapter>>;
  skipBinaryExistsCheck?: boolean;
  progressEditThrottleMs?: number;
  webSocketFactory?: WebSocketFactory;
  fetchImpl?: FetchLike;
  onLogLine?: (line: string) => void;
  onFatal?: (code: number) => void;
}

export interface DaemonRuntime {
  store: AssistantStore;
  policyGate: PolicyGate;
  adapterRegistry: AdapterRegistry;
  coreAdapter?: CoreCliAdapter;
  worktreeManager?: WorktreeManager;
  radarSandboxManager?: RadarSandboxManager;
  orchestrator: TheAssistantOrchestrator;
  engine: TaskExecutionEngine;
  taskQueue: SingleFlightTaskQueue;
  gateway: DiscordGatewayClient;
  scheduler: HitlTimeoutScheduler;
  radarScheduler?: HotRepoRadarScheduler;
  fleetServer?: FleetIngestServer;
  fleetMonitor?: FleetMonitor;
  start(): void;
  stop(): Promise<void>;
}

/** Logs what the owner asked for through Discord and what came of it. */
function logged<E extends { userId: string }, R>(eventType: string, handle: (event: E) => Promise<R>): (event: E) => Promise<R> {
  return async (event) => {
    const { interactionId: _id, interactionToken: _token, applicationId: _app, guildId: _guild, username: _name, messageContent: _content, ...asked } =
      event as E & Record<string, unknown>;
    const request = JSON.stringify(asked);
    logActivity(eventType, request);
    const startedAt = Date.now();
    try {
      const result = await handle(event);
      const accepted = (result as { accepted?: boolean } | undefined)?.accepted;
      logActivity(`${eventType}_done`, `${accepted === undefined ? '' : `accepted=${accepted} `}${Date.now() - startedAt}ms ${request.slice(0, 200)} → ${payloadText(result)}`);
      return result;
    } catch (err) {
      logActivity(`${eventType}_failed`, `${request.slice(0, 200)} → ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  };
}

export function createDaemonRuntime(options: DaemonRuntimeOptions): DaemonRuntime {
  const store = new AssistantStore({ dbPath: options.dbPath === ':memory:' ? ':memory:' : path.resolve(options.dbPath) });
  const policyGate = new PolicyGate({ maxConsecutiveErrors: options.maxConsecutiveErrors });

  const writeLine = (level: 'info' | 'warn' | 'error', eventType: string, message: string, runId?: string): void => {
    const line = JSON.stringify({ ts: new Date().toISOString(), level, eventType, message, ...(runId ? { runId } : {}) });
    if (options.onLogLine) {
      options.onLogLine(line);
    } else {
      console.log(line);
    }
  };
  store.watchChanges(writeLine);
  const stopActivityLog = startActivityLog((eventType, message) => writeLine('info', eventType, message));

  const emitLog = (level: 'info' | 'warn' | 'error', eventType: string, message: string): void => {
    try {
      store.appendLog({ level, eventType, message }); // Written out by the watcher above.
    } catch (err) {
      writeLine(level, eventType, redactSecrets(message));
      writeLine('error', 'log_not_stored', redactSecrets(String(err)));
    }
  };

  const coreAdapter = options.coreAdapter
    ?? (options.coreEntryPath
      ? new CoreCliAdapter({
          bin: options.coreBin || 'node',
          coreEntryPath: options.coreEntryPath,
          coreRootDir: options.coreRootDir,
          cooldownStore: store,
        })
      : undefined);

  const adapterRegistry = new AdapterRegistry({
    agyOptions: {
      ...options.agyOptions,
      bin: options.agyCliBin || 'agy',
      mode: 'plan', // Safe default: never allow unrestricted edits from daemon
      disableSlashCommands: options.agyOptions?.disableSlashCommands ?? false,
      preflightUsage: options.agyOptions?.preflightUsage ?? true,
      cooldownStore: store,
      onLog: options.agyOptions?.onLog ?? emitLog,
    },
    ...(options.claudeOptions || options.claudeCliBin
      ? {
          claudeOptions: {
            ...(options.features ? { minRemainingPercent: options.features.claudeMinRemainingPercent } : {}),
            ...options.claudeOptions,
            bin: options.claudeCliBin || 'claude',
            cooldownStore: store,
            onLog: options.claudeOptions?.onLog ?? emitLog,
          },
        }
      : {}),
    ...(options.codexOptions || options.codexCliBin
      ? {
          codexOptions: {
            ...options.codexOptions,
            bin: options.codexCliBin || 'codex',
            cooldownStore: store,
            onLog: options.codexOptions?.onLog ?? emitLog,
          },
        }
      : {}),
    adapters: options.adapterOverrides,
  });

  const features = options.features;
  for (const spec of features?.cliSpecs ?? []) {
    adapterRegistry.register(spec.name, new GenericCliAdapter(spec, { timeoutMs: options.agyOptions?.timeoutMs }));
  }

  let orchestrator!: TheAssistantOrchestrator;
  let taskQueue!: SingleFlightTaskQueue;

  const preExecGate = features?.preExecTargets.length
    ? new PreExecGate({
        targets: features.preExecTargets,
        shimDir: path.join(path.dirname(path.resolve(options.dbPath)), 'preexec-shims'),
        onRequest: (request) => taskQueue.postPreExecCard(request),
        onSettled: (request, approved, by) => {
          emitLog(
            approved ? 'info' : 'warn',
            'preexec_decision',
            `${approved ? 'Allowed' : 'Denied'} by ${by} (run ${request.runId}): ${request.subject.slice(0, 200)}`,
          );
          taskQueue.handlePreExecSettled(request, approved, by);
        },
      })
    : undefined;

  const gateway = new DiscordGatewayClient({
    config: options.discordConfig,
    onHitlDecision: logged('owner_approval', async (event) => orchestrator.handleHitlDecision(event)),
    onProposalDecision: logged('owner_proposal', async (event) => taskQueue.handleProposalDecision(event)),
    onPanelAction: logged('owner_button', async (event) =>
      event.scope === 'feedback'
        ? editRequests.decide(event)
        : event.scope === 'checkpoint'
          ? checkpoints?.decide(event) ?? { accepted: false, message: 'Hoàn tác đang tắt.' }
          : taskQueue.handlePanelAction(event)),
    ...(options.discordConfig.slashCommandsEnabled
      ? { onSlashCommand: logged('owner_command', async (event) => taskQueue.handleSlashCommand(event)) }
      : {}),
    onMessageCreate: async (event) => {
      // Chats in channels the bot does not serve are none of its business.
      if (store.isTrackedChannelOrThread(event.channelId)) {
        logActivity('owner_message', `channel=${event.channelId} files=${event.attachments?.length ?? 0}: ${event.content}`);
      }
      return taskQueue.handleMessageCreate(event);
    },
    onTaskStop: logged('owner_stop', async (event) => taskQueue.handleTaskStop(event)),
    onPreExecDecision: (id, approved, userId) => preExecGate?.decide(id, approved, userId) ?? false,
    isAllowedChannel: (channelId) =>
      store.isTrackedChannelOrThread(channelId)
      || Boolean(
        options.contextOptions?.autoLearning?.skillForumChannelId
        && channelId === options.contextOptions.autoLearning.skillForumChannelId,
      )
      || Boolean(
        options.radarOptions?.forumChannelId
        && channelId === options.radarOptions.forumChannelId,
      ),
    onLog: emitLog,
    onFatal: options.onFatal,
    webSocketFactory: options.webSocketFactory,
    fetchImpl: options.fetchImpl,
  });

  orchestrator = new TheAssistantOrchestrator({
    store,
    policyGate,
    hitlNotifier: gateway,
    coreAdapter,
    logDir: path.resolve(options.logDir),
    onHitlStateChange: (runId, state, note) => {
      taskQueue.handleHitlOutcome(runId, state, note);
    },
  });

  const worktreeManager = options.worktreePolicy
    ? new WorktreeManager({
        store,
        workdirPolicy: options.workdirPolicy,
        worktreePolicy: options.worktreePolicy,
        ...(features
          ? {
              linkPaths: features.worktreeLinkPaths,
              disposableIgnoredPaths: features.worktreeDisposableIgnored,
            }
          : {}),
        onLog: emitLog,
      })
    : undefined;

  const radarSandboxRoot = options.radarOptions?.sandboxRoot
    || (options.dbPath !== ':memory:'
      ? path.join(path.dirname(path.resolve(options.dbPath)), 'radar-sandbox')
      : undefined);

  const radarSandboxManager = options.radarSandboxManager
    ?? (options.radarOptions?.sandboxEnabled !== false && radarSandboxRoot
      ? new RadarSandboxManager({
          sandboxRoot: radarSandboxRoot,
          maxSandboxes: options.radarOptions?.sandboxMaxCount,
          ttlHours: options.radarOptions?.sandboxTtlHours,
          ...(options.radarSandboxRunner ? { runner: options.radarSandboxRunner } : {}),
          onLog: emitLog,
        })
      : undefined);

  const usageInspectorAdapter = options.agyOptions?.enabled === false
    ? undefined
    : new AgyCliAdapter({
        ...options.agyOptions,
        bin: options.agyCliBin || 'agy',
        cooldownStore: store,
      });

  const claudeLimitAdapter = options.claudeOptions?.enabled
    ? new ClaudeCodeCliAdapter({ ...options.claudeOptions, bin: options.claudeCliBin || 'claude' })
    : undefined;

  const quotaHeadroom = usageInspectorAdapter && claudeLimitAdapter
    ? new QuotaHeadroom({
        'agy-cli': async () => (await usageInspectorAdapter.inspectUsage({ timeoutMs: 30_000 })).buckets.filter((b) => isAgyNativeBucket(b.bucket)),
        'claude-cli': async () => (await claudeLimitAdapter.inspectPlanLimits()).filter((b) => isClaudeSharedBucket(b.bucket)),
      })
    : undefined;

  const engine = new TaskExecutionEngine({
    store,
    orchestrator,
    adapterRegistry,
    workdirPolicy: options.workdirPolicy,
    ...(radarSandboxManager ? { radarSandboxRoot: radarSandboxManager.getSandboxRoot() } : {}),
    ...(worktreeManager ? { worktreeManager } : {}),
    ...(options.worktreePolicy ? { defaultIsolation: options.worktreePolicy.defaultIsolation } : {}),
    agyCliBin: options.agyCliBin,
    claudeCliBin: options.claudeCliBin,
    codexCliBin: options.codexCliBin,
    coreAdapter,
    ...(quotaHeadroom ? { quotaHeadroom: () => quotaHeadroom.snapshot() } : {}),
    ...(options.defaultPinnedModelPolicy
      ? { defaultPinnedModelPolicy: options.defaultPinnedModelPolicy }
      : {}),
    ...(options.defaultCapabilityMode
      ? { defaultCapabilityMode: options.defaultCapabilityMode }
      : {}),
    skipBinaryExistsCheck: options.skipBinaryExistsCheck,
    onLog: emitLog,
  });

  const sendPlain = async (channelId: string, content: string): Promise<void> => {
    await gateway.sendMessageToChannel(channelId, { content, allowed_mentions: { parse: [] } });
  };

  const editRequests: EditRequests = new EditRequests({
    store,
    enqueue: (wt, prompt, requestedBy) => enqueueWorktreeEdit(store, taskQueue, wt, prompt, requestedBy),
    send: (channelId, payload) => gateway.sendMessageToChannel(channelId, payload),
    autorun: features?.feedbackAutorun ?? false,
    mentionUserIds: [...options.discordConfig.allowedUserIds],
  });

  const checkpoints = features?.checkpoints && options.dbPath !== ':memory:'
    ? new Checkpoints({
        store,
        root: path.join(path.dirname(path.resolve(options.dbPath)), 'checkpoints'),
        withLock: (dir, fn) => taskQueue.withCheckoutLock(
          { id: `checkpoint:${dir}`, taskQueueId: null, threadId: null, repoWorkdir: dir }, fn,
        ),
        onLog: emitLog,
      })
    : undefined;

  const githubFeedback = features?.github?.followup
    ? new GithubFeedbackRouter({
        store,
        submit: (wt, request) => editRequests.submit(wt, request),
        notify: async (wt, text) => {
          if (wt.threadId) await sendPlain(wt.threadId, text);
        },
        onLog: emitLog,
      })
    : undefined;

  const reviewServer = features?.review
    ? new ReviewServer({
        ...features.review,
        getWorktree: (id) => store.getWorktree(id),
        listSiblings: (wt) => store.listWorktrees({ status: 'active', limit: 100 }).filter(
          (other) => other.id !== wt.id && wt.threadId !== null && other.threadId === wt.threadId,
        ),
        onComments: (wt, comments) => submitReviewComments(editRequests, wt, comments),
        onPullRequest: (wt, prNumber) => store.updateWorktree(wt.id, { prNumber }),
        withPublishLock: (wt, publish) => taskQueue.withCheckoutLock(wt, publish),
        onChecked: (wt, report) => reportPublishChecks(store, editRequests, wt, report),
        ...(features.github
          ? {
              github: {
                ...features.github,
                onTask: (request) => enqueueGithubTask(store, taskQueue, request),
                ...(githubFeedback
                  ? { onFeedback: (project, event, body) => githubFeedback.handle(project, event, body) }
                  : {}),
              },
            }
          : {}),
        onLog: emitLog,
      })
    : undefined;

  const reviewDeps: ReviewDeps | undefined = features && (features.autoReview || reviewServer)
    ? {
        store,
        adapterRegistry,
        autoReview: features.autoReview,
        resolveReviewTarget: async (driver) => {
          const provider = driver === 'agy' ? 'agy-cli' : driver;
          try {
            const route = await engine.resolveChatRoute('low', undefined, undefined, {
              allowEdits: false,
              preferredProvider: provider,
            });
            if (normalizeDriverKey(route.driver) === normalizeDriverKey(driver)) {
              return {
                ...(route.modelId ? { model: route.modelId } : {}),
                ...(route.groupId ? { groupId: route.groupId } : {}),
              };
            }
          } catch {
            // Fall back to the adapter default model when routing cannot resolve this provider.
          }
          return undefined;
        },
        onLog: emitLog,
        send: sendPlain,
      }
    : undefined;
  const worktreeFollowup = reviewDeps && createWorktreeFollowup({
    ...reviewDeps,
    ...(reviewServer ? { linkFor: (id: string) => reviewServer.linkFor(id) } : {}),
  });
  const repoFollowup = reviewDeps && createRepoFollowup({
    ...reviewDeps,
    roots: options.workdirPolicy.allowedRoots,
    ...(reviewServer ? { linkFor: (change) => reviewServer.linkForChange(change) } : {}),
  });

  taskQueue = new SingleFlightTaskQueue({
    ...(features
      ? {
          maxConcurrentTasks: features.maxConcurrentTasks,
          turboRequiresWorktree: features.turboRequiresWorktree,
          memoryTidyNotes: features.memoryTidyNotes,
          quotaResumeMaxWaitMs: features.quotaResumeMaxHours * 3_600_000,
          ...(features.driveRemote ? { driveRemote: features.driveRemote } : {}),
          ...(features.videoTools ? { videoTools: features.videoTools } : {}),
          ...(features.videoLibraryDir ? { videoLibraryDir: features.videoLibraryDir } : {}),
          ...(features.facebookCookiesPath ? { facebookCookiesPath: features.facebookCookiesPath } : {}),
        }
      : {}),
    ...(worktreeFollowup ? { onWorktreeResult: worktreeFollowup } : {}),
    ...(repoFollowup ? { repoFollowup } : {}),
    ...(checkpoints ? { checkpoints } : {}),
    store,
    engine,
    workdirPolicy: options.workdirPolicy,
    ...(worktreeManager ? { worktreeManager } : {}),
    ...(options.worktreePolicy ? { defaultIsolation: options.worktreePolicy.defaultIsolation } : {}),
    notifier: gateway,
    coreAdapter,
    ...(radarSandboxManager ? { radarSandboxManager } : {}),
    ...(options.contextOptions ? { contextOptions: options.contextOptions } : {}),
    ...(options.radarOptions ? { radarOptions: options.radarOptions } : {}),
    ...(options.fleetOptions ? { fleetOptions: options.fleetOptions } : {}),
    defaultChannelId: options.discordConfig.channelId,
    notifyUserIds: [...options.discordConfig.allowedUserIds],
    ...(options.discordConfig.guildId ? { guildId: options.discordConfig.guildId } : {}),
    onHitlApprovedLessons: (runId) => orchestrator.recordHitlApprovedLessons(runId),
    ...(usageInspectorAdapter ? { checkUsage: (opts?: { signal?: AbortSignal }) => usageInspectorAdapter.inspectUsage(opts) } : {}),
    ...(claudeLimitAdapter ? { checkClaudeLimits: (opts?: { forceRefresh?: boolean }) => claudeLimitAdapter.inspectPlanLimits(opts) } : {}),
    attachmentsDir: path.join(path.dirname(path.resolve(options.dbPath)), 'attachments'),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    progressEditThrottleMs: options.progressEditThrottleMs,
    onLog: emitLog,
  });

  const scheduler = new HitlTimeoutScheduler({
    store,
    orchestrator,
    notifier: gateway,
    timeoutMs: options.hitlSchedulerConfig.timeoutMs,
    intervalMs: options.hitlSchedulerConfig.sweepIntervalMs,
    onLog: emitLog,
  });

  const radarScheduler = options.radarOptions && coreAdapter
    ? new HotRepoRadarScheduler({
        store,
        config: options.radarOptions,
        onProjectTick: async (nowMs) => taskQueue.runDueProjectRadarScan(nowMs),
        onLog: emitLog,
      })
    : undefined;

  const fleetAlertChannelId = options.fleetOptions?.alertChannelId || options.discordConfig.channelId;
  const fleetMonitor = options.fleetOptions?.enabled
    ? new FleetMonitor({
        store,
        config: options.fleetOptions,
        onAlert: async (event) => {
          const embed = formatFleetAlertEmbed(event, Date.now());
          await gateway.sendMessageToChannel(fleetAlertChannelId, { embeds: [embed] });
        },
        onLog: emitLog,
      })
    : undefined;

  const fleetServer = options.fleetOptions?.enabled
    ? new FleetIngestServer({
        store,
        config: options.fleetOptions,
        onReport: async (node, wasOfflineAlerted) => {
          if (fleetMonitor && wasOfflineAlerted) {
            await fleetMonitor.notifyNodeRecovered(node, wasOfflineAlerted);
          }
        },
        onLog: emitLog,
      })
    : undefined;

  let stopPromise: Promise<void> | null = null;
  let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  let worktreeTimer: ReturnType<typeof setInterval> | null = null;
  let selfImproveTimer: ReturnType<typeof setInterval> | null = null;
  let autoLearnTimer: ReturnType<typeof setInterval> | null = null;
  let worktreeSweep: Promise<void> | null = null;

  return {
    store,
    policyGate,
    adapterRegistry,
    coreAdapter,
    ...(worktreeManager ? { worktreeManager } : {}),
    ...(radarSandboxManager ? { radarSandboxManager } : {}),
    orchestrator,
    engine,
    taskQueue,
    gateway,
    scheduler,
    ...(radarScheduler ? { radarScheduler } : {}),
    ...(fleetServer ? { fleetServer } : {}),
    ...(fleetMonitor ? { fleetMonitor } : {}),
    start(): void {
      gateway.connect();
      scheduler.start();
      radarScheduler?.start();
      if (fleetServer) {
        void fleetServer.start().catch((err) => {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          emitLog('error', 'fleet.server_start_failed', `Failed to start fleet ingest server: ${msg}`);
        });
      }
      fleetMonitor?.start();
      if (reviewServer) {
        // stop() may have run while the port was still binding: close it again.
        void reviewServer.start().then(() => (stopPromise ? reviewServer.stop() : undefined)).catch((err) => {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          emitLog('error', 'review_server_start_failed', `Review server failed to start: ${msg}`);
        });
      }
      if (features?.memoryMaintenanceHours && coreAdapter) {
        maintenanceTimer = setInterval(() => {
          coreAdapter.maintainMemory()
            .then((n) => {
              emitLog('info', 'memory_maintenance', `Memory maintenance changed ${n} entr(ies).`);
              if (n === 0 || !options.discordConfig.channelId) return;
              return sendPlain(
                options.discordConfig.channelId,
                `🧹 Đã dọn ${n} bài học Core (gộp trùng hoặc lưu kho). Hoàn tác: \`/memory maintain action:undo\`.`,
              );
            })
            .catch((err) => emitLog('warn', 'memory_maintenance_failed', redactSecrets(String(err))));
        }, features.memoryMaintenanceHours * 3_600_000);
        maintenanceTimer.unref();
      }
      selfImproveTimer = setInterval(() => {
        taskQueue.runDueSelfImprove().catch((err) => emitLog('warn', 'self_improve_check_failed', redactSecrets(String(err))));
      }, 3_600_000);
      selfImproveTimer.unref();
      autoLearnTimer = setInterval(() => {
        try {
          taskQueue.runDueAutoLearn();
        } catch (err) {
          emitLog('warn', 'auto_learn_check_failed', redactSecrets(String(err)));
        }
      }, AUTO_LEARN_CHECK_MS);
      autoLearnTimer.unref();
      if (worktreeManager?.hasWorktreeRoot) {
        worktreeTimer = setInterval(() => {
          worktreeSweep ??= worktreeManager.sweepWorktrees()
            .then((res) => {
              if (res.errors.length > 0) emitLog('warn', 'worktree_sweep_errors', redactSecrets(JSON.stringify(res.errors)).slice(0, 1000));
            })
            .catch((err) => emitLog('warn', 'worktree_sweep_failed', redactSecrets(String(err))))
            .finally(() => { worktreeSweep = null; });
        }, WORKTREE_SWEEP_INTERVAL_MS);
        worktreeTimer.unref();
      }
      if (preExecGate) {
        // No task may start before the gate is listening: that would run it unguarded.
        void preExecGate.start().then(
          () => {
            // stop() ran first: the store is closed, so nothing may start.
            if (stopPromise) return void preExecGate.stop();
            setActivePreExecGate(preExecGate);
            taskQueue.start();
          },
          (err) => {
            emitLog('error', 'preexec_gate_start_failed', redactSecrets(String(err)));
            options.onFatal?.(err as never);
          },
        );
      } else {
        taskQueue.start();
      }
    },
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        gateway.disconnect();
        try {
          await scheduler.stop();
          await radarScheduler?.stop();
          await fleetMonitor?.stop();
          await fleetServer?.stop();
          if (maintenanceTimer) clearInterval(maintenanceTimer);
          if (worktreeTimer) clearInterval(worktreeTimer);
          if (selfImproveTimer) clearInterval(selfImproveTimer);
          if (autoLearnTimer) clearInterval(autoLearnTimer);
          await worktreeSweep; // it still writes to the store
          await reviewServer?.stop();
          await preExecGate?.stop();
          await taskQueue.stop();
          await githubFeedback?.stop(); // after the queue, so nothing it hands over starts now
          if (preExecGate) setActivePreExecGate(null);
        } finally {
          stopActivityLog();
          store.close();
        }
      })();
      return stopPromise;
    },
  };
}

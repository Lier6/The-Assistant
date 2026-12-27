import path from 'node:path';
import { ClaudeCodeCliAdapter } from '../adapters/claude-code-cli-adapter.ts';
import {
  AgyCliAdapter,
  CoreCliAdapter,
  type AgyCliAdapterOptions,
  type ClaudeCodeCliAdapterOptions,
  type CodexCliAdapterOptions,
} from '../adapters/index.ts';
import { AdapterRegistry } from '../adapters/registry.ts';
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
import { WorktreeManager } from './worktree-manager.ts';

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

export function createDaemonRuntime(options: DaemonRuntimeOptions): DaemonRuntime {
  const store = new AssistantStore({ dbPath: options.dbPath === ':memory:' ? ':memory:' : path.resolve(options.dbPath) });
  const policyGate = new PolicyGate({ maxConsecutiveErrors: options.maxConsecutiveErrors });

  const emitLog = (level: 'info' | 'warn' | 'error', eventType: string, message: string): void => {
    const safeMsg = redactSecrets(message);
    store.appendLog({ level, eventType, message: safeMsg });
    const line = JSON.stringify({ ts: new Date().toISOString(), level, eventType, message: safeMsg });
    if (options.onLogLine) {
      options.onLogLine(line);
    } else {
      console.log(line);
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

  let orchestrator!: TheAssistantOrchestrator;
  let taskQueue!: SingleFlightTaskQueue;

  const gateway = new DiscordGatewayClient({
    config: options.discordConfig,
    onHitlDecision: async (event) => orchestrator.handleHitlDecision(event),
    onProposalDecision: async (event) => taskQueue.handleProposalDecision(event),
    onPanelAction: async (event) => taskQueue.handlePanelAction(event),
    ...(options.discordConfig.slashCommandsEnabled
      ? { onSlashCommand: async (event) => taskQueue.handleSlashCommand(event) }
      : {}),
    onMessageCreate: async (event) => taskQueue.handleMessageCreate(event),
    onTaskStop: async (event) => taskQueue.handleTaskStop(event),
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
    ...(options.defaultPinnedModelPolicy
      ? { defaultPinnedModelPolicy: options.defaultPinnedModelPolicy }
      : {}),
    ...(options.defaultCapabilityMode
      ? { defaultCapabilityMode: options.defaultCapabilityMode }
      : {}),
    skipBinaryExistsCheck: options.skipBinaryExistsCheck,
    onLog: emitLog,
  });

  const usageInspectorAdapter = new AgyCliAdapter({
    ...options.agyOptions,
    bin: options.agyCliBin || 'agy',
    cooldownStore: store,
  });

  const claudeLimitAdapter = options.claudeOptions?.enabled
    ? new ClaudeCodeCliAdapter({ ...options.claudeOptions, bin: options.claudeCliBin || 'claude' })
    : undefined;

  taskQueue = new SingleFlightTaskQueue({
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
    ...(options.discordConfig.guildId ? { guildId: options.discordConfig.guildId } : {}),
    onHitlApprovedLessons: (runId) => orchestrator.recordHitlApprovedLessons(runId),
    checkUsage: (opts) => usageInspectorAdapter.inspectUsage(opts),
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
        onTriggerScan: async () =>
          taskQueue.runHotRepoRadarScan({
            targetChannelId: options.radarOptions?.fallbackChannelId || options.discordConfig.channelId,
            guildId: options.discordConfig.guildId,
            source: 'scheduler:weekly-radar',
            useRadarForum: true,
          }),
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
      taskQueue.start();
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
          await taskQueue.stop();
        } finally {
          store.close();
        }
      })();
      return stopPromise;
    },
  };
}

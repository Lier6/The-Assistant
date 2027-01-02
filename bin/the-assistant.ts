import path from 'node:path';
import { defaultWorktreeRoot, loadFeatureConfig } from '../src/orchestrator/features.ts';
import { vscodeUri } from '../src/review/editor-link.ts';
import { nextSteps, runSetup, terminalAsk } from '../src/setup.ts';
import {
  AdapterError,
  AdapterRegistry,
  CoreCliAdapter,
} from '../src/adapters/index.ts';
import {
  DiscordConfigError,
  loadDiscordCommandRegistrationConfig,
  loadDiscordConfig,
  registerGuildSlashCommands,
  runSmokeHitl,
} from '../src/discord/index.ts';
import {
  FleetConfigError,
  parseFleetConfig,
} from '../src/fleet/index.ts';
import {
  TheAssistantOrchestrator,
  HitlSchedulerConfigError,
  RadarConfigError,
  TaskExecutionEngine,
  WorktreeManager,
  createDaemonRuntime,
  parseHitlSchedulerConfig,
  parseRadarSchedulerConfig,
  type AutoLearningOptions,
  type TaskTier,
} from '../src/orchestrator/index.ts';
import {
  ExecutionConfigError,
  PolicyConfigError,
  PolicyGate,
  WorkdirError,
  WorktreeError,
  loadWorkdirPolicy,
  loadWorktreePolicy,
  parseIsolationMode,
  redactSecrets,
  redactUnknown,
  validateAgyCliBin,
  validateClaudeCliBin,
  validateCodexCliBin,
} from '../src/policy/index.ts';
import { AssistantStore, VALID_PROJECT_HARNESSES, type ProjectHarness } from '../src/store/index.ts';

function getFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`Flag ${flag} requires a value.`);
      }
      return next;
    }
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1);
      if (!val) {
        throw new Error(`Flag ${flag} requires a value.`);
      }
      return val;
    }
  }
  return undefined;
}

function assertAllowedFlags(
  args: string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
): void {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (booleanFlags.has(flagName)) {
      if (eqIdx !== -1) {
        throw new Error(`Flag ${flagName} does not accept a value.`);
      }
      continue;
    }
    if (valueFlags.has(flagName)) {
      if (eqIdx === -1) {
        const next = args[i + 1];
        if (!next || next.startsWith('--')) {
          throw new Error(`Flag ${flagName} requires a value.`);
        }
        i++;
      }
      continue;
    }
    throw new Error(`Unsupported flag: ${flagName}`);
  }
}

function parseTaskHarness(raw: string | undefined): ProjectHarness | undefined {
  const val = raw?.trim().toLowerCase();
  if (!val) return undefined;
  if (VALID_PROJECT_HARNESSES.has(val as ProjectHarness)) {
    return val as ProjectHarness;
  }
  throw new ExecutionConfigError(
    'INVALID_ENV',
    `Invalid --harness "${raw}". Allowed values: auto, agy, claude, codex.`,
  );
}

function parseTaskTier(raw: string | undefined): TaskTier {
  const val = (raw?.trim() || 'medium').toLowerCase();
  if (val === 'auto' || val === 'fast' || val === 'low' || val === 'medium' || val === 'high') {
    return val;
  }
  throw new ExecutionConfigError(
    'INVALID_ENV',
    `Invalid --tier "${raw}". Allowed values: auto, fast, low, medium, high.`,
  );
}

function parsePinnedModelPolicyEnv(env: NodeJS.ProcessEnv): 'flexible' | 'strict' | undefined {
  const raw = env.THE_ASSISTANT_PINNED_MODEL_POLICY?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === 'flexible' || raw === 'strict') return raw;
  throw new ExecutionConfigError(
    'INVALID_ENV',
    `THE_ASSISTANT_PINNED_MODEL_POLICY must be "flexible" or "strict", got "${raw}".`,
  );
}

function parseCapabilityModeEnv(env: NodeJS.ProcessEnv): 'tier_first' | 'capability_first' | undefined {
  const raw = env.THE_ASSISTANT_CAPABILITY_MODE?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === 'tier_first' || raw === 'capability_first') return raw;
  throw new ExecutionConfigError(
    'INVALID_ENV',
    `THE_ASSISTANT_CAPABILITY_MODE must be "tier_first" or "capability_first", got "${raw}".`,
  );
}

function parseDefaultModeEnv(env: NodeJS.ProcessEnv): 'plan' | 'accept-edits' | 'turbo' {
  const raw = env.THE_ASSISTANT_DEFAULT_MODE?.trim().toLowerCase();
  if (!raw) return 'plan';
  if (raw === 'plan' || raw === 'accept-edits' || raw === 'turbo') return raw;
  throw new ExecutionConfigError(
    'INVALID_ENV',
    `THE_ASSISTANT_DEFAULT_MODE must be "plan", "accept-edits" or "turbo", got "${raw}".`,
  );
}

function parseMaxErrors(env: NodeJS.ProcessEnv): number {
  const raw = env.THE_ASSISTANT_MAX_CONSECUTIVE_ERRORS?.trim();
  if (!raw) return 2;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 2) {
    throw new PolicyConfigError(
      `THE_ASSISTANT_MAX_CONSECUTIVE_ERRORS must be an integer >= 2, got "${raw}".`,
    );
  }
  return parsed;
}

function parseAgyTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.AGY_CLI_TIMEOUT_MS?.trim();
  if (!raw) return 900_000;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 10_000 || parsed > 1_800_000) {
    throw new ExecutionConfigError(
      'INVALID_ENV',
      `AGY_CLI_TIMEOUT_MS must be an integer between 10000 and 1800000, got "${raw}".`,
    );
  }
  return parsed;
}

function parseOptionalBool(raw: string | undefined, defaultValue: boolean): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v) return defaultValue;
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  throw new ExecutionConfigError('INVALID_ENV', `Expected boolean env value, got "${raw}".`);
}

/** agy stays on when unset, so env files written before AGY_CLI_ENABLED keep working. */
function parseCliEnabled(env: NodeJS.ProcessEnv): { agy: boolean; claude: boolean; codex: boolean } {
  const enabled = {
    agy: parseOptionalBool(env.AGY_CLI_ENABLED, true),
    claude: parseOptionalBool(env.CLAUDE_CLI_ENABLED, false),
    codex: parseOptionalBool(env.CODEX_CLI_ENABLED, false),
  };
  if (!enabled.agy && !enabled.claude && !enabled.codex) {
    throw new ExecutionConfigError(
      'INVALID_ENV',
      'No AI CLI is enabled. Set at least one of AGY_CLI_ENABLED, CLAUDE_CLI_ENABLED, CODEX_CLI_ENABLED to true.',
    );
  }
  return enabled;
}

function parseAutoLearningEnv(env: NodeJS.ProcessEnv): AutoLearningOptions {
  const enabled = parseOptionalBool(env.THE_ASSISTANT_AUTO_PROPOSE_SKILLS, false);

  const rawMin = env.THE_ASSISTANT_AUTO_PROPOSE_MIN_LESSONS?.trim();
  let minNewLessons = 2;
  if (rawMin) {
    if (!/^\d+$/.test(rawMin)) {
      throw new ExecutionConfigError(
        'INVALID_ENV',
        `THE_ASSISTANT_AUTO_PROPOSE_MIN_LESSONS must be an integer >= 1, got "${rawMin}".`,
      );
    }
    const parsed = Number(rawMin);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new ExecutionConfigError(
        'INVALID_ENV',
        `THE_ASSISTANT_AUTO_PROPOSE_MIN_LESSONS must be an integer >= 1, got "${rawMin}".`,
      );
    }
    minNewLessons = parsed;
  }

  const rawCooldown = env.THE_ASSISTANT_AUTO_PROPOSE_COOLDOWN_SEC?.trim();
  let cooldownSec = 3600;
  if (rawCooldown) {
    if (!/^\d+$/.test(rawCooldown)) {
      throw new ExecutionConfigError(
        'INVALID_ENV',
        `THE_ASSISTANT_AUTO_PROPOSE_COOLDOWN_SEC must be an integer >= 0, got "${rawCooldown}".`,
      );
    }
    const parsed = Number(rawCooldown);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new ExecutionConfigError(
        'INVALID_ENV',
        `THE_ASSISTANT_AUTO_PROPOSE_COOLDOWN_SEC must be an integer >= 0, got "${rawCooldown}".`,
      );
    }
    cooldownSec = parsed;
  }

  const skillForumName = env.THE_ASSISTANT_SKILL_FORUM_NAME?.trim() || 'skill';
  const rawForumId = env.THE_ASSISTANT_SKILL_FORUM_ID?.trim();
  if (rawForumId && !/^\d{15,22}$/.test(rawForumId)) {
    throw new ExecutionConfigError(
      'INVALID_ENV',
      `THE_ASSISTANT_SKILL_FORUM_ID must be a 15-22 digit Discord snowflake, got "${rawForumId}".`,
    );
  }
  const rawChannelId = env.THE_ASSISTANT_AUTO_PROPOSE_CHANNEL_ID?.trim();
  if (rawChannelId && !/^\d{15,22}$/.test(rawChannelId)) {
    throw new ExecutionConfigError(
      'INVALID_ENV',
      `THE_ASSISTANT_AUTO_PROPOSE_CHANNEL_ID must be a 15-22 digit Discord snowflake, got "${rawChannelId}".`,
    );
  }

  return {
    enabled,
    minNewLessons,
    cooldownMs: cooldownSec * 1000,
    skillForumName,
    ...(rawForumId ? { skillForumChannelId: rawForumId } : {}),
    ...(rawChannelId ? { fallbackChannelId: rawChannelId } : {}),
  };
}

function parseSmokeTimeoutMs(args: string[]): number {
  const raw = getFlagValue(args, '--timeout');
  if (raw === undefined) return 60_000;
  const sec = Number(raw);
  if (!Number.isInteger(sec) || sec < 1 || sec > 600) {
    throw new Error(`--timeout must be an integer between 1 and 600 seconds, got "${raw}".`);
  }
  return sec * 1000;
}

function printHelp(): void {
  console.log(`the-assistant v0.1.0 (zero dependencies, Node.js native + node:sqlite)

Usage:
  node bin/the-assistant.ts setup [--env <path>] [--workdir <dir>] [--core <dir>] [--token] [--yes]
  node bin/the-assistant.ts check-env [--json]
  node bin/the-assistant.ts status [--db <path>] [--json]
  node bin/the-assistant.ts recall --query "<text>" [--project <id>] [--limit <n>] [--db <path>] [--json]
  node bin/the-assistant.ts run --prompt "<text>" [--workdir <dir>] [--mode plan] [--isolation <none|worktree>] [--harness <auto|agy|claude|codex>] [--tier <auto|fast|low|medium|high>] [--db <path>] [--dry-run] [--json]
  node bin/the-assistant.ts worktree <list|inspect|cleanup|remove|prune> [--target <id>] [--force] [--delete-branch] [--all-clean] [--db <path>] [--json]
  node bin/the-assistant.ts cooldown clear [--group <groupId>] [--db <path>] [--json]
  node bin/the-assistant.ts register-commands [--dry-run] [--json]
  node bin/the-assistant.ts smoke-hitl [--timeout <sec>] [--json]
  node bin/the-assistant.ts start
  node bin/the-assistant.ts --help`);
}

function isWorktreeConfigError(err: unknown): err is WorktreeError {
  return err instanceof WorktreeError && (
    err.code === 'WORKTREE_CONFIG_INVALID'
    || err.code === 'WORKTREE_ROOT_UNSET'
    || err.code === 'WORKTREE_OUTSIDE_ALLOWLIST'
    || err.code === 'REPO_CONTAINMENT_VIOLATION'
  );
}

function emitError(err: unknown, asJson: boolean): number {
  const message = redactSecrets(err instanceof Error ? err.message : String(err));
  const isConfigError =
    err instanceof DiscordConfigError
    || err instanceof PolicyConfigError
    || err instanceof HitlSchedulerConfigError
    || err instanceof RadarConfigError
    || err instanceof FleetConfigError
    || err instanceof WorkdirError
    || isWorktreeConfigError(err)
    || err instanceof ExecutionConfigError
    || (err instanceof AdapterError && (err.code === 'MISSING_CONFIG' || err.code === 'INVALID_INPUT'));
  const code = isConfigError
    ? err.code
    : (err instanceof AdapterError || err instanceof WorktreeError)
      ? err.code
      : 'CLI_ERROR';
  const exitCode = isConfigError ? 2 : 1;

  if (asJson) {
    console.log(JSON.stringify({ ok: false, error: { code, message } }, null, 2));
  } else {
    console.error(`[${code}] ${message}`);
  }
  return exitCode;
}

function cmdCheckEnv(args: string[]): number {
  const asJson = args.includes('--json');
  const discordConfig = loadDiscordConfig(process.env);
  const maxConsecutiveErrors = parseMaxErrors(process.env);
  const hitlScheduler = parseHitlSchedulerConfig(process.env);
  const workdirPolicy = loadWorkdirPolicy(process.env);
  const worktreePolicy = loadWorktreePolicy(process.env, workdirPolicy);
  const { agy: agyEnabled, claude: claudeEnabled, codex: codexEnabled } = parseCliEnabled(process.env);
  const agyCliBin = validateAgyCliBin(process.env.AGY_CLI_BIN, {
    required: false,
    checkExists: false,
  });
  const claudeCliBin = validateClaudeCliBin(process.env.CLAUDE_CLI_BIN?.trim() || 'claude', {
    required: false,
    checkExists: claudeEnabled,
  });
  const codexCliBin = validateCodexCliBin(process.env.CODEX_CLI_BIN?.trim() || 'codex', {
    required: false,
    checkExists: codexEnabled,
  });
  const dbPath = process.env.THE_ASSISTANT_DB_PATH?.trim() || './data/the-assistant.sqlite';
  const logDir = process.env.THE_ASSISTANT_LOG_DIR?.trim() || './logs';
  const coreConfigured = Boolean(process.env.THE_CORE_ENTRY?.trim());
  const defaultPinnedModelPolicy = parsePinnedModelPolicyEnv(process.env);
  const defaultCapabilityMode = parseCapabilityModeEnv(process.env);
  const defaultBoundMode = parseDefaultModeEnv(process.env);
  const autoLearning = parseAutoLearningEnv(process.env);
  const radar = parseRadarSchedulerConfig(process.env);
  const fleet = parseFleetConfig(process.env);
  const features = loadFeatureConfig(process.env);

  const summary = {
    ok: true,
    discord: {
      channelId: discordConfig.channelId,
      allowedUserCount: discordConfig.allowedUserIds.size,
      apiBaseUrl: discordConfig.apiBaseUrl,
      gatewayUrl: discordConfig.gatewayUrl,
      slashCommandsEnabled: discordConfig.slashCommandsEnabled,
      ...(discordConfig.applicationId ? { applicationId: discordConfig.applicationId } : {}),
      ...(discordConfig.guildId ? { guildId: discordConfig.guildId } : {}),
    },
    policy: { maxConsecutiveErrors },
    routingSettings: {
      pinnedModelPolicy: defaultPinnedModelPolicy ?? 'flexible',
      pinnedModelPolicySource: defaultPinnedModelPolicy ? 'env' : 'default',
      capabilityMode: defaultCapabilityMode ?? 'tier_first',
      capabilityModeSource: defaultCapabilityMode ? 'env' : 'default',
    },
    hitlScheduler: {
      timeoutSec: hitlScheduler.timeoutSec,
      sweepIntervalSec: hitlScheduler.sweepIntervalSec,
    },
    safety: {
      preExecGate: features.preExecTargets,
      turboWorktree: features.turboRequiresWorktree,
    },
    execution: {
      defaultBoundMode,
      agyCliBin,
      workdir: workdirPolicy.defaultWorkdir,
      allowedWorkdirs: workdirPolicy.allowedWorkdirs,
      coreConfigured,
      harnesses: {
        agy: { enabled: agyEnabled, bin: agyCliBin ?? 'agy' },
        claude: { enabled: claudeEnabled, bin: claudeCliBin ?? 'claude' },
        codex: { enabled: codexEnabled, bin: codexCliBin ?? 'codex' },
      },
    },
    worktree: {
      defaultIsolation: worktreePolicy.defaultIsolation,
      worktreeRoot: worktreePolicy.worktreeRoot,
      maxActiveWorktrees: worktreePolicy.maxActiveWorktrees,
      ttlHours: worktreePolicy.ttlHours,
    },
    autoLearning: {
      enabled: autoLearning.enabled ?? false,
      minNewLessons: autoLearning.minNewLessons ?? 2,
      cooldownSec: Math.floor((autoLearning.cooldownMs ?? 3_600_000) / 1000),
      skillForumName: autoLearning.skillForumName ?? 'skill',
      ...(autoLearning.skillForumChannelId ? { skillForumChannelId: autoLearning.skillForumChannelId } : {}),
      ...(autoLearning.fallbackChannelId ? { fallbackChannelId: autoLearning.fallbackChannelId } : {}),
    },
    radar: {
      enabled: radar.enabled,
      intervalHours: radar.intervalHours,
      checkIntervalSec: radar.checkIntervalSec,
      forumName: radar.forumName,
      maxItems: radar.maxItems,
      ...(radar.forumChannelId ? { forumChannelId: radar.forumChannelId } : {}),
      ...(radar.fallbackChannelId ? { fallbackChannelId: radar.fallbackChannelId } : {}),
      ...(radar.configPath ? { configPath: radar.configPath } : {}),
    },
    fleet: {
      enabled: fleet.enabled,
      bindHost: fleet.bindHost,
      port: fleet.port,
      hasToken: Boolean(fleet.token),
      offlineSec: fleet.offlineSec,
      checkIntervalSec: fleet.checkIntervalSec,
      pingTargetsCount: fleet.pingTargets.length,
      ...(fleet.alertChannelId ? { alertChannelId: fleet.alertChannelId } : {}),
    },
    storage: { dbPath, logDir },
  };

  if (asJson) {
    console.log(JSON.stringify(redactUnknown(summary), null, 2));
  } else {
    console.log(
      `OK: env valid (channel=${discordConfig.channelId}, allowedUsers=${discordConfig.allowedUserIds.size}, slashCommands=${String(discordConfig.slashCommandsEnabled)}, maxErrors=${maxConsecutiveErrors}, hitlTimeoutSec=${hitlScheduler.timeoutSec}, hitlSweepSec=${hitlScheduler.sweepIntervalSec}, workdir=${workdirPolicy.defaultWorkdir ?? 'unset'})`,
    );
  }
  return 0;
}

function cmdStatus(args: string[]): number {
  const asJson = args.includes('--json');
  const dbPath = getFlagValue(args, '--db')
    ?? (process.env.THE_ASSISTANT_DB_PATH?.trim() || './data/the-assistant.sqlite');

  const store = new AssistantStore({ dbPath: path.resolve(dbPath) });
  try {
    const runs = store.listRuns(20);
    const pendingHitl = store.listPendingHitl();
    const activeCooldowns = store.getActiveCooldownGroups();
    const daemonPaused = store.getDaemonPaused();
    const runningTask = store.getRunningTask();
    const taskCounts = store.countTasksByStatus();
    const activeWorktrees = store.listWorktrees({ status: 'active', limit: 100 });
    const payload = redactUnknown({
      ok: true,
      dbPath: path.resolve(dbPath),
      busyTimeoutMs: store.getBusyTimeoutMs(),
      daemonPaused,
      runningTask,
      queuedTaskCount: taskCounts.queued,
      taskCounts,
      activeWorktreeCount: activeWorktrees.length,
      activeWorktrees,
      runCount: runs.length,
      pendingHitlCount: pendingHitl.length,
      activeCooldownCount: activeCooldowns.length,
      runs,
      pendingHitl,
      activeCooldowns,
    });
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        `db=${payload.dbPath} busyTimeoutMs=${payload.busyTimeoutMs} daemonPaused=${String(daemonPaused)} queued=${taskCounts.queued} runningTask=${runningTask?.id ?? 'none'} runs=${runs.length} pendingHitl=${pendingHitl.length} activeCooldowns=${activeCooldowns.length}`,
      );
    }
    return 0;
  } finally {
    store.close();
  }
}

async function cmdRun(args: string[]): Promise<number> {
  assertAllowedFlags(
    args,
    new Set(['--prompt', '--workdir', '--mode', '--isolation', '--harness', '--tier', '--db']),
    new Set(['--dry-run', '--json']),
  );

  const asJson = args.includes('--json');
  const dryRun = args.includes('--dry-run');
  const prompt = getFlagValue(args, '--prompt');
  if (!prompt || !prompt.trim()) {
    throw new ExecutionConfigError('MISSING_ENV', 'run requires --prompt "<text>".');
  }
  const requestedMode = getFlagValue(args, '--mode') ?? 'plan';
  if (requestedMode !== 'plan') {
    throw new AdapterError(
      'INVALID_INPUT',
      `Only --mode plan is permitted for CLI run (got "${requestedMode}").`,
    );
  }
  const requestedWorkdir = getFlagValue(args, '--workdir');
  const rawIsolation = getFlagValue(args, '--isolation');
  const harness = parseTaskHarness(getFlagValue(args, '--harness'));
  const tier = parseTaskTier(getFlagValue(args, '--tier'));
  const dbPath = getFlagValue(args, '--db')
    ?? (process.env.THE_ASSISTANT_DB_PATH?.trim() || './data/the-assistant.sqlite');
  const logDir = process.env.THE_ASSISTANT_LOG_DIR?.trim() || './logs';
  const maxConsecutiveErrors = parseMaxErrors(process.env);
  const workdirPolicy = loadWorkdirPolicy(process.env, { requireDefaultWorkdir: true });
  const worktreePolicy = loadWorktreePolicy(process.env, workdirPolicy);
  const isolation = parseIsolationMode(rawIsolation, worktreePolicy.defaultIsolation);
  const { agy: agyEnabled, claude: claudeEnabled, codex: codexEnabled } = parseCliEnabled(process.env);
  const agyCliBin = validateAgyCliBin(process.env.AGY_CLI_BIN, {
    required: agyEnabled,
    checkExists: agyEnabled,
  }) ?? 'agy';
  const claudeCliBin = validateClaudeCliBin(process.env.CLAUDE_CLI_BIN?.trim() || 'claude', {
    required: false,
    checkExists: claudeEnabled,
  }) ?? 'claude';
  const codexCliBin = validateCodexCliBin(process.env.CODEX_CLI_BIN?.trim() || 'codex', {
    required: false,
    checkExists: codexEnabled,
  }) ?? 'codex';
  const coreEntryPath = process.env.THE_CORE_ENTRY?.trim();
  const defaultPinnedModelPolicy = parsePinnedModelPolicyEnv(process.env);
  const defaultCapabilityMode = parseCapabilityModeEnv(process.env);

  const store = new AssistantStore({ dbPath: path.resolve(dbPath) });
  try {
    const policyGate = new PolicyGate({ maxConsecutiveErrors });
    const coreAdapter = coreEntryPath
      ? new CoreCliAdapter({
          bin: process.env.THE_CORE_BIN?.trim() || 'node',
          coreEntryPath,
          coreRootDir: process.env.THE_CORE_ROOT?.trim(),
          cooldownStore: store,
        })
      : undefined;

    const logToStore = (level: 'info' | 'warn' | 'error', eventType: string, message: string): void => {
      store.appendLog({ level, eventType, message: redactSecrets(message) });
    };

    const adapterRegistry = new AdapterRegistry({
      agyOptions: {
        enabled: agyEnabled,
        bin: agyCliBin,
        mode: 'plan',
        preflightUsage: true,
        cooldownStore: store,
        onLog: logToStore,
      },
      claudeOptions: {
        enabled: claudeEnabled,
        bin: claudeCliBin,
        cooldownStore: store,
        onLog: logToStore,
      },
      codexOptions: {
        enabled: codexEnabled,
        bin: codexCliBin,
        cooldownStore: store,
        onLog: logToStore,
      },
    });

    const cliNotifier = {
      async sendHandoffCard() {
        throw new Error('Discord notifier is not active in standalone CLI run mode (fail-closed in waiting_hitl).');
      },
    };

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: cliNotifier,
      coreAdapter,
      logDir: path.resolve(logDir),
    });

    const worktreeManager = new WorktreeManager({
      store,
      workdirPolicy,
      worktreePolicy,
      onLog: logToStore,
    });

    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: worktreePolicy.defaultIsolation,
      agyCliBin,
      claudeCliBin,
      codexCliBin,
      coreAdapter,
      ...(defaultPinnedModelPolicy ? { defaultPinnedModelPolicy } : {}),
      ...(defaultCapabilityMode ? { defaultCapabilityMode } : {}),
      skipBinaryExistsCheck: false,
      onLog: logToStore,
    });

    const result = await engine.executeTask({
      prompt,
      workdir: requestedWorkdir,
      mode: requestedMode,
      isolation,
      ...(harness ? { harness } : {}),
      tier,
      dryRun,
    });

    const payload = redactUnknown({ ok: true, ...result });
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (result.dryRun) {
      const wtNote = result.preparedWorktree ? ` branch=${result.preparedWorktree.branch}` : '';
      console.log(
        `DRY-RUN OK: worker=${result.workerName} mode=${result.mode} isolation=${result.isolation}${wtNote} group=${result.routeDecision.groupId} workdir=${redactSecrets(result.effectiveCwd ?? result.workdir)}`,
      );
    } else {
      const wtNote = result.worktree ? ` branch=${result.worktree.branch}` : '';
      console.log(
        `RUN ${result.runId}: outcome=${result.stepOutcome?.outcome ?? 'unknown'} worker=${result.workerName} isolation=${result.isolation}${wtNote} group=${result.routeDecision.groupId}`,
      );
      const outcome = result.stepOutcome;
      const reply = outcome && 'reply' in outcome ? outcome.reply : undefined;
      if (reply) console.log(redactSecrets(reply));
    }

    return result.stepOutcome?.outcome === 'step_failed' ? 1 : 0;
  } finally {
    store.close();
  }
}

async function cmdWorktree(args: string[]): Promise<number> {
  const action = (args[0] && !args[0].startsWith('-') ? args[0] : 'list').trim().toLowerCase();
  const flagArgs = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;
  assertAllowedFlags(
    flagArgs,
    new Set(['--target', '--db']),
    new Set(['--force', '--delete-branch', '--all-clean', '--json']),
  );

  const asJson = flagArgs.includes('--json');
  const force = flagArgs.includes('--force');
  const deleteBranch = flagArgs.includes('--delete-branch');
  const allClean = flagArgs.includes('--all-clean');
  const target = getFlagValue(flagArgs, '--target');
  const dbPath = getFlagValue(flagArgs, '--db')
    ?? (process.env.THE_ASSISTANT_DB_PATH?.trim() || './data/the-assistant.sqlite');

  const workdirPolicy = loadWorkdirPolicy(process.env, { requireDefaultWorkdir: true });
  const worktreePolicy = loadWorktreePolicy(process.env, workdirPolicy);

  const store = new AssistantStore({ dbPath: path.resolve(dbPath) });
  try {
    const manager = new WorktreeManager({
      store,
      workdirPolicy,
      worktreePolicy,
      onLog: (level, eventType, message) => {
        store.appendLog({ level, eventType, message: redactSecrets(message) });
      },
    });

    if (action === 'list') {
      const worktrees = store.listWorktrees({ status: 'active', limit: 100 });
      const payload = redactUnknown({
        ok: true,
        action: 'list',
        activeCount: worktrees.length,
        maxActive: worktreePolicy.maxActiveWorktrees,
        worktrees,
      });
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else if (worktrees.length === 0) {
        console.log(`No active worktrees (0/${worktreePolicy.maxActiveWorktrees}).`);
      } else {
        console.log(`Active worktrees (${worktrees.length}/${worktreePolicy.maxActiveWorktrees}):`);
        for (const wt of worktrees) {
          console.log(
            `  ${wt.id} branch=${wt.branchName} state=${wt.isDirty ? 'dirty' : 'clean'} ahead=${wt.aheadCommits} path=${redactSecrets(wt.worktreePath)}`,
          );
          const editor = vscodeUri(wt.worktreePath, process.env.THE_ASSISTANT_VSCODE_SSH_HOST);
          if (editor) console.log(`    ${editor}`);
        }
      }
      return 0;
    }

    if (action === 'inspect') {
      if (!target) {
        throw new WorktreeError('WORKTREE_CONFIG_INVALID', 'worktree inspect requires --target <id|branch|threadId>.');
      }
      const summary = await manager.inspectWorktree(target);
      const payload = redactUnknown({ ok: true, action: 'inspect', summary });
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(
          `${summary.worktreeId} branch=${summary.branch} head=${summary.headSha} ahead=${summary.aheadCommits} dirty=${String(summary.dirty)}\n${summary.diffStat}`,
        );
      }
      return 0;
    }

    if (action === 'cleanup') {
      const result = await manager.cleanupWorktrees({ allClean, force, deleteBranch });
      const payload = redactUnknown({ ok: true, action: 'cleanup', ...result });
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(
          `Cleanup: removed=${result.removed.length} skippedInUse=${result.skippedInUse.length} skippedDirtyOrUnmerged=${result.skippedDirtyOrUnmerged.length} skippedNotExpired=${result.skippedNotExpired.length} prunedRepos=${result.prunedRepos.length} errors=${result.errors.length}`,
        );
      }
      return result.errors.length > 0 ? 1 : 0;
    }

    if (action === 'remove') {
      if (!target) {
        throw new WorktreeError('WORKTREE_CONFIG_INVALID', 'worktree remove requires --target <id|branch|threadId>.');
      }
      const result = await manager.removeWorktree({ target, force, deleteBranch });
      const payload = redactUnknown({ ok: true, action: 'remove', ...result });
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(
          `Removed ${result.id} (branch=${result.branch}, branchDeleted=${String(result.branchDeleted)}).`,
        );
      }
      return 0;
    }

    if (action === 'prune') {
      const result = await manager.pruneWorktrees();
      const payload = redactUnknown({ ok: true, action: 'prune', ...result });
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(
          `Pruned ${result.prunedRepos.length} repo(s); marked ${result.orphanedMarked} missing worktree(s) orphaned; errors=${result.errors.length}.`,
        );
      }
      return result.errors.length > 0 ? 1 : 0;
    }

    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      `Unknown worktree action "${action}". Allowed: list, inspect, cleanup, remove, prune.`,
    );
  } finally {
    store.close();
  }
}

async function cmdRegisterCommands(args: string[]): Promise<number> {
  assertAllowedFlags(args, new Set(), new Set(['--dry-run', '--json']));
  const asJson = args.includes('--json');
  const dryRun = args.includes('--dry-run');
  const regConfig = loadDiscordCommandRegistrationConfig(process.env);
  const result = await registerGuildSlashCommands({ config: regConfig, dryRun });
  const payload = redactUnknown(result);
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(
      `${result.dryRun ? 'DRY-RUN OK' : 'REGISTERED'}: ${result.commandCount} guild slash commands (${result.method} ${result.url})`,
    );
  }
  return 0;
}

async function cmdSmokeHitl(args: string[]): Promise<number> {
  const discordConfig = loadDiscordConfig(process.env);
  const timeoutMs = parseSmokeTimeoutMs(args);
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort();
  };

  process.once('SIGINT', onAbort);
  process.once('SIGTERM', onAbort);
  try {
    const result = await runSmokeHitl({
      config: discordConfig,
      timeoutMs,
      signal: controller.signal,
      onLog: (level, eventType, message) => {
        console.error(JSON.stringify({ ts: new Date().toISOString(), level, eventType, message }));
      },
    });
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', onAbort);
    process.removeListener('SIGTERM', onAbort);
  }
}

function cmdStart(): number {
  const discordConfig = loadDiscordConfig(process.env);
  const maxConsecutiveErrors = parseMaxErrors(process.env);
  const hitlSchedulerConfig = parseHitlSchedulerConfig(process.env);
  const workdirPolicy = loadWorkdirPolicy(process.env);
  const autoRoot = process.env.THE_ASSISTANT_WORKTREE_ROOT?.trim()
    ? undefined
    : defaultWorktreeRoot(workdirPolicy.defaultWorkdir);
  const worktreePolicy = loadWorktreePolicy(
    autoRoot ? { ...process.env, THE_ASSISTANT_WORKTREE_ROOT: autoRoot } : process.env,
    workdirPolicy,
  );
  const { agy: agyEnabled, claude: claudeEnabled, codex: codexEnabled } = parseCliEnabled(process.env);
  const agyCliBin = validateAgyCliBin(process.env.AGY_CLI_BIN, {
    required: false,
    checkExists: false,
  }) ?? undefined;
  const claudeCliBin = validateClaudeCliBin(process.env.CLAUDE_CLI_BIN?.trim() || 'claude', {
    required: false,
    checkExists: false,
  }) ?? 'claude';
  const codexCliBin = validateCodexCliBin(process.env.CODEX_CLI_BIN?.trim() || 'codex', {
    required: false,
    checkExists: false,
  }) ?? 'codex';
  const dbPath = process.env.THE_ASSISTANT_DB_PATH?.trim() || './data/the-assistant.sqlite';
  const logDir = process.env.THE_ASSISTANT_LOG_DIR?.trim() || './logs';
  const coreEntryPath = process.env.THE_CORE_ENTRY?.trim();
  const defaultPinnedModelPolicy = parsePinnedModelPolicyEnv(process.env);
  const defaultCapabilityMode = parseCapabilityModeEnv(process.env);
  const agyTimeoutMs = parseAgyTimeoutMs(process.env);
  const disableSlashCommands = parseOptionalBool(process.env.AGY_CLI_DISABLE_SLASH_COMMANDS, false);
  const soulPath = process.env.THE_ASSISTANT_SOUL_PATH?.trim() || undefined;
  const userProfilePath = process.env.THE_ASSISTANT_USER_PATH?.trim() || undefined;
  const personalMemoryPath = process.env.THE_ASSISTANT_MEMORY_PATH?.trim() || undefined;
  const dynamicSkillsDir = process.env.THE_ASSISTANT_SKILLS_DIR?.trim() || undefined;
  const autoLearning = parseAutoLearningEnv(process.env);
  const radarOptions = parseRadarSchedulerConfig(process.env);
  const fleetOptions = parseFleetConfig(process.env);
  const defaultBoundMode = parseDefaultModeEnv(process.env);

  const features = loadFeatureConfig(process.env);

  const runtime = createDaemonRuntime({
    // Exit 78 (EX_CONFIG) so systemd marks the unit failed instead of looping on a bad config.
    onFatal: () => {
      process.exitCode = 78;
      setTimeout(() => process.exit(78), 10_000).unref();
      void runtime.stop();
    },
    discordConfig,
    dbPath,
    logDir,
    maxConsecutiveErrors,
    hitlSchedulerConfig,
    workdirPolicy,
    worktreePolicy,
    features,
    agyCliBin,
    agyOptions: {
      enabled: agyEnabled,
      timeoutMs: agyTimeoutMs,
      disableSlashCommands,
    },
    claudeCliBin,
    claudeOptions: {
      enabled: claudeEnabled,
      timeoutMs: agyTimeoutMs,
    },
    codexCliBin,
    codexOptions: {
      enabled: codexEnabled,
      timeoutMs: agyTimeoutMs,
    },
    contextOptions: {
      ...(soulPath ? { soulPath } : {}),
      ...(userProfilePath ? { userProfilePath } : {}),
      ...(personalMemoryPath ? { personalMemoryPath } : {}),
      ...(dynamicSkillsDir ? { dynamicSkillsDir } : {}),
      // Newly bound projects start read-only; raise per project with /project config.
      defaultBoundMode,
      autoLearning,
    },
    radarOptions,
    fleetOptions,
    coreEntryPath,
    coreBin: process.env.THE_CORE_BIN?.trim() || 'node',
    coreRootDir: process.env.THE_CORE_ROOT?.trim(),
    ...(defaultPinnedModelPolicy ? { defaultPinnedModelPolicy } : {}),
    ...(defaultCapabilityMode ? { defaultCapabilityMode } : {}),
  });

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (signal: string): void => {
    if (shutdownPromise) return;
    shutdownPromise = (async () => {
      console.log(`Shutting down the-assistant on ${signal}...`);
      await runtime.stop();
      process.exitCode = 0;
    })();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  runtime.start();
  if (discordConfig.slashCommandsEnabled && discordConfig.applicationId && discordConfig.guildId) {
    void registerGuildSlashCommands({
      config: {
        botToken: discordConfig.botToken,
        applicationId: discordConfig.applicationId,
        guildId: discordConfig.guildId,
        apiBaseUrl: discordConfig.apiBaseUrl,
      },
    })
      .then((res) => {
        console.log(
          JSON.stringify({
            ts: new Date().toISOString(),
            level: 'info',
            eventType: 'discord_commands_auto_registered',
            message: `Auto-registered ${res.commandCount} guild slash commands on startup.`,
          }),
        );
      })
      .catch((err) => {
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        console.error(
          JSON.stringify({
            ts: new Date().toISOString(),
            level: 'warn',
            eventType: 'discord_commands_auto_register_failed',
            message: `Failed to auto-register guild slash commands: ${safeMsg}`,
          }),
        );
      });
  }
  console.log(
    `the-assistant started (outbound Discord Gateway WebSocket, slashCommands=${String(discordConfig.slashCommandsEnabled)}, agyTimeoutMs=${agyTimeoutMs}, hitlTimeoutSec=${hitlSchedulerConfig.timeoutSec}, hitlSweepSec=${hitlSchedulerConfig.sweepIntervalSec}, radarEnabled=${String(radarOptions.enabled)}, radarIntervalH=${radarOptions.intervalHours}, fleetEnabled=${String(fleetOptions.enabled)}, fleetBind=${fleetOptions.bindHost}:${fleetOptions.port}).`,
  );
  return 0;
}

function cmdCooldown(args: string[]): number {
  const action = (args[0] && !args[0].startsWith('-') ? args[0] : '').trim().toLowerCase();
  const flagArgs = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;
  assertAllowedFlags(
    flagArgs,
    new Set(['--group', '--db']),
    new Set(['--json']),
  );

  const asJson = flagArgs.includes('--json');
  const groupId = getFlagValue(flagArgs, '--group');
  const dbPath = getFlagValue(flagArgs, '--db')
    ?? (process.env.THE_ASSISTANT_DB_PATH?.trim() || './data/the-assistant.sqlite');

  if (action !== 'clear') {
    throw new Error(`Unknown cooldown action "${action || '(missing)'}". Allowed: clear.`);
  }

  const store = new AssistantStore({ dbPath: path.resolve(dbPath) });
  try {
    const cleared = store.clearCooldown(groupId);
    const remaining = store.getActiveCooldownGroups();
    const payload = redactUnknown({
      ok: true,
      action: 'clear',
      ...(groupId?.trim() ? { groupId: groupId.trim() } : {}),
      cleared,
      remainingCooldowns: remaining.length,
    });
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      const target = groupId?.trim() ? `group "${groupId.trim()}"` : 'all groups';
      console.log(`Cleared ${cleared} cooldown record(s) for ${target} (active remaining: ${remaining.length}).`);
    }
    return 0;
  } finally {
    store.close();
  }
}

function cmdRecall(args: string[]): number {
  const asJson = args.includes('--json');
  const dbPath = getFlagValue(args, '--db')
    ?? (process.env.THE_ASSISTANT_DB_PATH?.trim() || './data/the-assistant.sqlite');
  const query = getFlagValue(args, '--query') ?? '';
  const projectId = getFlagValue(args, '--project');
  const limitRaw = getFlagValue(args, '--limit');
  const parsedLimit = limitRaw ? Number(limitRaw) : 5;
  const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 20 ? parsedLimit : 5;

  const store = new AssistantStore({ dbPath });
  try {
    const result = store.searchSessionRecall(query, {
      ...(projectId ? { projectId } : {}),
      limit,
    });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    } else if (result.hits.length === 0) {
      console.log(`No matching sessions (strategy=${result.strategy}).`);
    } else {
      console.log(`RECALL strategy=${result.strategy} hits=${result.hits.length}`);
      for (const hit of result.hits) {
        console.log(`- [${hit.entry.createdAt.slice(0, 10)}] ${hit.entry.taskId ?? hit.entry.id}: ${hit.entry.prompt.slice(0, 100)} => ${hit.entry.summary}`);
      }
    }
    return 0;
  } finally {
    store.close();
  }
}

async function cmdSetup(args: string[]): Promise<number> {
  assertAllowedFlags(args, new Set(['--env', '--workdir', '--core']), new Set(['--yes', '--token', '--no-next-steps']));
  const envPath = getFlagValue(args, '--env');
  const workdir = getFlagValue(args, '--workdir');
  const coreDir = getFlagValue(args, '--core');
  const terminal = !args.includes('--yes') && process.stdin.isTTY ? terminalAsk() : undefined;
  try {
    const result = await runSetup({
      ...(envPath ? { envPath } : {}),
      ...(workdir ? { workdir } : {}),
      ...(coreDir ? { coreDir } : {}),
      ...(terminal ? { ask: terminal.ask } : {}),
      replaceToken: args.includes('--token'),
    });
    // install.sh prints its own next steps.
    if (!args.includes('--no-next-steps')) for (const line of nextSteps(result)) console.log(line);
    return 0;
  } finally {
    terminal?.close();
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printHelp();
    return 0;
  }

  const cmd = args[0];
  const rest = args.slice(1);
  const asJson = cmd === 'smoke-hitl' || rest.includes('--json');

  try {
    if (cmd === 'setup') return await cmdSetup(rest);
    if (cmd === 'check-env') return cmdCheckEnv(rest);
    if (cmd === 'status') return cmdStatus(rest);
    if (cmd === 'recall') return cmdRecall(rest);
    if (cmd === 'run') return await cmdRun(rest);
    if (cmd === 'worktree') return await cmdWorktree(rest);
    if (cmd === 'cooldown') return cmdCooldown(rest);
    if (cmd === 'register-commands') return await cmdRegisterCommands(rest);
    if (cmd === 'smoke-hitl') return await cmdSmokeHitl(rest);
    if (cmd === 'start') return cmdStart();
    throw new Error(`Unknown command: ${cmd}`);
  } catch (err) {
    return emitError(err, asJson);
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.exitCode = emitError(err, true);
  });

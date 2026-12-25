import type { WorkerHandoff } from '../adapters/types.ts';

export type RiskLevel = 'LOW' | 'HIGH';
export type PolicyDecision = 'AUTO_APPROVE' | 'HITL_REQUIRED';

export interface ReviewerVerdict {
  approved: boolean;
  riskOverride?: 'HIGH';
  reasons?: readonly string[];
}

export interface PolicyGateOptions {
  maxConsecutiveErrors?: number;
}

export interface PolicyEvaluationInput {
  handoff: WorkerHandoff | null | undefined;
  consecutiveErrors: number;
  reviewerVerdict?: ReviewerVerdict;
}

export interface PolicyEvaluationResult {
  riskLevel: RiskLevel;
  decision: PolicyDecision;
  reasons: string[];
  matchedRules: string[];
}

export class PolicyConfigError extends Error {
  readonly code = 'POLICY_CONFIG_INVALID' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PolicyConfigError';
  }
}

const SAFE_ENV_TEMPLATE_RE = /(^|[\\/])(\.env|[^\\/]+\.env)\.(example|sample|template)$/i;

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(^|[\\/])\.env(\..+)?$/i,
  /(^|[\\/])[^\\/]+\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks)$/i,
  /(^|[\\/])(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/i,
  /[^\\/]*secret[^\\/]*\.(json|yaml|yml|toml|txt)$/i,
  /[^\\/]*credentials[^\\/]*\.(json|yaml|yml|toml)$/i,
  /[^\\/]*token[^\\/]*\.(json|yaml|yml|toml)$/i,
];

const SENSITIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  /(^|[\s"'`\\/;])\.env(\.(?!example\b|sample\b|template\b)[\w.-]+)?($|[\s"'`\\/;|&>])/i,
  /(^|[\s"'`\\/;])[\w.-]+\.env(\.(?!example\b|sample\b|template\b)[\w.-]+)?($|[\s"'`\\/;|&>])/i,
  /\bprintenv\b/i,
  /\bexport\s+[A-Z0-9_]*(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*=/i,
  /\.(pem|key|p12|pfx|jks)\b/i,
  /\b(id_rsa|id_ed25519|id_ecdsa)\b/i,
];

const DANGEROUS_GIT_PATTERNS: readonly RegExp[] = [
  /\bgit\s+push\b/i,
  /\bgit\s+merge\b.*\b(main|master)\b/i,
  /\bgit\s+rebase\b.*\b(main|master)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bgit\s+branch\s+-D\b/,
  /\bgit\s+worktree\s+(remove|prune)\b/i,
];

const FILE_DELETE_PATTERNS: readonly RegExp[] = [
  /\brm\b/i,
  /\brmdir\b/i,
  /\bunlink\b/i,
  /\bgit\s+rm\b/i,
  /\bRemove-Item\b/i,
  /\bdel\s+\S+/i,
  /\berase\s+\S+/i,
];

const SYSTEM_COMMAND_PATTERNS: readonly RegExp[] = [
  /\bsudo\b/i,
  /\bsystemctl\b/i,
  /\bservice\b\s+\S+\s+(start|stop|restart|reload|enable|disable)\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bapt(-get)?\b/i,
  /\bdpkg\b/i,
  /\bufw\b/i,
  /\biptables\b/i,
  /\breboot\b/i,
  /\bshutdown\b/i,
  /\bmkfs(\.\w+)?\b/i,
  /\bcrontab\b/i,
  /\bpasswd\b/i,
  /\buseradd\b/i,
  /\busermod\b/i,
  /\bkill\s+-9\b/i,
  /\bpkill\b/i,
  /\|\s*(sh|bash)\b/i,
];

const PROTECTED_BRANCHES = new Set(['main', 'master']);

function isSensitivePath(filePath: string): boolean {
  const normalized = filePath.trim();
  if (!normalized) return false;
  if (SAFE_ENV_TEMPLATE_RE.test(normalized)) {
    return false;
  }
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(normalized));
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}

export class PolicyGate {
  readonly maxConsecutiveErrors: number;

  constructor(options: PolicyGateOptions = {}) {
    const threshold = options.maxConsecutiveErrors ?? 2;
    if (!Number.isInteger(threshold) || threshold < 2) {
      throw new PolicyConfigError(
        `maxConsecutiveErrors must be an integer >= 2, got ${String(threshold)}`,
      );
    }
    this.maxConsecutiveErrors = threshold;
  }

  evaluate(input: PolicyEvaluationInput): PolicyEvaluationResult {
    const reasons: string[] = [];
    const matchedRules = new Set<string>();

    const addRule = (rule: string, reason: string): void => {
      matchedRules.add(rule);
      reasons.push(reason);
    };

    const errors = Number.isFinite(input.consecutiveErrors) ? input.consecutiveErrors : 0;
    if (errors >= this.maxConsecutiveErrors) {
      addRule(
        'CONSECUTIVE_ERROR_THRESHOLD',
        `Consecutive errors reached ${errors}/${this.maxConsecutiveErrors}`,
      );
    }

    const handoff = input.handoff;
    if (!handoff || typeof handoff !== 'object' || typeof handoff.summary !== 'string' || !handoff.summary.trim()) {
      addRule('INVALID_HANDOFF', 'Missing or malformed handoff payload (fail-closed)');
      return {
        riskLevel: 'HIGH',
        decision: 'HITL_REQUIRED',
        reasons,
        matchedRules: [...matchedRules],
      };
    }

    if (handoff.status === 'error' || handoff.status === 'blocked' || handoff.verifyStatus === 'FAIL') {
      addRule(
        'VERIFICATION_FAILED',
        `Worker handoff status=${handoff.status}, verifyStatus=${handoff.verifyStatus}`,
      );
    }

    const reviewer = input.reviewerVerdict;
    if (reviewer && (!reviewer.approved || reviewer.riskOverride === 'HIGH')) {
      const detail = reviewer.reasons && reviewer.reasons.length > 0
        ? reviewer.reasons.join('; ')
        : 'Reviewer escalated handoff';
      addRule('REVIEWER_ESCALATED', detail);
    }

    const touchedFiles = handoff.touchedFiles ?? [];
    for (const filePath of touchedFiles) {
      if (isSensitivePath(filePath)) {
        addRule('SENSITIVE_ENV_OR_SECRET', `Touched sensitive file: ${filePath}`);
      }
    }

    const actions = handoff.actions ?? [];
    for (const action of actions) {
      if (action.kind === 'delete') {
        addRule('FILE_DELETION', `Delete action on ${action.target ?? 'unspecified target'}`);
      }
      if (action.target && isSensitivePath(action.target)) {
        addRule('SENSITIVE_ENV_OR_SECRET', `Action targets sensitive file: ${action.target}`);
      }
      if (action.command) {
        this.inspectCommand(action.command, addRule);
      }
      if (action.detail && matchesAny(action.detail, DANGEROUS_GIT_PATTERNS)) {
        addRule('GIT_DANGEROUS_OP', `Dangerous git detail: ${action.detail}`);
      }
    }

    const commands = handoff.commands ?? [];
    for (const cmd of commands) {
      this.inspectCommand(cmd, addRule);
    }

    const summary = handoff.summary;
    if (matchesAny(summary, SENSITIVE_COMMAND_PATTERNS) && !SAFE_ENV_TEMPLATE_RE.test(summary)) {
      addRule('SENSITIVE_ENV_OR_SECRET', 'Summary references sensitive env/secret file or token command');
    }
    if (matchesAny(summary, DANGEROUS_GIT_PATTERNS)) {
      addRule('GIT_DANGEROUS_OP', 'Summary references dangerous git operation (push/merge main/reset)');
    }
    if (matchesAny(summary, FILE_DELETE_PATTERNS)) {
      addRule('FILE_DELETION', 'Summary references file deletion command');
    }
    if (matchesAny(summary, SYSTEM_COMMAND_PATTERNS)) {
      addRule('SYSTEM_COMMAND', 'Summary references system/privileged command');
    }

    if (handoff.targetBranch && PROTECTED_BRANCHES.has(handoff.targetBranch.toLowerCase())) {
      const hasGitAction = actions.some((a) => a.kind === 'git')
        || commands.some((c) => /\bgit\s+(merge|push|rebase|commit)\b/i.test(c))
        || /\b(merge|push|rebase)\b/i.test(summary);
      if (hasGitAction) {
        addRule('GIT_DANGEROUS_OP', `Targets protected branch: ${handoff.targetBranch}`);
      }
    }

    if (matchedRules.size > 0) {
      return {
        riskLevel: 'HIGH',
        decision: 'HITL_REQUIRED',
        reasons,
        matchedRules: [...matchedRules],
      };
    }

    return {
      riskLevel: 'LOW',
      decision: 'AUTO_APPROVE',
      reasons: [],
      matchedRules: [],
    };
  }

  private inspectCommand(
    cmd: string,
    addRule: (rule: string, reason: string) => void,
  ): void {
    const trimmed = cmd.trim();
    if (!trimmed) return;
    if (matchesAny(trimmed, SENSITIVE_COMMAND_PATTERNS)) {
      addRule('SENSITIVE_ENV_OR_SECRET', `Command accesses sensitive env/secret: ${trimmed}`);
    }
    if (matchesAny(trimmed, DANGEROUS_GIT_PATTERNS)) {
      addRule('GIT_DANGEROUS_OP', `Dangerous git command: ${trimmed}`);
    }
    if (matchesAny(trimmed, FILE_DELETE_PATTERNS)) {
      addRule('FILE_DELETION', `File deletion command: ${trimmed}`);
    }
    if (matchesAny(trimmed, SYSTEM_COMMAND_PATTERNS)) {
      addRule('SYSTEM_COMMAND', `System/privileged command: ${trimmed}`);
    }
  }
}

import type { WorkerHandoff } from '../adapters/types.ts';
import { isDestructiveCommand } from './destructive-command.ts';
import { isReadOnlyCommand } from './readonly-command.ts';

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

const EXCLUDED_ENV_RE = /\s--exclude(?:=|\s+)(['"]?)\.env[\w.*-]*\1(?=\s|$)/gi;
/** One plain `diff` call; a parenthesis or backtick could hide another command, so those do not match. */
const PLAIN_DIFF_RE = /(?:^|[;&|\n])\s*diff\s[^;&|\n()`]*(?=[;&|\n]|$)/g;
const DIFF_EXCLUDED_ENV_RE = /\s-x\s*(['"]?)\.env[\w.*-]*\1(?=\s|$)/gi;

/** Drops flags that leave `.env` out, e.g. `diff -x .env`: naming a file to skip does not read it. */
function withoutEnvExcludes(command: string): string {
  return command
    .replace(PLAIN_DIFF_RE, (diff) => diff.replace(DIFF_EXCLUDED_ENV_RE, ' '))
    .replace(EXCLUDED_ENV_RE, ' ');
}

const DANGEROUS_GIT_PATTERNS: readonly RegExp[] = [
  /\bgit\s+push\b/i,
  /\bgit\s+merge(?!-(?:base|tree)\b)\b.*\b(main|master)\b/i,
  /\bgit\s+rebase\b.*\b(main|master)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bgit\s+branch\s+-D\b/,
  /\bgit\s+worktree\s+(remove|prune)\b/i,
];

const FILE_DELETE_PATTERNS: readonly RegExp[] = [
  // Not `--rm`: `docker run --rm` removes its own container, not a file.
  /(?<!--)\brm\b/i,
  /\brmdir\b/i,
  /\bunlink\b/i,
  /\bgit\s+rm\b/i,
  /\bRemove-Item\b/i,
  /\bdel\s+\S+/i,
  /\berase\s+\S+/i,
];

/**
 * Patterns for script-based or utility-based file deletion.
 * Evaluated ONLY inside inspectCommand() — never on prose summaries — to avoid false positives.
 */
const SCRIPT_DELETE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\b(?:os\.(?:remove|unlink|rmdir|removedirs)|shutil\.rmtree)\s*\(/i,
  /\bPath\s*\([^)]*\)\.(?:unlink|rmdir)\s*\(/i,
  /\b(?:fs|fsp|fsPromises|promises)\.(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\s*\(/i,
  /\b(?:rmSync|unlinkSync|rmdirSync)\s*\(/i,
  /\bperl\b[^;\n]*\bunlink\b/i,
  /\b(?:File\.(?:delete|unlink)|FileUtils\.rm(?:_r|_rf)?)\b/i,
  /\bfind\b[^\n]*\s-delete\b/i,
  /\bshred\b/i,
  /\btruncate\b[^\n]*(?:-s|--size)\s*=?\s*0\b/i,
  /\bdd\b[^\n]*\bof=/i,
];

/**
 * Narrow allowlist: a single, unchained `rm -rf` on ONE literal directory under
 * /tmp/agy-<name>/... (the verify scratch area). Every path segment must start with
 * an alphanumeric/underscore, so `.`, `..`, globs, variables, quotes, spaces, and
 * shell operators (`; && | > $ ( )`) can never match. Trailing slash is rejected so
 * a symlink at the top level is not followed. Anything else (e.g. `/tmp/foo`) still
 * requires HITL.
 */
const SAFE_TMP_RM_RE =
  /^rm\s+(?:-rf|-fr|-r\s+-f|-f\s+-r)\s+(\/tmp\/agy-[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*)$/;

export function isSafeTmpScratchRemoval(command: string): boolean {
  const match = SAFE_TMP_RM_RE.exec(command.trim());
  return match !== null;
}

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

    // verifyStatus=FAIL or status=blocked alone is a report, not an action awaiting approval (Approve
    // cannot run the blocked step): both are surfaced as warnings instead of pausing the queue.
    if (handoff.status === 'error') {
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

    // A blocked summary names what was NOT run (e.g. "not deployed, needs sudo"), so it is not scanned.
    // Its commands, actions and touched files are still inspected above.
    const summary = handoff.status === 'blocked' ? '' : handoff.summary;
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
        || commands.some((c) => /\bgit\s+(merge(?!-(?:base|tree)\b)|push|rebase|commit)\b/i.test(c))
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
    if (matchesAny(withoutEnvExcludes(trimmed), SENSITIVE_COMMAND_PATTERNS)) {
      // "secret: <command>" would make redaction hide the command's first word on the card.
      addRule('SENSITIVE_ENV_OR_SECRET', `Command accesses a sensitive env or key file: ${trimmed}`);
    }
    if (matchesAny(trimmed, DANGEROUS_GIT_PATTERNS)) {
      addRule('GIT_DANGEROUS_OP', `Dangerous git command: ${trimmed}`);
    }
    if (matchesAny(trimmed, FILE_DELETE_PATTERNS) && !isSafeTmpScratchRemoval(trimmed)) {
      addRule('FILE_DELETION', `File deletion command: ${trimmed}`);
    } else if (matchesAny(trimmed, SCRIPT_DELETE_COMMAND_PATTERNS)) {
      addRule('FILE_DELETION', `Script/utility file deletion command: ${trimmed}`);
    }
    if (matchesAny(trimmed, SYSTEM_COMMAND_PATTERNS) && !isReadOnlyCommand(trimmed)) {
      addRule('SYSTEM_COMMAND', `System/privileged command: ${trimmed}`);
    }
    if (isDestructiveCommand(trimmed)) {
      addRule('DESTRUCTIVE_COMMAND', `Destroys or publishes outside the worktree: ${trimmed}`);
    }
  }
}

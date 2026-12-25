import { AgyCliAdapter, type AgyCliAdapterOptions } from './agy-cli-adapter.ts';
import {
  ClaudeCodeCliAdapter,
  type ClaudeCodeCliAdapterOptions,
} from './claude-code-cli-adapter.ts';
import {
  CodexCliAdapter,
  type CodexCliAdapterOptions,
} from './codex-cli-adapter.ts';
import { AdapterError, type WorkerAdapter } from './types.ts';

export type CanonicalAdapterDriver = 'agy' | 'claude-cli' | 'codex-cli';

export interface AdapterRegistryOptions {
  agyOptions?: AgyCliAdapterOptions;
  claudeOptions?: ClaudeCodeCliAdapterOptions;
  codexOptions?: CodexCliAdapterOptions;
  adapters?: Readonly<Record<string, WorkerAdapter>>;
}

const DRIVER_ALIASES: Readonly<Record<string, CanonicalAdapterDriver>> = {
  agy: 'agy',
  'agy-cli': 'agy',
  claude: 'claude-cli',
  'claude-cli': 'claude-cli',
  'claude-code-cli': 'claude-cli',
  codex: 'codex-cli',
  'codex-cli': 'codex-cli',
};

export function normalizeDriverKey(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (!key) return '';
  return DRIVER_ALIASES[key] ?? key;
}

/**
 * Resolves worker adapters strictly by provider/driver key.
 * Keeps claude-cli and codex-cli registered as fail-closed NOT_IMPLEMENTED stubs.
 */
export class AdapterRegistry {
  private readonly adapters = new Map<string, WorkerAdapter>();

  constructor(options: AdapterRegistryOptions = {}) {
    this.register('agy', new AgyCliAdapter(options.agyOptions));
    this.register('claude-cli', new ClaudeCodeCliAdapter(options.claudeOptions));
    this.register('codex-cli', new CodexCliAdapter(options.codexOptions));

    if (options.adapters) {
      for (const [driver, adapter] of Object.entries(options.adapters)) {
        this.register(driver, adapter);
      }
    }
  }

  register(driver: string, adapter: WorkerAdapter): void {
    const key = normalizeDriverKey(driver);
    if (!key) {
      throw new AdapterError('INVALID_INPUT', 'AdapterRegistry.register requires a non-empty driver name.');
    }
    this.adapters.set(key, adapter);
  }

  has(providerOrDriver: string): boolean {
    const key = normalizeDriverKey(providerOrDriver);
    return key.length > 0 && this.adapters.has(key);
  }

  isDriverEnabled(providerOrDriver: string): boolean {
    const key = normalizeDriverKey(providerOrDriver);
    if (!key) return false;
    const adapter = this.adapters.get(key);
    if (!adapter) return false;
    return (adapter as { status?: string }).status !== 'stub';
  }

  resolve(providerOrDriver: string): WorkerAdapter {
    const key = normalizeDriverKey(providerOrDriver);
    if (!key) {
      throw new AdapterError('MISSING_CONFIG', 'AdapterRegistry.resolve requires a non-empty provider/driver.');
    }
    const adapter = this.adapters.get(key);
    if (!adapter) {
      throw new AdapterError(
        'MISSING_CONFIG',
        `No worker adapter registered for provider/driver "${providerOrDriver}". Registered: ${this.listDrivers().join(', ')}.`,
      );
    }
    return adapter;
  }

  listDrivers(): string[] {
    return [...this.adapters.keys()];
  }
}

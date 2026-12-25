export type DiscordConfigErrorCode = 'MISSING_ENV' | 'INVALID_ENV';

export class DiscordConfigError extends Error {
  readonly code: DiscordConfigErrorCode;

  constructor(code: DiscordConfigErrorCode, message: string) {
    super(message);
    this.name = 'DiscordConfigError';
    this.code = code;
  }
}

export interface DiscordConfig {
  botToken: string;
  channelId: string;
  allowedUserIds: ReadonlySet<string>;
  apiBaseUrl: string;
  gatewayUrl: string;
  gatewayIntents?: number;
  applicationId?: string;
  guildId?: string;
  slashCommandsEnabled: boolean;
}

export interface LoadDiscordConfigOptions {
  requireSlashCommands?: boolean;
}

export interface DiscordCommandRegistrationConfig {
  botToken: string;
  applicationId: string;
  guildId: string;
  apiBaseUrl: string;
}

const SNOWFLAKE_RE = /^\d{15,22}$/;
const PLACEHOLDER_TOKEN_RE = /^(REPLACE_WITH|YOUR_|<token>|changeme)/i;
const PLACEHOLDER_ID_RE = /^(REPLACE_WITH|YOUR_|<[^>]+>|changeme|0+)$/i;

function isAllowedHttpUrl(value: string): boolean {
  return (
    value.startsWith('https://')
    || value.startsWith('http://127.0.0.1')
    || value.startsWith('http://localhost')
  );
}

function isAllowedWsUrl(value: string): boolean {
  return (
    value.startsWith('wss://')
    || value.startsWith('ws://127.0.0.1')
    || value.startsWith('ws://localhost')
  );
}

function parseOptionalBooleanEnv(raw: string | undefined, envName: string): boolean | undefined {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  if (!trimmed) return undefined;
  if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes') return true;
  if (trimmed === 'false' || trimmed === '0' || trimmed === 'no') return false;
  throw new DiscordConfigError(
    'INVALID_ENV',
    `${envName} must be true/false (or 1/0/yes/no), got "${raw?.trim() ?? ''}"`,
  );
}

function parseOptionalPositiveIntEnv(raw: string | undefined, envName: string): number | undefined {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new DiscordConfigError(
      'INVALID_ENV',
      `${envName} must be a positive integer, got "${trimmed}"`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new DiscordConfigError(
      'INVALID_ENV',
      `${envName} must be a positive integer, got "${trimmed}"`,
    );
  }
  return value;
}

function validateSnowflakeEnv(raw: string | undefined, envName: string): string | undefined {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return undefined;
  if (PLACEHOLDER_ID_RE.test(trimmed)) {
    throw new DiscordConfigError('INVALID_ENV', `${envName} is a placeholder value`);
  }
  if (!SNOWFLAKE_RE.test(trimmed)) {
    throw new DiscordConfigError('INVALID_ENV', `${envName} must be a 15-22 digit snowflake`);
  }
  return trimmed;
}

function validateBotTokenEnv(raw: string | undefined): string {
  const botToken = raw?.trim() ?? '';
  if (!botToken) {
    throw new DiscordConfigError('MISSING_ENV', 'Missing required env: DISCORD_BOT_TOKEN');
  }
  if (PLACEHOLDER_TOKEN_RE.test(botToken) || botToken.length < 20) {
    throw new DiscordConfigError('INVALID_ENV', 'DISCORD_BOT_TOKEN is a placeholder or too short');
  }
  return botToken;
}

function validateApiBaseUrlEnv(raw: string | undefined): string {
  const apiBaseUrl = (raw?.trim() || 'https://discord.com/api/v10').replace(/\/+$/, '');
  if (!isAllowedHttpUrl(apiBaseUrl)) {
    throw new DiscordConfigError(
      'INVALID_ENV',
      'DISCORD_API_BASE_URL must use https:// (or localhost/127.0.0.1 for tests)',
    );
  }
  return apiBaseUrl;
}

export function loadDiscordCommandRegistrationConfig(
  env: Record<string, string | undefined>,
): DiscordCommandRegistrationConfig {
  const botToken = validateBotTokenEnv(env.DISCORD_BOT_TOKEN);
  const applicationId = validateSnowflakeEnv(env.DISCORD_APPLICATION_ID, 'DISCORD_APPLICATION_ID');
  if (!applicationId) {
    throw new DiscordConfigError('MISSING_ENV', 'Missing required env: DISCORD_APPLICATION_ID');
  }
  const guildId = validateSnowflakeEnv(env.DISCORD_GUILD_ID, 'DISCORD_GUILD_ID');
  if (!guildId) {
    throw new DiscordConfigError('MISSING_ENV', 'Missing required env: DISCORD_GUILD_ID');
  }
  const apiBaseUrl = validateApiBaseUrlEnv(env.DISCORD_API_BASE_URL);
  return {
    botToken,
    applicationId,
    guildId,
    apiBaseUrl,
  };
}

export function loadDiscordConfig(
  env: Record<string, string | undefined>,
  options: LoadDiscordConfigOptions = {},
): DiscordConfig {
  const botToken = validateBotTokenEnv(env.DISCORD_BOT_TOKEN);

  const channelId = env.DISCORD_CHANNEL_ID?.trim() ?? '';
  if (!channelId) {
    throw new DiscordConfigError('MISSING_ENV', 'Missing required env: DISCORD_CHANNEL_ID');
  }
  if (!SNOWFLAKE_RE.test(channelId)) {
    throw new DiscordConfigError('INVALID_ENV', 'DISCORD_CHANNEL_ID must be a 15-22 digit snowflake');
  }

  const allowedRaw = env.DISCORD_ALLOWED_USER_IDS?.trim() ?? '';
  if (!allowedRaw) {
    throw new DiscordConfigError(
      'MISSING_ENV',
      'Missing required env: DISCORD_ALLOWED_USER_IDS (fail-closed: allowlist cannot be empty)',
    );
  }
  const allowedList = allowedRaw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (allowedList.length === 0) {
    throw new DiscordConfigError(
      'INVALID_ENV',
      'DISCORD_ALLOWED_USER_IDS must contain at least one Discord user snowflake',
    );
  }
  for (const userId of allowedList) {
    if (!SNOWFLAKE_RE.test(userId)) {
      throw new DiscordConfigError(
        'INVALID_ENV',
        `Invalid user ID in DISCORD_ALLOWED_USER_IDS: ${userId}`,
      );
    }
  }

  const apiBaseUrl = validateApiBaseUrlEnv(env.DISCORD_API_BASE_URL);

  const gatewayUrl = env.DISCORD_GATEWAY_URL?.trim() || 'wss://gateway.discord.gg/?v=10&encoding=json';
  if (!isAllowedWsUrl(gatewayUrl)) {
    throw new DiscordConfigError(
      'INVALID_ENV',
      'DISCORD_GATEWAY_URL must use wss:// (or localhost/127.0.0.1 for tests)',
    );
  }

  const gatewayIntents = parseOptionalPositiveIntEnv(
    env.DISCORD_GATEWAY_INTENTS,
    'DISCORD_GATEWAY_INTENTS',
  );

  const explicitSlash = parseOptionalBooleanEnv(
    env.DISCORD_SLASH_COMMANDS_ENABLED,
    'DISCORD_SLASH_COMMANDS_ENABLED',
  );
  const applicationId = validateSnowflakeEnv(env.DISCORD_APPLICATION_ID, 'DISCORD_APPLICATION_ID');
  const guildId = validateSnowflakeEnv(env.DISCORD_GUILD_ID, 'DISCORD_GUILD_ID');

  const partialSlashConfig = (applicationId && !guildId) || (!applicationId && guildId);
  const mustHaveSlash = options.requireSlashCommands === true
    || explicitSlash === true
    || (explicitSlash !== false && partialSlashConfig);

  if (mustHaveSlash) {
    if (!applicationId) {
      throw new DiscordConfigError(
        'MISSING_ENV',
        'Missing required env: DISCORD_APPLICATION_ID (required when Slash Commands are enabled)',
      );
    }
    if (!guildId) {
      throw new DiscordConfigError(
        'MISSING_ENV',
        'Missing required env: DISCORD_GUILD_ID (required when Slash Commands are enabled)',
      );
    }
  }

  const slashCommandsEnabled = explicitSlash === false
    ? false
    : Boolean(applicationId && guildId);

  return {
    botToken,
    channelId,
    allowedUserIds: new Set(allowedList),
    apiBaseUrl,
    gatewayUrl,
    ...(gatewayIntents !== undefined ? { gatewayIntents } : {}),
    ...(applicationId ? { applicationId } : {}),
    ...(guildId ? { guildId } : {}),
    slashCommandsEnabled,
  };
}

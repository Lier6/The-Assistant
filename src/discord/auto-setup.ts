/** Turns a bot token into every other Discord value setup needs, so nobody has to hunt for IDs in the UI. */

type FetchLike = typeof fetch;

const API = 'https://discord.com/api/v10';
const PORTAL_BOT_PAGE = 'https://discord.com/developers/applications/select/bot';

/** GATEWAY_MESSAGE_CONTENT (100+ servers) and its LIMITED twin, the only one the API may switch on. */
const MESSAGE_CONTENT = 1 << 18;
const MESSAGE_CONTENT_LIMITED = 1 << 19;

const TEXT_CHANNEL = 0;

const INVITE_PERMISSIONS = [
  4, // Manage Channels, for /project forum
  10, // View Channels
  11, // Send Messages
  14, // Embed Links
  15, // Attach Files
  16, // Read Message History
  35, // Create Public Threads
  38, // Send Messages in Threads
].reduce((sum, bit) => sum | (1n << BigInt(bit)), 0n);

export class DiscordTokenError extends Error {}

export interface DiscordAutoSetupOptions {
  token: string;
  /** '' means Enter. */
  ask: (question: string) => Promise<string>;
  log: (line: string) => void;
  fetchImpl?: FetchLike;
}

export function buildInviteUrl(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot%20applications.commands&permissions=${INVITE_PERMISSIONS}`;
}

async function pick<T extends { name: string }>(
  title: string,
  items: readonly T[],
  options: DiscordAutoSetupOptions,
): Promise<T> {
  if (items.length === 1) return items[0]!;
  options.log(title);
  items.forEach((item, i) => options.log(`  ${i + 1}. ${item.name}`));
  for (;;) {
    const answer = (await options.ask(`Gõ số 1-${items.length} (Enter = 1): `)).trim() || '1';
    const chosen = /^\d+$/.test(answer) ? items[Number(answer) - 1] : undefined;
    if (chosen) return chosen;
    options.log('Số không hợp lệ, nhập lại.');
  }
}

/** Throws DiscordTokenError for a rejected token, and a plain Error when Discord cannot be reached. */
export async function discoverDiscordValues(options: DiscordAutoSetupOptions): Promise<Record<string, string>> {
  const { log } = options;
  const request = async (route: string, body?: object): Promise<any> => {
    const res = await (options.fetchImpl ?? fetch)(`${API}${route}`, {
      method: body ? 'PATCH' : 'GET',
      headers: { Authorization: `Bot ${options.token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) throw new DiscordTokenError('Discord từ chối token này.');
    if (!res.ok) throw new Error(`Discord trả lỗi HTTP ${res.status} (${route}).`);
    return res.json();
  };

  const app = await request('/applications/@me');
  const ownerId = app.team?.owner_user_id ?? app.owner?.id;
  if (typeof app.id !== 'string' || typeof ownerId !== 'string') throw new Error('Discord không trả về thông tin app.');
  log(`Đã nhận bot "${app.name}". Chỉ chủ app${app.team || !app.owner?.username ? '' : ` (${app.owner.username})`} điều khiển được bot.`);

  const flags = Number(app.flags ?? 0);
  if (!(flags & (MESSAGE_CONTENT | MESSAGE_CONTENT_LIMITED))) {
    try {
      const updated = await request('/applications/@me', { flags: flags | MESSAGE_CONTENT_LIMITED });
      if (!(Number(updated.flags ?? 0) & MESSAGE_CONTENT_LIMITED)) throw new Error('flag unchanged');
      log('Đã bật quyền đọc nội dung tin nhắn (Message Content Intent).');
    } catch {
      log(`Chưa tự bật được Message Content Intent. Mở ${PORTAL_BOT_PAGE}, bật nó trong mục "Privileged Gateway Intents" rồi lưu.`);
      await options.ask('Bật xong thì nhấn Enter: ');
    }
  }

  let guilds: Array<{ id: string; name: string }> = await request('/users/@me/guilds');
  while (guilds.length === 0) {
    log('Mở link này để mời bot vào server Discord riêng của bạn:');
    log(`  ${buildInviteUrl(app.id)}`);
    await options.ask('Mời xong thì nhấn Enter: ');
    guilds = await request('/users/@me/guilds');
    if (guilds.length === 0) log('Bot chưa vào server nào, thử lại nhé.');
  }
  const guild = await pick('Bot đang ở nhiều server, chọn một:', guilds, options);

  const channels: Array<{ id: string; name: string; type: number; position?: number }> =
    await request(`/guilds/${guild.id}/channels`);
  const text = channels
    .filter((c) => c.type === TEXT_CHANNEL)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  if (text.length === 0) throw new Error(`Server "${guild.name}" chưa có kênh chat nào.`);
  const channel = await pick('Chọn kênh chat chính của bot:', text, options);
  log(`Server: ${guild.name} · Kênh: #${channel.name}`);

  return {
    DISCORD_APPLICATION_ID: app.id,
    DISCORD_GUILD_ID: guild.id,
    DISCORD_CHANNEL_ID: channel.id,
    DISCORD_ALLOWED_USER_IDS: ownerId,
  };
}

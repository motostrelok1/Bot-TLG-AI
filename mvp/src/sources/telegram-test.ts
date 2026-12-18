import type { Config, SourceConfig } from '../config/config.ts';
import type { Store } from '../storage/store.ts';
import { record, TEST_PREFIX } from './event.ts';
import { emptyCounts, type Counts } from './fixture.ts';

/** No real-user content is supported. The explicit prefix is a test interlock. */
export { TEST_PREFIX } from './event.ts';
type BotMethod = 'getMe' | 'getChat' | 'getChatMember' | 'getUpdates';
export type BotCall = (method: BotMethod, body: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
export function botApi(token: string, fetcher: typeof fetch = fetch): BotCall {
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error('TELEGRAM_BOT_TOKEN missing/invalid (value omitted)');
  return async (method, body, signal) => {
    const timeout = AbortSignal.timeout(method === 'getUpdates' ? 40000 : 10000);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetcher('https://api.telegram.org/bot' + token + '/' + method, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        redirect: 'error', signal: abort
      });
    } catch { throw new Error('Telegram network failure: ' + method); }
    if (!response.ok) throw new Error('Telegram HTTP failure: ' + method + ' (' + response.status + ')');
    let result: unknown;
    try { result = await response.json(); } catch { throw new Error('Telegram invalid JSON: ' + method); }
    const payload = record(result);
    if (!payload || payload.ok !== true || !Object.hasOwn(payload, 'result')) throw new Error('Telegram API failure: ' + method);
    return payload.result;
  };
}
const positiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const toTime = (seconds: unknown): string | null => {
  if (!positiveInt(seconds) || seconds > 253402300799) return null;
  return new Date(seconds * 1000).toISOString();
};
export class TelegramTestSource {
  private chatMap = new Map<string, SourceConfig>();
  private cursorKey: string | null = null;
  private config: Config;
  private store: Store;
  private call: BotCall;
  constructor(config: Config, store: Store, call: BotCall, confirmation: boolean) {
    if (config.mode !== 'telegram_test' || !confirmation) throw new Error('Explicit synthetic-channel confirmation required');
    this.config = config; this.store = store; this.call = call;
    for (const s of config.sources) {
      if (s.kind === 'telegram_test' && store.isAllowed(s.id) && s.chat_id) this.chatMap.set(s.chat_id, s);
    }
    if (!this.chatMap.size) throw new Error('No allowed synthetic test channels');
  }
  async checkAccess(signal?: AbortSignal): Promise<void> {
    if (this.store.paused) throw new Error('System paused');
    if (Array.from(this.chatMap.values()).some(s => !this.store.isAllowed(s.id))) throw new Error('Test source permission changed');
    const me = record(await this.call('getMe', {}, signal));
    if (!me || !positiveInt(me.id) || me.is_bot !== true) throw new Error('Cannot verify Telegram bot identity');
    for (const [chatId] of this.chatMap) {
      const chat = record(await this.call('getChat', { chat_id: Number(chatId) }, signal));
      if (!chat || String(chat.id) !== chatId || chat.type !== 'channel') throw new Error('Allowlist entry is not the configured channel');
      const membership = record(await this.call('getChatMember', { chat_id: Number(chatId), user_id: me.id }, signal));
      const member = record(membership?.user);
      if (!member || member.id !== me.id || (membership?.status !== 'administrator' && membership?.status !== 'creator')) throw new Error('Bot is not confirmed as channel administrator');
    }
    this.cursorKey = 'telegram-test:' + me.id;
  }
  async pollOnce(signal?: AbortSignal): Promise<Counts> {
    if (!this.cursorKey) throw new Error('Telegram test access not checked');
    const counts = emptyCounts();
    if (this.store.paused || signal?.aborted) return counts;
    if (Array.from(this.chatMap.values()).some(s => !this.store.isAllowed(s.id))) throw new Error('Test source permission changed');
    this.store.purgeExpired();
    const offset = this.store.getCursor(this.cursorKey);
    const request: Record<string, unknown> = { timeout: 25, limit: 100, allowed_updates: ['channel_post'] };
    if (offset !== null) request.offset = offset;
    const updates = await this.call('getUpdates', request, signal);
    if (!Array.isArray(updates)) throw new Error('Invalid Telegram update list');
    // Do not acknowledge malformed batch; never skip beyond an unverified cursor.
    if (updates.some(u => { const id = record(u)?.update_id; return !positiveInt(id) || id >= Number.MAX_SAFE_INTEGER; })) throw new Error('Invalid Telegram update ID');
    updates.sort((a,b) => Number(record(a)?.update_id) - Number(record(b)?.update_id));
    for (const u of updates) {
      if (signal?.aborted || this.store.paused) break;
      const update = record(u)!;
      const updateId = Number(update.update_id);
      const post = record(update.channel_post);
      const chat = record(post?.chat);
      const source = chat?.type === 'channel' && typeof chat.id === 'number' && Number.isSafeInteger(chat.id) ? this.chatMap.get(String(chat.id)) : undefined;
      if (!source || !this.store.isAllowed(source.id)) {
        // Ignore/drop before reading message text; never store it.
        counts.ignored++;
      } else if (!post || typeof post.text !== 'string' || !post.text.startsWith(TEST_PREFIX + ' ') ||
        post.text.slice(TEST_PREFIX.length).trim().length === 0) {
        counts.ignored++;
      } else {
        const published = toTime(post.date);
        if (!published || !positiveInt(post.message_id)) counts.invalid++;
        else counts[this.store.ingest({
          source_id: source.id, message_id: String(post.message_id), published_at: published,
          received_at: new Date().toISOString(), text: post.text,
          author_id: null, author_name: null, username: null, message_url: null
        })]++;
      }
      // Only advance after the durable message+job transaction or an intentional
      // ignored/invalid outcome. A crash before cursor write replays a deduplicated event.
      this.store.setCursor(this.cursorKey, updateId + 1);
    }
    return counts;
  }
}

import { readFileSync } from 'node:fs';

export type Permission = 'allowed' | 'blocked' | 'unknown';
export type SourceKind = 'fixture' | 'telegram_test';
export type SourceConfig = {
  id: string;
  kind: SourceKind;
  enabled: boolean;
  permission_status: Permission;
  permission_reference: string | null;
  chat_id: string | null;
  synthetic_only: boolean;
};
export type Config = {
  mode: SourceKind;
  profile: { name: string; region: string; target_client: string; markers: string[]; stop_words: string[]; version: string };
  sources: SourceConfig[];
  ai: { mode: 'mock'; provider: string | null; model: string | null; monthly_limit_rub: number; pricing: unknown };
  telegram: { mode: 'mock'; owner_id_env: string; bot_token_env: string };
  settings: { timezone: string; daily_report_time: string; paused: boolean; retention_days: number | null };
};
export class ConfigError extends Error {}
const fail = (name: string): never => { throw new ConfigError('Invalid configuration: ' + name); };
const obj = (x: unknown, key: string): Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : fail(key);
const str = (x: unknown, key: string): string => typeof x === 'string' && x.trim() && x.length <= 500 ? x : fail(key);
const nullableStr = (x: unknown, key: string): string | null => x == null ? null : str(x, key);
const bool = (x: unknown, key: string): boolean => typeof x === 'boolean' ? x : fail(key);
const list = (x: unknown, key: string): string[] => Array.isArray(x) && x.every(v => typeof v === 'string' && v.trim() && v.length <= 500) ? x as string[] : fail(key);
export const validSourceId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v);

export function validateConfig(input: unknown): Config {
  const x = obj(input, 'root');
  if (x.mode !== 'fixture' && x.mode !== 'telegram_test') fail('mode');
  const profile = obj(x.profile, 'profile');
  const settings = obj(x.settings, 'settings');
  const ai = obj(x.ai, 'ai');
  const telegram = obj(x.telegram, 'telegram');
  // Stage 1 deliberately has no live AI or notification integration.
  if (ai.mode !== 'mock' || telegram.mode !== 'mock') fail('stage 1 modes must be mock');
  if (typeof ai.monthly_limit_rub !== 'number' || !Number.isFinite(ai.monthly_limit_rub) || ai.monthly_limit_rub !== 0) fail('ai.monthly_limit_rub must be 0 at stage 1');
  if (!Array.isArray(x.sources) || x.sources.length < 1 || x.sources.length > 3) fail('sources (1–3)');
  const ids = new Set<string>(), chats = new Set<string>();
  const sources: SourceConfig[] = (x.sources as unknown[]).map(raw => {
    const s = obj(raw, 'source');
    if (!validSourceId(s.id) || ids.has(s.id as string)) fail('source.id');
    const id = s.id as string;
    ids.add(id);
    if (s.kind !== x.mode) fail('source.kind must match mode');
    const kind = s.kind as SourceKind;
    const enabled = bool(s.enabled, 'source.enabled');
    const permission = s.permission_status ?? (kind === 'fixture' ? 'allowed' : 'unknown');
    if (permission !== 'allowed' && permission !== 'unknown' && permission !== 'blocked') fail('source.permission_status');
    const reference = nullableStr(s.permission_reference, 'source.permission_reference');
    const chat = nullableStr(s.chat_id, 'source.chat_id');
    const synthetic = kind === 'fixture' || s.synthetic_only === true;
    if (kind === 'telegram_test') {
      if (!chat || !/^-100\d{3,16}$/.test(chat) || !Number.isSafeInteger(Number(chat)) || chats.has(chat)) fail('source.chat_id (unique channel ID string)');
      chats.add(chat as string);
      if (enabled && permission === 'allowed' && (!reference || !synthetic)) fail('test channel requires explicit synthetic_only and permission_reference');
    } else if (chat !== null) fail('fixture chat_id');
    return { id, kind, enabled, permission_status: permission as Permission, permission_reference: reference, chat_id: chat, synthetic_only: synthetic };
  });
  const timezone = str(settings.timezone, 'settings.timezone');
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch { fail('settings.timezone'); }
  const time = str(settings.daily_report_time, 'settings.daily_report_time');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail('settings.daily_report_time');
  const retention = settings.retention_days;
  if (retention !== null && (!Number.isSafeInteger(retention) || (retention as number) < 1 || (retention as number) > 3650)) fail('settings.retention_days');
  if (x.mode === 'telegram_test' && retention === null) fail('telegram test retention_days');
  const tokenEnv = str(telegram.bot_token_env, 'telegram.bot_token_env');
  const ownerEnv = str(telegram.owner_id_env, 'telegram.owner_id_env');
  if (!/^[A-Z][A-Z0-9_]*$/.test(tokenEnv) || !/^[A-Z][A-Z0-9_]*$/.test(ownerEnv)) fail('telegram environment variable name');
  return {
    mode: x.mode as SourceKind,
    profile: { name: str(profile.name, 'profile.name'), region: str(profile.region, 'profile.region'), target_client: str(profile.target_client, 'profile.target_client'), markers: list(profile.markers, 'profile.markers'), stop_words: list(profile.stop_words, 'profile.stop_words'), version: str(profile.version, 'profile.version') },
    sources,
    ai: { mode: 'mock', provider: nullableStr(ai.provider, 'ai.provider'), model: nullableStr(ai.model, 'ai.model'), monthly_limit_rub: 0, pricing: ai.pricing ?? null },
    telegram: { mode: 'mock', owner_id_env: ownerEnv, bot_token_env: tokenEnv },
    settings: { timezone, daily_report_time: time, paused: bool(settings.paused, 'settings.paused'), retention_days: retention as number | null }
  };
}
export function loadConfig(path: string): Config {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new ConfigError('Cannot read/parse configuration (content omitted)'); }
  return validateConfig(parsed);
}

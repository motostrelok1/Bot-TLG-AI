import { validSourceId } from '../config/config.ts';

export const TEST_PREFIX = '[MVP-TEST]';

export type NormalizedEvent = {
  source_id: string;
  message_id: string;
  published_at: string;
  received_at: string;
  text: string;
  author_id: null;
  author_name: null;
  username: null;
  message_url: null;
};
export class EventError extends Error {}
const invalid = (key: string): never => { throw new EventError('Invalid event: ' + key); };
export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function iso(value: unknown, key: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) invalid(key);
  const s = value as string;
  const time = Date.parse(s);
  if (!Number.isFinite(time)) invalid(key);
  const canonical = new Date(time).toISOString();
  if (canonical !== (s.includes('.') ? s : s.replace('Z', '.000Z'))) invalid(key);
  return canonical;
}
export function normalizeEvent(value: unknown): NormalizedEvent {
  const x = record(value);
  if (!x) invalid('object');
  const event = x!;
  if (!validSourceId(event.source_id)) invalid('source_id');
  if (typeof event.message_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(event.message_id)) invalid('message_id');
  if (typeof event.text !== 'string' || !event.text.trim() || event.text.length > 16384) invalid('text');
  // Only synthetic events are allowed at this stage; personal metadata never persists.
  for (const key of ['author_id', 'author_name', 'username', 'message_url']) {
    if (event[key] != null) invalid(key + ' must be null in synthetic mode');
  }
  return {
    source_id: event.source_id as string,
    message_id: event.message_id as string,
    published_at: iso(event.published_at, 'published_at'),
    received_at: iso(event.received_at, 'received_at'),
    text: event.text as string,
    author_id: null, author_name: null, username: null, message_url: null
  };
}

import { readFileSync } from 'node:fs';
import type { Store, IngestResult } from '../storage/store.ts';

export type Counts = Record<IngestResult | 'ignored', number>;
export const emptyCounts = (): Counts => ({ inserted: 0, duplicate: 0, blocked_permission: 0, paused: 0, invalid: 0, ignored: 0 });
export function ingestFixture(store: Store, path: string): Counts {
  let events: unknown;
  try { events = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('Cannot read/parse fixture (content omitted)'); }
  if (!Array.isArray(events)) throw new Error('Fixture must contain an event array');
  const counts = emptyCounts();
  for (const e of events) counts[store.ingest(e)]++;
  return counts;
}

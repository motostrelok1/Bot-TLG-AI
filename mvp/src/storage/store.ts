import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Config } from '../config/config.ts';
import { validSourceId } from '../config/config.ts';
import { normalizeEvent, record, EventError, TEST_PREFIX } from '../sources/event.ts';
export type IngestResult = 'inserted' | 'duplicate' | 'blocked_permission' | 'paused' | 'invalid';
type Row = Record<string, unknown>;
const now = () => new Date().toISOString();

export class Store {
  private db: DatabaseSync;
  private config: Config;
  constructor(path: string, config: Config) {
    this.config = config;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.migrate();
      this.applyConfig(config);
    } catch (err) { this.db.close(); throw err; }
  }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  private migrate() {
    this.tx(() => {
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version !== 0 && version !== 1) throw new Error('Unsupported database schema version');
      if (version === 1) return;
      this.db.exec(`
        CREATE TABLE sources (
          id TEXT PRIMARY KEY, display_name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('fixture','telegram_test')),
          enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
          permission_status TEXT NOT NULL CHECK(permission_status IN ('allowed','unknown','blocked')),
          permission_reference TEXT, chat_id TEXT, last_seen_at TEXT, last_error TEXT
        ) STRICT;
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id), message_id TEXT NOT NULL,
          published_at TEXT NOT NULL, received_at TEXT NOT NULL, text TEXT NOT NULL,
          author_id TEXT, author_name TEXT, username TEXT, message_url TEXT,
          processing_status TEXT NOT NULL DEFAULT 'received',
          profile_version TEXT NOT NULL, created_at TEXT NOT NULL,
          UNIQUE(source_id, message_id)
        ) STRICT;
        CREATE TABLE jobs (
          id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK(kind='filter'),
          status TEXT NOT NULL CHECK(status IN ('pending','running','paused','blocked_permission','done')),
          attempts INTEGER NOT NULL DEFAULT 0, next_run_at TEXT NOT NULL, last_error TEXT,
          UNIQUE(message_id, kind)
        ) STRICT;
        CREATE INDEX jobs_ready ON jobs(status,next_run_at,id);
        CREATE TABLE source_cursors (key TEXT PRIMARY KEY, next_offset INTEGER NOT NULL CHECK(next_offset>=0)) STRICT;
        PRAGMA user_version=1;
      `);
    });
  }
  applyConfig(config: Config) {
    // Reconcile atomically; omitted sources are disabled. Revoked work stays blocked
    // even after re-enabling until reviewed explicitly; never resume silently.
    this.tx(() => {
      const existing = this.db.prepare('SELECT id,kind,chat_id FROM sources').all();
      for (const s of config.sources) {
        const old = existing.find(row => row.id === s.id);
        if (old && (old.kind !== s.kind || old.chat_id !== s.chat_id)) throw new Error('Source ID cannot change kind or chat binding');
      }
      this.db.exec("UPDATE sources SET enabled=0, permission_status='unknown'");
      const upsert = this.db.prepare(`INSERT INTO sources(id,display_name,kind,enabled,permission_status,permission_reference,chat_id)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,
        permission_status=excluded.permission_status,permission_reference=excluded.permission_reference`);
      for (const s of config.sources) upsert.run(s.id, s.id, s.kind, Number(s.enabled), s.permission_status, s.permission_reference, s.chat_id);
      this.db.exec(`UPDATE jobs SET status='blocked_permission',last_error='source_not_allowed'
         WHERE status IN ('pending','running','paused') AND message_id IN
         (SELECT m.id FROM messages m JOIN sources s ON s.id=m.source_id WHERE s.enabled=0 OR s.permission_status<>'allowed');
        UPDATE messages SET processing_status='blocked_permission' WHERE id IN
         (SELECT message_id FROM jobs WHERE status='blocked_permission');`);
      // Only local filter jobs exist, and the MVP has one active process. A crashed
      // local job may be reclaimed on startup; no external side effects are retried.
      this.db.exec("UPDATE jobs SET status='pending',last_error='recovered_local_job' WHERE status='running'");
      this.db.exec(config.settings.paused
        ? "UPDATE jobs SET status='paused' WHERE status='pending'"
        : "UPDATE jobs SET status='pending' WHERE status='paused'");
    });
    this.config = config;
    this.purgeExpired();
  }
  isAllowed(sourceId: string): boolean {
    const s = this.config.sources.find(x => x.id === sourceId);
    return !!s && s.kind === this.config.mode && s.enabled && s.permission_status === 'allowed'
      && (s.kind === 'fixture' || (s.synthetic_only && !!s.permission_reference));
  }
  get paused(): boolean { return this.config.settings.paused; }
  ingest(value: unknown): IngestResult {
    const raw = record(value);
    if (!raw || !validSourceId(raw.source_id)) return 'invalid';
    if (this.paused) return 'paused';
    if (!this.isAllowed(raw.source_id)) return 'blocked_permission';
    let event;
    try { event = normalizeEvent(value); } catch (err) { if (err instanceof EventError) return 'invalid'; throw err; }
    if (this.config.mode === 'telegram_test' && (!event.text.startsWith(TEST_PREFIX + ' ') || !event.text.slice(TEST_PREFIX.length).trim())) return 'invalid';
    return this.tx(() => {
      const allowed = this.db.prepare("SELECT 1 AS ok FROM sources WHERE id=? AND enabled=1 AND permission_status='allowed'").get(event.source_id);
      if (!allowed) return 'blocked_permission';
      const created = now();
      const inserted = this.db.prepare(`INSERT INTO messages(source_id,message_id,published_at,received_at,text,
      author_id,author_name,username,message_url,profile_version,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,message_id) DO NOTHING RETURNING id`).get(
        event.source_id,event.message_id,event.published_at,event.received_at,event.text,
        event.author_id,event.author_name,event.username,event.message_url,this.config.profile.version,created);
      if (!inserted) return 'duplicate';
      this.db.prepare("INSERT INTO jobs(message_id,kind,status,next_run_at) VALUES(?,'filter','pending',?)").run(inserted.id as number,created);
      this.db.prepare('UPDATE sources SET last_seen_at=? WHERE id=?').run(created,event.source_id);
      return 'inserted';
    });
  }
  // Internal claim contract for the next stage. Stage 1 never executes the filter.
  claimNext(): Row | undefined {
    if (this.paused) return undefined;
    return this.tx(() => this.db.prepare(`UPDATE jobs SET status='running',attempts=attempts+1
      WHERE id=(SELECT j.id FROM jobs j JOIN messages m ON m.id=j.message_id JOIN sources s ON s.id=m.source_id
        WHERE j.status='pending' AND j.next_run_at<=? AND s.enabled=1 AND s.permission_status='allowed'
        ORDER BY j.id LIMIT 1) RETURNING *`).get(now()) as Row | undefined);
  }
  getCursor(key: string): number | null {
    const row = this.db.prepare('SELECT next_offset FROM source_cursors WHERE key=?').get(key);
    return row ? Number(row.next_offset) : null;
  }
  setCursor(key: string, nextOffset: number) {
    if (!Number.isSafeInteger(nextOffset) || nextOffset < 0) throw new Error('Invalid cursor');
    this.db.prepare(`INSERT INTO source_cursors(key,next_offset) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET next_offset=max(next_offset,excluded.next_offset)`).run(key,nextOffset);
  }
  purgeExpired(at = Date.now()): number {
    const days = this.config.settings.retention_days;
    if (days === null) return 0;
    const cutoff = new Date(at - days * 86400000).toISOString();
    // For test Telegram only; fixture timestamps can be historical to reproduce tests.
    const result = this.db.prepare("DELETE FROM messages WHERE created_at < ? AND source_id IN (SELECT id FROM sources WHERE kind='telegram_test')").run(cutoff);
    return Number(result.changes);
  }
  stats(): { messages: number; jobs: Record<string, number> } {
    const messages = Number(this.db.prepare('SELECT count(*) AS n FROM messages').get()?.n ?? 0);
    const jobs: Record<string, number> = {};
    for (const r of this.db.prepare('SELECT status,count(*) AS n FROM jobs GROUP BY status ORDER BY status').all()) jobs[String(r.status)] = Number(r.n);
    return { messages, jobs };
  }
  close() { this.db.close(); }
}

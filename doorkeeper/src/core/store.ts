// SQLite store (node:sqlite, built in). Wakes, per-channel cursors, per-mind state, acks.
import { DatabaseSync } from 'node:sqlite';
import type { MindState, Snowflake, Wake } from '../types.js';

export type StoredWake = Wake & { seq: number };
export const MAX_WAKE_AGE_MS = 7 * 24 * 3600_000;

export function emptyState(): MindState {
  return { holds: {}, watches: {}, presence: {}, warm: {} };
}

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wakes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        mind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        private_until INTEGER
      );
      CREATE INDEX IF NOT EXISTS wakes_mind_seq ON wakes(mind, seq);
      CREATE TABLE IF NOT EXISTS cursors (
        channel_id TEXT PRIMARY KEY, last_id TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mind_state (mind TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS carryover (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, private_until INTEGER);
      CREATE TABLE IF NOT EXISTS acks (mind TEXT PRIMARY KEY, through_seq INTEGER NOT NULL, at INTEGER NOT NULL);
    `);
  }

  close() { this.db.close(); }

  // ---- wakes
  addWake(w: Wake, privateUntil: number | null): number {
    const r = this.db.prepare('INSERT INTO wakes (mind, payload, created_at, private_until) VALUES (?,?,?,?)')
      .run(w.mind, JSON.stringify(w), w.createdAt, privateUntil);
    return Number(r.lastInsertRowid);
  }

  wakesAfter(mind: string, after: number, limit: number, now: number): StoredWake[] {
    const rows = this.db.prepare(
      'SELECT seq, payload FROM wakes WHERE mind=? AND seq>? AND (private_until IS NULL OR private_until>?) ORDER BY seq LIMIT ?'
    ).all(mind, after, now, limit) as Array<{ seq: number; payload: string }>;
    return rows.map(r => ({ ...(JSON.parse(r.payload) as Wake), seq: Number(r.seq) }));
  }

  /** The highest seq ever issued (survives deletes), 0 if none. */
  head(): number {
    const r = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'wakes'").get() as { seq: number } | undefined;
    return r ? Number(r.seq) : 0;
  }

  lastWakeAt(mind: string): number | null {
    const r = this.db.prepare('SELECT MAX(created_at) AS t FROM wakes WHERE mind=?').get(mind) as { t: number | null };
    return r.t ?? null;
  }

  queueDepth(mind: string, now: number): number {
    const through = this.getAck(mind)?.through ?? 0;
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM wakes WHERE mind=? AND seq>? AND (private_until IS NULL OR private_until>?)')
      .get(mind, through, now) as { n: number };
    return Number(r.n);
  }

  /** Drop this mind's undelivered (not yet acked) wakes created before `beforeMs`. */
  clearBefore(mind: string, beforeMs: number): number {
    const through = this.getAck(mind)?.through ?? 0;
    const r = this.db.prepare('DELETE FROM wakes WHERE mind=? AND seq>? AND created_at<?').run(mind, through, beforeMs);
    return Number(r.changes);
  }

  /** Delete expired private wakes and anything past the max age. Returns rows removed. */
  sweep(now: number, maxAgeMs = MAX_WAKE_AGE_MS): number {
    this.db.prepare('DELETE FROM carryover WHERE private_until IS NOT NULL AND private_until<=?').run(now);
    const r = this.db.prepare('DELETE FROM wakes WHERE (private_until IS NOT NULL AND private_until<=?) OR created_at<?')
      .run(now, now - maxAgeMs);
    return Number(r.changes);
  }

  // ---- carryover: messages the policy was still holding, kept across restarts (replaced wholesale each save)
  replaceCarryover(items: Array<{ json: string; privateUntil: number | null }>) {
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM carryover');
      const ins = this.db.prepare('INSERT INTO carryover (payload, private_until) VALUES (?,?)');
      for (const i of items) ins.run(i.json, i.privateUntil);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  /** Live (unexpired) carried-over messages, oldest first; the table is emptied. */
  takeCarryover(now: number): string[] {
    const rows = this.db.prepare('SELECT payload FROM carryover WHERE private_until IS NULL OR private_until>? ORDER BY id').all(now) as Array<{ payload: string }>;
    this.db.exec('DELETE FROM carryover');
    return rows.map(r => r.payload);
  }

  // ---- acks
  ack(mind: string, through: number, at: number) {
    this.db.prepare(`INSERT INTO acks (mind, through_seq, at) VALUES (?,?,?)
      ON CONFLICT(mind) DO UPDATE SET through_seq=MAX(through_seq, excluded.through_seq), at=excluded.at`).run(mind, through, at);
  }
  getAck(mind: string): { through: number; at: number } | null {
    const r = this.db.prepare('SELECT through_seq, at FROM acks WHERE mind=?').get(mind) as any;
    return r ? { through: Number(r.through_seq), at: Number(r.at) } : null;
  }

  // ---- cursors (snowflakes compare by length, then lexically)
  setCursor(channelId: Snowflake, lastId: Snowflake, now: number) {
    this.db.prepare(`INSERT INTO cursors (channel_id, last_id, updated_at) VALUES (?,?,?)
      ON CONFLICT(channel_id) DO UPDATE SET last_id=excluded.last_id, updated_at=excluded.updated_at
      WHERE length(excluded.last_id)>length(last_id) OR (length(excluded.last_id)=length(last_id) AND excluded.last_id>last_id)`)
      .run(channelId, lastId, now);
  }
  allCursors(): Record<Snowflake, Snowflake> {
    const rows = this.db.prepare('SELECT channel_id, last_id FROM cursors').all() as Array<{ channel_id: string; last_id: string }>;
    return Object.fromEntries(rows.map(r => [r.channel_id, r.last_id]));
  }

  // ---- mind state
  loadState(mind: string): MindState {
    const r = this.db.prepare('SELECT json FROM mind_state WHERE mind=?').get(mind) as { json: string } | undefined;
    if (!r) return emptyState();
    try { return { ...emptyState(), ...JSON.parse(r.json) }; } catch { return emptyState(); }
  }
  saveState(mind: string, s: MindState) {
    this.db.prepare('INSERT INTO mind_state (mind, json) VALUES (?,?) ON CONFLICT(mind) DO UPDATE SET json=excluded.json')
      .run(mind, JSON.stringify(s));
  }
}

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Attempt {
  id: string;
  at: number;
  inputTokens: number;
  outputTokens: number;
  /** Committed before inference, cleared atomically with usage and cooldown. */
  pendingUntil?: number;
}
export interface RouteState { attempts: Attempt[]; cooldownUntil: number; consecutiveOverloads: number }
export interface AiQuotaStore {
  update<T>(key: string, change: (state: RouteState) => T): T;
}

function emptyState(): RouteState {
  return { attempts: [], cooldownUntil: 0, consecutiveOverloads: 0 };
}

export class MemoryAiQuotaStore implements AiQuotaStore {
  private readonly states = new Map<string, RouteState>();

  update<T>(key: string, change: (state: RouteState) => T): T {
    const state = structuredClone(this.states.get(key) ?? emptyState());
    const result = change(state);
    this.states.set(key, state);
    return result;
  }

  clear(): void { this.states.clear(); }
}

/** Separate from the listing DB: quota reservations must commit before network
 * calls, even when the caller is inside a listing ingestion transaction. */
export class SqliteAiQuotaStore implements AiQuotaStore {
  private db?: DatabaseSync;

  constructor(private readonly path: string) {}

  private connection(): DatabaseSync {
    if (!this.db) {
      mkdirSync(dirname(resolve(this.path)), { recursive: true });
      const db = new DatabaseSync(this.path);
      try {
        db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS ai_route_quota (
            route_key TEXT PRIMARY KEY, state_json TEXT NOT NULL
          );`);
        this.db = db;
      } catch (error) {
        db.close();
        throw error;
      }
    }
    return this.db;
  }

  update<T>(key: string, change: (state: RouteState) => T): T {
    const db = this.connection();
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT state_json FROM ai_route_quota WHERE route_key = ?').get(key);
      const state = row ? JSON.parse(String(row.state_json)) as RouteState : emptyState();
      const result = change(state);
      db.prepare(`INSERT INTO ai_route_quota(route_key, state_json) VALUES (?, ?)
        ON CONFLICT(route_key) DO UPDATE SET state_json = excluded.state_json`).run(key, JSON.stringify(state));
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void { this.db?.close(); this.db = undefined; }
}

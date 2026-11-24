/** Private event store for the monitor. Logging failures never propagate. */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const SCHEMA_VERSION = 1;

const DDL = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms INTEGER NOT NULL,
  client TEXT NOT NULL,
  repo TEXT,
  tool TEXT NOT NULL,
  args_summary TEXT,
  latency_ms REAL,
  relay_overhead_ms REAL,
  resp_bytes INTEGER,
  is_error INTEGER NOT NULL DEFAULT 0,
  error_kind TEXT,
  session_id TEXT,
  tokens_before INTEGER,
  tokens_after INTEGER,
  request_id TEXT,
  full_capture TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_events_client_ts ON events(client, ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_events_repo_ts ON events(repo, ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_events_tool_ts ON events(tool, ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_events_error_ts ON events(is_error, ts_ms DESC);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export interface MonitorEvent {
  ts_ms?: number;
  client?: string;
  repo?: string | null;
  tool?: string;
  args_summary?: string | null;
  latency_ms?: number | null;
  relay_overhead_ms?: number | null;
  resp_bytes?: number | null;
  is_error?: number;
  error_kind?: string | null;
  session_id?: string | null;
  tokens_before?: number | null;
  tokens_after?: number | null;
  request_id?: string | null;
  full_capture?: string | null;
}

export type EventRow = MonitorEvent & { id: number };

const COLUMNS = [
  "ts_ms", "client", "repo", "tool", "args_summary", "latency_ms",
  "relay_overhead_ms", "resp_bytes", "is_error", "error_kind",
  "session_id", "tokens_before", "tokens_after", "request_id", "full_capture",
] as const;

export class EventsDb {
  #db: DatabaseSync | null = null;
  #disabled = false;
  #consecutiveFailures = 0;
  #path: string;
  #logPath: string;

  constructor(home: string, client = "unknown") {
    const dir = path.resolve(home);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#path = path.join(dir, "events.sqlite");
    this.#logPath = path.join(dir, "logs", `proxy-${client}.log`);
    fs.mkdirSync(path.dirname(this.#logPath), { recursive: true, mode: 0o700 });
    try {
      this.#db = new DatabaseSync(this.#path);
      this.#db.exec("PRAGMA journal_mode=WAL;");
      this.#db.exec("PRAGMA busy_timeout=5000;");
      this.#db.exec(DDL);
      this.setMeta("schema_version", String(SCHEMA_VERSION));
      fs.chmodSync(this.#path, 0o600);
    } catch (err) {
      this.#fail("open", err);
    }
  }

  #fail(operation: string, err: unknown): void {
    this.#consecutiveFailures++;
    if (this.#consecutiveFailures === 3) this.#disabled = true;
    try {
      const message = err instanceof Error ? err.message : String(err);
      fs.appendFileSync(this.#logPath,
        `${new Date().toISOString()} monitor logging error (${operation}, ${this.#consecutiveFailures}): ${message}\n`);
    } catch { /* logging must never throw */ }
  }

  get disabled(): boolean { return this.#disabled; }
  get path(): string { return this.#path; }

  setMeta(key: string, value: string): void {
    if (!this.#db || this.#disabled) return;
    try {
      this.#db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(key, String(value));
      this.#consecutiveFailures = 0;
    } catch (err) { this.#fail("setMeta", err); }
  }

  append(event: MonitorEvent): boolean {
    if (!this.#db || this.#disabled) return false;
    try {
      this.#db.prepare(
        `INSERT INTO events(${COLUMNS.join(",")}) VALUES(${COLUMNS.map(() => "?").join(",")})`,
      ).run(...COLUMNS.map((column) => (event[column] ?? null) as string | number | null));
      this.#consecutiveFailures = 0;
      return true;
    } catch (err) {
      this.#fail("append", err);
      return false;
    }
  }

  querySince(id = 0, limit = 200): EventRow[] {
    if (!this.#db || this.#disabled) return [];
    try {
      return this.#db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?")
        .all(id, limit) as unknown as EventRow[];
    } catch (err) {
      this.#fail("querySince", err);
      return [];
    }
  }

  close(): void {
    try { this.#db?.close(); } catch { /* ignore */ }
  }
}

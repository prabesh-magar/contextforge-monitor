/**
 * Phase 0 collector: read-only HTTP + WebSocket view over events.sqlite.
 *
 * Runs in its own process. It never writes to the events DB and never touches
 * the agent's stdio, so a collector crash cannot affect a live tool call.
 */
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { CLIENTS, configPath as clientConfigPath, readConfig, detectWrap } from "../install/clients.js";

const DEFAULT_USD_PER_MILLION = 2;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const webCandidates = [
  path.resolve(moduleDir, "..", "..", "web-build"),      // src/monitor → <root>/web-build
  path.resolve(moduleDir, "..", "..", "..", "web-build"), // dist/src/monitor → <root>/web-build
  path.resolve(moduleDir, "..", "..", "web"),            // src/monitor → <root>/web
  path.resolve(moduleDir, "..", "..", "..", "web"),      // dist/src/monitor → <root>/web
];
const webDir = webCandidates.find((candidate) => fs.existsSync(candidate)) ?? webCandidates[0];
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const VERSION = "0.0.1";

type Row = Record<string, unknown>;

function openReadOnly(file: string): DatabaseSync | null {
  if (!fs.existsSync(file)) return null;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA query_only=ON;");
    return db;
  } catch {
    return null;
  }
}

function tableExists(db: DatabaseSync | null, name: string): boolean {
  if (!db) return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch {
    return false;
  }
}

function safeAll(db: DatabaseSync | null, sql: string, params: SQLInputValue[] = []): Row[] {
  if (!db) return [];
  try { return db.prepare(sql).all(...params) as unknown as Row[]; } catch { return []; }
}

function safeGet(db: DatabaseSync | null, sql: string, params: SQLInputValue[] = []): Row | null {
  if (!db) return null;
  try { return (db.prepare(sql).get(...params) as unknown as Row) ?? null; } catch { return null; }
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx] * 100) / 100;
}

export interface RepoHealth {
  id: unknown;
  root: unknown;
  files: unknown;
  symbols: unknown;
  last_indexed: unknown;
  dirty_files: number | null;
  branch: string | null;
  head: string | null;
  parse_success: number | null;
  parse_fallback: number | null;
  parse_failed: number | null;
}

export interface Stats {
  events: number;
  errors: number;
  latency_p50_ms: number | null;
  latency_p95_ms: number | null;
  relay_overhead_p95_ms: number | null;
  tokens_before: number;
  tokens_after: number;
  tokens_saved: number;
  savings_samples: number;
  usd_per_million: number;
  usd_saved: number;
  savings_source: string;
  by_client: Record<string, number>;
  by_tool: Record<string, number>;
  index: {
    status: "available" | "unavailable";
    reason: string | null;
    repos: RepoHealth[];
  };
}

export interface TimeseriesPoint {
  ts: number;
  events: number;
  errors: number;
  avg_latency_ms: number | null;
}

export type TimeRange = "24h" | "7d" | "30d" | "all";

const RANGE_MS: Record<Exclude<TimeRange, "all">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Older than this, a last event is "stale" and the UI shows restart guidance. */
const STALE_EVENT_SECONDS = 30 * 60;
const SAVINGS_SOURCE = "historical benchmark_runs (not live proxy calls)";

/** Launcher paths used only to *read* each client's wrap state — never written by the collector. */
const projectRoots = [
  path.resolve(moduleDir, "..", ".."),       // dist/src/monitor → dist
  path.resolve(moduleDir, "..", "..", ".."), // src/monitor → repo root
];
const projectRoot = projectRoots.find((root) => fs.existsSync(path.join(root, "src", "cf-proxy.js")))
  ?? projectRoots[0];
const proxyLauncher = path.join(projectRoot, "src", "cf-proxy.js");
const nativeLauncher = path.join(projectRoot, "bin", "contextforge.js");

/** Same rate the CLI uses: ~/.config/contextforge/config.json → savings.usdPerMillionTokens. */
export function readUsdPerMillion(configPath?: string): number {
  const file = configPath
    ?? process.env.CONTEXTFORGE_CONFIG
    ?? path.join(os.homedir(), ".config", "contextforge", "config.json");
  try {
    if (!fs.existsSync(file)) return DEFAULT_USD_PER_MILLION;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { savings?: { usdPerMillionTokens?: unknown } };
    const rate = Number(parsed?.savings?.usdPerMillionTokens);
    return Number.isFinite(rate) && rate >= 0 ? rate : DEFAULT_USD_PER_MILLION;
  } catch {
    return DEFAULT_USD_PER_MILLION;
  }
}

export function tokensToUsd(tokensSaved: number, usdPerMillion = DEFAULT_USD_PER_MILLION): number {
  return tokensSaved * usdPerMillion / 1_000_000;
}

/** Collapse near-duplicate CONTEXTFORGE runs (started_at within 250 ms), then sum tokens. */
export function sumBenchmarkSavings(indexDb: DatabaseSync | null): {
  tokens_before: number;
  tokens_after: number;
  tokens_saved: number;
  savings_samples: number;
} {
  const empty = { tokens_before: 0, tokens_after: 0, tokens_saved: 0, savings_samples: 0 };
  if (!indexDb || !tableExists(indexDb, "benchmark_runs")) return empty;
  const rows = safeAll(indexDb, `
    SELECT started_at,
           CAST(json_extract(context_json, '$.originalEstimatedTokens') AS INTEGER) AS tokens_before,
           CAST(json_extract(context_json, '$.contextForgeEstimatedTokens') AS INTEGER) AS tokens_after,
           CAST(json_extract(context_json, '$.contextReductionTokens') AS INTEGER) AS tokens_saved
      FROM benchmark_runs
     WHERE mode = 'CONTEXTFORGE'
       AND context_json IS NOT NULL
       AND context_json != ''
     ORDER BY started_at ASC`);
  let lastMs = -Infinity;
  let tokensBefore = 0;
  let tokensAfter = 0;
  let tokensSaved = 0;
  let samples = 0;
  for (const row of rows) {
    const started = Date.parse(String(row.started_at ?? ""));
    const startedMs = Number.isFinite(started) ? started : NaN;
    if (Number.isFinite(startedMs) && startedMs - lastMs < 250) continue;
    if (Number.isFinite(startedMs)) lastMs = startedMs;
    const before = Number(row.tokens_before);
    const after = Number(row.tokens_after);
    const saved = Number(row.tokens_saved);
    if (!Number.isFinite(before) || !Number.isFinite(after)) continue;
    tokensBefore += before;
    tokensAfter += after;
    tokensSaved += Number.isFinite(saved) ? saved : Math.max(0, before - after);
    samples++;
  }
  return {
    tokens_before: tokensBefore,
    tokens_after: tokensAfter,
    tokens_saved: Math.max(0, tokensSaved),
    savings_samples: samples,
  };
}

export type ClientWrapState =
  | "missing-config" | "missing-entry" | "unwrapped" | "proxy" | "native" | "unreadable";

export interface ClientSetupState {
  id: string;
  label: string;
  status: ClientWrapState;
  configPath: string;
  launcherMissing: boolean;
  /** Newest installer backup (proxy install time), when one exists. */
  wrappedAt: string | null;
  /** Newest proxy "launch client=…" log line, when one exists. */
  lastLaunchAt: string | null;
  /** True when the MCP server launched after the wrap was installed. */
  restarted: boolean | null;
}

export interface SetupState {
  stage: "active" | "waiting-for-event" | "stale" | "not-installed";
  headline: string;
  /** Exactly one next action, chosen from the observed wrap/launch/freshness state. */
  nextAction: string;
  /** Copyable command when the next action can be run from the terminal. */
  command: string | null;
  client: string | null;
  clients: ClientSetupState[];
}

function readTail(file: string, bytes = 64 * 1024): string {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, bytes));
      fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
      return buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function newestBackupAt(dir: string): string | null {
  try {
    const stamps = fs.readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => fs.statSync(path.join(dir, f)).mtimeMs);
    return stamps.length ? new Date(Math.max(...stamps)).toISOString() : null;
  } catch {
    return null;
  }
}

function lastProxyLaunch(logFile: string, client: string): string | null {
  const needle = ` launch client=${client}`;
  let found: string | null = null;
  for (const line of readTail(logFile).split("\n")) {
    if (!line.includes(needle)) continue;
    const stamp = line.slice(0, 24); // 2026-11-24T04:46:35.436Z
    if (Number.isFinite(Date.parse(stamp))) found = stamp;
  }
  return found;
}

/** Read-only view of the installer's own state. Never edits a client config. */
export function readClientSetups(home = os.homedir()): ClientSetupState[] {
  const monitorHome = path.join(home, ".contextforge", "monitor");
  return Object.entries(CLIENTS).map(([id, spec]) => {
    const file = clientConfigPath(id, home);
    const wrappedAt = newestBackupAt(path.join(monitorHome, "backups", id));
    const lastLaunchAt = lastProxyLaunch(path.join(monitorHome, "logs", `proxy-${id}.log`), id);
    let status: ClientWrapState = "missing-config";
    try {
      const config = readConfig(file);
      if (config.exists) {
        const entry = config.data.mcpServers?.contextforge;
        status = entry
          ? detectWrap(entry, { proxyPath: proxyLauncher, nativePath: nativeLauncher })
          : "missing-entry";
      }
    } catch {
      status = "unreadable";
    }
    const isWrapped = status === "proxy" || status === "native";
    const launcherMissing = status === "proxy" ? !fs.existsSync(proxyLauncher)
      : status === "native" ? !fs.existsSync(nativeLauncher) : false;
    return {
      id,
      label: (spec as { label: string }).label,
      status,
      configPath: file,
      launcherMissing,
      wrappedAt,
      lastLaunchAt,
      restarted: isWrapped
        ? Boolean(wrappedAt && lastLaunchAt && Date.parse(lastLaunchAt) > Date.parse(wrappedAt))
        : null,
    };
  });
}

/** Turn wrap + proxy-launch + freshness signals into one unambiguous next step. */
export function deriveSetup(
  clients: ClientSetupState[],
  freshness: "never" | "fresh" | "stale",
): SetupState {
  const wrapped = clients.filter((c) => c.status === "proxy" || c.status === "native");
  const stale = freshness === "stale";
  const headline = stale ? "No recent events" : "Waiting for first event";

  if (freshness === "fresh") {
    return {
      stage: "active",
      headline: "Capture active",
      nextAction: "Tool calls are being recorded. Live traffic has the details.",
      command: null,
      client: wrapped[0]?.id ?? null,
      clients,
    };
  }

  if (!wrapped.length) {
    const candidate = clients.find((c) => c.status === "unwrapped" || c.status === "missing-entry")
      ?? clients[0];
    const id = candidate?.id ?? "cursor";
    const label = candidate?.label ?? "your client";
    return {
      stage: "not-installed",
      headline,
      nextAction: `Install the proxy for ${label}. A byte-exact backup is created first.`,
      command: `./cf-monitor.sh doctor --fix --client ${id}`,
      client: id,
      clients,
    };
  }

  const target = wrapped.find((c) => c.launcherMissing) ?? wrapped[0];
  const id = target.id;
  const label = target.label;
  if (target.launcherMissing) {
    return {
      stage: stale ? "stale" : "waiting-for-event",
      headline,
      nextAction: `Rebuild the missing ${target.status} launcher for ${label} before restarting its MCP server.`,
      command: `./cf-monitor.sh doctor --fix --client ${id}`,
      client: id,
      clients,
    };
  }
  if (!target.restarted) {
    return {
      stage: stale ? "stale" : "waiting-for-event",
      headline,
      nextAction: `Restart the MCP server in ${label} so it loads the wrapped entry.`,
      command: null,
      client: id,
      clients,
    };
  }
  return {
    stage: stale ? "stale" : "waiting-for-event",
    headline,
    nextAction: `Trigger any ContextForge tool call in ${label}; the first event appears within seconds.`,
    command: null,
    client: id,
    clients,
  };
}

function latestBranchHealth(indexDb: DatabaseSync, repoId: SQLInputValue, root: unknown): RepoHealth {
  const branch = safeGet(indexDb, `
    SELECT id, name, head, indexed_at
      FROM branches
     WHERE repository_id = ?
     ORDER BY indexed_at DESC
     LIMIT 1`, [repoId]);
  if (!branch) {
    return {
      id: repoId, root, files: 0, symbols: 0, last_indexed: null, dirty_files: 0,
      branch: null, head: null, parse_success: null, parse_fallback: null, parse_failed: null,
    };
  }
  const branchId = branch.id as SQLInputValue;
  const files = safeGet(indexDb, "SELECT COUNT(*) AS n FROM branch_files WHERE branch_id = ?", [branchId]);
  const symbols = safeGet(indexDb, `
    SELECT COUNT(DISTINCT s.id) AS n
      FROM symbols s
      JOIN branch_files bf ON bf.file_version_id = s.file_version_id
     WHERE bf.branch_id = ?`, [branchId]);
  const dirty = safeGet(indexDb, "SELECT COUNT(*) AS n FROM git_changes WHERE branch_id = ?", [branchId]);
  const parseRows = safeAll(indexDb, `
    SELECT fv.parse_status AS status, COUNT(*) AS n
      FROM branch_files bf
      JOIN file_versions fv ON fv.id = bf.file_version_id
     WHERE bf.branch_id = ?
     GROUP BY fv.parse_status`, [branchId]);
  const parse: Record<string, number> = {};
  for (const row of parseRows) parse[String(row.status)] = Number(row.n) || 0;
  return {
    id: repoId,
    root,
    files: files ? Number(files.n) : 0,
    symbols: symbols ? Number(symbols.n) : 0,
    last_indexed: branch.indexed_at ?? null,
    dirty_files: dirty ? Number(dirty.n) : 0,
    branch: branch.name != null ? String(branch.name) : null,
    head: branch.head != null ? String(branch.head) : null,
    parse_success: parse.success ?? 0,
    parse_fallback: parse.fallback ?? 0,
    parse_failed: parse.failed ?? 0,
  };
}

/** Build the aggregate stats payload used by /api/savings and WS stats. */
export function buildStats(eventsDb: DatabaseSync | null, indexDb: DatabaseSync | null): Stats {
  const rows = safeAll(eventsDb, "SELECT tool, latency_ms, relay_overhead_ms, is_error, client FROM events");
  const withLatency = rows.map((r) => Number(r.latency_ms)).filter((v) => Number.isFinite(v));
  const withOverhead = rows.map((r) => Number(r.relay_overhead_ms)).filter((v) => Number.isFinite(v));
  const byClient: Record<string, number> = {};
  const byTool: Record<string, number> = {};
  for (const row of rows) {
    const client = String(row.client ?? "unknown");
    const tool = String(row.tool ?? "unknown");
    byClient[client] = (byClient[client] ?? 0) + 1;
    byTool[tool] = (byTool[tool] ?? 0) + 1;
  }

  const savings = sumBenchmarkSavings(indexDb);
  const usdPerMillion = readUsdPerMillion();
  const usdSaved = tokensToUsd(savings.tokens_saved, usdPerMillion);

  let indexStatus: "available" | "unavailable" = "unavailable";
  let indexReason: string | null = "index DB not present";
  let repos: RepoHealth[] = [];
  if (indexDb) {
    if (!tableExists(indexDb, "repositories")) {
      indexReason = "schema drift: repositories table missing";
    } else {
      indexStatus = "available";
      indexReason = null;
      // Latest branch only — older branches stay in the DB but must not inflate counts.
      repos = safeAll(indexDb, "SELECT id, root FROM repositories r ORDER BY r.id LIMIT 50")
        .map((row) => latestBranchHealth(indexDb, row.id as SQLInputValue, row.root));
    }
  }

  return {
    events: rows.length,
    errors: rows.filter((r) => Number(r.is_error) === 1).length,
    latency_p50_ms: percentile(withLatency, 0.5),
    latency_p95_ms: percentile(withLatency, 0.95),
    relay_overhead_p95_ms: percentile(withOverhead, 0.95),
    tokens_before: savings.tokens_before,
    tokens_after: savings.tokens_after,
    tokens_saved: savings.tokens_saved,
    savings_samples: savings.savings_samples,
    usd_per_million: usdPerMillion,
    usd_saved: usdSaved,
    savings_source: SAVINGS_SOURCE,
    by_client: byClient,
    by_tool: byTool,
    index: { status: indexStatus, reason: indexReason, repos },
  };
}

/** Bucketed traffic series for the dashboard charts. Never writes to the DB. */
export function buildTimeseries(
  eventsDb: DatabaseSync | null,
  range: TimeRange = "24h",
  bucketOverride?: "hour" | "day",
): { range: TimeRange; bucket: "hour" | "day"; points: TimeseriesPoint[] } {
  const bucket = bucketOverride ?? (range === "24h" ? "hour" : "day");
  const bucketMs = bucket === "hour" ? HOUR_MS : DAY_MS;
  const spanMs = range === "all" ? 90 * DAY_MS : RANGE_MS[range];
  const bucketCount = Math.round(spanMs / bucketMs);
  const end = Math.floor(Date.now() / bucketMs) * bucketMs;
  const start = end - (bucketCount - 1) * bucketMs;
  const counts = new Map<number, { events: number; errors: number; latencyTotal: number; latencyCount: number }>();

  for (const row of safeAll(eventsDb, "SELECT ts_ms, is_error, latency_ms FROM events WHERE ts_ms >= ?", [start])) {
    const ts = Number(row.ts_ms);
    if (!Number.isFinite(ts)) continue;
    const key = Math.floor(ts / bucketMs) * bucketMs;
    let item = counts.get(key);
    if (!item) {
      item = { events: 0, errors: 0, latencyTotal: 0, latencyCount: 0 };
      counts.set(key, item);
    }
    item.events += 1;
    if (Number(row.is_error) === 1) item.errors += 1;
    const latency = Number(row.latency_ms);
    if (Number.isFinite(latency)) {
      item.latencyTotal += latency;
      item.latencyCount += 1;
    }
  }

  const points: TimeseriesPoint[] = [];
  for (let ts = start; ts <= end; ts += bucketMs) {
    const item = counts.get(ts);
    points.push({
      ts,
      events: item?.events ?? 0,
      errors: item?.errors ?? 0,
      avg_latency_ms: item?.latencyCount
        ? Math.round((item.latencyTotal / item.latencyCount) * 100) / 100
        : null,
    });
  }
  return { range, bucket, points };
}

function json(res: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendText(res: http.ServerResponse, status: number, file: string, contentType: string): void {
  try {
    const body = fs.readFileSync(path.join(webDir, file));
    res.writeHead(status, { "Content-Type": contentType, "Content-Length": body.length, "Cache-Control": "no-store" });
    res.end(body);
  } catch {
    json(res, 404, { error: "not found" });
  }
}

interface WsFilter {
  client: string | null;
  repo: string | null;
  tool: string | null;
  errorsOnly: boolean;
  substring?: string | null;
}

interface WsMessage {
  type?: string;
  paused?: boolean;
  filter?: Partial<WsFilter>;
}

/** Minimal RFC 6455 text-frame server. No external dependency. */
class WsPeer {
  #socket: Duplex;
  #buffer: Buffer = Buffer.alloc(0);
  #fragments: Buffer[] = [];
  #closed = false;

  filter: WsFilter = { client: null, repo: null, tool: null, errorsOnly: false };
  paused = false;
  onResync?: (peer: WsPeer) => void;

  constructor(socket: Duplex) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("error", () => this.close());
    socket.on("close", () => { this.#closed = true; });
  }

  get closed(): boolean { return this.#closed; }

  send(payload: unknown): void {
    if (this.#closed || this.#socket.destroyed) return;
    const data = Buffer.from(JSON.stringify(payload));
    // Server frames are never masked (RFC 6455 §5.1).
    const header = data.length < 126
      ? Buffer.from([0x81, data.length])
      : Buffer.concat([Buffer.from([0x81, 126]), Buffer.from([data.length >> 8, data.length & 0xff])]);
    try { this.#socket.write(Buffer.concat([header, data])); } catch { /* ignore */ }
  }

  #onData(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 2) {
      const b0 = this.#buffer[0];
      const b1 = this.#buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) === 0x80;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.#buffer.length < offset + 2) return;
        len = this.#buffer.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (this.#buffer.length < offset + 8) return;
        len = Number(this.#buffer.readBigUInt64BE(offset));
        offset += 8;
      }
      if (len > 1024 * 1024) { this.close(); return; }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.#buffer.length < offset + len) return;
      let payload = Buffer.from(this.#buffer.subarray(offset, offset + len));
      if (masked) {
        const mask = this.#buffer.subarray(maskOffset, maskOffset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      this.#buffer = this.#buffer.subarray(offset + len);

      if (opcode === 0x8) { this.close(); return; }
      if (opcode === 0x9) { this.#sendControl(0xa, payload); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        this.#fragments.push(payload);
        if ((b0 & 0x80) === 0x80) {
          const text = Buffer.concat(this.#fragments).toString("utf8");
          this.#fragments = [];
          try { this.#onMessage(JSON.parse(text) as WsMessage); } catch { /* ignore malformed client messages */ }
        }
      }
    }
  }

  #sendControl(opcode: number, payload: Buffer): void {
    if (this.#closed) return;
    const header = Buffer.from([0x80 | opcode, payload.length]);
    try { this.#socket.write(Buffer.concat([header, payload])); } catch { /* ignore */ }
  }

  #onMessage(msg: WsMessage): void {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "filter") this.filter = { ...this.filter, ...(msg.filter ?? {}) };
    else if (msg.type === "pause") this.paused = Boolean(msg.paused);
    else if (msg.type === "resync") this.onResync?.(this);
  }

  matches(event: Row): boolean {
    const f = this.filter;
    if (f.client && event.client !== f.client) return false;
    if (f.repo && event.repo !== f.repo) return false;
    if (f.tool && event.tool !== f.tool) return false;
    if (f.substring && !JSON.stringify(event.args_summary ?? "").toLowerCase().includes(f.substring.toLowerCase())) return false;
    if (f.errorsOnly && Number(event.is_error) !== 1) return false;
    return true;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#socket.end(); } catch { /* ignore */ }
  }
}

export interface CollectorOptions {
  host?: string;
  port?: number;
  monitorHome?: string;
  indexDbPath?: string;
  /** Home used to read client configs for setup state (isolated in tests). */
  home?: string;
  pollMs?: number;
}

export interface CollectorHandle {
  server: http.Server;
  peers: Set<WsPeer>;
  readonly stats: Stats;
  listen(): Promise<AddressInfo>;
  close(): Promise<void>;
}

export function startCollector({
  host = "127.0.0.1",
  port = 7643,
  monitorHome = path.join(process.env.HOME ?? "", ".contextforge", "monitor"),
  indexDbPath = path.join(process.env.HOME ?? "", ".contextforge", "index.sqlite"),
  home = os.homedir(),
  pollMs = 300,
}: CollectorOptions = {}): CollectorHandle {
  const eventsFile = path.join(monitorHome, "events.sqlite");
  let eventsDb = openReadOnly(eventsFile);
  let indexDb = openReadOnly(indexDbPath);
  const peers = new Set<WsPeer>();
  let maxId = Number(safeGet(eventsDb, "SELECT MAX(id) AS id FROM events")?.id ?? 0);
  let lastStatsAt = 0;
  let stats = buildStats(eventsDb, indexDb);

  function refreshStats(force = false): Stats {
    const now = Date.now();
    if (!force && now - lastStatsAt < 1000) return stats;
    lastStatsAt = now;
    stats = buildStats(eventsDb, indexDb);
    return stats;
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const p = url.pathname;
    if (p === "/api/health") {
      // Re-open if a proxy created the DB after the collector started.
      if (!eventsDb && fs.existsSync(eventsFile)) eventsDb = openReadOnly(eventsFile);
      if (!indexDb && fs.existsSync(indexDbPath)) indexDb = openReadOnly(indexDbPath);
      const current = refreshStats(true);
      const last = safeGet(eventsDb, "SELECT MAX(ts_ms) AS ts FROM events");
      const lastEventTs = last?.ts ?? null;
      const lastEventAgeSeconds = lastEventTs === null
        ? null
        : Math.max(0, Math.floor((Date.now() - Number(lastEventTs)) / 1000));
      const eventFreshness = lastEventAgeSeconds === null
        ? "never"
        : lastEventAgeSeconds <= STALE_EVENT_SECONDS ? "fresh" : "stale";
      return json(res, 200, {
        ok: Boolean(eventsDb),
        version: VERSION,
        eventsDb: eventsDb ? "available" : "missing",
        indexDb: { status: current.index.status, reason: current.index.reason },
        lastEventTs,
        lastEventAgeSeconds,
        eventFreshness,
        setup: deriveSetup(readClientSetups(home), eventFreshness),
      });
    }
    if (p === "/api/events") {
      const since = Math.max(0, Number(url.searchParams.get("since") ?? 0) || 0);
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 200) || 200));
      const events = safeAll(eventsDb, "SELECT * FROM events WHERE id>? ORDER BY id ASC LIMIT ?", [since, limit]);
      return json(res, 200, { events, nextId: events.length ? Number(events[events.length - 1].id) : since });
    }
    if (p === "/api/stats") return json(res, 200, refreshStats());
    if (p === "/api/repos") return json(res, 200, { repos: refreshStats().index.repos });
    if (p === "/api/timeseries") {
      if (!eventsDb && fs.existsSync(eventsFile)) eventsDb = openReadOnly(eventsFile);
      const rawRange = url.searchParams.get("range") ?? "24h";
      const range: TimeRange = rawRange === "7d" || rawRange === "30d" || rawRange === "all" ? rawRange : "24h";
      const rawBucket = url.searchParams.get("bucket");
      const bucket = rawBucket === "hour" || rawBucket === "day" ? rawBucket : undefined;
      return json(res, 200, buildTimeseries(eventsDb, range, bucket));
    }
    if (p === "/api/meta") {
      const s = refreshStats();
      return json(res, 200, {
        version: VERSION,
        monitorHome,
        eventsDb: { path: eventsFile, status: eventsDb ? "available" : "missing" },
        indexDb: { path: indexDbPath, status: s.index.status, reason: s.index.reason },
        usd_per_million: s.usd_per_million,
        savingsBasis: SAVINGS_SOURCE,
        privacy: "metadata-only by default; full payload capture is opt-in",
        generatedAt: new Date().toISOString(),
      });
    }
    if (p === "/api/savings") {
      const s = refreshStats();
      return json(res, 200, {
        scope: url.searchParams.get("scope") ?? "all",
        tokens_before: s.tokens_before,
        tokens_after: s.tokens_after,
        tokens_saved: s.tokens_saved,
        savings_samples: s.savings_samples,
        usd_per_million: s.usd_per_million,
        usd_saved: s.usd_saved,
        savings_source: SAVINGS_SOURCE,
        by_client: s.by_client,
        by_tool: s.by_tool,
        note: `Historical baseline from benchmark_runs.context_json (CONTEXTFORGE, 250 ms collapse); ${SAVINGS_SOURCE}. Matches the CLI savings filter.`,
      });
    }
    if (p === "/" || p === "/index.html") return sendText(res, 200, "index.html", "text/html; charset=utf-8");
    if (p === "/app.js") return sendText(res, 200, "app.js", "text/javascript; charset=utf-8");
    if (p === "/styles.css") return sendText(res, 200, "styles.css", "text/css; charset=utf-8");
    return json(res, 404, { error: "not found" });
  });

  server.on("upgrade", (req, socket: Duplex) => {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== "/ws") {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const peer = new WsPeer(socket);
    peer.onResync = (target) => {
      const events = safeAll(eventsDb, "SELECT * FROM events WHERE id>? ORDER BY id ASC LIMIT 200", [0]);
      target.send({ type: "resync", events, stats: refreshStats(true) });
    };
    peers.add(peer);
    socket.on("close", () => peers.delete(peer));
    const snapshot = refreshStats(true);
    peer.send({ type: "hello", version: VERSION, stats: snapshot, maxId });
    if (snapshot.index.status !== "available") {
      peer.send({ type: "warning", message: `index unavailable: ${snapshot.index.reason}` });
    }
  });

  let lastStatsPushAt = 0;
  const timer = setInterval(() => {
    if (!eventsDb && fs.existsSync(eventsFile)) eventsDb = openReadOnly(eventsFile);
    if (!indexDb && fs.existsSync(indexDbPath)) indexDb = openReadOnly(indexDbPath);
    const next = safeAll(eventsDb, "SELECT * FROM events WHERE id>? ORDER BY id ASC LIMIT 200", [maxId]);
    const now = Date.now();
    const pushStats = next.length > 0 || now - lastStatsPushAt >= 1000;
    if (next.length) {
      maxId = Number(next[next.length - 1].id);
      refreshStats(true);
    } else if (pushStats) {
      refreshStats(true);
    }
    if (pushStats) {
      lastStatsPushAt = now;
      for (const peer of peers) {
        if (peer.paused) continue;
        for (const event of next) {
          if (peer.matches(event)) peer.send({ type: "event", event });
        }
        peer.send({ type: "stats", stats });
      }
    }
  }, pollMs);
  timer.unref();

  return {
    server,
    peers,
    get stats() { return stats; },
    async listen(): Promise<AddressInfo> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      return server.address() as AddressInfo;
    },
    close(): Promise<void> {
      clearInterval(timer);
      for (const peer of peers) peer.close();
      peers.clear();
      try { eventsDb?.close(); } catch { /* ignore */ }
      try { indexDb?.close(); } catch { /* ignore */ }
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

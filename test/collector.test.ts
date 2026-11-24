import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { EventsDb } from "../src/monitor/events-db.js";
import { deriveSetup, startCollector, type ClientSetupState } from "../src/monitor/collector.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "cf-collector-"));
const monitorHome = path.join(home, ".contextforge", "monitor");
const eventsDb = new EventsDb(monitorHome, "cursor");
eventsDb.append({
  ts_ms: Date.now() - 1000,
  client: "cursor",
  repo: "/repo/one",
  tool: "prepare_context",
  args_summary: '{"requirement":"test"}',
  latency_ms: 120,
  relay_overhead_ms: 1.5,
  resp_bytes: 340,
  is_error: 0,
  tokens_before: 1000,
  tokens_after: 400,
});

// Minimal index DB using the real 2.0.x schema so /api/repos exercises the healthy path.
// Two branches: older has inflated counts; latest branch is the one that must surface.
const indexDbPath = path.join(home, "index.sqlite");
const indexDb = new DatabaseSync(indexDbPath);
indexDb.exec(`
  CREATE TABLE repositories (id INTEGER PRIMARY KEY, root TEXT);
  CREATE TABLE files (id INTEGER PRIMARY KEY, repository_id INTEGER, path TEXT);
  CREATE TABLE file_versions (id INTEGER PRIMARY KEY, hash TEXT, parse_status TEXT);
  CREATE TABLE branch_files (branch_id INTEGER, file_id INTEGER, file_version_id INTEGER);
  CREATE TABLE symbols (id INTEGER PRIMARY KEY, file_version_id INTEGER, name TEXT);
  CREATE TABLE branches (id INTEGER PRIMARY KEY, repository_id INTEGER, name TEXT, head TEXT, indexed_at TEXT);
  CREATE TABLE git_changes (branch_id INTEGER, path TEXT, change_kind TEXT);
  CREATE TABLE benchmark_runs (
    id TEXT PRIMARY KEY, task_id TEXT, mode TEXT, started_at TEXT, context_json TEXT
  );

  INSERT INTO repositories VALUES (1, '/repo/one');
  INSERT INTO files VALUES (1, 1, 'src/a.ts');
  INSERT INTO files VALUES (2, 1, 'src/b.ts');
  INSERT INTO files VALUES (3, 1, 'src/old.ts');
  INSERT INTO file_versions VALUES (1, 'hash1', 'success');
  INSERT INTO file_versions VALUES (2, 'hash2', 'fallback');
  INSERT INTO file_versions VALUES (3, 'hash3', 'failed');

  -- Older branch (must NOT drive the UI counts).
  INSERT INTO branches VALUES (1, 1, 'old', 'aaaa', '2026-01-01T00:00:00Z');
  INSERT INTO branch_files VALUES (1, 1, 1);
  INSERT INTO branch_files VALUES (1, 2, 2);
  INSERT INTO branch_files VALUES (1, 3, 3);
  INSERT INTO symbols VALUES (1, 1, 'a');
  INSERT INTO symbols VALUES (2, 2, 'b');
  INSERT INTO symbols VALUES (3, 3, 'old');
  INSERT INTO git_changes VALUES (1, 'src/a.ts', 'modified');
  INSERT INTO git_changes VALUES (1, 'src/b.ts', 'modified');
  INSERT INTO git_changes VALUES (1, 'src/old.ts', 'modified');

  -- Latest branch (files=2, symbols=2, dirty=1, parse 1/1/0).
  INSERT INTO branches VALUES (2, 1, 'main', 'bbbbbbbb', '2026-06-01T12:00:00Z');
  INSERT INTO branch_files VALUES (2, 1, 1);
  INSERT INTO branch_files VALUES (2, 2, 2);
  INSERT INTO git_changes VALUES (2, 'src/a.ts', 'modified');

  INSERT INTO benchmark_runs VALUES
    ('run1', 't1', 'CONTEXTFORGE', '2026-06-01T12:00:00.000Z',
     '{"originalEstimatedTokens":1000,"contextForgeEstimatedTokens":400,"contextReductionTokens":600}'),
    ('run2', 't1', 'CONTEXTFORGE', '2026-06-01T12:00:00.100Z',
     '{"originalEstimatedTokens":1000,"contextForgeEstimatedTokens":400,"contextReductionTokens":600}');
`);
indexDb.close();

// Isolate the CLI savings rate from the developer's real ~/.config.
const rateFile = path.join(home, "cf-config.json");
fs.writeFileSync(rateFile, JSON.stringify({ savings: { usdPerMillionTokens: 2 } }));
process.env.CONTEXTFORGE_CONFIG = rateFile;

const collector = startCollector({ host: "127.0.0.1", port: 0, monitorHome, indexDbPath, home, pollMs: 50 });
const address = await collector.listen();
const base = `http://127.0.0.1:${address.port}`;
const get = async (p: string): Promise<Response> => {
  const res = await fetch(base + p);
  assert.equal(res.status, 200, `GET ${p} → ${res.status}`);
  return res;
};

// 1. Health + API shape.
interface Health {
  ok: boolean;
  version: string;
  eventsDb: string;
  indexDb: { status: string; reason: string | null };
  lastEventTs: number | null;
  lastEventAgeSeconds: number | null;
  eventFreshness: "never" | "fresh" | "stale";
  setup: {
    stage: "active" | "waiting-for-event" | "stale" | "not-installed";
    headline: string;
    nextAction: string;
    command: string | null;
    client: string | null;
    clients: ClientSetupState[];
  };
}
interface EventPage { events: Array<{ id: number; tool: string }>; nextId: number }
interface RepoRow {
  root: string;
  files: number;
  symbols: number;
  dirty_files: number | null;
  branch: string | null;
  last_indexed: string | null;
  parse_success: number | null;
  parse_fallback: number | null;
  parse_failed: number | null;
}
interface Stats {
  events: number;
  errors: number;
  relay_overhead_p95_ms: number | null;
  tokens_saved: number;
  tokens_before: number;
  tokens_after: number;
  savings_samples: number;
  usd_saved: number;
  usd_per_million: number;
  index: { status: string; reason: string | null; repos: RepoRow[] };
}

const health = await (await get("/api/health")).json() as Health;
assert.equal(health.ok, true);
assert.equal(health.eventsDb, "available");
assert.equal(health.indexDb.status, "available");
assert.equal((health as unknown as Record<string, unknown>).events, undefined); // health must not leak full event payload
assert.equal(health.eventFreshness, "fresh", "just-written event must be fresh");
assert.ok(health.lastEventAgeSeconds !== null && health.lastEventAgeSeconds >= 0 && health.lastEventAgeSeconds <= 2,
  "fresh event has a small whole-second age");
assert.ok(health.lastEventTs && health.lastEventTs > 0);
assert.equal(health.setup.stage, "active", "fresh events mean capture is active");
assert.equal(health.setup.headline, "Capture active");
assert.equal(health.setup.clients.length, 3);
assert.equal(health.setup.clients[0].status, "missing-config", "client reads use the isolated home");
const page = await (await get("/")).text();
assert.match(page, /ContextForge <strong>Monitor<\/strong>/);
assert.match(page, /id="setup-banner"/);
assert.match(page, /id="setup-primary"/);
assert.match(page, /id="step-restart"/);
assert.match(page, /id="capture-toast"/);
assert.match(page, /id="card-errors"/);
assert.match(page, /p95 latency — 95% of calls/);
assert.match(page, /top 10 tools by number of captured calls/);
assert.match(page, /historical baseline/i);
assert.match(page, /not savings measured from live proxy calls/i);
assert.match(await (await get("/app.js")).text(), /new WebSocket/);
assert.match(await (await get("/app.js")).text(), /updateErrorsTip/);
const css = await (await get("/styles.css")).text();
assert.match(css, /color-scheme/);
assert.match(css, /\.cards \{ grid-template-columns: repeat\(auto-fit, minmax\(215px, 1fr\)\); align-items: stretch; margin-bottom: 14px; \}/);

const eventPage = await (await get("/api/events?since=0&limit=10")).json() as EventPage;
assert.equal(eventPage.events.length, 1);
assert.equal(eventPage.events[0].tool, "prepare_context");
assert.equal(eventPage.nextId, eventPage.events[0].id);
const empty = await (await get(`/api/events?since=${eventPage.nextId}`)).json() as EventPage;
assert.equal(empty.events.length, 0);

const stats = await (await get("/api/stats")).json() as Stats;
assert.equal(stats.events, 1);
assert.equal(stats.errors, 0);
assert.equal(stats.relay_overhead_p95_ms, 1.5);
// Savings come from benchmark_runs (near-duplicate within 250ms collapsed → one sample).
assert.equal(stats.tokens_before, 1000);
assert.equal(stats.tokens_after, 400);
assert.equal(stats.tokens_saved, 600);
assert.equal(stats.savings_samples, 1);
assert.equal(stats.usd_per_million, 2);
assert.equal(stats.usd_saved, 0.0012);
assert.equal(stats.index.status, "available");
assert.match(page, /m-saved-detail/);
const repo = stats.index.repos[0];
assert.equal(repo.files, 2, "files must come from latest branch only");
assert.equal(repo.symbols, 2, "symbols must come from latest branch only");
assert.equal(repo.dirty_files, 1, "dirty must come from latest branch only");
assert.equal(repo.branch, "main");
assert.equal(repo.last_indexed, "2026-06-01T12:00:00Z");
assert.equal(repo.parse_success, 1);
assert.equal(repo.parse_fallback, 1);
assert.equal(repo.parse_failed, 0);
const repos = await (await get("/api/repos")).json() as { repos: unknown[] };
assert.equal(repos.repos.length, 1);
const savings = await (await get("/api/savings?scope=day")).json() as {
  tokens_saved: number; usd_saved: number; usd_per_million: number;
};
assert.equal(savings.tokens_saved, 600);
assert.equal(savings.usd_saved, 0.0012);
assert.equal(savings.usd_per_million, 2);

const series = await (await get("/api/timeseries?range=24h&bucket=hour")).json() as {
  range: string; bucket: string; points: Array<{ ts: number; events: number; errors: number }>;
};
assert.equal(series.range, "24h");
assert.equal(series.bucket, "hour");
assert.equal(series.points.length, 24, "24 hourly buckets, including empty ones");
assert.equal(series.points.reduce((sum, p) => sum + p.events, 0), 1);
const meta = await (await get("/api/meta")).json() as {
  version: string; eventsDb: { path: string; status: string }; privacy: string;
};
assert.equal(meta.version, "0.0.1");
assert.equal(meta.eventsDb.status, "available");
assert.match(meta.eventsDb.path, /events\.sqlite$/);
assert.match(meta.privacy, /metadata-only/);
assert.equal((meta as unknown as Record<string, unknown>).savingsBasis, "historical benchmark_runs (not live proxy calls)");
assert.equal((stats as unknown as Record<string, unknown>).savings_source, "historical benchmark_runs (not live proxy calls)");

// Setup state machine: exactly one next action for each first-run condition.
const bareClient: ClientSetupState = {
  id: "cursor", label: "Cursor", status: "unwrapped", configPath: "/tmp/mcp.json",
  launcherMissing: false, wrappedAt: null, lastLaunchAt: null, restarted: null,
};
const notInstalled = deriveSetup([bareClient], "never");
assert.equal(notInstalled.stage, "not-installed");
assert.equal(notInstalled.command, "./cf-monitor.sh doctor --fix --client cursor");
assert.match(notInstalled.nextAction, /Install the proxy for Cursor/);
const needsRestart = deriveSetup([{ ...bareClient, status: "proxy", wrappedAt: "2026-01-01T00:00:00Z", restarted: false }], "never");
assert.equal(needsRestart.stage, "waiting-for-event");
assert.equal(needsRestart.command, null);
assert.match(needsRestart.nextAction, /Restart the MCP server in Cursor/);
const needsCall = deriveSetup([{ ...bareClient, status: "proxy", restarted: true }], "stale");
assert.equal(needsCall.stage, "stale");
assert.match(needsCall.nextAction, /Trigger any ContextForge tool call in Cursor/);
const missingLauncher = deriveSetup([{ ...bareClient, status: "proxy", launcherMissing: true }], "never");
assert.match(missingLauncher.command ?? "", /doctor --fix --client cursor/);
assert.match(missingLauncher.nextAction, /launcher/);

// Custom rate via CONTEXTFORGE_CONFIG (wait out the 1s stats cache).
fs.writeFileSync(rateFile, JSON.stringify({ savings: { usdPerMillionTokens: 5 } }));
await new Promise((r) => setTimeout(r, 1100));
const priced = await (await get("/api/stats")).json() as Stats;
assert.equal(priced.usd_per_million, 5);
assert.equal(priced.usd_saved, 0.003);

// 2. Raw WebSocket client: handshake, hello, filter/pause/resync, live event.
interface WsPush {
  type: string;
  stats?: Stats;
  events?: Array<Record<string, unknown>>;
  event?: Record<string, unknown>;
  version?: string;
}
const messages: WsPush[] = [];
let buffer = Buffer.alloc(0);
const key = crypto.randomBytes(16).toString("base64");
const socket = net.connect(address.port, "127.0.0.1");

function wsFrames(text: string): Buffer {
  const data = Buffer.from(text);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, masked]);
}

function parseFrames(): void {
  while (buffer.length >= 2) {
    let len = buffer[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buffer.length < 4) return;
      len = buffer.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buffer.length < 10) return;
      len = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (buffer.length < offset + len) return;
    messages.push(JSON.parse(buffer.subarray(offset, offset + len).toString("utf8")) as WsPush);
    buffer = buffer.subarray(offset + len);
  }
}

const handshake = await new Promise<string>((resolve, reject) => {
  let raw = Buffer.alloc(0);
  const onData = (chunk: Buffer): void => {
    raw = Buffer.concat([raw, chunk]);
    const end = raw.indexOf("\r\n\r\n");
    if (end >= 0) {
      socket.off("data", onData);
      buffer = raw.subarray(end + 4);
      resolve(raw.subarray(0, end + 4).toString("utf8"));
    }
  };
  socket.on("data", onData);
  socket.on("error", reject);
  socket.write(
    "GET /ws HTTP/1.1\r\n" +
    `Host: 127.0.0.1:${address.port}\r\n` +
    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
});
assert.match(handshake, /101 Switching Protocols/);
const expectedAccept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
assert.ok(handshake.includes(`Sec-WebSocket-Accept: ${expectedAccept}`), "WS accept token mismatch");

socket.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  parseFrames();
});
parseFrames();

await new Promise((r) => setTimeout(r, 50));
const hello = messages.find((m) => m.type === "hello");
assert.ok(hello, "expected hello frame");
assert.equal(hello.version, "0.0.1");
assert.equal(hello.stats?.events, 1);

socket.write(wsFrames(JSON.stringify({ type: "filter", filter: { client: "nobody" } })));
socket.write(wsFrames(JSON.stringify({ type: "pause", paused: true })));
socket.write(wsFrames(JSON.stringify({ type: "resync" })));
await new Promise((r) => setTimeout(r, 50));
const resync = messages.find((m) => m.type === "resync");
assert.ok(resync, "expected resync frame");
assert.equal(resync.events?.length, 1);

// New event arrives while paused → no event frame.
eventsDb.append({
  ts_ms: Date.now(), client: "claude-code", repo: "/repo/two", tool: "search_code",
  args_summary: '{"query":"greet"}', latency_ms: 40, relay_overhead_ms: 0.8, resp_bytes: 100,
  is_error: 0, tokens_before: null, tokens_after: null,
});
await new Promise((r) => setTimeout(r, 150));
assert.equal(messages.filter((m) => m.type === "event").length, 0, "paused peer must not receive events");

// Unpause with no filter → resync replays events missed while paused.
socket.write(wsFrames(JSON.stringify({ type: "filter", filter: { client: null } })));
socket.write(wsFrames(JSON.stringify({ type: "pause", paused: false })));
socket.write(wsFrames(JSON.stringify({ type: "resync" })));
await new Promise((r) => setTimeout(r, 150));
assert.ok(messages.some((m) => m.type === "resync" && m.events?.length === 2), "resync must replay missed events");

// A fresh event after unpause is broadcast live.
eventsDb.append({
  ts_ms: Date.now(), client: "cursor", repo: "/repo/one", tool: "get_symbol",
  args_summary: '{"symbol":"Greeter"}', latency_ms: 30, relay_overhead_ms: 0.6, resp_bytes: 120,
  is_error: 0, tokens_before: null, tokens_after: null,
});
await new Promise((r) => setTimeout(r, 150));
assert.ok(messages.some((m) => m.type === "event" && m.event?.tool === "get_symbol"), "live event not broadcast");

// Idle stats refresh: while unpaused with no new events, a stats frame still arrives.
const statsBefore = messages.filter((m) => m.type === "stats").length;
await new Promise((r) => setTimeout(r, 1200));
assert.ok(messages.filter((m) => m.type === "stats").length > statsBefore, "idle poll must push stats");

socket.end();
eventsDb.close();
await collector.close();
fs.rmSync(home, { recursive: true, force: true });
console.log("collector test OK: health + freshness, events, latest-branch stats, benchmark savings, static UI, WS hello/filter/pause/resync/live/idle-stats");

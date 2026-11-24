import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const proxyPath = path.join(root, "src", "cf-proxy.js");
const fakeTarget = path.join(here, "fixtures", "fake-mcp-target.js");

interface Request {
  jsonrpc: string;
  id: number;
  method: string;
  params: Record<string, unknown>;
}

const requests: Request[] = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "prepare_context", arguments: { requirement: "test", apiKey: "sk-abcdefghijklmnop" } } },
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_code", arguments: { query: "greet" } } },
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "broken_tool", arguments: {} } },
];

interface RunResult { code: number | null; stdout: Buffer; stderr: string }

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out.push(d); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out), stderr: err }));
    // Two writes: several framed messages at once, then a partial line completed later.
    const parts = requests.slice(0, 3).map((r) => JSON.stringify(r) + "\n").join("");
    child.stdin.write(parts);
    child.stdin.write(JSON.stringify(requests[3]));
    child.stdin.write("\n");
    child.stdin.end();
  });
}

const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };

// 1. Direct target output is the reference.
const direct = await run(process.execPath, [fakeTarget], env);
assert.equal(direct.code, 0, `direct target failed: ${direct.stderr}`);

// 2. Proxied output must be byte-identical.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "cf-relay-"));
const proxyEnv: NodeJS.ProcessEnv = {
  ...env,
  CF_MONITOR_CLIENT: "test-client",
  CF_MONITOR_REPO: "/fake/repo",
  CF_MONITOR_HOME: home,
};
// Installed form: command is the same node binary, args are [proxyPath, ...originalArgs].
const proxied = await run(process.execPath, [proxyPath, fakeTarget], proxyEnv);
assert.equal(proxied.code, 0, `proxy failed: ${proxied.stderr}`);
assert.deepEqual(proxied.stdout, direct.stdout, "proxied stdout must be byte-identical to direct target stdout");

// 3. Event store contains one row per tools/call with redacted metadata.
const db = new DatabaseSync(path.join(home, "events.sqlite"));
const rows = db.prepare("SELECT * FROM events ORDER BY id").all() as Array<Record<string, unknown>>;
db.close();
assert.equal(rows.length, 3, "expected three tool-call events");
assert.deepEqual(rows.map((r) => String(r.tool)), ["prepare_context", "search_code", "broken_tool"]);
assert.equal(rows[0].session_id, "ctx_fake123");
assert.equal(rows[0].tokens_before, 1000);
assert.equal(rows[0].tokens_after, 400);
assert.equal(rows[0].client, "test-client");
assert.equal(rows[0].repo, "/fake/repo");
assert.ok(!String(rows[0].args_summary).includes("sk-abcdefghijklmnop"), "secret must be redacted");
assert.equal(rows[2].is_error, 1);
assert.equal(rows[2].error_kind, "tool");
for (const row of rows) {
  assert.ok(Number(row.latency_ms) >= 0);
  assert.ok(Number(row.relay_overhead_ms) >= 0);
  assert.ok(Number(row.resp_bytes) > 0);
}

fs.rmSync(home, { recursive: true, force: true });

// 4. select_repository stamps later tool calls with the selected path (not the env root).
const stampHome = fs.mkdtempSync(path.join(os.tmpdir(), "cf-relay-stamp-"));
const indexDbPath = path.join(stampHome, "index.sqlite");
const indexDb = new DatabaseSync(indexDbPath);
indexDb.exec(`
  CREATE TABLE repositories (id INTEGER PRIMARY KEY, root TEXT);
  INSERT INTO repositories VALUES (1, '/Users/me/projects/ETL/mt-connect-etl-ingest');
  INSERT INTO repositories VALUES (2, '/Users/me/projects/ai-etl');
`);
indexDb.close();

const stampRequests: Request[] = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
  {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "select_repository", arguments: { path: "/Users/me/projects/ETL/mt-connect-etl-ingest" } },
  },
  {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "search_code", arguments: { query: "Ingest" } },
  },
];

const stamped = await new Promise<RunResult>((resolve, reject) => {
  const child = spawn(process.execPath, [proxyPath, fakeTarget], {
    env: {
      ...env,
      CF_MONITOR_CLIENT: "test-client",
      CF_MONITOR_REPO: "/Users/me/projects",
      CF_MONITOR_HOME: stampHome,
      CONTEXTFORGE_DATABASE_PATH: indexDbPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out: Buffer[] = [];
  let err = "";
  child.stdout.on("data", (d: Buffer) => { out.push(d); });
  child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  child.on("error", reject);
  child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out), stderr: err }));
  for (const req of stampRequests) child.stdin.write(JSON.stringify(req) + "\n");
  child.stdin.end();
});
assert.equal(stamped.code, 0, `stamp proxy failed: ${stamped.stderr}`);

const stampDb = new DatabaseSync(path.join(stampHome, "events.sqlite"));
const stampedRows = stampDb.prepare("SELECT tool, repo FROM events ORDER BY id").all() as Array<{ tool: string; repo: string }>;
stampDb.close();
assert.equal(stampedRows.length, 2);
assert.equal(stampedRows[0].tool, "select_repository");
assert.equal(stampedRows[0].repo, "/Users/me/projects/ETL/mt-connect-etl-ingest");
assert.equal(stampedRows[1].tool, "search_code");
assert.equal(stampedRows[1].repo, "/Users/me/projects/ETL/mt-connect-etl-ingest",
  "follow-up call must inherit select_repository path");

fs.rmSync(stampHome, { recursive: true, force: true });
console.log("relay test OK: byte identity, 3 events, redaction, error taxonomy, repo stamp");

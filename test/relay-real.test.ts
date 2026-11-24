/**
 * Integration check: real 2.0.5 MCP server behind cf-proxy, with no client config changes.
 * Skips cleanly if the legacy runtime or fixture DB is not present.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { RpcPeer } from "../src/shared/jsonrpc.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const projectRoot = fs.existsSync(path.join(root, "fixtures")) ? root : path.resolve(root, "..");
const proxy = path.join(root, "src", "cf-proxy.js");
const fixtureRepo = path.join(projectRoot, "fixtures", "sample-repo");
const fixtureDb = path.join(projectRoot, "fixtures", "contract-index.sqlite");
const legacyNode = process.env.CF_LEGACY_NODE ?? path.join(os.homedir(), ".nvm/versions/node/v22.21.0/bin/node");
const legacyWrapper = process.env.CF_LEGACY_WRAPPER ?? path.join(os.homedir(), ".local/bin/contextforge.mjs");

if (!fs.existsSync(legacyNode) || !fs.existsSync(legacyWrapper) || !fs.existsSync(fixtureDb)) {
  console.log("relay real-runtime test SKIP: legacy runtime or fixture DB not present");
  process.exit(0);
}

const env: NodeJS.ProcessEnv = {
  ...process.env,
  CONTEXTFORGE_DATABASE_PATH: fixtureDb,
  CONTEXTFORGE_ROOT: fixtureRepo,
  CONTEXTFORGE_DATA_DIR: path.join(projectRoot, "fixtures", "contract-data"),
  CONTEXTFORGE_PROVIDER: "cursor",
  NO_COLOR: "1",
};

const monitorHome = fs.mkdtempSync(path.join(os.tmpdir(), "cf-real-relay-"));
const proxyEnv: NodeJS.ProcessEnv = {
  ...env,
  CF_MONITOR_CLIENT: "cursor",
  CF_MONITOR_REPO: fixtureRepo,
  CF_MONITOR_HOME: monitorHome,
};

interface Started {
  child: ChildProcess;
  peer: RpcPeer;
  stderr: () => string;
}

function start(command: string, argv: string[], useEnv: NodeJS.ProcessEnv): Started {
  const child = spawn(command, argv, { env: useEnv, cwd: projectRoot, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
  const peer = new RpcPeer(child.stdin, child.stdout);
  return { child, peer, stderr: () => stderr };
}

async function handshake(peer: RpcPeer): Promise<void> {
  await peer.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "real-relay-test", version: "0.0.1" },
  });
  peer.notify("notifications/initialized");
}

async function call(peer: RpcPeer, name: string, args: Record<string, unknown>): Promise<string> {
  const msg = await peer.request("tools/call", { name, arguments: args }, 60_000);
  if (msg.error) throw new Error(`${name}: ${JSON.stringify(msg.error)}`);
  const result = msg.result as { content?: unknown } | undefined;
  return Array.isArray(result?.content)
    ? result.content.map((c: unknown) => (c && typeof c === "object" && "text" in c && typeof c.text === "string" ? c.text : "")).join("\n")
    : JSON.stringify(msg.result);
}

// 1. Direct legacy server (reference).
let directSearch: string;
const direct = start(legacyNode, [legacyWrapper, "--repo", fixtureRepo, "mcp"], env);
try {
  try {
    await handshake(direct.peer);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`direct handshake failed: ${message}; stderr: ${direct.stderr().slice(-1000)}`);
  }
  directSearch = await call(direct.peer, "search_code", { query: "greet", limit: 3 });
  assert.ok(directSearch.includes("Greeter"), "direct legacy search should find Greeter");
} finally {
  direct.peer.close();
  direct.child.kill("SIGTERM");
}

// 2. Same call through the proxy.
let proxiedSearch = "";
let prepare = "";
const proxied = start(legacyNode, [proxy, legacyWrapper, "--repo", fixtureRepo, "mcp"], proxyEnv);
try {
  await handshake(proxied.peer);
  proxiedSearch = await call(proxied.peer, "search_code", { query: "greet", limit: 3 });
  prepare = await call(proxied.peer, "prepare_context", {
    requirement: "Add a formatter for user names in the greeting flow",
    maxTokens: 2000,
    format: "json",
  });
} finally {
  proxied.peer.close();
  proxied.child.kill("SIGTERM");
}
await new Promise((r) => setTimeout(r, 200));

assert.equal(proxiedSearch, directSearch, "proxied real-runtime response must be byte-identical to direct");
const parsed = JSON.parse(prepare) as { contextSessionId: string; estimatedTokens: number; originalEstimatedTokens: number };
assert.match(parsed.contextSessionId, /^ctx_[A-Za-z0-9_-]+$/);
assert.ok(Number.isFinite(parsed.estimatedTokens));
assert.ok(Number.isFinite(parsed.originalEstimatedTokens));

// 3. Event store captured both calls from the real runtime.
const db = new DatabaseSync(path.join(monitorHome, "events.sqlite"), { readOnly: true });
const rows = db.prepare("SELECT tool, is_error, tokens_before, tokens_after, client, repo, session_id FROM events ORDER BY id").all() as Array<Record<string, unknown>>;
db.close();
assert.deepEqual(rows.map((r) => String(r.tool)), ["search_code", "prepare_context"]);
assert.equal(rows[0].is_error, 0);
assert.equal(rows[1].client, "cursor");
assert.equal(rows[1].repo, fixtureRepo);
assert.equal(rows[1].tokens_after, parsed.estimatedTokens);
assert.equal(rows[1].session_id, parsed.contextSessionId);

fs.rmSync(monitorHome, { recursive: true, force: true });
console.log("relay real-runtime test OK: byte identity vs installed runtime, 2 events, token/session extraction");
// The legacy runtime holds stdio handles after SIGTERM; force a clean test-process exit.
process.exit(0);

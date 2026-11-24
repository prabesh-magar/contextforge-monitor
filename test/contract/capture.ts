/**
 * Capture golden MCP tool responses from the installed 2.0.5 runtime.
 *
 * Run: npm run contract:capture
 *
 * Uses an isolated database (fixtures/contract-index.sqlite) so the real
 * ContextForge index is never touched. Machine-specific paths are scrubbed
 * from the captured fixtures so they are portable.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcPeer, scrub, type JsonRpcMessage } from "../../src/shared/jsonrpc.js";
import { projectRoot } from "./paths.js";

const root = projectRoot();
const fixtureRepo = path.join(root, "fixtures", "sample-repo");
const fixtureDb = path.join(root, "fixtures", "contract-index.sqlite");
const contractDataDir = path.join(root, "fixtures", "contract-data");
const outDir = process.env.CF_OUT_DIR ?? path.join(root, "test", "contract", "fixtures");
const legacyNode = process.env.CF_LEGACY_NODE ?? path.join(os.homedir(), ".nvm/versions/node/v22.21.0/bin/node");
const legacyWrapper = process.env.CF_LEGACY_WRAPPER ?? path.join(os.homedir(), ".local/bin/contextforge.mjs");

if (!fs.existsSync(fixtureDb)) {
  console.error(`Missing ${fixtureDb}. Run: npm run fixture:init`);
  process.exit(1);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(contractDataDir, { recursive: true });

const BASELINE_ID = "run_contract_baseline";
const CONTEXTFORGE_ID = "run_contract_contextforge";
const TASK_ID = "task_contract_fixture";

/** Arguments chosen to exercise each tool against the small fixture repo. */
const argsByTool: Record<string, Record<string, unknown>> = {
  database_status: {},
  database_dump: {}, // default destination keeps the fixture portable
  list_repositories: {},
  select_repository: { path: fixtureRepo },
  project_overview: {},
  prepare_context: {
    requirement: "Add a formatter for user names in the greeting flow",
    maxTokens: 2000,
    format: "json",
  },
  search_code: { query: "greet", limit: 5 },
  search_symbols: { query: "Greeter", limit: 5 },
  get_symbol: { symbol: "Greeter" },
  get_file_context: { path: "src/index.ts", query: "greet", surroundingLines: 5 },
  get_dependencies: { symbol: "formatName" },
  get_callers: { symbol: "formatName" },
  get_references: { symbol: "Greeter" },
  get_tests: { symbol: "Greeter" },
  get_git_context: {},
  get_diff_context: { kind: "branch", maxLines: 50 },
  get_architecture: {},
  get_knowledge_graph: { focus: "Greeter", limit: 20 },
  find_similar_implementations: { requirement: "format a user name", limit: 5 },
  benchmark_list_runs: {},
  benchmark_create_task: {
    id: TASK_ID,
    name: "Contract fixture task",
    description: "Deterministic task used by the contract capture harness",
  },
  benchmark_compare: { baselineRunId: BASELINE_ID, contextForgeRunId: CONTEXTFORGE_ID },
  invalidate_index: {},
  index_project: { force: false },
};

const env: NodeJS.ProcessEnv = {
  ...process.env,
  CONTEXTFORGE_DATA_DIR: contractDataDir,
  CONTEXTFORGE_DATABASE_PATH: fixtureDb,
  CONTEXTFORGE_ROOT: fixtureRepo,
  CONTEXTFORGE_PROVIDER: "cursor",
  CONTEXTFORGE_MODEL: "unknown",
  NO_COLOR: "1",
};

const child = spawn(legacyNode, [legacyWrapper, "--repo", fixtureRepo, "mcp"], {
  env,
  cwd: root,
  stdio: ["pipe", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });

const peer = new RpcPeer(child.stdin, child.stdout);
const replacements: Array<[string, string]> = [
  [fixtureRepo, "<REPO>"],
  [fixtureDb, "<DB>"],
  [root, "<PROJECT>"],
  [os.homedir(), "<HOME>"],
];

interface CaptureResult { tool: string; ok: boolean; durationMs: number; file: string }
const results: CaptureResult[] = [];
let contextSessionId: string | null = null;

function responseText(msg: JsonRpcMessage | null): string {
  const content = msg?.result as { content?: unknown } | undefined;
  if (Array.isArray(content?.content)) {
    return content.content
      .map((c: unknown) => (c && typeof c === "object" && "text" in c && typeof c.text === "string" ? c.text : ""))
      .join("\n");
  }
  return msg?.result !== undefined ? JSON.stringify(msg.result) : (msg?.error ? JSON.stringify(msg.error) : "");
}

async function capture(tool: string, args: Record<string, unknown>, fixtureName = tool): Promise<void> {
  const started = performance.now();
  let msg: JsonRpcMessage;
  try {
    msg = await peer.request("tools/call", { name: tool, arguments: args }, 45_000);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    msg = { error: { code: -1, message } };
  }
  const elapsed = Math.round(performance.now() - started);
  const text = responseText(msg);
  if (!contextSessionId && tool === "prepare_context") {
    contextSessionId = text.match(/ctx_[A-Za-z0-9_-]+/)?.[0] ?? null;
  }
  const record = scrub({
    tool,
    args,
    capturedAt: new Date().toISOString(),
    durationMs: elapsed,
    ok: !msg.error && !((msg.result as { isError?: boolean } | undefined)?.isError),
    response: msg,
  }, replacements);
  const file = path.join(outDir, `${fixtureName}.json`);
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  results.push({ tool, ok: record.ok, durationMs: elapsed, file: path.basename(file) });
  console.log(`${(record.ok ? "ok" : "ERR").padEnd(3)} ${tool.padEnd(30)} ${String(elapsed).padStart(6)} ms`);
}

try {
  const init = await peer.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "contextforge-contract-capture", version: "0.0.1" },
  });
  peer.notify("notifications/initialized");

  const tools = await peer.request("tools/list", {});
  fs.writeFileSync(
    path.join(outDir, "tools-list.json"),
    JSON.stringify(scrub(tools.result, replacements), null, 2) + "\n",
  );
  const toolResult = tools.result as { tools?: Array<{ name: string }> } | undefined;
  const names = (toolResult?.tools ?? []).map((t) => t.name);
  console.log(`legacy server: ${names.length} tools; protocol ${(init.result as { protocolVersion?: string } | undefined)?.protocolVersion ?? "unknown"}`);

  // Deterministic order: read-only tools first, writers last.
  const order = [
    "database_status", "database_dump", "list_repositories", "select_repository",
    "project_overview", "prepare_context", "search_code", "search_symbols",
    "get_symbol", "get_file_context", "get_dependencies", "get_callers",
    "get_references", "get_tests", "get_git_context", "get_diff_context",
    "get_architecture", "get_knowledge_graph", "get_context_delta",
    "find_similar_implementations", "benchmark_list_runs",
    "benchmark_create_task", "benchmark_compare",
  ];

  for (const tool of order) {
    if (!names.includes(tool)) {
      console.log(`SKIP ${tool} (not exposed by server)`);
      continue;
    }
    // get_context_delta needs the session id produced by prepare_context.
    const args: Record<string, unknown> = tool === "get_context_delta"
      ? { contextSessionId: contextSessionId ?? "ctx_unavailable", requirement: "Add a formatter for user names" }
      : (argsByTool[tool] ?? {});
    await capture(tool, args, tool === "benchmark_compare" ? "benchmark_compare_missing_runs" : tool);
  }

  if (names.includes("benchmark_record_run")) {
    const common = {
      taskId: TASK_ID,
      model: "unknown",
      provider: "cursor",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 100,
      benchmarkStatus: "completed",
    };
    await capture("benchmark_record_run", { ...common, id: BASELINE_ID, mode: "BASELINE_RETRIEVAL" });
    await capture("benchmark_record_run", { ...common, id: CONTEXTFORGE_ID, mode: "CONTEXTFORGE", contextSessionId });
    // Compare again now that both runs exist.
    await capture("benchmark_compare", argsByTool.benchmark_compare);
  }

  for (const tool of ["invalidate_index", "index_project"]) {
    if (names.includes(tool)) await capture(tool, argsByTool[tool] ?? {});
  }

  const manifest = {
    capturedAt: new Date().toISOString(),
    legacyNode,
    legacyWrapper,
    fixtureRepo,
    fixtureDb,
    protocolVersion: (init.result as { protocolVersion?: string } | undefined)?.protocolVersion,
    toolCount: names.length,
    capturedCount: results.length,
    contextSessionIdFound: Boolean(contextSessionId),
    results,
    serverStderrTail: stderr.slice(-2000),
  };
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`\nCaptured ${results.length} fixtures in ${outDir}`);
  console.log(`contextSessionId in prepare_context response: ${contextSessionId ?? "NOT FOUND"}`);
} finally {
  peer.close();
  child.kill("SIGTERM");
}

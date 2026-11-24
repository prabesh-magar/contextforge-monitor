#!/usr/bin/env node
/**
 * Phase 0 pass-through MCP proxy.
 *
 * Launched in place of the real MCP entry. It forwards raw bytes in both
 * directions and logs a metadata copy of each tools/call. It never rewrites
 * protocol messages, and all logging failures are swallowed.
 *
 * Invocation (installed form):
 *   node cf-proxy.js <original-command> <original-args...>
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { LineBuffer, parseLine, type JsonRpcMessage } from "./shared/jsonrpc.js";
import { EventsDb } from "./monitor/events-db.js";
import { summarizeArgs, detectError, extractSessionId, extractTokens } from "./monitor/redact.js";
import { RepoResolver } from "./monitor/repo-resolve.js";

const client = process.env.CF_MONITOR_CLIENT ?? "unknown";
const repoFallback = process.env.CF_MONITOR_REPO ?? null;
const home = process.env.CF_MONITOR_HOME ?? path.join(os.homedir(), ".contextforge", "monitor");
const fullCapture = process.env.CF_MONITOR_FULL_CAPTURE === "1";
const targetArgs = process.argv.slice(2);

interface PendingRequest {
  ts_ms: number;
  tool: string;
  request: JsonRpcMessage;
  repo: string | null;
  overheadAt: number;
  argsSummary: string | null;
}

const logDir = path.join(home, "logs");
fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
const logPath = path.join(logDir, `proxy-${client}.log`);
function log(message: string): void {
  try { fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`); } catch { /* ignore */ }
}

if (targetArgs.length === 0) {
  log("FATAL: no target command supplied");
  process.stderr.write("cf-proxy: missing target command\n");
  process.exit(1);
}

log(`launch client=${client} repo=${repoFallback ?? "-"} argv=${JSON.stringify(targetArgs)} cwd=${process.cwd()}`);

const events = new EventsDb(home, client);
const repos = new RepoResolver(repoFallback);
const pending = new Map<string, PendingRequest>();
const requestBuffer = new LineBuffer();
const responseBuffer = new LineBuffer();
let overheadMs = 0;

const child = spawn(process.execPath, targetArgs, {
  env: process.env,
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "pipe"],
});

child.stderr.on("data", (chunk: Buffer) => {
  try { process.stderr.write(chunk); } catch { /* ignore */ }
});

child.on("error", (err: Error) => {
  log(`target spawn error: ${err.message}`);
  try { process.stderr.write(`cf-proxy: target failed: ${err.message}\n`); } catch { /* ignore */ }
});

function relay(from: Readable, to: Writable, buffer: LineBuffer, direction: "request" | "response"): void {
  let paused = false;
  from.on("data", (chunk: Buffer) => {
    const started = performance.now();
    try {
      if (!paused) {
        const ok = to.write(chunk);
        if (!ok) {
          paused = true;
          from.pause();
          to.once("drain", () => { paused = false; from.resume(); });
        }
      }
      for (const line of buffer.feed(chunk)) {
        if (direction === "request") onRequestLine(line);
        else onResponseLine(line);
      }
    } catch (err) {
      log(`relay ${direction} error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      overheadMs += performance.now() - started;
    }
  });
  from.on("error", (err: Error) => log(`${direction} stream error: ${err.message}`));
}

function onRequestLine(line: string): void {
  const msg = parseLine(line);
  if (!msg) return;
  if (msg.method === "tools/call" && msg.id !== undefined && msg.id !== null) {
    const params = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
    const tool = String(params.name ?? "unknown");
    let stamped: string | null = repoFallback;
    try { stamped = repos.resolve(tool, params.arguments); } catch { /* fail-open */ }
    pending.set(String(msg.id), {
      ts_ms: Date.now(),
      tool,
      request: msg,
      repo: stamped,
      overheadAt: overheadMs,
      argsSummary: summarizeArgs(tool, params.arguments),
    });
  }
}

function onResponseLine(line: string): void {
  const msg = parseLine(line);
  if (!msg || msg.id === undefined || msg.id === null) return;
  const key = String(msg.id);
  const request = pending.get(key);
  if (!request) return;
  pending.delete(key);

  const tokens = request.tool === "prepare_context" ? extractTokens(msg) : { before: null, after: null };
  const errorKind = detectError(msg);
  events.append({
    ts_ms: request.ts_ms,
    client,
    repo: request.repo,
    tool: request.tool,
    args_summary: request.argsSummary,
    latency_ms: Date.now() - request.ts_ms,
    relay_overhead_ms: Math.max(0, overheadMs - request.overheadAt),
    resp_bytes: Buffer.byteLength(line) + 1,
    is_error: errorKind ? 1 : 0,
    error_kind: errorKind,
    session_id: extractSessionId(msg),
    tokens_before: tokens.before,
    tokens_after: tokens.after,
    request_id: key,
    full_capture: fullCapture ? JSON.stringify({ request: request.request, response: msg }) : null,
  });
}

relay(process.stdin, child.stdin, requestBuffer, "request");
relay(child.stdout, process.stdout, responseBuffer, "response");

// Propagate stdin EOF so the target can shut down normally when the client closes.
process.stdin.on("end", () => { try { child.stdin.end(); } catch { /* ignore */ } });

child.on("exit", (code, signal) => {
  for (const request of pending.values()) {
    events.append({
      ts_ms: request.ts_ms,
      client,
      repo: request.repo,
      tool: request.tool,
      args_summary: request.argsSummary,
      latency_ms: Date.now() - request.ts_ms,
      relay_overhead_ms: Math.max(0, overheadMs - request.overheadAt),
      resp_bytes: 0,
      is_error: 1,
      error_kind: "transport",
      session_id: null,
      tokens_before: null,
      tokens_after: null,
      request_id: null,
      full_capture: null,
    });
  }
  pending.clear();
  log(`target exited code=${code} signal=${signal} loggingDisabled=${events.disabled}`);
  events.close();
  repos.close();
  process.exitCode = code ?? 0;
});

process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch { /* ignore */ } });
process.on("SIGINT", () => { try { child.kill("SIGINT"); } catch { /* ignore */ } });

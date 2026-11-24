/** Metadata-only argument summaries and error classification for monitor events. */
import type { JsonRpcMessage } from "../shared/jsonrpc.js";

const SECRET_KEY = /token|password|secret|api[_-]?key|authorization|credential|cookie/i;
const SECRET_VALUE = /(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[A-Fa-f0-9]{40,})/;

const ALLOWED: Record<string, readonly string[]> = {
  prepare_context: ["requirement", "maxTokens", "contextLevel", "autoContextLevel", "includeTests", "includeGitContext", "includeArchitecture", "format"],
  find_similar_implementations: ["requirement", "limit"],
  search_code: ["query", "limit"],
  search_symbols: ["query", "limit"],
  get_symbol: ["symbol"],
  get_file_context: ["path", "query", "surroundingLines"],
  get_dependencies: ["symbol"],
  get_callers: ["symbol"],
  get_references: ["symbol"],
  get_tests: ["symbol"],
  get_diff_context: ["kind", "query", "maxLines"],
  get_knowledge_graph: ["focus", "limit"],
  get_context_delta: ["contextSessionId", "requirement"],
  select_repository: ["path"],
  index_project: ["force"],
  database_dump: ["destination"],
  benchmark_create_task: ["id", "name", "status"],
  benchmark_record_run: ["id", "taskId", "mode", "model", "provider", "contextSessionId", "benchmarkStatus"],
  benchmark_list_runs: ["taskId"],
  benchmark_compare: ["baselineRunId", "contextForgeRunId"],
};

function clean(key: string, value: unknown): unknown {
  if (SECRET_KEY.test(key)) return "[redacted]";
  if (typeof value === "string") return value.replace(SECRET_VALUE, "[redacted]");
  return value;
}

/** Build a small, redacted JSON summary of a tool call's arguments. */
export function summarizeArgs(tool: string, args: unknown, maxChars = 400): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  const allowed = ALLOWED[tool];
  const picked: Record<string, unknown> = {};
  if (allowed) {
    for (const key of allowed) {
      if (Object.hasOwn(record, key)) picked[key] = clean(key, record[key]);
    }
  } else {
    for (const [key, value] of Object.entries(record)) {
      picked[key] = typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? clean(key, value)
        : `[${Array.isArray(value) ? "array" : "object"}:${Object.keys((value as object) ?? {}).length}]`;
    }
  }
  let out = JSON.stringify(picked);
  if (out.length > maxChars) out = out.slice(0, maxChars - 3) + "...";
  return out;
}

/** Classify a JSON-RPC response as an error, or return null. */
export function detectError(msg: JsonRpcMessage | null): "jsonrpc" | "tool" | null {
  if (!msg || typeof msg !== "object") return null;
  if (msg.error) return "jsonrpc";
  const result = msg.result as { isError?: boolean; content?: unknown } | undefined;
  if (result?.isError === true) return "tool";
  if (Array.isArray(result?.content)) {
    const text = result.content
      .map((item: unknown) => (item && typeof item === "object" && "text" in item && typeof item.text === "string" ? item.text : ""))
      .join("\n");
    if (/^(ContextForge|Error):/i.test(text.trim())) return "tool";
  }
  return null;
}

/** Extract a ContextForge session id from a tool response, if present. */
export function extractSessionId(msg: JsonRpcMessage | null): string | null {
  const result = msg?.result as { content?: unknown } | undefined;
  if (!Array.isArray(result?.content)) return null;
  for (const item of result.content) {
    if (!item || typeof item !== "object" || !("text" in item) || typeof item.text !== "string") continue;
    const found = item.text.match(/\bctx_[A-Za-z0-9_-]+/);
    if (found) return found[0];
  }
  return null;
}

function matchToken(text: string, key: string): number | null {
  const found = text.match(new RegExp(`"${key}"\\s*:\\s*(\\d+(?:\\.\\d+)?)`));
  if (!found) return null;
  const value = Number(found[1]);
  return Number.isFinite(value) ? value : null;
}

/** Extract token figures from a prepare_context response when present. */
export function extractTokens(msg: JsonRpcMessage | null): { before: number | null; after: number | null } {
  const result = msg?.result as { content?: unknown } | undefined;
  if (!Array.isArray(result?.content)) return { before: null, after: null };
  for (const item of result.content) {
    if (!item || typeof item !== "object" || !("text" in item) || typeof item.text !== "string") continue;
    try {
      const parsed = JSON.parse(item.text) as Record<string, unknown>;
      return {
        before: Number.isFinite(parsed.originalEstimatedTokens) ? Number(parsed.originalEstimatedTokens) : null,
        after: Number.isFinite(parsed.estimatedTokens) ? Number(parsed.estimatedTokens) : null,
      };
    } catch {
      // llm/markdown payloads still embed the JSON keys — scrape them.
      const before = matchToken(item.text, "originalEstimatedTokens");
      const after = matchToken(item.text, "estimatedTokens");
      if (before != null || after != null) return { before, after };
    }
  }
  return { before: null, after: null };
}

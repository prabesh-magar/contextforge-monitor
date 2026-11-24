/** Client config discovery, wrapping and byte-exact backup/restore. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

export interface ClientSpec {
  label: string;
  file: string;
  key: string;
}

export const CLIENTS = {
  cursor: {
    label: "Cursor",
    file: path.join(".cursor", "mcp.json"),
    key: "mcpServers",
  },
  "claude-code": {
    label: "Claude Code",
    file: ".claude.json",
    key: "mcpServers",
  },
  "claude-desktop": {
    label: "Claude Desktop",
    file: path.join("Library", "Application Support", "Claude", "claude_desktop_config.json"),
    key: "mcpServers",
  },
} satisfies Record<string, ClientSpec>;

export type ClientId = keyof typeof CLIENTS;

export interface McpEntry {
  command?: string;
  args?: unknown[];
  env?: Record<string, string>;
  [key: string]: unknown;
}

export interface McpConfig {
  mcpServers?: Record<string, McpEntry>;
  [key: string]: unknown;
}

type ConfigSnapshot =
  | { exists: false; text: null; data: null; mode: null }
  | { exists: true; text: string; data: McpConfig; mode: number };

export function configPath(client: string, home = os.homedir()): string {
  const spec = (CLIENTS as Record<string, ClientSpec>)[client];
  if (!spec) throw new Error(`unknown client: ${client}`);
  return path.join(home, spec.file);
}

export function readConfig(file: string): ConfigSnapshot {
  if (!fs.existsSync(file)) return { exists: false, text: null, data: null, mode: null };
  const text = fs.readFileSync(file, "utf8");
  return {
    exists: true,
    text,
    data: JSON.parse(text) as McpConfig,
    mode: fs.statSync(file).mode & 0o777,
  };
}

export function backupConfig(file: string, client: string, home: string): string {
  const dir = path.join(home, ".contextforge", "monitor", "backups", client);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  const target = path.join(dir, name);
  const original = fs.readFileSync(file);
  fs.writeFileSync(target, original, { mode: 0o600 });
  const mode = fs.statSync(file).mode & 0o777;
  fs.chmodSync(target, mode);
  fs.writeFileSync(`${target}.info`, JSON.stringify({
    source: file,
    client,
    backedUpAt: new Date().toISOString(),
    mode,
    sha256: createHash("sha256").update(original).digest("hex"),
  }, null, 2) + "\n");
  return target;
}

export function listBackups(client: string, home = os.homedir()): string[] {
  const dir = path.join(home, ".contextforge", "monitor", "backups", client);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .map((f) => path.join(dir, f));
}

const MONITOR_ENV_KEYS = ["CF_MONITOR_CLIENT", "CF_MONITOR_REPO", "CF_MONITOR_HOME", "CF_MONITOR_CONFIG", "CF_MONITOR_FULL_CAPTURE"];

export interface WrapOptions {
  mode: "proxy" | "native";
  proxyPath: string;
  nativePath: string;
  client: string;
  repo: string | null;
  home: string;
}

export interface WrapResult {
  entry: McpEntry;
  changed: boolean;
  wrapped: boolean;
  /** True when the entry is wrapped, but in the other mode than requested. */
  modeMismatch: boolean;
}

/** Recognize the monitor launcher even if the project was moved after install. */
export function isLauncher(arg: unknown, expectedPath: string, kind: "proxy" | "native"): boolean {
  if (typeof arg !== "string") return false;
  if (arg === expectedPath) return true;
  return path.basename(arg) === path.basename(expectedPath)
    && (kind === "proxy" ? arg.includes("cf-proxy") : arg.includes("contextforge.js"));
}

export function wrapEntry(entry: McpEntry, options: WrapOptions): WrapResult {
  const copy = structuredClone(entry);
  const command = String(copy.command ?? "");
  if (!/(^|\/)(node|node\.exe)$/.test(command)) {
    throw new Error(`expected a node command in contextforge entry, got: ${command}`);
  }
  const args = Array.isArray(copy.args) ? [...copy.args] : [];
  const isProxyWrapped = isLauncher(args[0], options.proxyPath, "proxy");
  const isNativeWrapped = isLauncher(args[0], options.nativePath, "native");
  if (isProxyWrapped || isNativeWrapped) {
    const wrapped = isProxyWrapped ? "proxy" : "native";
    return {
      entry: copy,
      changed: false,
      wrapped: true,
      modeMismatch: wrapped !== options.mode,
    };
  }

  if (options.mode === "native") {
    if (args.length === 0) throw new Error("contextforge entry has no args to replace");
    args[0] = options.nativePath;
  } else {
    args.unshift(options.proxyPath);
  }

  copy.args = args;
  copy.env = { ...(copy.env ?? {}) };
  if (!copy.env.CONTEXTFORGE_ROOT && options.repo) copy.env.CONTEXTFORGE_ROOT = options.repo;
  copy.env.CF_MONITOR_CLIENT = options.client;
  copy.env.CF_MONITOR_REPO = options.repo ?? copy.env.CONTEXTFORGE_ROOT ?? "";
  copy.env.CF_MONITOR_HOME = path.join(options.home, ".contextforge", "monitor");
  return { entry: copy, changed: true, wrapped: true, modeMismatch: false };
}

export function unwrapEnv(entry: McpEntry): McpEntry {
  const copy = structuredClone(entry);
  if (copy.env) for (const key of MONITOR_ENV_KEYS) delete copy.env[key];
  return copy;
}

export function detectWrap(entry: McpEntry | undefined, options: Pick<WrapOptions, "proxyPath" | "nativePath">): "proxy" | "native" | "unwrapped" {
  const first = entry?.args?.[0];
  if (isLauncher(first, options.proxyPath, "proxy")) return "proxy";
  if (isLauncher(first, options.nativePath, "native")) return "native";
  return "unwrapped";
}

export function atomicWrite(file: string, text: string | Buffer, mode: number | null): void {
  const tmp = `${file}.cf-monitor-${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: mode ?? 0o644 });
  if (mode) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

export interface RestoreResult {
  byteIdentical: boolean;
  sha256: string;
  expectedSha256: string | null;
}

export function restoreBackup(backupFile: string, targetFile: string, home: string): RestoreResult {
  const infoPath = `${backupFile}.info`;
  const bytes = fs.readFileSync(backupFile);
  const info = fs.existsSync(infoPath)
    ? JSON.parse(fs.readFileSync(infoPath, "utf8")) as { mode?: number; sha256?: string }
    : null;
  const targetMode = fs.existsSync(targetFile) ? (fs.statSync(targetFile).mode & 0o777) : (info?.mode ?? 0o644);
  atomicWrite(targetFile, bytes, targetMode);
  const restored = fs.readFileSync(targetFile);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    byteIdentical: restored.equals(bytes),
    sha256,
    expectedSha256: info?.sha256 ?? null,
  };
}

#!/usr/bin/env node
/** cf-monitor — install, uninstall, doctor and serve. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  CLIENTS, configPath, readConfig, backupConfig, listBackups,
  wrapEntry, detectWrap, atomicWrite, restoreBackup,
  type ClientSpec, type McpEntry,
} from "../src/install/clients.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const proxyPath = path.join(root, "src", "cf-proxy.js");
const nativePath = path.join(root, "bin", "contextforge.js");
const home = process.env.CF_MONITOR_HOME_ROOT ?? os.homedir();

interface CliArgs {
  command: string;
  clients: string[];
  mode: "proxy" | "native";
  purgeEvents: boolean;
  fix: boolean;
  port?: number;
  host?: string;
  indexDb?: string;
  homeRoot?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { command: argv[0] ?? "doctor", clients: [], mode: "proxy", purgeEvents: false, fix: false };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--client") out.clients.push(argv[++i]);
    else if (argv[i] === "--mode") out.mode = argv[++i] as CliArgs["mode"];
    else if (argv[i] === "--purge-events") out.purgeEvents = true;
    else if (argv[i] === "--fix") out.fix = true;
    else if (argv[i] === "--port") out.port = Number(argv[++i]);
    else if (argv[i] === "--host") out.host = argv[++i];
    else if (argv[i] === "--index-db") out.indexDb = argv[++i];
    else if (argv[i] === "--home") out.homeRoot = argv[++i];
  }
  if (out.homeRoot) {
    // Client config paths derive from HOME; override only for tests via env before import.
    throw new Error("--home must be passed as CF_MONITOR_HOME_ROOT in the environment");
  }
  if (out.clients.length === 0) out.clients = Object.keys(CLIENTS);
  for (const client of out.clients) {
    if (!(CLIENTS as Record<string, ClientSpec>)[client]) throw new Error(`unknown client: ${client}`);
  }
  if (!["proxy", "native"].includes(out.mode)) throw new Error("--mode must be proxy or native");
  return out;
}

function repoFromEntry(entry: McpEntry | undefined): string | null {
  const args = entry?.args ?? [];
  const idx = args.indexOf("--repo");
  if (idx >= 0 && args[idx + 1]) return String(args[idx + 1]);
  return entry?.env?.CONTEXTFORGE_ROOT ?? null;
}

function lastEvent(monitorHome: string): { ts: number | null; n: number } | null {
  const file = path.join(monitorHome, "events.sqlite");
  if (!fs.existsSync(file)) return null;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    const row = db.prepare("SELECT MAX(ts_ms) AS ts, COUNT(*) AS n FROM events").get() as { ts: number | null; n: number } | undefined;
    db.close();
    return row ?? null;
  } catch {
    return null;
  }
}

/** Repair path for `doctor --fix`: build the launcher if it went missing. */
function buildLauncher(mode: "proxy" | "native", launcher: string): void {
  if (fs.existsSync(launcher)) return;
  console.log(`${mode} launcher missing at ${launcher} — running 'npm run build'...`);
  const result = spawnSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`npm run build failed (status ${result.status})`);
  if (!fs.existsSync(launcher)) throw new Error(`launcher still missing at ${launcher} after build`);
}

function install(client: string, mode: "proxy" | "native", assumeBuilt = false): void {
  const launcher = mode === "proxy" ? proxyPath : nativePath;
  if (!assumeBuilt && !fs.existsSync(launcher)) {
    throw new Error(`${mode} launcher not built at ${launcher}; run 'npm run build' first`
      + (mode === "native" ? " (native mode lands in Phase 1 — use proxy mode for now)" : ""));
  }
  const file = configPath(client, home);
  const config = readConfig(file);
  if (!config.exists) {
    console.log(`${client}: SKIP (no config at ${file})`);
    return;
  }
  const spec = (CLIENTS as Record<string, ClientSpec>)[client];
  const servers = config.data.mcpServers;
  const entry = servers?.contextforge;
  if (!entry) {
    console.log(`${client}: SKIP (no ${spec.key}.contextforge entry)`);
    return;
  }
  const result = wrapEntry(entry, {
    mode,
    proxyPath,
    nativePath,
    client,
    repo: repoFromEntry(entry),
    home,
  });
  if (!result.changed) {
    if (result.modeMismatch) {
      throw new Error(`${client}: already wrapped in the other mode; run 'cf-monitor uninstall ${client}' before switching modes`);
    }
    console.log(`${client}: already wrapped (${mode})`);
    return;
  }
  const backup = backupConfig(file, client, home);
  servers.contextforge = result.entry;
  atomicWrite(file, JSON.stringify(config.data, null, 2) + "\n", config.mode);
  console.log(`${client}: installed ${mode} mode; backup ${path.basename(backup)}`);
  console.log(`${client}: launcher ${launcher}`);
  console.log(`${client}: reload the MCP server in ${client} to pick up the change`);
}

function uninstall(client: string, purgeEvents: boolean): void {
  const file = configPath(client, home);
  const backups = listBackups(client, home);
  if (backups.length === 0) {
    console.log(`${client}: SKIP (no monitor backup)`);
    return;
  }
  const result = restoreBackup(backups[0], file, home);
  console.log(`${client}: restored ${path.basename(backups[0])} byteIdentical=${result.byteIdentical}`);
  if (purgeEvents) {
    const dir = path.join(home, ".contextforge", "monitor");
    for (const suffix of ["events.sqlite", "events.sqlite-wal", "events.sqlite-shm"]) {
      fs.rmSync(path.join(dir, suffix), { force: true });
    }
    console.log("events purged");
  }
}

function doctor(clients: string[], fix = false): void {
  let problems = 0;
  let fixed = 0;
  const pad = "".padEnd(15);
  for (const client of clients) {
    const file = configPath(client, home);
    const config = readConfig(file);
    if (!config.exists) {
      console.log(`${client.padEnd(15)} MISSING CONFIG  ${file}`);
      problems++;
      continue;
    }
    const entry = config.data.mcpServers?.contextforge;
    const wrap = entry ? detectWrap(entry, { proxyPath, nativePath }) : "missing-entry";
    const monitorHome = path.join(home, ".contextforge", "monitor");
    const last = lastEvent(monitorHome);
    console.log(`${client.padEnd(15)} ${wrap.padEnd(14)} lastEvent=${last?.ts ? new Date(last.ts).toISOString() : "none"} events=${last?.n ?? 0}`);
    if (wrap === "unwrapped" || wrap === "missing-entry") {
      if (!fix || wrap === "missing-entry") {
        console.log(`${pad} fix: cf-monitor doctor --fix --client ${client} (or install ${client}) && restart the MCP server`);
        console.log(`${pad} config: ${file}`);
        problems++;
        continue;
      }
      try {
        buildLauncher("proxy", proxyPath);
        install(client, "proxy", true);
        const updated = readConfig(file);
        const after = updated.data?.mcpServers?.contextforge;
        const newWrap = after ? detectWrap(after, { proxyPath, nativePath }) : "missing-entry";
        console.log(`${client.padEnd(15)} ${newWrap.padEnd(14)} lastEvent=${last?.ts ? new Date(last.ts).toISOString() : "none"} events=${last?.n ?? 0}`);
        console.log(`${pad} fixed: proxy installed (backup created) — restart the MCP server in ${client}`);
        fixed++;
      } catch (err) {
        console.log(`${pad} fix FAILED: ${err instanceof Error ? err.message : String(err)}`);
        problems++;
      }
      continue;
    }
    const launcher = wrap === "proxy" ? proxyPath : nativePath;
    if (!fs.existsSync(launcher)) {
      if (!fix) {
        console.log(`${pad} warning: launcher missing at ${launcher} (run 'npm run build' or 'doctor --fix')`);
        problems++;
      } else {
        try {
          buildLauncher(wrap, launcher);
          console.log(`${pad} fixed: rebuilt ${wrap} launcher at ${launcher}`);
          fixed++;
        } catch (err) {
          console.log(`${pad} fix FAILED: ${err instanceof Error ? err.message : String(err)}`);
          problems++;
        }
      }
    }
    const envHome = entry?.env?.CF_MONITOR_HOME;
    if (envHome && envHome !== monitorHome) {
      console.log(`${pad} warning: CF_MONITOR_HOME=${envHome} differs from this install (uninstall then reinstall to repair)`);
    }
  }
  if (fix) console.log(`doctor --fix: ${fixed} repaired, ${problems} remaining`);
  process.exitCode = problems ? 1 : 0;
}

const args = parseArgs(process.argv.slice(2));
if (args.command === "install") for (const client of args.clients) install(client, args.mode);
else if (args.command === "uninstall") for (const client of args.clients) uninstall(client, args.purgeEvents);
else if (args.command === "doctor") doctor(args.clients, args.fix);
else if (args.command === "serve") {
  const { startCollector } = await import("../src/monitor/collector.js");
  const monitorHome = process.env.CF_MONITOR_HOME ?? path.join(home, ".contextforge", "monitor");
  const collector = startCollector({
    host: args.host ?? process.env.CF_MONITOR_HOST ?? "127.0.0.1",
    port: args.port ?? Number(process.env.CF_MONITOR_PORT ?? 7643),
    monitorHome,
    indexDbPath: args.indexDb ?? process.env.CONTEXTFORGE_DATABASE_PATH ?? path.join(home, ".contextforge", "index.sqlite"),
    home,
  });
  const address = await collector.listen();
  console.log(`cf-monitor collector listening on http://${address.address}:${address.port}`);
  const shutdown = async (): Promise<void> => { await collector.close(); process.exit(0); };
  process.on("SIGINT", () => { void shutdown(); });
  process.on("SIGTERM", () => { void shutdown(); });
} else {
  console.error(`unknown command: ${args.command}`);
  process.exit(1);
}

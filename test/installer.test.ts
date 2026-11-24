import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const cli = path.join(root, "bin", "cf-monitor.js");

// Build an isolated HOME with a realistic Cursor config (shape copied, values synthetic).
const home = fs.mkdtempSync(path.join(os.tmpdir(), "cf-installer-"));
const cursorDir = path.join(home, ".cursor");
fs.mkdirSync(cursorDir, { recursive: true });
const cursorConfig = path.join(cursorDir, "mcp.json");
const original = {
  mcpServers: {
    contextforge: {
      command: "/usr/bin/node",
      args: ["/home/user/.local/bin/contextforge.mjs", "--repo", "/home/user/proj", "mcp"],
      env: {
        CONTEXTFORGE_ROOT: "/home/user/proj",
        CONTEXTFORGE_PROVIDER: "cursor",
      },
    },
    other: { command: "echo", args: ["hello"] },
  },
  theme: "dark",
};
const originalBytes = Buffer.from(JSON.stringify(original, null, 2) + "\n");
fs.writeFileSync(cursorConfig, originalBytes, { mode: 0o644 });

function run(
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  allowFailure = false,
): { stdout: string; stderr: string; status: number | null } {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, CF_MONITOR_HOME_ROOT: home, ...extraEnv },
    encoding: "utf8",
    cwd: root,
  });
  if (result.status !== 0 && !allowFailure && !args.includes("doctor")) {
    throw new Error(`cf-monitor ${args.join(" ")} failed (${result.status}):\n${result.stderr}`);
  }
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

// 1. Install wraps only contextforge; backup is byte-exact.
const installOut = run(["install", "--client", "cursor"]);
assert.match(installOut.stdout, /cursor: installed proxy mode/);
const backups = fs.readdirSync(path.join(home, ".contextforge", "monitor", "backups", "cursor"))
  .filter((f) => f.endsWith(".json"));
assert.equal(backups.length, 1, "one backup created");
assert.ok(fs.readFileSync(path.join(home, ".contextforge", "monitor", "backups", "cursor", backups[0])).equals(originalBytes),
  "backup is byte-identical to original");
const installed = JSON.parse(fs.readFileSync(cursorConfig, "utf8")) as typeof original & {
  mcpServers: { contextforge: { args: string[]; env: Record<string, string> } };
};
assert.equal(installed.mcpServers.other.command, "echo", "other servers untouched");
assert.equal(installed.theme, "dark", "unrelated keys preserved");
assert.equal(installed.mcpServers.contextforge.args[0], path.join(root, "src", "cf-proxy.js"));
assert.deepEqual(installed.mcpServers.contextforge.args.slice(1), original.mcpServers.contextforge.args);
assert.equal(installed.mcpServers.contextforge.env.CF_MONITOR_CLIENT, "cursor");

// 2. Idempotent: second install changes nothing and creates no new backup.
const beforeSecond = fs.readFileSync(cursorConfig);
const second = run(["install", "--client", "cursor"]);
assert.match(second.stdout, /already wrapped/);
assert.ok(fs.readFileSync(cursorConfig).equals(beforeSecond), "second install is a no-op");
assert.equal(fs.readdirSync(path.join(home, ".contextforge", "monitor", "backups", "cursor"))
  .filter((f) => f.endsWith(".json")).length, 1, "no extra backup on re-install");

// 3. Doctor reports wrapped.
const doctor = run(["doctor", "--client", "cursor"]);
assert.match(doctor.stdout, /cursor\s+proxy\s+lastEvent=none events=0/);

// 3b. A moved project still counts as wrapped (basename fallback, no false "unwrapped").
const moved = JSON.parse(fs.readFileSync(cursorConfig, "utf8")) as typeof installed;
moved.mcpServers.contextforge.args[0] = "/somewhere/else/cf-proxy.js";
fs.writeFileSync(cursorConfig, JSON.stringify(moved, null, 2) + "\n");
const movedDoctor = run(["doctor", "--client", "cursor"]);
assert.match(movedDoctor.stdout, /cursor\s+proxy\s+lastEvent=none events=0/);

// 4. Uninstall restores byte-identical original config.
const uninstall = run(["uninstall", "--client", "cursor"]);
assert.match(uninstall.stdout, /byteIdentical=true/);
assert.ok(fs.readFileSync(cursorConfig).equals(originalBytes), "restored config is byte-identical to original");

// 5. Doctor now reports unwrapped (and exits 1).
const doctorAfter = run(["doctor", "--client", "cursor"]);
assert.match(doctorAfter.stdout, /cursor\s+unwrapped/);

// 5b. doctor --fix re-wraps the client, backing up the current config first.
const fixed = run(["doctor", "--fix", "--client", "cursor"]);
assert.equal(fixed.status, 0);
assert.match(fixed.stdout, /cursor\s+proxy\s+lastEvent=none events=0/);
assert.match(fixed.stdout, /fixed: proxy installed/);
assert.equal(fs.readdirSync(path.join(home, ".contextforge", "monitor", "backups", "cursor"))
  .filter((f) => f.endsWith(".json")).length, 2, "fix created a backup");
const afterFix = JSON.parse(fs.readFileSync(cursorConfig, "utf8")) as typeof installed;
assert.equal(afterFix.mcpServers.contextforge.args[0], path.join(root, "src", "cf-proxy.js"));

// 5c. Uninstall after a fix still restores the original bytes.
const uninstallAfterFix = run(["uninstall", "--client", "cursor"]);
assert.match(uninstallAfterFix.stdout, /byteIdentical=true/);
assert.ok(fs.readFileSync(cursorConfig).equals(originalBytes), "post-fix restore is byte-identical");

// 6. Native mode fails clearly instead of pointing the client at a missing file.
const native = run(["install", "--client", "cursor", "--mode", "native"], {}, true);
assert.equal(native.status, 1);
assert.match(native.stderr, /native mode lands in Phase 1|not built/);

fs.rmSync(home, { recursive: true, force: true });
console.log("installer test OK: wrap, idempotent, doctor, doctor --fix, byte-identical restore");

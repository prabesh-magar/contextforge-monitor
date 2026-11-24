/**
 * Recreate the deterministic fixture repo and its isolated ContextForge index.
 * Safe to re-run; it always resets the fixture database.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectRoot } from "./paths.js";

const root = projectRoot();
const fixtureRepo = path.join(root, "fixtures", "sample-repo");
const fixtureDb = path.join(root, "fixtures", "contract-index.sqlite");
const legacyNode = process.env.CF_LEGACY_NODE ?? path.join(os.homedir(), ".nvm/versions/node/v22.21.0/bin/node");
const legacyWrapper = process.env.CF_LEGACY_WRAPPER ?? path.join(os.homedir(), ".local/bin/contextforge.mjs");

if (!fs.existsSync(path.join(fixtureRepo, ".git"))) {
  throw new Error(`Fixture repo missing: ${fixtureRepo}`);
}
for (const suffix of ["", "-wal", "-shm"]) {
  fs.rmSync(fixtureDb + suffix, { force: true });
}

const result = spawnSync(legacyNode, [legacyWrapper, "--repo", fixtureRepo, "index"], {
  env: {
    ...process.env,
    CONTEXTFORGE_DATABASE_PATH: fixtureDb,
    CONTEXTFORGE_ROOT: fixtureRepo,
    CONTEXTFORGE_PROVIDER: "cursor",
    NO_COLOR: "1",
  },
  cwd: root,
  encoding: "utf8",
});
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`Fixture index ready at ${fixtureDb}`);

/**
 * Validate the captured golden fixtures against the published tool contract.
 * Run: npm run contract:check
 */
import fs from "node:fs";
import path from "node:path";
import { projectRoot } from "./paths.js";

const root = projectRoot();
const outDir = path.join(root, "test", "contract", "fixtures");
interface ToolContract {
  name: string;
  inputSchema?: { required?: string[]; [key: string]: unknown };
}

const published = JSON.parse(fs.readFileSync(path.join(root, "docs", "reference", "tools.json"), "utf8")) as {
  tools: ToolContract[];
};
const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8")) as {
  results: Array<{ tool: string; ok: boolean; file: string }>;
};
const capturedList = JSON.parse(fs.readFileSync(path.join(outDir, "tools-list.json"), "utf8")) as {
  tools?: Array<{ name: string; inputSchema?: unknown }>;
};

const failures: string[] = [];
const check = (condition: boolean, message: string): void => {
  if (!condition) failures.push(message);
};

const publishedTools = new Map(published.tools.map((t) => [t.name, t]));
const capturedTools = new Map((capturedList.tools ?? []).map((t) => [t.name, t]));

check(capturedTools.size === publishedTools.size,
  `tools/list count changed: captured ${capturedTools.size}, published ${publishedTools.size}`);

for (const [name, tool] of publishedTools) {
  const got = capturedTools.get(name);
  check(Boolean(got), `tools/list missing tool: ${name}`);
  if (got) {
    check(JSON.stringify(got.inputSchema) === JSON.stringify(tool.inputSchema),
      `inputSchema drift for ${name}`);
  }
  const fixturePath = path.join(outDir, `${name}.json`);
  check(fs.existsSync(fixturePath), `missing golden fixture: ${name}.json`);
  if (fs.existsSync(fixturePath)) {
    const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as {
      args?: Record<string, unknown>;
      response?: unknown;
    };
    const required = tool.inputSchema?.required ?? [];
    for (const key of required) {
      check(Object.hasOwn(fixture.args ?? {}, key), `${name}: fixture args missing required '${key}'`);
    }
    check(typeof fixture.response === "object", `${name}: fixture has no captured response`);
  }
}

for (const result of manifest.results) {
  if (result.file === "benchmark_compare_missing_runs.json") continue; // expected error fixture
  check(result.ok, `captured tool returned an error: ${result.tool} (${result.file})`);
}

const errFixture = JSON.parse(fs.readFileSync(path.join(outDir, "benchmark_compare_missing_runs.json"), "utf8")) as { ok: boolean };
check(errFixture.ok === false, "benchmark_compare_missing_runs should still be an error fixture");

if (failures.length) {
  console.error(`contract check FAILED (${failures.length}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`contract check OK: ${publishedTools.size} tools, ${manifest.results.length} golden responses`);

import assert from "node:assert/strict";
import { extractTokens } from "../src/monitor/redact.js";
import { collectAbsolutePaths, longestMatchingRoot, RepoResolver } from "../src/monitor/repo-resolve.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// JSON prepare_context payload.
assert.deepEqual(extractTokens({
  result: { content: [{ type: "text", text: JSON.stringify({ originalEstimatedTokens: 1000, estimatedTokens: 400 }) }] },
}), { before: 1000, after: 400 });

// llm/markdown payload still embeds the keys.
const llm = `CONTEXT\n"originalEstimatedTokens": 55404,\n"estimatedTokens": 3984,\n"budget": 4000`;
assert.deepEqual(extractTokens({
  result: { content: [{ type: "text", text: llm }] },
}), { before: 55404, after: 3984 });

assert.deepEqual(collectAbsolutePaths({ path: "/a/b", nested: { file: "/a/b/c.ts" } }).sort(), ["/a/b", "/a/b/c.ts"]);
assert.equal(
  longestMatchingRoot("/a/b/c", ["/a", "/a/b", "/z"]),
  "/a/b",
);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "cf-repo-resolve-"));
const indexDbPath = path.join(home, "index.sqlite");
const db = new DatabaseSync(indexDbPath);
db.exec(`
  CREATE TABLE repositories (id INTEGER PRIMARY KEY, root TEXT);
  INSERT INTO repositories VALUES (1, '/root/short');
  INSERT INTO repositories VALUES (2, '/root/short/longer');
`);
db.close();

const resolver = new RepoResolver("/fallback", indexDbPath, { cwd: "/elsewhere" });
assert.equal(resolver.resolve("get_file_context", { path: "/root/short/longer/src/a.ts" }), "/root/short/longer");
assert.equal(resolver.resolve("search_code", { query: "x" }), "/fallback");
resolver.noteSelect("/root/short/longer");
assert.equal(resolver.resolve("search_code", { query: "x" }), "/root/short/longer");
resolver.close();
fs.rmSync(home, { recursive: true, force: true });

// Coarse parent fallback must not stamp when 2+ indexed children sit under it.
const home2 = fs.mkdtempSync(path.join(os.tmpdir(), "cf-repo-coarse-"));
const indexDbPath2 = path.join(home2, "index.sqlite");
const db2 = new DatabaseSync(indexDbPath2);
db2.exec(`
  CREATE TABLE repositories (id INTEGER PRIMARY KEY, root TEXT);
  INSERT INTO repositories VALUES (1, '/root/a');
  INSERT INTO repositories VALUES (2, '/root/b');
`);
db2.close();

const coarse = new RepoResolver("/root", indexDbPath2, { cwd: "/elsewhere" });
assert.equal(coarse.resolve("search_code", { query: "x" }), null);
coarse.noteSelect("/root/a");
assert.equal(coarse.resolve("search_code", { query: "x" }), "/root/a");
coarse.close();

// Workspace cwd under a child repo beats the coarse parent fallback.
const fromCwd = new RepoResolver("/root", indexDbPath2, { cwd: "/root/a/src" });
assert.equal(fromCwd.resolve("prepare_context", { requirement: "x" }), "/root/a");
fromCwd.close();
fs.rmSync(home2, { recursive: true, force: true });

console.log("redact/repo-resolve test OK");

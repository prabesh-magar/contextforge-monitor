/**
 * Resolve which indexed repository a tool call belongs to.
 * Fail-open: any DB/IO error returns the env fallback.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const ABS_PATH = /(?:^|["'\s=])(\/(?:[^"'\\\s]|\\.)+)/g;
const REFRESH_MS = 60_000;

export function defaultIndexDbPath(): string {
  return process.env.CONTEXTFORGE_DATABASE_PATH
    ?? path.join(os.homedir(), ".contextforge", "index.sqlite");
}

/** Collect absolute path-like strings from tool arguments. */
export function collectAbsolutePaths(args: unknown, out: string[] = []): string[] {
  if (typeof args === "string") {
    if (args.startsWith("/")) out.push(args);
    else {
      ABS_PATH.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = ABS_PATH.exec(args))) out.push(match[1]);
    }
    return out;
  }
  if (Array.isArray(args)) {
    for (const item of args) collectAbsolutePaths(item, out);
    return out;
  }
  if (args && typeof args === "object") {
    for (const value of Object.values(args as Record<string, unknown>)) {
      collectAbsolutePaths(value, out);
    }
  }
  return out;
}

/** Longest indexed root that is a prefix of `candidate` (path-boundary aware). */
export function longestMatchingRoot(candidate: string, roots: readonly string[]): string | null {
  let best: string | null = null;
  for (const root of roots) {
    if (!root) continue;
    if (candidate === root || candidate.startsWith(root.endsWith("/") ? root : `${root}/`)) {
      if (!best || root.length > best.length) best = root;
    }
  }
  return best;
}

/** Reject stamps that are strict parents of 2+ indexed roots (too coarse). */
export function usableStamp(candidate: string | null, roots: readonly string[]): string | null {
  if (!candidate) return null;
  if (roots.includes(candidate)) return candidate;
  const prefix = candidate.endsWith("/") ? candidate : `${candidate}/`;
  let childCount = 0;
  for (const root of roots) {
    if (root.startsWith(prefix)) {
      childCount += 1;
      if (childCount >= 2) return null;
    }
  }
  return candidate;
}

export class RepoResolver {
  #fallback: string | null;
  #indexDbPath: string;
  #cwd: string | null;
  #roots: string[] = [];
  #selected: string | null = null;
  #loadedAt = 0;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    fallback: string | null,
    indexDbPath = defaultIndexDbPath(),
    options?: { cwd?: string | null },
  ) {
    this.#fallback = fallback || null;
    this.#indexDbPath = indexDbPath;
    // ponytail: cwd beats coarse CF_MONITOR_REPO parent when the workspace is a child repo
    this.#cwd = options && "cwd" in options ? options.cwd ?? null : process.cwd();
    this.refresh();
    this.#timer = setInterval(() => this.refresh(), REFRESH_MS);
    this.#timer.unref?.();
  }

  get selected(): string | null {
    return this.#selected;
  }

  get roots(): readonly string[] {
    return this.#roots;
  }

  refresh(): void {
    try {
      if (!fs.existsSync(this.#indexDbPath)) {
        this.#roots = [];
        this.#loadedAt = Date.now();
        return;
      }
      const db = new DatabaseSync(this.#indexDbPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT root FROM repositories WHERE root IS NOT NULL").all() as Array<{ root: string }>;
        this.#roots = rows.map((r) => String(r.root)).filter(Boolean).sort((a, b) => b.length - a.length);
      } finally {
        db.close();
      }
      this.#loadedAt = Date.now();
    } catch {
      // ponytail: fail-open — keep previous roots / env fallback
    }
  }

  /** Update selection after a successful select_repository call. */
  noteSelect(pathArg: unknown): void {
    if (typeof pathArg === "string" && pathArg.startsWith("/")) {
      this.#selected = usableStamp(
        longestMatchingRoot(pathArg, this.#roots) ?? pathArg,
        this.#roots,
      );
    }
  }

  /** Resolve the repo stamp for one tools/call. */
  resolve(tool: string, args: unknown): string | null {
    if (tool === "select_repository") {
      const pathArg = args && typeof args === "object" && !Array.isArray(args)
        ? (args as { path?: unknown }).path
        : undefined;
      this.noteSelect(pathArg);
      if (typeof pathArg === "string" && pathArg.startsWith("/")) {
        return usableStamp(
          longestMatchingRoot(pathArg, this.#roots) ?? pathArg,
          this.#roots,
        );
      }
    }

    if (Date.now() - this.#loadedAt > REFRESH_MS) this.refresh();

    const paths = collectAbsolutePaths(args);
    let best: string | null = null;
    for (const candidate of paths) {
      const match = longestMatchingRoot(candidate, this.#roots);
      if (match && (!best || match.length > best.length)) best = match;
    }
    if (best) return best;
    if (this.#selected) return this.#selected;
    if (this.#cwd) {
      const fromCwd = longestMatchingRoot(this.#cwd, this.#roots);
      if (fromCwd) return fromCwd;
    }
    return usableStamp(this.#fallback, this.#roots);
  }

  close(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}

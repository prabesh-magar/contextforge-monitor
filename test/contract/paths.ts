import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Resolve the project root from both source (test/contract) and compiled (dist/test/contract) layouts. */
export function projectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "..", "..");
  if (fs.existsSync(path.join(candidate, "fixtures"))) return candidate;
  return path.resolve(candidate, "..");
}

import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const inside = (folder: string, file: string) => {
  const relative = path.relative(path.resolve(folder), path.resolve(file));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/** Throws unless the test database sits under the OS temp directory and outside the repo's data folder. */
export function assertTestDatabase(dbPath: string | undefined, repoRoot: string): void {
  if (!dbPath) throw new Error("LIFTR_DB_PATH is unset: a test must never fall back to data/liftr.db");
  if (inside(path.join(repoRoot, "data"), dbPath)) throw new Error(`LIFTR_DB_PATH points into the repo data folder: ${dbPath}`);
  if (!inside(tmpdir(), dbPath)) throw new Error(`LIFTR_DB_PATH is not under the OS temp directory: ${dbPath}`);
}

// Runs as a Vitest setup file, so it covers every test file.
if (process.env.VITEST) {
  assertTestDatabase(process.env.LIFTR_DB_PATH, path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
}

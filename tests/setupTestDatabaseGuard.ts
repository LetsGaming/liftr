import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach } from "vitest";

const inside = (folder: string, file: string) => {
  const relative = path.relative(path.resolve(folder), path.resolve(file));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/** Throws unless the test database (and the images folder, when set) sits under the OS temp directory
 *  and outside the repo's data folder. */
export function assertTestDatabase(dbPath: string | undefined, repoRoot: string, imagesDir?: string): void {
  if (!dbPath) throw new Error("LIFTR_DB_PATH is unset: a test must never fall back to data/liftr.db");
  for (const [name, value] of [["LIFTR_DB_PATH", dbPath], ["LIFTR_IMAGES_DIR", imagesDir]] as const) {
    if (!value) continue;
    if (inside(path.join(repoRoot, "data"), value)) throw new Error(`${name} points into the repo data folder: ${value}`);
    if (!inside(tmpdir(), value)) throw new Error(`${name} is not under the OS temp directory: ${value}`);
  }
}

// Limit: this checks the environment only. A path passed straight to createDb() is checked by createDb()
// itself under VITEST (packages/db/src/client.ts). A test that spawns a child process with its own
// environment is not covered.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = () => assertTestDatabase(process.env.LIFTR_DB_PATH, repoRoot, process.env.LIFTR_IMAGES_DIR);
if (process.env.VITEST) {
  check();
  // A test that sets the variables itself fails at the start of the next test.
  beforeEach(check);
}

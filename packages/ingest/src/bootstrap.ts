/**
 * `pnpm --filter @liftr/ingest bootstrap` (or root `pnpm bootstrap`). Wiping the data/ folder
 * removes the third-party catalog/standards/run-standards/images/muscle assets along with it, and
 * nothing re-ingests them on its own. Migrations already run automatically on server boot (see
 * @liftr/db's runMigrations, wired into buildApp); this covers the rest of "starting from
 * scratch": the assets that only ever come from this CLI (index.ts's own "never run from the
 * running server" rule for the network-bound steps still holds; this script is still the CLI,
 * just auto-invoked at the start of `pnpm dev` and meant to run once as part of a prod deploy too).
 *
 * Every step is checked on its own (see seedState.ts), so this is a fast, offline no-op on a
 * seeded environment of the same version, resumes whatever an interrupted or offline start left out,
 * and applies a changed catalog after an upgrade (see catalogUpdate.ts). It also runs in the
 * production container before the server, where only the data directory is writable.
 */
import { createDb, resolveDbPath, runMigrations, warnIfDefaultDbPath } from "@liftr/db";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBootstrap } from "./seedState.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CATALOG_PATH = path.join(REPO_ROOT, "tools/catalog/curated.yaml");
const resolvedDbPath = resolveDbPath(REPO_ROOT);
warnIfDefaultDbPath(resolvedDbPath);
const DB_PATH = resolvedDbPath.path;
const IMAGES_DIR = process.env.LIFTR_IMAGES_DIR ?? path.join(REPO_ROOT, "data/images");

async function main() {
  const db = createDb(DB_PATH);
  runMigrations(db);

  await runBootstrap({ db, catalogPath: CATALOG_PATH, imagesDir: IMAGES_DIR });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

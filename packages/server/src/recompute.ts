/**
 * `pnpm --filter @liftr/server recompute` recalculates every user's stored ranks, records and
 * consistency bonuses from the history that exists, with the same code as the one-time run at
 * server start (`rebuildAllHistory`).
 *
 * Use it after a change of the standards (`pnpm ingest --standards` or `--run-standards`): stored
 * rows stay as they are until something rebuilds them. It saves a backup first, derives the rows
 * again, and stores no decay. Safe to run any time: `ranks`, `prs`, `runRanks` and `runPrs` are
 * derived caches, never the source of truth. A lease in `app_meta` keeps it from running at the same
 * time as the run at server start.
 */
import { db } from "./db.js";
import { env } from "./env.js";
import { exitCodeFor, rebuildAllHistory } from "./services/historyRebuildService.js";

const log = {
  info: (details: object, message: string) => console.log(`recompute: ${message}`, details),
  warn: (details: object, message: string) => console.warn(`recompute: ${message}`, details),
  error: (details: object, message: string) => console.error(`recompute: ${message}`, details),
};

async function main() {
  const outcome = await rebuildAllHistory(db, { dbPath: env.dbPath, log, force: true });
  console.log("recompute:", outcome);
  process.exitCode = exitCodeFor(outcome);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

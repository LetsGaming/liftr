#!/usr/bin/env node
/**
 * Run this AFTER finishing manual/dashboard work started with scripts/dev-up.mjs. Stops exactly
 * the backend + dashboard processes that dev-up.mjs started for this `--id` (never a broad
 * process-name kill — only the recorded PIDs), then deletes that id's database and logs so the
 * next session starts from a clean state.
 *
 * Never touches data/images/ — that dir is shared across every session (see dev-up.mjs), not
 * this session's own data, so tearing down one session never forces the next one to re-fetch
 * exercise images.
 *
 * Usage: node scripts/dev-down.mjs [--id <name>]
 */
import { parseArgs } from "./lib/parseArgs.mjs";
import { stopDevSession } from "./lib/devSession.mjs";

async function main() {
  const { id } = parseArgs(process.argv.slice(2));
  await stopDevSession(id, (msg) => console.log(`[dev-down:${id}] ${msg}`));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

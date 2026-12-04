#!/usr/bin/env node
/**
 * Ends a session started with scripts/android-dev-up.mjs: stops this id's emulator (through its
 * console, then by its recorded PID), backend and dashboard, and deletes its data and logs. The
 * AVD lives inside that data dir, so no other AVD is ever touched.
 *
 * Usage: node scripts/android-dev-down.mjs [--id <name>]
 */
import { parseArgs } from "./lib/parseArgs.mjs";
import { stopDevSession } from "./lib/devSession.mjs";

async function main() {
  const { id } = parseArgs(process.argv.slice(2));
  await stopDevSession(id, (msg) => console.log(`[android-dev-down:${id}] ${msg}`));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

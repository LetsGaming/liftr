#!/usr/bin/env node
/**
 * Builds an installable Android APK, without cutting a GitHub release. Useful for testing
 * against a Docker-deployed backend from a real device — the app itself asks for that backend's
 * URL on first launch (see ServerGate.vue/useServerConnection.ts) and verifies it before
 * proceeding, so no backend URL needs to be baked in at build time.
 *
 * Usage: node scripts/build-apk.mjs [--release]
 *
 * Default: builds an unsigned debug APK (installs fine for personal side-loading via
 * `adb install`, no keystore needed). --release builds a signed release APK instead, reusing
 * whatever local packages/client/android/keystore.properties docs/operations/
 * android-release-signing.md §3 already documents — this script doesn't set up signing itself.
 */
import { buildApk } from "./lib/apkBuild.mjs";
import { onInterrupt } from "./lib/interrupt.mjs";

const log = (msg) => console.log(`[build-apk] ${msg}`);

function parseArgs(argv) {
  const args = { release: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--release") args.release = true;
  }
  return args;
}

async function main() {
  const { release } = parseArgs(process.argv.slice(2));
  // An exit through process.exit() releases the build lock.
  onInterrupt(() => process.exit(130));
  const apk = await buildApk({ release, log });

  console.log("");
  log("done.");
  console.log(`  APK: ${apk}`);
  console.log(`  Install on a connected device: adb install "${apk}"`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

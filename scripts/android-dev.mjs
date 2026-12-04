#!/usr/bin/env node
/**
 * Helpers for a running Android dev session, for the actions where a plain adb command is awkward.
 *
 *   screenshot [file.png]  saves the screen (a shell redirect corrupts the PNG in PowerShell 5)
 *   logcat [-d]            the app's log lines only; -d dumps them and exits
 *   offline | online       radios and the server tunnel (adb reverse does not use the radios)
 *
 * Usage: node scripts/android-dev.mjs --id <name> <command>
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { APP_ID, parseHelperArgs, recordedEmulator } from "./lib/androidPlan.mjs";
import { adb, appPid, goOffline, goOnline, isSessionEmulator, tools } from "./lib/androidDevice.mjs";
import { repoRoot } from "./lib/devSession.mjs";
import { readSessionFile, sessionPaths } from "./lib/sessionFile.mjs";

async function main() {
  const { id, command, argument, dump } = parseHelperArgs(process.argv.slice(2));
  const { dataDir, sessionFile } = sessionPaths(repoRoot, id);
  const session = readSessionFile(sessionFile);
  const emulator = recordedEmulator(session?.android, { id, dataDir });
  if (!emulator) throw new Error(`no Android dev session with id ${id}`);
  const { serial } = emulator;
  // Another emulator can hold the port once this session's one has stopped.
  if (!(await isSessionEmulator(serial, emulator.avdHome))) {
    throw new Error(`${serial} is not this session's emulator, or it does not answer: nothing was done`);
  }

  if (command === "screenshot") {
    const file = path.resolve(argument ?? path.join(dataDir, `screenshot-${Date.now()}.png`));
    fs.writeFileSync(file, await adb(serial, ["exec-out", "screencap", "-p"], { encoding: "buffer" }));
    console.log(file);
  } else if (command === "logcat") {
    const pid = await appPid(serial, APP_ID);
    if (!pid) throw new Error("the app is not running");
    const args = ["-s", serial, "logcat", `--pid=${pid}`, ...(dump ? ["-d"] : [])];
    spawn(tools().adb, args, { stdio: "inherit" }).on("exit", (code) => process.exit(code ?? 0));
  } else if (command === "offline") {
    const closed = await goOffline(serial, session.backendPort);
    console.log(`${serial} is offline`);
    if (!closed) console.log("This image has no root: open connections to the server last until they idle out.");
  } else {
    await goOnline(serial, session.backendPort);
    console.log(`${serial} is online`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * dev-up.mjs on an Android emulator. Starts the same isolated, seeded backend and dashboard, then
 * creates an emulator for this `--id` only, builds the debug APK, installs it and connects the app
 * to this session's server. Pair with `scripts/android-dev-down.mjs --id <name>`.
 *
 * The app loads its web content from this session's dev server (live reload). `--bundled` installs
 * a self-contained debug APK instead, for release-like testing.
 *
 * `adb reverse` connects the app to the host, not 10.0.2.2: on the device the servers are then
 * `http://localhost:<port>`, which the WebView treats as a secure origin (secure-context APIs
 * work, and the bundled app's https page may call it), and Vite needs no listener on the network.
 *
 * Usage: node scripts/android-dev-up.mjs [--id <name>] [--bundled] [--headless] [--loggedout]
 *        [--grant-permissions] [--fresh] [--verbose] [--api <level>] [--device <id>]
 */
import fs from "node:fs";
import path from "node:path";
import {
  APP_ID,
  androidSdkRoot,
  avdHome,
  avdName,
  hostAbi,
  parseAndroidArgs,
  reversedPorts,
  selectSystemImage,
  serialForPort,
} from "./lib/androidPlan.mjs";
import {
  claimedPort,
  createAvd,
  freeConsolePorts,
  installAndStart,
  listSystemImages,
  reversePorts,
  rootAdbd,
  startAdbServer,
  startEmulator,
  adb,
  stopEmulator,
  tools,
  waitForBoot,
  waitForDeviceOverlay,
} from "./lib/androidDevice.mjs";
import { buildApk } from "./lib/apkBuild.mjs";
import { DEV_OWNER_PASSWORD, DEV_OWNER_USERNAME } from "./lib/devOwner.mjs";
import { onInterrupt } from "./lib/interrupt.mjs";
import { DevSessionError, loginAsDevOwner, repoRoot, startDevSession, stopDevSession } from "./lib/devSession.mjs";
import { readSessionFile, sessionPaths, updateSessionFile } from "./lib/sessionFile.mjs";
import { connectApp } from "./lib/webview.mjs";

const PORT_ATTEMPTS = 3;
const SCREEN_OFF_TIMEOUT_MS = 30 * 60_000;
const LOG_TAIL_LINES = 30;
const SIGNAL_CHECK_MS = 50;

/** Lets a pending interrupt arrive, then stops here if one did. */
async function checkpoint(signal) {
  await new Promise((resolve) => setTimeout(resolve, SIGNAL_CHECK_MS));
  signal.throwIfAborted();
}

/** The API level the app targets (packages/client/android/variables.gradle). */
function targetApi() {
  const gradle = fs.readFileSync(path.join(repoRoot, "packages/client/android/variables.gradle"), "utf8");
  return Number(/targetSdkVersion\s*=\s*(\d+)/.exec(gradle)?.[1]);
}

function clientVersion() {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, "packages/client/package.json"), "utf8")).version;
}

/** Fails before anything starts when this machine cannot run the session. */
function checkPrerequisites({ api }) {
  if (typeof WebSocket === "undefined") throw new Error("android-dev-up needs Node.js 22 or newer.");
  const sdkRoot = androidSdkRoot(process.env);
  for (const tool of Object.values(tools())) {
    if (!fs.existsSync(tool)) throw new Error(`missing Android SDK tool: ${tool}`);
  }
  const abi = hostAbi(process.arch);
  const image = selectSystemImage(listSystemImages(sdkRoot), { abi, api, preferredApi: targetApi() });
  if (!image) {
    throw new Error(`no installed ${abi} system image${api ? ` for API ${api}` : ""} under ${sdkRoot}/system-images`);
  }
  return image;
}

/** Another session can take a port between the check and the start, so the emulator must prove
 *  that it holds the port. */
async function bootEmulator({ id, dataDir, logDir, sessionFile, headless, mode, signal }, log) {
  const name = avdName(id);
  const home = avdHome(dataDir);
  const logFile = path.join(logDir, "emulator.out.log");
  const ports = await freeConsolePorts();

  for (const consolePort of ports.slice(0, PORT_ATTEMPTS)) {
    const serial = serialForPort(consolePort);
    // No await between this check and the spawn: an emulator started after the cleanup would stay.
    await checkpoint(signal);
    log(`starting emulator ${serial}...`);
    const emulatorPid = startEmulator({ name, home, consolePort, headless, logFile });
    const android = { appId: APP_ID, avdName: name, avdHome: home, consolePort, serial, emulatorPid, mode };
    updateSessionFile(sessionFile, { android });
    if (await claimedPort({ serial, home, pid: emulatorPid })) return android;
    log(`emulator did not take port ${consolePort}, trying the next one (see ${logFile})`);
    // Another attempt would replace the record of an emulator that still runs.
    if (!(await stopEmulator(android, { id, dataDir }, log))) throw new Error(`could not stop ${serial}, check ${logFile}`);
  }
  throw new Error(`no emulator started, check ${logFile}`);
}

function printHelp({ id, android, backendPort, vitePort, dashboardUrl, logDir, loggedout, bundled }) {
  const { serial } = android;
  const adbCommand = `"${tools().adb}" -s ${serial}`;
  const helper = `node scripts/android-dev.mjs --id ${id}`;
  const lines = [
    ["AVD", `${android.avdName} (in ${android.avdHome})`],
    ["Serial", serial],
    ["App", `${APP_ID}, ${bundled ? "bundled debug APK" : `live reload from http://localhost:${vitePort}`}`],
    ["Server", `http://localhost:${backendPort} (same address in the app, through adb reverse)`],
    ["Dashboard", dashboardUrl],
    ["Auth", `${DEV_OWNER_USERNAME} / ${DEV_OWNER_PASSWORD}${loggedout ? " (app is on the login screen)" : " (app is logged in)"}`],
    ["Screenshot", `${helper} screenshot [file.png]`],
    ["App logcat", `${helper} logcat        (add -d to dump and exit)`],
    ["WebView", `open chrome://inspect/#devices in Chrome or Edge, then "inspect" under ${serial}`],
    ["Back", `${adbCommand} shell input keyevent KEYCODE_BACK`],
    ["Lock", `${adbCommand} shell input keyevent KEYCODE_SLEEP`],
    ["Unlock", `${adbCommand} shell "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard"`],
    ["GPS", `${adbCommand} emu geo fix <longitude> <latitude>`],
    ["Offline", `${helper} offline       (radios off and server unreachable)`],
    ["Online", `${helper} online`],
    ["Logs", logDir],
    ["When done", `node scripts/android-dev-down.mjs --id ${id}`],
  ];
  console.log("");
  log(id, "ready.");
  for (const [label, value] of lines) console.log(`  ${`${label}:`.padEnd(12)} ${value}`);
  if (process.platform === "win32") console.log("  In PowerShell, put & before a command that starts with a quoted path.");
}

function log(id, msg) {
  console.log(`[android-dev-up:${id}] ${msg}`);
}

async function up(args, image, signal) {
  const { id, bundled, headless, loggedout, device, grantPermissions } = args;
  const say = (msg) => log(id, msg);
  const { dataDir, logDir, sessionFile } = sessionPaths(repoRoot, id);

  const session = await startDevSession(args, say, {
    signal,
    onSpawn: (pid) => updateSessionFile(sessionFile, pid),
    // adb reverse connects to the IPv4 loopback, and Vite's default "localhost" can be ::1 only.
    viteArgs: ["--host", "127.0.0.1"],
  });
  const { backendPort, vitePort } = session;
  if (!bundled && !session.viteReady) throw new Error("the dev server is not ready, so live reload cannot work");

  const apk = await buildApk({
    liveReloadUrl: bundled ? null : `http://localhost:${vitePort}`,
    copyTo: path.join(dataDir, "app-debug.apk"),
    // A Gradle daemon would outlive the session. The version name matches the server's release, so
    // that the app shows no version mismatch or update notice.
    gradleArgs: ["--no-daemon", `-PversionName=${clientVersion()}`],
    keepGeneratedFiles: true,
    log: say,
  });

  await checkpoint(signal);
  startAdbServer();
  say(`creating AVD ${avdName(id)} (${image}, ${device})`);
  createAvd({ name: avdName(id), home: avdHome(dataDir), image, device });
  const mode = bundled ? "bundled" : "live";
  const android = await bootEmulator({ id, dataDir, logDir, sessionFile, headless, mode, signal }, say);

  say("waiting for Android to boot...");
  await waitForBoot({ serial: android.serial, pid: android.emulatorPid });
  await adb(android.serial, ["shell", "settings", "put", "system", "screen_off_timeout", String(SCREEN_OFF_TIMEOUT_MS)]);

  if (!(await waitForDeviceOverlay(android.serial, device))) {
    say(`the ${device} screen shape was not applied, so the cutout and corners can differ from the device`);
  }
  if (!image.includes("playstore")) await rootAdbd(android.serial);

  signal.throwIfAborted();
  say("installing and starting the app...");
  await reversePorts(android.serial, reversedPorts({ backendPort, vitePort, bundled }));
  await installAndStart(android.serial, apk, APP_ID, { grantPermissions });

  let token = null;
  if (!loggedout) {
    const login = await loginAsDevOwner(backendPort);
    if (!login.token) throw new Error(`auto-login for the app failed (${login.status})`);
    token = login.token;
  }
  signal.throwIfAborted();
  say("connecting the app to this session's server...");
  await connectApp(android.serial, {
    // Capacitor serves bundled assets from https://localhost.
    origin: bundled ? "https://localhost" : `http://localhost:${vitePort}`,
    serverUrl: `http://localhost:${backendPort}`,
    token,
  });

  printHelp({ id, android, backendPort, vitePort, dashboardUrl: session.dashboardUrl, logDir, loggedout, bundled });
}

function printLogTail(file) {
  if (!fs.existsSync(file)) return;
  console.error(`--- last lines of ${file}`);
  console.error(fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-LOG_TAIL_LINES).join("\n"));
}

async function main() {
  const args = parseAndroidArgs(process.argv.slice(2));
  const { id } = args;
  const say = (msg) => log(id, msg);
  const image = checkPrerequisites(args);
  const { dataDir, logDir, sessionFile } = sessionPaths(repoRoot, id);

  // A previous run under this id: stop its processes before the new session replaces its files.
  if (readSessionFile(sessionFile) || fs.existsSync(dataDir)) await stopDevSession(id, say);

  const abort = new AbortController();
  let cleaning = null;
  const cleanUp = () =>
    (cleaning ??= stopDevSession(id, say).catch((err) => console.error(err.message)));
  onInterrupt(
    (name) => {
      abort.abort();
      say(`${name}: cleaning up what was started...`);
      void cleanUp().finally(() => process.exit(130));
    },
    { onRepeat: () => say("still cleaning up, please wait...") },
  );

  try {
    await up(args, image, abort.signal);
  } catch (err) {
    if (abort.signal.aborted) {
      await cleanUp();
      process.exit(130);
    }
    if (!(err instanceof DevSessionError)) console.error(err);
    for (const name of ["emulator", "backend", "vite"]) printLogTail(path.join(logDir, `${name}.out.log`));
    say("failed, cleaning up what was started...");
    await cleanUp();
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

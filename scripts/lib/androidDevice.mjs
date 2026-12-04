/**
 * Everything that talks to the SDK tools or the emulator. Every device command names its serial,
 * and a process is only stopped after it proved to be the one this session started.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  androidSdkRoot,
  candidateConsolePorts,
  deviceOverlayState,
  installArgs,
  parseDeviceSerials,
  recordedEmulator,
  sdkTools,
} from "./androidPlan.mjs";
import { isSessionEmulatorCommand } from "./processIdentity.mjs";
import { isAlive, processInfo } from "./processInfo.mjs";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ADB_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const BOOT_TIMEOUT_MS = 8 * 60_000;
const CONSOLE_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 90_000;
const UNANSWERED_STOP_TIMEOUT_MS = 5_000;
const OVERLAY_TIMEOUT_MS = 90_000;

export function tools() {
  return sdkTools(androidSdkRoot(process.env), process.platform);
}

export async function adb(serial, args, { timeout = ADB_TIMEOUT_MS, encoding = "utf8" } = {}) {
  const { stdout } = await execFileAsync(tools().adb, ["-s", serial, ...args], {
    timeout,
    encoding,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** No pipes: the adb daemon would inherit them and keep this process waiting. */
export function startAdbServer() {
  execFileSync(tools().adb, ["start-server"], { stdio: "ignore", timeout: ADB_TIMEOUT_MS });
}

function listSerials() {
  return parseDeviceSerials(execFileSync(tools().adb, ["devices"], { encoding: "utf8", timeout: ADB_TIMEOUT_MS }));
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.on("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

export async function freeConsolePorts() {
  const free = [];
  for (const port of candidateConsolePorts(listSerials())) {
    if ((await portIsFree(port)) && (await portIsFree(port + 1))) free.push(port);
  }
  return free;
}

export function listSystemImages(sdkRoot) {
  const base = path.join(sdkRoot, "system-images");
  const children = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  return children(base).flatMap((platform) =>
    children(path.join(base, platform)).flatMap((tag) =>
      children(path.join(base, platform, tag)).map((abi) => ({ platform, tag, abi })),
    ),
  );
}

export function emulatorEnv(home) {
  const sdkRoot = androidSdkRoot(process.env);
  return { ...process.env, ANDROID_HOME: sdkRoot, ANDROID_SDK_ROOT: sdkRoot, ANDROID_AVD_HOME: home };
}

export function createAvd({ name, home, image, device }) {
  fs.mkdirSync(home, { recursive: true });
  const { avdmanager } = tools();
  const options = { env: emulatorEnv(home), input: "no\n", stdio: ["pipe", "inherit", "inherit"], timeout: 120_000 };
  const args = ["create", "avd", "--name", name, "--package", image, "--device", device];
  if (process.platform === "win32") {
    // A .bat needs a shell, and cmd splits unquoted arguments at the ";" of the package path.
    // Every value is validated or comes from an SDK directory name.
    execFileSync([avdmanager, ...args].map((part) => `"${part}"`).join(" "), { ...options, shell: true });
  } else {
    execFileSync(avdmanager, args, options);
  }

  const config = path.join(home, `${name}.avd`, "config.ini");
  if (!fs.existsSync(config)) throw new Error(`avdmanager did not create ${config}`);
  // Lets the host keyboard type into the emulator.
  const text = fs.readFileSync(config, "utf8").replace(/^hw\.keyboard\s*=.*$/m, "");
  fs.writeFileSync(config, `${text.trimEnd()}\nhw.keyboard=yes\n`);
}

/** Starts the emulator detached. Its output goes to `logFile`. */
export function startEmulator({ name, home, consolePort, headless, logFile }) {
  const args = ["-avd", name, "-port", String(consolePort), "-no-snapshot", "-no-boot-anim", "-no-metrics"];
  if (headless) args.push("-no-window", "-no-audio");
  const fd = fs.openSync(logFile, "a");
  const child = spawn(tools().emulator, args, { env: emulatorEnv(home), stdio: ["ignore", fd, fd], detached: true });
  child.on("error", (err) => fs.appendFileSync(logFile, `${err.message}\n`));
  child.unref();
  return child.pid;
}

/** The AVD directory the emulator behind `serial` runs from, or null if none answers. */
async function runningAvdPath(serial) {
  try {
    const output = await adb(serial, ["emu", "avd", "path"], { timeout: 10_000 });
    return output.split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}

/** True when `serial` is the emulator that runs an AVD from this session's own AVD home. */
export async function isSessionEmulator(serial, home) {
  const running = await runningAvdPath(serial);
  if (!running) return false;
  const relative = path.relative(path.resolve(home), path.resolve(running));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Resolves false when the emulator died or another emulator holds the port. */
export async function claimedPort({ serial, home, pid }) {
  const deadline = Date.now() + CONSOLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return false;
    if (await isSessionEmulator(serial, home)) return true;
    await sleep(1000);
  }
  return false;
}

export async function waitForBoot({ serial, pid }) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) throw new Error("the emulator exited during boot");
    try {
      const booted = (await adb(serial, ["shell", "getprop", "sys.boot_completed"], { timeout: 10_000 })).trim();
      // The package manager answers a little after the boot flag.
      if (booted === "1" && (await adb(serial, ["shell", "pm", "path", "android"], { timeout: 10_000 }))) return;
    } catch {
      // The device is still offline.
    }
    await sleep(2000);
  }
  throw new Error(`the emulator did not boot within ${BOOT_TIMEOUT_MS / 60_000} minutes`);
}

/** The emulator turns on the screen shape (cutout, corners) through adb after boot, and gives up
 *  when adbd restarts under it. Resolves false when that did not happen in time. */
export async function waitForDeviceOverlay(serial, device) {
  const deadline = Date.now() + OVERLAY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const state = deviceOverlayState(await adb(serial, ["shell", "cmd", "overlay", "list"]), device);
    if (state !== "pending") return true;
    await sleep(2000);
  }
  return false;
}

/** Lets goOffline() close open connections. Only images without the Play Store allow it. Restarting
 *  adbd drops every reverse and forward, so call this before they are set up. */
export async function rootAdbd(serial) {
  // adbd can refuse the request for a moment after boot. Without root, goOffline() reports it.
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(2000);
    try {
      await adb(serial, ["root"]);
      break;
    } catch {
      // Try again.
    }
  }
  await sleep(2000);
  await adb(serial, ["wait-for-device"]);
}

/** `adb reverse` does not use the radios, and removing it keeps open connections alive, so both
 *  have to go. Resolves false when open connections could not be closed. */
export async function goOffline(serial, backendPort) {
  await adb(serial, ["reverse", "--remove", `tcp:${backendPort}`]);
  await setRadios(serial, "disable");
  if ((await adb(serial, ["shell", "id", "-u"])).trim() !== "0") return false;
  for (const side of ["sport", "dport"]) await adb(serial, ["shell", "ss", "-K", "-tn", side, "=", `:${backendPort}`]);
  return true;
}

export async function goOnline(serial, backendPort) {
  await setRadios(serial, "enable");
  await reversePorts(serial, [backendPort]);
}

async function setRadios(serial, state) {
  await adb(serial, ["shell", "svc", "wifi", state]);
  await adb(serial, ["shell", "svc", "data", state]);
}

export async function installAndStart(serial, apk, appId, { grantPermissions }) {
  await adb(serial, installArgs(apk, grantPermissions), { timeout: INSTALL_TIMEOUT_MS });
  await adb(serial, ["shell", "am", "start", "-W", "-n", `${appId}/.MainActivity`]);
}

export async function reversePorts(serial, ports) {
  for (const port of ports) await adb(serial, ["reverse", `tcp:${port}`, `tcp:${port}`]);
}

export async function appPid(serial, appId) {
  try {
    return (await adb(serial, ["shell", "pidof", appId])).trim().split(/\s+/)[0] || null;
  } catch {
    return null;
  }
}

function killTree(pid) {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // It exited in the meantime. The caller checks again.
  }
}

/**
 * Stops the session's emulator: through its console first, then by its recorded PID, each only
 * after it proved to be this session's. Resolves false when that emulator still runs.
 */
export async function stopEmulator(recorded, { id, dataDir }, log) {
  const emulator = recordedEmulator(recorded, { id, dataDir });
  if (!emulator) {
    if (recorded) log("the recorded emulator entry is not usable: no emulator was touched");
    return true;
  }
  const { serial, pid, avdHome: home } = emulator;
  const label = `emulator ${serial} (pid ${pid ?? "unknown"})`;
  const ownsPid = () => !!pid && isAlive(pid) && isSessionEmulatorCommand(processInfo(pid)?.commandLine, emulator);
  const answers = () => isSessionEmulator(serial, home);

  let asked = false;
  if (await answers()) {
    try {
      await adb(serial, ["emu", "kill"], { timeout: 20_000 });
      asked = true;
    } catch {
      // The PID fallback below covers a console that no longer answers.
    }
  }

  const deadline = Date.now() + (asked ? STOP_TIMEOUT_MS : UNANSWERED_STOP_TIMEOUT_MS);
  while (Date.now() < deadline && (ownsPid() || (asked && (await answers())))) await sleep(1000);

  let killed = false;
  if (ownsPid()) {
    killTree(pid);
    killed = true;
    await sleep(2000);
  }

  if (ownsPid() || (await answers())) {
    log(`${label} is still running`);
    return false;
  }
  if (pid && isAlive(pid)) log(`pid ${pid} is not this session's emulator: left it running`);
  log(asked || killed ? `stopped ${label}` : `${label} was already stopped`);
  return true;
}

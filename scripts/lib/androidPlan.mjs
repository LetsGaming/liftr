/** The decisions of an Android dev session that need no device: arguments, names, ports, images. */
import path from "node:path";
import { parseArgs } from "./parseArgs.mjs";

export const APP_ID = "dev.liftr.app";
/** The localStorage keys of packages/client/src/lib/api.ts. */
export const SERVER_URL_KEY = "liftr.serverUrl";
export const TOKEN_KEY = "liftr.token";
export const USER_ID_KEY = "liftr.userId";

const DEFAULT_DEVICE = "pixel_6";
/** The emulator accepts only even console ports in this range (`emulator -help-port`). */
const FIRST_CONSOLE_PORT = 5554;
const LAST_CONSOLE_PORT = 5584;
const TAG_PREFERENCE = ["google_apis", "google_apis_playstore", "default"];

function valueOf(argv, flag) {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return value;
}

export function parseAndroidArgs(argv) {
  const api = valueOf(argv, "--api");
  if (api !== undefined && !/^\d+$/.test(api)) throw new Error(`--api must be a number, got: ${api}`);
  const device = valueOf(argv, "--device") ?? DEFAULT_DEVICE;
  if (!/^[a-zA-Z0-9_-]+$/.test(device)) throw new Error(`--device must be a device id, got: ${device}`);
  return {
    ...parseArgs(argv),
    bundled: argv.includes("--bundled"),
    headless: argv.includes("--headless"),
    grantPermissions: argv.includes("--grant-permissions"),
    api: api === undefined ? null : Number(api),
    device,
  };
}

export function avdName(id) {
  return `liftr-${id}`;
}

/** The AVD lives inside the session's data dir, apart from the user's own AVDs. */
export function avdHome(dataDir) {
  return path.join(dataDir, "avd");
}

export function serialForPort(consolePort) {
  return `emulator-${consolePort}`;
}

/** Console ports that no emulator known to adb uses. Port + 1 is the emulator's adb port. */
export function candidateConsolePorts(takenSerials) {
  const taken = new Set(takenSerials);
  const ports = [];
  for (let port = FIRST_CONSOLE_PORT; port <= LAST_CONSOLE_PORT; port += 2) {
    if (!taken.has(serialForPort(port))) ports.push(port);
  }
  return ports;
}

/** Without `-g`, the app asks for each permission as it does on a real install. */
export function installArgs(apk, grantPermissions) {
  return ["install", "-r", ...(grantPermissions ? ["-g"] : []), apk];
}

/**
 * The emulator a session file names, or null when the entry is not usable. The AVD name and home
 * come from the id, so that a wrong file cannot point the scripts at another AVD.
 */
export function recordedEmulator(recorded, { id, dataDir }) {
  const { serial, consolePort, emulatorPid } = recorded ?? {};
  if (!Number.isInteger(consolePort) || serial !== serialForPort(consolePort)) return null;
  const pid = Number.isInteger(emulatorPid) && emulatorPid > 0 ? emulatorPid : null;
  return { serial, consolePort, pid, avdName: avdName(id), avdHome: avdHome(dataDir) };
}

/** Parses `adb devices` output into serials. */
export function parseDeviceSerials(output) {
  return output
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((parts) => parts.length === 2)
    .map(([serial]) => serial);
}

export function hostAbi(arch) {
  return arch === "arm64" ? "arm64-v8a" : "x86_64";
}

/**
 * Picks one of the installed system images. `images` are `{ platform, tag, abi }` directory names.
 * The preferred API level wins, then the newest one, then the tag order above.
 */
export function selectSystemImage(images, { abi, api, preferredApi }) {
  const usable = images
    .map((image) => ({ ...image, api: Number(/^android-(\d+)$/.exec(image.platform)?.[1]) }))
    .filter((image) => image.abi === abi && TAG_PREFERENCE.includes(image.tag) && Number.isFinite(image.api))
    .filter((image) => api === null || image.api === api);
  usable.sort(
    (a, b) =>
      Number(b.api === preferredApi) - Number(a.api === preferredApi) ||
      b.api - a.api ||
      TAG_PREFERENCE.indexOf(a.tag) - TAG_PREFERENCE.indexOf(b.tag),
  );
  const best = usable[0];
  return best ? `system-images;${best.platform};${best.tag};${best.abi}` : null;
}

export function androidSdkRoot(env) {
  const root = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (!root) throw new Error("Set ANDROID_HOME or ANDROID_SDK_ROOT to the Android SDK directory.");
  return root;
}

export function sdkTools(sdkRoot, platform) {
  const windows = platform === "win32";
  const exe = windows ? ".exe" : "";
  return {
    adb: path.join(sdkRoot, "platform-tools", `adb${exe}`),
    emulator: path.join(sdkRoot, "emulator", `emulator${exe}`),
    avdmanager: path.join(sdkRoot, "cmdline-tools", "latest", "bin", `avdmanager${windows ? ".bat" : ""}`),
  };
}

/** The same change `cap run --live-reload` makes to the generated, gitignored runtime config. */
export function withLiveReload(configText, url) {
  const config = JSON.parse(configText);
  return JSON.stringify({ ...config, server: { ...config.server, url } }, null, "\t");
}

/** The ports the device must reach on the host. A bundled APK needs no dashboard. */
export function reversedPorts({ backendPort, vitePort, bundled }) {
  return bundled ? [backendPort] : [backendPort, vitePort];
}

/**
 * The state of the device's screen shape overlays (Android's own and System UI's) in
 * `cmd overlay list` output: "none" when the image has none for this device, else "pending" until
 * all are on, then "applied".
 */
export function deviceOverlayState(listing, device) {
  const names = [`com.android.internal.emulation.${device}`, `com.android.systemui.emulation.${device}`];
  const lines = listing
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => names.some((name) => entry.endsWith(` ${name}`)));
  if (lines.length === 0) return "none";
  return lines.every((line) => line.startsWith("[x]")) ? "applied" : "pending";
}

export const HELPER_COMMANDS = ["screenshot", "logcat", "offline", "online"];

/** `--id <name> <command> [argument]`, in any order. */
export function parseHelperArgs(argv) {
  const { id } = parseArgs(argv);
  const positional = argv.filter((part, i) => part !== "--id" && argv[i - 1] !== "--id" && part !== "-d");
  const [command, argument] = positional;
  if (!HELPER_COMMANDS.includes(command)) {
    throw new Error(`expected one of ${HELPER_COMMANDS.join(", ")}, got: ${command ?? "nothing"}`);
  }
  return { id, command, argument: argument ?? null, dump: argv.includes("-d") };
}

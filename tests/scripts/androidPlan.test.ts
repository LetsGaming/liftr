import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SERVER_URL_KEY,
  TOKEN_KEY,
  USER_ID_KEY,
  androidSdkRoot,
  avdHome,
  avdName,
  candidateConsolePorts,
  deviceOverlayState,
  hostAbi,
  installArgs,
  recordedEmulator,
  parseAndroidArgs,
  parseDeviceSerials,
  parseHelperArgs,
  reversedPorts,
  sdkTools,
  selectSystemImage,
  serialForPort,
  withLiveReload,
} from "../../scripts/lib/androidPlan.mjs";

const image = (platform: string, tag = "google_apis", abi = "x86_64") => ({ platform, tag, abi });

describe("parseAndroidArgs", () => {
  it("defaults to a windowed live-reload session on a Pixel 6", () => {
    expect(parseAndroidArgs([])).toMatchObject({
      id: "default",
      bundled: false,
      headless: false,
      loggedout: false,
      grantPermissions: false,
      api: null,
      device: "pixel_6",
    });
  });

  it("reads its own flags next to those of dev-up", () => {
    const args = parseAndroidArgs(["--id", "a-1", "--bundled", "--headless", "--loggedout", "--api", "35", "--device", "pixel_8"]);
    expect(args).toMatchObject({ id: "a-1", bundled: true, headless: true, loggedout: true, api: 35, device: "pixel_8" });
  });

  it("rejects values that could not name a path, an API level or a device", () => {
    expect(() => parseAndroidArgs(["--id", "../x"])).toThrow(/--id/);
    expect(() => parseAndroidArgs(["--api", "latest"])).toThrow(/--api/);
    expect(() => parseAndroidArgs(["--api"])).toThrow(/needs a value/);
    expect(() => parseAndroidArgs(["--device", 'a" & b'])).toThrow(/--device/);
  });
});

describe("installArgs", () => {
  it("grants no permission unless asked to", () => {
    expect(parseAndroidArgs(["--grant-permissions"]).grantPermissions).toBe(true);
    expect(installArgs("a.apk", false)).toEqual(["install", "-r", "a.apk"]);
    expect(installArgs("a.apk", true)).toEqual(["install", "-r", "-g", "a.apk"]);
  });
});

describe("recordedEmulator", () => {
  const dataDir = path.join("repo", "data", "agent-a");
  const recorded = { serial: "emulator-5556", consolePort: 5556, emulatorPid: 7, avdName: "other", avdHome: "/home/me/.android/avd" };

  it("takes the AVD name and home from the id, never from the session file", () => {
    expect(recordedEmulator(recorded, { id: "a", dataDir })).toEqual({
      serial: "emulator-5556",
      consolePort: 5556,
      pid: 7,
      avdName: "liftr-a",
      avdHome: path.join(dataDir, "avd"),
    });
  });

  it("rejects a serial that is not the emulator of the recorded port", () => {
    expect(recordedEmulator({ ...recorded, serial: "R58M123" }, { id: "a", dataDir })).toBeNull();
    expect(recordedEmulator({ ...recorded, serial: "emulator-5554" }, { id: "a", dataDir })).toBeNull();
    expect(recordedEmulator(undefined, { id: "a", dataDir })).toBeNull();
  });
});

describe("parseHelperArgs", () => {
  it("finds the command and its argument around --id", () => {
    expect(parseHelperArgs(["--id", "a", "screenshot", "shot.png"])).toEqual({
      id: "a",
      command: "screenshot",
      argument: "shot.png",
      dump: false,
    });
    expect(parseHelperArgs(["logcat", "-d", "--id", "a"])).toMatchObject({ id: "a", command: "logcat", argument: null, dump: true });
  });

  it("rejects an unknown or missing command", () => {
    expect(() => parseHelperArgs(["--id", "a"])).toThrow(/expected one of/);
    expect(() => parseHelperArgs(["reboot"])).toThrow(/reboot/);
  });
});

describe("names and ports", () => {
  it("gives each id its own AVD inside its own data dir", () => {
    expect(avdName("rank-bug")).toBe("liftr-rank-bug");
    expect(avdHome(path.join("data", "agent-rank-bug"))).toBe(path.join("data", "agent-rank-bug", "avd"));
  });

  it("offers the even console ports that no emulator holds", () => {
    const ports = candidateConsolePorts([serialForPort(5554), serialForPort(5558), "R58M123"]);
    expect(ports.slice(0, 3)).toEqual([5556, 5560, 5562]);
    expect(ports.at(-1)).toBe(5584);
    expect(ports.every((port: number) => port % 2 === 0)).toBe(true);
  });

  it("reads the serials of adb devices", () => {
    const output = "List of devices attached\r\nemulator-5554\tdevice\r\nemulator-5556\toffline\r\n\r\n";
    expect(parseDeviceSerials(output)).toEqual(["emulator-5554", "emulator-5556"]);
  });

  it("reverses the dev server only for live reload", () => {
    expect(reversedPorts({ backendPort: 1, vitePort: 2, bundled: false })).toEqual([1, 2]);
    expect(reversedPorts({ backendPort: 1, vitePort: 2, bundled: true })).toEqual([1]);
  });
});

describe("selectSystemImage", () => {
  const images = [image("android-35"), image("android-36", "google_apis_playstore"), image("android-36"), image("android-37")];

  it("prefers the targeted API level and the Google APIs tag", () => {
    expect(selectSystemImage(images, { abi: "x86_64", api: null, preferredApi: 36 })).toBe(
      "system-images;android-36;google_apis;x86_64",
    );
  });

  it("falls back to the newest installed level", () => {
    expect(selectSystemImage(images, { abi: "x86_64", api: null, preferredApi: 34 })).toBe(
      "system-images;android-37;google_apis;x86_64",
    );
  });

  it("keeps a requested level and the host ABI", () => {
    expect(selectSystemImage(images, { abi: "x86_64", api: 35, preferredApi: 36 })).toBe(
      "system-images;android-35;google_apis;x86_64",
    );
    expect(selectSystemImage(images, { abi: "x86_64", api: 30, preferredApi: 36 })).toBeNull();
    expect(selectSystemImage(images, { abi: hostAbi("arm64"), api: null, preferredApi: 36 })).toBeNull();
  });
});

describe("SDK location", () => {
  it("resolves the root from either variable", () => {
    expect(androidSdkRoot({ ANDROID_HOME: "/a", ANDROID_SDK_ROOT: "/b" })).toBe("/a");
    expect(androidSdkRoot({ ANDROID_SDK_ROOT: "/b" })).toBe("/b");
    expect(() => androidSdkRoot({})).toThrow(/ANDROID_HOME/);
  });

  it("names the tools per platform", () => {
    expect(sdkTools("sdk", "win32").avdmanager).toBe(path.join("sdk", "cmdline-tools", "latest", "bin", "avdmanager.bat"));
    expect(sdkTools("sdk", "linux").adb).toBe(path.join("sdk", "platform-tools", "adb"));
  });
});

describe("deviceOverlayState", () => {
  const listing = "android\n[ ] com.android.internal.emulation.pixel_6_pro\n[x] com.android.internal.emulation.pixel_6\n";

  it("reads only the overlay of that device", () => {
    expect(deviceOverlayState(listing, "pixel_6")).toBe("applied");
    expect(deviceOverlayState(listing, "pixel_6_pro")).toBe("pending");
    expect(deviceOverlayState(listing, "medium_phone")).toBe("none");
  });

  it("waits for the System UI half of the shape too", () => {
    const half = "[x] com.android.internal.emulation.pixel_6\n[ ] com.android.systemui.emulation.pixel_6\n";
    expect(deviceOverlayState(half, "pixel_6")).toBe("pending");
    expect(deviceOverlayState(half.replace("[ ]", "[x]"), "pixel_6")).toBe("applied");
  });
});

describe("withLiveReload", () => {
  it("adds the dev server URL and keeps the rest of the config", () => {
    const config = JSON.parse(withLiveReload('{"appId":"a","server":{"hostname":"h"}}', "http://localhost:5"));
    expect(config).toEqual({ appId: "a", server: { hostname: "h", url: "http://localhost:5" } });
  });
});

describe("the app's storage keys", () => {
  it("match those of the client", () => {
    const api = readFileSync(path.resolve(__dirname, "../../packages/client/src/lib/api.ts"), "utf8");
    for (const key of [SERVER_URL_KEY, TOKEN_KEY, USER_ID_KEY]) expect(api).toContain(`"${key}"`);
  });
});

// @vitest-environment jsdom
// The flow keeps module-level state, so every test resets modules and imports it fresh.
import { ref } from "vue";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";


const h = vi.hoisted(() => {
  const listeners = new Map<string, (payload: unknown) => void>();
  const plugin = {
    getInfo: vi.fn(),
    download: vi.fn(),
    cancel: vi.fn(),
    verify: vi.fn(),
    install: vi.fn(),
    openInstallSettings: vi.fn(),
    openPendingInstaller: vi.fn(),
    cleanup: vi.fn(),
    addListener: vi.fn(async (event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, listener);
      return { remove: vi.fn(async () => void listeners.delete(event)) };
    }),
  };
  const appListeners = new Map<string, () => void>();
  return { plugin, listeners, appListeners };
});

vi.mock("~client/lib/appUpdate", async () => ({
  ...(await vi.importActual<typeof import("~client/lib/appUpdate")>("~client/lib/appUpdate")),
  AppUpdate: h.plugin,
}));
vi.mock("@capacitor/app", () => ({
  App: {
    getInfo: vi.fn(),
    addListener: vi.fn(async (event: string, cb: () => void) => {
      h.appListeners.set(event, cb);
      return { remove: vi.fn() };
    }),
  },
}));

const update = {
  updateAvailable: ref(true),
  latestTag: ref<string | null>("v1.2.0"),
  latestVersion: ref<string | null>("1.2.0"),
  downloadUrl: ref<string | null>("https://github.com/LetsGaming/liftr/releases/download/v1.2.0/liftr-1.2.0.apk"),
  downloadDigest: ref<string | null>("sha256:" + "a".repeat(64)),
  releaseNotes: ref("- a thing"),
  apkSize: ref<number | null>(1000),
};
vi.mock("~client/composables/useAppUpdate", async () => ({
  ...(await vi.importActual<typeof import("~client/composables/useAppUpdate")>("~client/composables/useAppUpdate")),
  useAppUpdate: () => update,
}));

const rejection = (code: string) => Object.assign(new Error(code), { code });

beforeAll(async () => {
  await import("~client/composables/useAppUpdateFlow");
}, 60_000);

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  h.listeners.clear();
  h.appListeners.clear();
  update.updateAvailable.value = true;
  update.latestTag.value = "v1.2.0";
  update.latestVersion.value = "1.2.0";
  update.downloadUrl.value = "https://github.com/LetsGaming/liftr/releases/download/v1.2.0/liftr-1.2.0.apk";
  update.downloadDigest.value = "sha256:" + "a".repeat(64);
  for (const fn of Object.values(h.plugin)) fn.mockClear();
  h.plugin.getInfo.mockResolvedValue({ versionCode: 1, versionName: "1.0.0", canInstall: true, debuggable: false });
  h.plugin.download.mockResolvedValue({ size: 1000 });
  h.plugin.verify.mockResolvedValue({ size: 1000 });
  h.plugin.install.mockResolvedValue(undefined);
  h.plugin.cancel.mockResolvedValue(undefined);
  h.plugin.cleanup.mockResolvedValue(undefined);
  h.plugin.openInstallSettings.mockResolvedValue(undefined);
});

afterEach(() => vi.useRealTimers());

async function flow() {
  const mod = await import("~client/composables/useAppUpdateFlow");
  return mod.useAppUpdateFlow();
}

describe("offering the update", () => {
  it("is idle until an update is found, then available with the popup open", async () => {
    const f = await flow();
    expect(f.state.value).toBe("idle");
    f.offerOnLaunch();
    expect(f.state.value).toBe("available");
    expect(f.sheetOpen.value).toBe(true);
  });

  it("keeps the popup closed for a tag that was postponed, but shows the card state", async () => {
    const f = await flow();
    f.offerOnLaunch();
    f.later();
    expect(f.sheetOpen.value).toBe(false);
    expect(f.state.value).toBe("available");

    vi.resetModules();
    const again = await flow();
    again.offerOnLaunch();
    expect(again.state.value).toBe("available");
    expect(again.sheetOpen.value).toBe(false);
  });

  it("shows the popup again for a newer tag", async () => {
    const f = await flow();
    f.offerOnLaunch();
    f.later();
    vi.resetModules();
    update.latestTag.value = "v1.3.0";
    const again = await flow();
    again.offerOnLaunch();
    expect(again.sheetOpen.value).toBe(true);
  });

  it("opens no popup for a manual check, only the available state", async () => {
    const f = await flow();
    f.refreshAvailability();
    expect(f.state.value).toBe("available");
    expect(f.sheetOpen.value).toBe(false);
  });

  it("does nothing when no update exists", async () => {
    update.updateAvailable.value = false;
    const f = await flow();
    f.offerOnLaunch();
    expect(f.state.value).toBe("idle");
  });
});

describe("download and verify", () => {
  it("walks downloading, verifying, confirm and passes the release data to the plugin", async () => {
    const seen: string[] = [];
    h.plugin.download.mockImplementation(async () => {
      seen.push("download");
      h.listeners.get("progress")?.({ done: 500, total: 1000 });
      expect(flowRef.state.value).toBe("downloading");
      expect(flowRef.progress.value).toEqual({ done: 500, total: 1000 });
      return { size: 1000 };
    });
    h.plugin.verify.mockImplementation(async () => {
      seen.push("verify");
      expect(flowRef.state.value).toBe("verifying");
      return { size: 1000 };
    });
    const flowRef = await flow();
    await flowRef.start();
    expect(seen).toEqual(["download", "verify"]);
    expect(flowRef.state.value).toBe("confirm");
    expect(h.plugin.download).toHaveBeenCalledWith({
      url: "https://github.com/LetsGaming/liftr/releases/download/v1.2.0/liftr-1.2.0.apk",
      tag: "v1.2.0",
    });
    expect(h.plugin.verify).toHaveBeenCalledWith({ tag: "v1.2.0", digest: "sha256:" + "a".repeat(64) });
  });

  it("refuses without a digest and never downloads", async () => {
    update.downloadDigest.value = null;
    const f = await flow();
    await f.start();
    expect(f.state.value).toBe("failed");
    expect(f.errorCode.value).toBe("digest_missing");
    expect(f.errorMessageKey.value).toBe("update.errors.digestMissing");
    expect(h.plugin.download).not.toHaveBeenCalled();
  });

  it("refuses without an APK address", async () => {
    update.downloadUrl.value = null;
    const f = await flow();
    await f.start();
    expect(f.errorCode.value).toBe("no_url");
    expect(h.plugin.download).not.toHaveBeenCalled();
  });

  it("sends nothing when the update check was switched off", async () => {
    localStorage.setItem("liftr.privacy.updateCheck", "off");
    const f = await flow();
    await f.start();
    expect(h.plugin.download).not.toHaveBeenCalled();
    expect(f.state.value).not.toBe("downloading");
  });

  it("fails with the checksum message and allows no install", async () => {
    h.plugin.verify.mockRejectedValue(rejection("digest_mismatch"));
    const f = await flow();
    await f.start();
    expect(f.state.value).toBe("failed");
    expect(f.errorCode.value).toBe("digest_mismatch");
    expect(f.canRetry.value).toBe(false);
    expect(h.plugin.install).not.toHaveBeenCalled();
  });

  it.each(["signature_mismatch", "package_mismatch", "not_newer", "invalid_apk", "version_mismatch"])("fails on %s without a retry", async (code) => {
    h.plugin.verify.mockRejectedValue(rejection(code));
    const f = await flow();
    await f.start();
    expect(f.state.value).toBe("failed");
    expect(f.errorCode.value).toBe(code);
    expect(f.canRetry.value).toBe(false);
  });

  it("offers a retry after a lost connection and resumes through start()", async () => {
    h.plugin.download.mockRejectedValueOnce(rejection("network"));
    const f = await flow();
    await f.start();
    expect(f.state.value).toBe("failed");
    expect(f.errorCode.value).toBe("network");
    expect(f.canRetry.value).toBe(true);
    await f.retry();
    expect(h.plugin.download).toHaveBeenCalledTimes(2);
    expect(f.state.value).toBe("confirm");
  });

  it("goes back to available when the user cancels, without an error", async () => {
    let rejectDownload!: (e: unknown) => void;
    h.plugin.download.mockReturnValue(new Promise((_, reject) => (rejectDownload = reject)));
    const f = await flow();
    const running = f.start();
    await vi.waitFor(() => expect(f.state.value).toBe("downloading"));
    const cancelling = f.cancel();
    rejectDownload(rejection("cancelled"));
    await Promise.all([running, cancelling]);
    expect(h.plugin.cancel).toHaveBeenCalled();
    expect(f.state.value).toBe("available");
    expect(f.errorCode.value).toBeNull();
  });
});

describe("install", () => {
  async function confirmed() {
    const f = await flow();
    await f.start();
    expect(f.state.value).toBe("confirm");
    return f;
  }

  it("records the pending install and asks the plugin", async () => {
    const f = await confirmed();
    await f.install();
    expect(f.state.value).toBe("installing");
    expect(h.plugin.install).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem("liftr.update.pending")!).tag).toBe("v1.2.0");
  });

  it("asks for the unknown-apps setting first, and continues when the user comes back", async () => {
    h.plugin.getInfo.mockResolvedValue({ versionCode: 1, versionName: "1.0.0", canInstall: false, debuggable: false });
    const f = await confirmed();
    await f.install();
    expect(f.state.value).toBe("needsPermission");
    expect(h.plugin.install).not.toHaveBeenCalled();

    await f.openSettings();
    expect(h.plugin.openInstallSettings).toHaveBeenCalled();

    h.plugin.getInfo.mockResolvedValue({ versionCode: 1, versionName: "1.0.0", canInstall: true, debuggable: false });
    h.appListeners.get("resume")!();
    await vi.waitFor(() => expect(h.plugin.install).toHaveBeenCalledTimes(1));
    expect(f.state.value).toBe("installing");
  });

  it("stays in needsPermission when the user comes back without allowing it", async () => {
    h.plugin.getInfo.mockResolvedValue({ versionCode: 1, versionName: "1.0.0", canInstall: false, debuggable: false });
    const f = await confirmed();
    await f.install();
    await f.openSettings();
    h.appListeners.get("resume")!();
    await Promise.resolve();
    expect(f.state.value).toBe("needsPermission");
    expect(h.plugin.install).not.toHaveBeenCalled();
  });

  it("fails with the denial message when the user denies the system dialog, and can retry", async () => {
    const f = await confirmed();
    await f.install();
    h.listeners.get("installResult")!({ status: "pending_user_action" });
    expect(f.state.value).toBe("installing");
    expect(f.systemDialog.value).toBe(true);
    h.listeners.get("installResult")!({ status: "aborted" });
    expect(f.state.value).toBe("failed");
    expect(f.errorCode.value).toBe("aborted");
    expect(f.canRetry.value).toBe(true);
    expect(localStorage.getItem("liftr.update.pending")).toBeNull();
    await f.retry();
    expect(h.plugin.install).toHaveBeenCalledTimes(2);
    expect(f.state.value).toBe("installing");
  });

  it("fails when the plugin cannot start the install", async () => {
    h.plugin.install.mockRejectedValue(rejection("install_failed"));
    const f = await confirmed();
    await f.install();
    expect(f.state.value).toBe("failed");
    expect(f.errorCode.value).toBe("install_failed");
    expect(localStorage.getItem("liftr.update.pending")).toBeNull();
  });
});

describe("an installer screen that never shows", () => {

  it("marks the install as stalled after 20 seconds and starts the pending screen on demand", async () => {
    vi.useFakeTimers();
    const f = await flow();
    await f.start();
    await f.install();
    vi.advanceTimersByTime(19_000);
    expect(f.installStalled.value).toBe(false);
    vi.advanceTimersByTime(1_500);
    expect(f.installStalled.value).toBe(true);

    h.plugin.openPendingInstaller.mockResolvedValue(undefined);
    await f.openInstaller();
    expect(h.plugin.openPendingInstaller).toHaveBeenCalledTimes(1);
    expect(f.installStalled.value).toBe(false);
    vi.advanceTimersByTime(21_000);
    expect(f.installStalled.value).toBe(true);
  });

  it("is not stalled when the system answered in time", async () => {
    vi.useFakeTimers();
    const f = await flow();
    await f.start();
    await f.install();
    h.listeners.get("installResult")!({ status: "aborted" });
    vi.advanceTimersByTime(30_000);
    expect(f.installStalled.value).toBe(false);
    expect(f.state.value).toBe("failed");
  });

  it("shows the failure when the pending screen cannot start", async () => {
    vi.useFakeTimers();
    const f = await flow();
    await f.start();
    await f.install();
    vi.advanceTimersByTime(21_000);
    h.plugin.openPendingInstaller.mockRejectedValue(rejection("no_pending"));
    await f.openInstaller();
    expect(f.state.value).toBe("failed");
  });

  it("can hide the sheet with Later while stalled", async () => {
    vi.useFakeTimers();
    const f = await flow();
    await f.start();
    await f.install();
    vi.advanceTimersByTime(21_000);
    f.later();
    expect(f.sheetOpen.value).toBe(false);
  });
});

describe("after the restart", () => {
  it("announces the applied update once and cleans up", async () => {
    localStorage.setItem("liftr.update.pending", JSON.stringify({ tag: "v1.2.0", at: Date.now() - 1000 }));
    h.plugin.getInfo.mockResolvedValue({ versionCode: 2, versionName: "1.2.0", canInstall: true, debuggable: false });
    const f = await flow();
    await f.announceApplied();
    expect(f.state.value).toBe("applied");
    expect(f.appliedVersion.value).toBe("1.2.0");
    expect(f.sheetOpen.value).toBe(true);
    expect(h.plugin.cleanup).toHaveBeenCalled();
    // Kept until the sheet is closed: a reload of the first start must not lose the message.
    expect(localStorage.getItem("liftr.update.pending")).not.toBeNull();

    f.closeSheet();
    expect(localStorage.getItem("liftr.update.pending")).toBeNull();
    expect(f.state.value).toBe("idle");
    await f.announceApplied();
    expect(f.state.value).toBe("idle");
  });

  it("announces again after a reload of the first start, until the sheet is closed", async () => {
    localStorage.setItem("liftr.update.pending", JSON.stringify({ tag: "v1.2.0", at: Date.now() - 1000 }));
    h.plugin.getInfo.mockResolvedValue({ versionCode: 2, versionName: "1.2.0", canInstall: true, debuggable: false });
    await (await flow()).announceApplied();
    vi.resetModules();
    const afterReload = await flow();
    await afterReload.announceApplied();
    expect(afterReload.state.value).toBe("applied");
  });

  it("drops an applied note that nobody closed for more than a day", async () => {
    localStorage.setItem("liftr.update.pending", JSON.stringify({ tag: "v1.2.0", at: Date.now() - 25 * 3600_000 }));
    h.plugin.getInfo.mockResolvedValue({ versionCode: 2, versionName: "1.2.0", canInstall: true, debuggable: false });
    const f = await flow();
    await f.announceApplied();
    expect(f.state.value).toBe("idle");
    expect(localStorage.getItem("liftr.update.pending")).toBeNull();
  });

  it("says nothing when the install did not happen, and forgets an old attempt", async () => {
    localStorage.setItem("liftr.update.pending", JSON.stringify({ tag: "v1.2.0", at: Date.now() - 2 * 3600_000 }));
    const f = await flow();
    await f.announceApplied();
    expect(f.state.value).toBe("idle");
    expect(localStorage.getItem("liftr.update.pending")).toBeNull();
  });

  it("keeps a recent attempt that is not applied yet", async () => {
    localStorage.setItem("liftr.update.pending", JSON.stringify({ tag: "v1.2.0", at: Date.now() - 1000 }));
    const f = await flow();
    await f.announceApplied();
    expect(f.state.value).toBe("idle");
    expect(localStorage.getItem("liftr.update.pending")).not.toBeNull();
  });

  it("does nothing without a pending install", async () => {
    const f = await flow();
    await f.announceApplied();
    expect(h.plugin.getInfo).not.toHaveBeenCalled();
  });
});


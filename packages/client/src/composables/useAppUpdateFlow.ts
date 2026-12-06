/**
 * The in-app update, step by step (Android app only; the native side is AppUpdatePlugin.java):
 *
 *   idle -> available -> downloading -> verifying -> confirm -> installing -> (app restarts) -> applied
 *                                                      |-> needsPermission -> installing
 *   any step that can go wrong -> failed (retry or close)
 *
 * Module-level state, like useAppUpdate.ts: the popup in App.vue and the card in the profile show
 * the same update. The release data (tag, address, digest) comes from useAppUpdate.ts, which asks the
 * Liftr server. Nothing here talks to GitHub: the plugin downloads and checks the file, and it checks
 * the address again itself.
 */
import { App } from "@capacitor/app";
import { computed, ref } from "vue";
import {
  AppUpdate,
  clearPending,
  errorKey,
  isSnoozed,
  readPending,
  RETRYABLE,
  snooze,
  writePending,
  type InstallStatus,
} from "../lib/appUpdate";
import { isNewerVersion, useAppUpdate } from "./useAppUpdate";
import { useThirdPartyRequests } from "./useThirdPartyRequests";

export type UpdateFlowState =
  | "idle"
  | "available"
  | "downloading"
  | "verifying"
  | "confirm"
  | "needsPermission"
  | "installing"
  | "failed"
  | "applied";

/** The "Update applied" note is dropped when it was never closed within a day. */
const APPLIED_MAX_AGE_MS = 24 * 60 * 60_000;
/** An install that has not shown up as the running version after this long did not happen. */
/** After this long without an answer of Android, the sheet offers to open the installer screen itself. */
const INSTALL_STALL_MS = 20_000;
const PENDING_MAX_AGE_MS = 60 * 60_000;

const state = ref<UpdateFlowState>("idle");
const sheetOpen = ref(false);
const progress = ref({ done: 0, total: 0 });
const errorCode = ref<string | null>(null);
/** Where a failure happened: a retry of an install does not download again. */
const failedStage = ref<"download" | "install">("download");
/** Android has shown its own confirmation dialog for this install. */
const systemDialog = ref(false);
const appliedVersion = ref<string | null>(null);
/** The install was handed to Android, which has shown nothing for a while: its screen may have been blocked. */
const installStalled = ref(false);
let stallTimer: ReturnType<typeof setTimeout> | null = null;

function clearStallTimer(): void {
  if (stallTimer) clearTimeout(stallTimer);
  stallTimer = null;
  installStalled.value = false;
}

function startStallTimer(): void {
  clearStallTimer();
  stallTimer = setTimeout(() => {
    if (state.value === "installing") installStalled.value = true;
  }, INSTALL_STALL_MS);
}

let cancelRequested = false;
let listenersInstalled = false;

function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

function fail(code: string, stage: "download" | "install"): void {
  clearStallTimer();
  errorCode.value = code;
  failedStage.value = code === "not_verified" || code === "no_file" ? "download" : stage;
  state.value = "failed";
}

function installListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;
  void AppUpdate.addListener("installResult", ({ status }: { status: InstallStatus }) => {
    if (state.value !== "installing") return;
    if (status === "pending_user_action") {
      systemDialog.value = true;
      startStallTimer();
    } else if (status !== "success") {
      clearPending();
      fail(status, "install");
    }
  });
  // The user comes back from Android's "Install unknown apps" screen.
  void App.addListener("resume", () => {
    if (state.value !== "needsPermission") return;
    void AppUpdate.getInfo().then((info) => {
      if (info.canInstall && state.value === "needsPermission") void install();
    });
  });
}

async function start(): Promise<void> {
  const { latestTag, downloadUrl, downloadDigest } = useAppUpdate();
  // With the switch off the app talks to no one about updates.
  if (!useThirdPartyRequests().updateCheckEnabled.value) return;
  errorCode.value = null;
  systemDialog.value = false;
  if (!latestTag.value || !downloadUrl.value) return fail("no_url", "download");
  // A release without a checksum is a bug of the release process (docs/guides/releasing.md): never install it.
  if (!downloadDigest.value) return fail("digest_missing", "download");

  installListeners();
  cancelRequested = false;
  const { apkSize } = useAppUpdate();
  progress.value = { done: 0, total: apkSize.value ?? 0 };
  state.value = "downloading";
  const handle = await AppUpdate.addListener("progress", (p) => (progress.value = p));
  try {
    await AppUpdate.download({ url: downloadUrl.value, tag: latestTag.value });
  } catch (err) {
    const code = codeOf(err);
    if (code === "cancelled" || cancelRequested) {
      state.value = "available";
      return;
    }
    return fail(code, "download");
  } finally {
    await handle.remove();
  }

  state.value = "verifying";
  try {
    await AppUpdate.verify({ tag: latestTag.value, digest: downloadDigest.value });
  } catch (err) {
    return fail(codeOf(err), "download");
  }
  state.value = "confirm";
}

async function cancel(): Promise<void> {
  cancelRequested = true;
  await AppUpdate.cancel();
}

async function install(): Promise<void> {
  const { latestTag } = useAppUpdate();
  installListeners();
  errorCode.value = null;
  systemDialog.value = false;
  let info;
  try {
    info = await AppUpdate.getInfo();
  } catch (err) {
    return fail(codeOf(err), "install");
  }
  if (!info.canInstall) {
    state.value = "needsPermission";
    return;
  }
  state.value = "installing";
  if (latestTag.value) writePending(latestTag.value);
  try {
    await AppUpdate.install();
    startStallTimer();
  } catch (err) {
    clearPending();
    fail(codeOf(err), "install");
  }
}

async function openSettings(): Promise<void> {
  try {
    await AppUpdate.openInstallSettings();
  } catch (err) {
    fail(codeOf(err), "install");
  }
}

/** The system screen did not come up (Android blocks that from the background): start it from the visible app. */
async function openInstaller(): Promise<void> {
  try {
    await AppUpdate.openPendingInstaller();
    startStallTimer();
  } catch (err) {
    fail(codeOf(err), "install");
  }
}

async function retry(): Promise<void> {
  if (failedStage.value === "install") await install();
  else await start();
}

/** Marks an update as available, or takes the mark back when none is. Leaves a running flow alone. */
function refreshAvailability(): void {
  const { updateAvailable } = useAppUpdate();
  if (state.value === "idle" && updateAvailable.value) state.value = "available";
  else if (state.value === "available" && !updateAvailable.value) state.value = "idle";
}

/** After the check at app start: opens the popup unless the user postponed this release. */
function offerOnLaunch(): void {
  refreshAvailability();
  const { latestTag } = useAppUpdate();
  if (state.value === "available" && latestTag.value && !isSnoozed(latestTag.value)) sheetOpen.value = true;
}

function later(): void {
  const { latestTag } = useAppUpdate();
  if (latestTag.value) snooze(latestTag.value);
  sheetOpen.value = false;
}

function openSheet(): void {
  refreshAvailability();
  sheetOpen.value = true;
}

function closeSheet(): void {
  sheetOpen.value = false;
  if (state.value === "applied") clearPending();
  // Closing the offer is the same as "Later".
  if (state.value === "available") later();
  if (state.value === "applied") state.value = "idle";
  // A failure is not kept: the next opening starts at the release again.
  else if (state.value === "failed") {
    errorCode.value = null;
    state.value = "idle";
    refreshAvailability();
  }
}

/**
 * First start after an install that this app began: says "Update applied" until the user closes
 * the sheet. The note stays stored until then, because the first start can reload once when the
 * new service worker takes over, and a note that was cleared at once would be lost by that reload.
 */
async function announceApplied(): Promise<void> {
  const pending = readPending();
  if (!pending) return;
  const info = await AppUpdate.getInfo();
  const target = pending.tag.replace(/^v/, "");
  const age = Date.now() - pending.at;
  if (info.versionName === target || isNewerVersion(info.versionName, target)) {
    if (age > APPLIED_MAX_AGE_MS) {
      clearPending();
      return;
    }
    appliedVersion.value = info.versionName;
    state.value = "applied";
    sheetOpen.value = true;
    await AppUpdate.cleanup();
  } else if (age > PENDING_MAX_AGE_MS) {
    clearPending();
  }
}

export function useAppUpdateFlow() {
  const { latestVersion, releaseNotes, apkSize } = useAppUpdate();
  const errorMessageKey = computed(() => (errorCode.value ? errorKey(errorCode.value) : null));
  const canRetry = computed(() => state.value === "failed" && !!errorCode.value && (RETRYABLE.has(errorCode.value) || failedStage.value === "install"));
  return {
    state,
    sheetOpen,
    progress,
    errorCode,
    errorMessageKey,
    canRetry,
    systemDialog,
    installStalled,
    appliedVersion,
    latestVersion,
    releaseNotes,
    apkSize,
    start,
    cancel,
    install,
    openSettings,
    openInstaller,
    retry,
    refreshAvailability,
    offerOnLaunch,
    later,
    openSheet,
    closeSheet,
    announceApplied,
  };
}

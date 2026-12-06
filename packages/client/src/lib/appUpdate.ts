/**
 * The web side of the in-app Android update: the plugin (AppUpdatePlugin.java) and the small pure
 * helpers around it. The state machine is in composables/useAppUpdateFlow.ts.
 */
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { formatDecimal } from "./format";

export interface AppUpdateInfo {
  versionCode: number;
  versionName: string;
  /** Whether Android lets this app install packages ("Install unknown apps"). */
  canInstall: boolean;
  debuggable: boolean;
}

export type InstallStatus =
  | "pending_user_action"
  | "success"
  | "aborted"
  | "blocked"
  | "conflict"
  | "incompatible"
  | "invalid"
  | "storage"
  | "failure";

export interface AppUpdateNative {
  getInfo(): Promise<AppUpdateInfo>;
  download(options: { url: string; tag: string }): Promise<{ size: number }>;
  cancel(): Promise<void>;
  verify(options: { tag: string; digest: string | null }): Promise<{ size: number }>;
  install(): Promise<void>;
  openInstallSettings(): Promise<void>;
  /** Starts the system's confirmation screen again, from the visible app. */
  openPendingInstaller(): Promise<void>;
  cleanup(): Promise<void>;
  addListener(event: "progress", listener: (p: { done: number; total: number }) => void): Promise<PluginListenerHandle>;
  addListener(event: "installResult", listener: (r: { status: InstallStatus; message?: string }) => void): Promise<PluginListenerHandle>;
}

export const AppUpdate = registerPlugin<AppUpdateNative>("AppUpdate");

const DAY_MS = 24 * 3600_000;
const SNOOZE_KEY = "liftr.update.snoozed";
const PENDING_KEY = "liftr.update.pending";

function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/** "Later": the popup stays away for this tag for one day. A newer tag shows it again. */
export function snooze(tag: string, now = Date.now()): void {
  try {
    localStorage.setItem(SNOOZE_KEY, JSON.stringify({ tag, until: now + DAY_MS }));
  } catch {
    // storage unavailable: the popup may come back at the next start
  }
}

export function isSnoozed(tag: string, now = Date.now()): boolean {
  const v = readJson(SNOOZE_KEY) as { tag?: unknown; until?: unknown } | null;
  return !!v && v.tag === tag && typeof v.until === "number" && now < v.until;
}

export interface PendingInstall {
  tag: string;
  at: number;
}

/** The install that the user started. The app reads it after the restart to say "Update applied". */
export function writePending(tag: string, at = Date.now()): void {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify({ tag, at }));
  } catch {
    // without it the app just does not announce the update
  }
}

export function readPending(): PendingInstall | null {
  const v = readJson(PENDING_KEY) as { tag?: unknown; at?: unknown } | null;
  return v && typeof v.tag === "string" && typeof v.at === "number" ? { tag: v.tag, at: v.at } : null;
}

export function clearPending(): void {
  try {
    localStorage.removeItem(PENDING_KEY);
  } catch {
    // nothing to clear
  }
}

const NOTE_LINES = 8;

/** The release notes are Markdown from GitHub. The popup shows the first lines as plain text. */
export function summarizeNotes(notes: string): string {
  return notes
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "" && !/^#{1,6}\s/.test(l.trim()))
    .slice(0, NOTE_LINES)
    .join("\n");
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${formatDecimal(bytes / (1024 * 1024), 1)} MB`;
  return `${formatDecimal(bytes / 1024, 0)} KB`;
}

const ERROR_KEYS: Record<string, string> = {
  url_rejected: "urlRejected",
  redirect_rejected: "redirectRejected",
  http: "http",
  too_large: "tooLarge",
  network: "network",
  incomplete: "incomplete",
  digest_missing: "digestMissing",
  digest_mismatch: "digestMismatch",
  invalid_apk: "invalidApk",
  package_mismatch: "packageMismatch",
  not_newer: "notNewer",
  version_mismatch: "versionMismatch",
  signature_mismatch: "signatureMismatch",
  install_not_allowed: "installNotAllowed",
  install_failed: "installFailed",
  not_verified: "installFailed",
  no_file: "installFailed",
  no_url: "noUrl",
  aborted: "aborted",
  blocked: "blocked",
  conflict: "conflict",
  incompatible: "incompatible",
  invalid: "invalid",
  storage: "storage",
  no_pending: "installFailed",
  failure: "installFailed",
};

export function errorKey(code: string | undefined): string {
  return `update.errors.${(code && ERROR_KEYS[code]) || "unknown"}`;
}

/** Codes after which the same download can simply be tried again (the partial file is kept). */
export const RETRYABLE = new Set(["network", "incomplete", "http", "not_verified", "no_file", "storage"]);

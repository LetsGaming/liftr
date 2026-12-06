import { App } from "@capacitor/app";
import { computed, ref } from "vue";
import { api, ApiError, getToken } from "../lib/api";
import { isAndroid } from "../lib/platform";
import { t } from "../i18n";
import { useThirdPartyRequests } from "./useThirdPartyRequests";

/** What GET /api/app-release returns: the server asks GitHub for this app's latest release (release.yml
 *  publishes a signed APK to a GitHub Release on every `v*.*.*` tag, see scripts/bump-version.mjs). */
interface AppRelease {
  tag: string;
  apkUrl: string | null;
  apkDigest: string | null;
}

/** Plain dotted-numeric compare ("1.2.10" > "1.2.9"): this project's own tags are always a
 *  bare X.Y.Z (bump-version.mjs), so no need for full semver (pre-release/build metadata). */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = latest.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

// Module-level (not per-call refs, same pattern as useToast.ts): App.vue's automatic
// launch-time check and ProfilePage.vue's own "Nach Updates suchen" button/display share one
// result instead of each firing its own GitHub request and possibly disagreeing.
//
// currentVersion starts pre-filled from __APP_VERSION__ (the client package's own build-time
// version, vite.config.ts) everywhere except Android, where check() overwrites it with the real
// installed version from @capacitor/app: the authoritative source there, and the only one that
// actually exists (App.getInfo() throws "not implemented" on web). Web/iOS never call check(),
// so their version needs to already be present without it.
const currentVersion = ref<string | null>(isAndroid() ? null : __APP_VERSION__);
const latestVersion = ref<string | null>(null);
const downloadUrl = ref<string | null>(null);
const downloadDigest = ref<string | null>(null);
const checking = ref(false);
const error = ref<string | null>(null);
// Set on every successful check (whether or not an update was found): the only way
// ProfilePage.vue's "Nach Updates suchen" button can show "you're current" instead of doing
// nothing visible when the check succeeds but finds no newer release.
const lastChecked = ref<Date | null>(null);

const { updateCheckEnabled } = useThirdPartyRequests();

const updateAvailable = computed(
  () => !!currentVersion.value && !!latestVersion.value && isNewerVersion(latestVersion.value, currentVersion.value),
);

/**
 * App version + (Android-only) update check. The Liftr server asks GitHub for the latest release
 * (GET /api/app-release) and the app compares it with the version it has installed, since the
 * server has no idea what APK version is installed on anyone's phone.
 * `check()` is meaningful on Android only (callers gate calling it on isAndroid(): App.vue,
 * ProfilePage.vue); web/iOS only ever read the pre-filled `currentVersion`, no update concept.
 * Downloading hands off to the device's actual default browser rather than downloading+installing
 * in-app: Android's own download manager and "tap to install" notification already do this, with
 * no new permissions, FileProvider wiring, or native code needed on our side. A plain top-level
 * navigation (not @capacitor/browser's Browser.open, which opens an in-app Chrome Custom Tab:
 * itself just another embedded WebView, the exact thing we're trying to get the download out of)
 * is what makes this work: Capacitor's own WebViewClient (Bridge.launchIntent) already fires an
 * ACTION_VIEW intent for any top-level navigation to a host outside the app's own origin, handing
 * it to the OS: which for a github.com release asset means the real system browser.
 */
/** The Android versionName from @capacitor/app, written into the shared `currentVersion` ref:
 *  shared with `check()` below (same ref) and with useServerConnection.ts's version-mismatch
 *  check, so both read "this app's own version" the exact same way instead of each resolving
 *  platform version separately. Callers must gate calling this on a native-only check themselves
 *  (App.getInfo() throws "not implemented" on web): isAndroid() (App.vue, ProfilePage.vue,
 *  since Android is the only platform this app ships an update-checkable build for) or the
 *  broader isNative() (useServerConnection.ts's checkVersionMismatch: self-hosted server version
 *  skew isn't an Android-only concern) are both valid gates; everywhere else `currentVersion` is
 *  already correct from its __APP_VERSION__ initializer above. */
export async function resolveCurrentVersion(): Promise<string> {
  const info = await App.getInfo();
  currentVersion.value = info.version;
  return info.version;
}

export function useAppUpdate() {
  async function check(): Promise<void> {
    // The switch is read here, not at the call sites, so no caller can send the request by accident.
    if (!updateCheckEnabled.value) return;
    // The server route needs a session; without one there is nothing to ask.
    if (!getToken()) return;
    checking.value = true;
    error.value = null;
    try {
      await resolveCurrentVersion();

      let release: AppRelease;
      try {
        release = await api.get<AppRelease>("/api/app-release");
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          // No release published yet: a real, distinct outcome from "server unreachable", not a
          // failure worth the generic retry-later message.
          latestVersion.value = null;
          downloadUrl.value = null;
          downloadDigest.value = null;
          lastChecked.value = new Date();
          return;
        }
        throw err;
      }

      latestVersion.value = release.tag.replace(/^v/, "");
      downloadUrl.value = release.apkUrl;
      downloadDigest.value = release.apkDigest;
      lastChecked.value = new Date();
    } catch {
      // Silent by design for the automatic on-launch check (App.vue): the server or GitHub being briefly
      // unreachable shouldn't ever surface as an error to a user who didn't ask to be told
      // anything. The manual "Nach Updates suchen" button (ProfilePage.vue) reads this same
      // `error` ref and shows it, since that check *was* explicitly requested.
      error.value = t("profile.update.checkFailed");
    } finally {
      checking.value = false;
    }
  }

  function openDownload(): void {
    if (downloadUrl.value) window.location.href = downloadUrl.value;
  }

  return { currentVersion, latestVersion, updateAvailable, downloadUrl, downloadDigest, checking, error, lastChecked, check, openDownload };
}

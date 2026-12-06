# 0016. The Android app updates itself

**Date:** 2026-12-06
**Status:** Accepted

## Context

The update card opened the release link in the system browser. On real phones that download got
stuck, both in the in-app browser view and after "Open with Brave". Users could not update. The app
is sideloaded, so no store does it for them.

## Decision

The app downloads, checks and installs the new APK itself, in one flow, with a local Capacitor plugin
(`packages/client/android/app/src/main/java/dev/liftr/app/AppUpdatePlugin.java`, web side
`packages/client/src/lib/appUpdate.ts` and `composables/useAppUpdateFlow.ts`, sheet
`components/shell/AppUpdateSheet.vue`).

```
Liftr server  GET /api/app-release  (tag, notes, apkUrl, apkDigest, apkSize; ADR 0015)
      |
 popup "Update now / Later"           (App.vue after the launch check; update card in Profile)
      |
 AppUpdate.download  ---- https ---->  github.com  -- 302 -->  release-assets.githubusercontent.com
      |   progress events, cancel, Range resume, file in cache/update/
 AppUpdate.verify    SHA-256 == digest of the release, package id, versionCode higher,
      |              signing certificates equal to the installed app
 "Install?" screen   (what Android will ask, that the app restarts)
      |
 AppUpdate.install   PackageInstaller session; the bytes are hashed again while they are copied
      |              needs "Install unknown apps" for Liftr (deep link, continues on return)
 Android installs    may ask once more (see below)
      |
 process replaced -> UpdateReplacedReceiver (MY_PACKAGE_REPLACED): tries to open the app, posts
      |              the notification "Liftr updated"
 first start         "Update applied: v<new>" (kept until closed), new web code at once
```

### What the plugin enforces, in Java

The web view only passes the address and the digest. A compromised web view must not be able to make
the app fetch or install another file, so the plugin checks again:

- **Address.** `https://github.com/LetsGaming/liftr/releases/download/v<X.Y.Z>/liftr-<X.Y.Z>.apk`
  exactly. No user info, no port, no query, no fragment, no `..`, no encoded characters. The name is
  what `release.yml` uploads (`liftr-<version>.apk`).
- **Redirects.** Followed by hand, at most 5, each one checked: `https` and the host
  `release-assets.githubusercontent.com` (any path, GitHub signs the query, at most 4096 characters),
  or the asset path on `github.com` (no query, at most 2048). Anything else stops the download. The
  real answer of github.com for `liftr-1.10.0.apk` was read with one `curl -sI` on 2026-12-06: a
  `302` to `release-assets.githubusercontent.com/github-production-release-asset/<id>/<uuid>` with a
  941 character query (`sp sv sr spr se rscd rsct skoid sktid skt ske sks skv sig jwt` and two
  `response-content-*` parameters; `%3A %2F %3B %3D %20` and one `+`, valid for one hour). The
  redacted shape is the fixture of `UpdateRulesTest`. `java.net.URI` accepts it unchanged, so the
  parser needed no wider form.
- **Digest.** `sha256:<64 hex>` from the release. The file is hashed after the download. A mismatch
  deletes the file. A release without a digest is refused before any byte is downloaded: it is a bug
  of the release process (see `docs/guides/releasing.md`).
- **Package.** `PackageManager.getPackageArchiveInfo` with `GET_SIGNING_CERTIFICATES`: the package
  name must be this app's, the version code higher, the version name equal to the tag, and the set of
  signing certificates (SHA-256 of each) equal to the installed app's. Before Android 9 the
  deprecated `GET_SIGNATURES` is used.
- **Install.** `install()` runs only for a file that passed `verify()`, hashes the bytes again while
  it writes them into the session, and abandons the session on a difference.
- **Files.** In the app's cache folder (`cache/update/`), named from the validated tag. A partial file
  (`.part`) is kept for a resume, for at most a day. Files older than a day are deleted at every
  start. At the first start of a new version code, all of them are deleted. Cancel deletes the
  partial file.
- **No logging** of the address, and no cookies, tokens or credentials in the request.

### What the digest does and does not protect

The digest comes from GitHub through the user's own Liftr server, over the server's `https`
address. It protects against a damaged or truncated download and against a CDN that serves another
file than the release. It does **not** protect against a compromised Liftr server or a compromised
GitHub account: either could name another APK together with its digest. The protection that holds in
that case is Android's own rule, which the plugin also checks before it asks: an update installs only
when the signing key and the package name match the installed app and the version code is higher.
Only the holder of the release keystore can make such a file. This is why the signer check stays.

A key rotation (a release signed with a new key, with or without a lineage) fails the signer
comparison on purpose. The sheet then says so, and the person has to install the new APK by hand.

### Android facts that this relies on

Sources: Android developer documentation, fetched on 2026-12-06 unless noted.

- `PackageInstaller.SessionParams.setRequireUserAction` (reference page): with
  `REQUEST_INSTALL_PACKAGES` the default is "user action required". Android installs an update
  without a question only when `USER_ACTION_NOT_REQUIRED` is set, the app declares
  `UPDATE_PACKAGES_WITHOUT_USER_ACTION`, the app being installed targets a recent enough API
  (API 34 or higher on Android 16, per the page; Liftr targets 36) and the installer is the installer of
  record, the update owner, or the app updates itself. The page says: be ready for
  `STATUS_PENDING_USER_ACTION`. The plugin asks for no question and handles both.
- Background activity starts (guide "Restrictions on starting activities from the background"): an app that has no
  visible window may not start an activity, since Android 10. The list of exceptions (visible window,
  input method, a system-sent `PendingIntent`, `SYSTEM_ALERT_WINDOW` and a few more) has no broadcast
  receiver.
- `REQUEST_INSTALL_PACKAGES` and `PackageManager.canRequestPackageInstalls()`,
  `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`: the reference pages for these were cut off in the
  fetch, so this part rests on training data and on the emulator run below. The permission is needed
  for the app to install packages, and the user must allow the source once in "Install unknown apps".
- `Intent.ACTION_MY_PACKAGE_REPLACED`: only the one-line description was read ("A new version of your
  application has been installed over an existing one"). A manifest receiver gets it.
- A `PackageInstaller` session needs no `FileProvider`: the plugin streams the file into the session.
  The provider paths from task 3.5 stay narrow (`cache/shared/` only).

### Relaunch, proven on an API 36 emulator

(x86_64, `google_apis`, debug build, `android-dev-up.mjs --headless --grant-permissions --bundled`.)

- Android kills the old process during the install. Nothing starts the app again by itself.
- `UpdateReplacedReceiver` runs about 1 second after the install (about 1.5 s with the dialog). Its
  `startActivity` call returns normally, but Android refuses it: logcat shows
  `Background activity launch blocked!` with `callingUidProcState: RECEIVER`, and the launcher stays
  on top. This matches the documented rules above. So the receiver also posts the notification
  "Liftr updated, tap to open" (channel `app_update`, text in the device language because the
  receiver has no web view). It is removed at the next start of the app. The notification was shown
  on the emulator, where notifications are allowed (`--grant-permissions`). On a phone where the user
  denied notifications, nothing shows and the person has to open the app. The install screen says
  both.
- With `USER_ACTION_NOT_REQUIRED` and `UPDATE_PACKAGES_WITHOUT_USER_ACTION` the emulator installed the
  self-update **without any system dialog** (a self-update, which the page lists as allowed). A
  build with `USER_ACTION_REQUIRED` showed "Do you want to update this app?" with Cancel and Update.
  "Cancel" gave `STATUS_FAILURE_ABORTED`, shown as "The installation was declined or cancelled" with
  "Try again", and "Update" installed it.
- A phone with another Android version or a vendor installer can behave differently: it can ask, it
  can block with a device policy, or it can close the app in another way. The code handles
  `STATUS_PENDING_USER_ACTION` (starts the system dialog from the receiver while the app is visible)
  and every failure status.

### The first start after an update

Chromium keeps service worker registrations and caches in the web view's data folder, and the APK
update does not touch it. The old service worker then answers the first start with the precached
shell of the previous version, so the new web files in the APK never load. On the emulator, a build
that did not clear it showed the old version on the first start after `adb install -r`, and the new
one only at the second start.

`UpdateState.onStart` runs in `MainActivity.onCreate` before `super.onCreate`, so before the web view
exists. When the stored version code differs from the running one, it deletes
`app_webview/Default/Service Worker`. A JavaScript purge cannot do this job: the new JavaScript is
the code that the old service worker keeps from loading. The service worker stays registered
afterwards, as before, so the image cache keeps working and the web (PWA) behavior is unchanged.
The new service worker installs at that first start and can reload the page once. The "Update
applied" note is therefore kept until the user closes it.

### Dev-only release override

`LIFTR_DEV_RELEASE_FILE` names a JSON file in the shape of the `GET /api/app-release` answer. The
server then serves that file instead of asking GitHub. It fails closed: it is honoured only when `NODE_ENV` is exactly
`development` or `test` (the Dockerfile and the compose file set `production`) and the variable is set; tests cover both
(`tests/server/routes/externalProxy.test.ts`). It adds nothing for a client: the relay's answer was
always untrusted data, and the plugin checks it again. A debuggable build of the app additionally
accepts `http://localhost:<port>/liftr-X.Y.Z.apk` (the emulator reaches the host through
`adb reverse`), and `AppUpdateInfo.debuggable` tells the web side. A release build is not debuggable,
so the same code path is dead there.

## Alternatives rejected

- **`ACTION_VIEW` on the file with a `FileProvider` URI.** Works, but it needs a provider path for the
  downloaded file (widening what task 3.5 narrowed) and gives no result back. The session API has a
  result and needs no provider.
- **The system `DownloadManager`.** Its UI and notification are the thing that got stuck for the user,
  and it cannot check the file before the install step.
- **A JavaScript service-worker purge** (unregister at the first start of a new version code). It
  cannot run when the old worker serves the old JavaScript.
- **Not registering the service worker in the Android build.** The same `dist` is used for the web
  and for the APK, and the worker's image cache helps offline use in the APK. Clearing its storage at
  a version change fixes the cause.
- **Installing a file without a digest after asking the user.** A release without a digest is a
  defect of the release, so the app refuses. A person cannot judge the file.

## Consequences

- Updating the app needs the maintainer's release APK to be signed and to carry a digest (GitHub adds
  `sha256:` to every release asset). An unsigned APK cannot be installed.
- The first update asks the user to allow "Install unknown apps" for Liftr. This is a normal
  Android step, and the permission `REQUEST_INSTALL_PACKAGES` shows in the app's permission list.
  The app is sideloaded, so no store policy applies.
- We maintain about 900 lines of Java and follow the installer rules of Android. Only tests on real
  phones show vendor installers and battery managers; an emulator cannot.

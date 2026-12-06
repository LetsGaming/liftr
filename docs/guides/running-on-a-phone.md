# Running Liftr on a phone

There are two ways to get Liftr onto a phone: install it as a PWA straight from the browser (no
build step, works today), or install a native APK built by CI from a tagged release.

## First: HTTPS

Both ways need your server behind HTTPS, with a certificate from a public certificate authority. See
the [reverse proxy example](../operations/docker-deployment.md#behind-a-reverse-proxy). A browser
installs the app and works offline only over HTTPS. The Android app connects only over HTTPS.

## Option 1: Install as a PWA (recommended for most people)

Liftr is an installable, offline-first Progressive Web App (see the root
[`README.md`](../../README.md)). Open your self-hosted instance's URL in your phone's browser and
use **"Add to Home Screen"** (Safari on iOS, Chrome/most browsers on Android). It installs like a
native app icon, runs standalone (no browser chrome), and keeps working offline: the service
worker caches the app shell and exercise catalog/images, and queues logged sets locally until
you're back online.

This requires no signing, no sideloading permission changes, and nothing to rebuild: it's just
your running Liftr instance, installed. Use this unless you specifically want a distributable APK
file (e.g. to hand to someone else, or you prefer a "real" installed app over a home-screen
shortcut).

## Option 2: Install the APK from a GitHub Release

Liftr also ships as a Capacitor-wrapped native Android app, built and signed automatically by
[`.github/workflows/release.yml`](../../.github/workflows/release.yml):

1. A maintainer pushes a tag matching `vX.Y.Z` (e.g. `v1.4.0`).
2. GitHub Actions builds the client, syncs it into the Android project (`cap sync android`), and
   runs `./gradlew assembleRelease` to produce a signed APK.
3. The APK is attached directly to the resulting GitHub Release.

To install it:

1. Go to the repo's **Releases** page and download the `.apk` asset from the release you want.
2. On your Android phone, enable **"Install from unknown sources"** for the app you're installing
   through (Settings → Apps → Special access → Install unknown apps; the exact path varies by
   Android version/OEM), since this isn't coming from the Play Store.
3. Open the downloaded APK and install it.
4. On first launch, enter your self-hosted server's address on the one-time server-URL screen
   (`ServerGate`) before you can log in: unlike the PWA, a native build has no server address
   baked in at build time, so it has to be told where to find your instance. Enter the `https://`
   address of your reverse proxy. The app does not accept an `http://` address (except
   `localhost` and `127.0.0.1`, which mean the phone itself).

Because every release is signed with the same keystore, installing a newer release's APK later
will upgrade in place rather than requiring an uninstall, as long as that keystore hasn't
changed (see the signing guide below).

### Moving from an `http://` address

- **Android app**: after the update, an app with a saved `http://` address asks for the `https://`
  address and stays on that screen until HTTPS works. Offline data is kept, and entries that were not
  sent stay on the phone. Log in, open **Unsent changes** in your
  profile and send them to the new address. The next Health Connect check can import a watch workout
  again that you deleted.
- **Web app**: a browser keeps data separately for each address. Before you switch, open the old
  `http://` address with a connection and send everything under **Unsent changes**. The `https://`
  address cannot see it.

The Android app asks Android to leave its data out of backups and out of the copy to a new phone.
On a new phone, log in again, and send unsent entries from the old one first.

### Live runs with the screen off

The installed app keeps recording a live run while the screen is off. Allow the precise location.
It shows a notification while it records. On Android 13 and newer, allow notifications when the
first run asks for it; without them the recording works, but you see no notification. Logging out
stops a recording. The run stays on the phone and the app offers it after your next login. Some phone makers stop background work to save the
battery: if a recording has gaps or stops, set the battery use of Liftr to unrestricted in the
system settings. The installed web app (option 1) records only while its screen is on.

### Checking for updates (Android only)

The installed Android app asks your Liftr server for the latest release (`GET /api/app-release`),
both automatically on every launch and on demand via the **"Nach Updates suchen"** (Check for
updates) button in the profile screen. The server asks GitHub's API at most every 3 hours and
shares the answer, so GitHub sees your server and not your phone. You can switch the check off in
the profile (**"Nach App-Updates suchen"**). With the switch off, the phone sends no update request.

If a newer release is found, a popup shows the version, the notes and the size. **"Jetzt aktualisieren"**
(Update now) does everything in the app:

1. The app downloads the file with a progress bar. **"Abbrechen"** (Cancel) stops it and deletes
   the partial file. After a lost connection, **"Erneut versuchen"** (Try again) continues where the
   download stopped.
2. The app checks the file: its SHA-256 against the release, its package name, a higher version, and
   that it is signed with the same key as your installed app. If one of these fails, the file is
   deleted and the popup says why. A release without a checksum is refused.
3. The popup asks whether to install. The first time, Android has to allow Liftr to install apps
   (setting "Install unknown apps"): the popup opens that screen, and the install goes on when you
   come back.
4. Android installs the update. It may ask once more, and on some versions it does not ask. Liftr
   restarts. Android does not let an app open itself from the background, so Liftr posts a
   notification "Liftr updated": tap it. If notifications are off for Liftr, open the app yourself.
   If Android's dialog does not appear after about 20 seconds, the popup offers "Installer öffnen"
   (Open installer).
5. The first start shows "Update applied" and runs the new version at once.

**"Später"** (Later) or closing the popup hides it for that release for a day. The Profile page keeps
the update card. The download goes straight from your phone to `github.com`
(see [the outbound table](../SECURITY.md#outbound-requests)). If the in-app update cannot finish, you
can still download the APK from the release page and install it by hand (Option 2).

### Before this produces a properly-signed APK

The workflow will still build and attach an APK even without a keystore configured, but it'll be
**unsigned**, which most Android devices refuse to install. A maintainer needs to do a one-time
keystore setup first (generate a release keystore, add it as GitHub Actions secrets). That process
is documented in full in
[`docs/operations/android-release-signing.md`](../operations/android-release-signing.md). Follow
that guide before cutting the first real release; this page won't duplicate its steps.

# 0014. Own Android foreground service for live-run recording

**Date:** 2026-12-05
**Status:** Accepted

## Context

A live run lived only in the web view's memory. Android pauses the web view while the screen is off,
so a locked phone stopped the recording, and a killed app lost the run. Liftr is sideloaded and must
also work without Google Play services.

## Decision

The app carries its own recorder: a foreground service of type `location`
(`RunRecorderService.java`) with a local Capacitor plugin (`RunRecorderPlugin.java`).

- It reads the platform `LocationManager` GPS provider about once a second and holds a partial wake
  lock only while it records.
- Each fix is appended to a file with an increasing id (`FixLog.java`), in the app's no-backup
  directory. That file is the source of truth. The web app reads it with `readAfter(session, id)`;
  the `fix` event is only a hint to read.
- The recorder knows nothing about pauses. The web app stores the pause times and drops the fixes
  that fall into one. Fix times are on the device clock for this reason.
- GPS and the wake lock stay on during a pause. The first fix after a resume is then there at once,
  instead of after a new GPS lock. The recording also does not depend on the web view to start it
  again, and a pause that was stored wrongly cannot lose fixes. The price is battery use while
  paused.
- A recording ends by itself after 24 hours, the longest run that the server takes. It also ends
  when the session ends (logout, expiry, another server, account deletion). The file and the stored
  run stay, except for a deleted account.
- A recording is never taken over: while one session records, a start for another one fails.
- The service reports a switched-off GPS and a failed write to the notification and to the app.
- The file stays until the server has the run or the user discards it. The upload carries one
  `clientId` per run, so a retry cannot store it twice.
- The permissions are `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_LOCATION` and `WAKE_LOCK`. The app
  does not request `ACCESS_BACKGROUND_LOCATION`: the service starts only from the visible app. It is
  not sticky, because Android refuses to restart a location service from the background. The app
  offers to take up the run instead.
  The first live run also asks for the notification permission; recording works without it.

A browser cannot record with the screen off. It keeps the screen awake where it can, and stores each
fix in IndexedDB so that a reload loses nothing.

## Alternatives rejected

- A third-party background-geolocation plugin. The free ones either need Google services or keep no
  buffer, others are paid, and the closest candidate (`@capgo/background-geolocation` with its
  location log) was effectively frozen for this Capacitor version.
- A wake lock alone. It does not stop Android from pausing the web view.

## Consequences

We maintain a few hundred lines of Java and follow Android's foreground-service rules ourselves.
Some vendors stop background work despite a foreground service. Only tests on real phones can show
that; an emulator cannot.

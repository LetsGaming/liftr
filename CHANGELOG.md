# Changelog

All notable changes to this project are documented in this file. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this project follows
[Semantic Versioning](https://semver.org/): `scripts/bump-version.mjs` enforces a strict
`MAJOR.MINOR.PATCH` version everywhere (root and per-package `package.json`, the release tag,
and this file's own version headings); see `.github/workflows/release.yml` for how a release is
cut.

## [Unreleased]

### Added

- The Android app can now update itself: a popup offers a new release with its notes and size, then the app downloads it with a progress bar and a cancel button, checks the checksum and that the file is signed with the same key as the installed app, asks you once, and hands it to Android to install (Android may ask once more). Liftr restarts, by itself only if Android allows it and otherwise through a notification, and says "Update applied". "Later" hides the popup for that release for a day, and Profile keeps an update card. The first update asks Android to allow Liftr to install apps (the setting "Install unknown apps"). Nothing is installed without a checksum from the release. The download comes straight from GitHub to your phone and only after you tap "Update now".
- You can now take back a logged set and correct it: the newest set of a workout has an Undo button, and the sets above it have Edit. The set goes back into the weight and reps fields with its values, and it is removed on the server too, with the rank, records and rank-ups it caused. Undo also works offline and ends the rest timer of that set. Update the server before the apps: an older server leaves the set in place until it is updated.
- You can now switch off the requests that go to third parties: map tiles and, on Android, the check for app updates, in Profile under Konto & App. Each switch applies to the device, works offline and takes effect at once, and with tiles off a map shows the route on a plain background. The README and the security notes now list every outbound request and what the other side learns.
- Diagnostics now shows the owner which catalog data was missing at the last server start, for example strength standards, running standards, exercise photos or muscle diagrams, so a half-seeded install no longer looks healthy. It also shows whether the catalog update and the one-time recalculation of ranks are done. Members do not see it.
- An update of the server now also brings new and changed exercises and strength standards to an existing install, once for each new catalog version. Your workouts, records and custom exercises stay as they are, and a custom exercise with the same short name as a new catalog exercise keeps its place. No exercise is removed. Stored ranks are recalculated once by the update that carries the rule fixes, after the catalog update has worked. If the update of the catalog fails, the server starts with the old one and tries again at the next start. A server start now downloads only the missing exercise photos and stops after a time limit, and the next start continues.
- The Android app now keeps recording a live run while the screen is off. It needs your precise location. Your first live run asks to allow notifications, so that you can see that it records. Logging out stops a recording and keeps the run. Some phones still stop background apps to save the battery, so set the battery use of Liftr to unrestricted if a recording has gaps.
- A live run that is not saved yet now survives a restart of the app, and Liftr offers to continue or save it. The web app keeps the screen on while it records, where the browser allows it.

### Changed

- Deleting a set, a run or a custom exercise is now faster on a large history, and looking up your bodyweight for a day is quicker. The database gets four new indexes on the next start, and a backup is saved first.
- A custom exercise now has limits: a name of at most 80 characters, at most 30 muscle tags, and 200 custom exercises for each person. A muscle tag that does not exist is refused. Custom exercises are shared with everyone on your server, so keep private data out of their names. The route suggestions also refuse more than 30 muscle names.
- A weight that you type is now kept as you typed it and no longer jumps to the next plate step, so 82.5 stays 82.5 and 12 stays 12. The plus and minus buttons still step by 1.25 kg. A decimal comma and a decimal point both work, in every language.
- A workout now starts at once, also on a slow or broken connection, and fills in the weights from your last session when they arrive. The app also loads less code at start.
- Map tiles and the update check now go through your Liftr server, so the map providers and GitHub see the address of your server and not your phone. The server keeps tiles in a cache on its data volume (500 MB by default, `LIFTR_TILE_CACHE_MB`) and asks the providers with a User-Agent that names an optional contact (`LIFTR_OPERATOR_CONTACT`, set it to your e-mail address or site). Maps now need a connection to your server: the app no longer stores tiles on the device, and it deletes the ones that older versions stored.
- The satellite view now shows imagery from the official state services in all of Germany (sharper than before in most states, from zoom 15) and a 10 m satellite overview elsewhere and when zoomed out, because Esri's terms do not allow the old use. Baden-Württemberg and Sachsen-Anhalt show the overview for now, because their services did not work when this was checked. The street-name overlay is gone. The map credit names the source of the imagery on screen.
- A map with tiles switched off now says so in a small note. The two switches in Profile apply to the device and to every account on it.
- The Android app no longer lets its WebView check the addresses it opens with Google Safe Browsing, and it opts out of the WebView diagnostic upload. The README and the security notes now list this and browser location services too.
- The FIT import now uses a different parser (fit-file-parser, MIT licence), because the licence of the Garmin SDK does not allow it in an AGPL-3.0 project. Files that imported before must still import, and runs with compressed timestamps now import too. If a FIT file no longer imports, please report it.
- The download in the profile is now called "Export" instead of "Backup", because Liftr cannot restore from it, and the ZIP file now holds all of your training data: the GPS track of each run as a GPX file, routines, planned routes, settings, custom exercises, ranks and records, next to your workouts, sets, runs and body weight, with a README inside that describes every file. It never holds your password, login sessions, invite codes or any other person's data. The ZIP is compressed and streams from the server, so a long history exports without filling the memory of the server. One export runs at a time for each account, with at most three a minute, and a failed export now shows a clear message in your language. In the CSV files, a cell that starts with a tab or a line break is also protected against spreadsheet formulas, and negative numbers stay plain. There is still no import, so keep a server backup too.
- The first start after this update recalculates your ranks, records and consistency bonus XP once from your logged history, so some numbers change and some go down. Ranks and records that the old rules gave without a real basis go, for example a false top rank for glute bridge or inverted row, and a rank or record from a run shorter than 1287 m. The consistency bonus of a finished workout changes only when its stored value cannot come from your own streak, which fixes values from the old streak rule, so your XP total can change in both directions. A workout that has no stored consistency bonus keeps none. The server saves a copy of the database first in the backups folder as `liftr-before-recalculation-<timestamp>.db`, never blocks the start, waits for a successful catalog update, and tries again at the next start if anything fails. Your workouts, runs, distances, durations and variety bonus stay as they are, and `recompute.js` now runs the same recalculation.
- A run now ranks only from 80 percent of a mile (1287 m), so a short sprint can no longer take a high mile rank. A shorter run still earns XP and stays in your history, and it makes no rank and no record. Runs that you saved before lose their rank and records in the one-time recalculation after the update.
- Your XP total now counts finished workouts only, like the history. A watch run whose GPS track holds under a tenth of the distance that the watch reports now uses the watch's distance and time.
- XP now adds up: the XP of a workout in the history, on the finish screen and in your total is the same number, and every figure is a whole number. The finish screen no longer shows long decimals like 450.98373876248843 XP. A rank target of 6.5 reps now shows as 7 reps.
- The streak now allows a number of rest days in each week from Monday to Sunday, namely 7 minus your workouts per week, or 4 if you have not set that. One more rest day in a week ends the streak, and today does not count until it is over. The number of your current streak can change with this update, and also when you change your workouts per week, because the new number applies to your whole history.
- Breaking: Liftr now requires HTTPS, so set it up for your server before you update, because the Android app no longer connects to an `http://` address and the web app warns on one. The deployment guide has a reverse proxy example. The certificate must come from a public certificate authority, so a self-signed one does not work in the Android app. An app with a saved `http://` address asks for the `https://` address after the update and stays on that screen until HTTPS works. Its offline data is kept, and entries that were not sent stay on the phone: log in and send them under "Unsent changes" in your profile. The next Health Connect check can then import a watch workout again that you deleted. In a browser, the `https://` address cannot see what the `http://` address has not sent yet, so send it before you switch.
- The Android app now asks Android to leave its data out of backups and out of the copy to a new phone, so on a new phone you log in again, and unsent entries stay on the old one.
- A live run now shows that it waits for an accurate GPS signal, and the Android app records a position about every second instead of about every 10 seconds.

- Offline, the web app no longer shows the details of a single workout, run or planned route, older history pages or your account data. Routines, ranks, records, settings, the latest history and the other overview lists still show what this device loaded last, and now also in the Android app. Open each screen once with a connection after this update, because the update removes the old stored data.
- The server image now runs on Node 26, the current long-term support release, and running Liftr from source needs Node 22.22.2 or newer. Docker users only need to update as usual.
- Before you update, keep free disk space of at least twice the size of the database plus room for the new automatic copy, because the first start rewrites most of your data tables. From now on, Liftr saves a copy of the database in a `backups` folder next to it before an update changes the database, and keeps the last 3 copies. These copies contain password hashes. If a copy cannot be saved, or the update fails while the copy takes up space, Liftr logs a warning and updates without a copy, so keep your own backup too.
- Breaking: Docker Compose now publishes Liftr to the server machine only, so phones, other computers and a proxy on another machine cannot connect until you set `LIFTR_HOST_BIND`. Set it to `0.0.0.0` in `.env` to allow them again. Phones need the HTTPS address of a proxy, see the entry on HTTPS.
- First-time setup now asks for a setup code from `docker compose logs liftr`, so update the app on your phone before you set up a new server with it. The log shows the code until the owner password is set.
- A GPX or FIT import is now limited to 10 MiB and 100000 track points, instead of a file size of 20 MiB. A very detailed GPX export can reach the size limit after several hours of activity, so export such an activity as FIT, which is much smaller. This also applies to a run that you record live in the app.
- One client address now gets at most 60 login tries in 15 minutes, so behind a reverse proxy set `LIFTR_TRUST_PROXY` to the proxy's address, or the whole household shares these tries. With it, each person is counted on their own.

### Removed

- The unused routes `POST /api/workouts` and `PATCH /api/workouts/:id` are removed and now answer 404. No app version called them. A workout is started and finished only through the sync, so ranks, records and XP always follow the same finish.
- Runs that an earlier version saved without their GPS track are deleted when the server starts, so import those files or watch workouts again. The server first saves a backup in a `backups` folder next to the database and logs one line for each deleted run. Manual runs and watch workouts without a route stay. For a watch workout of the last 90 days, use the recheck buttons on the Diagnostics page in the app. A failed watch workout with a route but without altitude and heart rate stays without its track, so delete it on its run page before a recheck can import it again.

### Fixed

- After an update of the Android app, the first start showed the old version of the screens. The app now clears the stored web code of the previous version when its version changes, so the new screens load at once.
- A run file upload and the data export no longer wait forever when the server stops answering: they now give up after a few minutes with an error, and you can try again. A run that was not saved can be saved again.
- An invite code can now be used only once, also after the member who used it was removed. Before, removing that member made the code valid again. Codes that a removed member used earlier still look unused, but every code expires within 24 hours, so nothing needs to be done. A routine of another user can no longer be attached to your workout: a queued workout that names such a routine now starts without a routine and keeps its sets, and the history shows no routine name for it. A direct call to start a workout with such a routine answers not found.
- The runs list of the server now pages on request (`limit` and `cursor`), so runs older than the newest 50 can be reached, and the app loads the next page when asked. Older apps keep reading the newest 50 as before.
- Adding a custom exercise with a name that is already taken now shows "An exercise with that name already exists" instead of a general save error, also when a catalog exercise has that name. The server answers 409 and no longer fails with an internal error.
- Creating a custom exercise now returns the same fields as the exercise list, so a new exercise shows its muscles and photo state at once.
- Numbers, dates and the sort order of exercise names now follow the language you chose, also on the share card. English uses a comma between thousands and German uses a point. The map button and the labels of the run replay were German only and are now translated.
- Clearing the weight or reps field no longer sets it to 0: an empty field keeps the old value.
- Importing the same GPX or FIT file again no longer creates a second run: the app now says that the file was already imported and keeps the first run. The check works on the content of the file, so a renamed copy counts as the same file, and every person on the server keeps their own run. Runs that you imported before this update have no file mark, so importing their file once more still adds one run, and after that it is recognized.
- A routine save that fails no longer wipes the exercises of that routine. The server now checks every exercise first, answers an unknown exercise or another person's custom exercise with a clear error, and changes the routine and its exercises, or a mesocycle and its replacement, all or nothing.
- A GPS track with a point only every 15 seconds no longer loses its distance. Before, a gap of more than 10 seconds was cut out of the run, so such a recording was stored short or with 0 m. Now a gap of up to 2 minutes at running speed counts as movement, while a longer gap, or a gap in which you stood still, is cut out. Runs that you saved before keep their old distance, because the one-time recalculation after the update does not change stored distances or durations.
- A current rank now really goes down when you have not trained that exercise or run distance for more than three weeks, and the next sessions climb back to your peak step by step. This applies as soon as you update, so ranks that you left alone for a while can show lower than before. It never goes below the bottom of your peak's tier, so your XP does not change through it, and your peak stays. The overall ranks use the lowered values. Offline, you see the ranks as of the last time they were loaded.
- Deleting a workout or a GPS run now also removes the records, rank-ups and ranks that only it supported, so a wrong entry can be undone. The rank is then worked out again from what is left, which can lower it, and an exercise without any history loses its rank. The XP and bonuses of the deleted workout go with it, and the bonuses of your other workouts stay. Records that are already wrong are only corrected for an exercise or run distance when you delete something in it.
- A set or run that was judged implausible no longer becomes a record or lifts your peak rank after a later normal session.
- Glute bridges and inverted rows are now ranked by repetitions, so a normal set no longer gives the top rank or cuts the XP of the whole workout. An existing server gets the new thresholds at the first start after the update, and the one-time recalculation of ranks, records and bonus XP then corrects the ranks that are already stored.
- A streak no longer breaks on a normal training plan such as Monday, Wednesday and Friday, and workouts and runs now count for the day on your phone instead of the day in UTC. This also applies to imported files, watch workouts, the date of a new bodyweight entry, the preset date of a manual run and the week strip after a workout. Activity that is already stored keeps its date, and XP that you already earned does not change.
- In the Android app, the end of a rest now sends a notification with a locked phone, and sharing a workout image, exporting your data and exporting unsent changes now open the share sheet. The countdown also keeps running when you leave the workout screen or restart the app, and the last set of a workout no longer starts a rest. Android 14 and newer can report the end of a rest late (in our test 68 seconds on a 90 second rest, and longer when the phone saves battery) until you tap "Allow exact alerts" below a running rest and turn it on. Rest alerts no longer open the Android settings by themselves. Logging out, an ended login or another server removes the shared files and the rest alert, and finishing or discarding a workout also clears a shown rest notification.
- Security: the web app no longer shows old data, or the data of another person who used the same browser. New exercises, sets and settings now appear at once, and an ended login now leads to the login screen. The app asks the server first and uses data stored on the device, separately for each account, only when the server cannot be reached or does not answer for 5 seconds. A change you save removes the stored data that it makes outdated. Logging out or an ended login removes these copies, and the server now tells browsers and proxies not to store its data.
- After a server update, an open tab no longer ignores taps on screens that it can no longer load, and reloads once instead.
- A server database from the first releases no longer makes the server stop at every start. This applies to databases created before version 1.3.0: the server first saves a copy in a `backups` folder next to the database and then upgrades it without removing any entries. A login from those versions now ends 90 days after you signed in, and one that had no expiry date also ends 30 days after its last use.
- Long GPS activities of more than about an hour of recording now save completely, instead of failing and leaving a run without its track. This also applies to long planned routes.
- A long watch workout is no longer rejected as too large.
- Security: many logins at the same time could run the server out of memory. It now checks only two passwords at once and asks further requests to retry.
- Security: ten wrong passwords from one place no longer lock the same user out everywhere.
- Security: only one person can claim a new server, also if two try at the same moment.
- Security: a run with an impossible value could freeze the whole server, also again after every restart. The server now rejects such a run from Health Connect, and at startup it corrects impossible values that are already stored, after it saves a backup in a `backups` folder next to the database.
- A run with a broken altitude, heart rate or pace value no longer stops the run list from loading, and a watch workout with such a value is now imported without it.
- A run shorter than 1 m is now rejected.
- Security: a crafted GPX or FIT file could keep the server from answering for many seconds. The server now reads each file in a separate process and gives up on one that needs too much memory or time.
- A failed file import or live run now says why, for example that the file is too large.
- A live run is no longer lost when it cannot be saved, for example offline: it stays until you save or discard it, closing the screen asks first, and a retry cannot save it twice.
- A saved live run now has the name of its planned route and is linked to it, instead of a random code as its name.
- Logging out now also warns when a live run is not saved yet, deleting your account removes it, and a run recorded under an old server address is listed under "Unsent changes".
- Finishing a live run without any recorded position now says so instead of closing the screen, and closing the screen while GPS starts no longer leaves it running.
- A GPX or FIT file that is slightly too large is no longer saved as a shortened run.
- A request that the server refuses, such as a malformed address or an upload that is too large, is no longer answered and recorded as a server error. Such requests can no longer push real errors out of the Diagnostics page.
- A FIT file with a broken position value in some records is now imported without those records.
- Starting a routine or a Quick Start no longer replaces a workout that is still running. Liftr opens the running workout instead and offers to resume, end or discard it.
- The Android back button now closes the open dialog or menu first, then goes to the previous page, and on the first page it moves Liftr to the background. It never discards a live run or an unsaved route or routine without asking.
- Keyboard and screen reader users no longer reach the hidden side of a rank card.
- A watch workout whose upload fails is now tried again at the next Health Connect check, and the first check after this update can import a watch workout again that you deleted in the last 7 days. Each check also looks 7 days further back, so a workout that your watch adds late is found too. A workout that the server rejects as invalid or too large now shows as skipped with the reason on the Diagnostics page, and only the recheck buttons there send it again. A route upload on a slow connection now gets 3 minutes instead of 20 seconds, and importing a long workout with heart rate no longer freezes the app.
- The routine and route lists now show a loading state while they load and an error with a retry button when loading fails, instead of the "you have no routines" message. Your saved routes load again on the next visit after a failed load.
- A failed save or delete now shows a message instead of failing silently: profile, routines, routes, workouts and runs. Messages now also show above open dialogs. "Skip" in the setup guide now closes it when you are offline, and the guide does not come back on this device. Liftr saves the skip on the server when it can reach it again.
- A custom exercise now shows its name instead of its internal id in the add-exercise search during a workout, on the finish screen and in the next-rank tile on the overview.
- The weekly volume bars and the workout count on the overview now count all of your workouts of the last eight weeks, not only the 20 newest history entries. The weeks are rolling blocks of 7 days, so the tile is now called "Workouts in 7 days" and the bars are labelled "Last 7 days" and "Days 8 to 14" instead of calendar weeks. The overview also updates after you finish a workout, and it shows "Loading" or a retry instead of zero, "no routine yet" or empty hints while a part is loading or failed.

## [1.10.0] - 2026-12-04

### Added

- A new "Unsent changes" screen in the profile shows entries that have not reached the server, with the reason for a rejected one, and lets you send them again or export them as JSON.
- Entries recorded under an old server address, or in a session whose account the app could not confirm, can now be taken over into your account after you confirm it.

### Changed

- Update the server first and then the app on every phone before you finish a workout, otherwise a mesocycle can skip a week or not advance.
- Logging out with unsynced entries now warns you first, and the entries stay on the device.
- If a workout is open in two tabs, only one of them can change it.
- A session that ends while you use the app now brings up the login screen, and your offline data syncs after you log in.
- Changing the server address now logs you out.
- A routine target now allows at most 200 reps and 500 kg per set, and a higher stored target is reduced to that limit when you start or save the routine.
- A workout that started more than 24 hours ago now accepts no new sets and offers to end or discard it.

### Fixed

- Security: unsynced workouts, the running workout and the Health Connect history now stay with the account and server that created them, instead of going to whoever logs in next.
- Logging out without a connection now logs you out.
- The login screen no longer keeps the previous password after a session ends.
- The workout can no longer be discarded while it is being finished.
- One entry that the server rejects no longer stops all other workout data from syncing.
- Workout data that waited more than three days without a connection now syncs, and only an entry that the server rejects for three days stops being retried.
- A workout with more than 24 hours of pause time can now be finished and synced, also if it already waits to sync, but sets logged more than 24 hours after its start are still rejected.
- A workout now syncs even if the device clock moved back during a pause.
- A set that syncs after its workout was finished now counts for ranks and records.
- Finishing a workout offline now advances its mesocycle, and a double tap on finish no longer advances it twice.
- The variety bonus now compares with the workout that ended before this one, also when workouts sync out of order.
- A set can no longer show as logged while it is missing from the sync queue, and entries queued during a sync are now sent right away.
- A server error while a workout start or finish syncs no longer loses its exercises, streak day, bonus XP, ranks or records, because the retry now saves all of it.

## [1.9.3] - 2026-12-04

### Added

- A backup command for the server database, with tested restore steps in the deployment guide.

### Changed

- The container now runs with a read-only file system and limits of 512 MB memory and half a CPU core.
- The container no longer includes npm or pnpm, so run admin tasks with `docker compose exec liftr node packages/server/dist/<task>.js`.
- The first start after this update downloads the exercise images and muscle figures once more.

### Fixed

- Security: some specially written web addresses reached the server without a login and could add data to the owner account, so update now.
- Check your backups: the old backup instructions saved an empty volume, so use the new backup command.
- A new installation inside the read-only container now gets its strength standards, exercise images and muscle figures, and an interrupted first start continues at the next start.
- The ⋮ menu on routine and route cards opens above the card content again, so you can use its entries.
- A tap anywhere on the back of a rank card turns it to the front again.
- A tap anywhere on a routine or route card opens it again, not only a tap on its edges.
- Updated dependencies and the base image to close known security problems.

## [1.9.2] - 2026-09-27

- Internal updates and minor improvements.

## [1.9.1] - 2026-09-27

- Internal updates and minor improvements.

## [1.9.0] - 2026-09-27

### Added

- Ranks that haven't been confirmed on a second day now show a "Vorläufig" note, so a single strong session doesn't look like a fully-earned rank.
- English language support, alongside German. Switch languages any time in Profil → Darstellung, right next to the theme toggle. The whole app, including exercise names and how-to instructions, updates immediately.
- A routine's exercise list can now include the same exercise more than once (e.g. a warm-up ramp and the working sets as separate entries): duplicate an exercise from the "Alle Details anpassen" arrange step.
- Up/down buttons next to each exercise's drag handle in the routine builder's arrange step, as a precise alternative to dragging on mobile.

### Changed

- Walking and hiking ranks are now benchmarked against brisk fitness-walking pace instead of ordinary comfortable walking speed; existing walk/hike ranks will drop accordingly.
- The Ränge page header is more compact on mobile: the "Rekorde ansehen" link now sits next to the Workout/Läufe tabs instead of its own full-width row, so the rank list starts higher up the screen.
- On the Übersicht activity filter, the reset pill now says "Alle" instead of "Beides" once there are more than two activity types to filter by (workout, run, walk, hike), since "Beides" ("Both") stopped making sense past two.
- The exercise detail page's "Statistiken" tab is now labeled "Statistik" in German, so it no longer gets clipped on narrow phones.
- A workout's warmup sets now carry a small "W" badge instead of relying on a subtle color difference alone to tell them apart from working sets.

### Fixed

- A rank that was never confirmed on a second day used to stay stuck at its first value forever instead of fading over time like every other rank.
- Weights, distances, and other numbers now use a comma as the decimal separator in the German UI, matching how the rest of the German app already writes numbers.
- Active-session device labels ("Chrome · Windows" etc.) on the Profil page, the "no route or distance" Health Connect import error, and set-kind labels (warm-up/normal/failure/drop set) now translate properly in English instead of always showing German.
- Password-strength errors during setup/signup are now detected reliably rather than by matching the server's English error text, which could occasionally show the wrong message.
- On the Ränge tier ladder, a never-ranked account now highlights its actual starting division (the lowest one) on the bottom tier instead of showing no highlighted division at all.
- The Übersicht activity filter's "Alle"/"Beides" pill and its dropdown filter now line up at the same height instead of one sitting slightly taller than the other.
- In the routine builder, an exercise's name no longer gets squeezed out of view by a long set summary (many sets, or decimal weights) on the arrange/review screens.
- The "Alle Details anpassen" arrange step now shows equipment names in German instead of the raw English catalog value.
- The exercise detail page's Statistik chart no longer clips its best-lift value off the edge of the screen.
- The exercise detail and workout detail pages' titles (used by the browser tab and screen readers) now show the actual exercise or workout name instead of a generic placeholder.
- Routine and route cards now expose their controls (open, drag, menu, start) as separate, clearly labeled actions to screen readers instead of one long unlabeled button.
- A rank card's "flip back" and "view exercise stats" actions on the Ränge page are now separate, clearly labeled controls instead of one action swallowing the other.
- Improved color contrast on rank tier badges, chip labels, and delete buttons so they meet accessibility contrast guidelines.
- Fixed two Profil sections ("Trainingsprofil", "Darstellung") whose card title duplicated their section heading verbatim.
- The Übersicht page's "Mehr anzeigen" and "Mehr laden" activity controls no longer both appear at once with unclear, overlapping meanings.
- Several Übersicht cards (Erholungszone, today's routine, first-run tier ladder, Entdecken, activity feed) no longer stretch awkwardly wide with empty space on larger screens.

## [1.8.0] - 2026-09-24

### Added

- Walking and hiking now show a rank card even before your first rank, matching the running categories.
- The Health Connect sync log on the Diagnose page can now be cleared.
- Speed (km/h) in the run replay view.
- Liftr now warns when the app and the server are running different versions.

### Changed

- The "check last N days" Health Connect rescan on the Diagnose page now re-syncs immediately instead of only resetting the scan window.
- Exercise details are now their own page: the back button and browser/phone back both work as expected, and the view can be linked to directly.
- Workout and run details are now their own pages with a working back button and consistent presentation.
- Text fields across the app now show the same accent-tinted focus highlight when you tap into them, instead of some fields having a plainer look.
- The Rekorde, Routine-, and Strecken-Übersicht pages now have a proper back button.
- The Workout/Läufe and Kraft/Lauf tab switchers stay visible at the top of the screen while you scroll, instead of scrolling away with the content.

### Fixed

- On a short exercise, the "Satz speichern" button no longer renders hidden behind the bottom tab bar on a phone.
- The Diagnose and Lizenzen pages now have a back button.
- Walk/hike ranks now appear on installs upgraded from before walking/hiking became rankable, with no manual step required.
- XP, Streak, and Ränge now update immediately after a Health Connect import instead of only after restarting the app.
- A manual Health Connect sync no longer creates an extra "App-Start" log entry.
- Concurrent Health Connect syncs can no longer overlap and race each other.
- Replay readout values no longer shift sideways when their digit count changes.
- The exercise/workout/run detail pages now show their name in the header on a phone; it used to be invisible below 900px width.
- The level ring and streak chip no longer overlap the back button and title on the exercise/workout/run detail, Diagnose, and Lizenzen pages.
- The Health Connect sync section on the Diagnose page no longer shows on devices/platforms where Health Connect isn't available (it's Android-only), matching the Health Connect card on the Profil page.
- Tapping the ⓘ exercise-info button mid-workout now opens the exercise details in a sheet instead of navigating away, so the active workout screen (rest timer, scroll position, open pickers) no longer resets.
- A "check last N/90 days" Health Connect rescan now also refreshes XP/Streak/Ränge when it imports something, matching every other Health Connect sync entry point.
- A Health Connect rescan started while another sync is already running no longer has its widened scan window silently overwritten by that other sync.

## [1.7.2] - 2026-09-23

### Fixed

- The backup download on the profile page now hands off to the native share sheet (or a real "Save As" dialog on desktop) instead of clicking a plain download link, which could silently fail to save the file from the app's in-app browser.
- The app-update download link (Android) now opens the device's actual default browser instead of an in-app browser tab, which could have trouble downloading and installing the APK.

## [1.7.1] - 2026-09-23

### Fixed

- Health Connect runs with a route could fail to import entirely when the device reported elevation as text instead of a number; elevation is now coerced properly before syncing.
- A request validation failure on a long list (e.g. every point of a route) no longer produces one log line/error message per item; repeated issues on the same field are now collapsed into a single count.

## [1.7.0] - 2026-09-22

### Added

- Liftr is now licensed under AGPL-3.0, and the project has a Code of Conduct.

### Changed

- The Läufe (running) rank cards now flip to a back face showing that distance's personal best, same interaction the Kraft (strength) rank cards already had. The two grids now look and behave like one design instead of two.
- Scrollbars now match the app's own dark/light theme instead of falling back to the browser's default light scrollbar.

## [1.6.0] - 2026-09-22

### Added

- **Walking and hiking are now tracked alongside running**, each with its own rank based on average pace, its own Personal Records, and its own XP rate, separate from running because they take real, different effort. Walking and hiking don't count toward your Overall Runner Rank; the ranks page says so.
- **A new Diagnose page** shows exactly what happened on every Health Connect sync, including activities that were skipped and why (no route, route not shared, etc.), so you can tell what Liftr saw without guessing. Reachable from Profil → Konto & App → Diagnose; a re-scan button lets you re-check the last 30 or 90 days if something was skipped before this existed.
- A toast after an automatic Health Connect sync tells you what happened, when anything actually imported or failed (a sync that found nothing new stays quiet, as before).

### Changed

- Health Connect imports now work even when a route wasn't shared for a workout: you still get credit for the activity (distance, duration, XP), you just don't get a rank for it without GPS data to verify the distance.
- The "Letzte Aktivität" activity filter on the overview page now only shows filters for activity types you actually have history for.
- The Rekorde page's running-records section is now a cardio-records section, with walking and hiking rows alongside the five running distances.

### Fixed

- A Health Connect workout whose route wasn't shared with Liftr (rather than never recorded at all) used to be silently dropped; it now imports without a route, or is recorded as skipped with a clear reason on the new Diagnose page.
- The Kraft-Ränge card grid no longer drifts wider than the rank-analytics tiles above it on larger screens; both now line up to the same edge.

## [1.5.4] - 2026-09-21

### Fixed

- **A fresh `docker compose up --build` still failed after the previous fix**, this time with `better-sqlite3 install: node-gyp rebuild exited with exit status 1` / "Could not find any Python installation to use". `better-sqlite3`'s native addon needs Python plus a C++ toolchain to compile, which the `node:22-slim` base image doesn't include by default; the shipped image installs and removes that toolchain in the same layer so the final image doesn't carry it.

## [1.5.3] - 2026-09-21

### Fixed

- **A fresh `docker compose up --build` failed outright** with `Failed to read patch file /app/patches/capacitor-health.patch: No such file or directory`. The build stages ran `pnpm install` without ever copying the `patches/` directory the lockfile's `capacitor-health` patch depends on. It only worked before because of stale cached layers; a real rebuild always hit this.

## [1.5.2] - 2026-09-21

### Fixed

- **A single Health Connect workout with a bad GPS point could get stuck retrying forever, showing a bare "failed: 400" with no way to tell why.** One malformed route point (a real device data quirk, not a Liftr bug) used to reject the *entire* workout and block the sync from advancing past it, so every future "connect" tap or app-start sync re-hit the exact same broken workout. Bad points are now dropped individually instead of failing the whole workout; a failure in one workout no longer blocks the others or gets stuck retrying; and the error message shown now explains the actual reason instead of a generic status code.

### Changed

- **The Health Connect card now makes clear this is an ongoing sync, not a one-time connection.** Once already connected, the button now says "Jetzt synchronisieren" instead of repeating "Health Connect verbinden", and the card's own text explains that new runs sync automatically on every app start, with the button available any time to trigger one immediately.

## [1.5.1] - 2026-09-21

### Fixed

- **Failing Release CI/CD** A duplicate version entry for pnpm caused the release pipeline to fail.

## [1.5.0] - 2026-09-21

### Fixed

- **Renaming a routine (or otherwise editing it without touching its exercises) could silently wipe its whole exercise list, or reset its position in the list back to the top.** A recent dependency update changed how partial edits were validated, so a save that only changed the name was treated as if it had also explicitly cleared the exercises and reset the order.

### Changed

- **Tier badges were redesigned from the ground up ("Orbit"), and the tier colors changed.** Every rank badge is now a segmented ring around Liftr's own logomark instead of the old flat hex, with escalating side "wings" starting once you reach Sportler (Stufe 4) and growing through Apex; the 9-tier color ramp was reworked into a coherent bronze/silver/gold-into-cyan/violet/magenta progression, replacing the previous mismatched hues. Rank tiles also carry a subtle tier-tinted wash and show your next weight/rep target as two small chips instead of a plain text line, and the tier ladder's backdrop is now a properly pointed triangle (it used to look cut off at the top) sitting in front of a soft violet-to-blue wash, with tiers above your current one keeping their real color instead of fading to gray; badges for Sportler and above (the tiers with wings) now render their ring at the same size as the lower tiers instead of visibly smaller; the "Auszubildender" and "Fortgeschritten" tier names are now shown as "Azubi" and "Geübt", the old names were too long to fit next to a rank badge on phones without wrapping awkwardly.
- **Fixed: flipping a rank card showed your overall account rank instead of that exercise's own rank.** Every card's back face showed identical account-wide numbers; it now shows that specific exercise's tier, LP, and which muscles it trains. Kraft rank cards were also redesigned around a big centered rank medal (closer to how the reference rank system this was modeled on lays its own cards out) with the weight/rep target shown as two labeled fields, are narrower now so two sit side by side on phones too (not just tablet/desktop, where they already did), and flipping is a genuine full-card turn, name included, instead of a static header with a panel swapping underneath it. Tapping the flipped card now turns it back to the front too (previously only the "Zurück" button did, which is gone now that the whole card does the job); the flipped side's muscle diagram is a bit smaller so it no longer touches the card's top and bottom edges; the exercise name now sits at the same height on both sides of the card instead of jumping up or down when it flips.
- **The rank ladder's glow around your current rank is more subtle.** It was noticeably bright on the resting screen; the effect is still there, just toned down.
- **Documentation overhaul (no app behavior changed).** Fixed several docs that still described the old single-account/single-shared-token login (now years out of date) as if it were current, corrected a handful of stale technical references (an old rate-limit description, a renamed internal module), documented a few real features that had no write-up yet (the Health Connect XP bonus, the Android update checker, offline sync's stuck-item handling), added a missing architecture decision record for the login/session system, and trimmed outdated status-tracking clutter from the design docs. The README banner's tier ladder was also redrawn with the real "Orbit" badge shapes (it still showed the old flat-hex design from before the rank redesign).

## [1.4.0] - 2026-09-20

### Fixed

- **Opening the app on a server that already has an owner account no longer skips straight to the dashboard without logging in.** The startup check was pinging a public endpoint that always succeeds, so anyone reaching the app was treated as authenticated; it now checks against an authenticated endpoint, so you land on the login screen as expected.
- **The Android app now shows up in Health Connect so its permissions can actually be granted.** Two things were missing: the manifest declaration Health Connect needs to list an app as a connected app at all, and a wrong permission name for reading GPS routes from workouts, which silently broke every permission request that included it.
- **The routine and route builder headers, and the exercise detail sheet's header, no longer sit under the notch/status bar on Android.** Leftover styles from before those headers were extracted into a shared component were silently overriding the notch spacing; the shared header (now `BaseHeader`) has been hardened against this, and the exercise detail sheet's own header got the same fix.

## [1.3.5] - 2026-09-18

- Internal updates and minor improvements.

## [1.3.4] - 2026-09-18

- Internal updates and minor improvements.

## [1.3.3] - 2026-09-18

- Internal updates and minor improvements.

## [1.3.2] - 2026-09-18

- Internal updates and minor improvements.

## [1.3.1] - 2026-09-18

- Internal updates and minor improvements.

## [1.3.0] - 2026-09-18

### Added

- **You can now change your display name, username, and password from Profil → Konto → Anmeldedaten** , and see and sign out your other logged-in devices from a new "Aktive Sitzungen" list there. No more needing to delete and re-invite an account just to fix a username or password.
- **Forgotten a password? The server operator can reset it** with a new `pnpm reset-password` command; this app still has no email, so this replaces "there's no way to recover it at all.

### Changed

- **Changing your password or username now signs out every other device you were logged in on** , so a leaked login can be cut off just by changing your credentials.
- **The inactivity timeout for staying logged in is now 30 days (was 90), and logins now also expire after 90 days no matter how often you use the app.** Previously an actively-used login never expired at all. This bounds how long a leaked-but-actively-used login stays valid too.

## [1.2.0] - 2026-09-17

### Added

- **You'll now be signed out automatically after 90 days of inactivity.** Every action while using the app extends this window, so an account in regular use is never affected; this only bounds how long a lost or leaked login stays valid.

### Fixed

- **Live GPS run tracking didn't work at all in the installed Android app.** The app never requested location permission, so starting a run silently failed to record any route. Fixed for the next release.
- **A workout logged fully offline could silently vanish from history instead of syncing.** If the offline queue happened to flush out of order, finishing a workout could be reported as synced before it actually existed on the server, permanently losing that session with no error shown.
- **A hung server connection (weak wifi, captive portal) could leave sync stuck "syncing" forever.** Requests now time out instead of waiting indefinitely.
- **Pausing a live-tracked run didn't actually pause GPS recording.** Location fixes kept being added to the route while paused, inflating distance against a duration that correctly excluded the paused time: an artificially fast pace that could get a real run rejected.
- **A sync item that could never succeed (a rejected or invalid entry) would silently retry forever on every reconnect.** After 3 days it now stops retrying and shows a sync-error indicator instead of quietly repeating in the background.
- **Creating an account with a wrong invite code wasn't meaningfully rate-limited**: guessing the code with a fresh username each time bypassed the existing protection. Registration is now throttled per device regardless of the username tried.
- **Creating or editing a planned route, or logging a manual/Health-Connect run, had no rate limit**, unlike every similar action elsewhere in the app.
- **The collapse arrow on section headers (Profil and elsewhere) wasn't vertically centered against the title text.**
- **Tapping "Starten" on a saved route's card opened a manual duration-entry form instead of starting live GPS tracking**, unlike the Workout tab, where starting a routine begins tracking immediately. It now starts live tracking directly; manual entry is still available from the route's own detail page or the standalone "Manuell" button.

### Changed

- **The "Update verfügbar" notification now takes you straight to the download button** instead of just telling you which page to visit; tapping it opens Profil with the "Konto & App" card already expanded and scrolled into view.
- **Profil page regrouped for clarity**: "Darstellung", "Konto" (Mitglieder, Konto & App, Konto löschen), and "Daten" (Health Connect, Daten-Export) are now their own sections instead of one combined "Daten & Server" group.

## [1.1.3] - 2026-09-17

### Fixed

- **First login/setup on a new device could leave the app stuck with no data and no onboarding.** Setting the owner password (or logging in) on a device with no cached session left the level ring, streak, and onboarding wizard silently empty until the app was fully restarted. The app now reloads that data immediately after signing in.
- **"Health Connect verbinden" crashed with `permissions.every is not a function`.** A wrong type in the Health Connect plugin masked a real runtime shape mismatch.
- **The barbell/EZ-bar/trap-bar weight couldn't go below 5 kg**, even though some aluminum barbells weigh less. Lowered the floor to 1 kg, matching the dumbbell handle. Also fixed the settings page silently rejecting a dumbbell handle weight above its 10 kg cap.

### Changed

- **The app no longer draws under the Android status bar / camera notch** , including onboarding, the routine/route wizards, and the live-run screen.
- **"Nach Updates suchen" now confirms when you're already up to date** , instead of appearing to do nothing.
- **Profil page reorganized**: "Scheiben & Stange" merged into the Equipment card, and Server/Version/Diagnose/Abmelden merged into one "Konto & App" card. Trainingsprofil, Equipment, and Konto & App are now collapsed by default.

## [1.1.2] - 2026-09-17

### Fixed

- **Native app couldn't connect to a server with `LIFTR_ALLOWED_ORIGINS` set.** The Android app's own WebView origin was never on the allow-list, so the server rejected its requests with no useful error; the app just showed "Server nicht erreichbar". The app's origin is now always allowed alongside your configured list.

### Changed

- **New app icon and logo.** Replaced the plain blue hexagon with a new mark on the app's Nebula gradient: favicons, the installed-app icon, and the Android launcher/splash screens all updated. The README banner and step-by-step graphic were refreshed to match.

## [1.1.1] - 2026-09-17

- Internal updates and minor improvements.

## [1.1.0] - 2026-09-17

### Added

- **In-app version display + update checks.** Every platform now shows the app's own version on Profil → Version. On Android only, this also checks this repo's latest GitHub Release on launch (and on demand) and, if newer, offers a one-tap download that opens the release APK in the system browser; Android's own download manager and "tap to install" notification handle the rest, with no new permissions or native code needed. Web/other platforms show only the version, with no update mechanism.
- **Runtime server connection for the native app.** The Android app now asks for its server's address on first launch and verifies it's actually a running Liftr instance (`GET /api/health` now returns `service: "liftr"`) before proceeding, instead of baking a fixed backend URL in at build time, the same pattern as Home Assistant/Jellyfin. Change it later from Profil → Server. The web/PWA build is unaffected (same-origin, no picker needed).

### Changed

- Removed the `VITE_API_BASE` build-time variable and the `LIFTR_BACKEND_URL` CI variable it read from; no longer needed now that the native app resolves its server at runtime.
- Android now permits plain `http://` server addresses (previously blocked by default since API 28), since a self-hosted instance often has no reverse-proxy/TLS in front yet.

## [1.0.1] - 2026-09-16

- Internal updates and minor improvements.

## [1.0.0] - 2026-09-16

Initial release. Liftr is a self-hosted strength + running tracker: Vue 3 (Ionic/Capacitor PWA)
client, Fastify server, SQLite via Drizzle. This entry captures the full feature set as it stands
today; see [`docs/features.md`](docs/features.md) for the detailed tour this summary is drawn
from.

### Added

- **Workout logging**: routine-based or freeform, with last-time-aware defaults, set-kind
  tagging (warm-up/drop/failure), optional RPE/notes capture, a rest timer, a mobile exercise
  rail, warm-up ramp suggestions, a plate-math calculator, and a beat-by-beat Finish Sequence
  recapping XP/streaks/rank-ups/PRs.
- **Rank system**: nine tiers (Initiate → Apex) with divisions, computed from real strength
  standards where available and clearly-marked estimates where not. Separate peak/current rank
  (peak is a ratchet, current decays gracefully after inactivity), a corroboration gate against
  one-off flukes, a plausibility gate that discounts (never discards) implausible sessions, an
  Overall Rank aggregate, and rank UI (tier ladder, distribution donut, progress chart, rank-up
  calendar). Personal Records ledger at `/records`.
- **XP, levels, and streaks**: decelerating level curve, consistency/variety bonuses,
  streaks that forgive a missed day instead of resetting, discounted (never zero) XP for
  plausibility-flagged sessions.
- **Recovery Zone**: a heuristic green-light/rest-day read on the Overview page from recent
  training load.
- **Running as a first-class second discipline**: GPX/FIT import, Android Health Connect
  import, run detail view with route map and replay, manual entry with inline validation, a
  combined workout/runs switcher, and full XP/rank parity with lifting (five distance categories,
  peak/current rank, corroboration, decay, PRs, Overall Runner Rank); no third-party fitness
  platform dependency.
- **Routines and planning**: a guided + fast-path routine builder wizard, drag-to-reorder,
  equipment-substitution copy, optional mesocycle planning, custom exercises, and route planning
  (waypoints on a map, automatic distance/elevation, loop-closing).
- **Exercise catalog**: ~94 curated exercises with demos, muscle-group tagging and an
  interactive muscle diagram, per-exercise history, and a third-party attributions page.
- **Multi-user accounts**: a per-instance owner (set up on first launch) can invite other
  people via time-limited invite codes; everyone logs in with their own username/password to a
  session-scoped bearer token. Supersedes the original single shared `LIFTR_TOKEN` design (see
  `docs/adr/0006-multi-user-hardening.md`). Includes self-service account deletion.
- **Profile and settings**: staged skippable onboarding, bodyweight tracking with a trend
  chart, API token management, CSV/ZIP data export, light/dark theme, shareable workout image
  cards.
- **PWA / offline-first**: installable, no app store required; every mutation writes to
  IndexedDB and queues in an outbox that flushes opportunistically, so logging never blocks on
  the network. Self-hosted, single SQLite file, no cloud account or analytics by default.
- **Operational hardening**: graceful shutdown, non-root container execution, per-user rate
  limiting on high-value endpoints, Dependabot-managed dependency updates, and a self-hosted
  error-tracking/diagnostics panel (owner-only) with a Sentry-compatible interface for future
  GlitchTip-style integration.
- **Android release pipeline**: tag-triggered GitHub Actions workflow that runs CI, builds a
  signed release APK, and attaches it to a GitHub Release (see
  `docs/operations/android-release-signing.md`).

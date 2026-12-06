# Sync and offline

Liftr ships real per-person accounts (an owner plus any invited members, each logging in
separately; see [glossary.md](./glossary.md#auth-sessions-and-accounts)) as a PWA meant to work at
the gym, including in a basement with no signal. The entire core logging loop (start a workout,
log a set, finish) has to survive being offline without the user noticing, and reconcile cleanly
once connectivity returns, regardless of which account is logged in. This document covers how that
actually works: the client-side write queue, the server-side reconciliation, and a real bug (now
fixed) that's worth understanding if you touch either side.

## The shape of the problem

The client never blocks on the network for a logging action. Every mutation is written to
IndexedDB first (optimistic, instant), then queued for a background flush to the server. This is
what makes "log a set in 1–2 taps" (the app's core promise, from a point-in-time audit document
that has since been removed from the repo; this document reflects the current implementation
directly) true even with a dead connection.

## IndexedDB: the two local stores

`packages/client/src/lib/idb.ts` is the **only** place raw IndexedDB access happens: everything
else goes through the Pinia stores that wrap it. Two object stores, one database (`liftr`):

- **`outbox`**: queued mutations, keyed by client-generated `clientId`. Each `OutboxItem` is
  `{ clientId, type, payload, queuedAt, scope?, firstRejectedAt?, rejectedError? }`, where `type` is one of
  `"start_workout" | "log_set" | "finish_workout" | "add_exercise" | "delete_set"`.
- **`activeWorkout`**: one snapshot of the in-progress workout per scope, overwritten on every
  mutation. This is crash recovery: a reload mid-workout (dead battery, app killed, browser
  crash) resumes at the exact same exercise/set/elapsed time rather than losing the session.

A mutation that both queues an item and changes the snapshot (start, log set, add exercise,
finish) writes the two in one IndexedDB transaction, so a set is never stored as logged without
its queued item.

Sync is the only way to start or finish a workout. The server has no `POST /api/workouts` or
`PATCH /api/workouts/:id`, so no second finish path can skip the rank, PR, XP and streak update.

A workout that started more than `SYNC_MAX_WORKOUT_SPAN_MS` ago accepts no new set on the client,
because the server would reject it. The workout screen then offers only finish or discard.

## Who owns local data

`packages/client/src/lib/ownerScope.ts` defines the scope `<server origin>|<userId>`. Outbox items,
the active workout, the sync log, and the Health Connect scan time with its workout lists each belong to
one scope:

- A flush sends only items of the current scope, and nothing while the scope is unknown.
- Logout, a server change and a rejected session remove the token, never the unsent data. Its owner
  finds it again at the next login. A server address with another origin is another scope.
- While the user of a token is unknown, new records carry a random marker of that token. They get
  the user's scope when the server names the user of that same token, or later when a user claims
  them on the unsent changes screen.
- Records without any scope, written by older versions, go to the first user who is known after the
  update.
- No workout starts without a session, and a session that ends drops the workout from memory.
- The user id is stored with the token, so the scope is known offline.

## Health Connect retries

`packages/client/src/health/healthConnect.ts` queries from some days before the last check, because
a watch can add a workout late. The scan time advances only if no upload failed. The app remembers
the ids of the imported workouts and does not send them again, so a deleted run stays deleted.

An upload that the server rejects for good (400 or 413) counts as skipped, does not hold back the scan
time and is not sent again. The recheck buttons on the Diagnostics page forget both lists. Without a
answer to an upload, a check asks the server for its health. If that fails too, it stops uploading and
counts the rest as failed. Workouts whose upload failed before go last.

## The unsent changes screen

`SyncQueuePage.vue` (route `/sync-queue`, reached from the profile) shows the records of the current
scope with their state, retries them (this removes `firstRejectedAt`) and exports them as JSON. It
deletes nothing. `packages/client/src/lib/syncQueue.ts` also lists two kinds of records that no flush
would send, and moves them only after a confirm:

- Records of the same user id under another server origin, for example after the server address
  changed. The confirm names both addresses.
- Records of a `pending:` marker whose token is gone. The confirm names the receiving account.

A move takes one address or one marker as a whole, because its entries depend on each other. It never
replaces an active workout of the current account: then the other workout stays where it is. Records
of another user id are never listed.

The entries exist only in the browser, so the server seed cannot create them. In a dev session, open
the sync queue URL that `scripts/dev-up.mjs` prints.

## One writer for the active workout

`packages/client/src/lib/tabLock.ts` lets one tab write. With Web Locks the first tab keeps the
workout until it ends or the tab closes; other tabs show a notice. In a browser without Web Locks,
the tab that opened the workout last takes over and the older one stops writing.

## Client-generated IDs: why sync doesn't need a round trip to start

Every `start_workout` and `add_exercise` item carries an `id` minted **on-device**
(`crypto.randomUUID()`), not assigned by the server. This is deliberate: it's what makes even
*starting* a workout offline-capable. The client never needs a round trip just to get an ID back
before it can start logging sets against `workout_exercise` rows that reference it; see
`packages/shared/src/sync/contract.ts`'s comment on `startWorkoutPayload.id`.

The server upserts on this client-generated ID (and on `clientId` for individual items), which is
what makes replaying the same batch twice (e.g. after a flaky connection retries a request that
actually succeeded) a safe no-op the second time. `syncService.ts`'s module comment states this
plainly: "never a duplicate set, workout, or run."

## The outbox store: `syncStore.ts`

`packages/client/src/stores/syncStore.ts` owns the flush lifecycle:

- **`enqueue(item, activeWorkout?)`**: writes to IndexedDB, updates the pending count, then fires `flush()`
  without awaiting it. A set-log tap never waits on the network.
- **`enqueueAndAwaitFlush(item, activeWorkout?)`**: used only by `finish_workout`, whose sync response now
  carries the workout's rank verdicts (see [rank-engine.md](./rank-engine.md)). The finish screen
  needs those verdicts *before* deciding what reward beat to show, so this variant awaits the
  flush and hands back that specific item's result, also when a flush that was already running
  sent it. It returns `null` if offline or if no result arrived; the caller falls back
  to showing no rank-ups for that session rather than blocking, and a later background flush still
  lands the workout regardless.
- **`flush()`**: POSTs the whole outbox to `/api/sync`, and removes only the items the server
  confirms (`"created"` or `"already_synced"`). Anything the server returns as `"error"` for stays
  queued and is retried on the next flush, so a transient 500 doesn't lose data. After each round
  it reads the queue again, so an item queued during the flush is sent by the same flush; each item
  is sent at most once per flush.
- **Stuck items**: the first per-item `"error"` result stamps the item with `firstRejectedAt`.
  `STUCK_AFTER_MS` (see `syncStore.ts`) after that stamp, the item is no longer sent. It's never
  deleted, and is counted in `stuckCount` so the rest of the store has somewhere to surface it.
  Only a per-item error sets the stamp: a network failure or a whole-request error does not. An
  item without the stamp is always sent, however long it waited in the queue. The latest error code
  is stored with the item as `rejectedError`.

Flush is triggered from several places: right after every `enqueue`, on the browser's `online`/
`focus` events, on Capacitor's native `resume` event (a WebView's `window` doesn't reliably fire
`focus` on app-foreground the way a browser tab does), and on `Network.addListener`
(`networkStatusChange`) for native connectivity changes.

## The 200-item wedge, and why the queue chunks

`routes/sync.ts`'s request schema caps a single `/api/sync` request at `SYNC_MAX_BATCH` items
(from `packages/shared/src/sync/contract.ts`). This existed to bound a
single request's size, reasonable in isolation, but it created a real, previously-shipped bug:
if the outbox ever grew past 200 items (an extended offline stretch, the "gym basement, no
signal" scenario this whole system exists for), the client tried to send the *entire* queue in
one request, which the server rejected outright. Every subsequent flush attempt hit the same
400, forever: the queue could **wedge permanently**, with no automatic recovery.

The fix, in `syncStore.ts`:

```ts
const SYNC_CHUNK_SIZE = 150;
```

`flush()` now chunks the outbox into batches of 150 (comfortably under the server's 200-item
cap; there's headroom because another item can enqueue mid-flush, and the chunking has to stay
safe against a batch built from a now-stale snapshot of `items`) and POSTs each chunk in
sequence, removing confirmed items and updating `pendingCount` after every chunk. If a chunk fails
outright (a network error, not a per-item `"error"` result), everything from that chunk onward
stays queued for the next flush attempt. Nothing is lost, and the queue keeps draining instead of
wedging. See `syncStore.ts`'s comment directly above `SYNC_CHUNK_SIZE` for this history in the
source itself.

**If you touch either side of this boundary** (the outbox/chunking logic in `syncStore.ts`/
`idb.ts`, the item schemas in `shared/src/sync/contract.ts`, or the validation in
`routes/sync.ts`), be aware this exact area has already
produced one real production-affecting bug. It's worth a second look before merging a change
here.

## Server-side: `routes/sync.ts` and `syncService.ts`

The route itself is thin: it validates the envelope and then each item, calls the service, and
returns one result per item. `syncItemSchema` (`packages/shared/src/sync/contract.ts`, shared
with the client) is a Zod discriminated union on `type`, so each of the four item types gets its
own strictly-typed payload schema
(`startWorkoutPayload`/`logSetPayload`/`finishWorkoutPayload`/`addExercisePayload`/`deleteSetPayload`).

Validation is per item. An item that fails the schema gets `status: "error"` with
`error: "invalid_item"`, and the valid items of the same batch are still applied. The whole
request gets a 400 only when the envelope is wrong (no `items` array, an empty one, or one over
the cap) or when an item has no usable `clientId`, because no result can be addressed to it.
A schema that rejects the whole batch for one item would block the queue: the client would send
the same batch again on every flush.

`applySyncBatch` (`packages/server/src/services/syncService.ts`) applies each item in order,
catching any unexpected exception **per item** so one bad entry in a batch doesn't fail its
siblings: an unexpected error becomes an `"error"` result for that single item, not an aborted
batch. Each `applyXItem` function follows the same idempotency pattern: look up by
`clientId`/client-generated `id` first, and if it already exists, return `"already_synced"`
instead of re-inserting.

`start_workout`, `log_set` and `finish_workout` can write several rows, so each runs in one
synchronous database transaction. A failure halfway writes nothing, and the retry does the whole item again.
A start counts as already synced only when the workout and all its exercises are stored; missing
exercise rows are inserted. A start that names an exercise the server does not know gets
`error: "unknown_exercise"` and writes nothing.

A few things worth knowing about what happens inside `applyFinishWorkout` specifically, since
it's the heaviest handler:

- **Rank recompute moved from per-set to per-workout.** Older behavior recomputed rank after
  *every* logged set, so a session with many sets on one exercise paid the recompute repeatedly
  and rank-ups fired mid-set instead of reading as one end-of-workout moment. Now it runs exactly
  once per exercise that had at least one non-warmup set logged this session, when the workout
  finishes; see [rank-engine.md](./rank-engine.md) for what the recompute itself does. A set that
  arrives after the finish recomputes its exercise in `applyLogSet`, under the plausibility
  multiplier frozen on the workout. The frozen session bonuses do not change.
- **The mesocycle advances here**, so it also advances for an offline finish, and a replayed
  finish does not advance it again.
- **The plausibility gate is computed once, up front**, from the whole session's sets, before the
  per-exercise recompute loop; see [rank-engine.md](./rank-engine.md#the-plausibility-gate).
- **Streak credit and the two XP session bonuses are computed here too**; see
  [xp-and-streaks.md](./xp-and-streaks.md#how-it-all-connects-at-finish-time) for that sequence.
- **`kind` (normal/warmup/failure/dropset) replaces a standalone `isWarmup` boolean on the wire**,
  but `isWarmup` is still the column every rank/XP/history query filters on directly. It's
  derived from `kind` inside `applyLogSet` (`isWarmup: item.payload.kind === "warmup"`) rather
  than sent independently, so client and server can never disagree about whether a given `kind`
  counts as a warmup.

### Undo and correct a set: `delete_set`

A logged set is taken back with `delete_set { workoutId, setClientId }`, where `setClientId` is the
`clientId` of the `log_set` that created it. Correcting a set is a take-back plus a new `log_set`
under a new client id; the contract has no update item, because a new id keeps every replay rule
of `log_set` unchanged.

- **The server** (`applyDeleteSet`) finds the set by user and client id, checks that it belongs to
  `workoutId`, deletes it and rebuilds the exercise with `rebuildExerciseInTransaction` in the same
  transaction. Ranks, PRs and rank events that only this set caused go with it. A rebuild also runs
  for an open workout, because the recompute of a later finished workout counts the sets of an open
  one. XP is derived from the sets that remain. A warm-up set never counted, so it is only deleted.
- **Replay is harmless, and the set stays gone.** A set that is gone, never existed, or belongs to
  another workout or user returns `already_synced` and changes nothing. The handler also writes a
  mark in `deleted_sets` (user, workout, set client id) when the workout is the user's, even if the
  set is not stored yet. `applyLogSet` checks that mark and answers `already_synced` without
  inserting, so a stalled request or an older batch of a second tab that carries the `log_set`
  after the `delete_set` cannot bring the set back. The mark is tiny and is kept with the workout:
  it is deleted with the workout, and with the user (both by foreign key cascade). It is per user,
  so another user can use the same client id. A `delete_set` for a workout that the server does
  not hold writes no mark.
- **A finished workout.** When the set belongs to a finished workout, the rebuild changes that
  exercise's rank, PRs and rank events at once. The values frozen on the workout at its finish
  (plausibility multiplier, consistency and variety bonus) stay as they are, and a finish result
  that the client already showed is not recalculated. An undo in an open workout rebuilds too, and
  a test shows that it leaves the stored ranks, PRs, rank events and XP of the older sessions
  unchanged.
- **The outbox** keeps the order of the queue: an unsent `log_set` is sent first and its
  `delete_set` after it. The pair is not cancelled locally, because a lost response can hide that
  the server already stored the set. When a `delete_set` goes through, the flush also removes the
  `log_set` of that set if it is still queued (the server refused it, or it was never sent), so it
  cannot bring the set back later.
- **Old servers.** The server must be updated first. A server without the item type answers it with
  `invalid_item` and the item stays queued (retried, then marked stuck after 72 hours); the rest of
  the queue is not blocked. The set stays on the old server until it is updated. A `delete_set`
  that is already marked stuck is not retried by itself after the update: use the retry button on
  the unsent changes screen once, then it removes the set.

### Defense-in-depth: the plausibility ceiling on individual sets

`applyLogSet` checks `weightKg`/`reps` against `MAX_PLAUSIBLE_WEIGHT_KG`/`MAX_PLAUSIBLE_REPS`
(exported from `@liftr/shared`). The client clamps its workout steppers, routine wizard steppers
and seeded workout sets to the same ceiling, and the routine routes reject targets above it, so a
normal UI flow should never hit this branch. The check runs inside the service, not in the item
schema, so that the caller gets the specific `implausible_set` error. The schema bounds are wider
and only guard against absurd input.

## Offline reads

The outbox above handles offline *writes*. Offline *reads* have three parts:

- The service worker (`packages/client/vite.config.ts`) precaches the app shell, and has
  a `CacheFirst` rule for exercise images. It has no rule for `/api/` (its caches are keyed by URL
  only), so it stores no map tiles either: they come from `/api/tiles/` with a token in the URL, and
  maps need the server when they are on screen ([ADR 0015](../adr/0015-tile-and-release-relay.md)).
  On activation it deletes the API and tile caches of earlier versions
  (`packages/client/public/sw-purge.js`).
- The exercise catalog is kept in `localStorage` (`stores/catalogStore.ts`).
- `lib/offlineCopy.ts` keeps the last answer of selected GETs in the IndexedDB database
  `liftr-offline`, per scope. It asks the server first, and uses the copy if the server is
  unreachable, or has not answered after 5 seconds. Logout, account deletion and a rejected session
  empty the database.
- An edit that succeeded, or whose result is unknown after a timeout, removes the copies that it
  makes wrong (`lib/copyInvalidation.ts`). A new editing endpoint needs an entry there.
  `/api/sync` has none.
- The server sends `Cache-Control: no-store` with every `/api/` answer.

The services that call `getWithCopy` define what can be read offline. Detail pages of one workout,
run or planned route, older history pages and account data need the server.

## A page that is open during a deploy

Its lazy chunks no longer exist. `lib/chunkReload.ts` reloads the page once.

## Further reading

- `packages/client/src/lib/idb.ts`, `packages/client/src/stores/syncStore.ts`: client-side
  queue and flush logic.
- `packages/shared/src/sync/contract.ts`: the item schemas and limits both sides use.
- `packages/server/src/routes/sync.ts`, `packages/server/src/services/syncService.ts`: server-side
  validation and reconciliation.
- [rank-engine.md](./rank-engine.md), [xp-and-streaks.md](./xp-and-streaks.md): what actually
  happens inside `applyFinishWorkout`'s rank/XP/streak computation.

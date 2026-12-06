/**
 * Wire format of POST /api/sync, shared by the client outbox and the server route.
 */
import { z } from "zod";
import { localDateSchema } from "../streak/day.js";

/** Finite, bounded number: the standard shape for any client-supplied numeric input that flows
 *  into math (XP/level/pace calculations etc). Plain `.positive()`/`.min()` alone still let
 *  `Infinity`/`-Infinity` through (both satisfy those comparisons), which can hang unbounded
 *  loops downstream (see computeLevel) or return NaN. Always use this at trust boundaries instead
 *  of hand-rolling `.finite()` on each field. */
export const boundedNumber = (min: number, max: number) => z.number().finite().min(min).max(max);

/** Largest number of items the server accepts in one request. */
export const SYNC_MAX_BATCH = 200;

/** Longest time after a workout's start at which the server still accepts a set for it. */
export const SYNC_MAX_WORKOUT_SPAN_MS = 86_400_000;

/** Most pause time a finish_workout stores. 24h is well beyond any real pause. */
export const SYNC_MAX_PAUSED_SECONDS = 86_400;

// Dates travel as ISO strings and parse to Date: the type argument types the wire side.
const wireDate = () => z.coerce.date<string>();

/**
 * `id` here is *client-generated* (crypto.randomUUID() on-device): not server-assigned. This is
 * what makes "start today's routine" itself offline-capable: the client never needs a round-trip
 * just to get an id back before it can start logging sets against workout_exercise rows that
 * reference it. The server upserts on this id.
 */
const startWorkoutPayload = z.object({
  id: z.string().min(1),
  routineId: z.string().nullable().optional(),
  startedAt: wireDate(),
  exercises: z.array(z.object({ id: z.string().min(1), exerciseId: z.string(), orderIndex: z.number().int() })),
});

/**
 * `kind` replaces the old standalone `isWarmup` boolean on the wire: `isWarmup` is still the
 * column every rank/XP/history query filters on (see schema.ts's comment), but it's now derived
 * from `kind` in the server's syncService.ts rather than sent independently, so client and server
 * can't disagree about whether a "warmup" kind counts as isWarmup.
 */
const logSetPayload = z.object({
  workoutExerciseId: z.string(),
  setIndex: z.number().int().min(0),
  // 1000kg is far beyond any real lift but finite, so it can't hang downstream XP/level math.
  weightKg: boundedNumber(0, 1000).nullable(),
  reps: z.number().int().min(0).max(1000),
  // RPE (rate of perceived exertion) is a 1-10 scale; the old schema had no upper/lower bound at all.
  rpe: z.number().min(1).max(10).nullable().optional(),
  kind: z.enum(["normal", "warmup", "failure", "dropset"]).default("normal"),
  notes: z.string().max(500).nullable().optional(),
  loggedAt: wireDate(),
});

const finishWorkoutPayload = z.object({
  workoutId: z.string(),
  endedAt: wireDate(),
  // Clamped, not rejected: older clients queued longer pauses, and negative ones after the device
  // clock moved back. A rejected finish_workout leaves the workout unfinished for good.
  pausedSeconds: z
    .number()
    .int()
    .default(0)
    .transform((v) => Math.min(SYNC_MAX_PAUSED_SECONDS, Math.max(0, v))),
  // Workout-level notes: see activeWorkoutStore.ts's finish(). Rides the same offline-safe
  // outbox path rather than a second online-only PATCH call bolted onto the finish flow.
  notes: z.string().max(500).nullable().optional(),
  // The device's own calendar day at endedAt.
  localDate: localDateSchema,
});

/**
 * Mid-session "add exercise": lets a user swap in a different exercise (e.g. a busy squat rack)
 * without cancelling the whole workout. Same client-generated-id idempotency pattern as
 * start_workout's exercise rows: `id` is minted on-device so the client can start logging
 * sets against it immediately, before this has even synced.
 */
const addExercisePayload = z.object({
  id: z.string().min(1),
  workoutId: z.string().min(1),
  exerciseId: z.string().min(1),
  orderIndex: z.number().int(),
});

/**
 * Removes one logged set: the undo of a set that the user logged by mistake. `setClientId` is the
 * clientId of the log_set item that created it. A set that is already gone, or that belongs to
 * another workout or user, is not an error: a replay must be harmless. A server older than this
 * item type answers it with `invalid_item` and leaves the item queued.
 */
const deleteSetPayload = z.object({
  workoutId: z.string().min(1),
  setClientId: z.string().min(1),
});

export const syncItemSchema = z.discriminatedUnion("type", [
  z.object({ clientId: z.string().min(1), type: z.literal("start_workout"), payload: startWorkoutPayload }),
  z.object({ clientId: z.string().min(1), type: z.literal("log_set"), payload: logSetPayload }),
  z.object({ clientId: z.string().min(1), type: z.literal("finish_workout"), payload: finishWorkoutPayload }),
  z.object({ clientId: z.string().min(1), type: z.literal("add_exercise"), payload: addExercisePayload }),
  z.object({ clientId: z.string().min(1), type: z.literal("delete_set"), payload: deleteSetPayload }),
]);

/** An item as the client queues and sends it, before the server parses it. */
export type SyncItem = z.input<typeof syncItemSchema>;
export type SyncItemType = SyncItem["type"];

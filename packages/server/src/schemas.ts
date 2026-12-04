import { ACTIVITY_TYPES, RUN_CATEGORIES, TIERS } from "@liftr/shared";
import { z } from "zod";

/** Cross-route zod fragments (DRY: "never duplicate a value across a boundary"): the tier/trust
 *  enums are used in response schemas by both `routes/ranks.ts` and
 *  `routes/routineSuggestions.ts`'s underlying rank data. */
export const tierSchema = z.enum(TIERS);
export const trustSchema = z.enum(["real", "derived", "synthetic"]);
/** A running category: used by manual-run input and anywhere a `RunCategory` specifically (not
 *  a general rank bucket) is expected. */
export const runCategorySchema = z.enum(RUN_CATEGORIES);
/** A rank-bucket identifier: a `RunCategory` for running's distance-ladder, or the literal "all"
 *  for a single-speed activity (walk/hike, one bucket each). Used by the run-rank/run-PR response
 *  schemas (`routes/runRanks.ts`/`routes/runPrs.ts`) since those rows can be either shape. */
export const rankBucketSchema = z.enum([...RUN_CATEGORIES, "all"]);
/** Every cardio activity type, for request bodies and response fields. */
export const activityTypeSchema = z.enum(ACTIVITY_TYPES);
/** Just the ranked activity types (everything except "other"): must be kept in lockstep with
 *  `RankedActivityType` in riegel.ts (same "hand-edited literal tuple" trade-off the DB schema's
 *  own enum columns already make, see schema.ts's note on why). Used by `routes/runRanks.ts`'s
 *  `?activityType=` query param. */
export const rankedActivityTypeSchema = z.enum(["run", "walk", "hike"]);

export { boundedNumber } from "@liftr/shared";

/** Limits of a stored run, shared by the run routes and the startup repair. */
export const RUN_LIMITS = {
  manualDistanceMaxM: 500_000,
  importDistanceMaxM: 1_000_000,
  durationMaxS: 86_400,
  elevationMinM: -2000,
  elevationMaxM: 10_000,
  heartRateMaxBpm: 300,
  pointsMax: 100_000,
} as const;

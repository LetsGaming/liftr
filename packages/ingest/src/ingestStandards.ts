/**
 * `pnpm ingest --standards`. Fully offline: seeds Tier-A anchor thresholds from
 * @liftr/shared's ANCHOR_STANDARDS/REP_STANDARDS defaults, then derives every Tier B/C
 * exercise's thresholds from its declared anchor x ratio (the synthetic-standard method).
 * No network call: OpenPowerlifting/ExRx calibration already lives in the shared
 * constants; re-run any time curated.yaml's ratios change to re-derive the long tail.
 *
 * Writes one row set per sex: male rows from ANCHOR_STANDARDS (the OPL-competition-
 * scale data this app was already calibrated against), female rows from
 * FEMALE_ANCHOR_STANDARDS (the same anchors run through a sourced male:female ratio: see that
 * constant's own doc for exactly what's sourced vs. inferred-by-analogy). Bodyweight rep norms
 * (REP_STANDARDS) have no sex-specific source yet, so both sexes get the same rep thresholds:
 * an honest scope limit, not a claim either direction.
 */
import { exercises, standards, type LiftrDb } from "@liftr/db";
import {
  ANCHOR_STANDARDS,
  FEMALE_ANCHOR_STANDARDS,
  REP_STANDARDS,
  deriveStandards,
  type StandardThreshold,
} from "@liftr/shared";
import { eq } from "drizzle-orm";
import type { CatalogEntry } from "./catalogSchema.js";

export const SEXES = ["male", "female"] as const;
type Sex = (typeof SEXES)[number];

/** Throws when the entry's source table measures something other than what the entry is ranked in,
 *  because a load ratio read as a rep count (or the reverse) ranks nonsense. */
export function resolveThresholds(entry: CatalogEntry, sex: Sex): StandardThreshold[] | null {
  const loadStandards = sex === "male" ? ANCHOR_STANDARDS : FEMALE_ANCHOR_STANDARDS;
  const [sameMetric, otherMetric] = entry.isBodyweight
    ? [REP_STANDARDS, loadStandards]
    : [loadStandards, REP_STANDARDS];

  if (sameMetric[entry.slug]) {
    return sameMetric[entry.slug]!;
  }
  const source = otherMetric[entry.slug] ? entry.slug : entry.ratio != null ? entry.anchor : null;
  if (!source) return null;
  if (otherMetric[source]) {
    const mismatch = entry.isBodyweight
      ? `is ranked in reps but "${source}" is a load ratio standard`
      : `is ranked as a load ratio but "${source}" is a rep standard`;
    throw new Error(`"${entry.slug}" ${mismatch}`);
  }
  if (!sameMetric[source]) return null;
  return deriveStandards(sameMetric[source], entry.ratio!, entry.trust === "synthetic" ? "synthetic" : "derived");
}

/** Replaces the thresholds of every catalog exercise in `entries`. The caller provides the transaction. */
export function writeStandards(db: LiftrDb, entries: CatalogEntry[]) {
  let written = 0;

  const catalogExercises = db.select().from(exercises).where(eq(exercises.isCustom, false)).all();
  const exerciseBySlug = new Map(catalogExercises.map((e) => [e.slug, e]));

  // resolved up front so that a rejected entry leaves the table untouched
  const resolved = entries.map((entry) => {
    const bySex = new Map<Sex, StandardThreshold[]>();
    for (const sex of SEXES) {
      const thresholds = resolveThresholds(entry, sex);
      if (thresholds) bySex.set(sex, thresholds);
    }
    return { entry, bySex };
  });

  const customSlugs = new Set(
    db.select().from(exercises).where(eq(exercises.isCustom, true)).all().map((e) => e.slug),
  );

  for (const { entry, bySex } of resolved) {
    const exercise = exerciseBySlug.get(entry.slug);
    // idempotent: clear this exercise's standards and rewrite, rather than diffing row-by-row
    if (exercise) db.delete(standards).where(eq(standards.exerciseId, exercise.id)).run();

    if (bySex.size === 0) {
      console.warn(`  ! "${entry.slug}" has no anchor/ratio and no default standard: skipped`);
      continue;
    }

    if (!exercise) {
      const reason = customSlugs.has(entry.slug) ? "is a custom exercise on this server" : "not found in exercises table";
      console.warn(`  ! "${entry.slug}" ${reason}: no standards written`);
      continue;
    }

    for (const [sex, thresholds] of bySex) {
      db.insert(standards).values(
        thresholds.map((t) => ({
          exerciseId: exercise.id,
          sex,
          metric: entry.isBodyweight ? ("reps" as const) : ("load_ratio" as const),
          tier: t.tier,
          division: t.division,
          threshold: t.threshold,
          trust: t.trust,
        })),
      ).run();
      written += thresholds.length;
    }
  }

  console.log(`standards: wrote ${written} threshold rows across ${entries.length} catalog entries (both sexes where sourced)`);
}

export async function ingestStandards(db: LiftrDb, entries: CatalogEntry[]) {
  db.$client.transaction(() => writeStandards(db, entries)).immediate();
}

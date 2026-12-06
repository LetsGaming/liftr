/**
 * Run by scripts/dev-up.mjs against that session's own LIFTR_DB_PATH: never invoked directly
 * outside of it. The unsent entries of the "Unsent changes" screen exist only in the browser:
 * packages/client/src/lib/devSeedQueue.ts creates those. Brings a freshly-migrated, empty database to "every feature has something real
 * to show" in three phases:
 *
 *  1. Exercise catalog: ingests tools/catalog/curated.yaml (movements, muscles, strength
 *     standards) into this session's DB: always, since a fresh DB has zero exercises. Also
 *     ingests the running-standards table (ingestRunStandards: must run before any run is seeded
 *     below, since recomputeRunRank returns null per category until it has rows). Catalog *images*
 *     are the one part of this that's expensive (network-fetched) and content-identical across
 *     every session, so they're skipped here unless the shared data/images/ dir (see dev-up.mjs)
 *     is still empty: first run on a machine pays that cost once, every session after reuses it
 *     instantly.
 *  2. A user profile: onboarding profile, owned equipment, gym/plate setup, a bodyweight trend,
 *     one custom exercise, three routines (Push/Pull/Bein Tag) with a mesocycle on one of them.
 *  3. ~4 weeks of workout history, fed through the real sync pipeline (applySyncBatch: the exact
 *     function packages/server/src/routes/sync.ts calls for a real client flush) so ranks, PRs,
 *     streaks, and XP all come out correctly derived rather than hand-computed here. Deliberately
 *     varied: some exercises get a corroborated (locked-in) peak, one is left uncorroborated on
 *     purpose, and one (chin-up) is trained early and then never again, so the current-vs-peak
 *     rank decay UI has something real to show too. Plus a short GPS-tracked run history (three 5k-
 *     category runs on different days at varied paces, corroborating a 5k peak, and one 8 km run
 *     that lands nearest the 10k category off its exact distance, exercising the Riegel-adjustment
 *     path) each run through the same plausibility-gate -> rank-recompute pipeline
 *     runImportService.ts's persistRun uses for a real import, plus one manually-logged run (no
 *     route/HR/elevation, per POST /api/runs' actual manual-entry contract, and: since a manual
 *     run has no run_points to rank-eligibility-check against: XP-only, no rank chip): so both
 *     the presence and the absence of GPS-derived rank/PR features are covered, not just the happy
 *     path. Also two planned routes, written straight through plannedRouteRepository (never via
 *     the OpenRouteService adapter, so this stays fully offline): one with "ors"-style full
 *     geometry, one left as an unresolved "straight"-line fallback: and the manual run above is
 *     linked to the first via plannedRouteId.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDb, OWNER_USER_ID, runMigrations, type LiftrDb } from "@liftr/db";

import { updateCatalog } from "../packages/ingest/src/catalogUpdate.js";
import { loadCatalog, resolveCatalog } from "../packages/ingest/src/ingestCatalog.js";
import { ingestRunStandards } from "../packages/ingest/src/ingestRunStandards.js";
import { ensureCatalogImages } from "./lib/ensureCatalogImages.js";
import { writeSeedCache } from "./lib/seedCache.mjs";
import { DEV_OWNER_PASSWORD } from "./lib/devOwner.mjs";

import { setUserPassword } from "../packages/server/src/repositories/authRepository.js";
import { hashPassword } from "../packages/server/src/lib/passwords.js";
import { SETTING_KEYS, writeSetting } from "../packages/server/src/repositories/settingsRepository.js";
import { upsertBodyweightLog } from "../packages/server/src/repositories/bodyweightRepository.js";
import { insertCustomExercise } from "../packages/server/src/repositories/exerciseRepository.js";
import { insertRoutine, insertRoutineExercises, type RoutineExerciseInput } from "../packages/server/src/repositories/routineRepository.js";
import { insertMesocycle } from "../packages/server/src/repositories/mesocycleRepository.js";
import { insertRun, insertRunPoints, updateRunPlausibilityMultiplier } from "../packages/server/src/repositories/runRepository.js";
import { insertPlannedRoute, insertPlannedRoutePoints } from "../packages/server/src/repositories/plannedRouteRepository.js";
import { applySyncBatch, type SyncItem } from "../packages/server/src/services/syncService.js";
import { rebuildAllHistory } from "../packages/server/src/services/historyRebuildService.js";
import { recomputeRunRank } from "../packages/server/src/services/runRankService.js";
import type { GymSetup } from "@liftr/shared";
import {
  cardioActivity,
  computeRunPlausibility,
  isRankEligible,
  pathDistanceM,
  runRankValue,
  type ActivityType,
  type RankBucket,
  type RankedActivityType,
  type RunPoint,
} from "@liftr/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const CATALOG_PATH = path.join(repoRoot, "tools/catalog/curated.yaml");
const DB_PATH = process.env.LIFTR_DB_PATH;
const OFFLINE = process.env.LIFTR_SEED_OFFLINE === "1";
const IMAGES_DIR = process.env.LIFTR_IMAGES_DIR ?? path.join(repoRoot, "data/images");

if (!DB_PATH) throw new Error("LIFTR_DB_PATH must be set: run this via scripts/dev-up.mjs, not directly.");

const USER_ID = OWNER_USER_ID;
const BODYWEIGHT_KG = 82;

function daysAgo(n: number, hour = 18, minute = 0): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  d.setHours(hour, minute, 0, 0);
  return d;
}

function round25(kg: number): number {
  return Math.round(kg / 2.5) * 2.5;
}

async function ensureCatalog(db: LiftrDb) {
  console.log("  loading tools/catalog/curated.yaml...");
  const entries = await loadCatalog(CATALOG_PATH);
  // LIFTR_SEED_OFFLINE=1 (CI) skips every third-party fetch: equipment sources fall back to the catalog's own rules and no images are downloaded.
  updateCatalog(db, entries, OFFLINE ? { equipmentBySlug: new Map(), wgerIndex: null } : await resolveCatalog(entries));
  // Must run before any run is seeded below: recomputeRunRank returns null for every category
  // until run_standards has rows (see runRankService.ts's own guard), which would otherwise leave
  // the seeded run history with zero rank/PR content.
  await ingestRunStandards(db);
  console.log(`  catalog + standards + run standards ingested (${entries.length} exercises).`);

  if (!OFFLINE) await ensureCatalogImages(CATALOG_PATH, IMAGES_DIR);
}

async function seedProfile(db: LiftrDb) {
  await writeSetting(db, USER_ID, SETTING_KEYS.profile, {
    sex: "male",
    birthYear: 1994,
    experienceLevel: "intermediate",
    workoutsPerWeek: 4,
  });

  // Must cover every support-equipment requirement the seeded routines/history actually trigger
  // (deriveRequirements() in @liftr/shared/equipment/requirements.ts): bench-press needs "bench",
  // back-squat/overhead-press need "rack", pullup/chinup need "pullup-bar", dip needs "dip-bars".
  // Omitting any of these makes "Nur machbare Übungen" hide exercises the seeded user actually
  // has real logged history for (see UX-11).
  await writeSetting(db, USER_ID, SETTING_KEYS.ownedEquipment, [
    "barbell",
    "dumbbell",
    "bodyweight",
    "cable",
    "machine",
    "bench",
    "rack",
    "pullup-bar",
    "dip-bars",
  ]);

  const gymSetup: GymSetup = {
    barWeights: { barbell: 20 },
    plates: [
      { weightKg: 25, count: 4 },
      { weightKg: 20, count: 2 },
      { weightKg: 10, count: 4 },
      { weightKg: 5, count: 4 },
      { weightKg: 2.5, count: 4 },
      { weightKg: 1.25, count: 2 },
    ],
  };
  await writeSetting(db, USER_ID, SETTING_KEYS.gymSetup, gymSetup);

  // A gently rising trend over the last month, logged every ~3 days (not daily: realistic).
  const start = 80.5;
  const end = BODYWEIGHT_KG;
  const logDays = [27, 24, 21, 18, 15, 12, 9, 6, 3, 0];
  for (let i = 0; i < logDays.length; i++) {
    const weightKg = Math.round((start + ((end - start) * i) / (logDays.length - 1)) * 10) / 10;
    const date = daysAgo(logDays[i]!).toISOString().slice(0, 10);
    await upsertBodyweightLog(db, USER_ID, date, weightKg);
  }
  console.log(`  profile, equipment, gym setup, and a ${logDays.length}-entry bodyweight trend seeded.`);
}

async function findExerciseId(db: LiftrDb, slug: string): Promise<string> {
  const row = await db.query.exercises.findFirst({ where: (e, { eq }) => eq(e.slug, slug) });
  if (!row) throw new Error(`seed-mock-data: catalog exercise "${slug}" not found after ingest`);
  return row.id;
}

interface PlannedSet {
  reps: number;
  weightKg: number | null;
  kind: "normal" | "warmup";
}

interface PlannedExercise {
  slug: string;
  isCustom?: boolean;
  sets: PlannedSet[];
}

interface PlannedSession {
  daysAgo: number;
  routineName: RoutineName;
  exercises: PlannedExercise[];
}

type RoutineName = "Push Tag" | "Pull Tag" | "Bein Tag";
const CUSTOM_EXERCISE_SLUG = "face-pull-cable";

/** Barbell working sets, with one light warmup set in front: weightKg step-repeats every other
 *  occurrence so the exercise gets a real corroborated (locked-in) peak, per ADR-0005. */
function barbellSets(occurrence: number, bwMultiplierAtStep: (step: number) => number, reps: number): PlannedSet[] {
  const step = Math.floor(occurrence / 2);
  const working = round25(BODYWEIGHT_KG * bwMultiplierAtStep(step));
  return [
    { reps: 8, weightKg: round25(working * 0.5), kind: "warmup" },
    { reps, weightKg: working, kind: "normal" },
    { reps, weightKg: working, kind: "normal" },
    { reps, weightKg: working, kind: "normal" },
  ];
}

/** overhead-press deliberately never repeats a weight (step === occurrence, not floor(occ/2)):
 *  the one exercise in this seed left with an uncorroborated, still-pending peak. */
function overheadPressSets(occurrence: number): PlannedSet[] {
  const working = round25(BODYWEIGHT_KG * (0.45 + occurrence * 0.05));
  return [
    { reps: 8, weightKg: round25(working * 0.5), kind: "warmup" },
    { reps: 5, weightKg: working, kind: "normal" },
    { reps: 5, weightKg: working, kind: "normal" },
    { reps: 5, weightKg: working, kind: "normal" },
  ];
}

/** Bodyweight rep-based movement: reps step-repeat the same way barbellSets' weight does. */
function bodyweightRepSets(occurrence: number, repsAtStep: number[], addedWeightKg: number | null = null): PlannedSet[] {
  const step = Math.floor(occurrence / 2);
  const reps = repsAtStep[step] ?? repsAtStep[repsAtStep.length - 1]!;
  return [
    { reps, weightKg: addedWeightKg, kind: "normal" },
    { reps, weightKg: addedWeightKg, kind: "normal" },
    { reps, weightKg: addedWeightKg, kind: "normal" },
  ];
}

function buildSessionPlan(): PlannedSession[] {
  const dayTypes: ("push" | "pull" | "legs")[] = ["push", "pull", "legs", "push", "pull", "legs", "push", "pull", "legs", "push", "pull", "legs"];
  const sessionDaysAgo = [26, 23, 20, 18, 15, 13, 10, 8, 5, 3, 1, 0];

  let pushOcc = 0;
  let pullOcc = 0;
  let legsOcc = 0;
  let deadliftOcc = 0;

  const sessions: PlannedSession[] = [];
  for (let i = 0; i < dayTypes.length; i++) {
    const dayType = dayTypes[i]!;
    if (dayType === "push") {
      const occ = pushOcc++;
      sessions.push({
        daysAgo: sessionDaysAgo[i]!,
        routineName: "Push Tag",
        exercises: [
          { slug: "bench-press", sets: barbellSets(occ, (s) => 0.95 + s * 0.1, 5) },
          { slug: "overhead-press", sets: overheadPressSets(occ) },
          { slug: "dip", sets: bodyweightRepSets(occ, [10, 13], occ === 3 ? 5 : null) },
        ],
      });
    } else if (dayType === "pull") {
      const occ = pullOcc++;
      const exercises: PlannedExercise[] = [
        { slug: "barbell-row", sets: barbellSets(occ, (s) => 0.7 + s * 0.1, 8) },
        { slug: "pullup", sets: bodyweightRepSets(occ, [6, 8]) },
      ];
      // Last pull session also debuts the custom exercise, so it shows up in history/ranks UI.
      if (occ === 3) {
        exercises.push({
          slug: CUSTOM_EXERCISE_SLUG,
          isCustom: true,
          sets: [
            { reps: 15, weightKg: 15, kind: "normal" },
            { reps: 15, weightKg: 15, kind: "normal" },
            { reps: 15, weightKg: 15, kind: "normal" },
          ],
        });
      }
      sessions.push({ daysAgo: sessionDaysAgo[i]!, routineName: "Pull Tag", exercises });
    } else {
      const occ = legsOcc++;
      const exercises: PlannedExercise[] = [{ slug: "back-squat", sets: barbellSets(occ, (s) => 1.3 + s * 0.15, 5) }];
      // Deadlift every other legs day: realistic programming, and (with only 2 total sessions at
      // the same weight) still ends up corroborated.
      if (occ % 2 === 0) {
        exercises.push({ slug: "deadlift", sets: barbellSets(deadliftOcc++, () => 1.6, 5) });
      }
      sessions.push({ daysAgo: sessionDaysAgo[i]!, routineName: "Bein Tag", exercises });
    }
  }

  // Chin-up: trained twice, early, then never again: enough to corroborate a peak (ADR-0005),
  // then left well past the 21-day decay grace period so current-vs-peak actually diverges.
  sessions.push({ daysAgo: 40, routineName: "Pull Tag", exercises: [{ slug: "chinup", sets: bodyweightRepSets(0, [7]) }] });
  sessions.push({ daysAgo: 37, routineName: "Pull Tag", exercises: [{ slug: "chinup", sets: bodyweightRepSets(1, [7]) }] });

  return sessions;
}

async function seedRoutines(db: LiftrDb, customExerciseId: string): Promise<Record<RoutineName, string>> {
  const routineDefs: { name: RoutineName; exercises: { exerciseSlug: string; isCustom?: boolean; targetSets: RoutineExerciseInput["targetSets"] }[] }[] = [
    {
      name: "Push Tag",
      exercises: [
        { exerciseSlug: "bench-press", targetSets: [{ reps: 5, weightKg: 80 }, { reps: 5, weightKg: 80 }, { reps: 5, weightKg: 80 }] },
        { exerciseSlug: "overhead-press", targetSets: [{ reps: 5, weightKg: 45 }, { reps: 5, weightKg: 45 }, { reps: 5, weightKg: 45 }] },
        { exerciseSlug: "dip", targetSets: [{ reps: 12, weightKg: null }, { reps: 12, weightKg: null }, { reps: 12, weightKg: null }] },
      ],
    },
    {
      name: "Pull Tag",
      exercises: [
        { exerciseSlug: "barbell-row", targetSets: [{ reps: 8, weightKg: 65 }, { reps: 8, weightKg: 65 }, { reps: 8, weightKg: 65 }] },
        { exerciseSlug: "pullup", targetSets: [{ reps: 8, weightKg: null }, { reps: 8, weightKg: null }, { reps: 8, weightKg: null }] },
        { exerciseSlug: CUSTOM_EXERCISE_SLUG, isCustom: true, targetSets: [{ reps: 15, weightKg: 15 }, { reps: 15, weightKg: 15 }, { reps: 15, weightKg: 15 }] },
      ],
    },
    {
      name: "Bein Tag",
      exercises: [
        { exerciseSlug: "back-squat", targetSets: [{ reps: 5, weightKg: 120 }, { reps: 5, weightKg: 120 }, { reps: 5, weightKg: 120 }] },
        { exerciseSlug: "deadlift", targetSets: [{ reps: 5, weightKg: 130 }, { reps: 5, weightKg: 130 }, { reps: 5, weightKg: 130 }] },
      ],
    },
  ];

  const routineIds = {} as Record<RoutineName, string>;
  for (let i = 0; i < routineDefs.length; i++) {
    const def = routineDefs[i]!;
    const routine = await insertRoutine(db, USER_ID, def.name, i);
    routineIds[def.name] = routine.id;

    const exerciseInputs: RoutineExerciseInput[] = [];
    for (let j = 0; j < def.exercises.length; j++) {
      const e = def.exercises[j]!;
      const exerciseId = e.isCustom ? customExerciseId : await findExerciseId(db, e.exerciseSlug);
      exerciseInputs.push({ exerciseId, orderIndex: j, targetSets: e.targetSets });
    }
    await insertRoutineExercises(db, routine.id, exerciseInputs);
  }

  await insertMesocycle(db, routineIds["Bein Tag"], 6, [70, 80, 85, 90, 95, 60]);
  console.log(`  ${routineDefs.length} routines seeded (Push/Pull/Bein Tag), with a 6-week mesocycle on Bein Tag.`);
  return routineIds;
}

/** Two routes writing straight through plannedRouteRepository: must NEVER call ORS (this script
 *  has to work fully offline, same as its existing image-fetch step already treats network as
 *  optional). Reuses seedRankedGpsRun's 52.4732/13.4021 Tempelhof coordinates so the mock data reads as
 *  one person's neighborhood. Returns the "ors" route's id so the manual run below can link to it. */
async function seedPlannedRoutes(db: LiftrDb): Promise<string> {
  const waypointCount = 8;
  const waypoints = Array.from({ length: waypointCount }, (_, i) => {
    const angle = (i / waypointCount) * 2 * Math.PI;
    return { lat: 52.4732 + Math.sin(angle) * 0.004, lon: 13.4021 + Math.cos(angle) * 0.006 };
  });
  const orsRoute = await insertPlannedRoute(db, USER_ID, {
    name: "Tempelhof-Runde",
    orderIndex: 0,
    waypoints,
    distanceM: 6400,
    elevationGainM: 34,
    geometrySource: "ors",
    computedAt: new Date(),
  });
  // Real ORS output is a much denser polyline than the sparse user-placed waypoints it's snapped
  // from: interpolate a couple of lerp'd points between each consecutive waypoint pair (plus the
  // closing segment back to the start, since this is a loop) so the seeded "ors" route's points
  // array is genuinely denser than its waypoints array, not just a copy of them. Not
  // geographically accurate (straight lerp, not road-snapped): this is mock data, it only needs
  // to be structurally representative of "denser than waypoints".
  const INTERPOLATED_PER_SEGMENT = 2;
  const orsPoints: { idx: number; lat: number; lon: number; ele: number }[] = [];
  for (let i = 0; i < waypoints.length; i++) {
    const from = waypoints[i]!;
    const to = waypoints[(i + 1) % waypoints.length]!;
    const steps = i === waypoints.length - 1 ? INTERPOLATED_PER_SEGMENT : INTERPOLATED_PER_SEGMENT + 1;
    for (let s = 0; s < steps; s++) {
      const t = s / (INTERPOLATED_PER_SEGMENT + 1);
      orsPoints.push({
        idx: orsPoints.length,
        lat: from.lat + (to.lat - from.lat) * t,
        lon: from.lon + (to.lon - from.lon) * t,
        ele: 40 + Math.sin(orsPoints.length) * 3,
      });
    }
  }
  await insertPlannedRoutePoints(db, orsRoute.id, orsPoints);

  // A second route covers what the feature *can't* show: no ORS key, so a real straight-line
  // fallback, same reasoning that already put a manual run alongside the GPS run in this script.
  const parkweg = [{ lat: 52.4732, lon: 13.4021 }, { lat: 52.478, lon: 13.4021 }, { lat: 52.478, lon: 13.409 }];
  const straightRoute = await insertPlannedRoute(db, USER_ID, {
    name: "Parkweg (ungeprüft)",
    orderIndex: 1,
    waypoints: parkweg,
    distanceM: pathDistanceM(parkweg),
    elevationGainM: null,
    geometrySource: "straight",
    computedAt: new Date(),
  });
  await insertPlannedRoutePoints(db, straightRoute.id, parkweg.map((w, idx) => ({ idx, lat: w.lat, lon: w.lon, ele: null })));

  console.log("  2 planned routes seeded (Tempelhof-Runde: ors, Parkweg: straight-line fallback).");
  return orsRoute.id;
}

async function seedWorkoutHistory(db: LiftrDb, routineIds: Record<RoutineName, string>, customExerciseId: string) {
  const plan = buildSessionPlan();
  let workoutCount = 0;
  let setCount = 0;

  for (const session of plan) {
    const workoutId = randomUUID();
    const startedAt = daysAgo(session.daysAgo, 18, 0);

    const exerciseIdBySlug = new Map<string, string>();
    for (const ex of session.exercises) {
      exerciseIdBySlug.set(ex.slug, ex.isCustom ? customExerciseId : await findExerciseId(db, ex.slug));
    }

    const workoutExercises = session.exercises.map((ex, idx) => ({
      id: randomUUID(),
      exerciseId: exerciseIdBySlug.get(ex.slug)!,
      orderIndex: idx,
    }));

    const items: SyncItem[] = [
      {
        clientId: randomUUID(),
        type: "start_workout",
        payload: { id: workoutId, routineId: routineIds[session.routineName] ?? null, startedAt, exercises: workoutExercises },
      },
    ];

    let setOffsetSeconds = 0;
    for (let i = 0; i < session.exercises.length; i++) {
      const ex = session.exercises[i]!;
      const workoutExerciseId = workoutExercises[i]!.id;
      for (let setIndex = 0; setIndex < ex.sets.length; setIndex++) {
        const set = ex.sets[setIndex]!;
        setOffsetSeconds += 90;
        items.push({
          clientId: randomUUID(),
          type: "log_set",
          payload: {
            workoutExerciseId,
            setIndex,
            weightKg: set.weightKg,
            reps: set.reps,
            kind: set.kind,
            loggedAt: new Date(startedAt.getTime() + setOffsetSeconds * 1000),
          },
        });
        setCount++;
      }
    }

    // The newest session also logs a mistyped set (a 200 kg typo) and takes it back, so the undo
    // path (delete_set) runs through the real pipeline and leaves ranks and PRs untouched.
    if (session.daysAgo === Math.min(...plan.map((p) => p.daysAgo))) {
      const typoClientId = randomUUID();
      items.push(
        {
          clientId: typoClientId,
          type: "log_set",
          payload: {
            workoutExerciseId: workoutExercises[0]!.id,
            setIndex: session.exercises[0]!.sets.length,
            weightKg: 200,
            reps: 5,
            kind: "normal",
            loggedAt: new Date(startedAt.getTime() + (setOffsetSeconds + 60) * 1000),
          },
        },
        { clientId: randomUUID(), type: "delete_set", payload: { workoutId, setClientId: typoClientId } },
      );
    }

    const endedAt = new Date(startedAt.getTime() + (setOffsetSeconds + 300) * 1000);
    items.push({
      clientId: randomUUID(),
      type: "finish_workout",
      payload: { workoutId, endedAt, pausedSeconds: 0 },
    });

    const results = await applySyncBatch(db, USER_ID, items);
    const errors = results.filter((r) => r.status === "error");
    if (errors.length > 0) {
      throw new Error(`seed-mock-data: sync errors on session ${session.daysAgo}d ago: ${JSON.stringify(errors)}`);
    }
    workoutCount++;
  }

  console.log(`  ${workoutCount} finished workouts seeded (${setCount} sets) across 3 routines, spanning the last 40 days.`);
}

/** Berlin-Tempelhof loop coordinates shared by every seeded GPS run below: same neighborhood as
 *  seedPlannedRoutes, so the mock data reads as one person's usual running spot. */
const RUN_CENTER_LAT = 52.4732;
const RUN_CENTER_LON = 13.4021;
const METERS_PER_DEG_LAT = 111_320;

/** Builds a closed circular loop of `pointCount` points whose real path length (as
 *  `pathDistanceM`/the plausibility gate's own distance-mismatch check would recompute it) is
 *  close to `distanceM`: unlike a loop with a fixed radius reused across differently-sized runs,
 *  which would trip `computeRunPlausibility`'s distance-mismatch heuristic for anything but one
 *  specific distance. Radius is derived from the target circumference (distanceM = 2*pi*r). */
function loopPoints(distanceM: number, durationS: number, startedAt: Date, avgHr: number, pointCount = 24): (RunPoint & { idx: number })[] {
  const radiusM = distanceM / (2 * Math.PI);
  const latDeg = radiusM / METERS_PER_DEG_LAT;
  const lonDeg = radiusM / (METERS_PER_DEG_LAT * Math.cos((RUN_CENTER_LAT * Math.PI) / 180));
  const stepS = durationS / pointCount;

  return Array.from({ length: pointCount }, (_, i) => {
    const angle = (i / pointCount) * 2 * Math.PI;
    return {
      idx: i,
      t: startedAt.getTime() + i * stepS * 1000,
      lat: RUN_CENTER_LAT + Math.sin(angle) * latDeg,
      lon: RUN_CENTER_LON + Math.cos(angle) * lonDeg,
      ele: 45 + Math.sin(angle * 2) * 3,
      hr: avgHr + Math.round(Math.sin(angle) * 8),
    };
  });
}

interface RankedGpsRunInput {
  name: string;
  daysAgo: number;
  hour: number;
  minute: number;
  distanceM: number;
  durationS: number;
  avgHr: number;
  elevationGainM: number;
  /** Defaults to "run" so every existing call site is unaffected. */
  activityType?: RankedActivityType;
  /** GPS fixes in the track; defaults to 24. A fix every 15 s is a sparse track. */
  pointCount?: number;
}

/** Inserts one GPS-tracked activity + its points, then runs it through the exact same
 *  plausibility-gate -> rank-recompute pipeline `runImportService.ts`'s `persistRun` uses for a
 *  real GPX/FIT/Health Connect import: this is the piece the original single-run seed skipped,
 *  which is why no amount of seeded run history ever produced rank/PR content before
 *  (recomputeRunRank was simply never called). Requires run_standards already ingested (see
 *  ensureCatalog) and the profile's sex already written (see seedProfile), since recomputeRunRank
 *  reads both. Works for any ranked activity type: running Riegel-normalizes onto a distance
 *  category, walking/hiking rank on raw average speed in the single "all" bucket (see
 *  cardioActivities.ts): recomputeRunRank itself decides which, this function just picks the
 *  right bucket to pass it. A sub-floor walk/hike (below its activity's minDistanceM/minDurationS)
 *  still goes through this same path; recomputeRunRank's own eligibility filter is what produces
 *  no rank row for it, exactly like the real import path. */
async function seedRankedGpsRun(db: LiftrDb, input: RankedGpsRunInput) {
  const activityType = input.activityType ?? "run";
  const startedAt = daysAgo(input.daysAgo, input.hour, input.minute);
  const points = loopPoints(input.distanceM, input.durationS, startedAt, input.avgHr, input.pointCount);

  const run = await insertRun(db, USER_ID, {
    source: "gpx",
    activityType,
    name: input.name,
    startedAt,
    clientId: randomUUID(),
    distanceM: input.distanceM,
    durationS: input.durationS,
    avgPaceSPerKm: Math.round(input.durationS / (input.distanceM / 1000)),
    avgHr: input.avgHr,
    elevationGainM: input.elevationGainM,
  });
  await insertRunPoints(db, run.id, points);

  const plausibility = computeRunPlausibility({
    distanceM: input.distanceM,
    durationS: input.durationS,
    points,
    activityType,
  });
  await updateRunPlausibilityMultiplier(db, run.id, plausibility.multiplier);

  const rankMode = cardioActivity(activityType).rank.mode;
  const bucket: RankBucket = rankMode === "distance-ladder" ? runRankValue(input.distanceM, input.durationS).category : "all";
  const speedMps = input.distanceM / input.durationS;
  // Same gate as the real import: a run under the ranking minimum never reaches the recompute.
  const result = isRankEligible(activityType, input.distanceM, input.durationS)
    ? await recomputeRunRank(db, USER_ID, bucket, activityType, plausibility.multiplier, plausibility.reason)
    : null;

  const flag = plausibility.reason ? ` [${plausibility.reason}]` : "";
  const rankNote = result ? `category ${bucket}, ${speedMps.toFixed(2)} m/s` : "below rank-eligibility floor: XP only";
  console.log(
    `  ${activityType} "${input.name}" seeded (${(input.distanceM / 1000).toFixed(1)} km, ${rankNote}, ` +
      `plausibility ${plausibility.multiplier.toFixed(2)}${flag}).`,
  );
}

/** For "other" cardio (cycling, rowing, ...): inserted + point-populated the same way, but never
 *  runs the plausibility/rank pipeline at all: mirrors `runImportService.ts`'s `persistRun`,
 *  whose rank block is gated on `cardioActivity(activityType).rank.mode !== "none"` and "other"
 *  is the one activity whose mode is "none". XP/streak still apply (computed at read time from
 *  the `runs` row itself, same as every other activity: see runXp.ts's "no XP ledger" note). */
async function seedOtherCardio(db: LiftrDb, input: {
  name: string;
  daysAgo: number;
  hour: number;
  minute: number;
  distanceM: number;
  durationS: number;
  avgHr: number;
}) {
  const activityType: ActivityType = "other";
  const startedAt = daysAgo(input.daysAgo, input.hour, input.minute);
  const points = loopPoints(input.distanceM, input.durationS, startedAt, input.avgHr);

  const run = await insertRun(db, USER_ID, {
    source: "gpx",
    activityType,
    name: input.name,
    startedAt,
    clientId: randomUUID(),
    distanceM: input.distanceM,
    durationS: input.durationS,
    avgPaceSPerKm: Math.round(input.durationS / (input.distanceM / 1000)),
    avgHr: input.avgHr,
    elevationGainM: null,
  });
  await insertRunPoints(db, run.id, points);

  console.log(`  other "${input.name}" seeded (${(input.distanceM / 1000).toFixed(1)} km, XP + streak only, no rank).`);
}

/** A short realistic GPS run history: three 5k-category runs (varied pace across different days,
 *  so the fastest gets corroborated per ADR-0005's same-band-different-day rule) plus one 8 km run
 * : nearest to the 10k category but off its exact distance, so it exercises the Riegel-adjustment
 *  path (runRankValue/riegel.ts) rather than landing on a category's exact distance like the others.
 *  Together this covers >= 2 categories, at least one corroborated peak, and the Riegel path, per
 *  this task's brief. */
async function seedRunHistory(db: LiftrDb) {
  await seedRankedGpsRun(db, {
    name: "5k Trainingslauf",
    daysAgo: 18,
    hour: 7,
    minute: 15,
    distanceM: 5000,
    durationS: 1550, // ~25:50 -> 3.226 m/s
    avgHr: 150,
    elevationGainM: 15,
  });
  await seedRankedGpsRun(db, {
    name: "8km Tempolauf",
    daysAgo: 12,
    hour: 7,
    minute: 0,
    distanceM: 8000, // nearest category is 10k (|8000-10000|=2000 < |8000-5000|=3000): Riegel-adjusted, not an exact-distance run
    durationS: 2480, // ~41:20
    avgHr: 158,
    elevationGainM: 22,
  });
  await seedRankedGpsRun(db, {
    name: "5k Wiederholung",
    daysAgo: 6,
    hour: 7,
    minute: 15,
    distanceM: 5000,
    durationS: 1500, // ~25:00 -> 3.333 m/s, a new best on a different day than the run below
    avgHr: 153,
    elevationGainM: 15,
  });
  await seedRankedGpsRun(db, {
    name: "Feierabendlauf",
    daysAgo: 1,
    hour: 18,
    minute: 30,
    // Same distance/duration as "5k Wiederholung" above (3.333 m/s): an exact tie, not just a
    // close pace, so it's guaranteed to resolve to the identical tier/division/lp on a different
    // day and satisfy ratchetPeak's isCorroborated check (band-position comparison, not raw-speed
    // equality), rather than leaving corroboration to chance the way a merely-similar pace would.
    distanceM: 5000,
    durationS: 1500, // ~25:00 -> 3.333 m/s, same band as "5k Wiederholung" on a different day -> corroborates the 5k peak
    avgHr: 152,
    elevationGainM: 18,
  });
  // Under the ranking minimum (1287 m): earns XP and shows in history, no rank and no record.
  await seedRankedGpsRun(db, {
    name: "Kurzer Sprint",
    daysAgo: 2,
    hour: 12,
    minute: 10,
    distanceM: 1000,
    durationS: 240,
    avgHr: 170,
    elevationGainM: 3,
  });
  // A fix every 15 s: the distance must survive a sparse track.
  await seedRankedGpsRun(db, {
    name: "Lauf mit 15-s-Track",
    daysAgo: 9,
    hour: 17,
    minute: 45,
    distanceM: 4000,
    durationS: 1305,
    avgHr: 148,
    elevationGainM: 10,
    pointCount: 87,
  });
}

/** Mirrors POST /api/runs' manual-entry path (runImportService.ts's logManualRun): no
 *  RunPoint rows at all (no map, no replay, no HR/elevation), pace derived from distance/duration
 * : the "what a manual entry can't do that a GPS import can" feature-coverage counterpart to
 *  the seeded GPS run history. Name left null on purpose: a real manual entry has no title unless the user types
 *  one, so this also exercises the unnamed-run display state. */
async function seedManualRun(db: LiftrDb, plannedRouteId: string) {
  const startedAt = daysAgo(3, 6, 45);
  const distanceM = 8000;
  const durationS = 2460; // 41 min

  await insertRun(db, USER_ID, {
    source: "manual",
    activityType: "run",
    name: null,
    startedAt,
    clientId: randomUUID(),
    distanceM,
    durationS,
    avgPaceSPerKm: durationS / (distanceM / 1000),
    plannedRouteId,
  });
  console.log(`  Manual run seeded (${(distanceM / 1000).toFixed(1)} km, no GPS points) linked to planned route ${plannedRouteId}.`);
}

/** More than one page of runs (GET /api/runs pages at 50): the oldest runs sit behind the first
 *  page, so paging is visible in a dev session. Manual runs, so no GPS points and a cheap seed. */
async function seedOlderRuns(db: LiftrDb) {
  const count = 60;
  for (let i = 0; i < count; i++) {
    const distanceM = 4000 + (i % 7) * 500;
    const durationS = Math.round((distanceM / 1000) * (330 + (i % 5) * 12));
    await insertRun(db, USER_ID, {
      source: "manual",
      activityType: "run",
      name: `Älterer Lauf ${count - i}`,
      startedAt: daysAgo(30 + i * 2, 6, 30),
      clientId: randomUUID(),
      distanceM,
      durationS,
      avgPaceSPerKm: durationS / (distanceM / 1000),
    });
  }
  console.log(`  ${count} older manual runs seeded (a second page of GET /api/runs).`);
}

/** Walk/hike/other cardio history: exercises the new single-speed rank buckets, the
 *  rank-eligibility floor, and "other"'s XP-only path. Mirrors seedRunHistory's "same band,
 *  different day" corroboration trick for the walk peak. */
async function seedCardioHistory(db: LiftrDb) {
  // Two walks at the same pace on different days -> a corroborated walk peak, same trick
  // seedRunHistory uses for its 5k peak.
  await seedRankedGpsRun(db, {
    name: "Abendspaziergang",
    daysAgo: 9,
    hour: 19,
    minute: 0,
    distanceM: 5000,
    durationS: 3600, // ~1.39 m/s
    avgHr: 105,
    elevationGainM: 8,
    activityType: "walk",
  });
  await seedRankedGpsRun(db, {
    name: "Sonntagsspaziergang",
    daysAgo: 2,
    hour: 10,
    minute: 30,
    distanceM: 5000,
    durationS: 3600, // same pace, different day -> corroborates the walk peak
    avgHr: 103,
    elevationGainM: 8,
    activityType: "walk",
  });

  // A short walk below the rank-eligibility floor (< 1000m and < 600s): XP + streak only, no
  // rank row. Proves the floor without needing a dedicated code path in the seed script.
  await seedRankedGpsRun(db, {
    name: "Kurzer Gang zum Briefkasten",
    daysAgo: 4,
    hour: 8,
    minute: 15,
    distanceM: 400,
    durationS: 300,
    avgHr: 95,
    elevationGainM: 1,
    activityType: "walk",
  });

  // One hike, well clear of its own (higher) floor. Deliberately a single day, unlike the two
  // corroborating walks above: this is what exercises RankProgress's "Vorläufig" caption
  // (no peak yet) in the seeded dashboard, while the walk section shows the corroborated,
  // non-provisional peak state.
  await seedRankedGpsRun(db, {
    name: "Waldwanderung",
    daysAgo: 15,
    hour: 9,
    minute: 0,
    distanceM: 9000,
    durationS: 8100, // ~1.11 m/s
    avgHr: 118,
    elevationGainM: 210,
    activityType: "hike",
  });

  // "other": earns XP + streak, never a rank ladder: no honest standards data for cycling exists.
  await seedOtherCardio(db, {
    name: "Radtour",
    daysAgo: 7,
    hour: 16,
    minute: 0,
    distanceM: 20_000,
    durationS: 3000,
    avgHr: 128,
  });
}

async function main() {
  const db = createDb(DB_PATH!);
  runMigrations(db);

  console.log("[seed] catalog...");
  await ensureCatalog(db);

  console.log("[seed] profile + equipment + bodyweight...");
  await seedProfile(db);

  console.log("[seed] custom exercise...");
  const customExercise = await insertCustomExercise(db, USER_ID, {
    slug: CUSTOM_EXERCISE_SLUG,
    name: "Face Pull (Kabel)",
    equipment: "cable",
    movementPattern: "pull",
    isBodyweight: false,
    muscleSlugs: [
      { slug: "front-delts", role: "primary" },
      { slug: "traps", role: "secondary" },
    ],
  });
  console.log(`  custom exercise "${customExercise.name}" seeded.`);

  console.log("[seed] routines + mesocycle...");
  const routineIds = await seedRoutines(db, customExercise.id);

  console.log("[seed] workout history (via the real sync pipeline)...");
  await seedWorkoutHistory(db, routineIds, customExercise.id);

  console.log("[seed] planned routes...");
  const plannedRouteId = await seedPlannedRoutes(db);

  console.log("[seed] runs (GPS history + manual entry)...");
  await seedRunHistory(db);
  await seedManualRun(db, plannedRouteId);
  await seedOlderRuns(db);

  console.log("[seed] cardio history (walk/hike/other)...");
  await seedCardioHistory(db);

  console.log("[seed] owner password...");
  await setUserPassword(db, USER_ID, await hashPassword(DEV_OWNER_PASSWORD));

  // The server's one-time recalculation would otherwise change this database at its first start.
  console.log("[seed] recalculating stored history (same as the server's one-time run)...");
  const rebuild = await rebuildAllHistory(db, {
    dbPath: DB_PATH!,
    // The server may have marked the empty database before this seed filled it.
    force: true,
    log: {
      info: (_details, message) => console.log(`  ${message}`),
      warn: (details, message) => console.warn(`  ${message}`, details),
      error: (details, message) => console.error(`  ${message}`, details),
    },
  });
  if (rebuild.status !== "done") throw new Error(`seed: recalculation ended with ${rebuild.status}`);

  console.log("[seed] done.");

  // Set by dev-up.mjs only on a seed-cache miss (see scripts/lib/seedCache.mjs): publishes this
  // freshly seeded database as the cached snapshot future dev-up.mjs runs can copy in directly
  // instead of re-running all of the above. wal_checkpoint(TRUNCATE) merges the WAL back into the
  // main db file first: createDb() runs in WAL mode, so a raw file copy without this would miss
  // whatever's still sitting in the -wal sidecar file.
  const cacheHash = process.env.LIFTR_SEED_CACHE_HASH;
  if (cacheHash) {
    db.$client.pragma("wal_checkpoint(TRUNCATE)");
    db.$client.close();
    writeSeedCache(repoRoot, cacheHash, DB_PATH!);
    console.log(`  seed cache updated (${cacheHash}).`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

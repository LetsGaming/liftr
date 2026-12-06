import { eq } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { exercises, standards } from "@liftr/db";
import { ANCHOR_STANDARDS, FEMALE_ANCHOR_STANDARDS, REP_STANDARDS, resolveRank } from "@liftr/shared";
import type { CatalogEntry } from "~ingest/catalogSchema.js";
import { loadCatalog } from "~ingest/ingestCatalog.js";
import { ingestStandards, resolveThresholds } from "~ingest/ingestStandards.js";
import { createTestDb } from "./helpers/testDb.js";

const SHIPPED_CATALOG = fileURLToPath(new URL("../../tools/catalog/curated.yaml", import.meta.url));

function entry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    slug: "back-squat",
    wgerId: null,
    freeExerciseDbId: null,
    wgerImageId: null,
    nameDe: "Kniebeuge",
    nameEn: "Back Squat",
    equipment: "barbell",
    requiresEquipment: null,
    movementPattern: "squat",
    primaryMuscles: [],
    secondaryMuscles: [],
    isBodyweight: false,
    bodyweightLeverage: null,
    anchor: null,
    ratio: null,
    trust: "derived",
    ...overrides,
  };
}

async function seedExercise(db: ReturnType<typeof createTestDb>, slug: string, isBodyweight = false) {
  const [row] = await db.insert(exercises).values({ slug, movementPattern: "squat", isBodyweight }).returning();
  return row!;
}

describe("ingestStandards", () => {
  it("writes an anchor lift's real thresholds for both sexes (male from ANCHOR_STANDARDS, female ratio-adjusted)", async () => {
    const db = createTestDb();
    await seedExercise(db, "back-squat");

    await ingestStandards(db, [entry({ slug: "back-squat" })]);

    const rows = await db.select().from(standards);
    const male = rows.filter((r) => r.sex === "male");
    const female = rows.filter((r) => r.sex === "female");
    expect(male).toHaveLength(ANCHOR_STANDARDS["back-squat"]!.length);
    expect(female).toHaveLength(FEMALE_ANCHOR_STANDARDS["back-squat"]!.length);
    expect(male.every((r) => r.metric === "load_ratio")).toBe(true);
    expect(male.every((r) => r.trust === "real")).toBe(true);
    // female thresholds are ratio-derived from the male anchor, so strictly lower at every division.
    const maleTotal = male.reduce((sum, r) => sum + r.threshold, 0);
    const femaleTotal = female.reduce((sum, r) => sum + r.threshold, 0);
    expect(femaleTotal).toBeLessThan(maleTotal);
  });

  it("writes bodyweight rep norms with metric 'reps', identical for both sexes (no sex-specific source yet)", async () => {
    const db = createTestDb();
    await seedExercise(db, "pushup", true);

    await ingestStandards(db, [entry({ slug: "pushup", isBodyweight: true, equipment: "bodyweight" })]);

    const rows = await db.select().from(standards);
    expect(rows).toHaveLength(REP_STANDARDS.pushup!.length * 2);
    expect(rows.every((r) => r.metric === "reps")).toBe(true);
    const male = rows.filter((r) => r.sex === "male").map((r) => r.threshold);
    const female = rows.filter((r) => r.sex === "female").map((r) => r.threshold);
    expect(female).toEqual(male);
  });

  it("derives a Tier B/C entry's thresholds from its anchor x ratio, downgrading trust to 'derived'", async () => {
    const db = createTestDb();
    const exercise = await seedExercise(db, "front-squat");

    await ingestStandards(db, [entry({ slug: "front-squat", anchor: "back-squat", ratio: 0.5, trust: "derived" })]);

    const rows = await db.select().from(standards).where(eq(standards.exerciseId, exercise.id));
    const male = rows.filter((r) => r.sex === "male");
    expect(male).toHaveLength(ANCHOR_STANDARDS["back-squat"]!.length);
    expect(male.every((r) => r.trust === "derived")).toBe(true);
    // threshold = anchor's threshold * ratio, division-for-division.
    const anchorSorted = [...ANCHOR_STANDARDS["back-squat"]!].sort((a, b) => a.threshold - b.threshold);
    const maleSorted = [...male].sort((a, b) => a.threshold - b.threshold);
    for (let i = 0; i < anchorSorted.length; i++) {
      expect(maleSorted[i]!.threshold).toBeCloseTo(anchorSorted[i]!.threshold * 0.5);
    }
  });

  it("downgrades trust to 'synthetic' when the catalog entry itself is marked synthetic", async () => {
    const db = createTestDb();
    await seedExercise(db, "goblet-squat");

    await ingestStandards(db, [entry({ slug: "goblet-squat", anchor: "back-squat", ratio: 0.3, trust: "synthetic" })]);

    const rows = await db.select().from(standards);
    expect(rows.every((r) => r.trust === "synthetic")).toBe(true);
  });

  it("warns and writes nothing for an entry with no anchor default and no anchor/ratio pair", async () => {
    const db = createTestDb();
    await seedExercise(db, "mystery-lift");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await ingestStandards(db, [entry({ slug: "mystery-lift" })]);

    expect(await db.select().from(standards)).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"mystery-lift" has no anchor/ratio'));
  });

  it("warns and writes nothing when the entry's exercise row doesn't exist yet (--catalog must run first)", async () => {
    const db = createTestDb();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await ingestStandards(db, [entry({ slug: "back-squat" })]);

    expect(await db.select().from(standards)).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"back-squat" not found in exercises table'));
  });

  it("is idempotent: re-running replaces this exercise's standards rather than duplicating them", async () => {
    const db = createTestDb();
    await seedExercise(db, "back-squat");

    await ingestStandards(db, [entry({ slug: "back-squat" })]);
    await ingestStandards(db, [entry({ slug: "back-squat" })]);

    const rows = await db.select().from(standards);
    expect(rows).toHaveLength(ANCHOR_STANDARDS["back-squat"]!.length + FEMALE_ANCHOR_STANDARDS["back-squat"]!.length);
  });

  it("ingest rejects a rep metric anchored on a load ratio", async () => {
    const db = createTestDb();
    await seedExercise(db, "back-squat");
    await seedExercise(db, "glute-bridge", true);

    const ingest = ingestStandards(db, [
      entry({ slug: "back-squat" }),
      entry({ slug: "glute-bridge", isBodyweight: true, anchor: "deadlift", ratio: 0.35 }),
    ]);

    await expect(ingest).rejects.toThrow('"glute-bridge" is ranked in reps but "deadlift" is a load ratio standard');
    expect(await db.select().from(standards)).toHaveLength(0);
  });

  it("rejects a load ratio metric anchored on a rep standard", async () => {
    const db = createTestDb();
    await seedExercise(db, "front-squat");

    const ingest = ingestStandards(db, [entry({ slug: "front-squat", anchor: "pushup", ratio: 1 })]);

    await expect(ingest).rejects.toThrow('"front-squat" is ranked as a load ratio but "pushup" is a rep standard');
  });

  it.each([
    ["glute-bridge", "pushup", 1.3],
    ["inverted-row", "pullup", 2],
  ])("12 reps of the shipped %s are not Apex", async (slug, anchor, ratio) => {
    const db = createTestDb();
    const exercise = await seedExercise(db, slug, true);
    const catalog = await loadCatalog(SHIPPED_CATALOG);

    await ingestStandards(db, catalog.filter((e) => e.slug === slug));

    const rows = await db.select().from(standards).where(eq(standards.exerciseId, exercise.id));
    for (const sex of ["male", "female"] as const) {
      const thresholds = rows.filter((r) => r.sex === sex);
      expect(thresholds.map((t) => t.threshold)).toEqual(REP_STANDARDS[anchor]!.map((t) => t.threshold * ratio));
      expect(thresholds.every((t) => t.metric === "reps")).toBe(true);
      expect(["initiate", "apprentice", "trainee"]).toContain(resolveRank(12, thresholds).tier);
    }
  });

  it("accepts every entry of the shipped catalog", async () => {
    const catalog = await loadCatalog(SHIPPED_CATALOG);

    for (const e of catalog) {
      expect(() => resolveThresholds(e, "male")).not.toThrow();
    }
  });
});

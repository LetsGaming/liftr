import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appMeta,
  createDb,
  exerciseMuscles,
  exercises,
  muscles,
  runMigrations,
  standards,
  type LiftrDb,
} from "@liftr/db";
import { resolveCatalog, type ResolvedCatalog } from "~ingest/ingestCatalog.js";
import type { CatalogEntry } from "~ingest/catalogSchema.js";
import { runBootstrap } from "~ingest/seedState.js";
import { createTestDb } from "./helpers/testDb.js";

interface Entry {
  slug: string;
  [field: string]: unknown;
}

const squat: Entry = {
  slug: "back-squat",
  nameDe: "Kniebeuge",
  nameEn: "Back Squat",
  movementPattern: "squat",
  equipment: "barbell",
  primaryMuscles: ["quads"],
  trust: "real",
};
const lunge: Entry = {
  slug: "lunge",
  nameDe: "Ausfallschritt",
  nameEn: "Lunge",
  movementPattern: "squat",
  equipment: "dumbbell",
  primaryMuscles: ["quads"],
  anchor: "back-squat",
  ratio: 0.5,
};
const bench: Entry = {
  slug: "bench-press",
  nameDe: "Bankdruecken",
  nameEn: "Bench Press",
  movementPattern: "push",
  equipment: "barbell",
  primaryMuscles: ["chest"],
  trust: "real",
};

let root: string;
let imagesDir: string;
let catalogPath: string;

// JSON is valid YAML.
const writeCatalog = (...entries: Entry[]) => writeFileSync(catalogPath, JSON.stringify({ exercises: entries }));

const offline = { resolveCatalog: (entries: CatalogEntry[]) => resolveCatalog(entries, []) };

const start = (db: LiftrDb, network = offline) => runBootstrap({ db, catalogPath, imagesDir, network });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "liftr-catalog-update-"));
  imagesDir = join(root, "data", "images");
  catalogPath = join(root, "curated.yaml");
  writeCatalog(squat, lunge);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/images/muscles/")) return { ok: true, text: async () => "<svg/>" };
      throw new Error(`offline: ${url}`);
    }),
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function exercise(db: LiftrDb, slug: string) {
  return db.select().from(exercises).where(eq(exercises.slug, slug)).get();
}

function thresholds(db: LiftrDb, slug: string) {
  return db
    .select({ sex: standards.sex, tier: standards.tier, division: standards.division, threshold: standards.threshold })
    .from(standards)
    .innerJoin(exercises, eq(standards.exerciseId, exercises.id))
    .where(eq(exercises.slug, slug))
    .all();
}

const topThreshold = (db: LiftrDb, slug: string) => Math.max(...thresholds(db, slug).map((r) => r.threshold));

const version = (db: LiftrDb) => db.select().from(appMeta).where(eq(appMeta.key, "catalogVersion")).get()?.value;

function muscleSlugs(db: LiftrDb, slug: string) {
  return db
    .select({ slug: muscles.slug })
    .from(exerciseMuscles)
    .innerJoin(muscles, eq(exerciseMuscles.muscleId, muscles.id))
    .innerJoin(exercises, eq(exerciseMuscles.exerciseId, exercises.id))
    .where(eq(exercises.slug, slug))
    .all()
    .map((r) => r.slug);
}

function logSet(db: LiftrDb, exerciseId: string) {
  db.$client.exec(`
    INSERT INTO users (id, username, name, role) VALUES ('u2', 'member', 'Member', 'member');
    INSERT INTO workouts (id, user_id, started_at, client_id) VALUES ('w1', 'u2', 2000, 'c1');
    INSERT INTO workout_exercises (id, workout_id, exercise_id) VALUES ('we1', 'w1', '${exerciseId}');
    INSERT INTO sets (id, user_id, workout_exercise_id, set_index, weight_kg, reps, logged_at, client_id)
      VALUES ('s1', 'u2', 'we1', 0, 80, 5, 3000, 'c2');
    INSERT INTO ranks (user_id, exercise_id, tier, division, lp, e1rm, trust, computed_at)
      VALUES ('u2', '${exerciseId}', 'trainee', 2, 10, 93, 'real', 3000);
    INSERT INTO prs (id, user_id, exercise_id, kind, value, set_id, achieved_at)
      VALUES ('p1', 'u2', '${exerciseId}', 'weight', 80, 's1', 3000);
  `);
}

const USER_TABLES = ["users", "workouts", "workout_exercises", "sets", "ranks", "prs"];
const userData = (db: LiftrDb) =>
  USER_TABLES.map((table) => db.$client.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

describe("catalog update at start", () => {
  it("upserts when the hash changes", async () => {
    const db = createTestDb();
    await start(db);
    const before = { id: exercise(db, "lunge")!.id, top: topThreshold(db, "lunge"), version: version(db) };
    writeFileSync(join(imagesDir, ".seeded-images"), "");

    writeCatalog(squat, { ...lunge, movementPattern: "hinge", primaryMuscles: ["glutes"], ratio: 0.8 }, bench);
    await start(db);

    expect(exercise(db, "lunge")).toMatchObject({ id: before.id, movementPattern: "hinge" });
    expect(muscleSlugs(db, "lunge")).toEqual(["glutes"]);
    expect(topThreshold(db, "lunge")).toBeCloseTo((before.top / 0.5) * 0.8, 1);
    expect(thresholds(db, "bench-press").length).toBeGreaterThan(0);
    expect(version(db)).not.toBe(before.version);
  });

  it("downloads images again when the catalog gains an exercise", async () => {
    const db = createTestDb();
    await start(db);
    writeFileSync(join(imagesDir, ".seeded-images"), "");
    const images = vi.fn(async () => 0);

    writeCatalog(squat, lunge, bench);
    await runBootstrap({ db, catalogPath, imagesDir, network: { ...offline, ingestImages: images } });

    expect(images).toHaveBeenCalledOnce();
  });

  it("does nothing when it matches", async () => {
    const db = createTestDb();
    await start(db);
    db.update(standards).set({ threshold: 999 }).run();
    const resolve = vi.fn(offline.resolveCatalog);

    await start(db, { resolveCatalog: resolve });

    expect(resolve).not.toHaveBeenCalled();
    expect(topThreshold(db, "back-squat")).toBe(999);
  });

  it("changes the version when only the derived thresholds differ", async () => {
    const db = createTestDb();
    await start(db);
    const before = version(db);

    writeCatalog(squat, { ...lunge, ratio: 0.6 });
    await start(db);

    expect(version(db)).not.toBe(before);
  });

  it("never deletes an exercise that has history", async () => {
    const db = createTestDb();
    await start(db);
    const removed = exercise(db, "lunge")!;
    logSet(db, removed.id);
    const before = { data: userData(db), thresholds: thresholds(db, "lunge"), muscles: muscleSlugs(db, "lunge") };

    writeCatalog(squat);
    await start(db);

    expect(exercise(db, "lunge")).toEqual(removed);
    expect(thresholds(db, "lunge")).toEqual(before.thresholds);
    expect(muscleSlugs(db, "lunge")).toEqual(before.muscles);
    expect(userData(db)).toEqual(before.data);
  });

  it("never overwrites a custom exercise whose slug the catalog now uses", async () => {
    const db = createTestDb();
    await start(db);
    db.$client.exec(`
      INSERT INTO exercises (id, slug, name, equipment, movement_pattern, is_custom)
        VALUES ('mine', 'bench-press', 'My press', 'machine', 'carry', 1);
    `);
    const custom = exercise(db, "bench-press")!;
    const biceps = db.select().from(muscles).where(eq(muscles.slug, "biceps")).get()!;
    db.insert(exerciseMuscles).values({ exerciseId: "mine", muscleId: biceps.id, role: "primary" }).run();

    writeCatalog(squat, lunge, bench);
    await start(db);
    await start(db);

    expect(exercise(db, "bench-press")).toEqual(custom);
    expect(muscleSlugs(db, "bench-press")).toEqual(["biceps"]);
    expect(thresholds(db, "bench-press")).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('"bench-press" is a custom exercise'));
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining("--catalog"));
  });

  it("keeps a retired muscle that a custom exercise uses", async () => {
    const db = createTestDb();
    await start(db);
    db.$client.exec(`
      INSERT INTO muscles (id, slug, svg_region_key) VALUES ('old', 'forearms', '99'), ('unused', 'neck', '98');
      INSERT INTO exercises (id, slug, name, movement_pattern, is_custom) VALUES ('mine', 'grip', 'Grip', 'carry', 1);
      INSERT INTO exercise_muscles (exercise_id, muscle_id, role) VALUES ('mine', 'old', 'primary');
      DELETE FROM app_meta;
    `);

    await start(db);

    expect(muscleSlugs(db, "grip")).toEqual(["forearms"]);
    expect(db.select().from(muscles).where(eq(muscles.slug, "neck")).all()).toEqual([]);
  });

  it("removes the photo marker before it commits a new exercise", async () => {
    const db = createTestDb();
    await start(db);
    writeFileSync(join(imagesDir, ".seeded-images"), "");
    db.$client.exec("CREATE TRIGGER fail BEFORE UPDATE ON app_meta BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const images = vi.fn(async () => 1);

    writeCatalog(squat, lunge, bench);
    await runBootstrap({ db, catalogPath, imagesDir, network: { ...offline, ingestImages: images } });

    expect(existsSync(join(imagesDir, ".seeded-images"))).toBe(false);
  });

  it("changes nothing when the photo marker cannot be removed", async () => {
    const db = createTestDb();
    await start(db);
    rmSync(join(imagesDir, ".seeded-images"));
    mkdirSync(join(imagesDir, ".seeded-images", "in-the-way"), { recursive: true });

    writeCatalog(squat, lunge, bench);
    await expect(start(db)).resolves.toBeUndefined();

    expect(exercise(db, "bench-press")).toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("catalog update failed"), expect.any(Error));
  });

  it("downloads no photo for a slug that a custom exercise holds", async () => {
    const db = createTestDb();
    db.$client.exec(
      "INSERT INTO exercises (id, slug, name, movement_pattern, is_custom) VALUES ('mine', 'bench-press', 'My press', 'push', 1)",
    );
    writeCatalog(squat, bench);
    const images = vi.fn(async (_entries: CatalogEntry[]) => 0);

    await runBootstrap({ db, catalogPath, imagesDir, network: { ...offline, ingestImages: images } });

    expect(images.mock.calls[0]![0].map((e) => e.slug)).toEqual(["back-squat"]);
  });

  it("keeps a retired muscle on an exercise that left the catalog, and prunes it once unused", async () => {
    const db = createTestDb();
    await start(db);
    db.$client.exec(`
      INSERT INTO muscles (id, slug, svg_region_key) VALUES ('old', 'forearms', '99');
      UPDATE exercise_muscles SET muscle_id = 'old';
    `);

    writeCatalog(squat);
    db.$client.exec("DELETE FROM app_meta");
    await start(db);

    expect(muscleSlugs(db, "lunge")).toEqual(["forearms"]);
    expect(muscleSlugs(db, "back-squat")).toEqual(["quads"]);

    db.$client.exec("DELETE FROM exercise_muscles WHERE muscle_id = 'old'; DELETE FROM app_meta");
    await start(db);

    expect(db.select().from(muscles).where(eq(muscles.slug, "forearms")).all()).toEqual([]);
  });

  it("removes the thresholds of an entry that no longer has a standard", async () => {
    const db = createTestDb();
    await start(db);

    writeCatalog(squat, { ...lunge, anchor: null, ratio: null });
    await start(db);

    expect(thresholds(db, "lunge")).toEqual([]);
    expect(thresholds(db, "back-squat").length).toBeGreaterThan(0);
  });

  it("does not ask the equipment sources when every entry names its equipment", async () => {
    await runBootstrap({ db: createTestDb(), catalogPath, imagesDir });

    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url.endsWith("/dist/exercises.json"))).toEqual([]);
  });

  it("asks wger again at later starts until it answers", async () => {
    const wger = { wgerIndex: new Map([["42", ["Dumbbell", "Bench"]]]) };
    const equipmentBySlug = new Map([["lunge", "dumbbell"]]);
    const unreachable = vi.fn(async () => ({ equipmentBySlug, wgerIndex: null }));
    writeCatalog({ ...lunge, wgerId: 42 });
    const db = createTestDb();
    await start(db, { resolveCatalog: unreachable });
    await start(db, { resolveCatalog: unreachable });
    expect(unreachable).toHaveBeenCalledTimes(2);
    expect(exercise(db, "lunge")!.requiredEquipment).not.toContain("bench");

    const reachable = vi.fn(async () => ({ equipmentBySlug, ...wger }));
    await start(db, { resolveCatalog: reachable });
    await start(db, { resolveCatalog: reachable });

    expect(reachable).toHaveBeenCalledOnce();
    expect(exercise(db, "lunge")!.requiredEquipment).toContain("bench");
  });

  it.each([
    ["a write fails", () => writeCatalog(squat, { ...lunge, movementPattern: "hinge", ratio: 0.8 }, bench)],
    ["the catalog is rejected", () => writeCatalog(squat, { ...lunge, movementPattern: "hinge", isBodyweight: true })],
  ])("keeps the old catalog complete and still starts when %s", async (_case, change) => {
    const db = createTestDb();
    await start(db);
    db.$client.exec(`
      CREATE TRIGGER fail_late BEFORE UPDATE ON app_meta BEGIN SELECT RAISE(ABORT, 'late failure'); END;
      CREATE TRIGGER fail_insert BEFORE INSERT ON app_meta BEGIN SELECT RAISE(ABORT, 'late failure'); END;
    `);
    const snapshot = () =>
      ["exercises", "exercise_muscles", "standards", "app_meta"].map((table) =>
        db.$client.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      );
    const before = snapshot();

    change();
    await expect(start(db)).resolves.toBeUndefined();

    expect(snapshot()).toEqual(before);
    expect(db.$client.inTransaction).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("catalog update failed"), expect.any(Error));
  });

  it("applies a failed update at the next start", async () => {
    const db = createTestDb();
    await start(db);
    db.$client.exec("CREATE TRIGGER fail BEFORE INSERT ON standards BEGIN SELECT RAISE(ABORT, 'boom'); END");
    writeCatalog(squat, { ...lunge, movementPattern: "hinge" });
    await start(db);
    db.$client.exec("DROP TRIGGER fail");

    await start(db);

    expect(exercise(db, "lunge")!.movementPattern).toBe("hinge");
  });

  it("fails a first start whose catalog cannot be written", async () => {
    const db = createTestDb();
    db.$client.exec("CREATE TRIGGER fail BEFORE INSERT ON standards BEGIN SELECT RAISE(ABORT, 'boom'); END");

    await expect(start(db)).rejects.toThrow();

    expect(db.select().from(exercises).all()).toEqual([]);
  });

  it("keeps the equipment requirements from wger while wger is unreachable", async () => {
    const online: ResolvedCatalog = {
      equipmentBySlug: new Map([["lunge", "dumbbell"]]),
      wgerIndex: new Map([["42", ["Dumbbell", "Bench"]]]),
    };
    writeCatalog({ ...lunge, wgerId: 42 });
    const db = createTestDb();
    await start(db, { resolveCatalog: async () => online });
    const fromWger = exercise(db, "lunge")!.requiredEquipment;
    expect(fromWger).toContain("bench");

    writeCatalog({ ...lunge, wgerId: 42, ratio: 0.8 });
    await start(db, { resolveCatalog: async () => ({ ...online, wgerIndex: null }) });

    expect(exercise(db, "lunge")!.requiredEquipment).toBe(fromWger);
  });
});

describe("upgrading an install", () => {
  const MIGRATIONS = fileURLToPath(new URL("../../packages/db/drizzle", import.meta.url));

  /** A database at the schema of release 1.10.0, which has no app_meta table. */
  function releasedDb(): LiftrDb {
    const folder = join(root, "migrations");
    cpSync(MIGRATIONS, folder, { recursive: true });
    const journalPath = join(folder, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: unknown[] };
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 3) }));
    const db = createDb(join(root, "data", "liftr.db"));
    migrate(db, { migrationsFolder: folder });
    return db;
  }

  it("brings an older catalog up to date without touching user data", async () => {
    const db = releasedDb();
    try {
      db.$client.exec(`
        INSERT INTO exercises (id, slug, equipment, movement_pattern) VALUES ('e1', 'lunge', 'dumbbell', 'carry');
        INSERT INTO exercises (id, slug, equipment, movement_pattern) VALUES ('e2', 'retired', 'cable', 'pull');
        INSERT INTO standards (id, exercise_id, sex, metric, tier, division, threshold, trust)
          VALUES ('st1', 'e1', 'male', 'load_ratio', 'apex', 1, 0.2, 'synthetic');
      `);
      logSet(db, "e1");
      const before = userData(db);
      expect(existsSync(join(imagesDir, ".seeded-images"))).toBe(false);

      runMigrations(db);
      await start(db);

      expect(exercise(db, "lunge")).toMatchObject({ id: "e1", movementPattern: "squat" });
      expect(exercise(db, "retired")).toMatchObject({ id: "e2", movementPattern: "pull" });
      expect(exercise(db, "back-squat")).toBeDefined();
      expect(thresholds(db, "lunge").map((r) => r.threshold)).not.toContain(0.2);
      expect(new Set(thresholds(db, "lunge").map((r) => r.sex))).toEqual(new Set(["male", "female"]));
      // A later migration can add a column. No stored value changes.
      expect(userData(db)).toMatchObject(before);
      expect(db.$client.pragma("foreign_key_check")).toEqual([]);
      expect(version(db)).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      db.$client.close();
    }
  });
});

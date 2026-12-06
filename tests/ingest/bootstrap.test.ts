import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appMeta, CATALOG_CURRENT_KEY, exercises, runStandards, SEED_PENDING_KEY, standards } from "@liftr/db";
import { catalogVersion } from "~ingest/catalogUpdate.js";
import { loadCatalog, resolveCatalog } from "~ingest/ingestCatalog.js";
import type { CatalogEntry } from "~ingest/catalogSchema.js";
import { pendingSeedSteps, runBootstrap } from "~ingest/seedState.js";
import { createTestDb } from "./helpers/testDb.js";

const writtenPaths = vi.hoisted(() => [] as string[]);

// Records every path the pipeline creates or writes. A path outside the OS temp dir is recorded
// but not passed through, so a regression cannot modify tracked files in the repo.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const os = await import("node:os");
  const path = await import("node:path");
  const record = (target: unknown) => {
    const full = path.resolve(String(target));
    writtenPaths.push(full);
    return !path.relative(os.tmpdir(), full).startsWith("..");
  };
  const writeFile = (async (...args: Parameters<typeof actual.writeFile>) => {
    if (record(args[0])) await actual.writeFile(...args);
  }) as typeof actual.writeFile;
  const mkdir = (async (...args: Parameters<typeof actual.mkdir>) => {
    if (record(args[0])) return actual.mkdir(...args);
    return undefined;
  }) as typeof actual.mkdir;
  const rm = (async (...args: Parameters<typeof actual.rm>) => {
    if (record(args[0])) await actual.rm(...args);
  }) as typeof actual.rm;
  return { ...actual, default: { ...actual, writeFile, mkdir, rm }, writeFile, mkdir, rm };
});

const CATALOG_YAML = `
exercises:
  - slug: back-squat
    nameDe: Kniebeuge
    nameEn: Back Squat
    movementPattern: squat
    freeExerciseDbId: Back_Squat
`;

let root: string;
let dataDir: string;
let imagesDir: string;
let catalogPath: string;

/** Image and muscle-asset hosts answer, everything else (equipment sources) is offline. */
function stubFetch({ imagesFail = false, musclesFail = false } = {}) {
  const fetchMock = vi.fn(async (url: string) => {
    const isImage = url.includes("/Back_Squat/");
    const isMuscle = url.includes("/images/muscles/");
    if ((isImage && !imagesFail) || (isMuscle && !musclesFail)) {
      return { ok: true, arrayBuffer: async () => Buffer.from("x"), text: async () => "<svg/>" };
    }
    throw new Error(`offline: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const network = { resolveCatalog: (entries: CatalogEntry[]) => resolveCatalog(entries, []) };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "liftr-ingest-bootstrap-"));
  dataDir = join(root, "data");
  imagesDir = join(dataDir, "images");
  catalogPath = join(root, "curated.yaml");
  writeFileSync(catalogPath, CATALOG_YAML, "utf-8");
  writtenPaths.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const BENCH_YAML = `  - slug: bench-press
    nameDe: Bankdruecken
    nameEn: Bench Press
    movementPattern: push
`;

const addBenchPressToCatalog = () => writeFileSync(catalogPath, CATALOG_YAML + BENCH_YAML, "utf-8");

async function standardsFor(db: ReturnType<typeof createTestDb>, slug: string) {
  const rows = await db
    .select({ row: standards })
    .from(standards)
    .innerJoin(exercises, eq(standards.exerciseId, exercises.id))
    .where(eq(exercises.slug, slug));
  return rows.map((r) => r.row);
}

describe("pendingSeedSteps", () => {
  it("reports standards, images and muscles as pending when only the catalog exists", async () => {
    const db = createTestDb();
    await db.insert(exercises).values({ slug: "back-squat", movementPattern: "squat" });
    const entries = await loadCatalog(catalogPath);
    await db.insert(appMeta).values({ key: "catalogVersion", value: catalogVersion(entries) });

    const pending = await pendingSeedSteps(db, entries, imagesDir);

    expect(pending).toEqual(["standards", "runStandards", "images", "muscles"]);
  });

  it("reports every step as pending on an empty database", async () => {
    const pending = await pendingSeedSteps(createTestDb(), await loadCatalog(catalogPath), imagesDir);

    expect(pending).toEqual(["catalog", "standards", "runStandards", "images", "muscles"]);
  });

  it("treats each marker file as completion of its own step only", async () => {
    mkdirSync(imagesDir, { recursive: true });
    writeFileSync(join(imagesDir, ".seeded-muscles"), "");

    const pending = await pendingSeedSteps(createTestDb(), await loadCatalog(catalogPath), imagesDir);

    expect(pending).toContain("images");
    expect(pending).not.toContain("muscles");
  });
});

describe("runBootstrap standards repair", () => {
  it("leaves other exercises' standards untouched when one is missing", async () => {
    addBenchPressToCatalog();
    const db = createTestDb();
    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });
    const [squat] = await db.select().from(exercises).where(eq(exercises.slug, "back-squat"));
    const [bench] = await db.select().from(exercises).where(eq(exercises.slug, "bench-press"));
    await db.update(standards).set({ threshold: 999 }).where(eq(standards.exerciseId, squat!.id));
    await db.delete(standards).where(eq(standards.exerciseId, bench!.id));
    const before = await standardsFor(db, "back-squat");

    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect(await standardsFor(db, "back-squat")).toEqual(before);
    expect((await standardsFor(db, "bench-press")).length).toBeGreaterThan(0);
  });

  it("does not leave standards pending for a catalog entry that is absent from exercises", async () => {
    addBenchPressToCatalog();
    const db = createTestDb();
    await db.insert(exercises).values({ slug: "back-squat", movementPattern: "squat" });
    stubFetch();

    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect(await pendingSeedSteps(db, await loadCatalog(catalogPath), imagesDir)).toEqual([]);
  });

  it("repairs an exercise that has standards for one sex only", async () => {
    const db = createTestDb();
    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });
    await db.delete(standards).where(eq(standards.sex, "female"));

    expect(await pendingSeedSteps(db, await loadCatalog(catalogPath), imagesDir)).toEqual(["standards"]);
    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect((await standardsFor(db, "back-squat")).some((r) => r.sex === "female")).toBe(true);
  });
});

describe("runBootstrap catalog resume", () => {
  it("seeds the whole catalog at the start after one that stopped halfway", async () => {
    addBenchPressToCatalog();
    const db = createTestDb();
    stubFetch();
    await db.insert(exercises).values({ slug: "back-squat", movementPattern: "squat" });

    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect(await db.select().from(exercises)).toHaveLength(2);
    expect((await standardsFor(db, "bench-press")).length).toBeGreaterThan(0);
  });
});

describe("runBootstrap catalog state", () => {
  const flag = async (db: ReturnType<typeof createTestDb>) =>
    (await db.select().from(appMeta).where(eq(appMeta.key, CATALOG_CURRENT_KEY)))[0]?.value;

  it("records that the installed catalog is current, also at a start with nothing to seed", async () => {
    const db = createTestDb();
    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });
    expect(await flag(db)).toBe("1");

    await db.delete(appMeta).where(eq(appMeta.key, CATALOG_CURRENT_KEY));
    await runBootstrap({ db, catalogPath, imagesDir, network });
    expect(await flag(db)).toBe("1");
  });

  it("writes 0 before the catalog work starts, so a crash cannot leave a stale 1", async () => {
    const db = createTestDb();
    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });
    expect(await flag(db)).toBe("1");
    addBenchPressToCatalog();
    let seen: string | null | undefined;
    const crashing = async () => {
      seen = await flag(db);
      throw new Error("process died");
    };

    await runBootstrap({ db, catalogPath, imagesDir, network: { ...network, resolveCatalog: crashing } });

    expect(seen).toBe("0");
  });

  it("records that it is not current when the update of an existing catalog failed", async () => {
    const db = createTestDb();
    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });
    addBenchPressToCatalog();
    const failing = async () => {
      throw new Error("wger down");
    };

    await runBootstrap({ db, catalogPath, imagesDir, network: { ...network, resolveCatalog: failing } });

    expect(await flag(db)).toBe("0");
  });
});

describe("runBootstrap seed state", () => {
  const stored = async (db: ReturnType<typeof createTestDb>) =>
    (await db.select().from(appMeta).where(eq(appMeta.key, SEED_PENDING_KEY)))[0]?.value;

  it("stores an empty list after a complete start", async () => {
    const db = createTestDb();
    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect(await stored(db)).toBe("");
  });

  it("stores the steps that are still pending after a failed download", async () => {
    const db = createTestDb();
    stubFetch({ musclesFail: true });
    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect(await stored(db)).toBe("muscles");
  });

  it("rewrites a stale list at a start with nothing to seed", async () => {
    const db = createTestDb();
    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });
    await db.update(appMeta).set({ value: "images,muscles" }).where(eq(appMeta.key, SEED_PENDING_KEY));

    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect(await stored(db)).toBe("");
  });

  it("stores the pending steps when bootstrap fails", async () => {
    const db = createTestDb();
    stubFetch();
    const failing = async () => {
      throw new Error("catalog broke");
    };

    await expect(runBootstrap({ db, catalogPath, imagesDir, network: { resolveCatalog: failing } })).rejects.toThrow();

    expect(await stored(db)).toBe("catalog,standards,runStandards,images,muscles");
  });
});

describe("runBootstrap", () => {
  it.each([
    [503, false],
    [429, false],
    [404, true],
  ])("after an image request answers %i, writes the images marker: %s", async (status, marked) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/Back_Squat/")) return { ok: false, status };
        if (url.includes("/images/muscles/")) return { ok: true, text: async () => "<svg/>" };
        throw new Error(`offline: ${url}`);
      }),
    );

    await runBootstrap({ db: createTestDb(), catalogPath, imagesDir, network });

    expect(existsSync(join(imagesDir, ".seeded-images"))).toBe(marked);
  });

  it("seeds every step on a new install and writes both markers", async () => {
    const db = createTestDb();
    stubFetch();

    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect(await db.select().from(exercises)).toHaveLength(1);
    expect((await db.select().from(standards)).length).toBeGreaterThan(0);
    expect((await db.select().from(runStandards)).length).toBeGreaterThan(0);
    expect(existsSync(join(imagesDir, ".seeded-images"))).toBe(true);
    expect(existsSync(join(imagesDir, ".seeded-muscles"))).toBe(true);
  });

  it("a failed image download does not fail bootstrap", async () => {
    const db = createTestDb();
    stubFetch({ imagesFail: true });

    await expect(runBootstrap({ db, catalogPath, imagesDir, network })).resolves.toBeUndefined();

    expect(existsSync(join(imagesDir, ".seeded-images"))).toBe(false);
    expect(existsSync(join(imagesDir, ".seeded-muscles"))).toBe(true);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("images"), expect.any(Error));

    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });

    expect(existsSync(join(imagesDir, ".seeded-images"))).toBe(true);
  });

  it("a failed muscle asset download does not fail bootstrap and writes no marker", async () => {
    stubFetch({ musclesFail: true });

    await expect(runBootstrap({ db: createTestDb(), catalogPath, imagesDir, network })).resolves.toBeUndefined();

    expect(existsSync(join(imagesDir, ".seeded-muscles"))).toBe(false);
    expect(existsSync(join(imagesDir, ".seeded-images"))).toBe(true);
  });

  it("a failed catalog step fails bootstrap", async () => {
    stubFetch();
    const failing = async () => {
      throw new Error("catalog broke");
    };

    await expect(
      runBootstrap({ db: createTestDb(), catalogPath, imagesDir, network: { resolveCatalog: failing } }),
    ).rejects.toThrow("catalog broke");
  });

  it("bootstrap never writes outside the data directory", async () => {
    stubFetch();

    await runBootstrap({ db: createTestDb(), catalogPath, imagesDir, network });

    expect(writtenPaths.length).toBeGreaterThan(0);
    const outside = writtenPaths.filter((p) => relative(resolve(dataDir), p).startsWith(".."));
    expect(outside.map((p) => dirname(p))).toEqual([]);
  });

  it("a second run does nothing", async () => {
    const db = createTestDb();
    stubFetch();
    await runBootstrap({ db, catalogPath, imagesDir, network });

    const fetchMock = stubFetch();
    writtenPaths.length = 0;
    const catalogSpy = vi.fn(network.resolveCatalog);
    await runBootstrap({ db, catalogPath, imagesDir, network: { resolveCatalog: catalogSpy } });

    expect(await pendingSeedSteps(db, await loadCatalog(catalogPath), imagesDir)).toEqual([]);
    expect(catalogSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writtenPaths).toEqual([]);
  });
});

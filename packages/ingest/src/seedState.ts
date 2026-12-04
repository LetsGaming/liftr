/**
 * Seed orchestration for bootstrap.ts. Each step has its own completion check, so a start that
 * follows an interrupted one runs only what is missing. Everything written here stays in the
 * database and in `imagesDir`: the production container's filesystem is read-only elsewhere.
 */
import { exercises, runStandards, standards, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CatalogEntry } from "./catalogSchema.js";
import { ingestCatalog, loadCatalog } from "./ingestCatalog.js";
import { ingestImages } from "./ingestImages.js";
import { ingestMuscleAssets } from "./ingestMuscleAssets.js";
import { ingestRunStandards } from "./ingestRunStandards.js";
import { ingestStandards, resolveThresholds } from "./ingestStandards.js";

export type SeedStep = "catalog" | "standards" | "runStandards" | "images" | "muscles";

const MARKERS = { images: ".seeded-images", muscles: ".seeded-muscles" } as const;

export interface NetworkSteps {
  ingestCatalog: (db: LiftrDb, catalogPath: string) => Promise<void>;
  ingestImages: (entries: CatalogEntry[], imagesDir: string) => Promise<void>;
  ingestMuscleAssets: (imagesDir: string) => Promise<void>;
}

export interface BootstrapOptions {
  db: LiftrDb;
  catalogPath: string;
  imagesDir: string;
  network?: Partial<NetworkSteps>;
}

async function lacksStandards(db: LiftrDb, entries: CatalogEntry[]): Promise<boolean> {
  const rows = await db
    .selectDistinct({ slug: exercises.slug })
    .from(standards)
    .innerJoin(exercises, eq(standards.exerciseId, exercises.id));
  const seeded = new Set(rows.map((r) => r.slug));
  return entries.some(
    (entry) => !seeded.has(entry.slug) && (resolveThresholds(entry, "male") ?? resolveThresholds(entry, "female")) !== null,
  );
}

export async function pendingSeedSteps(db: LiftrDb, entries: CatalogEntry[], imagesDir: string): Promise<SeedStep[]> {
  const pending: SeedStep[] = [];
  if (!(await db.query.exercises.findFirst())) pending.push("catalog");
  if (await lacksStandards(db, entries)) pending.push("standards");
  // Only an empty table: server boot resyncs outdated rows itself and recomputes cardio ranks
  // only when its own sync changed something.
  if ((await db.select().from(runStandards).limit(1)).length === 0) pending.push("runStandards");
  if (!existsSync(path.join(imagesDir, MARKERS.images))) pending.push("images");
  if (!existsSync(path.join(imagesDir, MARKERS.muscles))) pending.push("muscles");
  return pending;
}

/** A failed download must not stop the server from starting; without a marker it runs again. */
async function runDownload(step: keyof typeof MARKERS, imagesDir: string, download: () => Promise<void>) {
  try {
    await download();
    await mkdir(imagesDir, { recursive: true });
    await writeFile(path.join(imagesDir, MARKERS[step]), "");
  } catch (err) {
    console.error(`bootstrap: ${step} failed, will retry at the next start.`, err);
  }
}

export async function runBootstrap({ db, catalogPath, imagesDir, network }: BootstrapOptions): Promise<void> {
  const steps: NetworkSteps = { ingestCatalog, ingestImages, ingestMuscleAssets, ...network };
  const entries = await loadCatalog(catalogPath);
  const pending = await pendingSeedSteps(db, entries, imagesDir);
  if (pending.length === 0) {
    console.log("bootstrap: nothing to seed, skipping.");
    return;
  }

  console.log(`bootstrap: seeding ${pending.join(", ")}...`);
  if (pending.includes("catalog")) await steps.ingestCatalog(db, catalogPath);
  if (pending.includes("standards")) await ingestStandards(db, entries);
  if (pending.includes("runStandards")) await ingestRunStandards(db);
  if (pending.includes("images")) await runDownload("images", imagesDir, () => steps.ingestImages(entries, imagesDir));
  if (pending.includes("muscles")) await runDownload("muscles", imagesDir, () => steps.ingestMuscleAssets(imagesDir));
  console.log("bootstrap: done.");
}

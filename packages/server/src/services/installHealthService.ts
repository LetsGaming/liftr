import { existsSync } from "node:fs";
import path from "node:path";
import { appMeta, CATALOG_CURRENT_KEY, exercises, runStandards, SEED_PENDING_KEY, standards, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import { RULES_VERSION, RULES_VERSION_KEY } from "./historyRebuildService.js";

export const SEED_STEPS = ["catalog", "standards", "equipment", "runStandards", "images", "muscles"] as const;
export type PendingSeedStep = (typeof SEED_STEPS)[number];

export interface InstallHealth {
  pendingSeedSteps: PendingSeedStep[];
  catalog: "current" | "outdated" | "unknown";
  recalculation: "done" | "pending";
}

/** Same files as the ingest package's seed markers (packages/ingest/src/seedState.ts). The server
 *  does not import the ingest package, so the names are repeated here. */
const IMAGES_MARKER = ".seeded-images";
const MUSCLES_MARKER = ".seeded-muscles";

const metaValue = (db: LiftrDb, key: string) =>
  db.select().from(appMeta).where(eq(appMeta.key, key)).get()?.value ?? undefined;

/** A table with rows of both sexes. One sex alone is a half-written table. */
const hasBothSexes = (db: LiftrDb, table: typeof standards | typeof runStandards) =>
  db.selectDistinct({ sex: table.sex }).from(table).all().length === 2;

/** Reads only the database and two marker files: no network and no catalog file. It cannot compare
 *  the catalog file with the rows, so it adds what the last start recorded (`app_meta.seedPending`,
 *  written by bootstrap). Every value is a fixed label, so the result holds no paths and no secrets. */
export function getInstallHealth(db: LiftrDb, imagesDir: string): InstallHealth {
  const found = new Set<PendingSeedStep>();
  const hasCatalog = db.select({ id: exercises.id }).from(exercises).where(eq(exercises.isCustom, false)).limit(1).get();
  if (!hasCatalog) found.add("catalog");
  if (!hasCatalog || !hasBothSexes(db, standards)) found.add("standards");
  if (!hasBothSexes(db, runStandards)) found.add("runStandards");
  if (!existsSync(path.join(imagesDir, IMAGES_MARKER))) found.add("images");
  if (!existsSync(path.join(imagesDir, MUSCLES_MARKER))) found.add("muscles");

  for (const name of (metaValue(db, SEED_PENDING_KEY) ?? "").split(",")) {
    const step = SEED_STEPS.find((known) => known === name);
    if (step) found.add(step);
  }
  const pendingSeedSteps = SEED_STEPS.filter((step) => found.has(step));

  const catalogState = metaValue(db, CATALOG_CURRENT_KEY);
  return {
    pendingSeedSteps,
    catalog: catalogState === "1" ? "current" : catalogState === "0" ? "outdated" : "unknown",
    recalculation: metaValue(db, RULES_VERSION_KEY) === RULES_VERSION ? "done" : "pending",
  };
}

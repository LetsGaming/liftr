import { existsSync } from "node:fs";
import path from "node:path";
import { appMeta, CATALOG_CURRENT_KEY, exercises, runStandards, standards, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import { RULES_VERSION, RULES_VERSION_KEY } from "./historyRebuildService.js";

export type PendingSeedStep = "catalog" | "standards" | "runStandards" | "images" | "muscles";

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

const hasRows = (db: LiftrDb, table: typeof standards | typeof runStandards) =>
  db.select({ id: table.id }).from(table).limit(1).get() !== undefined;

/** Reads only the database and two marker files: no network and no catalog file. Every value is a
 *  fixed label, so the result holds no paths and no secrets. */
export function getInstallHealth(db: LiftrDb, imagesDir: string): InstallHealth {
  const pendingSeedSteps: PendingSeedStep[] = [];
  const hasCatalog = db.select({ id: exercises.id }).from(exercises).where(eq(exercises.isCustom, false)).limit(1).get();
  if (!hasCatalog) pendingSeedSteps.push("catalog");
  if (!hasCatalog || !hasRows(db, standards)) pendingSeedSteps.push("standards");
  if (!hasRows(db, runStandards)) pendingSeedSteps.push("runStandards");
  if (!existsSync(path.join(imagesDir, IMAGES_MARKER))) pendingSeedSteps.push("images");
  if (!existsSync(path.join(imagesDir, MUSCLES_MARKER))) pendingSeedSteps.push("muscles");

  const catalogState = metaValue(db, CATALOG_CURRENT_KEY);
  return {
    pendingSeedSteps,
    catalog: catalogState === "1" ? "current" : catalogState === "0" ? "outdated" : "unknown",
    recalculation: metaValue(db, RULES_VERSION_KEY) === RULES_VERSION ? "done" : "pending",
  };
}

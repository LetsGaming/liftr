/**
 * Brings the exercises and strength standards of a database to the catalog of the installed version.
 * The running standards are not part of this: the server syncs them itself and recomputes the ranks
 * that depend on them only when its own sync changed something.
 */
import { appMeta, type LiftrDb } from "@liftr/db";
import { deriveRequirements, type TieredRequirement } from "@liftr/shared";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { CatalogEntry } from "./catalogSchema.js";
import { toExerciseValues, writeCatalog, type ResolvedCatalog } from "./ingestCatalog.js";
import { resolveThresholds, SEXES, writeStandards } from "./ingestStandards.js";
import { MUSCLES } from "./muscles.js";

const VERSION_KEY = "catalogVersion";
/** Present while the equipment requirements still lack wger's answer. */
const WGER_PENDING_KEY = "catalogWgerPending";

/** Hashes what the catalog and standards sources produce without the network, so a change to the
 *  YAML, to the shared threshold tables or to a derivation rule all count. Throws for a catalog
 *  that the standards rules reject. */
export function catalogVersion(entries: CatalogEntry[]): string {
  const exercises = entries.map((entry) => ({
    entry,
    values: toExerciseValues(
      entry,
      entry.equipment,
      (entry.requiresEquipment?.map((item) => ({ item, tier: "required" })) as TieredRequirement[] | undefined) ??
        deriveRequirements(entry),
    ),
    standards: SEXES.map((sex) => resolveThresholds(entry, sex)),
  }));
  return createHash("sha256").update(JSON.stringify({ muscles: MUSCLES, exercises })).digest("hex");
}

export function isCatalogCurrent(db: LiftrDb, entries: CatalogEntry[]): boolean {
  const stored = db.select().from(appMeta).where(eq(appMeta.key, VERSION_KEY)).get()?.value;
  try {
    return stored === catalogVersion(entries);
  } catch {
    // updateCatalog hashes again and reports the reason.
    return false;
  }
}

export function isWgerPending(db: LiftrDb): boolean {
  return db.select().from(appMeta).where(eq(appMeta.key, WGER_PENDING_KEY)).get() !== undefined;
}

function setMeta(db: LiftrDb, key: string, value: string) {
  db.insert(appMeta).values({ key, value }).onConflictDoUpdate({ target: appMeta.key, set: { value } }).run();
}

/** All or nothing: the version is recorded only together with the rows it describes. */
export function updateCatalog(db: LiftrDb, entries: CatalogEntry[], resolved: ResolvedCatalog) {
  const value = catalogVersion(entries);
  db.$client
    .transaction(() => {
      writeCatalog(db, entries, resolved);
      writeStandards(db, entries);
      setMeta(db, VERSION_KEY, value);
      const usesWger = entries.some((e) => e.wgerId != null && !e.requiresEquipment);
      if (resolved.wgerIndex === null && usesWger) setMeta(db, WGER_PENDING_KEY, "1");
      else db.delete(appMeta).where(eq(appMeta.key, WGER_PENDING_KEY)).run();
    })
    .immediate();
}

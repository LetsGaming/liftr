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

/** All or nothing: the version is recorded only together with the rows it describes. */
export function updateCatalog(db: LiftrDb, entries: CatalogEntry[], resolved: ResolvedCatalog) {
  const value = catalogVersion(entries);
  return db.$client
    .transaction(() => {
      const result = writeCatalog(db, entries, resolved);
      writeStandards(db, entries);
      db.insert(appMeta)
        .values({ key: VERSION_KEY, value })
        .onConflictDoUpdate({ target: appMeta.key, set: { value } })
        .run();
      return result;
    })
    .immediate();
}

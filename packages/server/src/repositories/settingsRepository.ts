import { settings, type LiftrDb } from "@liftr/db";
import { isSettingKey, SETTING_DEFINITIONS, type SettingKey, type SettingValue } from "@liftr/shared";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "./dbClient.js";

export {
  EXPORTABLE_SETTING_KEYS,
  SETTING_DEFINITIONS,
  SETTING_KEYS,
  type BarWeights,
  type GymSetup,
  type Profile,
  type SettingKey,
  type SettingValue,
} from "@liftr/shared";

/** The `settings` table is a per-user k/v store (JSON-encoded value). The keys, their value
 *  schemas and the export allowlist live in one definition (@liftr/shared's SETTING_DEFINITIONS),
 *  and every reader and writer goes through these two functions.
 *
 *  Reads are lenient: a stored value that is not JSON or does not match its schema is logged and
 *  treated as not set, so one bad row never fails a request. Writes are strict. */
export function readSetting<K extends SettingKey>(db: DbClient, userId: string, key: K): SettingValue<K> | null {
  if (!isSettingKey(key)) return null;
  const row = db.query.settings.findFirst({ where: and(eq(settings.userId, userId), eq(settings.key, key)) }).sync();
  if (!row) return null;
  try {
    const parsed = SETTING_DEFINITIONS[key].schema.safeParse(JSON.parse(row.value));
    if (parsed.success) return parsed.data as SettingValue<K>;
    console.warn(`settings: stored value of "${key}" does not match its schema, using the default`);
  } catch {
    console.warn(`settings: stored value of "${key}" is not valid JSON, using the default`);
  }
  return null;
}

export async function writeSetting<K extends SettingKey>(
  db: LiftrDb,
  userId: string,
  key: K,
  value: SettingValue<K>,
): Promise<void> {
  if (!isSettingKey(key)) throw new Error(`unknown setting key: ${String(key)}`);
  const encoded = JSON.stringify(SETTING_DEFINITIONS[key].schema.parse(value));
  await db
    .insert(settings)
    .values({ userId, key, value: encoded })
    .onConflictDoUpdate({ target: [settings.userId, settings.key], set: { value: encoded } });
}

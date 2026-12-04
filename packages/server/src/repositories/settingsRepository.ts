import { settings, type LiftrDb } from "@liftr/db";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "./dbClient.js";

/** The `settings` table is a generic k/v store (JSON-encoded value): every reader/writer of it
 *  goes through these two functions so the JSON.parse/stringify pairing can't drift between
 *  call sites (profile, equipment, and any future single-row setting). */
export function readJsonSetting<T>(db: DbClient, userId: string, key: string): T | null {
  const row = db.query.settings.findFirst({ where: and(eq(settings.userId, userId), eq(settings.key, key)) }).sync();
  return row ? (JSON.parse(row.value) as T) : null;
}

export async function writeJsonSetting(db: LiftrDb, userId: string, key: string, value: unknown): Promise<void> {
  await db
    .insert(settings)
    .values({ userId, key, value: JSON.stringify(value) })
    .onConflictDoUpdate({ target: [settings.userId, settings.key], set: { value: JSON.stringify(value) } });
}

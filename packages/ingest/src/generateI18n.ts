/**
 * `pnpm ingest --catalog` also regenerates the exercise i18n files (closes the "raw slugs in
 * the UI" gap): each exercise's name (curated.yaml's name<Locale> fields, the source of truth) and
 * a short "how do I log this" cue per locale (packages/ingest/src/generateHowTo.ts: templated,
 * not hand-written, see that file's header for why). Reshaped into the nested-key JSON vue-i18n
 * expects: `exercise.<slug>.name` / `exercise.<slug>.howto`. Fully offline.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { LOCALES, nameField, type Locale } from "@liftr/shared";
import type { CatalogEntry } from "./catalogSchema.js";
import { howToTextFor } from "./generateHowTo.js";

async function writeLocaleFile(entries: CatalogEntry[], outPath: string, locale: Locale) {
  const exercise: Record<string, { name: string; howto: string }> = {};
  for (const entry of entries) {
    exercise[entry.slug] = { name: entry[nameField(locale)], howto: howToTextFor(entry, locale) };
  }
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify({ exercise }, null, 2) + "\n", "utf-8");
  console.log(`i18n: wrote ${Object.keys(exercise).length} exercise names + how-to cues to ${outPath}`);
}

/** `localesDir` is the directory holding exercises.<locale>.json for every locale in LOCALES. */
export async function generateExerciseI18n(entries: CatalogEntry[], localesDir: string) {
  for (const locale of LOCALES) {
    await writeLocaleFile(entries, path.join(localesDir, `exercises.${locale}.json`), locale);
  }
}

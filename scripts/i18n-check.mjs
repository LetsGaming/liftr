#!/usr/bin/env node
/**
 * Verifies every locale in LOCALES (packages/shared/src/locales.ts) has exactly the keys of the
 * source locale (German) pack, with matching {placeholder} names. A mistranslated or missing key
 * shows German at runtime rather
 * than crashing, so nothing else catches this.
 *
 * Usage:
 *   node scripts/i18n-check.mjs          human-readable report, exit 1 on any problem
 *   node scripts/i18n-check.mjs --json   same checks, machine-readable output
 *
 * Checks both locale kinds:
 *   - hand-maintained: packages/client/src/locales/<locale>.yaml
 *   - generated:       packages/client/src/locales/exercises.<locale>.json (never hand-edit these
 *                      : see packages/ingest/src/generateI18n.ts)
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { LOCALES, SOURCE_LOCALE } from "../packages/shared/src/locales.ts";
import { checkLocales } from "./lib/i18nCheck.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const localesDir = `${root}/packages/client/src/locales`;
const json = process.argv.includes("--json");

function loadYaml(name) {
  return parseYaml(readFileSync(`${localesDir}/${name}.yaml`, "utf8"));
}

function loadJson(name) {
  return JSON.parse(readFileSync(`${localesDir}/${name}.json`, "utf8"));
}

const problems = checkLocales({
  locales: LOCALES,
  sourceLocale: SOURCE_LOCALE,
  load: (format, name) => (format === "yaml" ? loadYaml(name) : loadJson(name)),
});

if (json) {
  console.log(JSON.stringify(problems, null, 2));
} else if (problems.length === 0) {
  console.log(`i18n check passed: ${LOCALES.filter((l) => l !== SOURCE_LOCALE).join(", ")} match ${SOURCE_LOCALE} key-for-key, with matching placeholders.`);
} else {
  console.error(`i18n check found ${problems.length} problem(s):\n`);
  for (const p of problems) {
    console.error(`  [${p.kind}] ${p.locale}: "${p.key}": ${p.issue}`);
  }
  console.error("\nSee docs/guides/adding-a-language.md.");
}

process.exit(problems.length === 0 ? 0 : 1);

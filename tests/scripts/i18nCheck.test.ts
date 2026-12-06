import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { checkLocales, diffAgainstSource, flatten, placeholders } from "../../scripts/lib/i18nCheck.mjs";
import { LOCALES, SOURCE_LOCALE } from "../../packages/shared/src/locales.ts";

const localesDir = fileURLToPath(new URL("../../packages/client/src/locales", import.meta.url));
const loadYaml = (name: string) => parseYaml(readFileSync(`${localesDir}/${name}.yaml`, "utf8"));
const loadJson = (name: string) => JSON.parse(readFileSync(`${localesDir}/${name}.json`, "utf8"));

describe("flatten", () => {
  it("dot-joins nested keys", () => {
    expect(flatten({ workout: { save: "x", nested: { deep: "y" } } })).toEqual({
      "workout.save": "x",
      "workout.nested.deep": "y",
    });
  });
});

describe("placeholders", () => {
  it("extracts {name}-style placeholders", () => {
    expect(placeholders("Übung {current} von {total}")).toEqual(new Set(["current", "total"]));
  });

  it("returns an empty set for a message with none", () => {
    expect(placeholders("Speichern")).toEqual(new Set());
  });
});

describe("diffAgainstSource", () => {
  it("flags a key present in the source but missing in the locale", () => {
    const problems = diffAgainstSource({ a: "x" }, {}, "en", "test");
    expect(problems).toEqual([{ kind: "test", locale: "en", key: "a", issue: "missing" }]);
  });

  it("flags a key present in the locale but not the source", () => {
    const problems = diffAgainstSource({}, { a: "x" }, "en", "test");
    expect(problems).toEqual([{ kind: "test", locale: "en", key: "a", issue: "orphaned" }]);
  });

  it("flags a placeholder mismatch", () => {
    const problems = diffAgainstSource({ a: "{n} Sätze" }, { a: "sets" }, "en", "test");
    expect(problems).toEqual([{ kind: "test", locale: "en", key: "a", issue: "placeholder-mismatch" }]);
  });

  it("passes a matching key/placeholder pair", () => {
    expect(diffAgainstSource({ a: "{n} Sätze" }, { a: "{n} sets" }, "en", "test")).toEqual([]);
  });
});

// This is the actual enforcement gate: run against the real packs so a PR that adds a German
// string without its English counterpart fails CI here, not just when someone remembers to run
// `pnpm i18n:check` by hand.
describe("locale packs (real files)", () => {
  it("en.yaml matches de.yaml key-for-key with matching placeholders", () => {
    const problems = diffAgainstSource(flatten(loadYaml("de")), flatten(loadYaml("en")), "en", "hand-maintained");
    expect(problems).toEqual([]);
  });

  it("exercises.en.json matches exercises.de.json key-for-key with matching placeholders", () => {
    const problems = diffAgainstSource(
      flatten(loadJson("exercises.de")),
      flatten(loadJson("exercises.en")),
      "en",
      "generated",
    );
    expect(problems).toEqual([]);
  });
});

describe("checkLocales", () => {
  const packs: Record<string, unknown> = {
    de: { a: "x", b: "{n} Sätze" },
    en: { a: "x", b: "{n} sets" },
    "exercises.de": { exercise: { squat: { name: "Kniebeuge" } } },
    "exercises.en": { exercise: { squat: { name: "Squat" } } },
  };
  const load = (kind: "yaml" | "json", name: string) => {
    const pack = packs[name];
    if (pack === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return pack;
  };

  it("derives the locale list from LOCALES with German as source", () => {
    expect(SOURCE_LOCALE).toBe("de");
    expect(LOCALES).toEqual(["de", "en"]);
    expect(checkLocales({ locales: LOCALES, sourceLocale: SOURCE_LOCALE, load })).toEqual([]);
  });

  it("fails for a missing key in a locale added to the list", () => {
    const withFr = { ...packs, fr: { a: "x" }, "exercises.fr": { exercise: {} } };
    const problems = checkLocales({
      locales: [...LOCALES, "fr"],
      sourceLocale: SOURCE_LOCALE,
      load: (kind, name) => (name in withFr ? (withFr as Record<string, unknown>)[name] : load(kind, name)),
    });
    expect(problems).toContainEqual({ kind: "hand-maintained", locale: "fr", key: "b", issue: "missing" });
    expect(problems).toContainEqual(
      expect.objectContaining({ kind: expect.stringContaining("generated"), locale: "fr", key: "exercise.squat.name", issue: "missing" }),
    );
  });

  it("fails when a listed locale has no pack file", () => {
    const problems = checkLocales({ locales: [...LOCALES, "es"], sourceLocale: SOURCE_LOCALE, load });
    expect(problems.filter((p) => p.locale === "es").map((p) => p.issue)).toEqual(["missing-file", "missing-file"]);
  });
});

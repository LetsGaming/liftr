import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcRoot = fileURLToPath(new URL("../../../packages/client/src", import.meta.url));
const FORMAT_FILE = path.join(srcRoot, "lib", "format.ts");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "locales" ? [] : sources(full);
    return /\.(ts|vue)$/.test(name) ? [full] : [];
  });
}

const LOCALE_TAG = /["'`](?:[a-z]{2}-[A-Z]{2})["'`]/g;
const NUMBER_LOCALE_ARG = /\.(?:toLocaleString|toLocaleDateString|toLocaleTimeString|localeCompare)\(\s*["'`][a-z]{2}/g;
const INTL_WITH_TAG = /Intl\.\w+\(\s*["'`][a-z]{2}/g;

describe("locale literals", () => {
  it("no 'de-DE' literal or other hardcoded locale tag outside format.ts", () => {
    const offenders = sources(srcRoot)
      .filter((file) => file !== FORMAT_FILE)
      .flatMap((file) => {
        const text = readFileSync(file, "utf8");
        return [LOCALE_TAG, NUMBER_LOCALE_ARG, INTL_WITH_TAG].flatMap((re) =>
          [...text.matchAll(re)].map((m) => `${path.relative(srcRoot, file)}: ${m[0]}`),
        );
      });
    expect(offenders).toEqual([]);
  });

  it("no bare toLocale*String() call that falls back to the device locale", () => {
    const offenders = sources(srcRoot)
      .filter((file) => file !== FORMAT_FILE)
      .flatMap((file) =>
        [...readFileSync(file, "utf8").matchAll(/\.toLocale(?:Date|Time)?String\(\s*\)/g)].map(
          (m) => `${path.relative(srcRoot, file)}: ${m[0]}`,
        ),
      );
    expect(offenders).toEqual([]);
  });

  it("no toFixed() on a displayed number outside format.ts", () => {
    // SVG point coordinates are machine output, not text a person reads.
    const machineOutput = new Set([path.join(srcRoot, "composables", "useSparklinePoints.ts")]);
    const offenders = sources(srcRoot)
      .filter((file) => file !== FORMAT_FILE && !machineOutput.has(file))
      .flatMap((file) =>
        [...readFileSync(file, "utf8").matchAll(/\.toFixed\(/g)].map((m) => `${path.relative(srcRoot, file)}: ${m[0]}`),
      );
    expect(offenders).toEqual([]);
  });
});

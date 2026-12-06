import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { workbox } from "../../../packages/client/vite.config";

const ORIGIN = "https://liftr.example";

describe("service worker rules", () => {
  it.each([
    "/api/auth/me",
    "/api/auth/status",
    "/api/exercises/abc/history",
    "/api/exercises",
    "/api/routines",
    "/api/export.zip",
  ])("no runtime rule matches %s", (path) => {
    const matching = workbox.runtimeCaching.filter((rule) => rule.urlPattern.test(ORIGIN + path));

    expect(matching).toEqual([]);
  });

  it("still caches exercise images", () => {
    expect(workbox.runtimeCaching.some((rule) => rule.urlPattern.test(`${ORIGIN}/images/squat/start.jpg`))).toBe(true);
  });

  it("deletes the old private caches when it activates, and keeps the others", async () => {
    expect(workbox.importScripts).toEqual(["sw-purge.js"]);
    const source = readFileSync(fileURLToPath(new URL("../../../packages/client/public/sw-purge.js", import.meta.url)), "utf8");
    const caches = { delete: vi.fn(async () => true) };
    let activate: ((event: { waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const self = { addEventListener: (type: string, listener: typeof activate) => type === "activate" && (activate = listener) };
    runInNewContext(source, { self, caches, Promise });

    let done: Promise<unknown> | undefined;
    activate!({ waitUntil: (p) => (done = p) });
    await done;

    expect(caches.delete.mock.calls).toEqual([
      ["liftr-api"],
      ["liftr-catalog"],
      ["osm-tiles"],
      ["esri-satellite-tiles"],
      ["esri-labels-tiles"],
    ]);
  });
});

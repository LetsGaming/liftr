import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { workbox } from "../../../packages/client/vite.config";

const clientRoot = fileURLToPath(new URL("../../../packages/client", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "locales" ? [] : sources(full);
    return /\.(ts|vue)$/.test(name) ? [full] : [];
  });
}

const FORBIDDEN =
  /tile\.openstreetmap\.org|arcgisonline\.com|api\.github\.com|tiles\.maps\.eox\.at|wmts\.nrw\.de|githubusercontent\.com/;

describe("third party requests", () => {
  it("no tile or release request goes to a third party host from the client", () => {
    const offenders = [...sources(path.join(clientRoot, "src")), path.join(clientRoot, "vite.config.ts")].filter((file) =>
      FORBIDDEN.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("the service worker caches no map tiles", () => {
    const urls = [
      "https://liftr.example/api/tiles/osm/3/4/2?t=abc",
      "https://tile.openstreetmap.org/3/4/2.png",
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/3/2/4",
    ];
    for (const url of urls) {
      expect(workbox.runtimeCaching.filter((rule) => rule.urlPattern.test(url)), url).toEqual([]);
    }
  });
});

import { describe, expect, it } from "vitest";
import { ZIP_MAX_ENTRIES, zipStream } from "~server/zip.js";
import { parseGpx } from "~server/gpx.js";
import { GPX_FOOTER, gpxHeader, gpxPoints } from "~server/lib/gpxWriter.js";
import { readZip } from "./helpers/readZip.js";

async function collect(gen: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of gen) chunks.push(c);
  return Buffer.concat(chunks);
}

describe("zipStream", () => {
  it("writes entries from several chunks, with names in UTF-8 and an empty entry", async () => {
    const zip = await collect(
      zipStream([
        { name: "a.txt", chunks: [Buffer.from("hello "), Buffer.from("world")] },
        { name: "ü/leer.txt", chunks: [] },
      ]),
    );

    const files = readZip(zip);

    expect(files.get("a.txt")!.toString()).toBe("hello world");
    expect(files.get("ü/leer.txt")!.length).toBe(0);
  });

  it("pulls the next entry only after the previous one is written", async () => {
    const order: string[] = [];
    async function* entries() {
      order.push("make a");
      yield {
        name: "a",
        chunks: (async function* () {
          order.push("data a");
          yield Buffer.from("a");
        })(),
      };
      order.push("make b");
      yield { name: "b", chunks: [Buffer.from("b")] };
    }

    for await (const _chunk of zipStream(entries())) void _chunk;

    expect(order).toEqual(["make a", "data a", "make b"]);
  });

  it("fails instead of ending a truncated archive when there are too many entries", async () => {
    function* entries() {
      for (let i = 0; i <= ZIP_MAX_ENTRIES; i++) yield { name: `f${i}`, chunks: [] };
    }

    await expect(collect(zipStream(entries()))).rejects.toThrow("too many entries");
  });
});

describe("gpx writer", () => {
  it("writes a file that the GPX reader reads back", () => {
    const points = [
      { t: new Date("2026-09-02T06:00:00Z"), lat: 48.1, lon: 11.5, ele: 500, hr: 140, cadence: 80 },
      { t: new Date("2026-09-02T06:00:05Z"), lat: 48.1001, lon: 11.5001, ele: null, hr: null, cadence: null },
    ];
    const xml = gpxHeader("Lauf", points[0]!.t, "run") + gpxPoints(points) + GPX_FOOTER;

    const parsed = parseGpx(xml);

    expect(parsed).toEqual([
      { t: points[0]!.t.getTime(), lat: 48.1, lon: 11.5, ele: 500, hr: 140, cadence: 80 },
      { t: points[1]!.t.getTime(), lat: 48.1001, lon: 11.5001 },
    ]);
  });
});

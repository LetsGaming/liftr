import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CatalogEntry } from "~ingest/catalogSchema.js";
import { ingestImages } from "~ingest/ingestImages.js";

const disk = vi.hoisted(() => ({ full: false }));

// A full disk: half of the file lands, then the write fails.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile = (async (file: string, data: Buffer) => {
    if (!disk.full) return actual.writeFile(file, data);
    await actual.writeFile(file, data.subarray(0, 2));
    throw new Error("ENOSPC");
  }) as unknown as typeof actual.writeFile;
  return { ...actual, default: { ...actual, writeFile }, writeFile };
});

function entry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    slug: "back-squat",
    wgerId: null,
    freeExerciseDbId: null,
    wgerImageId: null,
    nameDe: "Kniebeuge",
    nameEn: "Back Squat",
    equipment: "barbell",
    requiresEquipment: null,
    movementPattern: "squat",
    primaryMuscles: [],
    secondaryMuscles: [],
    isBodyweight: false,
    bodyweightLeverage: null,
    anchor: null,
    ratio: null,
    trust: "derived",
    ...overrides,
  };
}

function okBinary(text: string) {
  return { ok: true, arrayBuffer: async () => Buffer.from(text) };
}
function notFound() {
  return { ok: false, arrayBuffer: async () => Buffer.from("") };
}
function okJson(body: unknown) {
  return { ok: true, json: async () => body };
}

let tmpDir: string | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

describe("ingestImages", () => {
  it("mirrors free-exercise-db's start/end photos to <imagesDir>/<slug>/{start,end}.jpg", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/Back_Squat/0.jpg")) return okBinary("start-bytes");
        if (url.endsWith("/Back_Squat/1.jpg")) return okBinary("end-bytes");
        throw new Error(`unexpected url: ${url}`);
      }),
    );

    await ingestImages([entry({ slug: "back-squat", freeExerciseDbId: "Back_Squat" })], tmpDir);

    expect(readFileSync(join(tmpDir, "back-squat", "start.jpg"), "utf-8")).toBe("start-bytes");
    expect(readFileSync(join(tmpDir, "back-squat", "end.jpg"), "utf-8")).toBe("end-bytes");
  });

  it("warns and leaves a partial mirror when only one of the start/end photos exists upstream", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (url.endsWith("/0.jpg") ? okBinary("start-bytes") : notFound())),
    );

    await ingestImages([entry({ slug: "back-squat", freeExerciseDbId: "Back_Squat" })], tmpDir);

    expect(existsSync(join(tmpDir, "back-squat", "start.jpg"))).toBe(true);
    expect(existsSync(join(tmpDir, "back-squat", "end.jpg"))).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing image(s) for "back-squat"'));
  });

  it("falls back to wger's single photo when freeExerciseDbId is unset but wgerImageId is present", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/exerciseimage/?exercise=1736")) return okJson({ results: [{ image: "https://wger.de/media/exercise-images/1736/photo.jpg" }] });
        if (url === "https://wger.de/media/exercise-images/1736/photo.jpg") return okBinary("wger-bytes");
        throw new Error(`unexpected url: ${url}`);
      }),
    );

    await ingestImages([entry({ slug: "single-leg-rdl", freeExerciseDbId: null, wgerImageId: 1736 })], tmpDir);

    expect(readFileSync(join(tmpDir, "single-leg-rdl", "start.jpg"), "utf-8")).toBe("wger-bytes");
    expect(existsSync(join(tmpDir, "single-leg-rdl", "end.jpg"))).toBe(false);
  });

  describe("a photo url from wger that is not what it should be", () => {
    const lookup = (image: string) => okJson({ results: [{ image }] });

    async function run(image: string, photo: (init?: RequestInit) => unknown = () => okBinary("x")) {
      tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/exerciseimage/")) return lookup(image);
        return photo(init);
      });
      vi.stubGlobal("fetch", fetchMock);
      await ingestImages([entry({ slug: "a", wgerImageId: 5 })], tmpDir);
      return { fetchMock, written: existsSync(join(tmpDir, "a", "start.jpg")) };
    }

    it.each([
      ["another host", "https://evil.example/media/x.jpg"],
      ["a lookalike host", "https://wger.de.evil.example/media/x.jpg"],
      ["http", "http://wger.de/media/x.jpg"],
      ["credentials in the url", "https://wger.de@evil.example/media/x.jpg"],
      ["an address", "https://127.0.0.1/media/x.jpg"],
      ["no url at all", "not a url"],
    ])("is not fetched: %s", async (_name, image) => {
      const { fetchMock, written } = await run(image);
      expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => !url.includes("/exerciseimage/"))).toEqual([]);
      expect(written).toBe(false);
    });

    it("is fetched without following a redirect", async () => {
      const { fetchMock, written } = await run("https://wger.de/media/x.jpg");
      const photoCall = fetchMock.mock.calls.find(([url]) => String(url) === "https://wger.de/media/x.jpg")!;
      expect(photoCall[1]?.redirect).toBe("error");
      expect(written).toBe(true);
    });

    it("is not stored when the server redirects (fetch rejects)", async () => {
      const { written } = await run("https://wger.de/media/x.jpg", () => {
        throw new TypeError("fetch failed");
      });
      expect(written).toBe(false);
    });

    it("is not stored when it is larger than 5 MB", async () => {
      const big = Buffer.alloc(5 * 1024 * 1024 + 1);
      const { written } = await run("https://wger.de/media/x.jpg", () => ({ ok: true, arrayBuffer: async () => big }));
      expect(written).toBe(false);
    });

    it("is not stored when it declares more than 5 MB", async () => {
      const { written } = await run("https://wger.de/media/x.jpg", () => ({
        ok: true,
        headers: new Headers({ "content-length": String(6 * 1024 * 1024) }),
        arrayBuffer: async () => Buffer.from("x"),
      }));
      expect(written).toBe(false);
    });
  });

  it("prefers free-exercise-db over the wger fallback when both ids are set", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/Back_Squat/0.jpg") || url.endsWith("/Back_Squat/1.jpg")) return okBinary("fedb-bytes");
      throw new Error(`unexpected url (wger should not be reached): ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await ingestImages([entry({ slug: "back-squat", freeExerciseDbId: "Back_Squat", wgerImageId: 1736 })], tmpDir);

    expect(readFileSync(join(tmpDir, "back-squat", "start.jpg"), "utf-8")).toBe("fedb-bytes");
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).not.toContain("exerciseimage");
    }
  });

  it("warns and writes nothing when wger has no image for the given wgerImageId", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => okJson({ results: [] })));

    await ingestImages([entry({ slug: "no-photo", wgerImageId: 999 })], tmpDir);

    expect(existsSync(join(tmpDir, "no-photo", "start.jpg"))).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no wger image found for "no-photo"'));
  });

  it("skips entries with neither a freeExerciseDbId nor a wgerImageId, touching neither network nor disk", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await ingestImages([entry({ slug: "no-source" })], tmpDir);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(join(tmpDir, "no-source"))).toBe(false);
  });

  it("logs a summary with correct per-source and skipped counts", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/Free_A/")) return okBinary("x");
        if (url.includes("/exerciseimage/")) return okJson({ results: [{ image: "https://wger.de/media/x.jpg" }] });
        if (url === "https://wger.de/media/x.jpg") return okBinary("y");
        throw new Error(`unexpected url: ${url}`);
      }),
    );

    await ingestImages(
      [
        entry({ slug: "a", freeExerciseDbId: "Free_A" }),
        entry({ slug: "b", freeExerciseDbId: null, wgerImageId: 5 }),
        entry({ slug: "c", freeExerciseDbId: null, wgerImageId: null }),
      ],
      tmpDir,
    );

    expect(log).toHaveBeenCalledWith("images: mirrored 1 (free-exercise-db) + 1 (wger), skipped 1 (no source id) of 3");
  });

  it("counts HTTP 429 and 5xx answers as transient failures, and 404 as permanent", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const status: Record<string, number> = { Busy: 429, Broken: 502, Gone: 404 };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: false, status: status[url.split("/").at(-2)!] })));

    const transient = await ingestImages(
      ["Busy", "Broken", "Gone"].map((id) => entry({ slug: id.toLowerCase(), freeExerciseDbId: id })),
      tmpDir,
    );

    expect(transient).toBe(4);
  });

  it.each([
    ["a network error", async () => Promise.reject(new Error("offline")), 1],
    ["HTTP 503", async () => ({ ok: false, status: 503 }), 1],
    ["HTTP 404", async () => ({ ok: false, status: 404 }), 0],
  ])("counts a wger lookup that ends in %s the right transient count", async (_name, respond, expected) => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(respond));

    expect(await ingestImages([entry({ slug: "a", wgerImageId: 5 })], tmpDir)).toBe(expected);
  });

  it("counts a 5xx on the wger photo itself as transient", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/exerciseimage/") ? okJson({ results: [{ image: "https://wger.de/media/x.jpg" }] }) : { ok: false, status: 500 },
      ),
    );

    expect(await ingestImages([entry({ slug: "a", wgerImageId: 5 })], tmpDir)).toBe(1);
  });
});

describe("ingestImages resuming", () => {
  const squat = () => entry({ freeExerciseDbId: "Back_Squat" });
  const target = (name: string) => join(tmpDir!, "back-squat", name);

  function makeDir() {
    tmpDir = mkdtempSync(join(tmpdir(), "liftr-ingest-images-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(tmpDir, "back-squat"));
  }

  afterEach(() => {
    disk.full = false;
  });

  it("downloads only the files that are missing or empty", async () => {
    makeDir();
    writeFileSync(target("start.jpg"), "kept");
    writeFileSync(target("end.jpg"), "");
    const fetchMock = vi.fn(async (_url: string) => okBinary("new-bytes"));
    vi.stubGlobal("fetch", fetchMock);

    expect(await ingestImages([squat()], tmpDir!)).toBe(0);

    expect(fetchMock.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual(["1.jpg"]);
    expect(readFileSync(target("start.jpg"), "utf-8")).toBe("kept");
    expect(readFileSync(target("end.jpg"), "utf-8")).toBe("new-bytes");
  });

  it("asks wger nothing for a photo that is there", async () => {
    makeDir();
    writeFileSync(target("start.jpg"), "kept");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(await ingestImages([entry({ wgerImageId: 5 })], tmpDir!)).toBe(0);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves no file behind when a write stops halfway", async () => {
    makeDir();
    vi.stubGlobal("fetch", vi.fn(async () => okBinary("full-bytes")));
    disk.full = true;

    await expect(ingestImages([squat()], tmpDir!)).rejects.toThrow("ENOSPC");

    expect(readdirSync(join(tmpDir!, "back-squat"))).toEqual([]);
  });

  it("stops at the time limit and reports the rest as still to do", async () => {
    makeDir();
    // Answers only when the caller gives up.
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          if (init.signal!.aborted) return reject(init.signal!.reason);
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const others = ["a", "b", "c"].map((slug) => entry({ slug, freeExerciseDbId: slug }));

    const left = await ingestImages([squat(), ...others], tmpDir!, { timeLimitMs: 50 });

    expect(left).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
  }, 5_000);
});

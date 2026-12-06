import { describe, expect, it } from "vitest";
import { BLANK_IMAGE_MAX_BYTES, judgeStateTile, pngCoverage, pngDominantShare } from "~server/lib/tileImage.js";
import { makePng } from "../helpers/png.js";

const JPEG = (n: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 3)]);

describe("pngCoverage", () => {
  it.each([0, 1, 2, 3, 4] as const)("reads a fully opaque RGBA tile with filter %i", (filter) => {
    expect(pngCoverage(makePng({ filter }))).toBe("full");
  });

  it.each([0, 1, 2, 3, 4] as const)("reads a fully transparent RGBA tile with filter %i", (filter) => {
    expect(pngCoverage(makePng({ filter, alpha: () => 0 }))).toBe("empty");
  });

  it.each([0, 4] as const)("detects a half transparent tile with filter %i", (filter) => {
    expect(pngCoverage(makePng({ filter, alpha: (x) => (x < 32 ? 0 : 255) }))).toBe("partial");
    expect(pngCoverage(makePng({ filter, alpha: (x, y) => (x === 10 && y === 10 ? 0 : 255) }))).toBe("partial");
  });

  it("reads grey and alpha, and an RGB tile without alpha", () => {
    expect(pngCoverage(makePng({ colorType: 4, alpha: () => 0 }))).toBe("empty");
    expect(pngCoverage(makePng({ colorType: 4 }))).toBe("full");
    expect(pngCoverage(makePng({ colorType: 2 }))).toBe("full");
  });

  it("never calls a PNG with a transparency key or palette transparency full", () => {
    expect(pngCoverage(makePng({ colorType: 2, withTrns: true }))).toBe("partial");
    expect(pngCoverage(makePng({ colorType: 3, withTrns: true }))).toBe("partial");
  });

  it("calls broken data invalid", () => {
    const good = makePng();
    expect(pngCoverage(good.subarray(0, 40))).toBe("invalid");
    expect(pngCoverage(Buffer.concat([good.subarray(0, 8), Buffer.alloc(40, 1)]))).toBe("invalid");
    const huge = Buffer.from(good);
    huge.writeUInt32BE(5000, 16);
    expect(pngCoverage(huge)).toBe("invalid");
  });
});

describe("judgeStateTile", () => {
  it("treats a small image as the service's empty answer", () => {
    expect(judgeStateTile(JPEG(600), "image/jpeg")).toBe("blank");
    expect(judgeStateTile(JPEG(BLANK_IMAGE_MAX_BYTES), "image/jpeg")).toBe("good");
    expect(judgeStateTile(Buffer.alloc(334, 1), "image/png")).toBe("blank");
  });

  it("accepts an opaque PNG, rejects a transparent one and a partly transparent one", () => {
    expect(judgeStateTile(makePng(), "image/png")).toBe("good");
    expect(judgeStateTile(makePng({ alpha: () => 0 }), "image/png")).toBe("blank");
    expect(judgeStateTile(makePng({ alpha: (x) => (x < 32 ? 0 : 255) }), "image/png")).toBe("partial");
  });
});

describe("opaque fill of a border tile", () => {
  const leftThird = (x: number) => x < 22;
  it("measures the share of the most common colour", () => {
    expect(pngDominantShare(makePng({ colorType: 6, solid: (x) => x < 32 }))).toBeGreaterThanOrEqual(0.5);
    expect(pngDominantShare(makePng({ colorType: 2, solid: (x) => x < 32 }))).toBeGreaterThanOrEqual(0.5);
    expect(pngDominantShare(makePng({ colorType: 6 }))).toBeLessThan(0.05);
  });

  it("calls an opaque border tile with a fill of 25 percent or more partial, and keeps interior tiles", () => {
    const filled = makePng({ colorType: 6, solid: (x) => leftThird(x) || x < 26 });
    const rgb = makePng({ colorType: 2, solid: (x) => x < 20 });
    expect(judgeStateTile(filled, "image/png", true)).toBe("partial");
    expect(judgeStateTile(rgb, "image/png", true)).toBe("partial");
    expect(judgeStateTile(filled, "image/png", false)).toBe("good");
    expect(judgeStateTile(makePng(), "image/png", true)).toBe("good");
  });

  it("keeps a tile whose most common colour stays under 25 percent", () => {
    expect(judgeStateTile(makePng({ solid: (x) => x < 10 }), "image/png", true)).toBe("good");
  });
});

describe("decoder size limit", () => {
  it("decodes a 512 px tile and refuses a larger one", () => {
    expect(pngCoverage(makePng({ size: 512 }))).toBe("full");
    expect(pngCoverage(makePng({ size: 513 }))).toBe("invalid");
  });
});

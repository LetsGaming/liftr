import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

const images = read("Dockerfile")
  .split(/\r?\n/)
  .filter((line) => line.startsWith("FROM node:"))
  .map((line) => line.split(" ")[1]!);
const dockerMajor = images[0]?.match(/^node:(\d+)/)?.[1];

type Workflow = { jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }> };

describe("supported Node release", () => {
  it("builds every image stage from the same digest-pinned base", () => {
    expect(images).toHaveLength(2);
    expect(images[0]).toMatch(/^node:\d+-slim@sha256:[0-9a-f]{64}$/);
    expect(new Set(images).size).toBe(1);
  });

  it("runs every workflow on the image's Node major", () => {
    const versions = readdirSync(new URL("../../.github/workflows", import.meta.url)).flatMap((file) =>
      Object.values((parse(read(`.github/workflows/${file}`)) as Workflow).jobs)
        .flatMap((job) => job.steps ?? [])
        .filter((step) => step.uses?.startsWith("actions/setup-node@"))
        .map((step) => String(step.with?.["node-version"])),
    );
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions)).toEqual(new Set([dockerMajor]));
  });

  it("declares the same Node floor in every manifest", () => {
    const manifests = [
      "package.json",
      ...readdirSync(new URL("../../packages", import.meta.url)).map((name) => `packages/${name}/package.json`),
    ];
    for (const manifest of manifests) {
      expect(JSON.parse(read(manifest)).engines?.node, manifest).toBe(">=22.22.2");
    }
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { headingSlugs, runChecks, slugify } from "../../scripts/lib/docLinks.mjs";

const script = fileURLToPath(new URL("../../scripts/check-doc-links.mjs", import.meta.url));
const dirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "doc-links-"));
  dirs.push(root);
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const APP = `const healthResponse = z.object({ ok: z.literal(true), service: z.literal("liftr"), version: z.string() });`;

describe("slugify", () => {
  it("follows the GitHub rules", () => {
    expect(slugify("Auth & `Tokens` (v2)")).toBe("auth--tokens-v2");
    expect(slugify("A [link](x.md) here")).toBe("a-link-here");
  });

  it("suffixes duplicate headings", () => {
    expect([...headingSlugs("# A\n\n## A\n\n## A\n")]).toEqual(["a", "a-1", "a-2"]);
  });

  it("ignores headings inside fences", () => {
    expect(headingSlugs("```\n# not a heading\n```\n# Real\n").has("not-a-heading")).toBe(false);
  });
});

describe("check-doc-links", () => {
  it("passes on a clean fixture", () => {
    const root = fixture({
      "README.md": "# Hi\n\nSee [guide](docs/guide.md#setup) and `docs/guide.md`.\n",
      "docs/guide.md": "# Guide\n\n## Setup\n\nBack to [top](#guide).\n",
    });
    const run = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
    expect(run.status).toBe(0);
  });

  it("fails on a broken link, a broken anchor and a missing path", () => {
    const root = fixture({
      "README.md": [
        "# Hi",
        "",
        "[gone](docs/missing.md)",
        "[bad anchor](docs/guide.md#nope)",
        "Code is in `packages/server/src/nothing.ts`.",
        "",
      ].join("\n"),
      "docs/guide.md": "# Guide\n",
    });
    const result = runChecks(root);
    expect(result.links.map((i: { target: string }) => i.target)).toEqual(["docs/missing.md"]);
    expect(result.anchors.map((i: { target: string }) => i.target)).toEqual(["docs/guide.md#nope"]);
    expect(result.paths.map((i: { target: string }) => i.target)).toEqual(["packages/server/src/nothing.ts"]);
    const run = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
    expect(run.status).toBe(1);
  });

  it("skips code fences, globs and placeholders", () => {
    const root = fixture({
      "README.md": "```\n[x](nope.md)\n```\n\n`packages/*/src/a.ts` `docs/<id>/a.md` `scripts/run`\n",
    });
    const result = runChecks(root);
    expect(result.links).toEqual([]);
    expect(result.paths).toEqual([]);
  });

  it("reports links into untracked folders", () => {
    const root = fixture({ "README.md": "[plan](docs/plans/x.md)\n", "docs/plans/x.md": "# x\n" });
    expect(runChecks(root).untracked).toHaveLength(1);
  });

  it("compares the documented health shape with the route", () => {
    const root = fixture({
      "packages/server/src/app.ts": APP,
      "docs/a.md": "`GET /api/health` returns `{ status: \"ok\", version: 1 }`.\n",
      "docs/b.md": "`/api/health` returns a JSON object with `ok`, `service` and `version`.\n",
    });
    const result = runChecks(root);
    expect(result.health.map((i: { file: string }) => i.file)).toEqual(["docs/a.md"]);
  });

  it("compares a stated route count with router.ts", () => {
    const root = fixture({
      "packages/client/src/router.ts": "const r = [\n  { path: '/' },\n  { path: '/a' },\n];\n",
      "docs/a.md": "`router.ts` has 5 routes total.\n",
    });
    expect(runChecks(root).routeCount).toHaveLength(1);
  });

  it("warns about env names without failing", () => {
    const root = fixture({
      ".env.example": "# LIFTR_REAL=1\n",
      "README.md": "Set `LIFTR_GHOST`.\n",
    });
    const run = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("LIFTR_GHOST");
    expect(run.stdout).toContain("LIFTR_REAL");
  });
});

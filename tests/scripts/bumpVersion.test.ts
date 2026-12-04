import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const MIGRATIONS = "tests/db/fixtures/released-migrations.json";
const RELEASES = "tests/db/fixtures/releases.json";

describe("bump-version.mjs records the released migrations", () => {
  let root: string;

  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  const read = (file: string) => readFileSync(path.join(root, file), "utf8");
  const json = <T>(file: string) => JSON.parse(read(file)) as T;
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const bump = (...args: string[]) =>
    execFileSync(process.execPath, [path.join(root, "scripts/bump-version.mjs"), ...args], { cwd: root, stdio: "pipe" });

  const first = { tag: "0000_first", when: 100, sha256: sha256("CREATE one;\n") };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "liftr-bump-"));
    cpSync(path.join(REPO, "scripts"), path.join(root, "scripts"), { recursive: true });
    write("package.json", JSON.stringify({ version: "1.0.0" }));
    write("packages/db/package.json", JSON.stringify({ version: "1.0.0" }));
    write(
      "packages/db/drizzle/meta/_journal.json",
      JSON.stringify({ entries: [{ tag: "0000_first", when: 100 }, { tag: "0001_second", when: 200 }] }),
    );
    write("packages/db/drizzle/0000_first.sql", "CREATE one;\n");
    write("packages/db/drizzle/0001_second.sql", "CREATE two;\r\n");
    write(MIGRATIONS, JSON.stringify([first]));
    write(RELEASES, `{\n  "v1.0.0": { "line": "current", "migrations": 1 }\n}\n`);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("adds the new migrations and the new release", () => {
    bump("minor", "--yes");

    expect(json(MIGRATIONS)).toEqual([first, { tag: "0001_second", when: 200, sha256: sha256("CREATE two;\n") }]);
    expect(read(RELEASES)).toBe(
      `{\n  "v1.0.0": { "line": "current", "migrations": 1 },\n  "v1.1.0": { "line": "current", "migrations": 2 }\n}\n`,
    );
  });

  it("writes nothing on a dry run", () => {
    const before = [read(MIGRATIONS), read(RELEASES)];

    bump("minor", "--dry-run");

    expect([read(MIGRATIONS), read(RELEASES)]).toEqual(before);
  });

  it("stops the release, before it writes anything, when a released migration changed", () => {
    write("packages/db/drizzle/0000_first.sql", "CREATE something else;\n");

    expect(() => bump("minor", "--yes")).toThrow(/0000_first/);

    expect(json("package.json")).toEqual({ version: "1.0.0" });
  });
});

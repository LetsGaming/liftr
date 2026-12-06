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

describe("bump-version.mjs writes the changelog", () => {
  let root: string;

  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  const read = (file: string) => readFileSync(path.join(root, file), "utf8");
  const run = (script: string, ...args: string[]) =>
    execFileSync(process.execPath, [path.join(root, script), ...args], { cwd: root, stdio: "pipe" }).toString();
  const bump = (...args: string[]) => run("scripts/bump-version.mjs", ...args);
  const sectionOf = (version: string) => run("scripts/changelog-section.mjs", version).trim();

  const unreleased = [
    "### Added",
    "",
    "- **Faster sync.** The sync now needs 2.5 seconds instead of 10. It works with Node 22.22.2 or newer (e.g. in Docker). Upgrade from 1.10.0 first!",
    "- A plain entry. It has a second sentence, and the long line is",
    "  wrapped on two lines. Is that all? Yes.",
    "  - A nested note stays with its entry.",
    "",
    "### Fixed",
    "",
    "- Logging out no longer fails. Details: see docs/guides/foo.md.",
  ].join("\n");

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "liftr-bump-"));
    cpSync(path.join(REPO, "scripts"), path.join(root, "scripts"), { recursive: true });
    write("package.json", JSON.stringify({ version: "1.0.0" }));
    write("packages/db/package.json", JSON.stringify({ version: "1.0.0" }));
    write(
      "packages/db/drizzle/meta/_journal.json",
      JSON.stringify({ entries: [{ tag: "0000_first", when: 100 }] }),
    );
    write("packages/db/drizzle/0000_first.sql", "CREATE one;\n");
    write(MIGRATIONS, JSON.stringify([{ tag: "0000_first", when: 100, sha256: createHash("sha256").update("CREATE one;\n").digest("hex") }]));
    write(RELEASES, `{\n  "v1.0.0": { "line": "current", "migrations": 1 }\n}\n`);
    write("CHANGELOG.md", `# Changelog\n\n## [Unreleased]\n\n${unreleased}\n\n## [1.0.0] - 2026-01-01\n\n- Old.\n`);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("keeps whole entries by default", () => {
    bump("minor", "--yes");

    const changelog = read("CHANGELOG.md");
    expect(changelog).toContain(`## [Unreleased]\n\n## [1.1.0] - `);
    expect(changelog).toContain(`\n\n${unreleased}\n\n## [1.0.0] - 2026-01-01`);
    expect(sectionOf("1.1.0")).toBe(unreleased);
  });

  it("still accepts --keep-unreleased-details and writes the same text", () => {
    bump("minor", "--yes", "--keep-unreleased-details");

    expect(sectionOf("1.1.0")).toBe(unreleased);
  });

  it("cuts entries only with --short-notes, and not at abbreviations, versions or decimals", () => {
    bump("minor", "--yes", "--short-notes");

    expect(sectionOf("1.1.0")).toBe(
      [
        "### Added",
        "",
        "- **Faster sync.** The sync now needs 2.5 seconds instead of 10.",
        "- A plain entry.",
        "",
        "### Fixed",
        "",
        "- Logging out no longer fails.",
      ].join("\n"),
    );
  });

  it("shows the section it would write on a dry run, and writes nothing", () => {
    const before = read("CHANGELOG.md");

    const out = bump("minor", "--dry-run");

    expect(out).toContain("A nested note stays with its entry.");
    expect(out).toContain("Upgrade from 1.10.0 first!");
    expect(read("CHANGELOG.md")).toBe(before);
  });

  it("writes a line for a release with an empty [Unreleased]", () => {
    write("CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n- Old.\n");

    bump("patch", "--yes");

    expect(sectionOf("1.0.1")).toBe("- Internal updates and minor improvements.");
  });
});

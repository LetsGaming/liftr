/**
 * Records which migrations a release ships, in the fixtures that tests/db/migrations.test.ts reads:
 * released-migrations.json (a released file must never change) and releases.json (every released
 * tag gets an upgrade test).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DRIZZLE = "packages/db/drizzle";
const RELEASED = "tests/db/fixtures/released-migrations.json";
const RELEASES = "tests/db/fixtures/releases.json";

/** Returns the edits for bump-version.mjs, and writes nothing itself. Throws when a missing fixture
 *  or a changed released migration must stop the release. */
export function recordReleasedMigrations(root, version) {
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const edit = (rel, content) => ({ rel, write: () => fs.writeFileSync(path.join(root, rel), content) });

  const current = JSON.parse(read(`${DRIZZLE}/meta/_journal.json`)).entries.map(({ tag, when }) => {
    const sql = read(`${DRIZZLE}/${tag}.sql`).replaceAll("\r\n", "\n");
    return { tag, when, sha256: createHash("sha256").update(sql).digest("hex") };
  });
  const released = JSON.parse(read(RELEASED));
  const changed = released.find(
    (old, i) => old.tag !== current[i]?.tag || old.when !== current[i].when || old.sha256 !== current[i].sha256,
  );
  if (changed) throw new Error(`Released migration ${changed.tag} changed or is missing. Restore it before you release.`);

  const edits = [];
  if (current.length > released.length) edits.push(edit(RELEASED, `${JSON.stringify(current, null, 2)}\n`));

  const releases = JSON.parse(read(RELEASES));
  const tag = `v${version}`;
  if (!releases[tag]) {
    releases[tag] = { line: "current", migrations: current.length };
    const lines = Object.entries(releases).map(
      ([name, { line, migrations }]) => `  "${name}": { "line": "${line}", "migrations": ${migrations} }`,
    );
    edits.push(edit(RELEASES, `{\n${lines.join(",\n")}\n}\n`));
  }
  return edits;
}

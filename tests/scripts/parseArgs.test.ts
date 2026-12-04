import { describe, expect, it } from "vitest";
import { parseArgs } from "../../scripts/lib/parseArgs.mjs";

describe("parseArgs", () => {
  it("reads the id and the flags", () => {
    expect(parseArgs([])).toEqual({ id: "default", verbose: false, fresh: false, loggedout: false });
    expect(parseArgs(["--fresh", "--id", "a-1", "--loggedout"])).toMatchObject({ id: "a-1", fresh: true, loggedout: true });
  });

  it("never falls back to another id when --id is written wrongly", () => {
    expect(() => parseArgs(["--id=foo"])).toThrow(/--id <name>/);
    expect(() => parseArgs(["--id"])).toThrow(/--id needs a name/);
    expect(() => parseArgs(["--id", "--fresh"])).toThrow(/--id needs a name/);
    expect(() => parseArgs(["--id", "../x"])).toThrow(/alphanumeric/);
  });
});

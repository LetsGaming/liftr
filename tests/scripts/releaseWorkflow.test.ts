import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Workflow {
  jobs: Record<string, { permissions?: Record<string, string>; steps?: Step[] }>;
}

const release = parse(read(".github/workflows/release.yml")) as Workflow;
const SECRETS = ["ANDROID_KEYSTORE_BASE64", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS", "ANDROID_KEY_PASSWORD"];

describe("release workflow", () => {
  it("fails the APK build before any build step when a signing secret is missing", () => {
    const steps = release.jobs["build-apk"]!.steps!;
    const guard = steps.findIndex((step) => SECRETS.every((name) => step.env && Object.values(step.env).some((v) => v.includes(`secrets.${name}`))));
    const firstBuild = steps.findIndex((step) => step.run?.includes("gradlew"));
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(firstBuild);
    const run = steps[guard]!.run!;
    expect(run).toContain("::error::");
    expect(run).toContain("exit 1");
    expect(run).not.toContain("UNSIGNED");
    expect(steps[guard]).not.toHaveProperty("if");
  });

  it("lets check-ci read the repository as well as the checks", () => {
    expect(release.jobs["check-ci"]!.permissions).toEqual({ checks: "read", contents: "read" });
  });

  it("pins every action in every workflow to a commit", () => {
    for (const file of readdirSync(new URL("../../.github/workflows", import.meta.url))) {
      const workflow = parse(read(`.github/workflows/${file}`)) as Workflow;
      for (const job of Object.values(workflow.jobs)) {
        for (const step of job.steps ?? []) {
          if (step.uses && !step.uses.startsWith("./")) expect(step.uses, `${file}: ${step.uses}`).toMatch(/@[0-9a-f]{40}$/);
        }
      }
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

async function loadEnv() {
  vi.resetModules();
  return (await import("~server/env.js")).env;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("LIFTR_TRUST_PROXY", () => {
  it("trusts no proxy when unset or blank", async () => {
    vi.stubEnv("LIFTR_TRUST_PROXY", undefined);
    expect((await loadEnv()).trustProxy).toBe(false);
    vi.stubEnv("LIFTR_TRUST_PROXY", " , ");
    expect((await loadEnv()).trustProxy).toBe(false);
  });

  it("takes a comma-separated list of proxy addresses", async () => {
    vi.stubEnv("LIFTR_TRUST_PROXY", "127.0.0.1, 172.16.0.0/12");
    expect((await loadEnv()).trustProxy).toEqual(["127.0.0.1", "172.16.0.0/12"]);
  });
});

describe("LIFTR_ALLOWED_ORIGINS", () => {
  // An empty value is an empty allow-list, not "reflect any origin".
  it("keeps an empty value apart from an unset one", async () => {
    vi.stubEnv("LIFTR_ALLOWED_ORIGINS", undefined);
    expect((await loadEnv()).allowedOrigins).toBeNull();
    vi.stubEnv("LIFTR_ALLOWED_ORIGINS", "");
    expect((await loadEnv()).allowedOrigins).toEqual([]);
  });
});

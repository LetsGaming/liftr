import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { configureApp } from "~server/app.js";

async function build(trustProxy: boolean | string[]) {
  const lines: string[] = [];
  const app = configureApp(Fastify({ logger: { level: "warn", stream: { write: (l: string) => void lines.push(l) } }, trustProxy }));
  app.get("/api/ping", async () => ({ ok: true }));
  await app.ready();
  return { app, lines };
}

const forwarded = (app: Awaited<ReturnType<typeof build>>["app"], value = "203.0.113.9") =>
  app.inject({ method: "GET", url: "/api/ping", headers: { "x-forwarded-for": value } });

describe("X-Forwarded-For without a trusted proxy", () => {
  it("warns once per start, with the advice and without the header value", async () => {
    const { app, lines } = await build(false);

    await forwarded(app);
    await forwarded(app, "198.51.100.7");

    const warnings = lines.filter((l) => l.includes("LIFTR_TRUST_PROXY"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("203.0.113.9");
    expect(warnings[0]).not.toContain("198.51.100.7");
  });

  it("stays quiet without the header", async () => {
    const { app, lines } = await build(false);
    await app.inject({ method: "GET", url: "/api/ping" });
    expect(lines.filter((l) => l.includes("LIFTR_TRUST_PROXY"))).toHaveLength(0);
  });

  it("stays quiet when a proxy is trusted", async () => {
    const { app, lines } = await build(["127.0.0.1"]);
    await forwarded(app);
    expect(lines.filter((l) => l.includes("LIFTR_TRUST_PROXY"))).toHaveLength(0);
  });
});

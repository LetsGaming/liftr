import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import staticFiles from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configureApp, IMAGES_CSP, imagesStaticOptions } from "~server/app.js";

describe("images carry a CSP", () => {
  let app: FastifyInstance;
  const root = mkdtempSync(path.join(tmpdir(), "liftr-images-csp-"));

  beforeAll(async () => {
    mkdirSync(path.join(root, "muscles"));
    writeFileSync(path.join(root, "muscles", "front-body.svg"), `<svg xmlns="http://www.w3.org/2000/svg"/>`);
    writeFileSync(path.join(root, "photo.jpg"), "jpeg");
    app = configureApp(Fastify({ logger: false }));
    await app.register(staticFiles, imagesStaticOptions(root));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(["/images/muscles/front-body.svg", "/images/photo.jpg"])("sends a restrictive CSP and nosniff for %s", async (url) => {
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-security-policy"]).toBe(IMAGES_CSP);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("blocks scripts and sandboxes a directly opened SVG", () => {
    expect(IMAGES_CSP).toContain("default-src 'none'");
    expect(IMAGES_CSP).toContain("sandbox");
    expect(IMAGES_CSP).not.toContain("script-src");
  });

  it("keeps the SVG content type", async () => {
    const res = await app.inject({ method: "GET", url: "/images/muscles/front-body.svg" });
    expect(res.headers["content-type"]).toContain("image/svg+xml");
  });
});

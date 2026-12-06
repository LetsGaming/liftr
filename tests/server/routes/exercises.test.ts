import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import os from "node:os";
import type { LiftrDb } from "@liftr/db";
import type { FastifyInstance } from "fastify";
import { registerExerciseRoutes } from "~server/routes/exercises.js";
import { createTestApp } from "../helpers/testApp.js";
import { insertTestExercise } from "../helpers/testDb.js";

let app: FastifyInstance;
let db: LiftrDb;

// Only used by the route for a live existsSync() check when computing `hasImage`: doesn't need
// to exist on disk for these tests, which never seed a real demo photo.
const imagesRoot = path.join(os.tmpdir(), "liftr-test-images-does-not-exist");

beforeEach(async () => {
  ({ app, db } = await createTestApp());
  registerExerciseRoutes(app, db, imagesRoot);
});

describe("GET /api/exercises", () => {
  it("returns an empty array when the catalog is empty", async () => {
    const res = await app.inject({ method: "GET", url: "/api/exercises" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });

  it("returns a seeded exercise with no muscle tags and hasImage false when no photo is mirrored", async () => {
    const exercise = await insertTestExercise(db, { slug: "bench-press", movementPattern: "push", isBodyweight: false });

    const res = await app.inject({ method: "GET", url: "/api/exercises" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      id: exercise.id,
      slug: "bench-press",
      movementPattern: "push",
      isBodyweight: false,
      isCustom: false,
      hasImage: false,
      muscles: [],
    });
  });

  it("forbids storing the catalog, which needs a session", async () => {
    const res = await app.inject({ method: "GET", url: "/api/exercises" });

    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("POST /api/exercises", () => {
  it("creates a custom exercise and returns 201", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/exercises",
      payload: {
        slug: "my-custom-move",
        name: "My Custom Move",
        movementPattern: "push-horizontal",
        isBodyweight: false,
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ slug: "my-custom-move", name: "My Custom Move", isCustom: true });
  });

  it("returns exactly the list item shape, with no internal columns", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/exercises",
      payload: { slug: "shape-move", name: "Shape Move", movementPattern: "push-horizontal", isBodyweight: false },
    });
    const list = await app.inject({ method: "GET", url: "/api/exercises" });

    expect(res.statusCode).toBe(201);
    const created = res.json();
    expect(Object.keys(created).sort()).toEqual(Object.keys(list.json()[0]).sort());
    expect(created).not.toHaveProperty("createdByUserId");
    expect(created).toEqual(list.json()[0]);
  });

  it("answers 409 exercise_exists for a second custom exercise with the same slug", async () => {
    const payload = { slug: "twice-move", name: "Twice", movementPattern: "push-horizontal", isBodyweight: false };
    const first = await app.inject({ method: "POST", url: "/api/exercises", payload });
    const second = await app.inject({ method: "POST", url: "/api/exercises", payload: { ...payload, name: "Other name" } });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "exercise_exists" });
    const list = (await app.inject({ method: "GET", url: "/api/exercises" })).json();
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("Twice");
  });

  it("answers 409 for a slug of a catalog exercise and leaves the catalog entry as it was", async () => {
    await insertTestExercise(db, { slug: "bench-press", movementPattern: "push", isCustom: false });
    const res = await app.inject({
      method: "POST",
      url: "/api/exercises",
      payload: { slug: "bench-press", name: "Mine", movementPattern: "push-horizontal", isBodyweight: false },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "exercise_exists" });
    const list = (await app.inject({ method: "GET", url: "/api/exercises" })).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ slug: "bench-press", isCustom: false, name: null });
  });

  it("rejects a slug with an invalid shape (uppercase/spaces) with a 400 invalid_request", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/exercises",
      payload: {
        slug: "My Custom Move",
        name: "My Custom Move",
        movementPattern: "push-horizontal",
        isBodyweight: false,
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects a missing name with a 400 invalid_request", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/exercises",
      payload: {
        slug: "no-name-move",
        movementPattern: "push-horizontal",
        isBodyweight: false,
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects a missing movementPattern with a 400 invalid_request", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/exercises",
      payload: {
        slug: "no-pattern-move",
        name: "No Pattern Move",
        isBodyweight: false,
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });
});

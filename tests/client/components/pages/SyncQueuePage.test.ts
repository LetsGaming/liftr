// Real stores, real idb.ts and real api.ts: only the `idb` package, `fetch` and the share path are
// fakes.
import { flushPromises, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../../helpers/fakeIdb";
import { mountWithProviders } from "../../helpers/mountWithProviders";

vi.mock("idb", async () => ({ openDB: (await import("../../helpers/fakeIdb")).openDB }));
const { shareMock } = vi.hoisted(() => ({ shareMock: vi.fn() }));
vi.mock("~client/lib/shareCard", () => ({ shareOrDownloadBlob: shareMock }));

import { setPendingScope } from "~client/lib/api";
import { startSession } from "~client/lib/ownerScope";
import { countNeedingAttention } from "~client/lib/syncQueue";
import SyncQueuePage from "~client/pages/SyncQueuePage.vue";

const HERE = window.location.origin;
const MINE = `${HERE}|anna`;
const OLD_LAN = "http://192.168.0.10:8080|anna";
const OLD_HTTP = "http://liftr.example.com|anna";
const NOT_MINE = "http://192.168.0.10:8080|ben";
const DEAD = "pending:dead";
const DAY = 24 * 60 * 60 * 1000;

let sent: string[] = [];
let rejectWith: string | null = null;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

const outbox = () => fakeIdb.stores.outbox as Map<string, { scope?: string; firstRejectedAt?: number; rejectedError?: string }>;
const workouts = () => fakeIdb.stores.activeWorkout as Map<string, { workoutId: string; scope: string }>;

function seed(clientId: string, scope: string, extra: Record<string, unknown> = {}) {
  outbox().set(clientId, {
    clientId,
    type: "log_set",
    payload: { workoutExerciseId: "we", setIndex: 0, weightKg: 80, reps: 5, loggedAt: "2026-12-01T10:00:00.000Z" },
    queuedAt: Date.now(),
    scope,
    ...extra,
  } as never);
}

function seedWorkout(scope: string, workoutId: string) {
  workouts().set(`current|${scope}`, { workoutId, scope, exercises: [] } as never);
}

async function mountPage() {
  const wrapper = mountWithProviders(SyncQueuePage);
  await flushPromises();
  return wrapper;
}

async function tap(wrapper: VueWrapper, selector: string) {
  await wrapper.get(selector).trigger("click");
  await flushPromises();
}

const group = (scope: string) => `[data-scope="${scope}"]`;

beforeEach(async () => {
  localStorage.clear();
  fakeIdb.reset();
  sent = [];
  rejectWith = null;
  shareMock.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/auth/me")) return json({ id: "anna", name: "Anna A", username: "anna" });
      const items = (JSON.parse(init!.body as string) as { items: { clientId: string }[] }).items;
      sent.push(...items.map((i) => i.clientId));
      return json({
        results: items.map((i) =>
          rejectWith ? { clientId: i.clientId, status: "error", error: rejectWith } : { clientId: i.clientId, status: "created" },
        ),
      });
    }),
  );
  await startSession("token-anna");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SyncQueuePage", () => {
  it("lists pending and rejected items", async () => {
    seed("pending", MINE);
    seed("rejected", MINE, { firstRejectedAt: Date.now(), rejectedError: "implausible_set" });
    seed("stuck", MINE, { firstRejectedAt: Date.now() - 4 * DAY, rejectedError: "something_new" });
    seed("other-user", `${HERE}|ben`);
    seed("other-user-elsewhere", NOT_MINE);

    const wrapper = await mountPage();

    expect(wrapper.findAll("[data-item]").map((row) => row.attributes("data-item"))).toEqual(["pending", "rejected", "stuck"]);
    expect(wrapper.get('[data-item="pending"]').text()).toContain("Wartet auf Übertragung");
    expect(wrapper.get('[data-item="pending"]').text()).toContain("80 kg × 5");
    expect(wrapper.get('[data-item="rejected"]').text()).toContain("Gewicht oder Wiederholungen sind unplausibel");
    expect(wrapper.get('[data-item="stuck"]').text()).toContain("something_new");
    expect(wrapper.get('[data-item="stuck"]').text()).toContain("nicht mehr automatisch");
    expect(wrapper.find("[data-scope]").exists()).toBe(false);
  });

  it("retry clears firstRejectedAt and flushes", async () => {
    seed("stuck", MINE, { firstRejectedAt: Date.now() - 4 * DAY, rejectedError: "unknown_workout" });
    const wrapper = await mountPage();

    rejectWith = "implausible_set";
    await tap(wrapper, "[data-retry]");
    expect(sent).toEqual(["stuck"]);
    expect(outbox().get("stuck")!.firstRejectedAt).toBeGreaterThan(Date.now() - DAY);
    expect(wrapper.text()).toContain("Gewicht oder Wiederholungen sind unplausibel");

    rejectWith = null;
    await tap(wrapper, "[data-retry]");
    expect(sent).toEqual(["stuck", "stuck"]);
    expect(outbox().size).toBe(0);
    expect(wrapper.find("[data-item]").exists()).toBe(false);
  });

  it("export returns the items as JSON", async () => {
    seed("a", MINE, { queuedAt: 1 });
    seed("b", MINE, { queuedAt: 2, firstRejectedAt: 5, rejectedError: "implausible_set" });
    seed("other-user", `${HERE}|ben`);
    const wrapper = await mountPage();

    await tap(wrapper, "[data-export]");

    const [blob, filename] = shareMock.mock.calls[0] as [Blob, string];
    expect(filename).toMatch(/^liftr-unsent-\d{4}-\d{2}-\d{2}\.json$/);
    expect(blob.type).toBe("application/json");
    const text = await blob.text();
    expect(text).not.toContain("token-anna");
    const items = JSON.parse(text) as Record<string, unknown>[];
    expect(items.map((i) => i.clientId)).toEqual(["a", "b"]);
    expect(items[1]).toMatchObject({ type: "log_set", queuedAt: 2, firstRejectedAt: 5, rejectedError: "implausible_set" });
    expect(items[1]!.payload).toMatchObject({ weightKg: 80, reps: 5 });
  });

  it("moving needs a confirm and rescopes only the chosen entries", async () => {
    seed("lan", OLD_LAN, { firstRejectedAt: Date.now() - 4 * DAY });
    seed("http", OLD_HTTP);
    seed("other-user", NOT_MINE);
    seed("unassigned", DEAD);
    const wrapper = await mountPage();

    expect(wrapper.findAll("[data-scope]").map((g) => g.attributes("data-scope")).sort()).toEqual([OLD_LAN, OLD_HTTP, DEAD].sort());
    expect(wrapper.get(group(OLD_LAN)).text()).toContain("http://192.168.0.10:8080");

    await tap(wrapper, `${group(OLD_LAN)} [data-start]`);
    const warning = wrapper.get(`${group(OLD_LAN)} [data-warning]`).text();
    expect(warning).toContain("http://192.168.0.10:8080");
    expect(warning).toContain(HERE);
    expect(outbox().get("lan")!.scope).toBe(OLD_LAN);
    expect(sent).toEqual([]);

    await tap(wrapper, `${group(OLD_LAN)} [data-cancel]`);
    expect(outbox().get("lan")!.scope).toBe(OLD_LAN);

    await tap(wrapper, `${group(OLD_LAN)} [data-start]`);
    await tap(wrapper, `${group(OLD_LAN)} [data-confirm]`);

    expect(sent).toEqual(["lan"]);
    expect(outbox().has("lan")).toBe(false);
    expect(outbox().get("http")!.scope).toBe(OLD_HTTP);
    expect(outbox().get("other-user")!.scope).toBe(NOT_MINE);
    expect(outbox().get("unassigned")!.scope).toBe(DEAD);
    expect(wrapper.find(group(OLD_LAN)).exists()).toBe(false);
  });

  it("claiming needs a confirm and never overwrites my active workout", async () => {
    seed("stranded", DEAD);
    seedWorkout(DEAD, "theirs");
    seedWorkout(MINE, "mine");
    const wrapper = await mountPage();

    await tap(wrapper, `${group(DEAD)} [data-start]`);
    const warning = wrapper.get(`${group(DEAD)} [data-warning]`).text();
    expect(warning).toContain("Anna A (anna)");
    expect(warning).toContain("wer damals dieses Gerät benutzt hat");
    expect(warning).toContain("beide bleiben erhalten");
    expect(outbox().get("stranded")!.scope).toBe(DEAD);
    expect(sent).toEqual([]);

    await tap(wrapper, `${group(DEAD)} [data-confirm]`);

    expect(sent).toEqual(["stranded"]);
    expect(workouts().get(`current|${MINE}`)!.workoutId).toBe("mine");
    expect(workouts().get(`current|${DEAD}`)!.workoutId).toBe("theirs");
    expect(wrapper.get(group(DEAD)).text()).toContain("beide bleiben erhalten");
  });

  it("claiming moves a stranded workout if I have none", async () => {
    seedWorkout(DEAD, "theirs");
    const wrapper = await mountPage();

    await tap(wrapper, `${group(DEAD)} [data-start]`);
    await tap(wrapper, `${group(DEAD)} [data-confirm]`);

    expect(workouts().get(`current|${MINE}`)).toMatchObject({ workoutId: "theirs", scope: MINE });
    expect(workouts().has(`current|${DEAD}`)).toBe(false);
    expect(wrapper.find("[data-scope]").exists()).toBe(false);
  });

  it("does not offer the marker of the current session as unassigned", async () => {
    setPendingScope("pending:now");
    seed("now", "pending:now");

    expect((await mountPage()).find("[data-scope]").exists()).toBe(false);
  });

  it("moves nothing if the session changed after the confirm opened", async () => {
    seed("lan", OLD_LAN);
    const wrapper = await mountPage();
    await tap(wrapper, `${group(OLD_LAN)} [data-start]`);

    localStorage.setItem("liftr.userId", "ben");
    await tap(wrapper, `${group(OLD_LAN)} [data-confirm]`);

    expect(outbox().get("lan")!.scope).toBe(OLD_LAN);
    expect(sent).toEqual([]);
  });

  it("counts rejected entries and entries under an old address", async () => {
    seed("pending", MINE);
    seed("unassigned", DEAD);
    seed("other-user", NOT_MINE);
    expect(await countNeedingAttention()).toBe(0);

    seed("rejected", MINE, { firstRejectedAt: Date.now() });
    seed("lan", OLD_LAN);
    seedWorkout(OLD_LAN, "old");
    expect(await countNeedingAttention()).toBe(3);
  });
});

describe("SyncQueuePage with an unsaved live run", () => {
  const runs = () => fakeIdb.stores.liveRun as Map<string, { clientId: string }>;
  const seedRun = (scope: string, clientId: string) =>
    runs().set(`session|${scope}`, { clientId, name: null, plannedRouteId: null, startedAtMs: 1, pauses: [], finishedAtMs: 2 } as never);

  it("moves the run of an old address after the confirm", async () => {
    seedRun(OLD_LAN, "run-old");
    expect(await countNeedingAttention()).toBe(1);
    const wrapper = await mountPage();
    expect(wrapper.get(group(OLD_LAN)).text()).toContain("Ein nicht gespeicherter Lauf");

    await tap(wrapper, `${group(OLD_LAN)} [data-start]`);
    expect(runs().has(`session|${OLD_LAN}`)).toBe(true);
    await tap(wrapper, `${group(OLD_LAN)} [data-confirm]`);

    expect(runs().get(`session|${MINE}`)?.clientId).toBe("run-old");
    expect(runs().has(`session|${OLD_LAN}`)).toBe(false);
  });

  it("lists the run of a dead marker as unassigned", async () => {
    seedRun(DEAD, "run-dead");
    const wrapper = await mountPage();

    await tap(wrapper, `${group(DEAD)} [data-start]`);
    await tap(wrapper, `${group(DEAD)} [data-confirm]`);

    expect(runs().get(`session|${MINE}`)?.clientId).toBe("run-dead");
  });

  it("keeps the run where it is while the account has one of its own", async () => {
    seedRun(OLD_LAN, "run-old");
    seedRun(MINE, "run-mine");
    const wrapper = await mountPage();

    expect(wrapper.find(`${group(OLD_LAN)} [data-start]`).exists()).toBe(false);
    expect(runs().get(`session|${MINE}`)?.clientId).toBe("run-mine");
  });

  it("never lists the run of another user", async () => {
    seedRun(NOT_MINE, "run-ben");
    const wrapper = await mountPage();

    expect(wrapper.find(group(NOT_MINE)).exists()).toBe(false);
  });
});

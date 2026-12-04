// @vitest-environment jsdom
//
// Offline data belongs to one user on one server. Real stores, real idb.ts and real api.ts: only
// the `idb` package and `fetch` are fakes.
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../helpers/fakeIdb";

vi.mock("idb", async () => ({ openDB: (await import("../helpers/fakeIdb")).openDB }));

import { useServerConnection } from "~client/composables/useServerConnection";
import { api, getToken, onSessionExpired, setToken } from "~client/lib/api";
import { clearSession, currentScope, startSession } from "~client/lib/ownerScope";
import { readSyncLog } from "~client/lib/syncLog";
import { logout } from "~client/services/authService";
import { useActiveWorkoutStore, type StartExerciseInput } from "~client/stores/activeWorkoutStore";
import { useSyncStore } from "~client/stores/syncStore";

const BENCH: StartExerciseInput = {
  exerciseId: "bench",
  name: "Bench Press",
  isBodyweight: false,
  targetSets: [
    { reps: 5, weightKg: 60 },
    { reps: 5, weightKg: 60 },
  ],
};

/** Token "token-<user>" belongs to user "<user>". */
let requested: string[] = [];
let sent: { token: string; clientIds: string[] }[] = [];
let respond: (url: string) => Response | undefined = () => undefined;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
  requested.push(url);
  const override = respond(url);
  if (override) return override;
  const token = ((init?.headers ?? {}) as Record<string, string>).Authorization?.slice(7) ?? "";
  if (url.startsWith("/api/auth/me")) return json({ id: token.replace("token-", ""), username: "u", name: "U", role: "member" });
  if (url.startsWith("/api/sync")) {
    const items = (JSON.parse(init!.body as string) as { items: { clientId: string }[] }).items;
    sent.push({ token, clientIds: items.map((i) => i.clientId) });
    return json({ results: items.map((i) => ({ clientId: i.clientId, status: "created" })) });
  }
  if (url.endsWith("/api/health")) return json({ service: "liftr" });
  return json({ ok: true });
});

const setOnline = (online: boolean) => Object.defineProperty(navigator, "onLine", { value: online, configurable: true });
const login = (user: string) => startSession(`token-${user}`);
const newTab = () => setActivePinia(createPinia());
const item = (clientId: string) => ({ clientId, type: "log_set" as const, payload: {} as never });

beforeEach(() => {
  localStorage.clear();
  fakeIdb.reset();
  requested = [];
  sent = [];
  respond = () => undefined;
  vi.stubGlobal("fetch", fakeFetch);
  setOnline(true);
  newTab();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("owner scope", () => {
  it("is the server origin and the user id, and unknown without a session", async () => {
    expect(currentScope()).toBe("");
    await login("anna");
    expect(currentScope()).toBe(`${window.location.origin}|anna`);
    clearSession();
    expect(currentScope()).toBe("");
  });

  it("asks for the user with a URL that no cache can hold", async () => {
    await login("anna");
    await login("ben");
    const meRequests = requested.filter((url) => url.startsWith("/api/auth/me"));
    expect(meRequests[0]).toMatch(/\?fresh=./);
    expect(new Set(meRequests).size).toBe(2);
  });

  it("a new token never keeps the previous user id", async () => {
    await login("anna");
    setToken("token-ben");
    expect(currentScope()).toBe("");
  });

  it("a login whose user cannot be read leaves no token behind", async () => {
    respond = (url) => (url.startsWith("/api/auth/me") ? json({}, 500) : undefined);
    await expect(login("anna")).rejects.toThrow();
    expect(getToken()).toBe("");
  });
});

describe("outbox ownership", () => {
  it("flush sends only items of the current scope", async () => {
    setOnline(false);
    await login("anna");
    await useSyncStore().enqueue(item("a1"));
    clearSession();
    await login("ben");
    await useSyncStore().enqueue(item("b1"));

    setOnline(true);
    await useSyncStore().flush();

    expect(sent).toEqual([{ token: "token-ben", clientIds: ["b1"] }]);
    expect([...fakeIdb.stores.outbox!.keys()]).toEqual(["a1"]);
    expect(useSyncStore().pendingCount).toBe(0);
  });

  it("my items are still there after I log in again", async () => {
    setOnline(false);
    await login("anna");
    await useSyncStore().enqueue(item("a1"));
    clearSession();
    await login("ben");
    setOnline(true);
    await useSyncStore().flush();
    clearSession();

    await login("anna");
    await useSyncStore().flush();

    expect(sent).toEqual([{ token: "token-anna", clientIds: ["a1"] }]);
  });

  it("a flush without a session sends nothing", async () => {
    await login("anna");
    setOnline(false);
    await useSyncStore().enqueue(item("a1"));
    clearSession();
    setOnline(true);

    await useSyncStore().flush();

    expect(sent).toEqual([]);
    expect(fakeIdb.stores.outbox!.size).toBe(1);
  });

  it("a flush with an unknown user sends nothing, and sends once the user is known", async () => {
    setToken("token-anna");
    fakeIdb.stores.outbox!.set("old", { ...item("old"), queuedAt: 1 });
    respond = (url) => (url.startsWith("/api/auth/me") ? json({}, 500) : undefined);
    await useSyncStore().flush();
    expect(sent).toEqual([]);

    respond = () => undefined;
    await useSyncStore().flush();

    expect(sent).toEqual([{ token: "token-anna", clientIds: ["old"] }]);
  });

  it("the first user who logs in adopts old unscoped records, and they send", async () => {
    fakeIdb.stores.outbox!.set("old", { ...item("old"), queuedAt: 1 });
    fakeIdb.stores.activeWorkout!.set("current", { workoutId: "w-old", exercises: [] });
    localStorage.setItem("liftr.healthconnect.lastCheck", "2026-01-01T00:00:00.000Z");
    localStorage.setItem("liftr.healthconnect.syncLog", JSON.stringify([{ at: "x" }]));

    await login("anna");
    const scope = currentScope();

    expect(fakeIdb.stores.activeWorkout!.has("current")).toBe(false);
    expect(localStorage.getItem(`liftr.healthconnect.lastCheck|${scope}`)).toBe("2026-01-01T00:00:00.000Z");
    expect(readSyncLog()).toEqual([{ at: "x" }]);
    await useActiveWorkoutStore().restore();
    expect(useActiveWorkoutStore().workoutId).toBe("w-old");
    await useSyncStore().flush();
    expect(sent).toEqual([{ token: "token-anna", clientIds: ["old"] }]);

    clearSession();
    await login("ben");
    newTab();
    await useActiveWorkoutStore().restore();
    expect(useActiveWorkoutStore().workoutId).toBeNull();
    expect(readSyncLog()).toEqual([]);
  });
});

describe("active workout ownership", () => {
  it("another user does not restore my active workout, and I find it again", async () => {
    setOnline(false);
    await login("anna");
    await useActiveWorkoutStore().start(null, "Push", [BENCH]);
    const workoutId = useActiveWorkoutStore().workoutId;
    clearSession();

    await login("ben");
    newTab();
    await useActiveWorkoutStore().restore();
    expect(useActiveWorkoutStore().workoutId).toBeNull();
    await useActiveWorkoutStore().start(null, "Pull", [BENCH]);
    await useActiveWorkoutStore().cancelWorkout();
    clearSession();

    await login("anna");
    newTab();
    await useActiveWorkoutStore().restore();
    expect(useActiveWorkoutStore().workoutId).toBe(workoutId);
  });

  it("restore drops a workout in memory that belongs to another user", async () => {
    setOnline(false);
    await login("anna");
    await useActiveWorkoutStore().start(null, "Push", [BENCH]);
    clearSession();
    await login("ben");

    await useActiveWorkoutStore().restore();

    expect(useActiveWorkoutStore().workoutId).toBeNull();
  });

  it("a workout keeps its owner when the session changes under it", async () => {
    setOnline(false);
    await login("anna");
    const anna = currentScope();
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [BENCH]);
    await login("ben");

    await store.logCurrentSet();

    expect([...fakeIdb.stores.outbox!.values()]).toEqual([
      expect.objectContaining({ type: "start_workout", scope: anna }),
      expect.objectContaining({ type: "log_set", scope: anna }),
    ]);
    expect([...fakeIdb.stores.activeWorkout!.keys()]).toEqual([`current|${anna}`]);
  });

  it("a failed write leaves the set unlogged", async () => {
    setOnline(false);
    await login("anna");
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [BENCH]);
    fakeIdb.fail = true;

    await expect(store.logCurrentSet()).rejects.toThrow("write failed");

    expect(store.currentSet).toMatchObject({ index: 0, logged: false, loggedAt: null, clientId: null });
  });

  it("a failed write does not add the exercise", async () => {
    setOnline(false);
    await login("anna");
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [BENCH]);
    fakeIdb.fail = true;

    await expect(store.addExercise({ ...BENCH, exerciseId: "dip" })).rejects.toThrow("write failed");

    expect(store.exercises.map((e) => e.exerciseId)).toEqual(["bench"]);
  });

  it("cannot be discarded while a finish is in flight", async () => {
    setOnline(false);
    await login("anna");
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [BENCH]);
    store.finishing = true;

    await store.cancelWorkout();

    expect(store.workoutId).not.toBeNull();
  });
});

/** Web Locks: one holder per name; `ifAvailable` answers null while it is held. */
function fakeLocks() {
  const held = new Set<string>();
  return {
    request: async (name: string, _options: unknown, callback: (lock: unknown) => unknown) => {
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

/** A tab has its own modules (and so its own lock state) but shares storage with the others. */
async function openTab() {
  vi.resetModules();
  const { createPinia: create, setActivePinia: activate } = await import("pinia");
  const { useActiveWorkoutStore: useStore } = await import("~client/stores/activeWorkoutStore");
  const pinia = create();
  activate(pinia);
  return useStore(pinia);
}

/** A session whose user is not known yet: a token, but no answer from the server so far. */
const unknownSession = (user: string) => setToken(`token-${user}`);
const scopes = () => [...fakeIdb.stores.outbox!.values()].map((i) => (i as { scope?: string }).scope);
const scopeOf = (user: string) => `${window.location.origin}|${user}`;

describe("records of a session whose user is still unknown", () => {
  beforeEach(() => setOnline(false));

  it("no workout starts without a session", async () => {
    const store = useActiveWorkoutStore();

    await store.start(null, "Push", [BENCH]);

    expect(store.workoutId).toBeNull();
    expect(fakeIdb.stores.outbox!.size).toBe(0);
    expect(fakeIdb.stores.activeWorkout!.size).toBe(0);
  });

  it("they carry a marker of the token and never go to the next user", async () => {
    unknownSession("anna");
    await useActiveWorkoutStore().start(null, "Push", [BENCH]);
    expect(scopes()).toEqual([expect.stringMatching(/^pending:/)]);
    expect(JSON.stringify(scopes())).not.toContain("token-anna");

    await login("ben");
    newTab();
    setOnline(true);
    await useSyncStore().flush();
    await useActiveWorkoutStore().restore();

    expect(sent).toEqual([]);
    expect(useActiveWorkoutStore().workoutId).toBeNull();
    expect(fakeIdb.stores.outbox!.size).toBe(1);
  });

  it("they go to the user of the same token once the server names it", async () => {
    unknownSession("anna");
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [BENCH]);
    await useSyncStore().refreshPendingCount();
    expect(useSyncStore().pendingCount).toBe(1);

    setOnline(true);
    await useSyncStore().flush();
    expect(sent.map((s) => s.token)).toEqual(["token-anna"]);

    setOnline(false);
    await store.logCurrentSet();

    expect(scopes()).toEqual([scopeOf("anna")]);
    expect([...fakeIdb.stores.activeWorkout!.keys()]).toEqual([`current|${scopeOf("anna")}`]);
  });

  it("a legacy workout changed in such a session is not left for the next user", async () => {
    fakeIdb.stores.activeWorkout!.set("current", {
      workoutId: "w-old",
      exercises: [{ workoutExerciseId: "we", sets: [{ index: 0, reps: 5, weightKg: 60, logged: false }] }],
    });
    unknownSession("anna");
    const store = useActiveWorkoutStore();
    await store.restore();
    expect(store.workoutId).toBe("w-old");

    await store.logCurrentSet();

    expect(scopes()).toEqual([expect.stringMatching(/^pending:/)]);
    expect([...fakeIdb.stores.activeWorkout!.keys()]).toEqual([expect.stringMatching(/^current\|pending:/)]);
    await store.cancelWorkout();
    await store.restore();
    expect(store.workoutId).toBeNull();
  });
});

describe("outside a secure context", () => {
  it("the modules load and read the owner without crypto.randomUUID", async () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    vi.resetModules();

    await import("~client/lib/tabLock");
    const scope = await import("~client/lib/ownerScope");
    await scope.startSession("token-anna");

    expect(scope.currentScope()).toBe(scopeOf("anna"));
    expect(requested.at(-1)).toMatch(/\?fresh=[0-9a-f-]{32,}$/);
  });
});

describe("two tabs", () => {
  const savedSets = () => {
    const [saved] = [...fakeIdb.stores.activeWorkout!.values()] as { exercises: { sets: { logged: boolean }[] }[] }[];
    return saved!.exercises[0]!.sets.filter((s) => s.logged).length;
  };
  const loggedItems = () => [...fakeIdb.stores.outbox!.values()].filter((i) => (i as { type: string }).type === "log_set").length;

  beforeEach(async () => {
    setOnline(false);
    await login("anna");
  });

  it("two tabs cannot both write the active workout (Web Locks)", async () => {
    Object.defineProperty(navigator, "locks", { value: fakeLocks(), configurable: true });
    try {
      const first = await openTab();
      await first.start(null, "Push", [BENCH]);
      const second = await openTab();
      await second.restore();

      expect(second.otherTab).toBe(true);
      await second.logCurrentSet();
      await second.cancelWorkout();
      expect(loggedItems()).toBe(0);
      expect(fakeIdb.stores.activeWorkout!.size).toBe(1);

      await first.logCurrentSet();
      expect(savedSets()).toBe(1);

      await first.cancelWorkout();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await second.restore();
      expect(second.otherTab).toBe(false);
      expect(second.workoutId).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("a second tab does not overwrite the running workout when it starts one", async () => {
    Object.defineProperty(navigator, "locks", { value: fakeLocks(), configurable: true });
    try {
      const first = await openTab();
      const second = await openTab();
      await first.start(null, "Push", [BENCH]);

      await second.start(null, "Pull", [BENCH]);

      expect(second.workoutId).toBe(first.workoutId);
      expect(second.otherTab).toBe(true);
      expect(fakeIdb.stores.outbox!.size).toBe(1);
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("without Web Locks the newest tab takes over and the older one stops writing", async () => {
    const first = await openTab();
    await first.start(null, "Push", [BENCH]);
    const second = await openTab();
    await second.restore();
    expect(second.otherTab).toBe(false);

    await second.logCurrentSet();
    await first.logCurrentSet();

    expect(first.otherTab).toBe(true);
    expect(loggedItems()).toBe(1);
    expect(savedSets()).toBe(1);

    await first.restore();
    expect(first.otherTab).toBe(false);
    expect(first.currentSet?.index).toBe(1);
  });
});

describe("session end", () => {
  it("logout clears the token when the request fails", async () => {
    await login("anna");
    fakeFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await logout();

    expect(getToken()).toBe("");
    expect(currentScope()).toBe("");
  });

  it("a server change clears the token", async () => {
    await login("anna");

    await useServerConnection().verifyAndSave("https://other.example.com");

    expect(getToken()).toBe("");
  });

  it("saving the same server keeps the token", async () => {
    await useServerConnection().verifyAndSave("https://liftr.example.com");
    await login("anna");

    await useServerConnection().verifyAndSave("https://liftr.example.com/");

    expect(getToken()).toBe("token-anna");
  });

  it("a rejected session clears the token and tells the listeners", async () => {
    await login("anna");
    const listener = vi.fn();
    const stop = onSessionExpired(listener);
    respond = () => json({ error: "unauthorized" }, 401);

    await expect(api.get("/api/history")).rejects.toThrow();

    expect(getToken()).toBe("");
    expect(listener).toHaveBeenCalledOnce();
    stop();
  });

  it("a wrong password on a credential change keeps the session", async () => {
    await login("anna");
    respond = () => json({ error: "invalid_credentials" }, 401);

    await expect(api.patch("/api/auth/me/password", {})).rejects.toThrow();

    expect(getToken()).toBe("token-anna");
  });

  it("a late 401 for an old token does not end the new session", async () => {
    await login("anna");
    let release!: (res: Response) => void;
    fakeFetch.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
    const late = api.get("/api/history");
    await login("ben");
    release(json({ error: "unauthorized" }, 401));

    await expect(late).rejects.toThrow();

    expect(getToken()).toBe("token-ben");
  });
});

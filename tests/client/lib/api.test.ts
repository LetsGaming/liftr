import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// api.ts's own relative "./platform" import resolves to the same absolute file the ~client
// alias points at (tests/README.md's note, same reasoning as AuthGate.test.ts's api mock).
const { isNativeMock } = vi.hoisted(() => ({ isNativeMock: vi.fn().mockReturnValue(false) }));
vi.mock("~client/lib/platform", () => ({ isNative: isNativeMock }));

import { api, ApiError, apiBase, getServerUrl, getToken, onSessionExpired, setServerUrl, setToken } from "~client/lib/api";

// localStorage is a true external (browser storage) boundary that doesn't exist under vitest's
// default node environment: stub a minimal in-memory implementation rather than pulling in a
// full jsdom environment just for this.
function installFakeLocalStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
  });
}

function fakeResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

beforeEach(() => {
  installFakeLocalStorage();
  isNativeMock.mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("apiBase", () => {
  it("returns an empty string on web regardless of any stored server URL (same-origin/dev-proxy case)", () => {
    setServerUrl("https://liftr.example.com");
    expect(apiBase()).toBe("");
  });

  it("returns the stored server URL on native", () => {
    isNativeMock.mockReturnValue(true);
    setServerUrl("https://liftr.example.com");
    expect(apiBase()).toBe("https://liftr.example.com");
  });

  it("returns an empty string on native when no server URL was ever stored", () => {
    isNativeMock.mockReturnValue(true);
    expect(apiBase()).toBe("");
  });
});

describe("getServerUrl / setServerUrl", () => {
  it("returns an empty string when no server URL was ever stored", () => {
    expect(getServerUrl()).toBe("");
  });

  it("round-trips a server URL through localStorage", () => {
    setServerUrl("https://liftr.example.com");
    expect(getServerUrl()).toBe("https://liftr.example.com");
  });
});

describe("getToken / setToken", () => {
  it("returns an empty string when no token was ever stored", () => {
    expect(getToken()).toBe("");
  });

  it("round-trips a token through localStorage", () => {
    setToken("secret-token");
    expect(getToken()).toBe("secret-token");
  });
});

describe("ApiError", () => {
  it("carries the HTTP status and sets its name", () => {
    const err = new ApiError("GET /api/x failed: 500", 500);
    expect(err.message).toBe("GET /api/x failed: 500");
    expect(err.status).toBe(500);
    expect(err.name).toBe("ApiError");
    expect(err).toBeInstanceOf(Error);
  });
});

describe("api.get", () => {
  it("requests apiBase() + path with no body and no Content-Type header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await api.get<{ ok: boolean }>("/api/workouts");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/workouts");
    expect(init.headers["Content-Type"]).toBeUndefined();
    expect(result).toEqual({ ok: true });
  });

  it("omits the Authorization header when no token is set", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await api.get("/api/workouts");

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers.Authorization).toBeUndefined();
  });

  it("sends a Bearer Authorization header once a token is set", async () => {
    setToken("my-token");
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await api.get("/api/workouts");

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers.Authorization).toBe("Bearer my-token");
  });

  it("returns undefined for a 204 No Content response instead of parsing a body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(204));
    vi.stubGlobal("fetch", fetchMock);

    const result = await api.get("/api/workouts/1");

    expect(result).toBeUndefined();
  });

  it("throws an ApiError with the request method, path, and status on a non-ok response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(404));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.get("/api/missing")).rejects.toMatchObject({
      name: "ApiError",
      status: 404,
      message: "GET /api/missing failed: 404",
    });
  });
});

describe("api.post / put / patch", () => {
  it("POSTs a JSON-stringified body with a Content-Type header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, { id: 1 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await api.post<{ id: number }>("/api/workouts", { name: "Leg day" });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/workouts");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ name: "Leg day" }));
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(result).toEqual({ id: 1 });
  });

  it("PUTs a JSON-stringified body with a Content-Type header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await api.put("/api/workouts/1", { name: "Updated" });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.method).toBe("PUT");
    expect(init.body).toBe(JSON.stringify({ name: "Updated" }));
  });

  it("PATCHes a JSON-stringified body with a Content-Type header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await api.patch("/api/workouts/1", { name: "Patched" });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.method).toBe("PATCH");
    expect(init.body).toBe(JSON.stringify({ name: "Patched" }));
  });

  it("reports the POST method and path in a thrown ApiError", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(400));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.post("/api/workouts", {})).rejects.toMatchObject({
      status: 400,
      message: "POST /api/workouts failed: 400",
    });
  });
});

describe("request timeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts and rejects with a timeout-shaped ApiError when fetch never settles", async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = api.get("/api/workouts").catch((err) => err);
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await pending;

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(0);
    expect((err as ApiError).name).toBe("ApiError");
  });

  it("waits as long as a call asks for before it aborts", async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    let settled = false;

    const pending = api
      .post("/api/runs/healthconnect", {}, { timeoutMs: 60_000 })
      .catch((err) => err)
      .finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await pending).toMatchObject({ status: 0, detail: "timeout" });
  });
});

describe("upload and download time out", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const hangingFetch = () =>
    vi.fn((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });

  it("a hung upload rejects with a timeout after the call's own timeout", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    let settled = false;

    const pending = api
      .upload("/api/runs/import", new FormData(), { timeoutMs: 120_000 })
      .catch((err) => err)
      .finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(119_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);

    const err = await pending;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, detail: "timeout" });
  });

  it("an upload and a download wait much longer than a small call by default", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const states = { upload: false, download: false };

    const up = api.upload("/api/runs/import", new FormData()).catch((err) => err).finally(() => (states.upload = true));
    const down = api.download("/api/export.zip").catch((err) => err).finally(() => (states.download = true));
    await vi.advanceTimersByTimeAsync(170_000);
    expect(states).toEqual({ upload: false, download: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(states).toEqual({ upload: true, download: false });
    await vi.advanceTimersByTimeAsync(120_000);

    expect(await up).toMatchObject({ detail: "timeout" });
    expect(await down).toMatchObject({ detail: "timeout" });
  });

  it("a hung download rejects with a timeout when no answer arrives", async () => {
    vi.stubGlobal("fetch", hangingFetch());

    const pending = api.download("/api/export.zip", { timeoutMs: 300_000 }).catch((err) => err);
    await vi.advanceTimersByTimeAsync(300_000);

    expect(await pending).toMatchObject({ name: "ApiError", status: 0, detail: "timeout" });
  });

  it("a download whose body stops arriving times out too", async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        blob: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      } as unknown as Response),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = api.download("/api/export.zip", { timeoutMs: 60_000 }).catch((err) => err);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await pending).toMatchObject({ status: 0, detail: "timeout" });
  });

  it("a body that breaks off is reported as incomplete, not as a timeout", async () => {
    const res = { ok: true, status: 200, blob: () => Promise.reject(new TypeError("network error")) } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));

    await expect(api.download("/api/export.zip")).rejects.toMatchObject({ status: 0, detail: "incomplete" });
  });

  it("a caller's own abort is not reported as a timeout", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const own = new AbortController();

    const pending = api.get("/api/x", { signal: own.signal }).catch((err) => err);
    own.abort();

    const err = await pending;
    expect(err).not.toBeInstanceOf(ApiError);
    expect((err as Error).name).toBe("AbortError");
  });

  it("a caller's signal still gets the default timeout", async () => {
    vi.stubGlobal("fetch", hangingFetch());

    const pending = api.get("/api/x", { signal: new AbortController().signal }).catch((err) => err);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await pending).toMatchObject({ status: 0, detail: "timeout" });
  });
});

describe("api.upload and api.download", () => {
  it("sends FormData without a Content-Type so the browser adds the boundary", async () => {
    setToken("my-token");
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, { id: "r1" }));
    vi.stubGlobal("fetch", fetchMock);
    const form = new FormData();
    form.append("file", new File(["x"], "run.gpx"));

    const result = await api.upload<{ id: string }>("/api/runs/import", form);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/runs/import");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(form);
    expect(init.headers["Content-Type"]).toBeUndefined();
    expect(init.headers.Authorization).toBe("Bearer my-token");
    expect(result).toEqual({ id: "r1" });
  });

  it("a 401 on an upload still ends the session", async () => {
    setToken("my-token");
    const expired = vi.fn();
    const off = onSessionExpired(expired);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })));

    await expect(api.upload("/api/runs/import", new FormData())).rejects.toMatchObject({ status: 401 });

    expect(expired).toHaveBeenCalledOnce();
    expect(getToken()).toBe("");
    off();
  });

  it("a 401 without a token does not run the session-ended path", async () => {
    setToken("");
    const expired = vi.fn();
    const off = onSessionExpired(expired);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })));

    await expect(api.get("/api/streak")).rejects.toMatchObject({ status: 401 });

    expect(expired).not.toHaveBeenCalled();
    off();
  });

  it("returns the blob of a download and keeps the error mapping", async () => {
    const blob = new Blob(["zip"]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({ ok: true, status: 200, blob: () => Promise.resolve(blob) }));
    expect(await api.download("/api/export.zip")).toBe(blob);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: "export_in_progress" }), { status: 409 })));
    await expect(api.download("/api/export.zip")).rejects.toMatchObject({ status: 409, code: "export_in_progress" });
  });
});

describe("api.del", () => {
  it("sends a bodyless DELETE with no Content-Type header (regression: Fastify 400s a bodyless request carrying one)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(204));
    vi.stubGlobal("fetch", fetchMock);

    await api.del("/api/routines/1");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/routines/1");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
    expect(init.headers["Content-Type"]).toBeUndefined();
  });
});

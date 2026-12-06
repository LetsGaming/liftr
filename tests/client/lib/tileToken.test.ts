// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function tokenResponse(token: string): Response {
  return new Response(JSON.stringify({ token, expiresAt: Date.now() + 3600_000 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  localStorage.setItem("liftr.token", "session-a");
  fetchMock = vi.fn(async () => tokenResponse("tok-1"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("getTileToken", () => {
  it("asks the Liftr server with the session token and reuses the answer", async () => {
    const { getTileToken } = await import("~client/lib/tileToken");
    expect(await getTileToken()).toBe("tok-1");
    expect(await getTileToken()).toBe("tok-1");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("/api/tiles/token");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer session-a");
  });

  it("shares one request between callers that ask at the same time", async () => {
    const { getTileToken } = await import("~client/lib/tileToken");
    const all = await Promise.all([getTileToken(), getTileToken(), getTileToken()]);
    expect(all).toEqual(["tok-1", "tok-1", "tok-1"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fetches a new token before the old one runs out", async () => {
    vi.useFakeTimers();
    const { getTileToken } = await import("~client/lib/tileToken");
    await getTileToken();
    fetchMock.mockResolvedValueOnce(tokenResponse("tok-2"));
    vi.setSystemTime(Date.now() + 51 * 60_000);
    expect(await getTileToken()).toBe("tok-2");
  });

  it("fetches a new token on demand", async () => {
    const { getTileToken } = await import("~client/lib/tileToken");
    await getTileToken();
    fetchMock.mockResolvedValueOnce(tokenResponse("tok-2"));
    expect(await getTileToken(true)).toBe("tok-2");
  });

  it("does not give one session's token to the next", async () => {
    const { getTileToken } = await import("~client/lib/tileToken");
    await getTileToken();
    localStorage.setItem("liftr.token", "session-b");
    fetchMock.mockResolvedValueOnce(tokenResponse("tok-b"));
    expect(await getTileToken()).toBe("tok-b");
  });

  it("returns null when the server cannot be reached", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    const { getTileToken } = await import("~client/lib/tileToken");
    expect(await getTileToken()).toBeNull();
  });

  it("builds the tile url on the Liftr server, never on a third party", async () => {
    const { tileUrlTemplate } = await import("~client/lib/tileToken");
    expect(tileUrlTemplate("osm")).toBe("/api/tiles/osm/{z}/{x}/{y}?t={t}");
    expect(tileUrlTemplate("satellite")).toBe("/api/tiles/satellite/{z}/{x}/{y}?t={t}");
  });
});

// @vitest-environment jsdom
//
// What leaves the device or stops at every end of a session.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../helpers/fakeIdb";

const alert = vi.hoisted(() => ({ cancelRestAlert: vi.fn() }));
vi.mock("~client/lib/restAlert", () => alert);
const shared = vi.hoisted(() => ({ clearSharedFiles: vi.fn() }));
vi.mock("~client/lib/nativeShare", () => shared);
vi.mock("idb", async () => ({ openDB: (await import("../helpers/fakeIdb")).openDB }));

import { useServerConnection } from "~client/composables/useServerConnection";
import { api, setServerUrl, setToken } from "~client/lib/api";
import { startSession } from "~client/lib/ownerScope";
import { installNativeCleanupOnSessionEnd } from "~client/lib/sessionCleanup";
import { deleteMyAccount, logout } from "~client/services/authService";

let uninstall: () => void;
let expired = false;

beforeEach(async () => {
  localStorage.clear();
  fakeIdb.reset();
  expired = false;
  vi.resetAllMocks();
  alert.cancelRestAlert.mockResolvedValue(undefined);
  shared.clearSharedFiles.mockResolvedValue(undefined);
  vi.stubGlobal("fetch", async () =>
    expired
      ? new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })
      : new Response(JSON.stringify({ id: "anna", service: "liftr" })),
  );
  await startSession("token-anna");
  uninstall = installNativeCleanupOnSessionEnd();
});

afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
});

describe("the end of a session", () => {
  const ends: [string, () => Promise<unknown>][] = [
    ["logout", () => logout()],
    ["account deletion", () => deleteMyAccount()],
    [
      "expiry",
      async () => {
        expired = true;
        await api.get("/api/auth/me").catch(() => {});
      },
    ],
    ["user switch", async () => setToken("token-ben")],
    [
      "server change",
      async () => {
        setServerUrl("https://old.example");
        await useServerConnection().verifyAndSave("https://new.example");
      },
    ],
  ];

  it.each(ends)("%s cancels the rest alert and removes the shared files", async (_name, end) => {
    await end();

    expect(alert.cancelRestAlert).toHaveBeenCalled();
    expect(shared.clearSharedFiles).toHaveBeenCalled();
  });

  it("does not fail when the files cannot be removed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    shared.clearSharedFiles.mockRejectedValue(new Error("io"));

    await logout();

    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  });
});

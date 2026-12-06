import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../../helpers/fakeIdb";
import { mountWithProviders } from "../../helpers/mountWithProviders";

vi.mock("idb", async () => ({ openDB: (await import("../../helpers/fakeIdb")).openDB }));

import AuthGate from "~client/components/shell/AuthGate.vue";
import { useActiveWorkoutStore } from "~client/stores/activeWorkoutStore";
import { api, setToken } from "~client/lib/api";
import { startSession } from "~client/lib/ownerScope";

let revoked = false;
let sent: string[] = [];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  localStorage.clear();
  fakeIdb.reset();
  revoked = false;
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
      if (url === "/api/auth/status") return json({ needsSetup: false });
      if (url === "/api/auth/login") {
        revoked = false;
        return json({ token: "token-2" });
      }
      if (!auth || revoked) return json({ error: "unauthorized" }, 401);
      if (url.startsWith("/api/auth/me")) return json({ id: "anna" });
      if (url === "/api/sync") {
        const items = (JSON.parse(init!.body as string) as { items: { clientId: string }[] }).items;
        sent.push(...items.map((i) => i.clientId));
        return json({ results: items.map((i) => ({ clientId: i.clientId, status: "created" })) });
      }
      return json({});
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AuthGate: session", () => {
  it("a 401 during use shows the login screen, then flushes", async () => {
    await startSession("token-1");
    const scope = `${window.location.origin}|anna`;
    const wrapper = mountWithProviders(AuthGate, { slots: { default: "<div class='protected'>secret</div>" } });
    await flushPromises();
    expect(wrapper.find(".protected").exists()).toBe(true);

    fakeIdb.stores.outbox!.set("c1", { clientId: "c1", type: "log_set", payload: {}, queuedAt: 1, scope });
    revoked = true;
    await api.get("/api/history").catch(() => {});
    await flushPromises();

    expect(wrapper.find(".gate").exists()).toBe(true);
    expect(wrapper.find(".protected").exists()).toBe(false);
    expect(fakeIdb.stores.outbox!.size).toBe(1);

    await wrapper.find("input[aria-label='Benutzername']").setValue("anna");
    await wrapper.find("input[type='password']").setValue("annapass1");
    await wrapper.find("button.btn-primary").trigger("click");
    await vi.waitFor(() => expect(sent).toEqual(["c1"]));

    expect(wrapper.find(".protected").exists()).toBe(true);
    expect(wrapper.emitted("authenticated")).toHaveLength(1);
    wrapper.unmount();
  });

  it("tells the app when a check learns the user of a stored token", async () => {
    setToken("token-1");
    const wrapper = mountWithProviders(AuthGate, { slots: { default: "<div class='protected'>secret</div>" } });
    await flushPromises();
    expect(wrapper.find(".protected").exists()).toBe(true);
    expect(wrapper.emitted("authenticated")).toHaveLength(1);
    wrapper.unmount();
  });

  it("keeps neither the password nor the workout in memory after a session ends", async () => {
    const wrapper = mountWithProviders(AuthGate, { slots: { default: "<div class='protected'>secret</div>" } });
    await flushPromises();
    await wrapper.find("input[aria-label='Benutzername']").setValue("anna");
    await wrapper.find("input[type='password']").setValue("annapass1");
    await wrapper.find("button[aria-label='Passwort anzeigen']").trigger("click");
    await wrapper.find("button.btn-primary").trigger("click");
    await vi.waitFor(() => expect(wrapper.find(".protected").exists()).toBe(true));
    const workout = useActiveWorkoutStore();
    workout.$patch({ workoutId: "w1" });

    revoked = true;
    await api.get("/api/history").catch(() => {});
    await flushPromises();

    const password = wrapper.find("input[aria-label='Passwort']");
    expect((password.element as HTMLInputElement).value).toBe("");
    expect(password.attributes("type")).toBe("password");
    expect(wrapper.find("button.btn-primary").attributes("disabled")).toBeDefined();
    expect(workout.workoutId).toBeNull();
    wrapper.unmount();
  });

  it("shows the login screen, not the app, when offline without a session", async () => {
    setToken("");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const wrapper = mountWithProviders(AuthGate, { slots: { default: "<div class='protected'>secret</div>" } });
    await flushPromises();

    expect(wrapper.find(".gate").exists()).toBe(true);
    expect(wrapper.find(".protected").exists()).toBe(false);
  });
});

// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://192.168.1.5:3001/" }
import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountWithProviders } from "../../helpers/mountWithProviders";

const { isNativeMock } = vi.hoisted(() => ({ isNativeMock: vi.fn() }));
vi.mock("~client/lib/platform", () => ({ isNative: isNativeMock, isAndroid: () => false }));

import AuthGate from "~client/components/shell/AuthGate.vue";
import { api } from "~client/lib/api";

// jsdom has no secure contexts, so the browser's answer for this page is set by hand.
beforeEach(() => vi.stubGlobal("isSecureContext", false));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AuthGate on an http page", () => {
  it("warns before the password is sent and still allows the login", async () => {
    isNativeMock.mockReturnValue(false);
    vi.spyOn(api, "get").mockResolvedValue({ needsSetup: true });
    localStorage.clear();
    const wrapper = mountWithProviders(AuthGate);
    await flushPromises();

    expect(window.location.protocol).toBe("http:");
    expect(wrapper.get("[data-insecure]").text()).toContain("HTTPS");
    expect(wrapper.find("input[type='password']").exists()).toBe(true);
  });

  it("does not warn in the app, whose page address is not the server", async () => {
    isNativeMock.mockReturnValue(true);
    vi.spyOn(api, "get").mockResolvedValue({ needsSetup: true });
    const wrapper = mountWithProviders(AuthGate);
    await flushPromises();

    expect(wrapper.find("[data-insecure]").exists()).toBe(false);
  });
});

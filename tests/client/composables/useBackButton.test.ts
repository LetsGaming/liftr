// @vitest-environment jsdom
/* eslint-disable vue/one-component-per-file -- test stubs */
import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { mountWithProviders } from "../helpers/mountWithProviders";

const { addListener, removeListener, minimizeApp, platform } = vi.hoisted(() => ({
  addListener: vi.fn(),
  removeListener: vi.fn(),
  minimizeApp: vi.fn(),
  platform: { android: true },
}));
vi.mock("@capacitor/app", () => ({ App: { addListener, minimizeApp } }));
vi.mock("~client/lib/platform", () => ({ isAndroid: () => platform.android, isNative: () => platform.android }));

import SheetModal from "~client/components/patterns/SheetModal.vue";
import { useBackButton } from "~client/composables/useBackButton";
import { useCardMenu } from "~client/composables/useCardMenu";

const dismissed: string[] = [];
const IonModalStub = defineComponent({
  name: "IonModal",
  emits: ["did-dismiss"],
  mounted() {
    const el = this.$el as HTMLElement & { dismiss?: () => Promise<boolean> };
    el.dismiss = () => {
      dismissed.push(el.textContent ?? "");
      this.$emit("did-dismiss");
      return Promise.resolve(true);
    };
  },
  template: `<div><slot /></div>`,
});

let press: (canGoBack?: boolean) => void = () => {};
/** vue-router records the previous page in history.state.back; null marks its first page. */
const previousPage = (back: string | null) => window.history.replaceState({ back }, "");

const guard = vi.fn();
const showLower = ref(false);
const showUpper = ref(false);
let menu: ReturnType<typeof useCardMenu>;
let routerBack: ReturnType<typeof vi.fn>;

const Host = defineComponent({
  setup() {
    useBackButton();
    menu = useCardMenu();
    return () => [
      showLower.value ? h(SheetModal, { title: "lower", onClose: () => (showLower.value = false) }) : null,
      showUpper.value ? h(SheetModal, { title: "upper", backAction: guard, onClose: () => (showUpper.value = false) }) : null,
    ];
  },
});

function mountHost() {
  const wrapper = mountWithProviders(Host, { global: { stubs: { IonModal: IonModalStub } } });
  routerBack = vi.fn();
  wrapper.vm.$router.back = routerBack as unknown as () => void;
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  dismissed.length = 0;
  platform.android = true;
  showLower.value = false;
  showUpper.value = false;
  addListener.mockImplementation((_name: string, listener: (event: { canGoBack: boolean }) => void) => {
    press = (canGoBack = false) => listener({ canGoBack });
    return Promise.resolve({ remove: removeListener });
  });
  previousPage("/ranks");
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("useBackButton", () => {
  it("back closes the top overlay first", async () => {
    const wrapper = mountHost();
    showLower.value = true;
    await flushPromises();
    showUpper.value = true;
    await flushPromises();

    press();
    expect(guard).toHaveBeenCalledOnce();
    expect(dismissed).toEqual([]);

    showUpper.value = false;
    await flushPromises();
    press();
    await flushPromises();
    expect(dismissed).toHaveLength(1);
    expect(dismissed[0]).toContain("lower");
    expect(routerBack).not.toHaveBeenCalled();
    expect(minimizeApp).not.toHaveBeenCalled();

    press();
    expect(routerBack).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it("closes an open card menu before it leaves the page", async () => {
    const wrapper = mountHost();
    menu.toggleMenu("a");

    press();
    expect(menu.openMenuId.value).toBeNull();
    expect(routerBack).not.toHaveBeenCalled();

    press();
    expect(routerBack).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  // Chromium hides entries pushed without a tap from the WebView's canGoBack.
  it("goes back inside the app when the WebView says it cannot", () => {
    const wrapper = mountHost();

    press(false);

    expect(routerBack).toHaveBeenCalledOnce();
    expect(minimizeApp).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("minimizes at the root instead of exiting", () => {
    previousPage(null);
    const wrapper = mountHost();

    press(true);

    expect(minimizeApp).toHaveBeenCalledOnce();
    expect(routerBack).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("removes the listener on unmount", async () => {
    mountHost().unmount();
    await flushPromises();
    expect(removeListener).toHaveBeenCalledOnce();
  });

  it("does not listen outside Android", () => {
    platform.android = false;
    mountHost().unmount();
    expect(addListener).not.toHaveBeenCalled();
  });
});

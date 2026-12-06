// @vitest-environment jsdom
//
// RestTimer shows the rest stored in the workout store. The end time is the only state, so fake
// timers drive both the countdown and the alert. The native alert module is mocked.
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia, type Pinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const alert = vi.hoisted(() => ({
  scheduleRestAlert: vi.fn(),
  cancelRestAlert: vi.fn(),
  restAlertMayBeLate: vi.fn(),
  allowExactRestAlerts: vi.fn(),
}));
vi.mock("~client/lib/restAlert", () => alert);
vi.mock("~client/lib/idb", () => ({
  saveActiveWorkout: vi.fn(),
  loadActiveWorkout: vi.fn(),
  clearActiveWorkout: vi.fn(),
}));

import RestTimer from "~client/components/workout/RestTimer.vue";
import { i18n } from "~client/i18n";
import { useActiveWorkoutStore } from "~client/stores/activeWorkoutStore";

type Props = InstanceType<typeof RestTimer>["$props"];

let pinia: Pinia;
let store: ReturnType<typeof useActiveWorkoutStore>;

const render = (props: Partial<Props> = {}) =>
  mount(RestTimer, { props: { seconds: 90, restKind: "between-sets", ...props }, global: { plugins: [pinia, i18n] } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  alert.restAlertMayBeLate.mockResolvedValue(false);
  i18n.global.locale.value = "de";
  pinia = createPinia();
  setActivePinia(pinia);
  store = useActiveWorkoutStore();
  store.$patch({ workoutId: "w-1", startedAt: Date.now() });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("RestTimer", () => {
  it("shows the configured seconds before a rest starts", () => {
    const wrapper = render();

    expect(wrapper.find(".ring i").text()).toBe("1:30");
    expect(wrapper.find(".meta span").text()).toBe("startet nach dem Satz");
  });

  it("counts down to the stored end time", async () => {
    const wrapper = render({ seconds: 10 });

    store.startRest(10);
    await vi.advanceTimersByTimeAsync(3000);

    expect(wrapper.find(".ring i").text()).toBe("0:07");
    expect(wrapper.find(".meta span").text()).toBe("läuft…");
  });

  it("the timer survives a tab change", async () => {
    const first = render();
    store.startRest(90);
    await vi.advanceTimersByTimeAsync(10_000);
    first.unmount();

    await vi.advanceTimersByTimeAsync(20_000);
    const second = render();

    expect(second.find(".ring i").text()).toBe("1:00");
    expect(alert.cancelRestAlert).not.toHaveBeenCalled();
  });

  it("is idle with a pulse once the rest is over", async () => {
    const wrapper = render({ seconds: 3 });

    store.startRest(3);
    await vi.advanceTimersByTimeAsync(3000);

    expect(wrapper.find(".ring i").text()).toBe("0:03");
    expect(wrapper.find(".meta span").text()).toBe("startet nach dem Satz");
    expect(wrapper.find(".ring").classes()).toContain("ring-done");
  });

  it("shows no pulse for a rest that ended while it was not shown", async () => {
    store.startRest(3);
    await vi.advanceTimersByTimeAsync(10_000);

    const wrapper = render();

    expect(wrapper.find(".ring").classes()).not.toContain("ring-done");
    expect(wrapper.find(".meta span").text()).toBe("startet nach dem Satz");
  });

  it("restarts from the top for a new rest", async () => {
    const wrapper = render();
    store.startRest(10);
    await vi.advanceTimersByTimeAsync(5000);

    store.startRest(20);
    await vi.advanceTimersByTimeAsync(0);

    expect(wrapper.find(".ring i").text()).toBe("0:20");
  });

  it("skip cancels it", async () => {
    const wrapper = render();
    store.startRest(30);
    await vi.advanceTimersByTimeAsync(5000);

    await wrapper.find(".skip-btn").trigger("click");

    expect(alert.cancelRestAlert).toHaveBeenCalledOnce();
    expect(store.rest).toBeNull();
    expect(wrapper.find(".meta span").text()).toBe("startet nach dem Satz");
    expect(wrapper.find(".ring").classes()).not.toContain("ring-done");
  });

  it("offers exact alerts during a rest if Android may be late, and sets the alert again", async () => {
    alert.restAlertMayBeLate.mockResolvedValue(true);
    const wrapper = render();
    await vi.advanceTimersByTimeAsync(0);
    expect(wrapper.find(".late-note").classes()).toContain("late-note-hidden");

    store.startRest(90);
    await vi.advanceTimersByTimeAsync(0);
    alert.restAlertMayBeLate.mockResolvedValue(false);
    alert.scheduleRestAlert.mockClear();
    await wrapper.find(".late-note button").trigger("click");
    await vi.advanceTimersByTimeAsync(0);

    expect(alert.allowExactRestAlerts).toHaveBeenCalledOnce();
    expect(alert.scheduleRestAlert).toHaveBeenCalledOnce();
    expect(wrapper.find(".late-note").exists()).toBe(false);
  });

  it("keeps the room of the note when no rest runs, so the save button below does not move", async () => {
    alert.restAlertMayBeLate.mockResolvedValue(true);
    const wrapper = render();
    store.startRest(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(wrapper.find(".late-note").classes()).not.toContain("late-note-hidden");

    await vi.advanceTimersByTimeAsync(3000);

    expect(wrapper.find(".late-note").classes()).toContain("late-note-hidden");
  });

  it("shows no note if the alert is on time", async () => {
    const wrapper = render();
    store.startRest(90);
    await vi.advanceTimersByTimeAsync(0);

    expect(wrapper.find(".late-note").exists()).toBe(false);
  });

  it("shows the compact state for 'superset-continue'", () => {
    const wrapper = render({ restKind: "superset-continue" });

    expect(wrapper.find(".rest-timer-continue").exists()).toBe(true);
    expect(wrapper.find(".ring").exists()).toBe(false);
    expect(wrapper.find(".skip-btn").exists()).toBe(false);
    expect(wrapper.text()).toContain("Weiter im Superset");
    expect(wrapper.text()).toContain("keine Pause");
  });
});

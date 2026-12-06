// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ value: true }));
vi.mock("~client/lib/platform", () => ({ isNative: () => native.value }));
const notifications = vi.hoisted(() => ({
  schedule: vi.fn(),
  cancel: vi.fn(),
  removeDeliveredNotificationsById: vi.fn(),
  checkExactNotificationSetting: vi.fn(),
  changeExactNotificationSetting: vi.fn(),
}));
vi.mock("@capacitor/local-notifications", () => ({ LocalNotifications: notifications }));

import {
  allowExactRestAlerts,
  cancelRestAlert,
  REST_ALERT_ID,
  restAlertMayBeLate,
  scheduleRestAlert,
} from "~client/lib/restAlert";

const shown: string[] = [];

beforeEach(() => {
  native.value = true;
  shown.length = 0;
  vi.useFakeTimers();
  vi.resetAllMocks();
  notifications.schedule.mockResolvedValue({});
  notifications.cancel.mockResolvedValue(undefined);
  notifications.removeDeliveredNotificationsById.mockResolvedValue(undefined);
  notifications.checkExactNotificationSetting.mockResolvedValue({ exact_alarm: "denied" });
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor(title: string) {
        shown.push(title);
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("rest alert on Android", () => {
  const scheduled = () => notifications.schedule.mock.calls[0]![0].notifications[0];

  it("schedules the notification at the end time", async () => {
    const endsAt = Date.now() + 90_000;

    await scheduleRestAlert(endsAt, "title", "body");

    expect(scheduled()).toMatchObject({
      id: REST_ALERT_ID,
      title: "title",
      body: "body",
      schedule: { at: new Date(endsAt), allowWhileIdle: true },
    });
  });

  it("never asks for the exact alarm permission", async () => {
    await scheduleRestAlert(Date.now() + 90_000, "title", "body");

    expect(scheduled().isExactNotification).toBe(false);
  });

  it("is exact when the permission is already granted", async () => {
    notifications.checkExactNotificationSetting.mockResolvedValue({ exact_alarm: "granted" });

    await scheduleRestAlert(Date.now() + 90_000, "title", "body");

    expect(scheduled().isExactNotification).toBe(true);
  });

  it("may be late while exact alarms are not allowed", async () => {
    await expect(restAlertMayBeLate()).resolves.toBe(true);

    notifications.checkExactNotificationSetting.mockResolvedValue({ exact_alarm: "granted" });
    await expect(restAlertMayBeLate()).resolves.toBe(false);
  });

  it("opens the system setting only on request", async () => {
    notifications.changeExactNotificationSetting.mockResolvedValue({ exact_alarm: "granted" });

    await allowExactRestAlerts();

    expect(notifications.changeExactNotificationSetting).toHaveBeenCalledOnce();
  });

  it("cancels the notification", async () => {
    await cancelRestAlert();

    expect(notifications.cancel).toHaveBeenCalledWith({ notifications: [{ id: REST_ALERT_ID }] });
  });

  it("a cancel also removes the delivered notification", async () => {
    await cancelRestAlert();

    expect(notifications.removeDeliveredNotificationsById).toHaveBeenCalledWith({ ids: [REST_ALERT_ID] });
  });

  it("a cancel right after a schedule runs after it", async () => {
    const order: string[] = [];
    notifications.schedule.mockImplementation(async () => void order.push("schedule"));
    notifications.cancel.mockImplementation(async () => void order.push("cancel"));

    void scheduleRestAlert(Date.now() + 90_000, "title", "body");
    await cancelRestAlert();

    expect(order).toEqual(["schedule", "cancel"]);
  });

  it("a refused schedule does not throw and does not block the next call", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    notifications.schedule.mockRejectedValue(new Error("notifications disabled"));

    await expect(scheduleRestAlert(Date.now() + 90_000, "title", "body")).resolves.toBeUndefined();
    await cancelRestAlert();

    expect(notifications.cancel).toHaveBeenCalled();
  });
});

describe("rest alert in the browser", () => {
  beforeEach(() => {
    native.value = false;
  });

  it("notifies at the end time", async () => {
    await scheduleRestAlert(Date.now() + 30_000, "title", "body");

    await vi.advanceTimersByTimeAsync(29_000);
    expect(shown).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(shown).toEqual(["title"]);
  });

  it("is never reported as late", async () => {
    await expect(restAlertMayBeLate()).resolves.toBe(false);
  });

  it("does not notify after a cancel", async () => {
    await scheduleRestAlert(Date.now() + 30_000, "title", "body");
    await cancelRestAlert();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(shown).toEqual([]);
  });
});

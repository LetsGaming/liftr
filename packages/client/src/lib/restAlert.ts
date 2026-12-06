/**
 * The "rest over" alert of the running workout. It is set when the rest starts, so on Android it
 * also fires while the web view is paused or the app process is gone.
 *
 * The alarm is exact only if the user allows "Alarms & reminders" for the app. Otherwise Android
 * may delay it by up to 75% of the rest, and longer in Doze. Scheduling never asks for this: the
 * plugin would open a system settings screen in the middle of a workout.
 */
import { LocalNotifications } from "@capacitor/local-notifications";
import { isNative } from "./platform";

export const REST_ALERT_ID = 4202;

let webTimer: ReturnType<typeof setTimeout> | null = null;
/** Native calls run in call order, so a skip cannot overtake the schedule that it cancels. */
let queue: Promise<void> = Promise.resolve();

function enqueue(action: () => Promise<unknown>): Promise<void> {
  queue = queue.then(async () => {
    try {
      await action();
    } catch (err) {
      console.warn("the rest alert failed", err);
    }
  });
  return queue;
}

function clearWebTimer() {
  if (webTimer) clearTimeout(webTimer);
  webTimer = null;
}

async function mayBeExact(): Promise<boolean> {
  try {
    return (await LocalNotifications.checkExactNotificationSetting()).exact_alarm === "granted";
  } catch {
    return false;
  }
}

export async function restAlertMayBeLate(): Promise<boolean> {
  return isNative() && !(await mayBeExact());
}

/** Opens the system setting and returns when the user is back. */
export async function allowExactRestAlerts(): Promise<void> {
  try {
    await LocalNotifications.changeExactNotificationSetting();
  } catch (err) {
    console.warn("opening the exact alarm setting failed", err);
  }
}

export function scheduleRestAlert(endsAt: number, title: string, body: string): Promise<void> {
  if (!isNative()) {
    clearWebTimer();
    webTimer = setTimeout(() => {
      if (typeof Notification !== "undefined" && Notification.permission === "granted") new Notification(title, { body });
    }, endsAt - Date.now());
    return Promise.resolve();
  }
  return enqueue(async () =>
    LocalNotifications.schedule({
      notifications: [
        {
          id: REST_ALERT_ID,
          title,
          body,
          schedule: { at: new Date(endsAt), allowWhileIdle: true },
          isExactNotification: await mayBeExact(),
        },
      ],
    }),
  );
}

export function cancelRestAlert(): Promise<void> {
  if (!isNative()) {
    clearWebTimer();
    return Promise.resolve();
  }
  return enqueue(async () => {
    await LocalNotifications.cancel({ notifications: [{ id: REST_ALERT_ID }] });
    // cancel() keeps a notification that is already shown.
    await LocalNotifications.removeDeliveredNotificationsById({ ids: [REST_ALERT_ID] });
  });
}

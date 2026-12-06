import { LocalNotifications } from "@capacitor/local-notifications";
import { isNative } from "./platform";

/** Without this permission, Android 13 and newer show no notification of the app. Callers work
 *  without it, so nothing here fails. */
export async function requestNotificationPermission(): Promise<void> {
  try {
    if (isNative()) {
      const { display } = await LocalNotifications.checkPermissions();
      if (display === "prompt") await LocalNotifications.requestPermissions();
    } else if (typeof Notification !== "undefined" && Notification.permission === "default") {
      await Notification.requestPermission();
    }
  } catch (err) {
    console.warn("requesting the notification permission failed", err);
  }
}

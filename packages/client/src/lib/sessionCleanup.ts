/** What must not outlive a session on this device, however the session ends. */
import { onSessionEnded } from "./api";
import { clearSharedFiles } from "./nativeShare";
import { cancelRestAlert } from "./restAlert";

export function installNativeCleanupOnSessionEnd(): () => void {
  return onSessionEnded(() => {
    void cancelRestAlert();
    void clearSharedFiles().catch((err) => console.warn("removing the shared files failed", err));
  });
}

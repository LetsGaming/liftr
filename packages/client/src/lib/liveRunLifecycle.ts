/** What the end of a session or of an account means for a live run. */
import { onSessionEnded } from "./api";
import { deleteLiveRunSession, loadLiveRunSession } from "./idb";
import { recordScope } from "./ownerScope";
import { createRunRecorder } from "./runRecorder";

/** Ends whatever records on this device. The recorded fixes and the stored run stay. */
export async function stopRecording(): Promise<void> {
  await createRunRecorder()
    .stop()
    .catch((err) => console.warn("stopping the recorder failed", err));
}

/** Nothing may go on recording for a user who is not logged in. */
export function installRecorderStopOnSessionEnd(): () => void {
  return onSessionEnded(() => void stopRecording());
}

export async function hasUnsavedRun(): Promise<boolean> {
  return (await loadLiveRunSession(recordScope())) !== undefined;
}

/** For a deleted account: the run of `scope` goes, with its recorded fixes. */
export async function discardRunOf(scope: string): Promise<void> {
  try {
    const session = await loadLiveRunSession(scope);
    if (!session) return;
    const recorder = createRunRecorder();
    await recorder.stop(session.clientId);
    await recorder.clear(session.clientId);
    await deleteLiveRunSession(scope);
  } catch (err) {
    console.warn("removing the unsaved run failed", err);
  }
}

/**
 * Android's back button. With a listener registered, Capacitor no longer moves the WebView history
 * itself, and Ionic's overlays hear nothing without an <ion-app>. So every overlay registers how it
 * closes, and the newest one (the topmost) gets the press.
 */
import { App } from "@capacitor/app";
import { onUnmounted } from "vue";
import { useRouter } from "vue-router";
import { isAndroid } from "../lib/platform";

type BackHandler = () => void;

const handlers: { run: BackHandler }[] = [];

/** Returns the call that takes this handler off again. */
export function pushBackHandler(run: BackHandler): () => void {
  const entry = { run };
  handlers.push(entry);
  return () => {
    const index = handlers.indexOf(entry);
    if (index >= 0) handlers.splice(index, 1);
  };
}

/** Takes the back button for as long as the calling component is mounted. */
export function useBackHandler(run: BackHandler) {
  onUnmounted(pushBackHandler(run));
}

/** Leaves the app running, unlike an exit: nothing unsaved is lost. */
export function minimizeApp() {
  void App.minimizeApp();
}

/** Call once, from the app root. */
export function useBackButton() {
  if (!isAndroid()) return;
  const router = useRouter();
  // Not the event's canGoBack: Chromium hides entries pushed without a tap from it, so a page the
  // app opened itself would count as the first one. vue-router records the previous page itself.
  const listener = App.addListener("backButton", () => {
    const top = handlers.at(-1);
    if (top) top.run();
    else if (window.history.state?.back) router.back();
    else minimizeApp();
  });
  onUnmounted(() => void listener.then((handle) => handle.remove()));
}

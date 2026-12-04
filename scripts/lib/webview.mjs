/**
 * Drives the debug build's WebView over the Chrome DevTools Protocol, the interface that
 * chrome://inspect uses. This sets up the app's session from outside, so the app needs no dev code.
 */
import { adb, appPid } from "./androidDevice.mjs";
import { APP_ID, SERVER_URL_KEY, TOKEN_KEY, USER_ID_KEY } from "./androidPlan.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const EVALUATE_TIMEOUT_MS = 20_000;
/** The first load through a cold dev server transforms every module on request. */
const APP_TIMEOUT_MS = 3 * 60_000;

function send(url, expression) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const finish = (settle, value) => {
      clearTimeout(timer);
      socket.close();
      settle(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("the WebView did not answer")), EVALUATE_TIMEOUT_MS);
    socket.onopen = () =>
      socket.send(
        JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }),
      );
    socket.onerror = () => finish(reject, new Error("the WebView refused the DevTools connection"));
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      const failure = message.error?.message ?? message.result?.exceptionDetails?.text;
      if (failure) finish(reject, new Error(failure));
      else finish(resolve, message.result.result.value);
    };
  });
}

/** Evaluates `expression` in the app's page and returns its value. */
export async function evaluateInApp(serial, expression) {
  const pid = await appPid(serial, APP_ID);
  if (!pid) throw new Error("the app is not running");
  const port = (await adb(serial, ["forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`])).trim();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(EVALUATE_TIMEOUT_MS) });
    const page = (await res.json()).find((target) => target.type === "page");
    if (!page) throw new Error("the app has no page yet");
    return await send(page.webSocketDebuggerUrl, expression);
  } finally {
    await adb(serial, ["forward", "--remove", `tcp:${port}`]);
  }
}

async function waitInApp(serial, expression, what) {
  const deadline = Date.now() + APP_TIMEOUT_MS;
  let last = "the condition stayed false";
  while (Date.now() < deadline) {
    try {
      if (await evaluateInApp(serial, expression)) return;
    } catch (err) {
      // The page is loading or reloading.
      last = err.message;
    }
    await sleep(2000);
  }
  throw new Error(`timed out waiting for ${what} (${last})`);
}

/** Stores the server address, and the token unless it is null, then reloads the app. */
export async function connectApp(serial, { origin, serverUrl, token }) {
  const loaded = `location.origin === ${JSON.stringify(origin)} && document.readyState === "complete" && !!document.querySelector("#app")?.firstElementChild`;
  try {
    await waitInApp(serial, loaded, `the app to load from ${origin}`);
  } catch (err) {
    const shown = await evaluateInApp(serial, "location.href").catch(() => "nothing");
    throw new Error(`${err.message}; the WebView shows ${shown}`, { cause: err });
  }

  const entries = [[SERVER_URL_KEY, serverUrl]];
  if (token) entries.push([TOKEN_KEY, token]);
  await evaluateInApp(
    serial,
    `for (const [key, value] of ${JSON.stringify(entries)}) localStorage.setItem(key, value); window.liftrReloadPending = true; location.reload(); true`,
  );

  const reloaded = `!window.liftrReloadPending && ${loaded}`;
  await waitInApp(serial, reloaded, "the app to reload");
  await waitInApp(
    serial,
    `fetch(${JSON.stringify(`${serverUrl}/api/health`)}).then((res) => res.ok)`,
    `the app to reach ${serverUrl}`,
  );
  // The app stores the user id only after the server accepted the token.
  if (token) await waitInApp(serial, `!!localStorage.getItem(${JSON.stringify(USER_ID_KEY)})`, "the app to log in");
}

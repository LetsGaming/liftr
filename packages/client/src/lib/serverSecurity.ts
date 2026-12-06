import { isNative } from "./platform";

/** Hosts that never leave the device. The same list is in android/app/src/main/res/xml/
 *  network_security_config.xml: the Android app can reach no other host over http. */
export const CLEARTEXT_HOSTS: readonly string[] = ["localhost", "127.0.0.1"];

/** An http address of another machine, so passwords and data would cross a network unencrypted. */
export function isInsecureUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "http:" && !CLEARTEXT_HOSTS.includes(hostname);
  } catch {
    return false;
  }
}

/** For the web app, whose page address is the server. The app's own page address is not. The
 *  browser decides, because it also trusts [::1] and *.localhost over http. */
export function isInsecurePage(): boolean {
  return !isNative() && window.isSecureContext === false;
}

/** Call before every request of the app to its server, so that nothing reaches an insecure saved
 *  address. Fails like an unreachable server. */
export function assertSecureServer(base: string): void {
  if (isNative() && isInsecureUrl(base)) throw new TypeError("the server address is not https");
}

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLEARTEXT_HOSTS, isInsecurePage, isInsecureUrl } from "~client/lib/serverSecurity";

const androidMain = resolve(__dirname, "../../../packages/client/android/app/src/main");
const read = (path: string) => readFileSync(resolve(androidMain, path), "utf8");

describe("isInsecureUrl", () => {
  it.each(["http://192.168.1.5:3001", "http://liftr.example.com/path", "HTTP://nas", "http://localhost.example.com"])(
    "flags %s",
    (url) => expect(isInsecureUrl(url)).toBe(true),
  );

  it.each(["https://liftr.example.com", "http://localhost:3001", "http://127.0.0.1", "capacitor://localhost", "", "http://"])(
    "accepts %s",
    (url) => expect(isInsecureUrl(url)).toBe(false),
  );
});

describe("isInsecurePage", () => {
  afterEach(() => vi.unstubAllGlobals());

  // The browser also counts [::1] and *.localhost as secure, whatever the scheme says.
  it.each([
    [true, false],
    [false, true],
  ])("follows the browser's secure context (%s)", (secure, insecure) => {
    vi.stubGlobal("window", { isSecureContext: secure, location: { href: "http://[::1]:3001/" } });

    expect(isInsecurePage()).toBe(insecure);
  });
});

describe("Android configuration", () => {
  it("allows cleartext only to the hosts that the app does not warn about", () => {
    const xml = read("res/xml/network_security_config.xml").replace(/<!--[\s\S]*?-->/g, "");
    expect(xml).toContain('<base-config cleartextTrafficPermitted="false"');
    expect(xml.match(/cleartextTrafficPermitted="true"/g)).toHaveLength(1);
    const domains = [...xml.matchAll(/<domain includeSubdomains="false">([^<]+)<\/domain>/g)].map((match) => match[1]);
    expect(domains.sort()).toEqual([...CLEARTEXT_HOSTS].sort());
    expect(xml.match(/<domain[\s>]/g)).toHaveLength(domains.length);
  });

  it("keeps the app's data out of backups and leaves cleartext to the network security config", () => {
    const manifest = read("AndroidManifest.xml");
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:networkSecurityConfig="@xml/network_security_config"');
    expect(manifest).not.toContain("usesCleartextTraffic");
  });

  // Android 12 and newer can copy app data to a new phone also without backups.
  it("excludes every storage domain from cloud backups and phone-to-phone copies", () => {
    expect(read("AndroidManifest.xml")).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    const xml = read("res/xml/data_extraction_rules.xml");
    const domains = ["root", "file", "database", "sharedpref", "external"];
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = xml.split(`<${section}>`)[1]?.split(`</${section}>`)[0] ?? "";
      expect(body).not.toContain("<include");
      for (const domain of [...domains, ...domains.filter((d) => d !== "external").map((d) => `device_${d}`)]) {
        expect(body).toContain(`<exclude domain="${domain}" path="." />`);
      }
    }
  });
});

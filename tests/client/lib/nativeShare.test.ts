// @vitest-environment jsdom
//
// Sharing and exporting in the Android app. The two Capacitor plugins are the native boundary.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ value: true }));
vi.mock("~client/lib/platform", () => ({ isNative: () => native.value }));
const files = vi.hoisted(() => ({ writeFile: vi.fn(), rmdir: vi.fn() }));
vi.mock("@capacitor/filesystem", () => ({ Filesystem: files, Directory: { Cache: "CACHE" } }));
const share = vi.hoisted(() => ({ share: vi.fn() }));
vi.mock("@capacitor/share", () => ({ Share: share }));

import { clearSharedFiles } from "~client/lib/nativeShare";
import { shareOrDownloadBlob } from "~client/lib/shareCard";

const URI = "file:///data/user/0/dev.liftr.app/cache/shared/liftr.zip";
const blob = () => new Blob(["hello"], { type: "application/zip" });

beforeEach(() => {
  vi.resetAllMocks();
  native.value = true;
  files.rmdir.mockResolvedValue(undefined);
  files.writeFile.mockResolvedValue({ uri: URI });
  share.share.mockResolvedValue({});
});

describe("shareOrDownloadBlob in the Android app", () => {
  it("native share writes a file and opens the share sheet", async () => {
    await shareOrDownloadBlob(blob(), "liftr.zip", "My backup");

    expect(files.writeFile).toHaveBeenCalledWith({
      path: "shared/liftr.zip",
      data: btoa("hello"),
      directory: "CACHE",
      recursive: true,
    });
    expect(share.share).toHaveBeenCalledWith({ title: "My backup", dialogTitle: "My backup", files: [URI] });
  });

  it("removes the files of earlier shares before it writes", async () => {
    await shareOrDownloadBlob(blob(), "liftr.zip", "My backup");

    expect(files.rmdir).toHaveBeenCalledWith({ path: "shared", directory: "CACHE", recursive: true });
    expect(files.rmdir.mock.invocationCallOrder[0]).toBeLessThan(files.writeFile.mock.invocationCallOrder[0]!);
  });

  it("works when there is nothing to remove", async () => {
    files.rmdir.mockRejectedValue(new Error("Folder does not exist."));

    await shareOrDownloadBlob(blob(), "liftr.zip", "My backup");

    expect(share.share).toHaveBeenCalledOnce();
  });

  it("treats a closed share sheet as done", async () => {
    share.share.mockRejectedValue(new Error("Share canceled"));

    await expect(shareOrDownloadBlob(blob(), "liftr.zip", "My backup")).resolves.toBeUndefined();
  });

  it("reports a failed share or write", async () => {
    share.share.mockRejectedValue(new Error("no activity"));
    await expect(shareOrDownloadBlob(blob(), "liftr.zip", "My backup")).rejects.toThrow("no activity");

    files.writeFile.mockRejectedValue(new Error("disk full"));
    await expect(shareOrDownloadBlob(blob(), "liftr.zip", "My backup")).rejects.toThrow("disk full");
  });

  it("leaves the browser to its own share and download", async () => {
    native.value = false;
    Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} });

    await shareOrDownloadBlob(blob(), "liftr.zip", "My backup");

    expect(files.writeFile).not.toHaveBeenCalled();
    expect(share.share).not.toHaveBeenCalled();
  });
});

describe("clearSharedFiles", () => {
  // The code of @capacitor/filesystem for a folder that is not there.
  const missing = Object.assign(new Error("does not exist."), { code: "OS-PLUG-FILE-0008" });

  it("removes the shared folder", async () => {
    await clearSharedFiles();

    expect(files.rmdir).toHaveBeenCalledWith({ path: "shared", directory: "CACHE", recursive: true });
  });

  it("is done when nothing was ever shared", async () => {
    files.rmdir.mockRejectedValue(missing);

    await expect(clearSharedFiles()).resolves.toBeUndefined();
  });

  it("reports any other failure", async () => {
    files.rmdir.mockRejectedValue(new Error("io"));

    await expect(clearSharedFiles()).rejects.toThrow("io");
  });

  it("does nothing in the browser", async () => {
    native.value = false;

    await clearSharedFiles();

    expect(files.rmdir).not.toHaveBeenCalled();
  });
});

describe("the files that other apps can read through the app", () => {
  it("are the shared folder of the cache only", () => {
    const xml = readFileSync("packages/client/android/app/src/main/res/xml/file_paths.xml", "utf8");
    const paths = new DOMParser().parseFromString(xml, "text/xml").documentElement.children;

    expect([...paths].map((p) => [p.tagName, p.getAttribute("path")])).toEqual([["cache-path", "shared/"]]);
  });
});

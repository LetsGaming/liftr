/**
 * Files and the share sheet in the Android app, whose web view ignores downloads of blob: URLs.
 */
import { Directory, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";

const SHARE_FOLDER = "shared";
/** The Android share plugin's own rejection text for a closed share sheet. */
const SHARE_CANCELED = "Share canceled";

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Writes the blob into `folder` of the app's cache, which is emptied first, and returns the file
 *  URI. */
export async function writeCacheFile(folder: string, filename: string, blob: Blob): Promise<string> {
  // Rejects when the folder does not exist yet.
  await Filesystem.rmdir({ path: folder, directory: Directory.Cache, recursive: true }).catch(() => {});
  const { uri } = await Filesystem.writeFile({
    path: `${folder}/${filename}`,
    data: await toBase64(blob),
    directory: Directory.Cache,
    recursive: true,
  });
  return uri;
}

/** The file stays until the next share, because the receiving app can read it late. */
export async function shareFileNatively(blob: Blob, filename: string, title: string): Promise<void> {
  const uri = await writeCacheFile(SHARE_FOLDER, filename, blob);
  try {
    await Share.share({ title, dialogTitle: title, files: [uri] });
  } catch (err) {
    if (!(err instanceof Error && err.message === SHARE_CANCELED)) throw err;
  }
}

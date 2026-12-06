import { apiBase, getToken } from "../lib/api";
import { assertSecureServer } from "../lib/serverSecurity";

/** Why an export did not arrive, as a key for the user-facing message (`profile.export.errors`):
 *  - busy: another export of this account is running.
 *  - rateLimited: too many exports in a minute.
 *  - tooLarge: the history needs more files than one ZIP can hold.
 *  - incomplete: the download broke off, or the file does not fit in this device's memory.
 *  - failed: anything else. */
export type ExportFailure = "busy" | "rateLimited" | "tooLarge" | "incomplete" | "failed";

export class ExportError extends Error {
  constructor(readonly reason: ExportFailure) {
    super(`export failed: ${reason}`);
    this.name = "ExportError";
  }
}

async function failureFor(res: Response): Promise<ExportFailure> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.status === 409 || body.error === "export_in_progress") return "busy";
  if (res.status === 429) return "rateLimited";
  if (res.status === 413) return "tooLarge";
  return "failed";
}

/** Raw fetch + blob, not the shared `api` wrapper (JSON-only): this needs the bearer header
 *  but returns a binary zip, not JSON. The whole ZIP is held in memory as one Blob: the ZIP is
 *  deflated, so this holds for years of history, but a very large one can fail on a phone with
 *  little memory, which is reported as `incomplete`, not as a raw TypeError. */
export async function fetchExportZip(): Promise<Blob> {
  assertSecureServer(apiBase());
  let res: Response;
  try {
    res = await fetch(apiBase() + "/api/export.zip", {
      headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {},
    });
  } catch {
    throw new ExportError("failed");
  }
  if (!res.ok) throw new ExportError(await failureFor(res));
  try {
    return await res.blob();
  } catch {
    throw new ExportError("incomplete");
  }
}

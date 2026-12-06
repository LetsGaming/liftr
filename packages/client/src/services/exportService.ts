import { api, ApiError, apiBase } from "../lib/api";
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

/** The whole ZIP is held in memory as one Blob: the ZIP is deflated, so this holds for years of
 *  history, but a very large one can fail on a phone with little memory, which is reported as
 *  `incomplete`, not as a raw TypeError. */
export async function fetchExportZip(): Promise<Blob> {
  assertSecureServer(apiBase());
  try {
    return await api.download("/api/export.zip");
  } catch (err) {
    if (!(err instanceof ApiError)) throw new ExportError("failed");
    if (err.status === 0 && err.detail === "incomplete") throw new ExportError("incomplete");
    if (err.status === 409 || err.code === "export_in_progress") throw new ExportError("busy");
    if (err.status === 429) throw new ExportError("rateLimited");
    if (err.status === 413) throw new ExportError("tooLarge");
    throw new ExportError("failed");
  }
}

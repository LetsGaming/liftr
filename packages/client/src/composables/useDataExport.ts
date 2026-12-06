/**
 * ZIP data export (JSON, GPX and CSV): lets the user take their data with them. It is an export,
 * not a backup: nothing can restore from it. Raw fetch + blob, same pattern as runsStore.importGpx, since this needs the bearer
 * header but isn't a JSON request/response, so it can't just be a plain link the system browser
 * opens (there'd be nowhere to attach the auth header). Extracted out of ProfilePage.vue, which
 * mixed six+ unrelated settings concerns together.
 *
 * The blob goes to `shareOrDownloadBlob`, never to a plain `<a download>`: the Android web view
 * drops downloads of blob: URLs.
 */
import { localDateString } from "@liftr/shared";
import { ref } from "vue";
import { t } from "../i18n";
import { shareOrDownloadBlob } from "../lib/shareCard";
import { ExportError, fetchExportZip } from "../services/exportService";

export function useDataExport() {
  const exporting = ref(false);
  const exportError = ref("");

  async function exportData() {
    exporting.value = true;
    exportError.value = "";
    try {
      const blob = await fetchExportZip();
      await shareOrDownloadBlob(blob, `liftr-export-${localDateString()}.zip`, t("profile.export.shareTitle"));
    } catch (err) {
      exportError.value = t(`profile.export.errors.${err instanceof ExportError ? err.reason : "failed"}`);
    } finally {
      exporting.value = false;
    }
  }

  return { exporting, exportError, exportData };
}

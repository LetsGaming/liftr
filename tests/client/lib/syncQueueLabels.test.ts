// @vitest-environment jsdom
import { syncItemSchema } from "@liftr/shared";
import { describe, expect, it } from "vitest";
import { i18n } from "~client/i18n";

// SyncQueuePage.vue builds `syncQueuePage.types.<type>` at run time, so i18n:check cannot see it.
describe("sync queue labels", () => {
  const types = syncItemSchema.options.map((option) => option.shape.type.value);

  it.each(["de", "en"] as const)("has a label for every sync item type in %s", (locale) => {
    for (const type of types) {
      expect(i18n.global.te(`syncQueuePage.types.${type}`, locale), `${locale}: ${type}`).toBe(true);
    }
  });
});

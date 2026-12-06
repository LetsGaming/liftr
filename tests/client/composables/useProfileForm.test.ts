// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "~client/i18n";
import { withSetup } from "../helpers/withSetup";
import { useProfileForm } from "~client/composables/useProfileForm";
import { useToast } from "~client/composables/useToast";
import type { useSettingsStore } from "~client/stores/settingsStore";

beforeEach(() => {
  i18n.global.locale.value = "de";
  useToast().toasts.splice(0);
});

describe("useProfileForm", () => {
  it("shows a toast and keeps the form usable when saving the profile fails", async () => {
    const store = { profile: null, saveProfile: vi.fn().mockRejectedValue(new Error("offline")) } as unknown as ReturnType<typeof useSettingsStore>;
    const { result, unmount } = withSetup(() => useProfileForm(store));

    await expect(result.saveProfileCard()).resolves.toBeUndefined();

    expect(useToast().toasts.map((x) => x.text)).toEqual(["Speichern fehlgeschlagen. Versuche es erneut."]);
    expect(result.profileSaving.value).toBe(false);
    unmount();
  });
});

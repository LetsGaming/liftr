// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { installChunkReload } from "~client/lib/chunkReload";

const CHUNK_ERRORS = [
  "Failed to fetch dynamically imported module: https://liftr.example/assets/RanksPage-abc.js",
  "error loading dynamically imported module: https://liftr.example/assets/RanksPage-abc.js",
  "Importing a module script failed.",
  "Unable to preload CSS for /assets/RanksPage-abc.css",
];

function setup(message: string, reload = vi.fn()) {
  let broken = true;
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { render: () => null } },
      { path: "/ranks", component: () => (broken ? Promise.reject(new TypeError(message)) : Promise.resolve({ render: () => null })) },
    ],
  });
  installChunkReload(router, reload);
  const go = () => router.push("/ranks").catch(() => {});
  return { router, reload, go, repair: () => (broken = false) };
}

const setOnline = (online: boolean) => Object.defineProperty(navigator, "onLine", { value: online, configurable: true });

beforeEach(() => {
  sessionStorage.clear();
  setOnline(true);
});

describe("installChunkReload", () => {
  it.each(CHUNK_ERRORS)("a chunk load error reloads once: %s", async (message) => {
    const { reload, go } = setup(message);

    await go();
    await go();

    expect(reload.mock.calls).toEqual([["/ranks"]]);
  });

  it("does not reload again after the reload, while the chunk still fails", async () => {
    const first = setup(CHUNK_ERRORS[0]!);
    await first.go();
    const second = setup(CHUNK_ERRORS[0]!, first.reload);

    await second.go();

    expect(first.reload).toHaveBeenCalledTimes(1);
  });

  it("reloads again for a later deploy, after that page loaded", async () => {
    const first = setup(CHUNK_ERRORS[0]!);
    await first.go();
    const second = setup(CHUNK_ERRORS[0]!, first.reload);
    second.repair();
    await second.go();

    await setup(CHUNK_ERRORS[0]!, first.reload).go();

    expect(first.reload).toHaveBeenCalledTimes(2);
  });

  it("does not reload offline", async () => {
    setOnline(false);
    const { reload, go } = setup(CHUNK_ERRORS[0]!);

    await go();

    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reload for another error", async () => {
    const { reload, go } = setup("boom");

    await go();

    expect(reload).not.toHaveBeenCalled();
  });
});

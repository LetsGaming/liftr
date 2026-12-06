import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vueI18n from "@intlify/unplugin-vue-i18n/vite";
import vue from "@vitejs/plugin-vue";
import { configDefaults, defineConfig } from "vitest/config";

// All packages' tests live under tests/<package>/..., mirroring packages/<package>/src/...
// (see tests/README.md). Node-only packages (server, ingest) have no public "exports" map for
// deep imports, so `~server`/`~client`/`~ingest` alias straight into their src/. @liftr/shared
// and @liftr/db are real workspace packages instead, imported by their package name as usual.
// Importing the server app opens the database at LIFTR_DB_PATH, migrates it and saves backups next to
// it. Every run gets its own folder, which tests/globalSetup.ts removes afterwards.
const testDbDir = path.join(tmpdir(), `liftr-vitest-${process.pid}`);
const testDbPath = path.join(testDbDir, "liftr.db");
process.env.LIFTR_VITEST_DB_DIR = testDbDir;

const jsdomDirs = ["tests/client/components/**/*.{test,spec}.ts", "tests/client/pages/**/*.{test,spec}.ts", "tests/client/health/**/*.{test,spec}.ts"];

export default defineConfig({
  // tests/client/helpers/mountWithProviders.ts imports ~client/i18n, which imports
  // packages/client/src/locales/*.yaml. Without this plugin that import is unresolvable and
  // every test using the mount helper fails, not just i18n-specific ones.
  plugins: [vue(), vueI18n({ include: [fileURLToPath(new URL("./packages/client/src/locales/*.yaml", import.meta.url))] })],
  resolve: {
    conditions: ["development"],
    alias: [
      { find: "~server", replacement: fileURLToPath(new URL("./packages/server/src", import.meta.url)) },
      { find: "~client", replacement: fileURLToPath(new URL("./packages/client/src", import.meta.url)) },
      { find: "~ingest", replacement: fileURLToPath(new URL("./packages/ingest/src", import.meta.url)) },
      // idb/@capacitor/* are direct dependencies of @liftr/client only (not hoisted to this
      // root package.json's devDependencies the way @liftr/shared/@liftr/db are), so a bare
      // `import "idb"` resolves differently depending on who asks: from a file under
      // packages/client/src it finds packages/client/node_modules/idb, but from a test file
      // under tests/ (outside that package) plain Node resolution can't see it at all. Left
      // alone, that mismatch means `vi.mock("idb", ...)`, registered against the test file's
      // own (unresolvable) resolution of "idb", never matches the real, differently-resolved
      // module id that packages/client/src/lib/idb.ts's own import resolves to, so the mock
      // silently doesn't apply and the real idb package loads instead. Aliasing these bare
      // specifiers straight to their real location makes every importer resolve to the exact
      // same id, so `vi.mock(...)` for them actually takes effect regardless of which file
      // performs the import.
      { find: /^idb$/, replacement: fileURLToPath(new URL("./packages/client/node_modules/idb", import.meta.url)) },
      {
        find: /^@capacitor\/core$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/@capacitor/core", import.meta.url)),
      },
      {
        find: /^@capacitor\/haptics$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/@capacitor/haptics", import.meta.url)),
      },
      // Same idb/@capacitor/core resolution mismatch as above, for the two native plugins
      // syncStore.ts's startAutoFlush() uses (App foreground-resume, Network status changes);
      // needed so tests/client/stores/syncStore.test.ts's vi.mock("@capacitor/app"/"@capacitor/
      // network", ...) actually intercepts the same module id syncStore.ts itself resolves.
      {
        find: /^@capacitor\/app$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/@capacitor/app", import.meta.url)),
      },
      {
        find: /^@capacitor\/network$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/@capacitor/network", import.meta.url)),
      },
      // Same idb/@capacitor resolution mismatch as above, for `leaflet`: RunMap.vue's own
      // `import L from "leaflet"` and a test file's `vi.mock("leaflet", ...)` need to resolve to
      // the exact same module id for the mock to actually intercept it (see
      // tests/client/components/run/RunMap.test.ts).
      {
        find: /^leaflet$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/leaflet", import.meta.url)),
      },
      // Same idb/@capacitor resolution mismatch as above, for healthConnect.ts's `Health` import
      // (capacitor-health): needed so tests/client/health/healthConnect.test.ts's
      // vi.mock("capacitor-health", ...) actually intercepts the same module id healthConnect.ts
      // itself resolves.
      {
        find: /^capacitor-health$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/capacitor-health", import.meta.url)),
      },
      // Same idb/@capacitor resolution mismatch as above, for useLiveRun.ts's `Geolocation`
      // import: needed so tests/client/composables/useLiveRun.test.ts's
      // vi.mock("@capacitor/geolocation", ...) actually intercepts the same module id
      // useLiveRun.ts itself resolves (without this it silently falls through to the real web
      // plugin, which throws "Permissions API not available" under node: a throw that happened
      // to still land start() in the same catch branch its own tests were asserting on, masking
      // the mock never having applied at all).
      {
        find: /^@capacitor\/geolocation$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/@capacitor/geolocation", import.meta.url)),
      },
      {
        find: /^@capacitor\/local-notifications$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/@capacitor/local-notifications", import.meta.url)),
      },
      {
        find: /^@capacitor\/filesystem$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/@capacitor/filesystem", import.meta.url)),
      },
      {
        find: /^@capacitor\/share$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/@capacitor/share", import.meta.url)),
      },
      // Keep tests and client components on the same vue-router module instance; with pnpm
      // and vue-router@5, root tests can otherwise resolve a different copy than
      // packages/client/src, which breaks useRouter()/useRoute() injections in jsdom.
      {
        find: /^vue-router$/,
        replacement: fileURLToPath(new URL("./packages/client/node_modules/vue-router", import.meta.url)),
      },
    ],
  },
  // useAppUpdate.ts reads __APP_VERSION__, normally injected by packages/client/vite.config.ts's
  // own `define`: value here doesn't need to match, tests that care about the exact version
  // stub it via their own mocks instead.
  define: { __APP_VERSION__: JSON.stringify("0.0.0-test") },
  test: {
    env: { LIFTR_DB_PATH: testDbPath },
    // The full run starts one worker per core and 325 files. On a busy machine the first test of a file
    // pays the transform of its module graph and an in-memory migration, which passed 5 s several times
    // without any test being slow by itself. 15 s covers that. A test that really hangs still fails.
    testTimeout: 15_000,
    globalSetup: ["tests/globalSetup.ts"],
    setupFiles: ["tests/setupTestDatabaseGuard.ts"],
    environment: "node",
    // Node 25 and later enable Web Storage by default. Its globals stop jsdom's localStorage from
    // being installed in the test environment.
    execArgv: ["--no-experimental-webstorage"],
    // Each file runs in the environment of its project. A `// @vitest-environment` docblock in a file
    // still wins over the project. healthConnect.test.ts uses localStorage directly (lastCheck persistence).
    projects: [
      { test: { name: "node", include: ["tests/**/*.{test,spec}.ts"], exclude: [...jsdomDirs, ...configDefaults.exclude] } },
      { test: { name: "jsdom", include: [...jsdomDirs], environment: "jsdom" } },
    ],
  },
});

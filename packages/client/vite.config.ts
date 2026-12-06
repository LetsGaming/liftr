import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vueI18n from "@intlify/unplugin-vue-i18n/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";
import { VitePWA, type VitePWAOptions } from "vite-plugin-pwa";

const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf8")) as {
  version: string;
};

export const workbox = {
  globPatterns: ["**/*.{js,css,html,svg,woff2,png}"],
  // Without this, workbox's default NavigationRoute answers *every* navigation with the
  // precached app shell: so opening /api/health or an /images/ URL directly in a browser
  // returns the onboarding page instead of the real response.
  navigateFallbackDenylist: [/^\/api\//, /^\/images\//],
  // Deletes the API caches of earlier versions.
  importScripts: ["sw-purge.js"],
  // No rule for /api/: these caches are keyed by URL only, so they would keep stale answers and give
  // one user's data to the next. lib/offlineCopy.ts and the stores hold the offline copies.
  runtimeCaching: [
    {
      urlPattern: /\/images\//,
      handler: "CacheFirst",
      options: { cacheName: "liftr-images" },
    },
    // No rule for map tiles. They come from /api/tiles/ with a signed token in the URL, and a
    // cache keyed by that URL would either miss after an hour or, with the token cut from the key,
    // show one account's map areas to the next person on a shared device. The browser's own HTTP
    // cache and the server's disk cache carry the repeat views. See docs/adr/0015-tile-and-release-relay.md.
  ],
} satisfies VitePWAOptions["workbox"];

// Client shell (plan 1.2): Vue 3 PWA, offline-first (plan 1.3). The service worker precaches
// the app shell and caches exercise images, never API answers or map tiles.
export default defineConfig(({ command }) => ({
  resolve: command === "serve" ? { conditions: ["development"] } : undefined,
  // See src/vite-env.d.ts: useAppUpdate.ts reads this as the app version on platforms with no
  // native build to ask (web/PWA); the native (Android) build reads its own real installed
  // version via @capacitor/app's App.getInfo() instead, since that's the authoritative source
  // there.
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  plugins: [
    vue(),
    // Lets i18n.ts import de.yaml/en.yaml directly as JS modules (compiled to vue-i18n's
    // message format at build time).
    vueI18n({ include: [fileURLToPath(new URL("./src/locales/*.yaml", import.meta.url))] }),
    VitePWA({
      registerType: "autoUpdate",
      workbox,
      manifest: {
        name: "Liftr",
        short_name: "Liftr",
        // Static build output: can't follow the runtime locale a user picks in-app (see
        // docs/adr/0013-localization.md). German is the app's default/fallback locale, so the
        // install prompt and app metadata default to it too.
        lang: "de",
        description: "Persönlicher Kraft- und Lauf-Tracker",
        theme_color: "#0a0c14",
        background_color: "#0a0c14",
        display: "standalone",
        // Was empty (feedback: no PWA icons at all): "any" purpose icons render as-is; the
        // maskable pair has extra padding baked in (public/icons/icon-maskable.svg) so an OS
        // that clips to a circle/squircle doesn't cut into the hex mark. See public/icons/ for
        // the source SVGs these were rasterized from.
        icons: [
          { src: "/icons/pwa-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/pwa-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/pwa-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
          { src: "/icons/pwa-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        // The main entry chunk pulled in the full Ionic/Stencil runtime (~1MB) because it's
        // imported eagerly in main.ts and never route-split. Route pages already lazy-split
        // fine (see router.ts); this splits the framework/vendor code itself into its own
        // cacheable chunk(s) so the app's own code doesn't ship one giant >500kB bundle.
        manualChunks: (id) => {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("@ionic") || id.includes("ionicons")) return "ionic-vendor";
          if (
            id.includes("/vue/") ||
            id.includes("/vue-router/") ||
            id.includes("/pinia/") ||
            id.includes("/@vue/")
          ) {
            return "vue-vendor";
          }
          return "vendor";
        },
      },
    },
  },
  server: {
    proxy: {
      // BACKEND_PORT lets an isolated dev session (scripts/dev-up.mjs --id <name>) point this
      // client at its own dynamically-allocated backend instead of the default :3001: unset in
      // the normal `pnpm dev` flow, where it keeps defaulting to 3001 exactly as before.
      "/api": `http://localhost:${process.env.BACKEND_PORT ?? 3001}`,
      "/images": `http://localhost:${process.env.BACKEND_PORT ?? 3001}`,
    },
  },
}));

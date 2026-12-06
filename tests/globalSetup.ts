import { rmSync } from "node:fs";
import path from "node:path";

/** Removes the run's temporary database folder (see vitest.config.ts). */
export default function setup() {
  const folder = process.env.LIFTR_VITEST_DB_DIR ?? "";
  return () => {
    if (path.basename(folder).startsWith("liftr-vitest-")) rmSync(folder, { recursive: true, force: true });
  };
}

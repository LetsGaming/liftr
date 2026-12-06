import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { TILE_MAX_Z, TILE_PROVIDERS, type TileProvider } from "@liftr/shared";

export interface CachedTile {
  body: Buffer;
  contentType: string;
  etag: string | null;
  /** When the copy stops being fresh (ms since epoch). A stale copy is still served if upstream fails. */
  expiresAt: number;
}

interface Header {
  ct: string;
  etag: string | null;
  exp: number;
}

function assertTileKey(provider: TileProvider, z: number, x: number, y: number): void {
  const n = 2 ** z;
  if (
    !TILE_PROVIDERS.includes(provider) ||
    !Number.isInteger(z) ||
    z < 0 ||
    z > TILE_MAX_Z[provider] ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    y < 0 ||
    x >= n ||
    y >= n
  ) {
    throw new Error("invalid tile key");
  }
}

const STALE_PART_MS = 3600_000;

/** A tile cache on disk. The path comes from the provider name and three validated integers
 *  only (`<provider>/<z>/<x>_<y>.tile`), so one provider's tile can never answer for another and
 *  no request text reaches the file system. Eviction removes the oldest files first once the total
 *  size passes the cap. */
export function createTileCache(opts: { dir: string; maxBytes: number; now: () => number; evictIntervalMs: number }) {
  const root = path.resolve(opts.dir);
  let total: number | null = null;
  let lastEvict = 0;
  let evicting: Promise<void> | null = null;
  // Bytes written while a clean-up scans the folder: the scan may have missed them.
  let writtenDuringEvict = 0;

  function fileOf(provider: TileProvider, z: number, x: number, y: number): string {
    assertTileKey(provider, z, x, y);
    return path.join(root, provider, String(z), `${x}_${y}.tile`);
  }

  async function walk(): Promise<Array<{ file: string; size: number; mtime: number }>> {
    const out: Array<{ file: string; size: number; mtime: number }> = [];
    async function visit(dir: string): Promise<void> {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const full = path.join(dir, name);
        const info = await stat(full).catch(() => null);
        if (!info) continue;
        if (info.isDirectory()) await visit(full);
        else if (name.endsWith(".tile")) out.push({ file: full, size: info.size, mtime: info.mtimeMs });
        // A write that died half way leaves a .part file. A young one may still be in progress.
        else if (name.endsWith(".part") && opts.now() - info.mtimeMs > STALE_PART_MS) await unlink(full).catch(() => undefined);
      }
    }
    await visit(root);
    return out;
  }

  async function evict(): Promise<void> {
    writtenDuringEvict = 0;
    const files = await walk();
    let size = files.reduce((sum, f) => sum + f.size, 0);
    files.sort((a, b) => a.mtime - b.mtime);
    // Down to 90 % of the cap, so one write does not trigger a scan every time.
    const target = opts.maxBytes * 0.9;
    for (const f of files) {
      if (size <= target) break;
      await unlink(f.file).catch(() => undefined);
      size -= f.size;
    }
    total = size + writtenDuringEvict;
  }

  function startEvict(): void {
    lastEvict = opts.now();
    evicting = evict()
      .catch(() => undefined)
      .finally(() => {
        evicting = null;
        // Writes that came in during the scan may have pushed the folder over the cap again.
        if (writtenDuringEvict > 0 && total !== null && total > opts.maxBytes) startEvict();
      });
  }

  return {
    async get(provider: TileProvider, z: number, x: number, y: number): Promise<CachedTile | null> {
      let raw: Buffer;
      try {
        raw = await readFile(fileOf(provider, z, x, y));
      } catch {
        return null;
      }
      const cut = raw.indexOf(0x0a);
      if (cut < 0) return null;
      try {
        const header = JSON.parse(raw.subarray(0, cut).toString("utf8")) as Header;
        if (typeof header.ct !== "string" || typeof header.exp !== "number") return null;
        return { body: raw.subarray(cut + 1), contentType: header.ct, etag: header.etag ?? null, expiresAt: header.exp };
      } catch {
        return null;
      }
    },

    async put(provider: TileProvider, z: number, x: number, y: number, tile: CachedTile): Promise<void> {
      if (opts.maxBytes <= 0) return;
      const file = fileOf(provider, z, x, y);
      const header: Header = { ct: tile.contentType, etag: tile.etag, exp: tile.expiresAt };
      const data = Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`, "utf8"), tile.body]);
      await mkdir(path.dirname(file), { recursive: true });
      const replaced = (await stat(file).catch(() => null))?.size ?? 0;
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
      await writeFile(tmp, data);
      await rename(tmp, file);
      const stamp = opts.now() / 1000;
      await utimes(file, stamp, stamp).catch(() => undefined);
      if (total === null) total = (await walk()).reduce((sum, f) => sum + f.size, 0);
      else total += data.length - replaced;
      if (evicting) writtenDuringEvict += data.length - replaced;
      // In the background: a request does not wait for the clean-up of the folder.
      if (total > opts.maxBytes && !evicting && opts.now() - lastEvict >= opts.evictIntervalMs) startEvict();
    },
  };
}

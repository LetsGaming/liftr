#!/usr/bin/env node
/**
 * Builds packages/shared/src/map/germanyStates.json: simplified land borders of the 16 German
 * states, used to pick the state orthophoto service for a map tile.
 *
 * Source: BKG VG2500 (Verwaltungsgebiete 1:2 500 000), layer LAN, https://gdz.bkg.bund.de .
 * Licence: dl-de/by-2-0, "© GeoBasis-DE / BKG (2026), dl-de/by-2-0, vereinfacht".
 *
 * A maintainer runs this script by hand, rarely. It downloads the 3.5 MB archive once per run and
 * never runs at build or at runtime. Usage:
 *   node scripts/build-german-states.mjs [--tolerance <metres>] [--zip <file>]
 * With --zip the archive is read from that file when it exists and saved there after the download,
 * so tuning the tolerance does not download again.
 *
 * Output format: { "BY": [[x0, y0, dx1, dy1, ...], ...], ... }. Each ring is one flat list of
 * integers in units of 1e-4 degree (longitude first). The first pair is absolute, every further
 * pair is the step from the previous point. A state may have several rings (islands, holes): a
 * point is inside when it lies in an odd number of rings.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const SOURCE_URL = "https://daten.gdz.bkg.bund.de/produkte/vg/vg2500/aktuell/vg2500_12-31.utm32s.shape.zip";
const OUT = fileURLToPath(new URL("../packages/shared/src/map/germanyStates.json", import.meta.url));
const USER_AGENT = "Liftr maintainer script (+https://github.com/LetsGaming/liftr)";
// Rings under 2 km2 are dropped, so Helgoland (about 1 km2) gets no state and uses EOX.
const MIN_RING_AREA_M2 = 2e6;

const STATE_BY_CODE = {
  "01": "SH", "02": "HH", "03": "NI", "04": "HB", "05": "NW", "06": "HE", "07": "RP", "08": "BW",
  "09": "BY", "10": "SL", "11": "BE", "12": "BB", "13": "MV", "14": "SN", "15": "ST", "16": "TH",
};

const argTolerance = process.argv.indexOf("--tolerance");
const TOLERANCE_M = argTolerance > 0 ? Number(process.argv[argTolerance + 1]) : 150;

function unzip(buf) {
  const files = new Map();
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + compressed);
    files.set(name, method === 0 ? raw : inflateRawSync(raw));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function readDbf(buf) {
  const records = buf.readUInt32LE(4);
  const headerLen = buf.readUInt16LE(8);
  const recordLen = buf.readUInt16LE(10);
  const fields = [];
  for (let p = 32; buf[p] !== 0x0d; p += 32) {
    fields.push({ name: buf.toString("latin1", p, p + 11).replace(/\0.*$/, ""), length: buf[p + 16] });
  }
  const rows = [];
  for (let r = 0; r < records; r++) {
    let p = headerLen + r * recordLen + 1;
    const row = {};
    for (const f of fields) {
      row[f.name] = buf.toString("latin1", p, p + f.length).trim();
      p += f.length;
    }
    rows.push(row);
  }
  return rows;
}

function readShp(buf) {
  const shapes = [];
  let p = 100;
  while (p + 8 <= buf.length) {
    const contentLen = buf.readInt32BE(p + 4) * 2;
    const c = p + 8;
    const type = buf.readInt32LE(c);
    if (type === 0) {
      shapes.push([]);
    } else {
      const numParts = buf.readInt32LE(c + 36);
      const numPoints = buf.readInt32LE(c + 40);
      const partsAt = c + 44;
      const pointsAt = partsAt + numParts * 4;
      const rings = [];
      for (let i = 0; i < numParts; i++) {
        const from = buf.readInt32LE(partsAt + i * 4);
        const to = i + 1 < numParts ? buf.readInt32LE(partsAt + (i + 1) * 4) : numPoints;
        const ring = [];
        for (let k = from; k < to; k++) {
          ring.push([buf.readDoubleLE(pointsAt + k * 16), buf.readDoubleLE(pointsAt + k * 16 + 8)]);
        }
        rings.push(ring);
      }
      shapes.push(rings);
    }
    p = c + contentLen;
  }
  return shapes;
}

/** ETRS89 / UTM 32N (EPSG:25832) to WGS84 degrees, Krueger series. */
function utm32ToLonLat(e, n) {
  if (e > 3e7) e -= 32e6;
  if (e < 1e5 || e > 1.2e6 || n < 5e6 || n > 6.2e6) throw new Error(`coordinate outside Germany in UTM 32: ${e} ${n}`);
  const a = 6378137;
  const f = 1 / 298.257222101;
  const k0 = 0.9996;
  const q = f / (2 - f);
  const A = (a / (1 + q)) * (1 + (q * q) / 4 + q ** 4 / 64);
  const beta = [
    q / 2 - (2 * q * q) / 3 + (37 * q ** 3) / 96 - q ** 4 / 360,
    q * q / 48 + q ** 3 / 15 - (437 * q ** 4) / 1440,
    (17 * q ** 3) / 480 - (37 * q ** 4) / 840,
    (4397 * q ** 4) / 161280,
  ];
  const delta = [
    2 * q - (2 * q * q) / 3 - 2 * q ** 3 + (116 * q ** 4) / 45,
    (7 * q * q) / 3 - (8 * q ** 3) / 5 - (227 * q ** 4) / 45,
    (56 * q ** 3) / 15 - (136 * q ** 4) / 35,
    (4279 * q ** 4) / 630,
  ];
  const xi = n / (k0 * A);
  const eta = (e - 500000) / (k0 * A);
  let xi2 = xi;
  let eta2 = eta;
  for (let j = 1; j <= 4; j++) {
    xi2 -= beta[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    eta2 -= beta[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xi2) / Math.cosh(eta2));
  let phi = chi;
  for (let j = 1; j <= 4; j++) phi += delta[j - 1] * Math.sin(2 * j * chi);
  const lambda = (9 * Math.PI) / 180 + Math.atan2(Math.sinh(eta2), Math.cos(xi2));
  return [(lambda * 180) / Math.PI, (phi * 180) / Math.PI];
}

function distToSegment(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function douglasPeucker(points, tol) {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [lo, hi] = stack.pop();
    let worst = -1;
    let at = -1;
    for (let i = lo + 1; i < hi; i++) {
      const d = distToSegment(points[i], points[lo], points[hi]);
      if (d > worst) (worst = d), (at = i);
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([lo, at], [at, hi]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** A closed ring is split at the point farthest from its start, so both halves have distinct ends. */
function simplifyRing(ring, tol) {
  const pts = ring.slice(0, -1);
  let far = 0;
  let best = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]);
    if (d > best) (best = d), (far = i);
  }
  const a = douglasPeucker(pts.slice(0, far + 1), tol);
  const b = douglasPeucker([...pts.slice(far), pts[0]], tol);
  return [...a, ...b.slice(1, -1)];
}

function area(ring) {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s / 2);
}

const argZip = process.argv.indexOf("--zip");
const zipPath = argZip > 0 ? process.argv[argZip + 1] : null;
let archive;
if (zipPath && existsSync(zipPath)) {
  archive = readFileSync(zipPath);
} else {
  console.error(`Downloading ${SOURCE_URL}`);
  const res = await fetch(SOURCE_URL, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  archive = Buffer.from(await res.arrayBuffer());
  if (zipPath) writeFileSync(zipPath, archive);
}
const files = unzip(archive);
const base = [...files.keys()].find((n) => /vg2500_lan\.shp$/i.test(n))?.replace(/\.shp$/i, "");
if (!base) throw new Error(`no LAN layer in archive: ${[...files.keys()].join(", ")}`);
const find = (ext) => files.get([...files.keys()].find((n) => n.toLowerCase() === `${base.toLowerCase()}.${ext}`));
const rows = readDbf(find("dbf"));
const shapes = readShp(find("shp"));
if (rows.length !== shapes.length) throw new Error("dbf and shp disagree");
console.error(`fields: ${Object.keys(rows[0]).join(", ")}`);

const out = {};
let kept = 0;
rows.forEach((row, i) => {
  if (row.GF && Number(row.GF) !== 9) return;
  const code = (row.SN_L ?? row.ARS ?? row.AGS ?? "").slice(0, 2);
  const state = STATE_BY_CODE[code];
  if (!state) throw new Error(`unknown state key in row ${i}: ${JSON.stringify(row)}`);
  for (const ring of shapes[i]) {
    if (area(ring) < MIN_RING_AREA_M2) continue;
    const simple = simplifyRing(ring, TOLERANCE_M);
    if (simple.length < 4) continue;
    const ll = simple.map(([e, n]) => utm32ToLonLat(e, n));
    const flat = [];
    let px = 0;
    let py = 0;
    ll.forEach(([lon, lat], k) => {
      const x = Math.round(lon * 1e4);
      const y = Math.round(lat * 1e4);
      flat.push(k === 0 ? x : x - px, k === 0 ? y : y - py);
      px = x;
      py = y;
    });
    (out[state] ??= []).push(flat);
    kept += simple.length;
  }
});

const missing = Object.values(STATE_BY_CODE).filter((s) => !out[s]);
if (missing.length) throw new Error(`no polygon for ${missing.join(", ")}`);
const json = JSON.stringify(Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]])));
writeFileSync(OUT, json + "\n");
console.error(`${kept} points, ${(json.length / 1024).toFixed(1)} KB, tolerance ${TOLERANCE_M} m -> ${OUT}`);

/** Writes a run as GPX 1.1 with the Garmin TrackPointExtension for heart rate and cadence: the
 *  same shape `parseGpx` reads, so an exported run can be imported again. Pieces, not one string,
 *  so a long track can be streamed. */
export interface GpxPoint {
  t: Date;
  lat: number;
  lon: number;
  ele: number | null;
  hr: number | null;
  cadence: number | null;
}

// XML 1.0 forbids most control characters, also as escaped references.
function isXmlChar(codePoint: number): boolean {
  return (
    codePoint === 0x09 ||
    codePoint === 0x0a ||
    codePoint === 0x0d ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

function escapeXml(text: string): string {
  return Array.from(text)
    .filter((ch) => isXmlChar(ch.codePointAt(0)!))
    .join("")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function gpxHeader(name: string | null, startedAt: Date, activityType: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="Liftr" xmlns="http://www.topografix.com/GPX/1/1" ' +
    'xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">\n' +
    `<metadata><time>${startedAt.toISOString()}</time></metadata>\n` +
    `<trk><name>${escapeXml(name ?? "")}</name><type>${escapeXml(activityType)}</type><trkseg>\n`
  );
}

export function gpxPoints(points: GpxPoint[]): string {
  let out = "";
  for (const p of points) {
    out += `<trkpt lat="${p.lat}" lon="${p.lon}">`;
    if (p.ele != null) out += `<ele>${p.ele}</ele>`;
    out += `<time>${p.t.toISOString()}</time>`;
    if (p.hr != null || p.cadence != null) {
      out += "<extensions><gpxtpx:TrackPointExtension>";
      if (p.hr != null) out += `<gpxtpx:hr>${p.hr}</gpxtpx:hr>`;
      if (p.cadence != null) out += `<gpxtpx:cad>${p.cadence}</gpxtpx:cad>`;
      out += "</gpxtpx:TrackPointExtension></extensions>";
    }
    out += "</trkpt>\n";
  }
  return out;
}

export const GPX_FOOTER = "</trkseg></trk>\n</gpx>\n";

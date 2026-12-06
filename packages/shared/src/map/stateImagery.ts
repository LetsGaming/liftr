import type { GeoBox } from "./geo.js";
import { mercatorBbox } from "./geo.js";
import type { StateId } from "./germanyStates.js";

/** One layer of a state service and the area it covers (WGS84, from the service's capabilities). A
 *  tile whose centre lies outside every layer box is not requested from the state. */
export interface ImageryLayer {
  name: string;
  coverage: GeoBox;
}

interface Common {
  id: StateId;
  name: string;
  /** Short licence name, as the provider states it. */
  licence: string;
  licenceUrl: string;
  /** The credit shown on the map, as HTML. It follows the wording the provider requires. */
  attribution: string;
  /** Highest zoom the imagery is sharp at (about 20 cm per pixel at z19). The server serves up to z18. */
  nativeMaxZoom: number;
  /** When and how the entry was checked against the live service. */
  reviewed: string;
  /** Who to ask for written confirmation of caching and relay, or why the entry is off. */
  contact: string;
  /** False when the service cannot be used today. The tile then comes from EOX.
   *  To switch a state on: fix the entry here (URL, layer), set `enabled` to true, make sure its host is
   *  in ALLOWED_UPSTREAM_HOSTS (packages/server/src/lib/upstreamFetch.ts), list the host in the outbound
   *  tables of README.md and docs/SECURITY.md, and delete the server's `tile-cache/satellite` folder so
   *  the EOX stand-ins cached for that state disappear. See docs/adr/0015-tile-and-release-relay.md. */
  enabled: boolean;
  disabledReason?: string;
}

/** A WMS 1.3.0 service asked for each tile with the tile's Web Mercator extent. */
export interface WmsImagery extends Common {
  kind: "wms";
  url: string;
  layers: ImageryLayer[];
  /** Added to every request, for example the time dimension. */
  params?: Record<string, string>;
}

/** A tile service with an XYZ-like path. `{m}` is the zoom minus `zOffset`, two digits. */
export interface XyzImagery extends Common {
  kind: "xyz";
  template: string;
  zOffset?: number;
  coverage: GeoBox;
  /** True when a PNG answer means "no imagery here" (the service sends JPEG for real tiles). */
  pngMeansEmpty?: boolean;
  /** True when the service paints ground outside its state in one opaque colour (measured for Bayern:
   *  white). A JPEG cannot be checked for that without a decoder, so the service is not asked for a
   *  border tile. */
  fillsOutside?: boolean;
}

export type StateImagery = WmsImagery | XyzImagery;

/** State imagery is used from this zoom. Below it the 10 m satellite overview is sharper than needed
 *  and a state border would cut through almost every tile. */
export const STATE_MIN_Z = 15;

export const SATELLITE_CREDIT_EOX =
  '<a href="https://cloudless.eox.at" target="_blank" rel="noopener">EOxCloudless https://cloudless.eox.at</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2017)';

const link = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
const DL_BY = link("https://www.govdata.de/dl-de/by-2-0", "dl-de/by-2-0");
const CC_BY = link("https://creativecommons.org/licenses/by/4.0/deed.de", "CC BY 4.0");
const box = (west: number, south: number, east: number, north: number): GeoBox => ({ west, south, east, north });
/** Brandenburg's licence asks for this extra credit when Berlin data is shown. Its service covers the Berlin area. */
export const BERLIN_CREDIT_FOR_BB = "© Geoportal Berlin, dl-de/by-2-0";
const REVIEWED = "2026-12-06: capabilities read, one tile fetched with the Liftr user agent";

export const STATE_IMAGERY: Record<StateId, StateImagery> = {
  NW: {
    id: "NW",
    name: "Nordrhein-Westfalen",
    kind: "xyz",
    template: "https://www.wmts.nrw.de/geobasis/wmts_nw_dop/tiles/nw_dop/EPSG_3857_16/{m}/{x}/{y}",
    zOffset: 5,
    coverage: box(5.6989, 50.2651, 9.6835, 52.5704),
    pngMeansEmpty: true,
    licence: "Datenlizenz Deutschland Zero 2.0 (dl-de/zero-2.0)",
    licenceUrl: "https://www.govdata.de/dl-de/zero-2-0",
    attribution: "Geobasis NRW",
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "none needed (no conditions)",
    enabled: true,
  },
  BY: {
    id: "BY",
    name: "Bayern",
    kind: "xyz",
    template: "https://wmtsod1.bayernwolke.de/wmts/by_dop/smerc/{z}/{x}/{y}",
    coverage: box(8.945, 47.248, 13.909, 50.58),
    fillsOutside: true,
    licence: "Creative Commons Namensnennung 4.0 (CC BY 4.0)",
    licenceUrl: "https://creativecommons.org/licenses/by/4.0/deed.de",
    attribution: `© Datenquellen: Bayerische Vermessungsverwaltung, Europäische Union, enthält Copernicus Sentinel-2 Daten 2018, verarbeitet durch das Bundesamt für Kartographie und Geodäsie (BKG), ${CC_BY}`,
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "service@geodaten.bayern.de",
    enabled: true,
  },
  HE: {
    id: "HE",
    name: "Hessen",
    kind: "wms",
    url: "https://www.gds-srv.hessen.de/cgi-bin/lika-services/ogc-free-images.ows",
    layers: [{ name: "he_dop20_rgb", coverage: box(7.699, 49.376, 10.272, 51.667) }],
    licence: "§ 18 HVGG: Nutzung ohne Einschränkung oder Bedingung",
    licenceUrl: "https://www.gds-srv.hessen.de/cgi-bin/lika-services/ogc-free-images.ows?SERVICE=WMS&REQUEST=GetCapabilities",
    attribution: "Geobasisdaten © Hessische Verwaltung für Bodenmanagement und Geoinformation",
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "none needed (no conditions)",
    enabled: true,
  },
  BW: {
    id: "BW",
    name: "Baden-Württemberg",
    kind: "wms",
    url: "https://owsproxy.lgl-bw.de/owsproxy/ows/WMS_LGL-BW_ATKIS_DOP_20_C",
    layers: [{ name: "IMAGES_DOP_20_RGB", coverage: box(7.494, 47.469, 10.666, 49.805) }],
    licence: "Datenlizenz Deutschland Namensnennung 2.0 (dl-de/by-2-0)",
    licenceUrl: "https://www.govdata.de/dl-de/by-2-0",
    attribution: `LGL-BW (2026), Datenlizenz Deutschland - Namensnennung - Version 2.0, ${link("https://www.lgl-bw.de", "www.lgl-bw.de")}`,
    nativeMaxZoom: 19,
    reviewed: "2026-12-06: the WMS answers GetCapabilities but every GetMap fails (the backend reports the dataset as missing); the WMTS answers HTTP 400 to every GetTile",
    contact: "geodaten@lgl.bwl.de",
    enabled: false,
    disabledReason: "No GetMap or GetTile request worked with the honest user agent on 2026-12-06",
  },
  RP: {
    id: "RP",
    name: "Rheinland-Pfalz",
    kind: "wms",
    url: "https://geo4.service24.rlp.de/wms/rp_dop20.fcgi",
    layers: [{ name: "rp_dop20", coverage: box(6.038, 48.898, 8.618, 51.001) }],
    licence: "Datenlizenz Deutschland Namensnennung 2.0 (dl-de/by-2-0)",
    licenceUrl: "https://www.govdata.de/dl-de/by-2-0",
    attribution: `©GeoBasis-DE / LVermGeoRP (2026), ${DL_BY}, ${link("http://www.lvermgeo.rlp.de", "http://www.lvermgeo.rlp.de")}`,
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "https://lvermgeo.rlp.de/geodaten-geoshop/open-data",
    enabled: true,
  },
  NI: {
    id: "NI",
    name: "Niedersachsen",
    kind: "wms",
    url: "https://opendata.lgln.niedersachsen.de/doorman/noauth/dop_wms",
    layers: [{ name: "ni_dop20", coverage: box(6.506, 51.153, 11.754, 54.148) }],
    licence: "Creative Commons Namensnennung 4.0 (CC BY 4.0)",
    licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
    attribution: `© GeoBasis-DE/LGLN (2026), ${CC_BY}`,
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "geodatendienste@lgln.niedersachsen.de",
    enabled: true,
  },
  HH: {
    id: "HH",
    name: "Hamburg",
    kind: "wms",
    url: "https://geodienste.hamburg.de/wms_dop_zeitreihe_unbelaubt",
    layers: [{ name: "dop_zeitreihe_unbelaubt", coverage: box(9.722, 53.386, 10.35, 53.75) }],
    params: { TIME: "2026" },
    licence: "Datenlizenz Deutschland Namensnennung 2.0 (dl-de/by-2-0)",
    licenceUrl: "https://www.govdata.de/dl-de/by-2-0",
    attribution: `Freie und Hansestadt Hamburg, Landesbetrieb Geoinformation und Vermessung (LGV), ${DL_BY}`,
    nativeMaxZoom: 19,
    reviewed: `${REVIEWED}; TIME=2026 always sent because older vintages of this service carry closed third-party licences`,
    contact: "Fernerkundung@gv.hamburg.de or info@gv.hamburg.de",
    enabled: true,
  },
  SH: {
    id: "SH",
    name: "Schleswig-Holstein",
    kind: "wms",
    url: "https://dienste.gdi-sh.de/WMS_SH_DOP20col_OpenGBD",
    layers: [{ name: "sh_dop20_rgb", coverage: box(7.823, 53.299, 11.416, 55.154) }],
    licence: "Creative Commons Namensnennung 4.0 (CC BY 4.0)",
    licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
    attribution: `© GeoBasis-DE/LVermGeo SH/${CC_BY}`,
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "Geoserver@LVermGeo.landsh.de",
    enabled: true,
  },
  HB: {
    id: "HB",
    name: "Bremen",
    kind: "wms",
    url: "https://geodienste.bremen.de/wms_dop20_2023",
    layers: [
      { name: "DOP20_2023_HB", coverage: box(8.46, 53.006, 9.014, 53.232) },
      { name: "DOP20_2023_BHV", coverage: box(8.479, 53.468, 8.661, 53.613) },
    ],
    licence: "Creative Commons Namensnennung (CC BY)",
    licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
    attribution: "© GeoBasis-DE / Landesamt GeoInformation Bremen (2023), CC BY",
    nativeMaxZoom: 19,
    reviewed: `${REVIEWED}; the research said Bremerhaven has no layer, the live capabilities list DOP20_2023_BHV`,
    contact: "geodatenservice@geo.bremen.de",
    enabled: true,
  },
  BE: {
    id: "BE",
    name: "Berlin",
    kind: "wms",
    url: "https://gdi.berlin.de/services/wms/truedop_2023",
    layers: [{ name: "truedop_2023", coverage: box(13.048, 52.316, 13.767, 52.685) }],
    licence: "Datenlizenz Deutschland Zero 2.0 (dl-de/zero-2.0)",
    licenceUrl: "https://www.govdata.de/dl-de/zero-2-0",
    attribution: "© Geoportal Berlin / True-DOP20 2023",
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "none needed (no conditions)",
    enabled: true,
  },
  BB: {
    id: "BB",
    name: "Brandenburg",
    kind: "wms",
    url: "https://isk.geobasis-bb.de/mapproxy/dop20c/service/wms",
    layers: [{ name: "bebb_dop20c", coverage: box(11.229, 51.306, 14.77, 53.573) }],
    licence: "Datenlizenz Deutschland Namensnennung 2.0 (dl-de/by-2-0)",
    licenceUrl: "https://www.govdata.de/dl-de/by-2-0",
    attribution: `© GeoBasis-DE/LGB, ${DL_BY}, (Daten geändert)`,
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "kundenservice@geobasis-bb.de",
    enabled: true,
  },
  MV: {
    id: "MV",
    name: "Mecklenburg-Vorpommern",
    kind: "wms",
    url: "https://www.geodaten-mv.de/dienste/adv_dop",
    layers: [{ name: "mv_dop", coverage: box(10.339, 53.039, 14.477, 54.821) }],
    licence: "Creative Commons Namensnennung 4.0 (CC BY 4.0)",
    licenceUrl: "https://creativecommons.org/licenses/by/4.0/deed.de",
    attribution: "© GeoBasis-DE/M-V",
    nativeMaxZoom: 19,
    reviewed: `${REVIEWED}; adv_dop only: the dop_wmts service has the access constraint "copyright" and is not used`,
    contact: "geodatenservice@laiv-mv.de (ask which year of last delivery the credit must carry, then add it to the attribution)",
    enabled: true,
  },
  ST: {
    id: "ST",
    name: "Sachsen-Anhalt",
    kind: "wms",
    url: "https://www.geodatenportal.sachsen-anhalt.de/wss/service/ST_LVermGeo_DOP_WMS_OpenData/guest",
    layers: [{ name: "lsa_lvermgeo_dop20_2", coverage: box(10.509, 50.893, 13.323, 53.077) }],
    licence: "Datenlizenz Deutschland Namensnennung 2.0 (dl-de/by-2-0)",
    licenceUrl: "https://www.govdata.de/dl-de/by-2-0",
    attribution: `© GeoBasis-DE / LVermGeo ST (2026), ${DL_BY}`,
    nativeMaxZoom: 19,
    reviewed: "2026-12-06: GetCapabilities and GetMap both answer a generic ServiceException",
    contact: "service@lvermgeo.sachsen-anhalt.de",
    enabled: false,
    disabledReason: "The service answered a generic exception to every request on 2026-12-06",
  },
  SN: {
    id: "SN",
    name: "Sachsen",
    kind: "wms",
    url: "https://geodienste.sachsen.de/wms_geosn_dop-rgb/guest",
    layers: [{ name: "sn_dop_020", coverage: box(11.789, 50.151, 15.087, 51.721) }],
    licence: "Nutzungsbedingungen GeoSN, equal to dl-de/by-2-0",
    licenceUrl: "https://www.landesvermessung.sachsen.de/allgemeine-nutzungsbedingungen-8954.html",
    attribution: `© Landesamt für Geobasisinformation Sachsen (GeoSN), ${DL_BY}`,
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "servicedesk@geosn.sachsen.de",
    enabled: true,
  },
  TH: {
    id: "TH",
    name: "Thüringen",
    kind: "wms",
    url: "https://www.geoproxy.geoportal-th.de/geoproxy/services/DOP",
    layers: [{ name: "th_dop", coverage: box(9.855, 50.154, 12.712, 51.664) }],
    licence: "Creative Commons Namensnennung 4.0 (CC BY 4.0)",
    licenceUrl: "https://creativecommons.org/licenses/by/4.0/deed.de",
    attribution: `© GDI-Th, ${CC_BY}`,
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "Kompetenzzentrum.GDI-Th@tlbg.thueringen.de",
    enabled: true,
  },
  SL: {
    id: "SL",
    name: "Saarland",
    kind: "wms",
    url: "https://geoportal.saarland.de/freewms/dop",
    layers: [{ name: "sl_dop", coverage: box(6.341, 49.083, 7.438, 49.66) }],
    licence: "Datenlizenz Deutschland Namensnennung 2.0 (dl-de/by-2-0)",
    licenceUrl: "https://www.govdata.de/dl-de/by-2-0",
    attribution: `© GeoBasis DE/LVGL-SL (2026), ${DL_BY}`,
    nativeMaxZoom: 19,
    reviewed: REVIEWED,
    contact: "vertrieb@lvgl.saarland.de",
    enabled: true,
  },
};

/** Query parameters of one WMS GetMap request for a tile. `transparent` asks for a PNG whose
 *  empty areas are transparent, so a border tile can be told from a covered one. */
export function wmsParams(
  state: WmsImagery,
  layer: string,
  z: number,
  x: number,
  y: number,
  transparent: boolean,
): Array<[string, string]> {
  const bbox = mercatorBbox(z, x, y)
    .map((v) => v.toFixed(4))
    .join(",");
  return [
    ["SERVICE", "WMS"],
    ["VERSION", "1.3.0"],
    ["REQUEST", "GetMap"],
    ["LAYERS", layer],
    ["STYLES", ""],
    ["CRS", "EPSG:3857"],
    ["BBOX", bbox],
    ["WIDTH", "256"],
    ["HEIGHT", "256"],
    ["FORMAT", transparent ? "image/png" : "image/jpeg"],
    ...(transparent ? ([["TRANSPARENT", "TRUE"]] as Array<[string, string]>) : []),
    ...Object.entries(state.params ?? {}),
  ];
}

/** The layer of a state service that covers a point, or null. */
export function layerAt(state: WmsImagery, lat: number, lng: number): ImageryLayer | null {
  return state.layers.find((l) => lng >= l.coverage.west && lng <= l.coverage.east && lat >= l.coverage.south && lat <= l.coverage.north) ?? null;
}

export function wmsTileUrl(state: WmsImagery, layer: string, z: number, x: number, y: number, transparent: boolean): string {
  const query = wmsParams(state, layer, z, x, y, transparent)
    .map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/%2C/g, ",").replace(/%3A/g, ":").replace(/%2F/g, "/")}`)
    .join("&");
  return `${state.url}?${query}`;
}

export function xyzTileUrl(state: XyzImagery, z: number, x: number, y: number): string {
  const m = String(z - (state.zOffset ?? 0)).padStart(2, "0");
  return state.template.replace("{z}", String(z)).replace("{m}", m).replace("{x}", String(x)).replace("{y}", String(y));
}

/** Where a state serves a tile from, or null when the tile centre is outside its coverage. */
export function stateTileRequest(
  state: StateImagery,
  z: number,
  x: number,
  y: number,
  lat: number,
  lng: number,
  transparent: boolean,
): string | null {
  if (state.kind === "xyz") {
    const c = state.coverage;
    if (lng < c.west || lng > c.east || lat < c.south || lat > c.north) return null;
    return xyzTileUrl(state, z, x, y);
  }
  const layer = layerAt(state, lat, lng);
  return layer ? wmsTileUrl(state, layer.name, z, x, y, transparent) : null;
}

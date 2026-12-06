import { describe, expect, it } from "vitest";
import {
  STATE_IDS,
  STATE_IMAGERY,
  STATE_MIN_Z,
  mercatorBbox,
  satelliteCreditFor,
  stateAt,
  stateTileRequest,
  tileBounds,
  tileCenter,
  tileStatePlan,
  wmsParams,
  wmsTileUrl,
  SATELLITE_CREDIT_EOX,
  type StateId,
  type WmsImagery,
} from "@liftr/shared";

function tileOf(lat: number, lng: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const r = (lat * Math.PI) / 180;
  return {
    x: Math.floor(((lng + 180) / 360) * n),
    y: Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n),
  };
}

const CITIES: Array<[StateId, string, number, number]> = [
  ["BW", "Stuttgart", 48.7758, 9.1829],
  ["BY", "Munich", 48.1374, 11.5755],
  ["BE", "Berlin", 52.5219, 13.4132],
  ["BB", "Potsdam", 52.3906, 13.0645],
  ["HB", "Bremen", 53.0793, 8.8017],
  ["HH", "Hamburg", 53.5511, 9.9937],
  ["HE", "Frankfurt", 50.1109, 8.6821],
  ["MV", "Schwerin", 53.6355, 11.4012],
  ["NI", "Hannover", 52.3759, 9.732],
  ["NW", "Cologne", 50.9375, 6.9603],
  ["RP", "Mainz", 50.0, 8.2711],
  ["SL", "Saarbruecken", 49.2402, 6.9969],
  ["SN", "Dresden", 51.0504, 13.7373],
  ["ST", "Magdeburg", 52.1205, 11.6276],
  ["SH", "Kiel", 54.3233, 10.1228],
  ["TH", "Erfurt", 50.9787, 11.0328],
];

describe("state lookup", () => {
  it("the lookup returns the right state for known points in all 16 states and none outside Germany", () => {
    expect(CITIES.map((c) => c[0]).sort()).toEqual([...STATE_IDS].sort());
    for (const [state, name, lat, lng] of CITIES) expect(stateAt(lat, lng), name).toBe(state);
    const abroad: Array<[string, number, number]> = [
      ["Paris", 48.8566, 2.3522],
      ["Amsterdam", 52.3676, 4.9041],
      ["Prague", 50.0755, 14.4378],
      ["Vienna", 48.2082, 16.3738],
      ["Zurich", 47.3769, 8.5417],
      ["Copenhagen", 55.6761, 12.5683],
      ["Strasbourg", 48.5734, 7.7521],
      ["Salzburg", 47.8095, 13.055],
      ["North Sea", 54.5, 6.0],
      ["Baltic Sea", 54.9, 12.5],
    ];
    for (const [name, lat, lng] of abroad) expect(stateAt(lat, lng), name).toBeNull();
  });

  it("finds Bremerhaven in Bremen and Berlin as a hole inside Brandenburg", () => {
    expect(stateAt(53.5396, 8.58)).toBe("HB");
    expect(stateAt(52.754, 13.236)).toBe("BB");
    expect(stateAt(52.3, 13.63)).toBe("BB");
    expect(stateAt(52.5, 13.4)).toBe("BE");
  });
});

describe("tile plan", () => {
  it("uses no state below zoom 15", () => {
    const t = tileOf(52.3759, 9.732, 14);
    expect(tileStatePlan(14, t.x, t.y)).toEqual({ states: [], border: false });
  });

  it("an interior tile asks its own state only, and is not a border tile", () => {
    const t = tileOf(48.1374, 11.5755, 17);
    expect(tileStatePlan(17, t.x, t.y)).toEqual({ states: ["BY"], border: false });
  });

  it("a tile on a state border lists the neighbour too, and a tile at the edge of Germany is a border tile", () => {
    const hhSh = tileOf(53.6805, 10.0, 17);
    const plan = tileStatePlan(17, hhSh.x, hhSh.y);
    expect(plan.border).toBe(true);
    expect([...plan.states].sort()).toEqual(["HH", "SH"]);
    const edge = tileOf(51.1528, 14.9886, 17);
    expect(tileStatePlan(17, edge.x, edge.y).border).toBe(true);
  });

  it("a tile outside every service coverage has no state to ask", () => {
    const abroad = tileOf(48.8566, 2.3522, 17);
    expect(tileStatePlan(17, abroad.x, abroad.y).states).toEqual([]);
  });
});

describe("WMS tile extent", () => {
  it("the WMS bbox for known z/x/y equals the expected mercator extent", () => {
    const E = 20037508.342789;
    const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 3));
    close(mercatorBbox(0, 0, 0), [-E, -E, E, E]);
    close(mercatorBbox(1, 1, 0), [0, 0, E, E]);
    close(mercatorBbox(1, 0, 1), [-E, -E, 0, 0]);
    close(mercatorBbox(2, 1, 2), [-E / 2, -E / 2, 0, 0]);
    // Hannover z17 69079/43071 from the projection formula, independent of the tile-size shortcut
    const b = tileBounds(17, 69079, 43071);
    const mx = (lon: number) => (lon * E) / 180;
    const my = (lat: number) => 6378137 * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    close(mercatorBbox(17, 69079, 43071), [mx(b.west), my(b.south), mx(b.east), my(b.north)]);
  });

  it("the request carries the tile extent in x,y order, 256 px, and the requested format", () => {
    const hannover = STATE_IMAGERY.NI as WmsImagery;
    const url = new URL(wmsTileUrl(hannover, "ni_dop20", 17, 69079, 43071, false));
    expect(url.origin + url.pathname).toBe("https://opendata.lgln.niedersachsen.de/doorman/noauth/dop_wms");
    const p = url.searchParams;
    expect(p.get("SERVICE")).toBe("WMS");
    expect(p.get("VERSION")).toBe("1.3.0");
    expect(p.get("CRS")).toBe("EPSG:3857");
    expect(p.get("WIDTH")).toBe("256");
    expect(p.get("HEIGHT")).toBe("256");
    expect(p.get("FORMAT")).toBe("image/jpeg");
    expect(p.get("TRANSPARENT")).toBeNull();
    const [minx, miny, maxx, maxy] = p.get("BBOX")!.split(",").map(Number) as [number, number, number, number];
    expect(maxx - minx).toBeCloseTo(40075016.6856 / 2 ** 17, 3);
    expect(maxy - miny).toBeCloseTo(40075016.6856 / 2 ** 17, 3);
    const border = new URL(wmsTileUrl(hannover, "ni_dop20", 17, 69079, 43071, true)).searchParams;
    expect(border.get("FORMAT")).toBe("image/png");
    expect(border.get("TRANSPARENT")).toBe("TRUE");
  });
});

describe("per-state rules", () => {
  it("Hamburg requests carry TIME=2026", () => {
    const hh = STATE_IMAGERY.HH as WmsImagery;
    for (const transparent of [false, true]) {
      expect(wmsParams(hh, "dop_zeitreihe_unbelaubt", 17, 69174, 42361, transparent)).toContainEqual(["TIME", "2026"]);
    }
    const t = tileOf(53.5511, 9.9937, 17);
    const c = tileCenter(17, t.x, t.y);
    expect(new URL(stateTileRequest(hh, 17, t.x, t.y, c.lat, c.lng, false)!).searchParams.get("TIME")).toBe("2026");
  });

  it("Mecklenburg-Vorpommern uses adv_dop", () => {
    const mv = STATE_IMAGERY.MV as WmsImagery;
    expect(mv.url).toBe("https://www.geodaten-mv.de/dienste/adv_dop");
    expect(mv.url).not.toContain("dop_wmts");
    expect(mv.layers.map((l) => l.name)).toEqual(["mv_dop"]);
  });

  it("Bayern is a direct XYZ service without a tile offset, NRW starts its matrices at zoom 5", () => {
    const by = STATE_IMAGERY.BY;
    const nw = STATE_IMAGERY.NW;
    if (by.kind !== "xyz" || nw.kind !== "xyz") throw new Error("expected xyz");
    expect(stateTileRequest(by, 17, 69750, 45487, 48.1374, 11.5755, false)).toBe(
      "https://wmtsod1.bayernwolke.de/wmts/by_dop/smerc/17/69750/45487",
    );
    expect(stateTileRequest(nw, 15, 17017, 10978, 50.94, 6.96, false)).toBe(
      "https://www.wmts.nrw.de/geobasis/wmts_nw_dop/tiles/nw_dop/EPSG_3857_16/10/17017/10978",
    );
  });

  it("Bremen covers the city and Bremerhaven with their own layers, and nothing in between", () => {
    const hb = STATE_IMAGERY.HB as WmsImagery;
    const layerOf = (lat: number, lng: number) => {
      const t = tileOf(lat, lng, 17);
      const url = stateTileRequest(hb, 17, t.x, t.y, lat, lng, false);
      return url ? new URL(url).searchParams.get("LAYERS") : null;
    };
    expect(layerOf(53.0793, 8.8017)).toBe("DOP20_2023_HB");
    expect(layerOf(53.5396, 8.58)).toBe("DOP20_2023_BHV");
    expect(layerOf(53.3, 8.7)).toBeNull();
  });

  it("every provider entry has attribution and a licence note", () => {
    for (const id of STATE_IDS) {
      const e = STATE_IMAGERY[id];
      expect(e.id, id).toBe(id);
      expect(e.attribution.length, id).toBeGreaterThan(5);
      expect(e.licence.length, id).toBeGreaterThan(5);
      expect(e.licenceUrl, id).toMatch(/^https:\/\//);
      expect(e.reviewed, id).toMatch(/^2026-12-06/);
      expect(e.contact.length, id).toBeGreaterThan(3);
      expect(e.nativeMaxZoom, id).toBeGreaterThanOrEqual(18);
      if (!e.enabled) expect(e.disabledReason, id).toBeTruthy();
      expect(e.attribution, id).not.toContain("\u2014");
    }
  });

  it("Bayern shows its mandatory credit line", () => {
    expect(STATE_IMAGERY.BY.attribution).toContain(
      "© Datenquellen: Bayerische Vermessungsverwaltung, Europäische Union, enthält Copernicus Sentinel-2 Daten 2018, verarbeitet durch das Bundesamt für Kartographie und Geodäsie (BKG)",
    );
    expect(STATE_IMAGERY.BB.attribution).toContain("© GeoBasis-DE/LGB, ");
    expect(STATE_IMAGERY.BB.attribution).toContain("(Daten geändert)");
  });
});

describe("map credit", () => {
  const around = (lat: number, lng: number, d = 0.004) => ({ west: lng - d, south: lat - d, east: lng + d, north: lat + d });

  it("shows the state credit with the EOX credit from zoom 15, and EOX alone below or abroad", () => {
    expect(satelliteCreditFor(around(48.1374, 11.5755), 17)).toBe(`${STATE_IMAGERY.BY.attribution}, ${SATELLITE_CREDIT_EOX}`);
    expect(satelliteCreditFor(around(48.1374, 11.5755), STATE_MIN_Z - 1)).toBe(SATELLITE_CREDIT_EOX);
    expect(satelliteCreditFor(around(48.8566, 2.3522), 17)).toBe(SATELLITE_CREDIT_EOX);
  });

  it("names every state in view, so a view across a border shows both credits", () => {
    const credit = satelliteCreditFor(around(53.6805, 10.0, 0.02), 16);
    expect(credit).toContain(STATE_IMAGERY.HH.attribution);
    expect(credit).toContain(STATE_IMAGERY.SH.attribution);
    expect(credit.endsWith(SATELLITE_CREDIT_EOX)).toBe(true);
  });

  it("names a state that is in a corner of the view but not at its centre", () => {
    const credit = satelliteCreditFor({ west: 9.95, south: 53.67, east: 10.05, north: 53.7 }, 15);
    expect(credit).toContain(STATE_IMAGERY.SH.attribution);
    expect(credit).toContain(STATE_IMAGERY.HH.attribution);
  });

  it("adds the Berlin credit that Brandenburg's licence asks for when Berlin is in the view", () => {
    const credit = satelliteCreditFor({ west: 13.0, south: 52.3, east: 13.5, north: 52.6 }, 15);
    expect(credit).toContain(STATE_IMAGERY.BB.attribution);
    expect(credit).toContain("© Geoportal Berlin, dl-de/by-2-0");
    expect(satelliteCreditFor(around(52.3906, 13.0645, 0.003), 17)).not.toContain("Geoportal Berlin");
  });

  it("shows EOX alone where the state service is switched off", () => {
    expect(STATE_IMAGERY.ST.enabled).toBe(false);
    expect(satelliteCreditFor(around(52.1205, 11.6276), 17)).toBe(SATELLITE_CREDIT_EOX);
  });

  it("prints no guessed year for Mecklenburg-Vorpommern", () => {
    expect(STATE_IMAGERY.MV.attribution).toBe("© GeoBasis-DE/M-V");
  });
});

describe("tile plan and switched-off states", () => {
  it("never lists a switched-off state, so it cannot use up an attempt", () => {
    const t = tileOf(52.1205, 11.6276, 17);
    expect(tileStatePlan(17, t.x, t.y).states).toEqual([]);
  });
});

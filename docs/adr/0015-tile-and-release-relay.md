# 0015. Map tiles and the release check go through the Liftr server

**Date:** 2026-12-06
**Status:** Accepted

## Context

Until now the phone or browser loaded map tiles straight from `tile.openstreetmap.org` and Esri, and
the Android app asked `api.github.com` for the latest release. Every one of those providers saw the
IP address of each user's device. The satellite layer also came from Esri, whose terms do not
allow this use without an ArcGIS account (see the research notes in the task record of 2026-12-06).
Liftr is self-hosted: the operator already sees all traffic, so the server is the right single
point to talk to third parties, with one cache and one identity.

## Decision

- **The server relays.** `GET /api/tiles/:provider/:z/:x/:y` (`osm` or `satellite`) and
  `GET /api/app-release` (`packages/server/src/routes/externalProxy.ts`). The device talks only to
  its Liftr server. The providers see the server's IP address and the tile numbers, not the device.
  The APK download itself stays a direct link: the phone fetches it from `github.com`, which
  redirects to `release-assets.githubusercontent.com`.
- **Providers.** `osm`: OpenStreetMap standard tiles. `satellite`: per tile, by position. From zoom 15
  the official open orthophoto service of the state the tile centre lies in (table below), asked as a
  WMS GetMap in EPSG:3857 with the tile's own extent (Bayern and NRW as plain XYZ). Elsewhere, below
  zoom 15, and where a state service is switched off, EOX Sentinel-2 cloudless 2017
  (`s2cloudless-2017_3857`, about 10 m per pixel, stops at zoom 18; Leaflet stretches it for zoom 19).
  The state comes from `packages/shared/src/map/germanyStates.json`: simplified state borders (about
  150 m) built by `scripts/build-german-states.mjs` from BKG VG2500 and checked in; the script is run
  by a maintainer, the download never happens at runtime. The lookup is a bounding box test and an
  even-odd point-in-polygon test, without a dependency.
- **Fallback chain.** A tile is a border tile when its centre, corners or points 1 km around the
  centre lie in another state or outside Germany. A border tile is asked as a transparent PNG; an
  interior tile as JPEG. The answer is blank when it is not an image (a WMS ServiceException), is
  smaller than 1800 bytes, is a PNG without a single opaque pixel (decoded with a small parser in
  `packages/server/src/lib/tileImage.ts`, tiles up to 512 px) or is a 404. A PNG with some transparent
  pixels is also not used, and neither is a border PNG where one exact colour covers 25 percent or
  more of the pixels (a service that fills ground it does not cover with an opaque colour): the
  neighbour is asked next. The order is the state of the centre, the other enabled states near the
  tile (three services at most), then EOX. Only a complete tile is stored from a state.
  Bayern cannot be asked for a transparent PNG and paints ground outside Bayern white (measured on
  2026-12-06 at Neu-Ulm: the tile whose centre is in Bayern is 70 KB with a white half, a tile fully
  in Baden-Württemberg is a 334 byte blank). Without a JPEG decoder that cannot be checked, so Bayern
  is not asked for border tiles and EOX or a neighbour answers them.
  Lifetimes: an answer that settled the tile (blank, partly empty, filled, 404, invalid PNG) leaves
  an EOX stand-in that is kept for 24 hours, so a border tile costs one extra request a day and a
  state that fixed or changed its data is asked again soon. A failure keeps the stand-in for 10
  minutes. Only an unreachable service (timeout, network error, 5xx, 429) makes the server skip that
  state for one minute. A bad answer for one tile (exception document, wrong or oversized body)
  affects that tile only, so a single bad response cannot take a state away from everyone. NRW keeps
  its own rule: JPEG is real, any PNG means no coverage.
  Each state service has a cap of 3 requests at once and 120 a minute (`stateLimits`), so one state
  cannot be hammered. When a state's own queue or cap refuses a request, EOX answers that tile
  (stand-in kept 10 minutes) instead of a 503 for the tile. A tile costs one unit of the user's fetch
  budget but can cause up to four upstream requests (three states and EOX). Real state tiles are kept
  at least 7 days like all others, because a WMS renders every tile at the state. State tiles are
  not revalidated; only the OSM tile uses its ETag.
- **Small islands.** The border builder drops rings smaller than 2 km², so Helgoland (about 1 km²)
  has no state ring and its tiles come from EOX. The other Frisian islands stay.
- **Switching a state on or off.** Every entry has `enabled` and, when off, `disabledReason`. To
  enable one: fix the entry in `packages/shared/src/map/stateImagery.ts` (URL, layer) and set
  `enabled: true`; add its host to `ALLOWED_UPSTREAM_HOSTS` in
  `packages/server/src/lib/upstreamFetch.ts`; list the host in the outbound tables of `README.md` and
  `docs/SECURITY.md`; and delete the server's `tile-cache/satellite` folder, because tiles of that
  state are cached as EOX stand-ins for up to 30 days. Baden-Württemberg and Sachsen-Anhalt are off today.
- **Esri is dropped.** Esri's terms do not allow a server relay or cache, and the previous direct
  use was outside its written terms. The Esri place-name overlay is gone too.
- **Token.** `GET /api/tiles/token` (normal bearer auth) returns `<expiry ms>.<user id>.<signature>`,
  an HMAC-SHA256 over a fixed label, the expiry and the user id, valid for one hour. The key is 32
  random bytes created once in `app_meta` (`tileTokenSecret`), never in git, logs or errors. Image
  tags cannot send headers, so tiles carry the token as `?t=`. The tile route is the only `/api/`
  route outside the bearer gate. It checks the token with a constant-time compare, rejects a
  malformed, expired or tampered token and a token of a deleted user, and keys its rate limit
  (600 per minute) by the user in the token. The token grants map tiles only. Logging out does not
  revoke it: it dies within the hour.
- **Cache.** Tiles are cached on the data volume (`tile-cache/<provider>/<z>/<x>_<y>.tile`, only
  from validated integers), capped at 500 MB (`LIFTR_TILE_CACHE_MB`) with oldest-first eviction.
  Freshness follows upstream `Cache-Control` with a minimum of 7 days. An expired tile is
  revalidated with its ETag (OSM) and served stale when upstream fails. Concurrent requests for one
  tile share one upstream request. At most 6 upstream requests run at once, with a fair queue that gives up after 8 seconds. Uncached fetches have their own budget (120 per minute per user, 300 in all) next to the 600 per minute for cached tiles. The release answer is
  cached in memory for 3 hours with ETag revalidation and served stale on any error, 403 or 429.
- **Upstream rules.** Fixed hosts, https only, redirects refused, 5 s timeout, 200 KB cap (512 KB for the transparent PNG of a border tile; also when
  upstream hides the length), `image/png` or `image/jpeg` only and the first bytes must match,
  `User-Agent: Liftr/<version> (+https://github.com/LetsGaming/liftr; contact: <contact>)` with the
  contact from `LIFTR_OPERATOR_CONTACT` (default: the project URL; control characters and
  non-ASCII text are refused). No cookies, tokens, client addresses or Referer go upstream. No
  prefetch: only the tile a user asked for.
- **Service worker.** It caches no tiles. A cache keyed by a URL with a token would miss every
  hour, and with the token cut from the key it would show one account's map areas to the next
  person on a shared device. The browser HTTP cache (`private, max-age` up to one day) and the
  server cache carry repeat views. The old `osm-tiles`, `esri-satellite-tiles` and
  `esri-labels-tiles` caches are deleted when the new service worker activates and when tiles are
  switched off.
- **Switches stay.** With "map tiles" off the client sends no tile request and no token request;
  with the update check off, no release request. They are per device and shared by every account
  on it.

## Licence and policy statements read on 2026-12-06

- OpenStreetMap, https://operations.osmfoundation.org/policies/tiles/ : "Send a valid HTTP
  User-Agent that clearly identifies your application", "Cache tiles locally according to HTTP
  caching headers (or at least 7 days if your cache cannot read them)", "You must not: Bulk
  download (“scrape”) tiles or offer prefetch features." On proxies: "We generally do not
  recommend putting your own caching proxy in front of tile.openstreetmap.org. If you do, it must:
  Set a clear, contactable User-Agent identifying the organisation/service. Honour server caching
  headers or the minimum 7-day TTL rule above." The policy also says "Hide behind a generic proxy
  User-Agent" and "tunnel all clients behind a single, anonymous identity" are not allowed. Liftr
  answers with a unique, contactable User-Agent per operator. The policy asks a proxy not to strip
  the Referer of web traffic. The server sends none: the Referer of a browser would carry the
  operator's private address. This is the residual risk of the design: OSM may block a server it
  cannot tell apart from a generic proxy. The contact variable exists for that case.
- EOX, capabilities of https://tiles.maps.eox.at/wmts/1.0.0/WMTSCapabilities.xml : layer
  `s2cloudless-2017_3857`: "EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH
  (Contains modified Copernicus Sentinel data 2017) released under Creative Commons Attribution 4.0
  International License." Service level: "Proper attribution is required for any usage." The
  licence page https://cloudless.eox.at/license-non-commercial lists CC BY 4.0 only for the year
  2016 and CC BY-NC-SA 4.0 for 2018 to 2025, and does not list 2017. The layer's own statement
  wins for 2017. If EOX corrects it to non-commercial, a self-hosted personal install is still
  non-commercial use. The 2016 layer `s2cloudless_3857` is the fallback with the same licence.
  No statement on caching was found.
- Geobasis NRW, capabilities of https://www.wmts.nrw.de/geobasis/wmts_nw_dop/1.0.0/WMTSCapabilities.xml :
  `AccessConstraints: NONE`, and in `Fees`: "Jede Nutzung ist ohne Einschränkungen oder
  Bedingungen zulässig", licence "Datenlizenz Deutschland – Zero"
  (https://www.govdata.de/dl-de/zero-2-0). Tile matrix `EPSG_3857_16`, matrix `00` equals XYZ zoom 5,
  path order `{col}/{row}`.
- State orthophotos, read on 2026-12-06 from each service's capabilities document (Fees and
  AccessConstraints), plus one tile fetched per state with the Liftr User-Agent. dl-de/by-2-0
  (https://www.govdata.de/dl-de/by-2-0) allows copying, printing, presenting, changing and passing on,
  including inside products and applications, on condition of the source note and a note when
  data was changed. CC BY 4.0 allows copying and passing on with credit. Neither text names a tile
  relay or cache. This is inferred from the right to copy and pass on, and from the fact that the
  services are published as open data without a key or a stated limit. Written confirmation was
  not asked for anywhere: the contact column says whom to ask. Credits are shown on the map as
  each provider words them (`attribution` in `packages/shared/src/map/stateImagery.ts`).

| State | Licence | What the service says (capabilities, 2026-12-06) | Inferred | Ask |
| --- | --- | --- | --- | --- |
| Baden-Württemberg | dl-de/by-2-0 | "Es gelten die Lizenzbedingungen Datenlizenz Deutschland - Namensnennung - Version 2.0 ... Beispiel für Quellenvermerk: LGL-BW (2024) ..." | Relay and cache. **Off:** WMS GetMap fails (dataset "IMAGES_DOP_20_RGB not found in the datastore"), WMTS GetTile answers HTTP 400 | geodaten@lgl.bwl.de |
| Bayern | CC BY 4.0 | WMTS_Nutzungshinweise.pdf, https://geodaten.bayern.de/odd/m/3/pdf/WMTS_Nutzungshinweise.pdf, read on 2026-12-06 (Stand 27.10.2023): "Der Dienst darf für die kommerzielle und nicht kommerzielle Nutzung verwendet werden. Er kann z. B. in Apps und Internetanwendungen eingebunden werden." Required credit for the aerial layer: "© Datenquellen: Bayerische Vermessungsverwaltung, Europäische Union, enthält Copernicus Sentinel-2 Daten 2018, verarbeitet durch das Bundesamt für Kartographie und Geodäsie (BKG)". Capabilities: "Bei der externen Nutzung des Dienstes ist ein Quellenvermerk anzugeben" | Relay and cache; no availability guarantee. Not asked for border tiles (white fill) | service@geodaten.bayern.de |
| Berlin | dl-de/zero-2.0 | "Für die Nutzung der Daten ist die Datenlizenz Deutschland - Zero - Version 2.0 anzuwenden"; "Es gelten keine Zugriffsbeschränkungen." | Nothing needed | none |
| Brandenburg | dl-de/by-2-0 | "Namensnennung: GeoBasis-DE/LGB, Beispiel: © GeoBasis-DE/LGB, dl-de/by-2-0, (Daten geändert) (Klammer = optional)"; add "© Geoportal Berlin" if Berlin data shows | Relay and cache | kundenservice@geobasis-bb.de |
| Bremen | CC BY | Fees: "Creative Commons Namensnennung (CC-BY), Quellenvermerk: Landesamt GeoInformation Bremen"; "Es gelten keine Zugriffsbeschränkungen" | Version of CC BY (4.0 per the state's terms of 2024-06-09, not in the service); relay and cache. The service has a Bremerhaven layer, which the first research missed | geodatenservice@geo.bremen.de |
| Hamburg | dl-de/by-2-0 | Fees: "Datenlizenz Deutschland Namensnennung 2.0, Quellenvermerk: Freie und Hansestadt Hamburg, Landesbetrieb Geoinformation und Vermessung (LGV)" and, for other vintages, "Andere geschlossene Lizenz ... Maxar". Only TIME=2026 is requested | Relay and cache | Fernerkundung@gv.hamburg.de, info@gv.hamburg.de |
| Hessen | § 18 HVGG | "Jede Nutzung der Geobasisdaten und zugehörigen Metadaten ist ohne Einschränkung oder Bedingung erlaubt"; "Der automatisierte Abruf ... ist kostenfrei (§ 24 HVGG)" | Nothing needed | none |
| Mecklenburg-Vorpommern | CC BY 4.0 | adv_dop: "deutlich sichtbaren Quellenvermerk ... © GeoBasis-DE/M-V <Jahr der letzten Datenlieferung>". The dop_wmts service says "copyright" and is not used | The credit carries no year: the licence asks for the year of the last data delivery, which is not known, so none is printed until LAiV answers; relay and cache | geodatenservice@laiv-mv.de |
| Niedersachsen | CC BY 4.0 | Capabilities of https://opendata.lgln.niedersachsen.de/doorman/noauth/dop_wms (AccessConstraints, read live 2026-12-06): "Es gelten die Lizenzbedingungen Creative Commons Namensnennung - 4.0 International (CC BY 4.0) bzw. cc-by/4.0 mit den dort geforderten Angaben zum Quellenvermerk. Als Rechteinhaber und Bereitsteller ist LGLN, sowie das Jahr des Datenbezugs in Klammern anzugeben" | Relay and cache. Conflict between sources (from the research, not read by me): the metadata record says "keine Bedingungen" and the OSM wiki says dl-de/by-2.0; the live service text is the strictest and is followed | geodatendienste@lgln.niedersachsen.de |
| Nordrhein-Westfalen | dl-de/zero-2.0 | "Jede Nutzung ist ohne Einschränkungen oder Bedingungen zulässig" | Nothing needed | none |
| Rheinland-Pfalz | dl-de/by-2-0 | Fees: "geldleistungsfrei, Datenlizenz Deutschland - Namensnennung - Version 2.0 ... ©GeoBasis-DE / LVermGeoRP (Jahr des Datenbezugs), dl-de/by-2-0, http://www.lvermgeo.rlp.de [Daten bearbeitet]" | Relay and cache; the "[Daten bearbeitet]" part is left out because tiles are not edited | https://lvermgeo.rlp.de/geodaten-geoshop/open-data |
| Saarland | dl-de/by-2-0 | Capabilities: Fees "None", AccessConstraints "noLimitations"; the open-data page of the LVGL lists the DOP as open, dl-de/by-2.0 | Medium confidence: the licence is from the shop page, not the service | vertrieb@lvgl.saarland.de |
| Sachsen | GeoSN terms (equal to dl-de/by-2-0) | Terms page: "eine Erlaubnis zur Nutzung, die eine uneingeschränkte Weiterverwendung der Informationen durch jedermann ermöglicht"; capabilities: Fees "kostenfrei" | Equal to dl-de/by-2-0; relay and cache | servicedesk@geosn.sachsen.de |
| Sachsen-Anhalt | dl-de/by-2-0 | Licence from the LVermGeo open-data page (archived copy). **Off:** GetCapabilities and every GetMap answer a ServiceException "Could not process client request" | Everything: the service could not be read | service@lvermgeo.sachsen-anhalt.de |
| Schleswig-Holstein | CC BY 4.0 | Fees: "Für die Nutzung der Daten ist die Creative Commons (CC BY 4.0) - Namensnennung 4.0 International anzuwenden ... Der Quellenvermerk lautet \"© GeoBasis-DE/LVermGeo SH/CC BY 4.0\"" | Relay and cache; one GDI-DE record says CC BY-SA (conflict, reported by research) | Geoserver@LVermGeo.landsh.de |
| Thüringen | CC BY 4.0 | Fees: "Lizenz: Creative Commons BY 4.0 ... Namensnennung: \"© GDI-Th\""; AccessConstraints "NONE. Es gelten keine Beschränkungen." | Relay and cache | Kompetenzzentrum.GDI-Th@tlbg.thueringen.de |

- BKG, state borders: VG2500 (https://gdz.bkg.bund.de), dl-de/by-2-0, credit
  "© GeoBasis-DE / BKG (2026), dl-de/by-2-0, vereinfacht" (README, SECURITY.md and here).
- GitHub, https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api :
  "All API requests must include a valid `User-Agent` header." Unauthenticated requests carry a
  limit of 60 an hour per IP address (header `X-RateLimit-Limit` on 2026-12-06). One shared server
  cache of 3 hours keeps the server far below it.

## Rejected

- Bring-your-own key (MapTiler, Stadia, Mapbox): a key in the client bundle is readable by anyone,
  and a key on the server brings a signup for every operator. Not needed now. Can be added later as
  one more server-side provider.
- A single service for all of Germany (BKG's paid or restricted layers): the states publish better open imagery.
- Compositing a border tile from two states: a partly empty tile is dropped and the neighbour or EOX answers instead.
- A labels overlay: the Esri reference layer is gone and EOX's overlay licence is unclear.
- Mapbox, Google, Bing, MapTiler, Stadia, BKG paid layers: their terms forbid a relay or a cache.
- Keeping direct tile requests behind the switch: does not remove the IP address from third
  parties, which is the point.
- Caching tiles in the service worker with the token cut from the key: see above.

## Consequences

The server needs outbound https and about 500 MB of disk for the cache by default. A server without
internet shows plain maps. The satellite view changes provider: sharp state imagery from zoom 15 in 14 states, the 10 m overview elsewhere (Baden-Württemberg and Sachsen-Anhalt until their services work). The
operator should set `LIFTR_OPERATOR_CONTACT`.

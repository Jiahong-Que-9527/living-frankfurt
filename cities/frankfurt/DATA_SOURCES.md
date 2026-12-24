# Data sources

Generated 2026-12-24 01:52 UTC by `npm run registry` from the registry files and a running server. Do not edit by hand; edit the registry.

**17 sources investigated.** 14 integrated with no credentials, 3 integrated but waiting for a key, 0 baked into the city, 0 verified but not integrated, 0 restricted by terms or access, 0 unavailable, 0 rejected. At generation time 14 adapters were healthy and 0 were failing.

Classes: *live*, *near-real-time*, *scheduled*, *historical*, *static*, *simulated*. "Age" is how old the newest observation was when we last heard from the source. Full fields (endpoints, limits, licenses, caveats) are in the registry files and in the app under data sources.

## Waiting for a key

| Source | What it adds | To activate |
|---|---|---|
| Birds | JSON | EBIRD_API_KEY |
| AIS Stream | AIS position and static messages over websocket | AISSTREAM_API_KEY (free at aisstream.io) |
| AISHub data exchange | Latest vessel positions JSON | AISHUB_USERNAME (run and share an AIS receiver) |

## Integrated (14)

| Source | Provider | Class | State | Age | Response | License | Known limitations |
|---|---|---|---|---|---|---|---|
| [Air quality at four stations](https://luftdaten.umweltbundesamt.de/en/api) | Umweltbundesamt (UBA) and Hessisches La… | near-real-time | ok | 2 h | reading age 1 to 3 h | DL-DE-BY 2.0, credit Umweltbundesamt (as listed for this in… | Preliminary readings. The index is the agency's own. Version 3 of the interface ends on 2027-02-01; this uses version 4. |
| [Live aircraft positions (adsb.fi, fallback adsb.lol)](https://github.com/adsbfi/opendata) | adsb.fi / adsb.lol | live | ok | 2 s | 90 ms | adsb.fi: personal, non-commercial use, must cite and link a… | PIA, LADD, military, government, police, medical and unowned rotorcraft are withheld. Private aircraft carry a salted id and no registratio… |
| [Earthquakes](https://earthquake.usgs.gov/fdsnws/event/1/) | USGS | live | ok | 6 d | 223 ms | US Government work, public domain | Small events can appear hours later, after review. |
| [Wildlife seen in the last 48 h](https://api.inaturalist.org/v2/docs/) | iNaturalist | near-real-time | ok | 11 h | 0.69 to 1.2 s | per observation, mostly CC BY-NC | People excluded by taxon. Positions rounded to 100 m, obscured ones to 0.1 degree and kept obscured. No observer names; photos only when CC… |
| [Asteroid close approaches](https://ssd-api.jpl.nasa.gov/doc/cad.html) | NASA JPL CNEOS | scheduled | ok | 87 min | 0.36 to 0.64 s | US Government work, public domain | Sizes are a range inferred from brightness. |
| [Moon, planets, meteor showers, eclipses](https://www.imo.net/) | Computed (Meeus; JPL approximate elemen… | scheduled | ok | 0 s | – | own computation | Moon 0.02 degree, planets a few arcminutes; planet magnitudes rough. |
| [Satellites overhead and ISS/Tiangong/Hubble passes](https://celestrak.org/NORAD/documentation/gp-data-formats.php) | CelesTrak + local SGP4 | live | ok | 0 s | 0.46 to 3.8 s | free, credit CelesTrak (as commonly published by the provid… | Basis is estimated. Near-Earth orbits only. Elements refreshed every 6 h (limit 1 per 2 h). Reboosts shift passes by seconds to minutes unt… |
| [Reported delays, cancellations and service alerts](https://gtfs.de/en/realtime/) | gtfs.de, from the transport companies' … | live | ok | 0 s | 222 ms | CC BY-SA 4.0, credit gtfs.de | No vehicle positions. Trip names match only the newest timetable; reports are set aside while ours is being rebuilt. Alerts stay in German,… |
| [Timetable and stations](https://gtfs.de/en/feeds/) | gtfs.de, data from DELFI e.V. | scheduled | ok | 13 min | – | CC BY 4.0, credit gtfs.de and DELFI e.V. | Covers about a month. No shapes or colours in the free files: courses are matched to OpenStreetMap, colours come from OpenStreetMap (U-Bahn… |
| [Trains, trams and buses, worked out from timetable and reported delays](https://gtfs.de/en/feeds/) | gtfs.de / DELFI e.V., on OpenStreetMap … | near-real-time | ok | 0 s | – | Built from CC BY 4.0 (timetable), CC BY-SA 4.0 (realtime) a… | No operator here publishes vehicle positions without a key, so nothing is observed: a vehicle is placed between two stops by the clock alon… |
| [Open Waters AIS](https://openwaters.io/api/ais/) | Open Waters | live | ok | 4 min | 25 ms | Free personal use, beta, no SLA. Volunteer-receiver data CC… | Depends on volunteer receivers near the harbor; one station supplies most positions. Aids to navigation and base stations are dropped. Boat… |
| [River Main: level, flow, water temperature](https://www.pegelonline.wsv.de/webservice/ueberblick) | Wasserstraßen- und Schifffahrtsverwaltu… | live | ok | 2 min | 0.3 s HTTP, reading age… | DL-DE-Zero 2.0 | Raw, unchecked readings. The river is impounded by locks, so its level says less about flow than on a free river. Low and high follow the a… |
| [Official weather warnings](https://brightsky.dev/docs/) | Deutscher Wetterdienst, through Bright … | live | ok | – | 194 ms | DWD open data, CC BY 4.0. Bright Sky is free, no key | Shown at the city's centre, since a warning covers a whole district. |
| [Weather at Frankfurt Airport (DWD station 01420)](https://brightsky.dev/docs/) | Deutscher Wetterdienst, through Bright … | live | ok | 17 min | 0.1 to 0.3 s HTTP, repo… | DWD open data, CC BY 4.0. Bright Sky is free, no key | One station. If it is silent for three hours, Open-Meteo's model (CC BY 4.0) stands in and is marked estimated. No cloud layers. |

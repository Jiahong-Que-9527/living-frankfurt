import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import modelled from '../../../../server/src/adapters/env/weather.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import type { CityEvent } from '../../../../shared/model.ts';

/** Deutscher Wetterdienst (CC BY 4.0), read through Bright Sky, a free JSON interface to DWD's open data. */
const SKY = 'https://api.brightsky.dev', STATION = '01420', CITY_AT = { lat: 50.1109, lon: 8.6821 }, AIRPORT_AT = { lat: 50.0333, lon: 8.5706 };
type Wx = 'clear' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'sleet' | 'thunder';
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined), r = (v: number | undefined, d = 1) => (v === undefined ? undefined : Math.round(v * 10 ** d) / 10 ** d), ms = (kmh: unknown) => (n(kmh) === undefined ? undefined : r((kmh as number) / 3.6));

/** Bright Sky's reading of the station report → what the scene draws. */
export function conditionOf(c: { condition?: string | null; icon?: string | null; cloud_cover?: number | null; visibility?: number | null }): Wx {
  switch (c.condition) { case 'thunderstorm': return 'thunder'; case 'snow': return 'snow'; case 'sleet': case 'hail': return 'sleet'; case 'rain': return 'rain'; case 'fog': return 'fog'; }
  if (c.visibility != null && c.visibility < 1000) return 'fog';
  return (c.cloud_cover ?? 0) >= 60 ? 'cloudy' : 'clear';
}
const WORDS: Record<Wx, string> = { clear: 'Clear', cloudy: 'Cloudy', fog: 'Fog', rain: 'Rain', snow: 'Snow', sleet: 'Sleet', thunder: 'Thunderstorm' };
export function weatherOf(w: any): Record<string, unknown> {
  const wx = conditionOf(w), rain = n(w.precipitation_10) !== undefined ? w.precipitation_10 * 6 : n(w.precipitation_60), cloud = n(w.cloud_cover) === undefined ? undefined : w.cloud_cover / 100, frozen = wx === 'snow';
  return Object.fromEntries(Object.entries({
    tempC: r(n(w.temperature)), dewC: r(n(w.dew_point)), humidity: r(n(w.relative_humidity), 0), windMps: ms(w.wind_speed_10), windDir: r(n(w.wind_direction_10), 0), gustMps: ms(w.wind_gust_speed_10), pressureHpa: r(n(w.pressure_msl)), visibilityM: r(n(w.visibility), 0),
    cloud: r(cloud, 2), precipMmH: r(rain, 2), rainMmH: frozen ? 0 : r(rain, 2), snowMmH: frozen ? r((rain ?? 0) * 10, 2) : 0, text: cloud !== undefined && wx === 'clear' && cloud > 0.25 ? 'Partly cloudy' : WORDS[wx], wx, sources: ['DWD station Frankfurt/Main (airport)'],
  }).filter(([, v]) => v !== undefined));
}

const SEV: Record<string, 0 | 1 | 2 | 3> = { minor: 1, moderate: 1, severe: 2, extreme: 3 };
const EN = (s: string) => { const t = plain(s, 160).replace(/^Official\s+/i, '').toLowerCase(); return t ? t[0].toUpperCase() + t.slice(1) : ''; };
export function warnings(list: any[], place: string): CityEvent[] {
  return list.filter((a) => a?.id != null && a.category !== 'test').map((a) => ({
    id: 'dwd-warnings:' + (a.alert_id ?? a.id), kind: 'weather-alert', source: 'dwd-warnings', title: EN(a.headline_en ?? a.headline_de ?? 'Weather warning'), detail: plain([a.description_en ?? a.description_de, a.instruction_en].filter(Boolean).join(' '), 700),
    place, lat: CITY_AT.lat, lon: CITY_AT.lon, t: ts(a.effective) ?? Date.now(), start: ts(a.onset) ?? ts(a.effective), end: ts(a.expires), severity: SEV[a.severity] ?? 1, basis: 'observed', url: 'https://www.dwd.de/EN/weather/warnings/warnings_node.html', props: { level: a.severity, event: a.event_en },
  } satisfies CityEvent));
}

export default [
  /** The weather in the scene: the DWD station at the airport. Should it fall silent, Open-Meteo's model stands in, marked as an estimate. */
  defineAdapter({
    id: 'weather-now', intervalMs: 10 * 60e3, staleAfterMs: H(1),
    async poll(ctx) {
      let w: any, src: any; try { const d = await ctx.json(`${SKY}/current_weather?dwd_station_id=${STATION}`); w = d.weather; src = d.sources?.[0]; } catch (e) { ctx.log(`DWD: ${(e as Error).message}; using the model`); }
      const t = ts(w?.timestamp); if (!t || n(w.temperature) === undefined || Date.now() - t > H(3)) { ctx.setEntities([]); return modelled.poll!(ctx); }
      const out = weatherOf(w); ctx.env('weather', out, t);
      ctx.setEntities([{ id: 'weather-now:' + STATION, kind: 'sensor', source: 'weather-now', basis: 'observed', label: 'DWD weather station, Frankfurt Airport', lat: src?.lat ?? 50.0259, lon: src?.lon ?? 8.5213, t, props: { readings: readings([['Temperature', out.tempC as number, '°C'], ['Dew point', out.dewC as number, '°C'], ['Wind', n(w.wind_speed_10), 'km/h'], ['Gusts', n(w.wind_gust_speed_10), 'km/h'], ['Pressure', out.pressureHpa as number, 'hPa'], ['Visibility', n(w.visibility) === undefined ? undefined : w.visibility / 1000, 'km'], ['Cloud', n(w.cloud_cover), '%'], ['Rain, last hour', n(w.precipitation_60), 'mm']]) } }]);
    },
  }),
  /** Official warnings for the city, and any for the airport's district that differ. */
  defineAdapter({
    id: 'dwd-warnings', intervalMs: 5 * 60e3, staleAfterMs: H(1),
    async poll(ctx) {
      const seen = new Map<string, CityEvent>(); for (const [p, name] of [[CITY_AT, 'Frankfurt am Main'], [AIRPORT_AT, 'Frankfurt, airport and south']] as const) { const d = await ctx.json(`${SKY}/alerts?lat=${p.lat}&lon=${p.lon}`); if (!Array.isArray(d?.alerts)) throw new Error('no list of warnings'); for (const e of warnings(d.alerts, name)) if (!seen.has(e.id)) seen.set(e.id, e); }
      ctx.setEvents([...seen.values()]);
    },
  }),
];
function H(h: number) { return h * 3600e3; }

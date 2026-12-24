import { defineAdapter } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import type { Entity } from '../../../../shared/model.ts';

/** Hourly air quality from the official stations of HLNUG (Hesse), published by the German Environment Agency (UBA). No key; DL-DE-BY 2.0. */
const API = 'https://luftdaten.umweltbundesamt.de/api/air-data/v4/airquality/json';
const STATIONS: [code: string, name: string, lat: number, lon: number][] = [['DEHE005', 'Höchst', 50.1018, 8.5425], ['DEHE008', 'Ost', 50.1253, 8.7463], ['DEHE041', 'Friedberger Landstraße', 50.1246, 8.6919], ['DEHE135', 'Schwanheim', 50.0755, 8.5763]];
const PART: Record<number, [string, string]> = { 1: ['PM10', 'µg/m³'], 3: ['Ozone', 'µg/m³'], 4: ['Sulphur dioxide', 'µg/m³'], 5: ['Nitrogen dioxide', 'µg/m³'], 9: ['PM2.5', 'µg/m³'] };
/** The agency's own index, 0 to 4. */
export const INDEX = ['very good', 'good', 'moderate', 'poor', 'very poor'];
/** The newest hour of one station: hours are written in Central European Time all year, as "2026-12-23 24:00:00" at midnight. */
export function latest(hours: Record<string, any[]>): { t: number; index?: number; parts: [number, number][] } | undefined {
  const k = Object.keys(hours).sort().pop(); if (!k) return; const [end, index, , ...parts] = hours[k], t = Date.parse(k.replace(' ', 'T') + '+01:00') + 3600e3; void end;
  return Number.isFinite(t) ? { t, index: typeof index === 'number' && index >= 0 ? index : undefined, parts: parts.filter((p: any) => Array.isArray(p) && typeof p[1] === 'number').map((p: any) => [p[0], p[1]]) } : undefined;
}

export default defineAdapter({
  id: 'uba-air', intervalMs: 30 * 60e3, staleAfterMs: 4 * 3600e3,
  async poll(ctx) {
    const now = Date.now(), f = (t: number) => new Date(t + 3600e3).toISOString(), a = f(now - 8 * 3600e3), b = f(now), out: Entity[] = [];
    const span = `date_from=${a.slice(0, 10)}&time_from=${+a.slice(11, 13) + 1}&date_to=${b.slice(0, 10)}&time_to=${+b.slice(11, 13) + 1}`;
    for (const [code, name, lat, lon] of STATIONS) {
      const d = await ctx.json(`${API}?${span}&station=${code}&lang=en`), l = latest(Object.values<any>(d?.data ?? {})[0] ?? {}); if (!l || now - l.t > 8 * 3600e3) continue;
      out.push({ id: 'uba-air:' + code, kind: 'sensor', source: 'uba-air', basis: 'observed', label: `Air quality, ${name}`, lat, lon, t: Math.min(l.t, now), props: { index: l.index === undefined ? undefined : INDEX[l.index], readings: readings(l.parts.filter(([c]) => PART[c]).map(([c, v]) => [PART[c][0], v, PART[c][1]])) } });
    }
    if (!out.length) throw new Error('no station has reported in the last hours'); ctx.setEntities(out);
    const idx = out.map((e) => INDEX.indexOf(String(e.props.index))).filter((i) => i >= 0); if (idx.length) ctx.env('air-quality', { index: Math.max(...idx), text: INDEX[Math.max(...idx)], stations: idx.length }, Math.max(...out.map((e) => e.t)));
  },
});

import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

/** The Main, from the Federal Waterways and Shipping Administration's gauges (PEGELONLINE, no key; DL-DE-Zero 2.0). */
const API = 'https://www.pegelonline.wsv.de/webservices/rest-api/v2', HERE = '66ff3eb4-513b-478b-abd2-2f5126ea66fd'; // Frankfurt Osthafen
const cap = (s: string) => s.toLowerCase().replace(/(^|[\s-])\S/g, (c) => c.toUpperCase());
interface Series { shortname: string; unit: string; currentMeasurement?: { timestamp: string; value: number; stateMnwMhw?: string }; characteristicValues?: { shortname: string; value: number }[] }
interface StationRow { uuid: string; shortname: string; km: number; latitude?: number; longitude?: number; timeseries: Series[] }

export interface River { levelCm: number; flowM3s?: number; /** change over about six hours */ changeCm?: number; tempC?: number; tempAt?: string; meanCm?: number; lowCm?: number; highCm?: number; /** level at which the authority starts to restrict shipping */ markCm?: number; state: 'very low' | 'low' | 'normal' | 'high' | 'flood' }
/** Low and high are against the authority's own long-term marks for the gauge, not our opinion. */
export function stateOf(cm: number, m: { MNW?: number; MW?: number; MHW?: number; M_I?: number; NNW?: number }): River['state'] {
  if (m.M_I !== undefined && cm >= m.M_I) return 'flood'; if (m.MW !== undefined && m.MHW !== undefined && cm > m.MW + (m.MHW - m.MW) * 0.35) return 'high';
  if (m.NNW !== undefined && cm <= m.NNW + 2) return 'very low'; if (m.MNW !== undefined && cm < m.MNW) return 'low'; return 'normal';
}

export default defineAdapter({
  id: 'main-river', intervalMs: 10 * 60e3, staleAfterMs: 90 * 60e3,
  async poll(ctx) {
    const all = await ctx.json<StationRow[]>(`${API}/stations.json?waters=MAIN&includeTimeseries=true&includeCurrentMeasurement=true&includeCharacteristicValues=true`); if (!Array.isArray(all)) throw new Error('no list of gauges');
    const now = Date.now(), val = (s: StationRow | undefined, k: string) => { const m = s?.timeseries.find((x) => x.shortname === k)?.currentMeasurement, t = ts(m?.timestamp); return m && t && now - t < 6 * 3600e3 ? { v: m.value, t } : undefined; };
    const me = all.find((s) => s.uuid === HERE), w = val(me, 'W'); if (!me || !w) throw new Error('the Frankfurt gauge gives no recent level');
    const past = await ctx.json<{ timestamp: string; value: number }[]>(`${API}/stations/${HERE}/W/measurements.json?start=PT7H`).catch(() => []), then = past.find((p) => Math.abs((ts(p.timestamp) ?? 0) - (w.t - 6 * 3600e3)) < 40 * 60e3);
    // water is measured for temperature at only a few places; the nearest one is named with its reading
    const warm = all.filter((s) => val(s, 'WT')).sort((a, b) => Math.abs(a.km - me.km) - Math.abs(b.km - me.km))[0], temp = val(warm, 'WT'), marks = Object.fromEntries((me.timeseries.find((x) => x.shortname === 'W')?.characteristicValues ?? []).map((c) => [c.shortname, c.value])) as Record<string, number>;
    const river: River = { levelCm: w.v, flowM3s: val(me, 'Q')?.v, changeCm: then ? Math.round(w.v - then.value) : undefined, tempC: temp?.v, tempAt: warm ? cap(warm.shortname.split('_')[0]) : undefined, meanCm: marks.MW, lowCm: marks.MNW, highCm: marks.MHW, markCm: marks.M_I, state: stateOf(w.v, marks) };
    ctx.env('river', river, w.t);
    ctx.setEntities(all.filter((s) => s.latitude != null && s.longitude != null && inBounds(s.latitude, s.longitude, 0.04) && val(s, 'W')).map((s): Entity => {
      const l = val(s, 'W')!, mine = s.uuid === HERE; return {
        id: 'main-river:' + s.uuid.slice(0, 8), kind: 'gauge', source: 'main-river', basis: 'observed', label: `Main gauge, ${cap(s.shortname)}`, lat: s.latitude!, lon: s.longitude!, t: l.t,
        props: { readings: readings([['Water level', l.v, 'cm'], ['Flow', val(s, 'Q')?.v, 'm³/s'], ...(mine ? [['Change in 6 h', river.changeCm, 'cm'], [/Frankfurt/.test(river.tempAt ?? '') ? 'Water temperature' : `Water temperature, ${river.tempAt ?? ''}`, river.tempC, '°C'], ['Long-term mean', marks.MW, 'cm']] as [string, number | undefined, string][] : [])]), ...(mine ? { state: river.state } : {}), url: `https://www.pegelonline.wsv.de/gast/stammdaten?pegelnr=${encodeURIComponent((s as any).number ?? '')}` },
      };
    }));
  },
});

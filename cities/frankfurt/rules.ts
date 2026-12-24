import type { Entity } from '../../shared/model.ts';
import { distM } from '../../server/src/core/adapter.ts';
import type { Ctx, Rule } from '../../server/src/intel/engine.ts';
import { CITY } from '../../shared/city.ts';
import type { River } from './adapters/env/river.ts';

/** What Living Frankfurt notices. Every sentence says how it is known: observed, two facts together, or our inference. */
const T = (t: number) => new Date(t).toLocaleTimeString('en-GB', { timeZone: CITY.tz, hour: '2-digit', minute: '2-digit' });
const hourOf = (t: number) => +new Date(t).toLocaleTimeString('en-GB', { timeZone: CITY.tz, hour: '2-digit' }).slice(0, 2);
const MIN = 60e3, H = 3600e3, plural = (n: number, s: string, p = s + 's') => `${n} ${n === 1 ? s : p}`;
const list = (l: string[]) => l.join(', ').replace(/, ([^,]*)$/, ' and $1');
const an = (s: string) => (/^([AEIOU]|8)/.test(s) ? 'An ' : 'A ') + s;
const FRA = CITY.airport!, HERE = { lat: 50.1109, lon: 8.6821 }, AT_FRA = { lat: FRA.lat, lon: FRA.lon }, GAUGE = { lat: 50.105737, lon: 8.714995 };

export interface RunwayUse { arrivalCounts?: Record<string, number>; departureCounts?: Record<string, number>; windowMin?: number }
export interface Config { dir: 'west' | 'east' | 'mixed'; arr: string[]; dep: string[]; nArr: number; nDep: number }
/**
 * Which way Frankfurt Airport is working. In western operation aircraft land on the 25s and leave from 25C and 18; in
 * eastern operation they land on the 07s and leave from 07C, 07R and 18. Runway 18 is used in one direction only, so
 * it says nothing about which. Fewer than three movements on the parallel runways are too few to say anything.
 */
export function runwayConfig(u: RunwayUse | undefined): Config | undefined {
  const a = u?.arrivalCounts ?? {}, d = u?.departureCounts ?? {}, sum = (o: Record<string, number>, re = /./) => Object.entries(o).reduce((s, [k, v]) => s + (re.test(k) ? v : 0), 0);
  const west = sum(a, /^25/) + sum(d, /^25/), east = sum(a, /^07/) + sum(d, /^07/), nArr = sum(a), nDep = sum(d); if (west + east < 3) return;
  const dir = west >= 4 * east ? 'west' : east >= 4 * west ? 'east' : 'mixed', ok = (k: string) => k === '18' || dir === 'mixed' || k.startsWith(dir === 'west' ? '25' : '07');
  // one odd fix is not a runway in use: a runway needs two movements, or a tenth of them
  const use = (o: Record<string, number>, n: number) => Object.entries(o).filter(([k, v]) => ok(k) && k !== '36' && (v >= 2 || v >= n * 0.34)).sort((x, y) => x[0].localeCompare(y[0])).map(([k]) => k);
  return { dir, arr: use(a, nArr).filter((k) => k !== '18'), dep: use(d, nDep), nArr, nDep };
}
export function runwayText(c: Config): string {
  const s = [c.arr.length && `landing on ${list(c.arr)}`, c.dep.length && `departing ${list(c.dep)}`].filter(Boolean).join(' and ');
  return c.dir === 'mixed' ? `Frankfurt Airport (FRA) seems to be changing direction: tracks show ${s}.` : `Frankfurt Airport (FRA) is ${s} (${c.dir}ern operation), judging by tracks.`;
}
/** The night curfew keeps planned flights off the ground from 23:00 to 05:00. */
export const curfew = (t: number) => { const h = hourOf(t); return h >= 23 || h < 5; };

const near = (c: Ctx, m: number) => c.entities('aircraft').filter((a) => distM(a.lat, a.lon, FRA.lat, FRA.lon) < m);
const RARE = /^(A38|B74|A34|MD11|A225|A124|A3ST|A337|C17|C5M|CONC|DC3|JU52|CL44|IL96|AN12|AN22)/;

export const RULES: Rule[] = [
  { id: 'fra-runways', run(c) {
    const cfg = runwayConfig(c.env<RunwayUse>('runways')), low = near(c, 25e3).filter((a) => a.props.runway && a.props.onGround !== true);
    if (cfg && (cfg.arr.length || cfg.dep.length)) c.emit({ id: `fra-rwy:${cfg.dir}:${cfg.arr.join('/')}>${cfg.dep.join('/')}`, kind: 'air', text: runwayText(cfg), certainty: 'inferred', ...AT_FRA, weight: cfg.dir === 'mixed' ? 0.85 : 0.72, evidence: low.slice(0, 8), sources: ['aircraft'] });
    else if (curfew(c.now)) { const up = near(c, 30e3).filter((a) => a.props.onGround !== true && Number(a.alt) < 3000); if (!up.length && c.entities('aircraft').length) c.emit({ id: 'fra-curfew', kind: 'air', text: 'No aircraft is low around Frankfurt Airport. Its night curfew keeps planned flights on the ground from 23:00 to 05:00.', certainty: 'correlation', ...AT_FRA, weight: 0.5, sources: ['aircraft'] }); }
  } },
  { id: 'fra-traffic', run(c) {
    const air = near(c, 60e3).filter((a) => a.props.onGround !== true), b = c.baseline('air', air.length), inbound = near(c, 45e3).filter((a) => /^Landing/.test(String(a.props.phase)));
    if (inbound.length >= 4) c.emit({ id: 'fra-line', kind: 'air', text: `${inbound.length} aircraft are lined up on final approach to Frankfurt.`, certainty: 'inferred', ...AT_FRA, weight: 0.45, evidence: inbound });
    if (b.n > 240 && air.length > b.mean + 2.4 * b.sd && air.length > 25) c.emit({ id: 'fra-busy', kind: 'air', text: `${air.length} aircraft within 60 km of Frankfurt Airport, busier than usual for the past hours.`, certainty: 'observed', ...AT_FRA, weight: 0.5, evidence: air.slice(0, 4) });
    const rare = near(c, 45e3).filter((a) => RARE.test(String(a.props.type ?? '')) && a.props.onGround !== true && Number(a.alt) < 2500).sort((x, y) => Number(x.alt) - Number(y.alt)).slice(0, 2);
    for (const a of rare) { const vr = Number(a.props.vr ?? 0); c.emit({ id: 'big:' + a.id, kind: 'air', text: `${an(String(a.props.typeName ?? a.props.type))}${a.props.airline ? ` of ${a.props.airline}` : ''}${a.props.from && vr < 0 ? ` from ${a.props.from}` : a.props.to && vr > 0 ? ` to ${a.props.to}` : ''} is ${vr < -1 ? 'coming down towards Frankfurt' : vr > 1 ? 'climbing away from Frankfurt' : 'low near Frankfurt'}.`, certainty: 'observed', lat: a.lat, lon: a.lon, weight: 0.58, evidence: [a] }); }
  } },
  { id: 'weather', run(c) {
    const w = c.env('weather'); if (!w) return; const warn = c.events('weather-alert').filter((e) => (!e.start || e.start < c.now) && (!e.end || e.end > c.now)), src = ['weather-now'], gust = Math.round((w.gustMps ?? 0) * 3.6), cfg = runwayConfig(c.env<RunwayUse>('runways')), model = (w.sources ?? []).some((s: string) => /model/.test(s)), how = model ? 'inferred' as const : 'observed' as const;
    if (gust >= 45) c.emit({ id: 'wind', kind: 'weather', text: `Gusts to ${gust} km/h at Frankfurt Airport${cfg && cfg.dir !== 'mixed' ? ` while it works in ${cfg.dir}ern operation` : ''}.${warn.length ? ` The German weather service has a warning in force: ${warn[0].title.replace(/\.$/, '').toLowerCase()}.` : ''}`, certainty: cfg || warn.length ? 'correlation' : how, ...AT_FRA, weight: gust >= 75 ? 0.9 : gust >= 60 ? 0.75 : 0.62, evidence: warn, sources: src });
    if ((w.visibilityM ?? 1e5) < 1500) { const low = near(c, 45e3).filter((a) => /^Landing/.test(String(a.props.phase))); c.emit({ id: 'fog', kind: 'weather', text: `Visibility is down to ${w.visibilityM < 1000 ? `${Math.round(w.visibilityM / 50) * 50} m` : `${(w.visibilityM / 1000).toFixed(1)} km`} at Frankfurt Airport${low.length ? `, with ${plural(low.length, 'aircraft', 'aircraft')} on approach` : ''}.`, certainty: low.length ? 'correlation' : how, ...AT_FRA, weight: 0.8, evidence: low.slice(0, 6), sources: src }); }
    if ((w.snowMmH ?? 0) > 0 || w.wx === 'snow') c.emit({ id: 'snow', kind: 'weather', text: `Snow is falling at Frankfurt Airport, ${Math.round(w.tempC)}°C.`, certainty: how, ...AT_FRA, weight: 0.85, sources: src });
    else if ((w.precipMmH ?? 0) >= 0.5) { const late = c.env('transit')?.late ?? 0; c.emit({ id: 'rain', kind: 'weather', text: `${w.precipMmH >= 7.5 ? 'Heavy rain' : w.precipMmH >= 2.5 ? 'Rain' : 'Light rain'} at Frankfurt Airport, ${Math.round(w.tempC)}°C${w.precipMmH >= 2.5 && late >= 20 ? `, and ${late} trips are running five minutes or more late` : ''}.`, certainty: w.precipMmH >= 2.5 && late >= 20 ? 'correlation' : how, ...HERE, weight: w.precipMmH >= 7.5 ? 0.8 : 0.5, sources: src }); }
    if (w.wx === 'thunder') c.emit({ id: 'thunder', kind: 'weather', text: 'A thunderstorm is over Frankfurt Airport. Handling on the apron usually pauses while lightning is near.', certainty: 'inferred', ...AT_FRA, weight: 0.95, sources: src });
    if (w.tempC <= 0 && w.dewC != null && w.tempC - w.dewC < 2 && !(w.precipMmH > 0)) c.emit({ id: 'frost', kind: 'weather', text: `${Math.round(w.tempC)}°C and damp at the airport: frost is likely, and aircraft may need de-icing.`, certainty: 'inferred', ...AT_FRA, weight: 0.6, sources: src });
    if (w.visibilityM > 40000 && (w.cloud ?? 1) < 0.4) c.emit({ id: 'clear', kind: 'weather', text: `Visibility is ${Math.round(w.visibilityM / 1000)} km: the Taunus hills should stand clear behind the skyline.`, certainty: 'inferred', ...HERE, weight: 0.4, sources: src });
  } },
  { id: 'river', run(c) {
    const r = c.env<River>('river'); if (!r) return; const g = c.entities('gauge').filter((e) => e.id === 'main-river:66ff3eb4'), ch = r.changeCm ?? 0, way = Math.abs(ch) >= 6 ? `, ${ch > 0 ? 'up' : 'down'} ${Math.abs(ch)} cm in six hours` : '', level = `${Math.round(r.levelCm)} cm`;
    const ships = c.entities('vessel').filter((v) => (v.speed ?? 0) > 0.7), sail = ships.length ? ` ${plural(ships.length, 'vessel')} under way.` : '';
    if (r.state === 'flood') c.emit({ id: 'main-flood', kind: 'harbor', text: `The Main at Osthafen stands at ${level}${way}, above the first high-water mark of ${r.markCm} cm, where shipping is restricted.`, certainty: 'observed', ...GAUGE, weight: 0.97, evidence: g });
    else if (r.state === 'high') c.emit({ id: 'main-high', kind: 'harbor', text: `The Main is high at Osthafen: ${level}${way}, against a long-term mean of ${r.meanCm} cm.${sail}`, certainty: 'observed', ...GAUGE, weight: 0.75, evidence: [...g, ...ships.slice(0, 5)] });
    else if (r.state === 'low' || r.state === 'very low') c.emit({ id: 'main-low', kind: 'harbor', text: `The Main is ${r.state} at Osthafen: ${level}${way}. The long-term mean is ${r.meanCm} cm.${sail}`, certainty: 'observed', ...GAUGE, weight: 0.6, evidence: [...g, ...ships.slice(0, 5)] });
    else c.emit({ id: 'main-level', kind: 'harbor', text: `The Main at Osthafen stands at ${level}${way || ', steady over six hours'}${r.flowM3s ? `, carrying ${Math.round(r.flowM3s)} m³ a second` : ''}.${sail}`, certainty: 'observed', ...GAUGE, weight: way ? 0.55 : 0.46, evidence: [...g, ...ships.slice(0, 5)] });
    for (const v of ships) if (Number(v.props.length ?? 0) >= 80 && !c.seenBefore('ship:' + v.id, 5 * H)) c.emit({ id: 'ship:' + v.id, kind: 'harbor', text: `${an(String(v.props.class ?? 'cargo'))} vessel, ${v.label}, ${Math.round(Number(v.props.length))} m long, is moving on the Main.`, certainty: 'observed', lat: v.lat, lon: v.lon, weight: 0.6, evidence: [v], expires: c.now + H });
  } },
  { id: 'transit', run(c) {
    const all = c.entities('subway', 'lightrail', 'commuter', 'bus').filter((e) => e.source === 'transit-vehicles' && c.now - e.t < 2 * MIN); if (all.length < 5) return; const live = all.filter((e) => e.basis === 'estimated'), late = live.filter((e) => Number(e.props.delay) >= 5), n = (k: string) => all.filter((e) => e.kind === k).length, news = c.env('transit');
    const kinds = [n('subway') && plural(n('subway'), 'U-Bahn train'), n('lightrail') && plural(n('lightrail'), 'tram'), n('bus') && plural(n('bus'), 'bus', 'buses'), n('commuter') && plural(n('commuter'), 'S-Bahn or other train', 'S-Bahn and other trains')].filter(Boolean) as string[];
    c.emit({ id: 'net', kind: 'transit', text: `${list(kinds)} should be out now, by timetable and reported delays${live.length >= 10 ? `; ${live.length - late.length} of the ${live.length} with a live report are less than five minutes late` : ''}.`, certainty: 'inferred', ...HERE, weight: 0.52, evidence: live.slice(0, 3), sources: ['transit-timetable', 'transit-realtime'] });
    // a line in trouble: several of its vehicles late at once
    const by = new Map<string, Entity[]>(); for (const e of live) by.set(e.label, [...(by.get(e.label) ?? []), e]);
    const bad = [...by].map(([k, l]) => ({ k, l, d: l.map((e) => Number(e.props.delay) || 0).sort((x, y) => x - y)[l.length >> 1] })).filter((x) => x.l.length >= 3 && x.d >= 5).sort((x, y) => y.d - x.d).slice(0, 2);
    for (const { k, l, d } of bad) c.emit({ id: 'late:' + k, kind: 'transit', text: `${k} is running about ${d} minutes late, on the reports of ${l.length} vehicles.`, certainty: 'observed', lat: l[0].lat, lon: l[0].lon, weight: Math.min(0.9, 0.6 + d * 0.015), evidence: l });
    if (news?.cancelled >= 8) { const b = c.baseline('cancelled', news.cancelled); c.emit({ id: 'cancelled', kind: 'transit', text: `${news.cancelled} trips here are reported cancelled${b.n > 120 && news.cancelled > b.mean + 2 * b.sd ? ', more than in the past hours' : ''}.`, certainty: 'observed', ...HERE, weight: 0.6, sources: ['transit-realtime'] }); }
  } },
  { id: 'air-quality', run(c) {
    const a = c.env('air-quality'); if (!a) return; const s = c.entities('sensor').filter((e) => e.source === 'uba-air'), worst = s.filter((e) => e.props.index === a.text);
    if (a.index >= 2) c.emit({ id: 'air-poor', kind: 'nature', text: `Air quality is ${a.text} at ${list(worst.map((e) => e.label.replace('Air quality, ', '')))}, by the official index.`, certainty: 'observed', lat: worst[0]?.lat, lon: worst[0]?.lon, weight: a.index >= 3 ? 0.8 : 0.55, evidence: worst });
    else if (s.length >= 3) c.emit({ id: 'air-fine', kind: 'nature', text: `Air quality is ${a.text === 'good' ? 'good or better' : a.text} at all ${s.length} official stations in the city.`, certainty: 'observed', ...HERE, weight: 0.36, evidence: s });
  } },
  { id: 'sky', run(c) {
    const w = c.env('weather'), clear = (w?.cloud ?? 1) < 0.5;
    for (const e of c.events('satellite-pass')) if (e.start && e.start - c.now < 25 * MIN && (e.end ?? e.start) > c.now && /ISS|space station/i.test(e.title) && !/unseen|not visible|daylight/i.test(e.title)) c.emit({ id: 'iss:' + e.id, kind: 'sky', text: `${e.title.replace(/\.$/, '')}${/\d:\d\d/.test(e.title) ? '' : ` at ${T(e.start)}`}. ${clear ? 'The sky is clear enough to see it' : 'Cloud may hide it'}.`, certainty: 'inferred', ...HERE, weight: 0.75, evidence: [e], sources: ['weather-now'] });
    const q = c.events('earthquake').find((e) => c.now - e.t < 24 * H && e.lat != null && distM(e.lat, e.lon!, HERE.lat, HERE.lon) < 150e3); if (q) c.emit({ id: 'quake:' + q.id, kind: 'earth', text: q.title, certainty: 'observed', lat: q.lat, lon: q.lon, t: q.t, weight: 0.8, evidence: [q] });
  } },
];

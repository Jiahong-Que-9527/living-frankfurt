import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Entity } from '../../../shared/model.ts';
import { toLat, toLon, toX } from '../../../shared/geo.ts';
import { localTime } from '../../../server/src/core/adapter.ts';
import { curfew, RULES, runwayConfig, runwayText } from '../rules.ts';
import { INDEX, latest } from '../adapters/env/air.ts';
import { stateOf } from '../adapters/env/river.ts';
import { conditionOf, warnings, weatherOf } from '../adapters/env/weather.ts';
import { apply, ease, findStations, Network, shortName, smooth } from '../adapters/transit/_network.ts';
import { readNews } from '../adapters/transit/_rt.ts';
import { routeOf, type Timetable } from '../adapters/transit/_timetable.ts';
import { alertEvents, entityOf, timing } from '../adapters/transit/vehicles.ts';

// a small protobuf writer, enough to make a realtime file by hand
const v = (n: number): number[] => { let b = BigInt.asUintN(64, BigInt(n)); const o: number[] = []; do { const x = Number(b & 127n); b >>= 7n; o.push(b ? x | 128 : x); } while (b); return o; };
const i = (f: number, n: number) => [...v(f << 3), ...v(n)], m = (f: number, b: number[]) => [...v((f << 3) | 2), ...v(b.length), ...b], s = (f: number, t: string) => m(f, [...Buffer.from(t)]);

/** Three stops a kilometre apart on one U-Bahn line, running every day of a week. */
const AT = localTime('2026-12-24T12:00:00')!;
const table = (): Timetable => ({
  v: 1, built: AT, from: '20261221', until: '20261227',
  stops: [0, 1000, 2000].map((x, k) => [['Frankfurt (Main) Eins', 'F Zwei', 'F Drei'][k], toLat(0), toLon(x)]),
  routes: [{ key: 'U4', ref: 'U4', mode: 'U', agency: 'traffiQ' }], patterns: [[0, [0, 1, 2], 'F Drei']], profiles: [[0, 0, 120, 120, 240, 240]], services: [[0, 1, 2, 3, 4, 5, 6]], trips: [['t1', 0, 12 * 3600, 0, 0, 5]],
});

describe.skipIf((process.env.CITY ?? 'boston') !== 'frankfurt')('Frankfurt, live', () => {
  describe('runway use at the airport', () => {
    it('reads western operation from the 25s, with 18 for departures', () => {
      const c = runwayConfig({ arrivalCounts: { '25L': 5, '25R': 3 }, departureCounts: { '18': 4, '25C': 2 } })!;
      expect(c).toMatchObject({ dir: 'west', arr: ['25L', '25R'], dep: ['18', '25C'] });
      expect(runwayText(c)).toBe('Frankfurt Airport (FRA) is landing on 25L and 25R and departing 18 and 25C (western operation), judging by tracks.');
    });
    it('reads eastern operation from the 07s', () => expect(runwayConfig({ arrivalCounts: { '07L': 4, '07R': 4 }, departureCounts: { '07C': 3, '18': 2 } })).toMatchObject({ dir: 'east', arr: ['07L', '07R'], dep: ['07C', '18'] }));
    it('says nothing from too few movements, or from 18 alone', () => { for (const u of [undefined, {}, { arrivalCounts: { '25L': 2 } }, { departureCounts: { '18': 9 } }]) expect(runwayConfig(u)).toBeUndefined(); });
    it('calls a change of direction a change, and does not let one odd fix name a runway', () => {
      expect(runwayConfig({ arrivalCounts: { '25L': 3, '07R': 3 } })!.dir).toBe('mixed');
      expect(runwayConfig({ arrivalCounts: { '25L': 6, '25R': 5, '25C': 1, '07L': 1 } })!.arr).toEqual(['25L', '25R']);
    });
    it('knows the night curfew by local time', () => { expect(curfew(localTime('2026-12-24T23:30:00')!)).toBe(true); expect(curfew(localTime('2026-12-24T04:59:00')!)).toBe(true); expect(curfew(localTime('2026-12-24T05:00:00')!)).toBe(false); });
    it('marks the runway line as inferred', () => {
      const out: any[] = [], c: any = { now: AT, env: (k: string) => (k === 'runways' ? { arrivalCounts: { '25L': 5 } } : undefined), entities: () => [], events: () => [], emit: (o: any) => out.push(o) };
      RULES.find((r) => r.id === 'fra-runways')!.run(c); expect(out).toHaveLength(1); expect(out[0].certainty).toBe('inferred');
    });
  });

  describe('the network by the clock', () => {
    const net = () => new Network(table(), { colors: { U4: '#F172AC' }, hops: {} }), x = (l: { lon: number }[]) => Math.round(toX(l[0].lon));
    it('stands at the first stop, runs between stops and is gone after the last', () => {
      const n = net(); expect(n.vehicles(AT - 120e3)).toHaveLength(0); expect(n.vehicles(AT - 20e3)[0]).toMatchObject({ stopped: true, stop: 'Frankfurt (Main) Eins', reported: false });
      const on = n.vehicles(AT + 50e3); expect(on[0].stopped).toBe(false); expect(x(on)).toBeGreaterThan(200); expect(x(on)).toBeLessThan(800); expect(on[0].heading).toBeCloseTo(90, 0);
      expect(n.vehicles(AT + 300e3)).toHaveLength(0);
    });
    it('holds a late vehicle back, and leaves out a cancelled one', () => {
      const n = net(), news = (t: object) => ({ t: AT, alerts: [], trips: new Map([['t1/20261224', { cancelled: false, at: [], ...t }]]) }) as any;
      const late = n.vehicles(AT + 170e3, news({ at: [[5, undefined, 120]] })); expect(late[0]).toMatchObject({ reported: true, delay: 120 }); expect(x(late)).toBeLessThan(x(n.vehicles(AT + 170e3)));
      expect(n.vehicles(AT + 50e3, news({ cancelled: true }))).toHaveLength(0);
    });
    it('lists departures with their delay', () => {
      const n = net(), id = n.stations.find((q) => q.name === 'Zwei')!.id, d = n.departures(id, AT); expect(d).toHaveLength(1); expect(d[0]).toMatchObject({ to: 'F Drei', reported: false, cancelled: false }); expect(Math.abs(d[0].t - AT - 120e3)).toBeLessThan(5e3);
    });
    it('never calls a computed position observed', () => {
      const [q] = net().vehicles(AT + 50e3), e = entityOf(q, AT, '#F172AC'); expect(e.basis).toBe('scheduled'); expect(entityOf({ ...q, reported: true, delay: 300 }, AT, '#F172AC')).toMatchObject({ basis: 'estimated', props: { timing: '5 min late, as reported', service: 'U-Bahn' } });
      expect(timing({ reported: false })).toBe('Timetable only, no live report'); expect(timing({ reported: true, delay: -70 })).toBe('1 min early, as reported');
    });
    it('eases away from rest and never runs backwards', () => { let p = 0; for (let f = 0; f <= 1; f += 0.02) { expect(ease(f)).toBeGreaterThanOrEqual(p); p = ease(f); } expect([ease(-1), ease(2)]).toEqual([0, 1]); });
    it('spreads stops that share a minute, in order', () => { const { a, d } = smooth([0, 0, 0, 0, 60, 60], [0, 300, 900], 15); expect(d[1]).toBeGreaterThan(0); expect(d[1]).toBeLessThan(a[2]); expect(a[1]).toBeLessThan(d[1]); });
    it('carries a delay forward and lets nobody leave before arriving', () => { const p = { a: [0, 100, 200], d: [0, 110, 200] }, r = apply(p, { cancelled: false, at: [[2, 60, 90]] }, 1); expect(r.late).toEqual([60, 90, 90]); r.a.forEach((t, k) => expect(r.d[k]).toBeGreaterThanOrEqual(t)); expect(apply(p, undefined, 0).late).toEqual([]); });
    it('names places as people here do', () => { for (const [a, b] of [['Frankfurt(M)Hauptwache', 'Hauptwache'], ['F Zoo', 'Zoo'], ['Frankfurt (Main) Hbf', 'Hauptbahnhof'], ['Offenbach Marktplatz', 'Offenbach Marktplatz'], ['Frankfurter Berg', 'Frankfurter Berg']]) expect(shortName(a)).toBe(b); });
    it('gives stations plain, unique ids', () => { const ids = findStations(table()).map((q) => q.id); expect(new Set(ids).size).toBe(ids.length); for (const q of ids) expect(q).toMatch(/^[\w-]+$/); });
    it('tells lines apart, and two operators with one number', () => {
      expect(routeOf('nv', 'U4', 1, 'traffiQ')).toMatchObject({ key: 'U4', mode: 'U' }); expect(routeOf('rv', 'S8', 2, 'DB Regio')).toMatchObject({ key: 'S8', mode: 'S' }); expect(routeOf('fv', 'ICE 5', 2, 'DB')).toMatchObject({ mode: 'X' });
      expect(routeOf('nv', '75', 3, 'traffiQ')!.key).not.toBe(routeOf('nv', '75', 3, 'KVG')!.key); expect(routeOf('nv', '1', 3, 'FlixBus')).toBeUndefined();
    });
  });

  describe('the realtime file', () => {
    const trip = (id: string, rel: number, ups: number[]) => m(2, [...s(1, 'e' + id), ...m(3, [...m(1, [...s(1, id), ...s(3, '20261224'), ...i(4, rel)]), ...ups])]);
    const file = Buffer.from([...m(1, [...s(1, '2.0'), ...i(3, 1798110000)]), ...trip('a', 0, [...m(2, [...i(1, 4), ...m(3, i(1, -60))]), ...m(2, [...i(1, 3), ...m(2, i(1, 180))])]), ...trip('b', 3, []), ...trip('zz', 0, []),
      ...m(2, [...s(1, 'al'), ...m(5, [...i(7, 1), ...m(10, [...m(1, [...s(1, 'No service'), ...s(2, 'en')]), ...m(1, [...s(1, 'S8: kein Halt in Frankfurt'), ...s(2, 'de')])])])])]);
    const n = readNews(file, (t) => t !== 'zz');
    it('keeps early running, cancellations and only our trips', () => { expect(n.t).toBe(1798110000e3); expect([...n.trips.keys()]).toEqual(['a/20261224', 'b/20261224']); expect(n.trips.get('a/20261224')!.at).toEqual([[3, 180, undefined], [4, undefined, -60]]); expect(n.trips.get('b/20261224')!.cancelled).toBe(true); });
    it('heads a notice that only says "Information." with its own words', () => { expect(alertEvents([{ ...n.alerts[0], title: 'Information.', text: 'Frankfurt: Aufzug außer Betrieb' }], AT).map((e) => e.title)).toEqual(['Frankfurt: Aufzug außer Betrieb']); });
    it('keeps alerts about this city, in German', () => { expect(alertEvents(n.alerts, AT).map((e) => [e.title, e.severity])).toEqual([['S8: kein Halt in Frankfurt', 2]]); expect(alertEvents([{ ...n.alerts[0], title: 'U3 in Hamburg unterbrochen' }], AT)).toEqual([]); });
    it('refuses a file cut short', () => expect(() => readNews(file.subarray(0, file.length - 5), () => true)).toThrow());
  });

  describe('weather, river and air', () => {
    it('reads a DWD report', () => {
      expect(weatherOf({ temperature: 8.52, wind_speed_10: 36, wind_gust_speed_10: 54, cloud_cover: 88, precipitation_10: 0.5, visibility: 9000, condition: 'rain' })).toMatchObject({ tempC: 8.5, windMps: 10, gustMps: 15, precipMmH: 3, wx: 'rain', text: 'Rain' });
      expect(conditionOf({ condition: 'dry', visibility: 400 })).toBe('fog'); expect(conditionOf({ condition: null, cloud_cover: 10 })).toBe('clear'); expect(weatherOf({ temperature: null, wind_speed_10: null })).not.toHaveProperty('tempC');
    });
    it('reads a DWD warning, and drops a test', () => {
      const w = { id: 7, alert_id: 'x1', category: 'met', severity: 'severe', headline_en: 'Official WARNING of STORM GUSTS', effective: '2026-12-24T10:00:00Z', expires: '2026-12-24T20:00:00Z' }, l = warnings([w, { ...w, id: 8, category: 'test' }], 'Frankfurt');
      expect(l).toHaveLength(1); expect(l[0]).toMatchObject({ id: 'dwd-warnings:x1', title: 'Warning of storm gusts', severity: 2, basis: 'observed' });
    });
    it('judges the river by the authority\'s own marks', () => { const k = { NNW: 135, MNW: 147, MW: 163, MHW: 290, M_I: 300 }; expect([136, 140, 160, 230, 310].map((c) => stateOf(c, k))).toEqual(['very low', 'low', 'normal', 'high', 'flood']); expect(stateOf(155, {})).toBe('normal'); });
    it('reads the newest hour of an air station, midnight written as 24:00', () => {
      const l = latest({ '2026-12-23 22:00:00': ['2026-12-23 23:00:00', 2, 0], '2026-12-23 23:00:00': ['2026-12-23 24:00:00', 1, 0, [9, 3, 0], [5, null, 0]] })!; expect(l.t).toBe(Date.parse('2026-12-23T23:00:00Z')); expect(INDEX[l.index!]).toBe('good'); expect(l.parts).toEqual([[9, 3]]); expect(latest({})).toBeUndefined();
    });
  });

  it('has a rule for each subject, by its own name', () => { const ids = RULES.map((r) => r.id); expect(new Set(ids).size).toBe(ids.length); for (const k of ['fra-runways', 'weather', 'river', 'transit']) expect(ids).toContain(k); });
  it('says nothing, and does not fail, when no source has answered', () => { const out: unknown[] = [], c: any = { now: AT, env: () => undefined, entities: () => [] as Entity[], events: () => [], emit: (o: unknown) => out.push(o), baseline: () => ({ n: 0, mean: 0, sd: 0 }), seenBefore: () => false }; for (const r of RULES) r.run(c); expect(out).toEqual([]); });
});

describe('privacy page', () => {
  const page = readFileSync(new URL('../static/privacy.html', import.meta.url), 'utf8');
  it('loads nothing from anywhere and runs no script', () => { expect(page).not.toMatch(/<script|<img|<iframe|@import|url\(|<link[^>]+href="http/i); });
  it('says nothing about ships, which the site no longer shows', () => { expect(page).not.toMatch(/\bships?\b|vessel/i); });
});

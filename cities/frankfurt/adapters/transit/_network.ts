import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { localTime, localDate, distM } from '../../../../server/src/core/adapter.ts';
import { ROOT, tilesDir } from '../../../../server/src/core/load.ts';
import { toLat, toLon, toX, toZ } from '../../../../shared/geo.ts';
import type { EntityKind } from '../../../../shared/model.ts';
import type { News, TripNews } from './_rt.ts';
import { readTimetable, type Mode, type Timetable, type TRoute } from './_timetable.ts';

/**
 * Where every train, tram and bus should be right now.
 *
 * No operator here publishes vehicle positions without a key. What is open is the timetable and, for many trips, the
 * delay reported at each stop. So a vehicle is placed between its last and next stop by the clock, along the tracks or
 * streets its line uses, with the reported delay applied. That is an estimate ("estimated") when a delay report backs
 * it and a plan ("scheduled") when none does. It is never an observation, and nothing here calls it one.
 */
export const TIMETABLE = () => join(ROOT, process.env.DATA_DIR ?? 'data', 'timetable.json.gz');
interface Lines { colors: Record<string, string>; hops: Record<string, Record<string, number[]>> }
export interface Vehicle { trip: string; date: string; route: TRoute; to: string; stop: string; stopped: boolean; lat: number; lon: number; heading: number; delay?: number; reported: boolean }
export interface Departure { route: TRoute; color: string; to: string; t: number; delay?: number; reported: boolean; cancelled: boolean }
export interface Station { id: string; name: string; lat: number; lon: number; lines: TRoute[]; stops: number[] }

export const KIND: Record<Mode, EntityKind> = { U: 'subway', S: 'commuter', T: 'lightrail', B: 'bus', R: 'commuter', X: 'commuter', M: 'lightrail' };
/** seconds at a platform when the timetable gives arrival and departure as one time */
const DWELL: Record<Mode, number> = { U: 22, S: 30, T: 18, B: 12, R: 45, X: 90, M: 25 };
const DAY = 86400e3;

/** Off from rest, on to a stand: distance covered at a share `f` of the time between two stops. */
export const ease = (f: number) => (f <= 0 ? 0 : f >= 1 ? 1 : f - (Math.sin(2 * Math.PI * f) / (2 * Math.PI)) * 0.7);

/**
 * Arrival and departure at each stop, seconds after the trip's first departure. Timetables are written in whole
 * minutes, so several stops can share one: those are spread over their minute by distance, and time to stand is taken
 * off the end of each run.
 */
export function smooth(profile: number[], dist: number[], dwell: number): { a: number[]; d: number[] } {
  const n = profile.length / 2, a: number[] = [], d: number[] = []; for (let i = 0; i < n; i++) { a.push(profile[i * 2]); d.push(profile[i * 2 + 1]); }
  for (let i = 0; i < n; ) {
    let j = i; while (j + 1 < n && a[j + 1] === d[i] && d[j + 1] === d[i]) j++;
    if (j > i) { const t = d[i], next = j + 1 < n ? Math.min(60, a[j + 1] - t) : 60, len = (j + 1 < n ? dist[j + 1] : dist[j] * 1.0001 + 200) - dist[i] || 1; for (let k = i + 1; k <= j; k++) a[k] = d[k] = t + (next * (dist[k] - dist[i])) / len; }
    i = j + 1;
  }
  for (let i = 1; i < n; i++) if (d[i] - a[i] < 5) a[i] = Math.max(d[i - 1] + (d[i] - d[i - 1]) * 0.6, d[i] - dwell);
  return { a, d };
}
/** Reported delays laid over the plan: each holds until the next stop that reports, and nobody leaves before arriving. */
export function apply(p: { a: number[]; d: number[] }, news: TripNews | undefined, seq0: number): { a: number[]; d: number[]; late: number[] } {
  const n = p.a.length; if (!news?.at.length) return { ...p, late: [] };
  const a: number[] = [], d: number[] = [], late: number[] = [], at = news.at; let k = 0, cur = at[0][1] ?? at[0][2] ?? 0;
  while (k < at.length && at[k][0] < seq0) { cur = at[k][2] ?? at[k][1] ?? cur; k++; }
  for (let i = 0; i < n; i++) {
    const here = k < at.length && at[k][0] === seq0 + i ? at[k++] : undefined, x = here?.[1] ?? (here && i === 0 ? here[2] : undefined) ?? cur; cur = here?.[2] ?? here?.[1] ?? cur;
    a.push(Math.max(p.a[i] + x, i ? d[i - 1] + 5 : -1e9)); d.push(Math.max(p.d[i] + cur, a[i])); late.push(cur);
  }
  return { a, d, late };
}

interface Course { x: Float32Array; z: Float32Array; s: Float32Array; /** distance at each stop, and the point it falls on */ at: number[]; k: number[] }
export class Network {
  private byDay = new Map<string, { t0: number; trips: number[] }>(); private courses = new Map<number, Course>(); private plans = new Map<string, { a: number[]; d: number[] }>();
  private from: number; private index = new Map<string, number>(); stations: Station[] = []; private calls = new Map<number, [pattern: number, i: number][]>(); private ofPattern = new Map<number, number[]>(); private longest: number;
  constructor(public T: Timetable, private L: Lines) {
    this.from = Date.UTC(+T.from.slice(0, 4), +T.from.slice(4, 6) - 1, +T.from.slice(6)) / DAY; T.trips.forEach((t, i) => this.index.set(t[0], i));
    this.longest = Math.max(...T.profiles.map((p) => p[p.length - 1])); this.stations = findStations(T);
    const want = new Set(this.stations.flatMap((s) => s.stops)); T.patterns.forEach(([, st], p) => st.forEach((s, i) => { if (want.has(s) && i < st.length - 1) this.calls.set(s, [...(this.calls.get(s) ?? []), [p, i]]); }));
  }
  has = (trip: string) => this.index.has(trip);
  color(r: TRoute) { return this.L.colors[r.key] ?? (r.mode === 'B' ? '#e0b94a' : '#8d98a3'); }
  /** the trips of one service day, and the moment its clock counts from (noon less twelve hours, so a clock change does not shift it) */
  private day(date: string) {
    let d = this.byDay.get(date); if (d) return d;
    const n = Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6)) / DAY - this.from, on = this.T.services.map((s) => s.includes(n)), trips: number[] = [];
    this.T.trips.forEach((t, i) => { if (on[t[4]]) trips.push(i); }); trips.sort((a, b) => this.T.trips[a][2] - this.T.trips[b][2]);
    d = { t0: localTime(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T12:00:00`)! - DAY / 2, trips }; if (this.byDay.size > 4) this.byDay.clear(); this.byDay.set(date, d); return d;
  }
  private dates(now: number) { return [now - DAY, now].map((t) => localDate(t).replace(/-/g, '')); }
  course(p: number): Course {
    let c = this.courses.get(p); if (c) return c; const [r, st] = this.T.patterns[p], q = this.T.routes[r], own = this.L.hops[`${q.key}|${q.ref}`] ?? {}, S = this.T.stops, x: number[] = [], z: number[] = [], k: number[] = [0];
    st.forEach((s, i) => {
      if (!i) return; const a = S[st[i - 1]], b = S[s], id = `${a[1]},${a[2]}>${b[1]},${b[2]}`; let h = own[id];
      // a line that is new since the map was built borrows the way from any other line of its kind
      if (!h) for (const [k2, v] of Object.entries(this.L.hops)) if (v[id] && (k2[0] === 'B') === (q.mode === 'B')) { h = v[id]; break; }
      if (h) { let px = 0, pz = 0; for (let j = 0; j < h.length; j += 2) { px += h[j]; pz += h[j + 1]; if (!x.length || Math.hypot(px / 10 - x[x.length - 1], pz / 10 - z[z.length - 1]) > 0.5) { x.push(px / 10); z.push(pz / 10); } } }
      else { if (!x.length) { x.push(toX(a[2])); z.push(toZ(a[1])); } x.push(toX(b[2])); z.push(toZ(b[1])); }
      k.push(x.length - 1);
    });
    const s = new Float32Array(x.length); for (let i = 1; i < x.length; i++) s[i] = s[i - 1] + Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]);
    c = { x: Float32Array.from(x), z: Float32Array.from(z), s, at: k.map((i) => s[i]), k }; this.courses.set(p, c); return c;
  }
  private plan(p: number, prof: number) { const key = p + ':' + prof; let v = this.plans.get(key); if (!v) { if (this.plans.size > 6000) this.plans.clear(); this.plans.set(key, (v = smooth(this.T.profiles[prof], this.course(p).at, DWELL[this.T.routes[this.T.patterns[p][0]].mode]))); } return v; }

  /** Every vehicle that should be out at `now`. */
  vehicles(now: number, news?: News): Vehicle[] {
    const out: Vehicle[] = [], S = this.T.stops;
    for (const date of this.dates(now)) {
      const { t0, trips } = this.day(date), sec = (now - t0) / 1000;
      for (const i of trips) {
        const [id, p, start, prof, , seq0] = this.T.trips[i]; if (start > sec + 60) break; if (sec - start > this.longest + 5400) continue;
        const e = this.T.profiles[prof]; if (sec - start > e[e.length - 1] + 5400) continue; const n = news?.trips.get(id + '/' + date); if (n?.cancelled || (!n && sec - start > e[e.length - 1] + 30)) continue;
        const { a, d, late } = apply(this.plan(p, prof), n, seq0), s = sec - start, last = a.length - 1; if (s < d[0] - 45 || s > a[last] + 25) continue;
        let k = 0; while (k < last && s >= d[k]) k++; // k: the stop it is at or heading for
        const c = this.course(p), stopped = k === 0 || s >= a[k], at = stopped ? c.at[k] : c.at[k - 1] + (c.at[k] - c.at[k - 1]) * ease((s - d[k - 1]) / (a[k] - d[k - 1] || 1));
        let j = Math.max(1, c.k[Math.max(0, k - 1)]); while (j < c.s.length - 1 && c.s[j] < at) j++;
        const f = (at - c.s[j - 1]) / (c.s[j] - c.s[j - 1] || 1), x = c.x[j - 1] + (c.x[j] - c.x[j - 1]) * f, z = c.z[j - 1] + (c.z[j] - c.z[j - 1]) * f, [ri, st, to] = this.T.patterns[p];
        out.push({ trip: id, date, route: this.T.routes[ri], to, stop: S[st[k]][0], stopped, lat: toLat(z), lon: toLon(x), heading: (Math.atan2(c.x[j] - c.x[j - 1], -(c.z[j] - c.z[j - 1])) * 57.29578 + 360) % 360, reported: !!n, delay: n ? late[k] : undefined });
      }
    }
    return out;
  }
  /** What leaves one station in the next while. */
  departures(id: string, now: number, news?: News, withinMs = 75 * 60e3): Departure[] {
    const st = this.stations.find((s) => s.id === id); if (!st) return []; const at = new Map<number, number[]>(); for (const s of st.stops) for (const [p, i] of this.calls.get(s) ?? []) at.set(p, [...(at.get(p) ?? []), i]);
    const out: Departure[] = [];
    for (const date of this.dates(now)) { const { t0, trips } = this.day(date), sec = (now - t0) / 1000; for (const i of trips) { const [trip, p, start, prof, , seq0] = this.T.trips[i]; if (start > sec + withinMs / 1000) break; const is = at.get(p); if (!is || sec - start > this.longest + 5400) continue; const n = news?.trips.get(trip + '/' + date), w = apply(this.plan(p, prof), n, seq0); for (const k of is) { const t = t0 + (start + w.d[k]) * 1000; if (t < now - 20e3 || t > now + withinMs) continue; const [ri, , to] = this.T.patterns[p], route = this.T.routes[ri]; out.push({ route, color: this.color(route), to, t, delay: n ? w.late[k] : undefined, reported: !!n, cancelled: !!n?.cancelled }); } } }
    return out.sort((a, b) => a.t - b.t);
  }
}

const FULL: Record<string, string> = { Hbf: 'Hauptbahnhof', 'Hbf (tief)': 'Hauptbahnhof', Süd: 'Südbahnhof', West: 'Westbahnhof', 'Flughafen Regionalbf': 'Flughafen Regionalbahnhof' };
/** "Frankfurt(M)Hauptwache" and "F Hauptwache" are "Hauptwache" to anyone here. */
export const shortName = (s: string) => { const n = s.replace(/^(F(?= )|Frankfurt\s*\((Main|M)\)|Frankfurt am Main|Frankfurt(?=[ -]))[\s-]*(?=\S)/, '').trim(); return FULL[n] ?? n; };
/** U- and S-Bahn stations: platforms of one name, or a stone's throw apart, are one place. */
export function findStations(T: Timetable): Station[] {
  const lines = new Map<number, Set<number>>(); for (const [r, st] of T.patterns) if ('US'.includes(T.routes[r].mode)) for (const s of st) lines.set(s, (lines.get(s) ?? new Set()).add(r));
  const out: (Station & { rs: Set<string> })[] = [];
  for (const [s, rs] of [...lines].sort((a, b) => b[1].size - a[1].size)) {
    const [name, lat, lon] = T.stops[s], nm = shortName(name); let q = out.find((o) => (o.name === nm && distM(o.lat, o.lon, lat, lon) < 450) || distM(o.lat, o.lon, lat, lon) < 90);
    if (!q) out.push((q = { id: '', name: nm, lat, lon, lines: [], stops: [], rs: new Set() })); q.stops.push(s); for (const r of rs) { const x = T.routes[r]; if (!q.rs.has(x.ref)) { q.rs.add(x.ref); q.lines.push(x); } }
  }
  const ids = new Set<string>(); for (const o of out) { let id = o.name.normalize('NFD').replace(/ß/g, 'ss').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 36) || 'station'; while (ids.has(id)) id += 'x'; ids.add(id); o.id = id; o.lines.sort((a, b) => b.mode.localeCompare(a.mode) || a.ref.localeCompare(b.ref, 'de', { numeric: true })); }
  return out.map(({ rs, ...o }) => o);
}

// ---- one network for the feeds in this folder to share
let net: Network | undefined, stamp = 0; let news: News | undefined;
/** Set when gtfs.de has a newer timetable than ours: its trips have new names, so delay reports must wait for ours to be rebuilt. */
let outdated = false;
export const setOutdated = (v: boolean) => { outdated = v; };
export function network(): Network {
  const f = TIMETABLE(); if (!existsSync(f)) { net = undefined; throw new Error('no timetable yet; it is being fetched'); } const m = statSync(f).mtimeMs; if (net && m === stamp) return net;
  const T = readTimetable(f); if (!T) throw new Error('the timetable could not be read'); let L: Lines = { colors: {}, hops: {} };
  for (const p of ['transit.json.gz']) { const g = join(tilesDir(), p); if (existsSync(g)) L = JSON.parse(gunzipSync(readFileSync(g)).toString('utf8')); }
  net = new Network(T, L); stamp = m; news = undefined; return net;
}
export const setNews = (n: News) => { news = n; };
/** The delay reports in hand, unless they are old or belong to another timetable. */
export const currentNews = (now = Date.now()) => (news && !outdated && now - news.t < 6 * 60e3 ? news : undefined);

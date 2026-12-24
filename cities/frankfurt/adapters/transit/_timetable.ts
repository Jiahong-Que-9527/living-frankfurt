/**
 * The local timetable, cut out of the free nationwide GTFS files of gtfs.de (CC BY 4.0, data from DELFI e.V.).
 * The nationwide file is 290 MB and unpacks to 1.5 GB, so it is read as a stream and only trips that call at two or
 * more stops here are kept. The files cover about a month and name their trips anew each week; the realtime feed uses
 * the same names, so the cut is refreshed weekly (see vehicles.ts, which runs this file as a process of its own):
 *
 *   node --import tsx cities/frankfurt/adapters/transit/_timetable.ts <out.json.gz> [folder with nv.zip, rv.zip, fv.zip]
 */
import { createReadStream, createWriteStream, existsSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, closeSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, gunzipSync, gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { csv } from '../../../../server/src/core/adapter.ts';
import { BOUNDS } from '../../../../shared/model.ts';

export type Mode = 'U' | 'S' | 'T' | 'B' | 'R' | 'X' | 'M';
/** key: what the drawn line is called; ref: what riders call it; mode: U-Bahn, S-Bahn, tram, bus, regional, long-distance, people mover */
export interface TRoute { key: string; ref: string; mode: Mode; agency: string }
export interface Timetable {
  v: 1; built: number; /** first and last day covered, YYYYMMDD */ from: string; until: string;
  stops: [name: string, lat: number, lon: number][];
  routes: TRoute[];
  /** route, stops in order, where the whole trip ends (its last stop may lie outside the map) */
  patterns: [route: number, stops: number[], to: string][];
  /** arrival and departure at each stop, seconds after the trip's first departure here */
  profiles: number[][];
  /** the days each service runs, as indexes from `from` */
  services: number[][];
  /** feed trip id, pattern, first departure here (seconds after midnight, may pass 24 h), profile, service, stop_sequence of the first stop here */
  trips: [id: string, pattern: number, start: number, profile: number, service: number, seq0: number][];
}

/** Feeds, and which lines of each are wanted. Coaches that only pass through are left out. */
export const FEEDS = [
  { id: 'nv', url: 'https://download.gtfs.de/germany/nv_free/latest.zip' },
  { id: 'rv', url: 'https://download.gtfs.de/germany/rv_free/latest.zip' },
  { id: 'fv', url: 'https://download.gtfs.de/germany/fv_free/latest.zip' },
];
export function routeOf(feed: string, ref: string, type: number, agency: string): TRoute | undefined {
  if (/flixbus|blablacar/i.test(agency) || !ref) return;
  if (feed === 'fv') return { key: 'rail', ref, mode: 'X', agency };
  if (feed === 'rv') return /^S\d+$/.test(ref) ? { key: ref, ref, mode: 'S', agency } : { key: 'rail', ref, mode: 'R', agency };
  if (type === 1) return { key: ref, ref, mode: 'U', agency };
  if (type === 0) return { key: 'T' + ref, ref, mode: 'T', agency };
  if (type === 7 || type === 12) return { key: 'M', ref: ref.replace(/ Bahn$/, ''), mode: 'M', agency };
  // two operators may both run a "75", so a bus is told apart by whose it is
  return { key: `B${ref}${/traffiq/i.test(agency) ? '' : '/' + agency.replace(/[^A-Za-z0-9]+/g, '').slice(0, 8)}`, ref, mode: 'B', agency };
}

/** A member of a zip file on disk, as a stream (stored or deflated, no zip64). */
export function zipMember(path: string, name: string): Readable | undefined {
  const size = statSync(path).size, fd = openSync(path, 'r'), at = (p: number, n: number) => { const b = Buffer.alloc(n); readSync(fd, b, 0, n, p); return b; };
  try {
    const n = Math.min(size, 65557), tail = at(size - n, n); let e = n - 22; while (e >= 0 && tail.readUInt32LE(e) !== 0x06054b50) e--;
    if (e < 0) throw new Error('not a zip file: ' + path);
    const dir = at(tail.readUInt32LE(e + 16), tail.readUInt32LE(e + 12));
    for (let p = 0; p + 46 <= dir.length && dir.readUInt32LE(p) === 0x02014b50;) {
      const method = dir.readUInt16LE(p + 10), len = dir.readUInt32LE(p + 20), nl = dir.readUInt16LE(p + 28), off = dir.readUInt32LE(p + 42);
      if (dir.toString('utf8', p + 46, p + 46 + nl) === name) {
        const h = at(off, 30), data = off + 30 + h.readUInt16LE(26) + h.readUInt16LE(28), raw = createReadStream(path, { start: data, end: data + len - 1, highWaterMark: 1 << 20 });
        if (method !== 8) return raw;
        const z = createInflateRaw({ chunkSize: 1 << 18 }); raw.on('error', (x) => z.destroy(x)); return raw.pipe(z);
      }
      p += 46 + nl + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
    }
  } finally { closeSync(fd); }
  return undefined;
}
const all = async (s: Readable | undefined) => { const l: Buffer[] = []; if (s) for await (const c of s) l.push(c as Buffer); return Buffer.concat(l).toString('utf8'); };
async function lines(s: Readable | undefined, f: (l: string) => void) {
  if (!s) return; let rest = ''; s.setEncoding('utf8');
  for await (const c of s) { const t = rest + (c as string); let a = 0, b; while ((b = t.indexOf('\n', a)) >= 0) { f(t.charCodeAt(b - 1) === 13 ? t.slice(a, b - 1) : t.slice(a, b)); a = b + 1; } rest = t.slice(a); }
  if (rest) f(rest);
}
const sec = (s: string) => { const a = s.length - 6; return +s.slice(0, a) * 3600 + +s.slice(a + 1, a + 3) * 60 + +s.slice(a + 4); };
const day = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 864e5;

/** How far outside the map a stop still counts, degrees: enough that a vehicle is already moving when it comes in. */
const PAD = 0.03;
export async function build(files: { id: string; path: string }[]): Promise<Timetable> {
  const T: Timetable = { v: 1, built: Date.now(), from: '', until: '', stops: [], routes: [], patterns: [], profiles: [], services: [], trips: [] };
  const index = <V>(list: V[]) => { const m = new Map<string, number>(); return (k: string, v: () => V) => { let i = m.get(k); if (i === undefined) { m.set(k, (i = list.length)); list.push(v()); } return i; }; };
  const stopAt = index(T.stops), routeAt = index(T.routes), patternAt = index(T.patterns), profileAt = index(T.profiles), serviceAt = index(T.services);
  const near = (la: number, lo: number, p: number) => la > BOUNDS.south - p && la < BOUNDS.north + p && lo > BOUNDS.west - p && lo < BOUNDS.east + p;
  // the day range common to every file
  const cal = new Map<string, Record<string, string>[]>(); let from = 1e9, until = 0;
  for (const f of files) { const c = csv(await all(zipMember(f.path, 'calendar.txt'))); cal.set(f.id, c); let a = 1e9, b = 0; for (const r of c) { a = Math.min(a, day(r.start_date)); b = Math.max(b, day(r.end_date)); } if (b) { from = Math.min(from, a); until = until ? Math.min(until, b) : b; } }
  const ymd = (d: number) => new Date(d * 864e5).toISOString().slice(0, 10).replace(/-/g, ''); T.from = ymd(from); T.until = ymd(until);
  for (const f of files) {
    const agency = new Map(csv(await all(zipMember(f.path, 'agency.txt'))).map((r) => [r.agency_id, r.agency_name]));
    const routes = new Map<string, TRoute>(); for (const r of csv(await all(zipMember(f.path, 'routes.txt')))) { const x = routeOf(f.id, r.route_short_name, +r.route_type, agency.get(r.agency_id) ?? ''); if (x) routes.set(r.route_id, x); }
    const stops = new Map<string, [string, number, number]>(), inside = new Set<string>(), names = new Map<string, string>();
    let head: string[] = []; const row = (l: string) => (l.includes('"') ? Object.values(csv(head.join(',') + '\n' + l)[0] ?? {}) : l.split(','));
    let first = true; const col = (n: string) => head.indexOf(n);
    await lines(zipMember(f.path, 'stops.txt'), (l) => { if (first) { head = l.replace(/^\ufeff/, '').split(','); first = false; return; } const c = row(l), id = c[col('stop_id')], la = +c[col('stop_lat')], lo = +c[col('stop_lon')]; names.set(id, c[col('stop_name')]); if (near(la, lo, PAD)) { stops.set(id, [c[col('stop_name')], la, lo]); inside.add(id); } });
    // stop_times comes grouped by trip: hold one trip at a time and keep those that call here twice
    const kept = new Map<string, { seq0: number; st: string[]; a: number[]; d: number[]; to: string }>(); let cur = '', hits = 0, buf: string[] = [];
    first = true; let cT = 0, cA = 0, cD = 0, cS = 0, cQ = 0;
    const flush = () => {
      if (hits > 1) {
        const r = buf.map((l) => l.split(',')).sort((x, y) => +x[cQ] - +y[cQ]); let i = 0, j = r.length - 1; while (!inside.has(r[i][cS])) i++; while (!inside.has(r[j][cS])) j--;
        const s = r.slice(i, j + 1);
        // a trip that leaves the area and comes back would jump; none does so here, and one that did is left out
        if (s.every((x, k) => inside.has(x[cS]) && +x[cQ] === +s[0][cQ] + k)) kept.set(cur, { seq0: +s[0][cQ], st: s.map((x) => x[cS]), a: s.map((x) => sec(x[cA])), d: s.map((x) => sec(x[cD])), to: r[r.length - 1][cS] });
      }
      buf = []; hits = 0;
    };
    await lines(zipMember(f.path, 'stop_times.txt'), (l) => {
      if (first) { head = l.replace(/^\ufeff/, '').split(','); first = false; cT = col('trip_id'); cA = col('arrival_time'); cD = col('departure_time'); cS = col('stop_id'); cQ = col('stop_sequence'); if (cT !== 0) throw new Error('stop_times.txt: trip_id is not the first column'); return; }
      const id = l.slice(0, l.indexOf(',')); if (id !== cur) { if (cur) flush(); cur = id; }
      buf.push(l); let a = 0; for (let k = 0; k < cS; k++) a = l.indexOf(',', a) + 1; const b = l.indexOf(',', a); if (inside.has(l.slice(a, b < 0 ? undefined : b))) hits++;
    });
    if (cur) flush();
    const ex = new Map<string, [number, boolean][]>(); for (const r of csv(await all(zipMember(f.path, 'calendar_dates.txt')))) { const l = ex.get(r.service_id) ?? []; l.push([day(r.date), r.exception_type === '1']); ex.set(r.service_id, l); }
    const base = new Map((cal.get(f.id) ?? []).map((r) => [r.service_id, r])), WD = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const daysOf = (s: string) => { const on = new Set<number>(), r = base.get(s); if (r) for (let d = Math.max(from, day(r.start_date)); d <= Math.min(until, day(r.end_date)); d++) if (r[WD[(d + 4) % 7]] === '1') on.add(d - from); for (const [d, add] of ex.get(s) ?? []) if (d >= from && d <= until) add ? on.add(d - from) : on.delete(d - from); return [...on].sort((x, y) => x - y); };
    first = true;
    await lines(zipMember(f.path, 'trips.txt'), (l) => {
      if (first) { head = l.replace(/^\ufeff/, '').split(','); first = false; return; }
      const c = row(l), id = c[col('trip_id')], k = kept.get(id), r = routes.get(c[col('route_id')]); if (!k || !r) return; const days = daysOf(c[col('service_id')]); if (!days.length) return;
      const st = k.st.map((s) => { const p = stops.get(s)!, la = Math.round(p[1] * 1e5) / 1e5, lo = Math.round(p[2] * 1e5) / 1e5; return stopAt(`${la},${lo}`, () => [p[0], la, lo]); }), t0 = k.d[0], to = names.get(k.to) ?? '', ri = routeAt(r.key + '|' + r.ref + '|' + r.agency, () => r);
      const prof = k.a.flatMap((a, i) => [a - t0, k.d[i] - t0]); prof[0] = 0;
      T.trips.push([id, patternAt(ri + '|' + st.join() + '|' + to, () => [ri, st, to]), t0, profileAt(prof.join(), () => prof), serviceAt(days.join(), () => days), k.seq0]);
    });
  }
  return T;
}
export const readTimetable = (path: string): Timetable | undefined => { try { const t = JSON.parse(gunzipSync(readFileSync(path)).toString('utf8')); return t.v === 1 && t.trips.length ? t : undefined; } catch { return undefined; } };

async function main(out: string, dir?: string) {
  const tmp = dir ?? mkdtempSync(join(dirname(out), 'gtfs-'));
  try {
    const files = FEEDS.map((f) => ({ ...f, path: join(tmp, f.id + '.zip') }));
    for (const f of files) if (!existsSync(f.path)) { const r = await fetch(f.url, { headers: { 'user-agent': process.env.USER_AGENT || 'open-data-client/1.0' }, signal: AbortSignal.timeout(15 * 60e3) }); if (!r.ok || !r.body) throw new Error(`HTTP ${r.status} ${new URL(f.url).host}`); await pipeline(Readable.fromWeb(r.body as any), createWriteStream(f.path)); }
    const t = await build(files); if (t.trips.length < 5000) throw new Error(`only ${t.trips.length} trips; keeping the old timetable`);
    writeFileSync(out + '.part', gzipSync(JSON.stringify(t))); renameSync(out + '.part', out);
    console.log(`timetable ${t.from} to ${t.until}: ${t.trips.length} trips, ${t.patterns.length} patterns, ${t.routes.length} lines, ${t.stops.length} stops`);
  } finally { if (!dir) rmSync(tmp, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2], process.argv[3]).catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });

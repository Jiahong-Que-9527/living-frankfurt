import { spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { setPriority } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineAdapter, plain } from '../../../../server/src/core/adapter.ts';
import { ROOT } from '../../../../server/src/core/load.ts';
import { userAgent } from '../../../../server/src/core/http.ts';
import { inBounds, type CityEvent, type Entity } from '../../../../shared/model.ts';
import { currentNews, KIND, network, setNews, setOutdated, shortName, TIMETABLE, type Vehicle } from './_network.ts';
import { readNews, type Alert } from './_rt.ts';
import { FEEDS } from './_timetable.ts';

const RT = 'https://realtime.gtfs.de/realtime-free.pb', H = 3600e3;
const SERVICE = { U: 'U-Bahn', S: 'S-Bahn', T: 'Tram', B: 'Bus', R: 'Regional train', X: 'Long-distance train', M: 'Airport SkyLine' };
const NAME = { U: '', S: '', T: 'Tram ', B: 'Bus ', R: '', X: '', M: '' }, CARS = { U: 3, S: 4, T: 1, B: 1, R: 5, X: 8, M: 2 };

export function timing(v: Pick<Vehicle, 'reported' | 'delay'>): string {
  if (!v.reported) return 'Timetable only, no live report';
  const m = Math.round((v.delay ?? 0) / 60); return m >= 1 ? `${m} min late, as reported` : m <= -1 ? `${-m} min early, as reported` : 'On time, as reported';
}
export function entityOf(v: Vehicle, now: number, color: string): Entity {
  const r = v.route; return {
    id: `transit-vehicles:${v.trip}/${v.date.slice(4)}`, kind: KIND[r.mode], source: 'transit-vehicles', basis: v.reported ? 'estimated' : 'scheduled', label: NAME[r.mode] + r.ref,
    lat: Math.round(v.lat * 1e6) / 1e6, lon: Math.round(v.lon * 1e6) / 1e6, heading: Math.round(v.heading), t: now, expires: now + 60e3,
    props: { route: r.key, service: SERVICE[r.mode], line: r.ref, color, to: shortName(v.to), stop: shortName(v.stop), status: v.stopped ? 'STOPPED_AT' : 'IN_TRANSIT_TO', timing: timing(v), delay: v.reported ? Math.round((v.delay ?? 0) / 60) : undefined, cars: CARS[r.mode] },
  };
}

/** Alerts about this city: ones for a line in our timetable whose words name the place or the network. The words stay as published, in German. */
export function alertEvents(list: Alert[], now: number): CityEvent[] {
  const out: CityEvent[] = [], seen = new Set<string>();
  for (const a of list) {
    // some publishers head a notice with no more than "Information.": its own words then say what it is
    const text = plain(a.text, 500), head = plain(a.title, 140), title = /^(information(en)?|info|hinweis|meldung)\s*[.:!]?$/i.test(head) ? plain(a.text, 140) : head; if (!title || (a.to && a.to < now) || seen.has(title) || !/Frankfurt|\bRMV\b|traffiQ|\bVGF\b|S-Bahn Rhein-Main|Offenbach \(?a?m? ?Main|Offenbach\(Main\)/.test(title + ' ' + text)) continue; seen.add(title);
    out.push({ id: 'transit-realtime:' + a.id, kind: 'transit-alert', source: 'transit-realtime', title, detail: text || undefined, t: a.from && a.from < now ? a.from : now, start: a.from, end: a.to, severity: a.effect === 1 ? 2 : 1, basis: 'observed', url: /^https:/.test(a.url ?? '') ? a.url : undefined, props: {} });
  }
  return out.slice(0, 40);
}

let building: Promise<void> | undefined;
/** Rebuild the timetable in a process of its own, so half a gigabyte of parsing neither blocks the city nor stays in its memory. */
function rebuild(log: (m: string) => void): Promise<void> {
  return (building ??= new Promise<void>((ok, bad) => {
    const out = TIMETABLE(), dir = dirname(out);
    for (const f of readdirSync(dir)) if (/^gtfs-\w{6}$/.test(f)) rmSync(join(dir, f), { recursive: true, force: true }); // what a stopped run left behind
    const p = spawn(process.execPath, ['--max-old-space-size=420', '--import', 'tsx', fileURLToPath(new URL('./_timetable.ts', import.meta.url)), out], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, USER_AGENT: userAgent() } });
    let said = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { said = (said + d).slice(-600); }); try { setPriority(p.pid!, 15); } catch { /* a courtesy only */ }
    const stop = setTimeout(() => p.kill(), 30 * 60e3); p.on('error', bad); p.on('close', (c) => { clearTimeout(stop); if (c === 0) { log(said.trim()); ok(); } else bad(new Error(`${basename(out)}: ${said.trim().split('\n').pop() || 'stopped'}`)); });
  }).finally(() => { building = undefined; }));
}

export default [
  /** The timetable: checked hourly, rebuilt when gtfs.de publishes a new one (weekly) and before ours runs out. Also places the stations. */
  defineAdapter({
    id: 'transit-timetable', intervalMs: H, staleAfterMs: 30 * H,
    async poll(ctx) {
      const f = TIMETABLE(), have = existsSync(f) ? statSync(f).mtimeMs : 0;
      const r = await fetch(FEEDS[0].url, { method: 'HEAD', headers: { 'user-agent': userAgent() }, signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20e3)]) }).catch(() => undefined), newest = Date.parse(r?.headers.get('last-modified') ?? '') || 0;
      const built = have ? network().T.built : 0, old = newest > built; setOutdated(!!have && old);
      if (!have || old) { await rebuild(ctx.log); setOutdated(false); }
      const net = network(), now = Date.now(), until = Date.UTC(+net.T.until.slice(0, 4), +net.T.until.slice(4, 6) - 1, +net.T.until.slice(6) + 1); if (now > until) throw new Error('the timetable has run out and no newer one is published');
      ctx.setEntities(net.stations.filter((s) => inBounds(s.lat, s.lon)).map((s): Entity => ({
        id: 'station:' + s.id, kind: 'station', source: 'transit-timetable', basis: 'scheduled', label: s.name, lat: s.lat, lon: s.lon, t: net.T.built,
        props: { stopId: s.id, lines: s.lines.map((l) => l.key), names: s.lines.map((l) => l.ref), colors: s.lines.map((l) => net.color(l)), color: s.lines.length === 1 ? net.color(s.lines[0]) : undefined },
      })));
    },
  }),
  /** Delays, cancellations and service alerts, for all of Germany in one file. */
  defineAdapter({
    id: 'transit-realtime', intervalMs: 60e3, staleAfterMs: 6 * 60e3,
    async poll(ctx) {
      const net = network(), n = readNews(await ctx.buffer(RT, { timeoutMs: 30e3, maxBytes: 60e6 }), net.has), now = Date.now();
      if (!n.t) throw new Error('the realtime file has no time'); if (now - n.t > 10 * 60e3) throw new Error(`the realtime file is ${Math.round((now - n.t) / 60e3)} minutes old`);
      setNews(n); ctx.setEvents(alertEvents(n.alerts, now));
      let late = 0, cancelled = 0; for (const t of n.trips.values()) if (t.cancelled) cancelled++; else if ((t.at[t.at.length - 1]?.[1] ?? 0) >= 300) late++;
      ctx.env('transit', { reported: n.trips.size, late, cancelled }, n.t);
    },
  }),
  /** The vehicles themselves, worked out from the two above. */
  defineAdapter({
    id: 'transit-vehicles', intervalMs: 8e3, staleAfterMs: 60e3,
    async poll(ctx) {
      const net = network(), now = Date.now(), news = currentNews(now);
      ctx.setEntities(net.vehicles(now, news).filter((v) => inBounds(v.lat, v.lon)).map((v) => entityOf(v, now, net.color(v.route))));
    },
  }),
];

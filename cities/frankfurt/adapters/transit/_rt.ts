/**
 * Just what this city needs of the nationwide GTFS-realtime file: the delays and cancellations of trips in our own
 * timetable, and service alerts that name a stop or line here. The engine's reader keeps every field as a double, which
 * loses small negative delays (they are 64-bit two's complement), and builds maps for 40,000 trips we do not want.
 */
class Reader {
  i = 0;
  constructor(public b: Buffer, public end = b.length, i = 0) { this.i = i; }
  /** a varint's low 32 bits, signed: right for delays, enums and lengths */
  int(): number { let r = 0, s = 0, x: number; do { if (this.i >= this.end) throw new Error('truncated protobuf'); x = this.b[this.i++]; if (s < 32) r |= (x & 127) << s; s += 7; } while (x & 128); return r | 0; }
  /** a varint as a number, for times */
  num(): number { let r = 0, m = 1, x: number; do { if (this.i >= this.end) throw new Error('truncated protobuf'); x = this.b[this.i++]; r += (x & 127) * m; m *= 128; } while (x & 128); return r; }
  skip(wire: number) { if (wire === 0) this.int(); else if (wire === 1) this.i += 8; else if (wire === 2) { const n = this.int(); this.i += n; } else if (wire === 5) this.i += 4; else throw new Error('bad protobuf wire type ' + wire); if (this.i > this.end) throw new Error('truncated protobuf'); }
  sub(): Reader { const n = this.int(), at = this.i; this.i += n; if (n < 0 || this.i > this.end) throw new Error('truncated protobuf'); return new Reader(this.b, this.i, at); }
  str(): string { const r = this.sub(); return this.b.toString('utf8', r.i, r.end); }
  *fields(): Generator<[no: number, wire: number]> { while (this.i < this.end) { const t = this.int(); yield [t >>> 3, t & 7]; } }
}

/** One trip as reported. `at` holds [stop_sequence, arrival delay, departure delay] in seconds, in order; undefined where not given. */
export interface TripNews { cancelled: boolean; at: [seq: number, arr: number | undefined, dep: number | undefined][] }
export interface Alert { id: string; title: string; text: string; url?: string; from?: number; to?: number; routes: string[]; stops: string[]; effect: number }
export interface News { t: number; /** by trip id and start date, `<id>/<YYYYMMDD>` */ trips: Map<string, TripNews>; alerts: Alert[] }

const event = (r: Reader): number | undefined => { let d: number | undefined; for (const [n, w] of r.fields()) if (n === 1 && w === 0) d = r.int(); else r.skip(w); return d; };
/** the German text of a TranslatedString, else the first */
const words = (r: Reader): string => { let first = '', de = ''; for (const [n, w] of r.fields()) { if (n !== 1) { r.skip(w); continue; } const q = r.sub(); let t = '', l = ''; for (const [k, x] of q.fields()) if (k === 1) t = q.str(); else if (k === 2) l = q.str(); else q.skip(x); first ||= t; if (/^de/i.test(l)) de ||= t; } return de || first; };

export function readNews(b: Buffer, wanted: (trip: string) => boolean): News {
  const out: News = { t: 0, trips: new Map(), alerts: [] }, feed = new Reader(b);
  for (const [n, w] of feed.fields()) {
    if (n === 1 && w === 2) { const h = feed.sub(); for (const [k, x] of h.fields()) if (k === 3) out.t = h.num() * 1000; else h.skip(x); continue; }
    if (n !== 2 || w !== 2) { feed.skip(w); continue; }
    const e = feed.sub(); let id = '';
    for (const [k, x] of e.fields()) {
      if (k === 1) id = e.str();
      else if (k === 3 && x === 2) {
        const u = e.sub(), from = u.i; let trip = '', date = '', rel = 0;
        for (const [f, y] of u.fields()) { if (f !== 1) { u.skip(y); continue; } const d = u.sub(); for (const [g, z] of d.fields()) if (g === 1) trip = d.str(); else if (g === 3) date = d.str(); else if (g === 4) rel = d.int(); else d.skip(z); break; }
        if (!trip || !wanted(trip)) continue;
        const at: TripNews['at'] = []; u.i = from;
        for (const [f, y] of u.fields()) {
          if (f !== 2) { u.skip(y); continue; }
          const s = u.sub(); let seq = -1, arr: number | undefined, dep: number | undefined, sr = 0;
          for (const [g, z] of s.fields()) if (g === 1) seq = s.int(); else if (g === 2) arr = event(s.sub()); else if (g === 3) dep = event(s.sub()); else if (g === 5) sr = s.int(); else s.skip(z);
          if (seq >= 0 && sr === 0 && (arr !== undefined || dep !== undefined)) at.push([seq, arr, dep]);
        }
        out.trips.set(trip + '/' + date, { cancelled: rel === 3, at: at.sort((p, q) => p[0] - q[0]) });
      } else if (k === 5 && x === 2) {
        const a = e.sub(), v: Alert = { id, title: '', text: '', routes: [], stops: [], effect: 0 };
        for (const [f, y] of a.fields()) {
          if (f === 1) { const p = a.sub(); let s: number | undefined, t: number | undefined; for (const [g, z] of p.fields()) if (g === 1) s = p.num() * 1000; else if (g === 2) t = p.num() * 1000; else p.skip(z); v.from ??= s; v.to = t; }
          else if (f === 5) { const q = a.sub(); for (const [g, z] of q.fields()) if (g === 2) v.routes.push(q.str()); else if (g === 5) v.stops.push(q.str()); else q.skip(z); }
          else if (f === 7) v.effect = a.int(); else if (f === 8) v.url = words(a.sub()); else if (f === 10) v.title = words(a.sub()); else if (f === 11) v.text = words(a.sub()); else a.skip(y);
        }
        out.alerts.push(v);
      } else e.skip(x);
    }
  }
  return out;
}

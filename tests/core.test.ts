import { describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { localTime, csv, defineAdapter, distM, ical, plain, redact, ts, xmlAll } from '../server/src/core/adapter.ts';
import { GridIndex } from '../server/src/core/spatial.ts';
import { Store } from '../server/src/core/store.ts';
import { Runner } from '../server/src/core/runtime.ts';
import { Db, fromSource } from '../server/src/core/db.ts';
import { Http } from '../server/src/core/http.ts';
import type { CityEvent, Entity } from '../shared/model.ts';

const ent = (id: string, o: Partial<Entity> = {}): Entity => ({ id, kind: 'bus', source: 's', label: id, lat: 42.35, lon: -71.06, t: 1, basis: 'observed', props: {}, ...o });
const evt = (id: string, o: Partial<CityEvent> = {}): CityEvent => ({ id, kind: '311', source: 's', title: id, t: 1, severity: 0, basis: 'observed', props: {}, ...o });

describe('helpers', () => {
  it('reads epoch seconds', () => {
    expect(ts(1796069521)).toBe(1796069521000); expect(ts('nope')).toBeUndefined();
  });
  it('reads CSV with quotes, commas and newlines', () => expect(csv('a,b\r\n"x, ""y""","1\n2"\n')).toEqual([{ a: 'x, "y"', b: '1\n2' }]));
  it('reads folded iCal', () => { const [e] = ical('BEGIN:VEVENT\r\nSUMMARY:Long\r\n  name\\, yes\r\nDTSTART:20261201T000000Z\r\nEND:VEVENT'); expect(e.summary).toBe('Long name, yes'); expect(e.start).toBe(Date.UTC(2026, 11, 1)); });
  it('strips markup', () => { expect(plain('<b>Hi</b><script>x()</script> &amp; bye')).toBe('Hi & bye'); expect(xmlAll('<a x="1">q</a><a/>', 'a').length).toBe(2); });
  it('redacts personal details but not ordinary words', () => { expect(redact('call 617-555-1234 or a@b.co')).toBe('call [phone] or [email]'); expect(redact('REGATTA on the plate glass')).toBe('REGATTA on the plate glass'); expect(redact('license plate: 4ABC12')).toContain('[plate]'); });
});

describe('spatial index', () => {
  it('matches brute force, including across cell borders and after moves', () => {
    const g = new GridIndex<string>(), pts: [string, number, number][] = []; for (let i = 0; i < 400; i++) { const p: [string, number, number] = ['p' + i, 42.3 + Math.random() * 0.1, -71.1 + Math.random() * 0.1]; pts.push(p); g.put(p[0], 0, 0, p[0]); g.put(p[0], p[1], p[2], p[0]); }
    const want = pts.filter((p) => distM(42.35, -71.05, p[1], p[2]) <= 1500).map((p) => p[0]).sort(); expect(g.near(42.35, -71.05, 1500).map((x) => x.v).sort()).toEqual(want); pts.forEach((p) => g.del(p[0])); expect(g.size).toBe(0);
  });
});

describe('store', () => {
  it('sends new, then only what changed, then deletions', () => {
    const s = new Store(); s.setEntities('s', '', [ent('a'), ent('b')]); expect(s.drain()!.up!.map((e) => e.id)).toEqual(['a', 'b']); s.setEntities('s', '', [ent('a', { lat: 42.36, t: 2 }), ent('b')]); expect(s.drain()!.patch).toEqual([{ id: 'a', lat: 42.36, t: 2 }]); s.setEntities('s', '', [ent('b')]); expect(s.drain()!.del).toEqual(['a']); expect(s.drain()).toBeNull();
  });
  it('signals removed optional fields as null', () => { const s = new Store(); s.setEntities('s', '', [ent('a', { heading: 9 })]); s.drain(); s.setEntities('s', '', [ent('a')]); expect(s.drain()!.patch).toEqual([{ id: 'a', heading: null }]); });
  it('keeps sources and scopes independent', () => { const s = new Store(); s.setEvents('x', '1', [evt('e1')]); s.setEvents('x', '2', [evt('e2')]); s.setEvents('x', '1', []); expect([...s.events.keys()]).toEqual(['e2']); });
  it('refuses impossible coordinates', () => { const s = new Store(); s.setEntities('s', '', [ent('a', { lat: NaN }), ent('b', { lon: 999 })]); expect(s.entities.size).toBe(0); s.putEvent(evt('e', { lat: NaN, lon: 1 })); expect(s.events.get('e')!.lat).toBeUndefined(); });
  it('expires', () => { const s = new Store(); s.putEntity(ent('a', { expires: 10 })); s.sweep(11); expect(s.entities.size).toBe(0); expect(s.entityIndex.size).toBe(0); });
  it('never emits an entity created and dropped within one tick', () => { const s = new Store(); s.setEntities('s', '', [ent('a')]); s.setEntities('s', '', []); expect(s.drain()).toBeNull(); });
});

describe('runtime', () => {
  const env = {} as NodeJS.ProcessEnv;
  it('stays dormant without its key and never exposes other secrets', async () => { const s = new Store(), r = new Runner(defineAdapter({ id: 'k', intervalMs: 1e6, requires: ['K'], async poll() {} }), s, null, env); r.start(); expect(r.health.state).toBe('dormant'); const r2 = new Runner({ id: 'q', intervalMs: 1e6, optional: ['A'], async poll() {} }, s, null, { A: '1', B: '2' } as any); expect(r2.ctx.secret('A')).toBe('1'); expect(r2.ctx.secret('B')).toBeUndefined(); r2.stop(); });
  it('survives failure, backs off, and keeps the last good data', async () => { vi.useFakeTimers(); const s = new Store(); let n = 0; const r = new Runner({ id: 's', intervalMs: 1000, async poll(c) { if (n++) throw new Error('down'); c.setEntities([ent('a')]); } }, s, null, env); const warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); await r.tick(); expect(r.health.state).toBe('ok'); await r.tick(); expect(r.health.state).toBe('stale'); expect(s.entities.size).toBe(1); await r.tick(); expect(r.health.failures).toBe(2); r.stop(); warn.mockRestore(); vi.useRealTimers(); });
  it('a slow daily source retries within minutes, not tomorrow', async () => { const spy = vi.spyOn(globalThis, 'setTimeout'), warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); const r = new Runner({ id: 's', intervalMs: 864e5, async poll() { throw new Error('x'); } }, new Store(), null, env); await r.tick(); expect(Number(spy.mock.calls.at(-1)![1])).toBeLessThan(5 * 60e3); r.stop(); spy.mockRestore(); warn.mockRestore(); });
  it('marks a silently quiet source stale', () => { const r = new Runner({ id: 's', intervalMs: 1000, async poll() {} }, new Store(), null, env); r.health.state = 'ok'; r.health.lastSuccess = Date.now() - 1e6; r.checkStale(); expect(r.health.state).toBe('stale'); });
});

describe('http', () => {
  it('revalidates with ETag and caps response size', async () => {
    let hits = 0; const srv = createServer((q, r) => { hits++; if (q.url === '/big') return void r.end(Buffer.alloc(5000)); if (q.headers['if-none-match'] === '"v"') return void r.writeHead(304).end(); r.setHeader('etag', '"v"'); r.end('{"a":1}'); }); await new Promise<void>((f) => srv.listen(0, f)); const b = `http://localhost:${(srv.address() as any).port}`, h = new Http(new AbortController().signal); expect(await h.json(b + '/')).toEqual({ a: 1 }); expect(await h.json(b + '/')).toEqual({ a: 1 }); expect(hits).toBe(2); await expect(h.buffer(b + '/big', { maxBytes: 100 })).rejects.toThrow(/over 100/); srv.close();
  });
});

describe('history', () => {
  it('knows which stored rows came from a switched-off source', () => {
    expect(fromSource('openwaters:ab12', ['openwaters'])).toBe(true);
    expect(fromSource('ship:openwaters:ab12', ['openwaters'])).toBe(true);
    expect(fromSource('aircraft:ab12', ['openwaters'])).toBe(false);
    expect(fromSource('openwaters:ab12', [])).toBe(false);
  });
  it('records frames of moving things and prunes them', () => { const s = new Store(), d = new Db(':memory:'), t = Date.now(); s.setEntities('s', '', [ent('a', { t }), ent('st', { kind: 'station', t })]); expect(d.writeFrame(s, t)).toBe(1); const f = d.frames(t - 2000, t + 2000); expect(f[0].rows[0][0]).toBe('a'); d.prune(0, 1); expect(d.range().frames).toBeLessThanOrEqual(1); d.db.prepare('update frames set t = t - 7200').run(); d.prune(1, 1); expect(d.range().frames).toBe(0); });
  it('finds events that were live at a past moment', () => { const s = new Store(), d = new Db(':memory:'); s.putEvent(evt('e')); d.writeEvents(s, new Map()); expect(d.eventsBetween(Date.now() - 1000, Date.now() + 1000).length).toBe(1); expect(d.eventsBetween(0, 1000).length).toBe(0); });
});

describe('outbound privacy', () => {
  it('reads an empty answer as empty', async () => { const srv = createServer((_q, r) => void r.writeHead(204).end()); await new Promise<void>((f) => srv.listen(0, f)); const s = await new Http(new AbortController().signal).text(`http://localhost:${(srv.address() as any).port}/`); srv.close(); expect(s).toBe(''); });
  it('identifies generically', async () => { let ua = ''; const srv = createServer((q, r) => { ua = String(q.headers['user-agent']); r.end('ok'); }); await new Promise<void>((f) => srv.listen(0, f)); await new Http(new AbortController().signal).text(`http://localhost:${(srv.address() as any).port}/`); srv.close(); expect(ua).not.toMatch(/boston|bosmap|@/i); });
  it('has no project name or contact in any adapter request', async () => { const { readdirSync, readFileSync } = await import('node:fs'), { ROOT } = await import('../server/src/core/load.ts'); const { ADAPTER_DIRS } = await import('../server/src/core/load.ts'), { existsSync } = await import('node:fs'), { join } = await import('node:path'); const bad = ADAPTER_DIRS.filter((d) => existsSync(d)).flatMap((d) => (readdirSync(d, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).filter((f) => /living[- ]?boston|bosmap/i.test(readFileSync(join(d, f), 'utf8')))); expect(bad).toEqual([]); });
});

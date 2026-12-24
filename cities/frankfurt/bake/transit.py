"""Where the trains, trams and buses run: every hop between two stops in the timetable, laid on OpenStreetMap's tracks and streets.

  transit.py <G> <OUT> <timetable.json.gz>
      <OUT>/transit.json(.gz)   one path per hop, for the server, which moves vehicles along them
      <OUT>/shapes.json(.gz)    the lines as drawn, with height and tunnels, for the browser
  and gives <OUT>/meta.json a new version, since browsers keep the lines for as long as the version stands.

The free timetable (gtfs.de) has no shapes, so each stop pattern is matched to the network: every stop offers a few
nearby tracks, and the cheapest way through all of them wins. Tracks and streets that an OpenStreetMap route relation
gives to the same line cost less, so a line follows its own course. Line colours are the ones OpenStreetMap gives the
U-Bahn and S-Bahn relations, and Wikidata (property P465, CC0) for the trams, which have none in OpenStreetMap."""
import collections, gzip, hashlib, heapq, json, math, multiprocessing as mp, os, pickle, sys, time, numpy as np, shapely
from geo import *

GEO, OUT, TT = sys.argv[1:4]
CACHE = GEO + '/misc/transit-osm.pkl'
PADM = 5200                                   # metres beyond the map that the network is read for
ROAD = {'motorway': 1.0, 'motorway_link': 1.0, 'trunk': 1.0, 'trunk_link': 1.0, 'primary': 1.0, 'primary_link': 1.0, 'secondary': 1.0, 'secondary_link': 1.0,
        'tertiary': 1.05, 'tertiary_link': 1.05, 'busway': 0.8, 'unclassified': 1.15, 'residential': 1.25, 'living_street': 1.5, 'service': 1.7, 'pedestrian': 2.2}
LEVEL = {'motorway': 0, 'motorway_link': 0, 'trunk': 1, 'trunk_link': 1, 'primary': 2, 'primary_link': 2}
RAILS = {'rail', 'subway', 'light_rail', 'tram', 'monorail', 'narrow_gauge'}
NET = {'U': {'subway': 1, 'light_rail': 1, 'tram': 1.6}, 'T': {'tram': 1, 'light_rail': 1.3, 'subway': 1.6}, 'S': {'rail': 1, 'light_rail': 1.2}, 'R': {'rail': 1}, 'X': {'rail': 1}, 'M': {'monorail': 1, 'light_rail': 1.5}}
REACH = {'U': 130, 'S': 160, 'R': 220, 'X': 260, 'T': 55, 'B': 50, 'M': 160}
RELKIND = {'subway': 'U', 'light_rail': 'U', 'tram': 'T', 'train': 'S', 'bus': 'B', 'monorail': 'M'}
TRAM = {'11': '#FBBC09', '12': '#C73A17', '14': '#F1471D', '15': '#FBBC09', '16': '#F47216', '17': '#F1471D', '18': '#F89C0E', '19': '#7AC9CE', '20': '#939597', '21': '#F89C0E'}
S5 = '#7F3107'                                # OpenStreetMap says only "brown"; the shade is Wikidata's
MATCHER = 1                                   # raise when match() changes, so its kept result is not used again
t0 = time.time()
def log(*a): print(f'{time.time() - t0:6.1f}s', *a, flush=True)

def read_osm():
    import osmium
    if os.path.exists(CACHE): return pickle.load(open(CACHE, 'rb'))
    dlon, dlat = PADM / M_LON, PADM / M_LAT; ways, rels = [], []
    for o in osmium.FileProcessor(GEO + '/osm/region.osm.pbf', osmium.osm.NODE | osmium.osm.WAY | osmium.osm.RELATION).with_locations().with_filter(osmium.filter.KeyFilter('highway', 'railway', 'route')):
        if o.is_node(): continue
        t = o.tags
        if o.is_relation():
            if t.get('type') == 'route' and t.get('route') in RELKIND and t.get('ref') and ('Rhein-Main' in t.get('network', '') or t.get('network') in ('RMV', None, 'Fraport')):
                rels.append((RELKIND[t['route']], t['ref'].replace(' ', ''), t.get('colour', ''), t.get('name', ''), [m.ref for m in o.members if m.type == 'w']))
            continue
        hw, rw = t.get('highway'), t.get('railway')
        if not ((hw in ROAD) or (rw in RAILS)): continue
        if hw and t.get('access') in ('private', 'no') and t.get('bus') not in ('yes', 'designated') and t.get('psv') not in ('yes', 'designated'): continue
        if hw == 'service' and t.get('service') in ('driveway', 'parking_aisle', 'drive-through'): continue
        if hw == 'pedestrian' and t.get('area') == 'yes': continue
        nd = [(n.ref, n.location.lon, n.location.lat) for n in o.nodes if n.location.valid()]
        if len(nd) < 2 or all(not (W - dlon < q[1] < E + dlon and S - dlat < q[2] < N + dlat) for q in nd): continue
        one = 0
        if hw:
            v = t.get('oneway', 'yes' if t.get('junction') == 'roundabout' or hw in ('motorway', 'motorway_link') else 'no'); one = 1 if v in ('yes', '1', 'true') else -1 if v == '-1' else 0
            if one and ('no' in (t.get('oneway:bus'), t.get('oneway:psv')) or any(k in t for k in ('busway', 'busway:left', 'busway:right')) and 'opposite' in ' '.join(t.get(k, '') for k in ('busway', 'busway:left', 'busway:right'))): one = 0
        else:
            v = t.get('railway:preferred_direction') or ({'yes': 'forward', '-1': 'backward'}.get(t.get('oneway', ''), '')); one = 1 if v == 'forward' else -1 if v == 'backward' else 0
        ways.append((o.id, rw if rw in RAILS else None, hw if hw in ROAD else None, one, t.get('bridge') not in (None, 'no'), t.get('tunnel') not in (None, 'no', 'building_passage', 'avalanche_protector'), t.get('service', ''), nd))
    pickle.dump((ways, rels), open(CACHE, 'wb'), protocol=5); return ways, rels

_h = gzip.open(OUT + '/height.bin.gz').read()
if _h[:4] == b'LBH2':
    _n = GH * GW; _z = np.frombuffer(_h, 'u1', _n, 4).astype('i4') | (np.frombuffer(_h, 'u1', _n, 4 + _n).astype('i4') << 8); _d = ((_z >> 1) ^ -(_z & 1)).astype('i2').astype('i4')
    HG = np.cumsum(np.cumsum(_d).astype('i2').astype('i4').reshape(GH, GW), axis=1).astype('i2') / 16
else: HG = np.frombuffer(_h, '<i2').reshape(GH, GW) / 16
def height(x, n):
    fx = np.clip((np.asarray(x) - GX0) / CELL, 0, GW - 1.001); fn = np.clip((np.asarray(n) - GN0) / CELL, 0, GH - 1.001); i, j = fx.astype(int), fn.astype(int); a, b = fx - i, fn - j
    return (HG[j, i] * (1 - a) + HG[j, i + 1] * a) * (1 - b) + (HG[j + 1, i] * (1 - a) + HG[j + 1, i + 1] * a) * b

# ------------------------------------------------------------------ the network, split so a stop is never far from a node
class Net:
    """nodes: x, n, y (-1 where nothing but the ground says), under; edges: node -> [(node, metres, way)]"""
    def __init__(s, ways):
        s.x, s.n, s.y, s.u = [], [], [], []; s.out = []; ids = {}; s.way = []
        def node(key, x, n):
            i = ids.get(key)
            if i is None: i = ids[key] = len(s.x); s.x.append(x); s.n.append(n); s.y.append(-1.0); s.u.append(1); s.out.append([])
            return i
        for k, (wid, rw, hw, one, br, tn, svc, nd) in enumerate(ways):
            P = [(q[0], *map(float, fwd(q[1], q[2]))) for q in nd]; seg = [math.hypot(b[1] - a[1], b[2] - a[2]) for a, b in zip(P, P[1:])]; L = sum(seg) or 1; d = 0; prev = None; s.way.append((wid, rw, hw, svc))
            top = min(3.8 if rw or LEVEL.get(hw, 3) <= 2 else 2.2, max(0.8, L * 0.04))    # the arch the baker gives a bridge deck
            for j, (a, b, g) in enumerate(zip(P, P[1:], seg)):
                m = max(1, math.ceil(g / 30))
                for q in range(0 if j == 0 else 1, m + 1):
                    f = q / m; x, n = a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f; i = node(a[0] if q == 0 else b[0] if q == m else (wid, j, q), x, n)
                    if br and not tn: s.y[i] = max(s.y[i], float(height(x, n)) + max(0.6, math.sin(math.pi * min(1, (d + g * f) / L)) * top))
                    if not tn: s.u[i] = 0
                    if prev is not None and prev != i: e = g / m; s.out[prev].append((i, e, k, one)); s.out[i].append((prev, e, k, -one))
                    prev = i
                d += g
        s.x, s.n = np.array(s.x), np.array(s.n); s.tree = shapely.STRtree(shapely.points(s.x, s.n))

def cost_table(net, mode, own):
    c = []
    for wid, rw, hw, svc in net.way:
        f = ROAD.get(hw, 9) if mode == 'B' else NET[mode].get(rw, 99)
        if mode != 'B' and svc in ('yard', 'siding', 'spur'): f *= 3
        if wid in own: f *= 0.45
        c.append(f)
    return c

def dijkstra(net, C, road, src, goals, limit):
    D = {src: 0.0}; pre = {}; H = [(0.0, src)]; left = set(goals); done = set()
    while H and left:
        d, i = heapq.heappop(H)
        if i in done: continue
        done.add(i); left.discard(i)
        if d > limit: break
        for j, g, k, one in net.out[i]:
            f = C[k]
            if f > 50 or (road and one < 0): continue
            e = d + g * (f * 1.8 if one < 0 else f)
            if e < D.get(j, 1e18): D[j] = e; pre[j] = i; heapq.heappush(H, (e, j))
    return {t: D[t] for t in goals if t in done}, pre

def match(job):
    """One line's stop patterns -> for every hop, a path of nodes (or None when the network has no way through)."""
    key, mode, ref, pats = job; net = NETS['road' if mode == 'B' else 'rail']; own = OWN.get((mode, ref), set()); C = cost_table(net, mode, own); road = mode == 'B'; hop = {}; cand = {}; memo = {}
    def candidates(st):
        if st in cand: return cand[st]
        x, n = STOP[st]; best = {}
        for r in (REACH[mode], REACH[mode] * 3):
            for i in net.tree.query(shapely.Point(x, n), predicate='dwithin', distance=r):
                i = int(i); d = math.hypot(net.x[i] - x, net.n[i] - n)
                for _, _, k, one in net.out[i]:
                    if C[k] > 50: continue
                    w = d * (0.6 if net.way[k][0] in own else 1)
                    if k not in best or w < best[k][0]: best[k] = (w, i)
            if best: break
        out = {}
        for w, i in sorted(best.values())[:14]: out.setdefault(i, w)
        cand[st] = list(out.items())[:5 if road else 7]; return cand[st]
    count = collections.Counter(); found = collections.defaultdict(collections.Counter)
    for stops, weight in pats:
        layers = [candidates(st) for st in stops]; cost = [{i: 2.5 * w for i, w in layers[0]} or {-1: 0.0}]; back = [{}]
        for a, b, la, lb in zip(stops, stops[1:], layers, layers[1:]):
            now, bk = {}, {}; far = math.hypot(STOP[a][0] - STOP[b][0], STOP[a][1] - STOP[b][1]); goals = tuple(i for i, _ in lb); base = min(cost[-1].values(), default=0)
            for i, c in cost[-1].items():
                if i < 0 or c > base + 4000: continue
                m = memo.get((i, goals))
                if m is None: m = memo[i, goals] = dijkstra(net, C, road, i, goals, far * 2.0 + 700)[0] if goals else {}
                for j, w in lb:
                    if j in m and c + m[j] + 2.5 * w < now.get(j, 1e18): now[j] = c + m[j] + 2.5 * w; bk[j] = i
            if not now:     # no way through: start afresh here and draw this hop straight
                now = {j: base + 9000 + 2.5 * w for j, w in lb}; bk = {}
                if not now: now = {-1: base + 9000}
            cost.append(now); back.append(bk)
        end = min(cost[-1], key=cost[-1].get); picks = [end]
        for k in range(len(stops) - 1, 0, -1):
            i = back[k].get(picks[-1]); picks.append(min(cost[k - 1], key=cost[k - 1].get) if i is None else i)
        picks.reverse()
        for k, (a, b) in enumerate(zip(stops, stops[1:])): found[a, b][(picks[k], picks[k + 1]) if picks[k + 1] in back[k + 1] and back[k + 1][picks[k + 1]] == picks[k] else None] += weight
    for (a, b), c in found.items():
        best = next((p for p, _ in c.most_common() if p), None)
        if best and best[0] == best[1]: best = None
        if best:
            far = math.hypot(STOP[a][0] - STOP[b][0], STOP[a][1] - STOP[b][1]); d, pre = dijkstra(net, C, road, best[0], (best[1],), far * 2.0 + 800); p = [best[1]]
            while p[-1] != best[0]: p.append(pre[p[-1]])
            hop[a, b] = p[::-1]
        else: hop[a, b] = None
    return key, ref, hop

def simplify(P, tol, step):
    """Drop points that say nothing: straight on, same slope, same side of a tunnel mouth, and none left further apart than `step`."""
    keep = [0]
    for k in range(1, len(P) - 1):
        a, b, c = P[keep[-1]], P[k], P[k + 1]; L = math.hypot(c[0] - a[0], c[1] - a[1]) or 1
        off = abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / L
        if off > tol or a[3] != b[3] or b[3] != c[3] or math.hypot(c[0] - a[0], c[1] - a[1]) > step or (b[2] < 0) != (c[2] < 0) or b[2] >= 0 and abs(b[2] - a[2]) > 1.5: keep.append(k)
    return [P[k] for k in keep + [len(P) - 1]]

def with_pool(J, got):
    with mp.get_context('fork').Pool(4) as pool:
        for g in pool.imap_unordered(match, J, 1):
            got.append(g)
            if len(got) % 50 == 0: log(len(got), 'of', len(J), 'lines matched')

def main():
    global NETS, OWN, STOP
    T = json.loads(gzip.open(TT).read()); ways, rels = read_osm(); log(len(ways), 'ways,', len(rels), 'route relations')
    OWN = collections.defaultdict(set); colour = {}
    for kind_, ref, col, name, mem in rels:
        OWN[kind_, ref].update(mem)
        if col.startswith('#') and len(col) == 7 and kind_ in 'US': colour[ref] = col
    colour['S5'] = S5
    STOP = [tuple(float(v) for v in fwd(s[2], s[1])) for s in T['stops']]
    NETS = {'rail': Net([w for w in ways if w[1]]), 'road': Net([w for w in ways if w[2]])}; log({k: len(v.x) for k, v in NETS.items()}, 'nodes')
    use = collections.Counter(); 
    for t in T['trips']: use[t[1]] += len(T['services'][t[4]])
    jobs = collections.defaultdict(lambda: collections.Counter())
    for i, (r, stops, to) in enumerate(T['patterns']): q = T['routes'][r]; jobs[q['key'], q['mode'], q['ref']][tuple(stops)] += use[i]
    J = sorted(((k, m, r, list(p.items())) for (k, m, r), p in jobs.items()), key=lambda j: -sum(len(s) for s, _ in j[3]))
    got = []; memo = GEO + '/misc/transit-hops.pkl'; mark = (T['built'], MATCHER)
    if os.path.exists(memo): was, l = pickle.load(open(memo, 'rb')); got = l if was == mark else []
    if not got: with_pool(J, got); pickle.dump((mark, got), open(memo, 'wb'), protocol=5)
    log(len(J), 'lines matched'); hops = {}; missed = collections.Counter(); total = collections.Counter(); modes = {(k, r): m for k, m, r, _ in J}
    for key, ref, hop in got:
        for (a, b), p in hop.items():
            m = modes[key, ref]; total[m] += 1
            if p is None: missed[m] += 1
            else: hops[key, ref, a, b] = p
    log('hops', dict(total), 'with no way through', dict(missed))
    log('no way:', [(r, T['stops'][a][0], T['stops'][b][0]) for k, r, h in got if modes[k, r] != 'B' for (a, b), p in h.items() if p is None][:40])
    # ---- what the server moves things along: key|ref -> hop -> x,z in decimetres, first absolute then steps
    def points(net, p):
        return [(float(net.x[i]), float(net.n[i]), net.y[i], net.u[i]) for i in p]
    out = collections.defaultdict(dict); path = {}; crooked = []
    for (key, ref, a, b), p in hops.items():
        net = NETS['road' if modes[key, ref] == 'B' else 'rail']; P = points(net, p); path[key, ref, a, b] = P; Q = simplify(P, 1.5, 1e9); ln = sum(math.hypot(q[0] - r[0], q[1] - r[1]) for q, r in zip(P, P[1:])); far = math.hypot(STOP[a][0] - STOP[b][0], STOP[a][1] - STOP[b][1])
        if ln > 3 * far + 250: crooked.append((round(ln), round(far), ref, T['stops'][a][0], T['stops'][b][0]))
        fl, px, pz = [], 0, 0
        for x, n, *_ in Q: x, z = round(x * 10), round(-n * 10); fl += [x - px, z - pz]; px, pz = x, z
        s = T['stops']; out[key + '|' + ref][f'{s[a][1]},{s[a][2]}>{s[b][1]},{s[b][2]}'] = fl
    log(len(crooked), 'roundabout hops, the worst:', sorted(crooked, reverse=True)[:8])
    # ---- the lines as drawn
    kinds = {'U': 'subway', 'S': 'subway', 'T': 'lightrail', 'R': 'commuter', 'X': 'commuter', 'M': 'lightrail'}; rail, bus = {}, {}; byline = collections.defaultdict(collections.Counter)
    for (key, mode, ref), pats in jobs.items():
        for stops, w in pats.items(): byline[key, mode][ref, stops] += w
    for (key, mode), pats in sorted(byline.items()):
        lines, have = [], []; near = 14 if mode in 'RX' else 3.0 if mode != 'B' else 8; most = 14 if mode in 'RX' else 6 if mode == 'B' else 9
        for (ref, stops), w in pats.most_common():
            run = []; runs = []
            for a, b in zip(stops, stops[1:]):
                p = path.get((key, ref, a, b))
                if p is None: runs.append(run); run = []; continue
                run += p[1:] if run and math.hypot(run[-1][0] - p[0][0], run[-1][1] - p[0][1]) < 1 else p
            for P in runs + [run]:
                P = [q for q in P if X0 - 1500 < q[0] < X1 + 1500 and N0 - 1500 < q[1] < N1 + 1500]
                if len(P) < 3 or len(lines) >= most: continue
                g = shapely.LineString([q[:2] for q in P]); m = max(2, int(g.length / 40)); pts = shapely.line_interpolate_point(g, np.linspace(0, g.length, m))
                fresh = 1 - len(np.unique(shapely.STRtree(have).query(pts, predicate='dwithin', distance=near)[0])) / m if have else 1
                if have and fresh * g.length < (900 if mode != 'B' else 500): continue
                lines.append(P); have.append(g)
        if not lines: continue
        if mode == 'B':
            L = []
            for P in lines:
                l = [-1]
                for x, n, y, u in simplify([(q[0], q[1], q[2], 0) for q in P], 2.5, 1e9): l += [round(x), round(-n), round(y + 0.3, 1) if y >= 0 else -1]
                L.append(l)
            bus[key] = L; continue
        R = rail.setdefault(key, dict(color=colour.get(key) or (TRAM.get(key[1:]) if mode == 'T' else None) or {'R': '#8d98a3', 'X': '#8d98a3', 'M': '#7F7F7F'}.get(mode, '#2a9d5c'), name={'U': key, 'S': key, 'T': 'Tram ' + key[1:], 'M': 'SkyLine'}.get(mode, 'Regional and long-distance trains'), type=kinds[mode], lines=[]))
        for P in lines:
            a = np.array(P); y = np.where(a[:, 2] >= 0, a[:, 2], height(a[:, 0], a[:, 1]) + 0.35); u = a[:, 3] > 0
            for k in range(1, len(u) - 1):          # one odd node does not make a tunnel
                if u[k - 1] == u[k + 1] != u[k]: u[k] = u[k - 1]
            y = np.where(u, y - 11, y); s_ = np.concatenate([[0], np.cumsum(np.hypot(np.diff(a[:, 0]), np.diff(a[:, 1])))])
            y = np.array([np.average(y[max(0, k - 2):k + 3]) for k in range(len(y))])    # ramps, not steps
            R['lines'].append([round(float(v), 1) if i < 3 else int(v) for q in simplify([(a[k, 0], a[k, 1], y[k], int(u[k])) for k in range(len(a))], 0.8, 70) for i, v in enumerate((q[0], -q[1], max(q[2], -30), q[3]))])
    for name, d in (('transit.json', dict(v=1, colors={k: v['color'] for k, v in rail.items()}, hops=out)), ('shapes.json', dict(rail=rail, bus=bus))):
        b = json.dumps(d, separators=(',', ':'), ensure_ascii=False).encode(); open(f'{OUT}/{name}', 'wb').write(b); open(f'{OUT}/{name}.gz', 'wb').write(gzip.compress(b, 9, mtime=0)); log(name, len(b) // 1024, 'KB')
    # browsers keep the lines for as long as the city's version stands, so give it a new one
    m = json.load(open(OUT + '/meta.json')); H = hashlib.sha256((m['v'].split('-')[0]).encode()); H.update(open(OUT + '/shapes.json', 'rb').read()); m['v'] = H.hexdigest()[:10]; b = json.dumps(m, separators=(',', ':')).encode()
    open(OUT + '/meta.json', 'wb').write(b); open(OUT + '/meta.json.gz', 'wb').write(gzip.compress(b, 9, mtime=0))
    log({k: (len(v['lines']), v['color']) for k, v in rail.items()}, len(bus), 'bus lines; city version', m['v'])
main()

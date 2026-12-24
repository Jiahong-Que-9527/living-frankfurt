"""Give buildings with a Wikipedia article or a picture on Wikimedia Commons a record that says so.
  wiki.py <G> <OUT>     reads <G>/osm/layers.pkl and <OUT>/b/*.bin.gz, writes <OUT>/r/{meta,wiki,<tx>_<ty>}.json(.gz)
The tiles themselves are not changed. Which building is meant comes from OpenStreetMap (ODbL), whose mappers tag a building
with its Wikidata item; for the rest, from the point Wikidata gives a structure, if it falls inside a footprint. What is
known of it comes from Wikidata (CC0): the article's title, the picture's file name, architects, floors, and for high-rises
the year. The article's words and the picture are fetched when a card is opened (server/src/main.ts, /city/wiki/...).
An English article is preferred; many here have only a German one, and the card then says so.
The answers are kept in <G>/misc/wikidata.json; delete it to ask again."""
import glob, gzip, hashlib, json, os, pickle, re, struct, sys, time
import numpy as np, requests, shapely
from shapely import STRtree
from geo import fwd, TILE, S as SOUTH, W as WEST, N as NORTH, E as EAST

G, OUT = sys.argv[1], sys.argv[2]; KEPT = f'{G}/misc/wikidata.json'
L = pickle.load(open(f'{G}/osm/layers.pkl', 'rb'))
# Buildings whose item is not tagged on them, or is another one than a reader wants: the footprint's name here, and the item.
BY_NAME = [(r'^Terminal 1( Flugsteig .*)?$', 'Q104629609'), (r'^Terminal 2( Flugsteig .*)?$', 'Q104630007'), (r'^Europäische Zentralbank$', 'Q321040'), (r'^FOUR Frankfurt$', 'Q15119155')]
TALL = {'Q701538': 90}                                                   # nameless in OpenStreetMap: whatever tall stands within this many metres of the item's point
H = requests.Session(); H.headers['User-Agent'] = 'open-data-client/1.0'
def ask(url, data):
    for _ in range(5):
        wait = 15; time.sleep(1)                                             # a shared public service: one question a second, and as long a rest as it asks for
        try:
            r = H.post(url, data={**data, 'format': 'json'}, timeout=30)
            if r.status_code == 200 and 'error' not in (j := r.json()): return j
            wait = min(300, int(r.headers.get('retry-after') or 0) or (125 if r.status_code == 429 else 15)); print('wikidata said', r.status_code, r.text[:160].replace('\n', ' '), flush=True)
        except (requests.RequestException, ValueError) as e: print('wikidata:', type(e).__name__, flush=True)
        time.sleep(wait)
    raise SystemExit('wikidata: no answer')
sparql = lambda q: ask('https://query.wikidata.org/sparql', {'query': q})['results']['bindings']
def fetch():
    tagged = {r[4] for r in L['named_building'] if re.fullmatch(r'Q\d+', r[4] or '')} | {q for _, q in BY_NAME} | set(TALL); last = lambda u: u.rsplit('/', 1)[-1]
    box = 'SERVICE wikibase:box { ?item wdt:P625 ?at . bd:serviceParam wikibase:cornerSouthWest "Point(%f %f)"^^geo:wktLiteral . bd:serviceParam wikibase:cornerNorthEast "Point(%f %f)"^^geo:wktLiteral . } hint:Prior hint:runFirst true . ' % (WEST, SOUTH, EAST, NORTH)
    told = {last(b['item']['value']) for w in ['?item wdt:P18 ?x'] + [f'?x schema:about ?item . ?x schema:isPartOf <https://{l}.wikipedia.org/>' for l in ('en', 'de')] for b in sparql('SELECT ?item WHERE { %s %s }' % (box, w))}
    kinds = {}
    for b in sparql('SELECT ?item ?t WHERE { %s ?item wdt:P31 ?t }' % box):
        if (q := last(b['item']['value'])) in told: kinds.setdefault(q, []).append(b['t']['value'])
    # which kinds are kinds of building: up the tree of kinds a step at a time, since asking for the whole way at once times out
    up, todo = {}, {last(t) for l in kinds.values() for t in l}
    while todo:
        ask_for = sorted(todo); up.update({t: set() for t in ask_for})
        for k in range(0, len(ask_for), 400):
            for b in sparql('SELECT ?t ?u WHERE { VALUES ?t { %s } ?t wdt:P279 ?u }' % ' '.join('wd:' + t for t in ask_for[k:k + 400])): up[last(b['t']['value'])].add(last(b['u']['value']))
        todo = {u for t in ask_for for u in up[t]} - set(up)
    def under(root):
        got, more = {root}, True
        while more: new = {t for t, u in up.items() if t not in got and u & got}; got |= new; more = bool(new)
        return got
    built, high = under('Q41176'), under('Q18142')                           # building; high-rise building
    here = {q for q, l in kinds.items() if any(last(t) in built for t in l)}; ids = sorted(tagged | here); print(len(kinds), 'items in the area,', len(here), 'buildings,', len(tagged), 'tagged', flush=True)
    items = {q: {'q': q, 'b': int(q in here), 'arch': []} for q in ids}
    def each(what):
        """One plain question at a time, for all the items together: the service answers each in a second or two."""
        for k in range(0, len(ids), 2000):
            for b in sparql('SELECT ?item ?v WHERE { VALUES ?item { %s } %s }' % (' '.join('wd:' + q for q in ids[k:k + 2000]), what)): yield items[last(b['item']['value'])], b['v']['value']
    for l in ('en', 'de'):
        for it, v in each('?item rdfs:label ?v . FILTER(LANG(?v) = "%s")' % l): it[l] = v
        for it, v in each('?a schema:about ?item ; schema:isPartOf <https://%s.wikipedia.org/> ; schema:name ?v' % l): it['a' + l] = v
    for it, v in each('?item wdt:P625 ?v'): it['lon'], it['lat'] = (float(x) for x in v[6:-1].split())
    for it, v in each('?item wdt:P18 ?v'): it.setdefault('i', requests.utils.unquote(v.rsplit('/Special:FilePath/', 1)[-1]))
    for it, v in each('?item wdt:P31 ?v'): it['h'] = int(it.get('h', 0) or last(v) in high)
    for it, v in each('?item wdt:P576 ?v'): it['gone'] = 1
    for it, v in each('?item wdt:P1101 ?v'): it['f'] = max(it.get('f', 0), int(float(v)))
    for k, p in (('opened', 'P1619'), ('made', 'P571')):
        for it, v in each('?item wdt:%s ?v' % p):
            if re.match(r'\d{4}-', v): it[k] = min(it.get(k, 9999), int(v[:4]))
    for it, v in each('?item wdt:P84 ?a . ?a rdfs:label ?v . FILTER(LANG(?v) = "en")'):
        if v not in it['arch']: it['arch'].append(v)
    json.dump(list(items.values()), open(KEPT, 'w'), separators=(',', ':'), ensure_ascii=False)
if not (os.path.exists(KEPT) and os.path.getsize(KEPT)): fetch()
ITEMS = {v['q']: v for v in json.load(open(KEPT)) if (v.get('aen') or v.get('ade') or v.get('i')) and not v.get('gone')}
print(len(ITEMS), 'items with an article or a picture,', sum(v['b'] for v in ITEMS.values()), 'of them buildings')

# ---- buildings, from the tiles as baked
def info(path):
    b = gzip.open(path).read(); assert b[:4] == b'LBT2', path
    n = struct.unpack_from('<I', b, 4)[0]; o, c, t, w = json.loads(b[8:8 + n])['s']['info']; rows = c // w; raw = np.frombuffer(b, 'u1', rows * w * 2, 8 + n + o).reshape(w, 2, rows)
    z = raw[:, 0].astype('i4') | (raw[:, 1].astype('i4') << 8); return np.cumsum((z >> 1) ^ -(z & 1), axis=1).astype('i2').T
at, keys = [], []
for f in sorted(glob.glob(f'{OUT}/b/*.bin.gz')):
    tx, ty = map(int, os.path.basename(f)[:-7].split('_')); I = info(f)
    if len(I): at.append(np.column_stack([tx * TILE + 500 + (I[:, 0].astype('f8') + I[:, 2]) / 8, ty * TILE + 500 + (I[:, 1].astype('f8') + I[:, 3]) / 8, (I[:, 5].astype('f8') - I[:, 4]) / 4])); keys += [((tx, ty), k) for k in range(len(I))]
at = np.concatenate(at); MID = STRtree(shapely.points(at[:, :2])); print(len(at), 'buildings in the tiles')

# ---- which building is which item: tagged ones first, then named ones, then points inside a footprint
OWN = {}                                                                 # row in the tiles -> (item, the footprint's area)
def give(q, g):
    """Every baked building whose middle stands on this footprint; the smallest footprint wins, so a tower keeps its own."""
    for k in MID.query(g.buffer(1.5), predicate='intersects'):
        if k not in OWN or OWN[k][1] > g.area: OWN[int(k)] = (q, g.area)
def near(q, g):
    """An L-shaped building's middle can fall outside its own walls."""
    if not any(o[0] == q for o in OWN.values()):
        k = int(MID.query_nearest(g.representative_point(), max_distance=25, all_matches=False)[0]) if len(MID.query_nearest(g.representative_point(), max_distance=25, all_matches=False)) else -1
        if k >= 0 and k not in OWN: OWN[k] = (q, g.area)
tagged = [(r[4], r[0]) for r in L['named_building'] if r[4] in ITEMS]
named = [(q, r[0]) for r in L['named_building'] for rx, q in BY_NAME if re.search(rx, r[1]) and q in ITEMS]
# a footprint and an item of the same name, close together, are the same thing
plain = lambda n: re.sub(r'\s*\(.*\)$', '', n or '').casefold(); called = {}
for v in ITEMS.values():
    if v['b'] and 'lon' in v: v['p'] = shapely.Point(*fwd(v['lon'], v['lat'])); [called.setdefault(plain(v[k]), v) for k in ('aen', 'ade', 'en', 'de') if v.get(k)]
same = [(v['q'], r[0]) for r in L['named_building'] if r[4] not in ITEMS and (v := called.get(plain(r[1]))) and v['p'].distance(r[0]) < 250]
tagged += same; chosen = {id(g) for _, g in named}; tagged = [t for t in tagged if id(t[1]) not in chosen]
for q, g in tagged + named: give(q, g)
for q, m in TALL.items():
    if q in ITEMS and 'p' in ITEMS[q]: OWN.update({int(k): (q, 0) for k in MID.query(ITEMS[q]['p'].buffer(m), predicate='intersects') if at[k, 2] > 80})
for q, g in tagged + named: near(q, g)
has = {q for q, _ in tagged + named} | set(TALL); WK = [v for v in ITEMS.values() if v['b'] and 'lon' in v and v['q'] not in has]
FOOT = [r[0] for r in L['named_building']] + [r[0] for r in L['osm_building']]; FT = STRtree(FOOT)
xy = np.column_stack(fwd(np.array([v['lon'] for v in WK]), np.array([v['lat'] for v in WK]))); hit = {}
for pi, gi in zip(*FT.query(shapely.points(xy), predicate='within')):
    if gi not in hit or bool(WK[pi].get('aen')) > bool(WK[hit[gi]].get('aen')): hit[gi] = pi
for gi, pi in hit.items(): give(WK[pi]['q'], FOOT[gi])
print(len({q for q, _ in tagged}) - len({q for q, _ in same}), 'by tag,', len({q for q, _ in same}), 'by name,', len(hit), 'by point')

# ---- write
def record(v):
    r = {'wk': [v['q'], v.get('en') or v.get('de') or v.get('aen') or v.get('ade') or '', 1 if v.get('aen') or v.get('ade') else 0, 1 if v.get('i') else 0]}
    if v.get('f') and v['f'] > 1: r['f'] = v['f']
    if v.get('h') and (y := v.get('opened') or v.get('made')) and 1850 <= y <= 2027: r['y'] = y      # for older houses the item's year is often the institution's
    if v.get('arch'): r['h'] = [None, None, None, '; '.join(v['arch'][:4]), '', None]
    return r
os.makedirs(f'{OUT}/r', exist_ok=True)
for f in glob.glob(f'{OUT}/r/*'): os.remove(f)
tiles, count = {}, {}
for key, _ in keys: count[key] = count.get(key, 0) + 1
for k, (q, _) in OWN.items(): key, i = keys[k]; tiles.setdefault(key, {})[i] = q
SUM = hashlib.sha256()
def put(name, d):
    body = json.dumps(d, separators=(',', ':'), ensure_ascii=False).encode(); SUM.update(body); open(f'{OUT}/r/{name}.json.gz', 'wb').write(gzip.compress(body, 9, mtime=0)); return body
for key, m in sorted(tiles.items()):
    qs = sorted(set(m.values())); put(f'{key[0]}_{key[1]}', {'p': [record(ITEMS[q]) for q in qs], 'b': [qs.index(m[i]) if i in m else -1 for i in range(count[key])]})
used = sorted({q for q, _ in OWN.values()}); wiki = {}
for q in used: v = ITEMS[q]; wiki[q] = [v['aen'], v.get('i')] if v.get('aen') else [v['ade'], v.get('i'), 'de'] if v.get('ade') else [None, v.get('i')]
meta = {'v': SUM.hexdigest()[:10], 'built': time.strftime('%Y-%m-%d'), 'by': 'building', 'sources': {'y': 'Wikidata (CC0), matched through OpenStreetMap'}}
for name, d in (('meta', meta), ('wiki', wiki)): json.dump(d, open(f'{OUT}/r/{name}.json', 'w'), separators=(',', ':'), ensure_ascii=False)
print(len(used), 'items on', len(OWN), 'buildings in', len(tiles), 'tiles;', sum(1 for w in wiki.values() if w[0] and len(w) == 2), 'English articles,', sum(1 for w in wiki.values() if len(w) == 3), 'German only,', sum(1 for w in wiki.values() if w[1]), 'with a picture; version', meta['v'])
for want in ('Commerzbank Tower', 'Messeturm', 'Main Tower', 'European Central Bank', 'Zentralbank', 'FOUR', 'Europaturm', 'Römer', 'Cathedral|Dom', 'Paulskirche|St. Paul', 'Hauptbahnhof', 'Alte Oper', 'Airport', 'Opernturm', 'Deutsche Bank', 'Trianon', 'Städel', 'Eschenheimer', 'Silberturm', 'Westend'):
    print(' ', want, '->', [(q, ITEMS[q].get('en') or ITEMS[q].get('de'), sum(1 for o in OWN.values() if o[0] == q)) for q in used if re.search(want, f"{ITEMS[q].get('en')}|{ITEMS[q].get('de')}", re.I)][:6])

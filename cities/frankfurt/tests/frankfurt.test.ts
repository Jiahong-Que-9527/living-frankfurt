import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toX, toZ } from '../../../shared/geo.ts';

const read = (f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const city = read('city.json'), bake = read('bake.json'), marks: { name: string; lat: number; lon: number }[] = read('landmarks.json').landmarks;
const named = (n: string) => bake.landmarks.filter((q: [string]) => new RegExp(q[0], 'i').test(n));

describe.skipIf((process.env.CITY ?? 'boston') !== 'frankfurt')('Frankfurt', () => {
  it('gives the towers their own look, each by one rule', () => {
    for (const n of ['Commerzbank Tower', 'Messeturm', 'Main Tower', 'Europäische Zentralbank', 'Tower 185', 'Omniturm', 'TaunusTurm', 'FOUR Frankfurt', 'Europaturm', 'Haus zum Römer']) expect(named(n), n).toHaveLength(1);
  });
  it('does not take a street, a stop or a branch office for a landmark', () => {
    for (const n of ['Römerstraße', 'Zu den drei Römern', 'U-Bahn Dom/Römer', 'Commerzbank', 'Commerzbank DLZ 5', 'Holiday Inn Frankfurt - Alte Oper', 'Villa Henninger', 'Hauptbahnhof Süd']) expect(named(n), n).toHaveLength(0);
  });
  it('lets the tallest building stand at its full height', () => expect(bake.maxHeight).toBeGreaterThan(337));
  it('keeps every saved view and water name inside the map', () => {
    const b = city.bounds, inside = (x: number, z: number) => x > toX(b.west) && x < toX(b.east) && z > toZ(b.north) && z < toZ(b.south);
    for (const [n, p] of city.places) expect(inside(p.x, p.z), n).toBe(true);
    for (const [n, x, z] of city.labels.water) expect(inside(x, z), n).toBe(true);
  });
  it('points the ECB view at the ECB', () => {
    const e = marks.find((m) => m.name.includes('ECB'))!, p = city.places.find((q: [string]) => q[0].includes('ECB'))[1];
    expect(Math.hypot(toX(e.lon) - p.x, toZ(e.lat) - p.z)).toBeLessThan(1200);
  });
});

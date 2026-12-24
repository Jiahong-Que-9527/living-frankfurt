import type { Basis } from '../../../../shared/model.ts';
import { currentNews, network, shortName } from './_network.ts';

export interface Prediction { route: string; name: string; color: string; headsign: string; minutes: number; t: number; status: string; basis: Basis }
/** Next departures at a U- or S-Bahn station: the timetable, with the delay where one is reported. */
export function departures(stop: string, now = Date.now(), limit = 24): Prediction[] {
  const news = currentNews(now), late = (s: number) => Math.round(s / 60);
  return network().departures(stop, now, news).slice(0, limit).map((d) => ({
    route: d.route.key, name: d.route.ref, color: d.color, headsign: `${d.route.ref} ${shortName(d.to)}`, minutes: Math.max(0, Math.round((d.t - now) / 60e3)), t: Math.round(d.t),
    status: d.cancelled ? 'Cancelled' : d.reported ? (late(d.delay ?? 0) >= 1 ? `${late(d.delay!)} min late` : 'On time') : '', basis: d.reported ? 'estimated' : 'scheduled',
  }));
}
/** What the engine's /api/predictions route calls. */
export const PREDICTIONS = { adapter: 'transit-vehicles', run: async (_ctx: unknown, stop: string) => departures(stop) };

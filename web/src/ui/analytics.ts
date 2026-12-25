import type { Entity } from '../../../shared/model.ts';

declare global {
  interface Window {
    umami?: {
      track?: (event: string, data?: Record<string, string | number | boolean>) => void;
    };
  }
}

export type UmamiPayload = Record<string, string | number | boolean>;

/**
 * Send a low-frequency, zero-PII custom event to Umami.
 * Safely no-ops when the Umami script is blocked, not yet loaded, or unavailable.
 */
export function trackEvent(event: string, data?: UmamiPayload): void {
  try {
    if (typeof window === 'undefined' || typeof window.umami?.track !== 'function') return;
    if (data && Object.keys(data).length > 0) window.umami.track(event, data);
    else window.umami.track(event);
  } catch {
    /* analytics must never break the application */
  }
}

/**
 * Map a selected entity to a closed, low-cardinality, zero-PII category string.
 * Never includes flight numbers, callsigns, registrations, vehicle IDs, or names.
 */
export function entityCategory(e: Pick<Entity, 'kind' | 'props'>): string {
  const service = typeof e.props?.service === 'string' ? e.props.service.toLowerCase() : '';
  if (e.kind === 'aircraft') return 'aircraft';
  if (e.kind === 'helicopter') return 'helicopter';
  if (e.kind === 'lightrail') return service.includes('skyline') ? 'skyline' : 'tram';
  if (e.kind === 'subway') return 'subway';
  if (e.kind === 'commuter' || e.kind === 'amtrak') return 'train';
  if (e.kind === 'bus' || e.kind === 'silverline' || e.kind === 'shuttle') return 'bus';
  if (e.kind === 'ferry' || e.kind === 'vessel') return 'vessel';
  if (e.kind === 'station') return 'station';
  if (e.kind === 'gauge' || e.kind === 'buoy') return 'gauge';
  if (e.kind === 'sensor') return 'sensor';
  if (e.kind === 'satellite') return 'satellite';
  if (e.kind === 'wildlife') return 'wildlife';
  if (e.kind === 'bikeshare') return 'bikeshare';
  if (e.kind === 'venue') return 'venue';
  if (e.kind === 'camera') return 'camera';
  if (e.kind === 'art') return 'art';
  if (e.kind === 'parking' || e.kind === 'ev') return 'parking';
  return 'other';
}

export type TrackedLink =
  | { event: 'lf-click-airque-cta'; data: { target: string } }
  | { event: 'lf-open-sources'; data: { kind: 'privacy' } };

/**
 * Classify link clicks for airque.org main-site referrals and the local privacy page.
 * Query strings and fragments are ignored so no user-specific data is ever sent.
 */
export function classifyLink(href: string, baseOrigin: string): TrackedLink | null {
  try {
    const u = new URL(href, baseOrigin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    if (host === 'airque.org' || host === 'www.airque.org') {
      const seg = u.pathname.replace(/^\/+|\/+$/g, '').split('/')[0] || 'home';
      const target = /^[a-z0-9-]+$/i.test(seg) ? seg.toLowerCase() : 'other';
      return { event: 'lf-click-airque-cta', data: { target } };
    }
    if (u.origin === baseOrigin && (u.pathname === '/privacy' || u.pathname === '/privacy.html')) {
      return { event: 'lf-open-sources', data: { kind: 'privacy' } };
    }
    return null;
  } catch {
    return null;
  }
}

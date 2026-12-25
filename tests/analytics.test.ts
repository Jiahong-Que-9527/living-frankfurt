import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyLink, entityCategory, trackEvent } from '../web/src/ui/analytics.ts';

describe('umami analytics helpers', () => {
  afterEach(() => {
    delete (globalThis as any).window;
  });

  it('no-ops safely when window or umami.track is unavailable', () => {
    expect(() => trackEvent('lf-open-sources', { kind: 'sources' })).not.toThrow();
    (globalThis as any).window = {};
    expect(() => trackEvent('lf-open-sources', { kind: 'sources' })).not.toThrow();
    (globalThis as any).window = { umami: {} };
    expect(() => trackEvent('lf-open-sources', { kind: 'sources' })).not.toThrow();
    (globalThis as any).window = { umami: { track: 'not-a-function' } };
    expect(() => trackEvent('lf-open-sources', { kind: 'sources' })).not.toThrow();
  });

  it('calls window.umami.track with event name and payload, and swallows errors', () => {
    const track = vi.fn();
    (globalThis as any).window = { umami: { track } };
    trackEvent('lf-toggle-layer', { layer: 'air', enabled: true });
    expect(track).toHaveBeenCalledWith('lf-toggle-layer', { layer: 'air', enabled: true });

    track.mockImplementationOnce(() => { throw new Error('blocked'); });
    expect(() => trackEvent('lf-camera-preset', { preset: 'Whole city', kind: 'view' })).not.toThrow();
  });

  it('maps entities strictly to zero-PII categories without callsigns or identifiers', () => {
    expect(entityCategory({ kind: 'aircraft', props: { callsign: 'DLH400', reg: 'D-ABYT', typeName: 'Boeing 747-8' } })).toBe('aircraft');
    expect(entityCategory({ kind: 'helicopter', props: { callsign: 'CHX2' } })).toBe('helicopter');
    expect(entityCategory({ kind: 'commuter', props: { service: 'S-Bahn', line: 'S8', route: 'S8' } })).toBe('train');
    expect(entityCategory({ kind: 'subway', props: { service: 'U-Bahn', line: 'U4' } })).toBe('subway');
    expect(entityCategory({ kind: 'lightrail', props: { service: 'Tram', line: '11' } })).toBe('tram');
    expect(entityCategory({ kind: 'lightrail', props: { service: 'Airport SkyLine' } })).toBe('skyline');
    expect(entityCategory({ kind: 'bus', props: { service: 'Bus', line: '30' } })).toBe('bus');
    expect(entityCategory({ kind: 'station', props: { stopId: 'de:06412:10' } })).toBe('station');
    expect(entityCategory({ kind: 'gauge', props: {} })).toBe('gauge');
    expect(entityCategory({ kind: 'sensor', props: {} })).toBe('sensor');
    expect(entityCategory({ kind: 'satellite', props: {} })).toBe('satellite');
    expect(entityCategory({ kind: 'wildlife', props: {} })).toBe('wildlife');
    expect(entityCategory({ kind: 'other', props: {} })).toBe('other');
  });

  it('classifies airque.org referrals and local privacy links without leaking query strings', () => {
    const origin = 'https://frankfurt.airque.org';
    expect(classifyLink('https://airque.org', origin)).toEqual({ event: 'lf-click-airque-cta', data: { target: 'home' } });
    expect(classifyLink('https://www.airque.org/?utm_source=x&token=secret', origin)).toEqual({ event: 'lf-click-airque-cta', data: { target: 'home' } });
    expect(classifyLink('https://airque.org/impressum#contact', origin)).toEqual({ event: 'lf-click-airque-cta', data: { target: 'impressum' } });
    expect(classifyLink('/privacy', origin)).toEqual({ event: 'lf-open-sources', data: { kind: 'privacy' } });
    expect(classifyLink('/privacy.html', origin)).toEqual({ event: 'lf-open-sources', data: { kind: 'privacy' } });
    expect(classifyLink('https://frankfurt.airque.org/', origin)).toBeNull();
    expect(classifyLink('https://github.com/Jiahong-Que-9527/living-frankfurt', origin)).toBeNull();
    expect(classifyLink('mailto:contact@airque.org', origin)).toBeNull();
  });
});

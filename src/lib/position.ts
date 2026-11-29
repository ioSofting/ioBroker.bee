import type { GeoPosition } from './protocol';

/**
 * Where this system is, for the map of the fleet management: only when the owner allows it (tab Position). From
 * the system settings of ioBroker (a house) or from states read with every heartbeat (a router with GPS in a van).
 */

export type PositionSource = 'off' | 'system' | 'states';

/** Decimal degrees from a value: a number, or a text with a dot or a comma ("48,1374") */
export function degrees(val: unknown): number | null {
    if (typeof val === 'number') {
        return Number.isFinite(val) ? val : null;
    }
    if (typeof val === 'string') {
        const t = val.trim().replace(',', '.');
        return /^[-+]?\d+(\.\d+)?$/.test(t) ? parseFloat(t) : null;
    }
    return null;
}

/**
 * Both from one value: "48.1374, 11.5755" (also with ; or a space), JSON {"lat", "lon"} (or latitude/longitude,
 * lng), [lat, lon] or a GeoJSON Point (coordinates the other way round)
 *
 * @param val the value of the state
 */
export function combined(val: unknown): { lat: number; lon: number } | null {
    let v = val;
    if (typeof v === 'string') {
        const t = v.trim();
        if (!t.startsWith('{') && !t.startsWith('[')) {
            const m = /^([-+]?\d+(?:\.\d+)?)\s*[,;\s]\s*([-+]?\d+(?:\.\d+)?)$/.exec(t);
            return m ? { lat: parseFloat(m[1]), lon: parseFloat(m[2]) } : null;
        }
        try {
            v = JSON.parse(t);
        } catch {
            return null;
        }
    }
    const pair = (lat: number | null, lon: number | null): { lat: number; lon: number } | null =>
        lat === null || lon === null ? null : { lat, lon };
    if (Array.isArray(v)) {
        return v.length >= 2 ? pair(degrees(v[0]), degrees(v[1])) : null;
    }
    if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (o.type === 'Point' && Array.isArray(o.coordinates)) {
            return pair(degrees(o.coordinates[1]), degrees(o.coordinates[0]));
        }
        return pair(degrees(o.lat ?? o.latitude), degrees(o.lon ?? o.lng ?? o.longitude));
    }
    return null;
}

/**
 * The position for the heartbeat; null if it is none: out of range, or 0/0, what many GPS say without a fix
 *
 * @param lat latitude in decimal degrees
 * @param lon longitude in decimal degrees
 * @param source where it comes from
 * @param ts when it was measured (the time of the state)
 */
export function makePosition(
    lat: number | null,
    lon: number | null,
    source: GeoPosition['source'],
    ts?: number,
): GeoPosition | null {
    if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) {
        return null;
    }
    const round = (v: number): number => Math.round(v * 1e6) / 1e6;
    return { lat: round(lat), lon: round(lon), source, ...(ts ? { ts } : {}) };
}

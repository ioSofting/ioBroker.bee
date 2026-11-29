import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { combined, degrees, makePosition } from '../src/lib/position';

describe('position for the map of the fleet management', () => {
    it('reads decimal degrees, also with a comma', () => {
        assert.equal(degrees(48.1374), 48.1374);
        assert.equal(degrees(' 48,1374 '), 48.1374);
        assert.equal(degrees('-11.5'), -11.5);
        assert.equal(degrees('48°08\''), null);
        assert.equal(degrees(null), null);
        assert.equal(degrees(Number.NaN), null);
    });

    it('reads both from one state', () => {
        const munich = { lat: 48.1374, lon: 11.5755 };
        assert.deepEqual(combined('48.1374, 11.5755'), munich);
        assert.deepEqual(combined('48.1374;11.5755'), munich);
        assert.deepEqual(combined('48.1374 11.5755'), munich);
        assert.deepEqual(combined('{"lat": 48.1374, "lon": 11.5755}'), munich);
        assert.deepEqual(combined({ latitude: '48.1374', longitude: '11.5755' }), munich);
        assert.deepEqual(combined('{"lat": 48.1374, "lng": 11.5755}'), munich);
        assert.deepEqual(combined('[48.1374, 11.5755]'), munich);
        // GeoJSON: longitude first
        assert.deepEqual(combined('{"type": "Point", "coordinates": [11.5755, 48.1374]}'), munich);
        assert.equal(combined('48.1374'), null);
        assert.equal(combined('{"lat": 48.1}'), null);
        assert.equal(combined('{broken'), null);
    });

    it('sends only what can be a position', () => {
        assert.deepEqual(makePosition(48.13741234567, 11.5755, 'state', 1000), { lat: 48.137412, lon: 11.5755, source: 'state', ts: 1000 });
        assert.deepEqual(makePosition(48.1374, 11.5755, 'system'), { lat: 48.1374, lon: 11.5755, source: 'system' });
        // no fix
        assert.equal(makePosition(0, 0, 'state'), null);
        assert.equal(makePosition(91, 11, 'state'), null);
        assert.equal(makePosition(48, 181, 'state'), null);
        assert.equal(makePosition(null, 11, 'state'), null);
    });
});

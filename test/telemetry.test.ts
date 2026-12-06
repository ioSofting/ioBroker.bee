import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
    MAX_BATCH_SAMPLES,
    normalizeTelemetry,
    unpackBatch,
    type SampleBatch,
    type SampleGroup,
    type TelemetrySettings,
} from '../src/lib/protocol';
import {
    haversine,
    keyOf,
    ownValue,
    ownValueSettings,
    packRows,
    readOwnValues,
    sampleFields,
    SampleBuffer,
    Telemetry,
    telemetryInfo,
    type SampleRow,
    type TelemetryDeps,
} from '../src/lib/telemetry';
import type { Timers } from '../src/lib/util';

const temp = mkdtempSync(join(tmpdir(), 'bee-telemetry-'));
after(() => rmSync(temp, { recursive: true, force: true }));
let files = 0;
const newFile = (): string => join(temp, `samples-${++files}.jsonl`);

const silent = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    silly() {},
    level: 'info',
} as unknown as ioBroker.Logger;

const MINUTE = 60_000;
/** Let the promises of a tick run out (measuring, the buffer, publishing) */
const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) {
        await new Promise(r => setImmediate(r));
    }
};

/**
 * Timers on a clock of the test; a timer fires `late` ms after its time, as real ones do. The timers run on a
 * monotonic clock, the wall clock may jump (jump).
 */
class FakeClock {
    late = 0;
    private mono = 0;
    private offset: number;
    private seq = 0;
    private list: { id: number; at: number; every?: number; cb: () => void }[] = [];

    constructor(start: number) {
        this.offset = start;
    }

    /** The wall clock (Date.now) */
    get now(): number {
        return this.mono + this.offset;
    }

    /** The wall clock jumps (NTP, a clock set by hand); the timers do not */
    jump(ms: number): void {
        this.offset += ms;
    }

    readonly timers: Timers = {
        setTimeout: (cb, ms, ...args) => this.add(() => cb(...args), ms) as unknown as ioBroker.Timeout,
        clearTimeout: id => this.remove(id as unknown as number),
        setInterval: (cb, ms, ...args) => this.add(() => cb(...args), ms, ms) as unknown as ioBroker.Interval,
        clearInterval: id => this.remove(id as unknown as number),
    };

    private add(cb: () => void, ms: number, every?: number): number {
        const id = ++this.seq;
        this.list.push({ id, at: this.mono + ms, every, cb });
        return id;
    }

    private remove(id: number | undefined): void {
        this.list = this.list.filter(t => t.id !== id);
    }

    /** Runs the timers up to `ms` from now */
    async advance(ms: number): Promise<void> {
        const end = this.mono + ms;
        for (;;) {
            const next = this.list.filter(t => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
            if (!next) {
                break;
            }
            this.mono = Math.max(this.mono, next.at + this.late);
            if (next.every) {
                next.at += next.every;
            } else {
                this.remove(next.id);
            }
            next.cb();
            await settle();
        }
        this.mono = Math.max(this.mono, end);
    }
}

const settings = (
    sample: Partial<Record<SampleGroup, number>>,
    send: number,
    more: Partial<TelemetrySettings> = {},
): TelemetrySettings =>
    normalizeTelemetry({
        link: 'radio',
        sample: { system: 0, disk: 0, temperature: 0, position: 0, signal: 0, own: 0, ...sample },
        send,
        ...more,
    })!;

interface Sent {
    samples: SampleBatch | undefined;
    part: number;
    at: number;
}

/** A telemetry on a fake clock; measure gives fixed values, publish records */
function setup(
    o: {
        start?: number;
        file?: string;
        measure?: TelemetryDeps['measure'];
        publish?: (samples: SampleBatch | undefined, part: number) => boolean;
        fields?: Record<string, number>;
        cap?: number;
        heartbeatMs?: number;
    } = {},
): { clock: FakeClock; telemetry: Telemetry; sent: Sent[]; measured: { group: SampleGroup; at: number }[] } {
    const clock = new FakeClock(o.start ?? Date.UTC(2026, 11, 6, 10, 2, 17, 500));
    const sent: Sent[] = [];
    const measured: { group: SampleGroup; at: number }[] = [];
    const telemetry = new Telemetry({
        file: o.file ?? newFile(),
        timers: clock.timers,
        log: silent,
        heartbeatMs: o.heartbeatMs ?? 60 * MINUTE,
        now: () => clock.now,
        cap: o.cap,
        measure: async group => {
            measured.push({ group, at: clock.now });
            if (o.measure) {
                return o.measure(group);
            }
            const values: Record<SampleGroup, Record<string, number | null> | null> = {
                system: { uptime: 1000, load: 0.4567, cpu: 12.34, memFree: 512_345_678, logErrors: 0 },
                disk: { diskFree: 9_876_543_210, sdWrites: 42 },
                temperature: { temperature: 48.26 },
                position: null,
                signal: null,
                own: null,
            };
            return values[group];
        },
        fields: () => o.fields ?? sampleFields({ own: [], position: true }),
        publish: (samples, part) => {
            sent.push({ samples, part, at: clock.now });
            return Promise.resolve(o.publish ? o.publish(samples, part) : true);
        },
    });
    return { clock, telemetry, sent, measured };
}

describe('measuring and sending for slow links', () => {
    it('measures each group on whole multiples of its interval, at the time of the minute, not of the timer', async () => {
        const { clock, telemetry, sent } = setup();
        clock.late = 1234;
        await telemetry.start(settings({ system: 300, disk: 900 }, 3600));
        await clock.advance(30 * MINUTE);
        const rows = telemetry.buffer.rows;
        const base = Date.UTC(2026, 11, 6, 10, 0);
        assert.deepEqual(
            rows.map(r => (r.t - base) / MINUTE),
            [5, 10, 15, 20, 25, 30],
        );
        for (const r of rows) {
            assert.equal(r.t % (300 * 1000), 0);
            assert.equal('diskFree' in r.v, r.t % (900 * 1000) === 0, `disk at ${new Date(r.t).toISOString()}`);
            // rounded to the decimals of SAMPLE_FIELDS
            assert.equal(r.v.load, 0.46);
            assert.equal(r.v.memFree, 512_000_000);
        }
        // the groups fall on the same times: one row at 10:15 with both
        assert.deepEqual(Object.keys(rows[2].v).sort(), [
            'cpu',
            'diskFree',
            'load',
            'logErrors',
            'memFree',
            'sdWrites',
            'uptime',
        ]);
        // nothing sent before 11:00
        assert.equal(sent.length, 0);
        await clock.advance(30 * MINUTE);
        assert.equal(sent.length, 1);
        const { times, fields } = unpackBatch(sent[0].samples!);
        assert.deepEqual(
            times.map(t => (t - base) / MINUTE),
            [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60],
        );
        assert.deepEqual(fields.diskFree, [null, null, 9877e6, null, null, 9877e6, null, null, 9877e6, null, null, 9877e6]);
        assert.equal(fields.cpu[0], 12.3);
        assert.equal(telemetry.buffer.rows.length, 0);
        await telemetry.stop();
    });

    it('a group with interval 0 is not measured, and a minute is measured once', async () => {
        const { clock, telemetry, measured } = setup();
        await telemetry.start(settings({ system: 60, temperature: 0 }, 300));
        await clock.advance(5 * MINUTE);
        assert.ok(measured.every(m => m.group === 'system'));
        assert.equal(measured.length, 5);
        await telemetry.stop();
    });

    it('keeps a new position only after a move of minDistance', async () => {
        const lat0 = 48.1374;
        const north = (m: number): { lat: number; lon: number } => ({ lat: lat0 + m / 111_195.08, lon: 11.5755 });
        // meters to the north at the samples: 0, 10, 60, 70 (10 from 60), 200, no fix, 205
        const track: ({ lat: number; lon: number } | null)[] = [0, 10, 60, 70, 200].map(north);
        track.push(null, north(205));
        let i = 0;
        const { clock, telemetry } = setup({
            start: Date.UTC(2026, 11, 6, 10, 0, 30),
            measure: async group => {
                if (group !== 'position') {
                    return null;
                }
                const p = track[i++];
                return { lat: p?.lat ?? null, lon: p?.lon ?? null };
            },
        });
        await telemetry.start(settings({ position: 60 }, 3600, { minDistance: 50 }));
        await clock.advance(7 * MINUTE);
        const kept = telemetry.buffer.rows.map(r => Math.round((r.v.lat - lat0) * 111_195.08));
        assert.deepEqual(kept, [0, 60, 200]);
        assert.equal(i, 7);
        await telemetry.stop();
        assert.ok(Math.abs(haversine(north(0), north(100)) - 100) < 0.01);
        // Munich - Berlin
        assert.equal(Math.round(haversine({ lat: 48.1374, lon: 11.5755 }, { lat: 52.52, lon: 13.405 }) / 1000), 504);
    });

    it('with minDistance 0 every position is kept', async () => {
        let n = 0;
        const { clock, telemetry } = setup({
            start: Date.UTC(2026, 11, 6, 10, 0, 30),
            measure: async group => (group === 'position' ? { lat: 48.1374 + n++ * 1e-7, lon: 11.5755 } : null),
        });
        await telemetry.start(settings({ position: 60 }, 3600, { minDistance: 0 }));
        await clock.advance(3 * MINUTE);
        assert.equal(telemetry.buffer.rows.length, 3);
        await telemetry.stop();
    });

    it('a full buffer drops the oldest and reports how many', async () => {
        const { clock, telemetry, sent } = setup({ start: Date.UTC(2026, 11, 6, 10, 0, 30), cap: 3 });
        await telemetry.start(settings({ system: 60 }, 300));
        await clock.advance(4 * MINUTE + 10_000);
        assert.equal(telemetry.buffer.rows.length, 3);
        assert.equal(telemetry.buffer.dropped, 1);
        await clock.advance(MINUTE);
        assert.equal(sent.length, 1);
        const batch = sent[0].samples!;
        assert.equal(batch.dropped, 2);
        assert.deepEqual(
            unpackBatch(batch).times.map(t => new Date(t).toISOString().slice(11, 16)),
            ['10:03', '10:04', '10:05'],
        );
        assert.equal(telemetry.buffer.dropped, 0);
        // the dropped since the batch before
        await clock.advance(5 * MINUTE);
        assert.equal(sent[1].samples!.dropped, 2);
        await telemetry.stop();
    });

    it('keeps the samples across a restart, also what went out', async () => {
        const file = newFile();
        const first = setup({ file, start: Date.UTC(2026, 11, 6, 10, 0, 30) });
        await first.telemetry.start(settings({ system: 60 }, 300));
        await first.clock.advance(7 * MINUTE);
        // 10:01 .. 10:05 went out at 10:05, 10:06 and 10:07 wait
        assert.equal(first.sent.length, 1);
        assert.equal(first.telemetry.buffer.rows.length, 2);
        await first.telemetry.stop();

        const second = setup({ file, start: Date.UTC(2026, 11, 6, 10, 7, 40) });
        await second.telemetry.start(settings({ system: 60 }, 300));
        assert.deepEqual(
            second.telemetry.buffer.rows.map(r => new Date(r.t).toISOString().slice(11, 16)),
            ['10:06', '10:07'],
        );
        assert.equal(second.telemetry.buffer.rows[0].v.load, 0.46);
        // a line cut by a power loss is left out
        appendFileSync(file, '{"t":17650');
        await second.telemetry.stop();
        const third = new SampleBuffer(file);
        await third.load();
        assert.equal(third.rows.length, 2);
    });

    it('writes the file anew once most of it is history, and removes it when empty', async () => {
        const file = newFile();
        const buffer = new SampleBuffer(file);
        for (let i = 1; i <= 300; i++) {
            buffer.push(i * MINUTE, { load: i });
        }
        buffer.shiftUntil(250 * MINUTE, 0);
        buffer.tidy();
        await buffer.settled();
        const lines = readFileSync(file, 'utf8').trim().split('\n');
        // the count of the dropped, then the 50 left
        assert.equal(lines.length, 51);
        assert.deepEqual(JSON.parse(lines[0]), { dropped: 0 });
        const again = new SampleBuffer(file);
        await again.load();
        assert.equal(again.rows.length, 50);
        assert.equal(again.rows[0].t, 251 * MINUTE);
        again.shiftUntil(300 * MINUTE, 0);
        again.tidy();
        await again.settled();
        assert.equal(existsSync(file), false);
    });

    it('sends at most MAX_BATCH_SAMPLES times per message, more in further messages', async () => {
        const { telemetry, sent } = setup({ heartbeatMs: 24 * 60 * MINUTE });
        await telemetry.start(null);
        const n = 2 * MAX_BATCH_SAMPLES + 120;
        for (let i = 0; i < n; i++) {
            telemetry.buffer.push(Date.UTC(2026, 10, 1) + i * MINUTE, { load: (i % 100) / 100 });
        }
        await telemetry.send();
        assert.deepEqual(
            sent.map(s => [s.part, unpackBatch(s.samples!).times.length]),
            [
                [0, MAX_BATCH_SAMPLES],
                [1, MAX_BATCH_SAMPLES],
                [2, 120],
            ],
        );
        const all = sent.flatMap(s => unpackBatch(s.samples!).times);
        assert.equal(all.length, n);
        assert.equal(all[n - 1], Date.UTC(2026, 10, 1) + (n - 1) * MINUTE);
        assert.equal(telemetry.buffer.rows.length, 0);
        await telemetry.stop();
    });

    it('keeps the samples when the message does not go out', async () => {
        let answers = [false];
        const { telemetry, sent } = setup({ publish: () => answers.shift() ?? true });
        await telemetry.start(null);
        const n = MAX_BATCH_SAMPLES + 10;
        for (let i = 0; i < n; i++) {
            telemetry.buffer.push(Date.UTC(2026, 10, 1) + i * MINUTE, { load: 1 });
        }
        await telemetry.send();
        assert.equal(sent.length, 1);
        assert.equal(telemetry.buffer.rows.length, n);
        // the first goes out, the second not: only the first part leaves the buffer
        answers = [true, false];
        await telemetry.send();
        assert.equal(telemetry.buffer.rows.length, 10);
        await telemetry.send();
        assert.equal(telemetry.buffer.rows.length, 0);
        assert.equal(unpackBatch(sent[sent.length - 1].samples!).times.length, 10);
        await telemetry.stop();
    });

    it('on connect only what is due goes out', async () => {
        const { clock, telemetry, sent } = setup({ start: Date.UTC(2026, 11, 6, 10, 0, 30) });
        await telemetry.start(settings({ system: 300 }, 3600));
        await clock.advance(20 * MINUTE);
        assert.equal(telemetry.buffer.rows.length, 4);
        // the heartbeat on connect: the values of now, no samples (the next time to send is 11:00)
        await telemetry.send();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].samples, undefined);
        assert.equal(telemetry.buffer.rows.length, 4);
        // at 11:00 they go out; the next connect has none due
        await clock.advance(40 * MINUTE);
        assert.equal(sent.length, 2);
        sent.length = 0;
        await telemetry.send();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].samples, undefined);
        await telemetry.stop();
    });

    it('a send that failed at its time goes out with the heartbeat on the next connect', async () => {
        let online = false;
        const { clock, telemetry, sent } = setup({
            start: Date.UTC(2026, 11, 6, 10, 0, 30),
            publish: () => online,
        });
        await telemetry.start(settings({ system: 300 }, 3600));
        await clock.advance(70 * MINUTE);
        assert.equal(sent.length, 1);
        assert.equal(telemetry.buffer.rows.length, 14);
        online = true;
        await telemetry.send();
        // 10:05 .. 11:00 were due, 11:05 and 11:10 wait for 12:00
        assert.equal(unpackBatch(sent[1].samples!).times.length, 12);
        assert.equal(telemetry.buffer.rows.length, 2);
        await telemetry.stop();
    });

    it('new settings restart the timers; the same settings change nothing', async () => {
        const { clock, telemetry, measured } = setup({ start: Date.UTC(2026, 11, 6, 10, 0, 30) });
        const radio = settings({ system: 900 }, 3600);
        await telemetry.start(radio);
        assert.equal(telemetry.apply(settings({ system: 900 }, 3600)), false);
        await clock.advance(10 * MINUTE);
        assert.equal(measured.length, 0);
        assert.equal(telemetry.apply(settings({ system: 60 }, 300)), true);
        await clock.advance(3 * MINUTE);
        assert.equal(measured.length, 3);
        assert.deepEqual(telemetry.applied, settings({ system: 60 }, 300));
        await telemetry.stop();
    });

    it('a clock that went back measures nothing until it is past the last sample', async () => {
        const { clock, telemetry } = setup({ start: Date.UTC(2026, 11, 6, 10, 0, 30) });
        await telemetry.start(settings({ system: 60 }, 3600));
        await clock.advance(3 * MINUTE);
        // 10:03:30 -> 09:53:30: the ticks of 09:54 .. 10:03 measure nothing
        clock.jump(-10 * MINUTE);
        await clock.advance(5 * MINUTE);
        assert.equal(telemetry.buffer.rows.length, 3);
        await clock.advance(10 * MINUTE);
        assert.equal(telemetry.buffer.rows.length, 8);
        const times = telemetry.buffer.rows.map(r => r.t);
        assert.deepEqual(times, [...times].sort((a, b) => a - b));
        await telemetry.stop();
    });

    it('without settings of the portal: the heartbeat of the instance and no samples, as before', async () => {
        const file = newFile();
        const { clock, telemetry, sent, measured } = setup({ file, heartbeatMs: 60 * MINUTE });
        await telemetry.start(null);
        assert.equal(telemetry.apply(null), false);
        await clock.advance(3 * 60 * MINUTE + 1000);
        assert.deepEqual(
            sent.map(s => [s.samples, s.part]),
            [
                [undefined, 0],
                [undefined, 0],
                [undefined, 0],
            ],
        );
        assert.equal(measured.length, 0);
        await telemetry.stop();
        assert.equal(existsSync(file), false);
    });

    it('samples left when the portal drops the settings go with the next heartbeat', async () => {
        const { clock, telemetry, sent } = setup({ start: Date.UTC(2026, 11, 6, 10, 0, 30), heartbeatMs: 60 * MINUTE });
        await telemetry.start(settings({ system: 300 }, 3600));
        await clock.advance(20 * MINUTE);
        assert.equal(telemetry.apply(null), true);
        await clock.advance(60 * MINUTE);
        assert.equal(sent.length, 1);
        assert.equal(unpackBatch(sent[0].samples!).times.length, 4);
        assert.equal(telemetry.buffer.rows.length, 0);
        await telemetry.stop();
    });
});

describe('values of the owner', () => {
    it('numbers only: true and false as 1 and 0, anything else no value', () => {
        assert.equal(ownValue(12.75), 12.75);
        assert.equal(ownValue(0), 0);
        assert.equal(ownValue(true), 1);
        assert.equal(ownValue(false), 0);
        assert.equal(ownValue('12.5'), null);
        assert.equal(ownValue(null), null);
        assert.equal(ownValue(undefined), null);
        assert.equal(ownValue(NaN), null);
        assert.equal(ownValue(Infinity), null);
        assert.equal(ownValue({ val: 1 }), null);
    });

    it('a key from the name if none is set, unique, at most MAX_OWN_VALUES', () => {
        assert.equal(keyOf('Spannung Bätterie (V)'), 'spannung_baetterie_v');
        assert.equal(keyOf('Füllstand Größe'), 'fuellstand_groesse');
        assert.equal(keyOf('Crème brûlée'), 'creme_brulee');
        assert.equal(keyOf('---'), 'value');
        assert.equal(keyOf('a'.repeat(40)).length, 32);
        const own = ownValueSettings([
            { stateId: 'victron.0.voltage', name: 'Spannung', unit: 'V', decimals: 1 },
            { stateId: 'victron.0.current', name: 'Spannung' },
            { stateId: 'tank.0.level', name: 'Tank', key: 'tank_level', unit: ' ', decimals: '' },
            { stateId: 'pump.0.on', name: 'Pumpe', key: 'Pumpe an!' },
            { stateId: '', name: 'no state' },
            { stateId: 'x.0.y', name: 'Wrong decimals', decimals: 9 },
        ]);
        assert.deepEqual(own, [
            { stateId: 'victron.0.voltage', key: 'spannung', name: 'Spannung', unit: 'V', decimals: 1 },
            { stateId: 'victron.0.current', key: 'spannung_2', name: 'Spannung', decimals: 2 },
            { stateId: 'tank.0.level', key: 'tank_level', name: 'Tank', decimals: 2 },
            { stateId: 'pump.0.on', key: 'pumpe_an', name: 'Pumpe', decimals: 2 },
            { stateId: 'x.0.y', key: 'wrong_decimals', name: 'Wrong decimals', decimals: 2 },
        ]);
        const many = ownValueSettings(Array.from({ length: 25 }, (_, i) => ({ stateId: `s.0.v${i}`, name: 'Wert' })));
        assert.equal(many.length, 20);
        assert.equal(new Set(many.map(v => v.key)).size, 20);
        assert.deepEqual(ownValueSettings('nonsense'), []);
    });

    it('measured as own.<key>; a state that cannot be read has no value', async () => {
        const own = ownValueSettings([
            { stateId: 'a.0.num', name: 'Num' },
            { stateId: 'a.0.bool', name: 'Bool' },
            { stateId: 'a.0.text', name: 'Text' },
            { stateId: 'a.0.gone', name: 'Gone' },
            { stateId: 'a.0.broken', name: 'Broken' },
        ]);
        const states: Record<string, unknown> = { 'a.0.num': 3.14159, 'a.0.bool': true, 'a.0.text': 'on' };
        const values = await readOwnValues(own, async id => {
            if (id === 'a.0.broken') {
                throw new Error('no');
            }
            return id in states ? { val: states[id] } : null;
        });
        assert.deepEqual(values, {
            'own.num': 3.14159,
            'own.bool': 1,
            'own.text': null,
            'own.gone': null,
            'own.broken': null,
        });
    });

    it('go out with their decimals, and only while listed; the position only while allowed', async () => {
        const own = ownValueSettings([{ stateId: 'a.0.v', name: 'Volt', decimals: 3 }]);
        const fields = sampleFields({ own, position: false });
        assert.equal(fields['own.volt'], 3);
        assert.equal(fields.lat, undefined);
        assert.equal(fields.load, 2);
        const rows: SampleRow[] = [
            { t: 1000, v: { 'own.volt': 12.34567, 'own.gone': 5, lat: 48.1 } },
            { t: 61_000, v: { lat: 48.2 } },
            { t: 121_000, v: { 'own.volt': 12.5 } },
        ];
        const batch = packRows(rows, fields)!;
        const { times, fields: series } = unpackBatch(batch);
        assert.deepEqual(times, [1000, 121_000]);
        assert.deepEqual(Object.keys(series), ['own.volt']);
        assert.deepEqual(series['own.volt'], [12.346, 12.5]);
        assert.equal(batch.s['own.volt'].d, 3);
        assert.equal(packRows([{ t: 1000, v: { lat: 48.1 } }], fields), undefined);
    });

    it('a sample of the group own goes into the buffer with its decimals', async () => {
        const own = ownValueSettings([{ stateId: 'a.0.v', name: 'Volt', decimals: 1 }]);
        const { clock, telemetry } = setup({
            start: Date.UTC(2026, 11, 6, 10, 0, 30),
            fields: sampleFields({ own, position: false }),
            measure: async group => (group === 'own' ? { 'own.volt': 12.3456, 'own.other': 1 } : null),
        });
        await telemetry.start(settings({ own: 60 }, 3600));
        await clock.advance(MINUTE);
        assert.deepEqual(telemetry.buffer.rows[0].v, { 'own.volt': 12.3 });
        await telemetry.stop();
    });
});

describe('what the inventory says about it', () => {
    it('only own, position, signal and applied', () => {
        const own = ownValueSettings([{ stateId: 'a.0.v', name: 'Volt', unit: 'V' }, { stateId: 'a.0.w', name: 'W' }]);
        const applied = settings({ system: 300 }, 3600);
        assert.deepEqual(telemetryInfo({ own, position: true, signal: false, applied }), {
            own: [{ key: 'volt', name: 'Volt', unit: 'V' }, { key: 'w', name: 'W' }],
            position: true,
            signal: false,
            applied,
        });
        assert.deepEqual(Object.keys(telemetryInfo({ own: [], position: false, signal: true, applied: null })), [
            'own',
            'position',
            'signal',
            'applied',
        ]);
    });
});

describe('the file of the buffer', () => {
    it('replays sent and dropped as it happened', async () => {
        const file = newFile();
        writeFileSync(
            file,
            [
                { dropped: 4 },
                { t: 60_000, v: { load: 1 } },
                { t: 120_000, v: { load: 2 } },
                { t: 180_000, v: { load: 3 } },
                { sent: 2, reported: 4 },
                { t: 240_000, v: { load: 4 } },
            ]
                .map(e => JSON.stringify(e))
                .join('\n'),
        );
        const buffer = new SampleBuffer(file, 3);
        await buffer.load();
        assert.deepEqual(
            buffer.rows.map(r => r.t),
            [180_000, 240_000],
        );
        assert.equal(buffer.dropped, 0);
    });
});

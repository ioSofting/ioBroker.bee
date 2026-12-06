import { appendFile, readFile, rename, rm, writeFile } from 'node:fs/promises';
import {
    MAX_BATCH_SAMPLES,
    MAX_OWN_VALUES,
    OWN_VALUE_KEY,
    packBatch,
    SAMPLE_FIELDS,
    SAMPLE_GROUPS,
    sameJson,
    type OwnValue,
    type SampleBatch,
    type SampleGroup,
    type TelemetryInfo,
    type TelemetrySettings,
} from './protocol';
import type { Timers } from './util';

/**
 * Measuring often and sending rarely, for slow links (radio, metered mobile), as the portal sets it per asset
 * (DesiredMessage.telemetry). A tick on every full minute of the clock measures each group whose interval divides
 * the time, so the groups fall on the same times; the samples wait in a buffer that survives a restart and go out
 * every `send` seconds, packed, with the state message (StateMessage.samples). A sample leaves the buffer only once
 * the broker acknowledged the message that carried it.
 *
 * Without settings of the portal everything stays as before: a heartbeat at the interval of the instance, no samples.
 */

/** Most sample times the agent keeps; beyond that the oldest go and are counted (SampleBatch.dropped) */
export const MAX_BUFFERED = 20_000;
const MINUTE = 60_000;

/** One sample time: the values measured then, rounded to their decimals */
export interface SampleRow {
    t: number;
    v: Record<string, number>;
}

/** A value of the owner as set in the instance (table "Eigene Werte"), see OwnValue */
export interface OwnValueSetting extends OwnValue {
    stateId: string;
    /** Decimals in the samples (SampleSeries.d) */
    decimals: number;
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** A value rounded to d decimals (d < 0: to tens, hundreds, ...) */
export function roundTo(x: number, d: number): number {
    return d >= 0 ? Math.round(x * 10 ** d) / 10 ** d : Math.round(x / 10 ** -d) * 10 ** -d;
}

/** Meters between two positions (haversine, mean radius of the earth) */
export function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLon = (b.lon - a.lon) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A key for "own.<key>" from a name: a-z, 0-9 and _, at most 32 */
export function keyOf(name: string): string {
    const key = name
        .toLowerCase()
        .replace(/ä/g, 'ae')
        .replace(/ö/g, 'oe')
        .replace(/ü/g, 'ue')
        .replace(/ß/g, 'ss')
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 32)
        .replace(/_+$/, '');
    return key || 'value';
}

/**
 * The values of the owner that can be measured: with a state, a key (OWN_VALUE_KEY: the one set, else made from the
 * name; unique), at most MAX_OWN_VALUES
 *
 * @param raw the table of the instance
 */
export function ownValueSettings(raw: unknown): OwnValueSetting[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const used = new Set<string>();
    const out: OwnValueSetting[] = [];
    for (const r of raw as Record<string, unknown>[]) {
        const stateId = typeof r?.stateId === 'string' ? r.stateId.trim() : '';
        if (!stateId || out.length >= MAX_OWN_VALUES) {
            continue;
        }
        const name = (typeof r.name === 'string' && r.name.trim() ? r.name.trim() : stateId).slice(0, 100);
        const given = typeof r.key === 'string' ? r.key.trim() : '';
        let key = OWN_VALUE_KEY.test(given) ? given : keyOf(given || name);
        for (let n = 2; used.has(key); n++) {
            key = `${key.replace(/_\d+$/, '').slice(0, 32 - `_${n}`.length)}_${n}`;
        }
        used.add(key);
        const unit = typeof r.unit === 'string' ? r.unit.trim().slice(0, 20) : '';
        const d = r.decimals === '' || r.decimals === null || r.decimals === undefined ? NaN : Number(r.decimals);
        out.push({
            stateId,
            key,
            name,
            ...(unit ? { unit } : {}),
            decimals: Number.isInteger(d) && d >= -6 && d <= 6 ? d : 2,
        });
    }
    return out;
}

/** A value of the owner as a number: numbers as they are, true and false as 1 and 0, anything else none */
export function ownValue(val: unknown): number | null {
    if (typeof val === 'boolean') {
        return val ? 1 : 0;
    }
    return finite(val) ? val : null;
}

/**
 * The values of the owner now, as "own.<key>"
 *
 * @param own the values set in the instance
 * @param read reads a state
 */
export async function readOwnValues(
    own: OwnValueSetting[],
    read: (id: string) => Promise<{ val: unknown } | null | undefined>,
): Promise<Record<string, number | null>> {
    const out: Record<string, number | null> = {};
    for (const o of own) {
        try {
            out[`own.${o.key}`] = ownValue((await read(o.stateId))?.val);
        } catch {
            out[`own.${o.key}`] = null;
        }
    }
    return out;
}

/**
 * The fields that may go out now, with their decimals: the position only while the owner allows it, the values of
 * the owner only while they are in the table. Samples of others stay unsent.
 */
export function sampleFields(o: { own: OwnValueSetting[]; position: boolean }): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [group, fields] of Object.entries(SAMPLE_FIELDS)) {
        if (group !== 'position' || o.position) {
            Object.assign(out, fields);
        }
    }
    for (const v of o.own) {
        out[`own.${v.key}`] = v.decimals;
    }
    return out;
}

/** What the inventory says about it: nothing that changes with the samples, it goes over the slow link */
export function telemetryInfo(o: {
    own: OwnValueSetting[];
    position: boolean;
    signal: boolean;
    applied: TelemetrySettings | null;
}): TelemetryInfo {
    return {
        own: o.own.map(({ key, name, unit }) => ({ key, name, ...(unit ? { unit } : {}) })),
        position: o.position,
        signal: o.signal,
        applied: o.applied,
    };
}

/**
 * Samples to one SampleBatch with the decimals of `fields`; times without any field of these are left out
 *
 * @returns undefined if nothing of them may go out
 */
export function packRows(rows: SampleRow[], fields: Record<string, number>): SampleBatch | undefined {
    const allowed = (k: string): boolean => Object.prototype.hasOwnProperty.call(fields, k);
    const keep = rows.filter(r => Object.keys(r.v).some(allowed));
    if (!keep.length) {
        return undefined;
    }
    const keys = [...new Set(keep.flatMap(r => Object.keys(r.v)))].filter(allowed);
    return packBatch(
        keep.map(r => r.t),
        Object.fromEntries(keys.map(k => [k, { d: fields[k], values: keep.map(r => r.v[k]) }])),
    );
}

/** A line of the file of the buffer */
type BufferEntry = SampleRow | { sent: number; reported: number } | { dropped: number };

/**
 * The samples not sent yet, oldest first, in memory and in a file in the data folder of the instance. The file is a
 * log of lines (JSON): a sample time, or how many of the oldest went out. A tick appends at most one line a minute,
 * so a long time offline does not write the whole buffer again and again (SD cards); once most lines are history, the
 * file is written anew. A restart reads it line by line, as it happened.
 */
export class SampleBuffer {
    rows: SampleRow[] = [];
    /** Dropped because the buffer was full and not reported yet */
    dropped = 0;
    /** Lines in the file */
    private lines = 0;
    private writing: Promise<void> = Promise.resolve();

    constructor(
        private readonly file: string,
        private readonly cap = MAX_BUFFERED,
        private readonly onError: (e: Error) => void = () => {},
    ) {}

    /** Reads the file of a run before */
    async load(): Promise<void> {
        let text: string;
        try {
            text = await readFile(this.file, 'utf8');
        } catch {
            return;
        }
        this.rows = [];
        this.dropped = 0;
        this.lines = 0;
        for (const line of text.split('\n')) {
            if (!line.trim()) {
                continue;
            }
            this.lines++;
            let e: Partial<SampleRow & { sent: number; reported: number; dropped: number }>;
            try {
                e = JSON.parse(line);
            } catch {
                // a line cut by a power loss
                continue;
            }
            if (finite(e.t) && e.v && typeof e.v === 'object') {
                this.add(e.t, e.v);
            } else if (finite(e.sent)) {
                this.remove(e.sent, finite(e.reported) ? e.reported : 0);
            } else if (finite(e.dropped)) {
                this.dropped = e.dropped;
            }
        }
    }

    /**
     * A new sample time
     *
     * @returns false if it is not later than the last one (the clock went back): not kept
     */
    push(t: number, v: Record<string, number>): boolean {
        if (!this.add(t, v)) {
            return false;
        }
        this.append({ t, v });
        return true;
    }

    /**
     * The sample times up to and including t went out, with the count of the dropped ones
     *
     * @returns how many left the buffer
     */
    shiftUntil(t: number, reported: number): number {
        let n = 0;
        while (n < this.rows.length && this.rows[n].t <= t) {
            n++;
        }
        if (n || reported) {
            this.remove(n, reported);
            this.append({ sent: n, reported });
        }
        return n;
    }

    /** Writes the file anew once most of its lines are history; removes it once nothing is left */
    tidy(): void {
        if (!this.lines || (this.rows.length && this.lines < 2 * this.rows.length + 100)) {
            return;
        }
        // what goes into the file is taken now: changes after this are appended after it
        const empty = !this.rows.length && !this.dropped;
        const text = empty ? '' : [{ dropped: this.dropped }, ...this.rows].map(e => `${JSON.stringify(e)}\n`).join('');
        this.lines = empty ? 0 : this.rows.length + 1;
        this.queue(async () => {
            if (empty) {
                await rm(this.file, { force: true });
            } else {
                await writeFile(`${this.file}.tmp`, text, { mode: 0o600 });
                await rename(`${this.file}.tmp`, this.file);
            }
        });
    }

    /** Waits for the writes */
    async settled(): Promise<void> {
        await this.writing;
    }

    private add(t: number, v: Record<string, number>): boolean {
        const last = this.rows[this.rows.length - 1];
        if (last && t <= last.t) {
            return false;
        }
        this.rows.push({ t, v });
        if (this.rows.length > this.cap) {
            const n = this.rows.length - this.cap;
            this.rows.splice(0, n);
            this.dropped += n;
        }
        return true;
    }

    private remove(n: number, reported: number): void {
        this.rows.splice(0, n);
        this.dropped = Math.max(0, this.dropped - reported);
    }

    private append(e: BufferEntry): void {
        this.lines++;
        const line = `${JSON.stringify(e)}\n`;
        this.queue(() => appendFile(this.file, line, { mode: 0o600 }));
    }

    private queue(write: () => Promise<void>): void {
        this.writing = this.writing.then(write).catch(e => this.onError(e as Error));
    }
}

export interface TelemetryDeps {
    /** The file of the buffer */
    file: string;
    timers: Timers;
    log: ioBroker.Logger;
    /** Interval of the heartbeat without settings of the portal (ms) */
    heartbeatMs: number;
    /**
     * Measures a group now. null: not measured (position not allowed, no state for the signal, no values of the
     * owner); a field with null: no value right now
     */
    measure: (group: SampleGroup) => Promise<Record<string, number | null> | null>;
    /** The fields that may go out now, with their decimals (sampleFields) */
    fields: () => Record<string, number>;
    /**
     * Publishes a state message: the values of now, with these samples if any. part: 0 for the first message of a
     * sending, 1, 2, ... for more of the same (more than MAX_BATCH_SAMPLES due)
     *
     * @returns true once the broker acknowledged it
     */
    publish: (samples: SampleBatch | undefined, part: number) => Promise<boolean>;
    /** The clock (ms); tests */
    now?: () => number;
    /** Most sample times kept; tests */
    cap?: number;
}

export class Telemetry {
    readonly buffer: SampleBuffer;
    private settings: TelemetrySettings | null = null;
    private started = false;
    private stopped = false;
    private tickTimer: ioBroker.Timeout | undefined;
    private heartbeatTimer: ioBroker.Interval | undefined;
    private lastTick: number | null = null;
    private ticking = false;
    /** Samples up to this time are due: a time to send passed after they were measured */
    private dueUntil = Infinity;
    /** The last position kept (minDistance) */
    private lastPosition: { lat: number; lon: number } | null = null;
    private sending: Promise<void> = Promise.resolve();
    private sendQueued = false;
    private clockWarned = false;
    private readonly now: () => number;

    constructor(private readonly deps: TelemetryDeps) {
        this.now = deps.now ?? Date.now;
        this.buffer = new SampleBuffer(deps.file, deps.cap ?? MAX_BUFFERED, e =>
            deps.log.warn(`Samples not written to ${deps.file}: ${e.message}`),
        );
    }

    /** The settings followed; null: none of the portal */
    get applied(): TelemetrySettings | null {
        return this.settings;
    }

    /** Reads the samples of the run before and starts with these settings */
    async start(settings: TelemetrySettings | null): Promise<void> {
        await this.buffer.load();
        if (this.buffer.rows.length) {
            this.deps.log.info(`${this.buffer.rows.length} samples from before the restart wait to be sent`);
        }
        this.started = true;
        this.restart(settings);
    }

    /**
     * New settings (normalizeTelemetry); the timers start again
     *
     * @returns false if they are the same as before
     */
    apply(settings: TelemetrySettings | null): boolean {
        if (sameJson(settings, this.settings)) {
            return false;
        }
        if (this.started) {
            this.restart(settings);
        } else {
            this.settings = settings;
        }
        return true;
    }

    /**
     * Sends a state message with the samples that are due (on connect, at the times to send, at the heartbeat). Only
     * one sending at a time; a request while one runs makes one more afterwards.
     */
    send(): Promise<void> {
        if (this.sendQueued) {
            return this.sending;
        }
        this.sendQueued = true;
        this.sending = this.sending.then(async () => {
            this.sendQueued = false;
            try {
                await this.flush();
            } catch (e) {
                this.deps.log.warn(`State message not sent: ${(e as Error).message}`);
            }
        });
        return this.sending;
    }

    /** Stops the timers and waits for the file */
    async stop(): Promise<void> {
        this.stopped = true;
        this.clearTimers();
        this.buffer.tidy();
        await this.buffer.settled();
    }

    private clearTimers(): void {
        this.deps.timers.clearTimeout(this.tickTimer);
        this.deps.timers.clearInterval(this.heartbeatTimer);
        this.tickTimer = undefined;
        this.heartbeatTimer = undefined;
    }

    private restart(settings: TelemetrySettings | null): void {
        this.settings = settings;
        this.clearTimers();
        this.lastTick = null;
        if (this.stopped) {
            return;
        }
        if (settings) {
            // what was measured before the last time to send is due
            const sendMs = settings.send * 1000;
            this.dueUntil = Math.floor(this.now() / sendMs) * sendMs;
            this.schedule(Math.floor(this.now() / MINUTE) * MINUTE);
        } else {
            // as before; samples still in the buffer go with the next heartbeat
            this.dueUntil = Infinity;
            this.heartbeatTimer = this.deps.timers.setInterval(() => void this.send(), this.deps.heartbeatMs);
        }
    }

    /** The tick at the minute after `t` */
    private schedule(t: number): void {
        this.tickTimer = this.deps.timers.setTimeout(() => void this.tick(), Math.max(0, t + MINUTE - this.now()));
    }

    private async tick(): Promise<void> {
        this.tickTimer = undefined;
        const s = this.settings;
        if (this.stopped || !s) {
            return;
        }
        // the full minute this tick is for, even if the timer came a little early or late
        const t = Math.round(this.now() / MINUTE) * MINUTE;
        this.schedule(t);
        const prev = this.lastTick;
        if (prev === t || this.ticking) {
            return;
        }
        this.lastTick = t;
        this.ticking = true;
        try {
            const groups = SAMPLE_GROUPS.filter(g => s.sample[g] > 0 && t % (s.sample[g] * 1000) === 0);
            if (groups.length) {
                await this.sample(t, groups);
            }
            const sendMs = s.send * 1000;
            // a time to send passed: a multiple of `send`, or one skipped (the timer late, the clock moved)
            if (prev === null ? t % sendMs === 0 : Math.floor(t / sendMs) !== Math.floor(prev / sendMs)) {
                this.dueUntil = t;
                void this.send();
            }
        } finally {
            this.ticking = false;
        }
    }

    private async sample(t: number, groups: SampleGroup[]): Promise<void> {
        const fields = this.deps.fields();
        const v: Record<string, number> = {};
        for (const group of groups) {
            let values: Record<string, number | null> | null = null;
            try {
                values = await this.deps.measure(group);
            } catch (e) {
                this.deps.log.debug(`Sample ${group}: ${(e as Error).message}`);
            }
            if (values && group === 'position') {
                values = this.keepPosition(values);
            }
            for (const [k, x] of Object.entries(values ?? {})) {
                if (finite(x) && Object.prototype.hasOwnProperty.call(fields, k)) {
                    v[k] = roundTo(x, fields[k]);
                }
            }
        }
        if (!Object.keys(v).length) {
            return;
        }
        if (this.buffer.push(t, v)) {
            this.clockWarned = false;
        } else if (!this.clockWarned) {
            this.clockWarned = true;
            this.deps.log.info(
                `The clock is before the last sample (${new Date(this.buffer.rows[this.buffer.rows.length - 1].t).toISOString()}): no samples until it is past it`,
            );
        }
    }

    /** A new position only after a move of at least minDistance from the last one kept; the first one always */
    private keepPosition(values: Record<string, number | null>): Record<string, number | null> {
        const { lat, lon } = values;
        if (!finite(lat) || !finite(lon)) {
            return {};
        }
        const min = this.settings?.minDistance ?? 0;
        if (this.lastPosition && min > 0 && haversine(this.lastPosition, { lat, lon }) < min) {
            return {};
        }
        this.lastPosition = { lat, lon };
        return { lat, lon };
    }

    /**
     * One state message with the samples that are due, at most MAX_BATCH_SAMPLES times each, more after it while
     * more are due. Each leaves the buffer once the broker has its message; nothing is lost when it does not go out.
     */
    private async flush(): Promise<void> {
        for (let part = 0; ; part++) {
            const rows = this.buffer.rows;
            let take = 0;
            while (take < rows.length && take < MAX_BATCH_SAMPLES && rows[take].t <= this.dueUntil) {
                take++;
            }
            if (part > 0 && !take) {
                break;
            }
            const last = take ? rows[take - 1].t : null;
            const batch = take ? packRows(rows.slice(0, take), this.deps.fields()) : undefined;
            if (batch && this.buffer.dropped) {
                batch.dropped = this.buffer.dropped;
            }
            if (part > 0 && !batch) {
                // nothing of these may go out any more (the owner took it back): no message for them
                this.buffer.shiftUntil(last!, 0);
                continue;
            }
            if (!(await this.deps.publish(batch, part))) {
                return;
            }
            if (last === null) {
                break;
            }
            this.buffer.shiftUntil(last, batch?.dropped ?? 0);
        }
        this.buffer.tidy();
    }
}

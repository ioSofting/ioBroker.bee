import { EventEmitter } from 'node:events';
import net from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import tls from 'node:tls';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import {
    controlTopic,
    deviceTopic,
    PROTOCOL_VERSION,
    type ControlMessage,
    type DesiredMessage,
    type EnrollResponse,
    type JobMessage,
    type StateMessage,
    type Topic,
} from './protocol';
import { decodePayload, encodePayload, type Timers } from './util';

/**
 * Control channel to the platform broker. MQTT over TLS with the device certificate.
 * Reconnects with exponential backoff up to a daily rhythm: missing network is never
 * a reason to give up. An explicit rejection by the broker is (event "rejected").
 *
 * For slow links: the agent opens the TCP connection itself, so that the bytes on the wire can be counted (see
 * traffic.ts), and offers the TLS session of the previous connection again: a reconnect then needs a short handshake
 * without the certificates. The keepalive can change while the agent runs; it then reconnects without losing a message.
 */

export interface TransportEvents {
    /** planned: a reconnect of the agent itself (new keepalive); the broker kept the session */
    connected: [planned: boolean];
    disconnected: [];
    desired: [DesiredMessage | null];
    control: [ControlMessage];
    job: [JobMessage];
    rejected: [string];
}

export interface TransportOptions {
    keepalive: number;
    log: ioBroker.Logger;
    timers: Timers;
    /** Counts the bytes of the connections to the broker (TrafficMeter) */
    traffic?: { track(socket: net.Socket): void };
}

const MIN_BACKOFF = 10_000;
const MAX_BACKOFF = 24 * 3600_000;
const CONNECT_TIMEOUT = 30_000;
/** Longest wait for the messages in flight before a planned reconnect, and for the new connection after it */
const SWITCH_TIMEOUT = 30_000;

/**
 * CAs the broker certificate may come from: the platform CA handed out at enrollment, plus the
 * public root certificates shipped with Node.js (Mozilla list). So the broker can run with a
 * certificate of the platform CA or of a public CA (e.g. Let's Encrypt), and the public roots
 * are kept up to date with Node.js instead of a copy in this adapter.
 */
export function trustedCas(platformCa: string): string[] {
    return [...tls.rootCertificates, platformCa];
}

/** Host and port of a broker with TLS (mqtts://); null for anything else, which mqtt.js connects as it is */
export function brokerAddress(url: string): { host: string; port: number } | null {
    try {
        const u = new URL(url);
        if (!['mqtts:', 'ssl:', 'tls:'].includes(u.protocol) || !u.hostname) {
            return null;
        }
        return { host: u.hostname.replace(/^\[(.*)\]$/, '$1'), port: Number(u.port) || 8883 };
    } catch {
        return null;
    }
}

interface Connection {
    client: MqttClient;
    /** Resolves when the connection closed */
    closed: Promise<false>;
    keepalive: number;
}

export class Transport extends EventEmitter<TransportEvents> {
    private conn: Connection | null = null;
    /** The TCP connection being made for the next client */
    private pending: net.Socket | null = null;
    private backoff = MIN_BACKOFF;
    private timer: ioBroker.Timeout | undefined;
    private stopped = false;
    private keepalive: number;
    /** The TLS session of the last connection, offered again on the next one (kept in memory only) */
    private session: Buffer | undefined;
    /** A planned reconnect is going on: messages wait for the new connection */
    private switching: Promise<void> | null = null;

    constructor(
        private readonly creds: EnrollResponse,
        private readonly opts: TransportOptions,
    ) {
        super();
        this.keepalive = opts.keepalive;
    }

    get connected(): boolean {
        return !!this.conn?.client.connected;
    }

    start(): void {
        this.stopped = false;
        this.connect(false);
    }

    async stop(): Promise<void> {
        this.stopped = true;
        this.opts.timers.clearTimeout(this.timer);
        this.timer = undefined;
        this.pending?.destroy();
        this.pending = null;
        const client = this.conn?.client;
        this.conn = null;
        if (client) {
            // regular disconnect: publish offline ourselves, the Last Will only fires on connection loss
            if (client.connected) {
                await client
                    .publishAsync(this.topic('state'), encodePayload(this.offline()), { qos: 1 })
                    .catch(() => {});
            }
            await client.endAsync().catch(() => {});
        }
    }

    /**
     * The keepalive of MQTT in seconds. A change while connected reconnects at once (planned: a regular disconnect
     * after the messages in flight, then the new connection; messages published meanwhile wait for it). While not
     * connected, the next connection takes it.
     */
    setKeepalive(seconds: number): void {
        if (!(seconds > 0) || seconds === this.keepalive) {
            return;
        }
        this.keepalive = seconds;
        if (this.conn?.client.connected) {
            void this.switchConnection();
        }
    }

    private topic(t: Topic): string {
        return deviceTopic(this.creds.tenantId, this.creds.deviceId, t);
    }

    private offline(): StateMessage {
        return { v: PROTOCOL_VERSION, ts: Date.now(), online: false };
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.timer) {
            return;
        }
        const delay = Math.round(this.backoff * (0.8 + Math.random() * 0.4));
        this.opts.log.info(`Broker not reachable, next attempt in ${Math.round(delay / 1000)} s`);
        this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF);
        this.timer = this.opts.timers.setTimeout(() => {
            this.timer = undefined;
            this.connect(false);
        }, delay);
    }

    /** Opens the TCP connection to the broker, then MQTT over TLS on it */
    private connect(planned: boolean): void {
        if (this.stopped) {
            return;
        }
        const address = brokerAddress(this.creds.mqttUrl);
        if (!address) {
            this.startClient(undefined, planned);
            return;
        }
        const raw = net.connect(address);
        this.pending = raw;
        this.opts.traffic?.track(raw);
        raw.setTimeout(CONNECT_TIMEOUT, () => raw.destroy(new Error('connect timeout')));
        const failed = (err?: Error): void => {
            if (this.pending !== raw) {
                return;
            }
            this.pending = null;
            raw.destroy();
            this.opts.log.debug(`MQTT: ${err?.message || 'connection closed'}`);
            this.emit('disconnected');
            this.scheduleReconnect();
        };
        raw.once('error', failed);
        raw.once('close', () => failed());
        raw.once('connect', () => {
            if (this.pending !== raw) {
                raw.destroy();
                return;
            }
            this.pending = null;
            raw.setTimeout(0);
            raw.removeListener('error', failed);
            this.startClient(raw, planned);
        });
    }

    private startClient(raw: net.Socket | undefined, planned: boolean): void {
        const keepalive = this.keepalive;
        const options: IClientOptions & Pick<tls.ConnectionOptions, 'socket' | 'session'> = {
            clientId: this.creds.deviceId,
            key: this.creds.key,
            cert: this.creds.cert,
            ca: trustedCas(this.creds.ca),
            rejectUnauthorized: true,
            protocolVersion: 4,
            clean: false,
            keepalive,
            reconnectPeriod: 0,
            connectTimeout: 30_000,
            will: { topic: this.topic('state'), payload: encodePayload(this.offline()), qos: 1, retain: false },
            ...(raw ? { socket: raw } : {}),
            ...(raw && this.session ? { session: this.session } : {}),
        };
        const client = mqtt.connect(this.creds.mqttUrl, options);
        const closed = new Promise<false>(resolve => client.once('close', () => resolve(false)));
        const conn: Connection = { client, closed, keepalive };
        this.conn = conn;
        let rejected = false;
        // the server sends its tickets after the handshake; the last one is offered on the next connection
        client.stream?.on('session', (session: Buffer) => (this.session = session));

        client.on('connect', () => {
            this.backoff = MIN_BACKOFF;
            client.subscribe(
                [this.topic('desired'), this.topic('job'), controlTopic(this.creds.tenantId)],
                { qos: 1 },
                err => err && this.opts.log.warn(`Subscribe failed: ${err.message}`),
            );
            this.emit('connected', planned);
            // the keepalive changed while this connection was made
            if (conn.keepalive !== this.keepalive) {
                void this.switchConnection();
            }
        });
        client.on('message', (topic, payload) => {
            try {
                if (topic === this.topic('desired')) {
                    this.emit('desired', payload.length ? decodePayload<DesiredMessage>(payload) : null);
                } else if (topic === controlTopic(this.creds.tenantId)) {
                    if (payload.length) {
                        this.emit('control', decodePayload<ControlMessage>(payload));
                    }
                } else if (topic === this.topic('job')) {
                    this.emit('job', decodePayload<JobMessage>(payload));
                }
            } catch (e) {
                this.opts.log.warn(`Invalid message on ${topic}: ${e.message}`);
            }
        });
        client.on('error', err => {
            const code = (err as { code?: number | string }).code;
            // CONNACK 4/5: the broker knows who we are and says no (certificate revoked)
            if (code === 4 || code === 5 || /Not authorized|Bad username/i.test(err.message)) {
                rejected = true;
                this.stopped = true;
                this.session = undefined;
                this.emit('rejected', err.message);
                client.end(true);
                return;
            }
            // a TLS error: the next connection starts with a full handshake
            if (typeof code === 'string' && /^ERR_(SSL|TLS)_/.test(code)) {
                this.session = undefined;
            }
            this.opts.log.debug(`MQTT: ${err.message}`);
        });
        client.on('close', () => {
            if (this.conn !== conn) {
                return;
            }
            this.conn = null;
            this.emit('disconnected');
            if (!rejected) {
                this.scheduleReconnect();
            }
        });
    }

    /** Reconnects with the keepalive of now, see setKeepalive */
    private async switchConnection(): Promise<void> {
        const conn = this.conn;
        if (this.switching || this.stopped || !conn) {
            return;
        }
        let release!: () => void;
        this.switching = new Promise<void>(resolve => (release = resolve));
        try {
            this.opts.log.info(`MQTT keepalive ${this.keepalive} s: reconnecting`);
            // its close is no longer the loss of the connection: no reconnect from there, no "disconnected"
            this.conn = null;
            // a regular disconnect once the messages in flight are acknowledged: no Last Will, the session stays
            const ended = new Promise<boolean>(resolve => conn.client.end(false, {}, () => resolve(true)));
            if (!(await Promise.race([ended, wait(SWITCH_TIMEOUT, false, { ref: false })]))) {
                // the link is gone: the messages in flight count as not sent (publish gives false)
                conn.client.stream?.destroy();
            }
            if (this.stopped) {
                return;
            }
            const outcome = new Promise<void>(resolve => {
                const done = (): void => {
                    this.off('connected', done);
                    this.off('disconnected', done);
                    resolve();
                };
                this.on('connected', done);
                this.on('disconnected', done);
                void wait(SWITCH_TIMEOUT, undefined, { ref: false }).then(done);
            });
            this.connect(true);
            await outcome;
        } finally {
            this.switching = null;
            release();
        }
    }

    /**
     * Publishes with QoS 1
     *
     * @returns true once the broker acknowledged it; false if not connected or the connection closed before
     */
    async publish(topic: 'state' | 'inventory' | 'result' | 'reply', msg: unknown): Promise<boolean> {
        if (this.switching) {
            await this.switching;
        }
        const conn = this.conn;
        if (!conn?.client.connected) {
            return false;
        }
        try {
            // with clean: false mqtt.js keeps the callback of a message in flight for a reconnect of the same client,
            // which never comes here (reconnectPeriod 0): without the close it would wait for good
            return await Promise.race([
                conn.client.publishAsync(this.topic(topic), encodePayload(msg), { qos: 1 }).then(() => true),
                conn.closed,
            ]);
        } catch (e) {
            this.opts.log.debug(`Publish ${topic} failed: ${e.message}`);
            return false;
        }
    }
}

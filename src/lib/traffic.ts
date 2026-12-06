import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { TrafficCount } from './protocol';

/**
 * Bytes over the link for the state message (TrafficCount): those of the agent itself, counted on the TCP sockets of
 * its connections (MQTT, tunnels, its uploads and downloads), and those of the whole system from /proc/net/dev.
 *
 * Under TLS the counters of a TLSSocket (bytesWritten, bytesRead) count the plain text only, without handshake and
 * records. The agent therefore opens the TCP socket itself and hands it to TLS (option `socket`): the counters of that
 * socket are the bytes on the wire with everything of TLS (only the headers of TCP and IP are not in them). TLS starts
 * once the TCP connection stands: Node.js 22 crashes when the HTTP client writes into TLS over a socket that is still
 * connecting.
 */

/** Bytes per network interface: received, sent */
export type NetCounters = Record<string, { rx: number; tx: number }>;

/** Interfaces that are not the link: loopback, bridges and the virtual cables of containers and VMs */
const NOT_THE_LINK = /^(lo|docker.*|veth.*|br-.*|virbr.*)$/;

/**
 * The counters of /proc/net/dev, without loopback, bridges and containers
 *
 * @param text the content of /proc/net/dev
 */
export function parseNetDev(text: string): NetCounters {
    const out: NetCounters = {};
    for (const line of text.split('\n')) {
        const colon = line.indexOf(':');
        if (colon < 0) {
            continue;
        }
        const name = line.slice(0, colon).trim();
        const fields = line
            .slice(colon + 1)
            .trim()
            .split(/\s+/)
            .map(Number);
        // receive: bytes packets errs drop fifo frame compressed multicast, then transmit: bytes ...
        if (!name || NOT_THE_LINK.test(name) || fields.length < 9 || !fields.every(Number.isFinite)) {
            continue;
        }
        out[name] = { rx: fields[0], tx: fields[8] };
    }
    return out;
}

/** The counters of this system; null where there are none (not Linux) */
export async function systemNetCounters(): Promise<NetCounters | null> {
    if (process.platform !== 'linux') {
        return null;
    }
    try {
        return parseNetDev(await readFile('/proc/net/dev', 'utf8'));
    } catch {
        return null;
    }
}

/**
 * The bytes between two readings, all interfaces together. An interface that came meanwhile counts from 0 (a modem
 * that connected); one that went is left out. null if a counter went back (a reboot, an interface made anew, a 32-bit
 * counter that wrapped): no value for that period.
 */
export function netDelta(from: NetCounters, to: NetCounters): { rx: number; tx: number } | null {
    let rx = 0;
    let tx = 0;
    for (const [name, now] of Object.entries(to)) {
        const before = Object.prototype.hasOwnProperty.call(from, name) ? from[name] : { rx: 0, tx: 0 };
        if (now.rx < before.rx || now.tx < before.tx) {
            return null;
        }
        rx += now.rx - before.rx;
        tx += now.tx - before.tx;
    }
    return { rx, tx };
}

/** What a state message reports, and what TrafficMeter.commit needs once it went out */
export interface TrafficReading {
    count: TrafficCount;
    totals: { tx: number; rx: number };
    net: NetCounters | null;
}

/** Agents for the own HTTP requests of the agent (and the WebSockets of the tunnels): they count their bytes */
export interface Agents {
    http: http.Agent;
    https: https.Agent;
}

/** The agent of these for an address */
export function agentFor(agents: Agents | undefined, url: string | URL): http.Agent | undefined {
    if (!agents) {
        return undefined;
    }
    const protocol = typeof url === 'string' ? new URL(url).protocol : url.protocol;
    return protocol === 'https:' || protocol === 'wss:' ? agents.https : agents.http;
}

/** Counts the bytes the agent moves, see above; the deltas are reset only when the state message went out */
export class TrafficMeter {
    /** Bytes of the sockets that closed */
    private closed = { tx: 0, rx: 0 };
    private readonly open = new Set<net.Socket>();
    /** Totals as last reported */
    private reported = { tx: 0, rx: 0 };
    /** The counters of the system as last reported (or at the start) */
    private netBase: NetCounters | null = null;
    readonly agents: Agents;

    constructor(private readonly readNet: () => Promise<NetCounters | null> = systemNetCounters) {
        this.agents = { http: new CountingHttpAgent(this), https: new CountingHttpsAgent(this) };
    }

    /** The counters of the system now: the first state message reports from here on */
    async start(): Promise<void> {
        this.netBase = await this.readNet().catch(() => null);
    }

    /** Counts the bytes of a TCP socket, until and including its close */
    track(socket: net.Socket): void {
        if (this.open.has(socket)) {
            return;
        }
        this.open.add(socket);
        socket.once('close', () => {
            this.open.delete(socket);
            this.closed.tx += socket.bytesWritten || 0;
            this.closed.rx += socket.bytesRead || 0;
        });
    }

    /** Bytes of the agent since its start */
    totals(): { tx: number; rx: number } {
        let { tx, rx } = this.closed;
        for (const socket of this.open) {
            tx += socket.bytesWritten || 0;
            rx += socket.bytesRead || 0;
        }
        return { tx, rx };
    }

    /** The bytes since the state message that went out last */
    async reading(): Promise<TrafficReading> {
        const totals = this.totals();
        const net = await this.readNet().catch(() => null);
        const count: TrafficCount = { tx: totals.tx - this.reported.tx, rx: totals.rx - this.reported.rx };
        const delta = net && this.netBase ? netDelta(this.netBase, net) : null;
        if (delta) {
            count.netTx = delta.tx;
            count.netRx = delta.rx;
        }
        return { count, totals, net };
    }

    /** The state message with this reading went out: the next one counts from here */
    commit(reading: TrafficReading): void {
        this.reported = reading.totals;
        if (reading.net) {
            this.netBase = reading.net;
        }
    }
}

type ConnectCallback = (err: Error | null, stream: Duplex) => void;

/** Plain HTTP (tests, a server on the own network): the socket of net counts the bytes on the wire anyway */
class CountingHttpAgent extends http.Agent {
    constructor(private readonly meter: TrafficMeter) {
        super();
    }

    override createConnection(options: http.ClientRequestArgs): Duplex {
        const socket = net.createConnection(options as net.NetConnectOpts);
        this.meter.track(socket);
        return socket;
    }
}

/** HTTPS over a TCP socket of the agent, see above; the TLS sessions stay with the agent for the next request */
class CountingHttpsAgent extends https.Agent {
    constructor(private readonly meter: TrafficMeter) {
        super();
    }

    override createConnection(options: https.RequestOptions, callback?: ConnectCallback): Duplex | null | undefined {
        if (!callback) {
            return super.createConnection(options);
        }
        const raw = net.connect({
            host: options.host ?? options.hostname ?? 'localhost',
            port: Number(options.port) || 443,
            ...(options.family ? { family: options.family } : {}),
            ...(options.localAddress ? { localAddress: options.localAddress } : {}),
            ...(options.lookup ? { lookup: options.lookup } : {}),
        });
        this.meter.track(raw);
        raw.setTimeout(options.timeout || 60_000, () => raw.destroy(new Error('connect timeout')));
        const fail = (err: Error): void => callback(err, raw);
        raw.once('error', fail);
        raw.once('connect', () => {
            raw.removeListener('error', fail);
            raw.setTimeout(0);
            try {
                // the path of the request would make TLS take the socket for a pipe
                const socket = super.createConnection({
                    ...options,
                    path: undefined,
                    socket: raw,
                } as https.RequestOptions);
                callback(null, socket as Duplex);
            } catch (e) {
                raw.destroy();
                callback(e as Error, raw);
            }
        });
        return undefined;
    }
}

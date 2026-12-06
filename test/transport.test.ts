import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo, Socket } from 'node:net';
import { after, describe, it } from 'node:test';
import tls from 'node:tls';
import { generate, parser, type Packet } from 'mqtt-packet';
import type { EnrollResponse } from '../src/lib/protocol';
import { brokerAddress, Transport } from '../src/lib/transport';
import { TrafficMeter } from '../src/lib/traffic';
import { decodePayload } from '../src/lib/util';
import { nodeTimers } from './timers';
import { TEST_CERT, TEST_KEY } from './tlsFixture';

const silent = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    silly() {},
    level: 'info',
} as unknown as ioBroker.Logger;

interface BrokerConnection {
    socket: tls.TLSSocket;
    resumed: boolean;
    /** CN of the client certificate */
    client: string;
    keepalive?: number;
    clean?: boolean;
    published: { topic: string; payload: string }[];
    /** A regular DISCONNECT came */
    disconnected: boolean;
}

/** A broker with MQTT 3.1.1 over TLS and client certificates, just enough for the transport */
class FakeBroker {
    readonly connections: BrokerConnection[] = [];
    /** No PUBACK: the next publish stays in flight */
    holdPuback = false;
    private readonly server: tls.Server;
    private readonly sockets = new Set<Socket>();

    constructor() {
        this.server = tls.createServer(
            { key: TEST_KEY, cert: TEST_CERT, ca: [TEST_CERT], requestCert: true, rejectUnauthorized: true },
            socket => this.accept(socket),
        );
        this.server.on('connection', (s: Socket) => {
            this.sockets.add(s);
            s.on('close', () => this.sockets.delete(s));
        });
    }

    async listen(): Promise<number> {
        this.server.listen(0, '127.0.0.1');
        await once(this.server, 'listening');
        return (this.server.address() as AddressInfo).port;
    }

    close(): void {
        this.server.close();
        for (const s of this.sockets) {
            s.destroy();
        }
    }

    /** Waits until there are n connections that sent CONNECT */
    async connected(n: number): Promise<BrokerConnection> {
        for (let i = 0; i < 500; i++) {
            const c = this.connections.filter(c => c.keepalive !== undefined);
            if (c.length >= n) {
                return c[n - 1];
            }
            await new Promise(r => setTimeout(r, 10));
        }
        throw new Error(`no connection ${n}`);
    }

    private accept(socket: tls.TLSSocket): void {
        const conn: BrokerConnection = {
            socket,
            resumed: socket.isSessionReused(),
            client: String(socket.getPeerCertificate()?.subject?.CN),
            published: [],
            disconnected: false,
        };
        this.connections.push(conn);
        const p = parser({ protocolVersion: 4 });
        const send = (packet: Partial<Packet>): void => {
            if (!socket.destroyed) {
                socket.write(generate(packet as Packet));
            }
        };
        p.on('packet', (packet: Packet) => {
            switch (packet.cmd) {
                case 'connect':
                    conn.keepalive = packet.keepalive;
                    conn.clean = packet.clean;
                    send({ cmd: 'connack', returnCode: 0, sessionPresent: !packet.clean });
                    break;
                case 'subscribe':
                    send({
                        cmd: 'suback',
                        messageId: packet.messageId,
                        granted: packet.subscriptions.map(() => 1),
                    });
                    break;
                case 'publish':
                    conn.published.push({
                        topic: packet.topic,
                        payload: JSON.stringify(decodePayload(Buffer.from(packet.payload))),
                    });
                    if (packet.qos === 1 && !this.holdPuback) {
                        send({ cmd: 'puback', messageId: packet.messageId });
                    }
                    break;
                case 'pingreq':
                    send({ cmd: 'pingresp' });
                    break;
                case 'disconnect':
                    conn.disconnected = true;
                    socket.end();
                    break;
            }
        });
        socket.on('data', chunk => p.parse(chunk));
        socket.on('error', () => {});
    }
}

const creds = (port: number): EnrollResponse => ({
    deviceId: 'device-1',
    tenantId: 'tenant-1',
    assetId: 'asset-1',
    mqttUrl: `mqtts://127.0.0.1:${port}`,
    cert: TEST_CERT,
    key: TEST_KEY,
    ca: TEST_CERT,
});

/** Resolves with the argument of the next event */
const next = <T>(transport: Transport, event: 'connected' | 'disconnected'): Promise<T> =>
    new Promise(resolve => transport.once(event, ((arg: T) => resolve(arg)) as never));

describe('connection to the broker', () => {
    const brokers: FakeBroker[] = [];
    const transports: Transport[] = [];
    after(async () => {
        await Promise.all(transports.map(t => t.stop()));
        brokers.forEach(b => b.close());
    });

    async function setup(keepalive = 300): Promise<{ broker: FakeBroker; transport: Transport; meter: TrafficMeter }> {
        const broker = new FakeBroker();
        brokers.push(broker);
        const port = await broker.listen();
        const meter = new TrafficMeter(() => Promise.resolve(null));
        const transport = new Transport(creds(port), { keepalive, log: silent, timers: nodeTimers, traffic: meter });
        transports.push(transport);
        return { broker, transport, meter };
    }

    it('takes host and port of mqtts only', () => {
        assert.deepEqual(brokerAddress('mqtts://broker.example.org'), { host: 'broker.example.org', port: 8883 });
        assert.deepEqual(brokerAddress('mqtts://[::1]:1883'), { host: '::1', port: 1883 });
        assert.equal(brokerAddress('mqtt://broker.example.org'), null);
        assert.equal(brokerAddress('wss://broker.example.org/mqtt'), null);
        assert.equal(brokerAddress('nonsense'), null);
    });

    it('connects with the device certificate and counts the bytes on the wire', async () => {
        const { broker, transport, meter } = await setup(300);
        const connected = next<boolean>(transport, 'connected');
        transport.start();
        assert.equal(await connected, false);
        const conn = await broker.connected(1);
        assert.equal(conn.client, 'localhost');
        assert.equal(conn.keepalive, 300);
        assert.equal(conn.clean, false);
        assert.equal(conn.resumed, false);
        assert.equal(await transport.publish('state', { v: 1, ts: 1, online: true }), true);
        assert.equal(conn.published.length, 1);
        // the handshake with both certificates is in it, not only the MQTT packets
        const { tx, rx } = meter.totals();
        assert.ok(tx > 400 && rx > 400, `tx ${tx}, rx ${rx}`);
        await transport.stop();
        // the offline message, then a regular disconnect
        assert.equal(conn.published.length, 2);
        assert.match(conn.published[1].payload, /"online":false/);
        await new Promise(r => setTimeout(r, 50));
        assert.equal(conn.disconnected, true);
    });

    it('a new keepalive reconnects cleanly, resumes the TLS session and loses no message', async () => {
        const { broker, transport, meter } = await setup(300);
        const connected = next<boolean>(transport, 'connected');
        transport.start();
        await connected;
        const first = await broker.connected(1);
        // the ticket of the server comes after the handshake
        await transport.publish('state', { n: 0 });
        const before = meter.totals();

        const again = next<boolean>(transport, 'connected');
        let disconnects = 0;
        transport.on('disconnected', () => disconnects++);
        transport.setKeepalive(120);
        // published while switching: waits for the new connection
        const during = transport.publish('result', { n: 1 });
        assert.equal(await again, true);
        assert.equal(await during, true);
        const second = await broker.connected(2);
        assert.equal(first.disconnected, true);
        assert.equal(second.keepalive, 120);
        assert.equal(second.resumed, true);
        // the broker still knows who it is
        assert.equal(second.client, 'localhost');
        assert.deepEqual(
            second.published.map(p => p.payload),
            ['{"n":1}'],
        );
        // a planned reconnect is no loss of the connection
        assert.equal(disconnects, 0);
        assert.equal(transport.connected, true);
        // the same keepalive again changes nothing
        transport.setKeepalive(120);
        assert.equal(transport.connected, true);
        // the resumed handshake is short: no certificates
        const after = meter.totals();
        assert.ok(after.rx - before.rx < before.rx, `again ${after.rx - before.rx}, first ${before.rx}`);
        await transport.stop();
    });

    it('a message without PUBACK when the connection breaks counts as not sent', async () => {
        const { broker, transport } = await setup(300);
        const connected = next<boolean>(transport, 'connected');
        transport.start();
        await connected;
        const conn = await broker.connected(1);
        broker.holdPuback = true;
        const result = transport.publish('state', { n: 1 });
        for (let i = 0; i < 100 && !conn.published.length; i++) {
            await new Promise(r => setTimeout(r, 10));
        }
        assert.equal(conn.published.length, 1);
        const gone = next<void>(transport, 'disconnected');
        conn.socket.destroy();
        assert.equal(await result, false);
        await gone;
        assert.equal(transport.connected, false);
        assert.equal(await transport.publish('state', { n: 2 }), false);
        await transport.stop();
    });

    it('a keepalive set while not connected is taken by the next connection', async () => {
        const { broker, transport } = await setup(300);
        transport.setKeepalive(60);
        const connected = next<boolean>(transport, 'connected');
        transport.start();
        assert.equal(await connected, false);
        assert.equal((await broker.connected(1)).keepalive, 60);
        await new Promise(r => setTimeout(r, 50));
        assert.equal(broker.connections.length, 1);
        await transport.stop();
    });
});

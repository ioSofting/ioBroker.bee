import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { after, describe, it } from 'node:test';
import { agentFor, netDelta, parseNetDev, TrafficMeter, type NetCounters } from '../src/lib/traffic';
import { TEST_CERT, TEST_KEY } from './tlsFixture';

const NET_DEV = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9876543   12345    0    0    0     0          0         0  9876543   12345    0    0    0     0       0          0
  eth0: 1000000    2000    0    0    0     0          0         0   500000    1500    0    0    0     0       0          0
 wwan0:   30000     100    0    0    0     0          0         0    20000      90    0    0    0     0       0          0
docker0:  777777     700    0    0    0     0          0         0   777777     700    0    0    0     0       0          0
veth1a2b3c: 5555     50    0    0    0     0          0         0     6666      60    0    0    0     0       0          0
br-0123abcd:  4444   40    0    0    0     0          0         0     3333      30    0    0    0     0       0          0
virbr0:    222      2    0    0    0     0          0         0      111       1    0    0    0     0       0          0
`;

describe('bytes of the system', () => {
    it('reads /proc/net/dev without loopback, bridges and containers', () => {
        assert.deepEqual(parseNetDev(NET_DEV), {
            eth0: { rx: 1_000_000, tx: 500_000 },
            wwan0: { rx: 30_000, tx: 20_000 },
        });
        assert.deepEqual(parseNetDev(''), {});
        assert.deepEqual(parseNetDev('garbage\n  eth0: 1 2 3\n'), {});
    });

    it('adds the interfaces; a new one counts from 0, one that went is left out', () => {
        const from: NetCounters = { eth0: { rx: 100, tx: 50 }, ppp0: { rx: 7, tx: 7 } };
        const to: NetCounters = { eth0: { rx: 150, tx: 80 }, wwan0: { rx: 10, tx: 5 } };
        assert.deepEqual(netDelta(from, to), { rx: 60, tx: 35 });
        assert.deepEqual(netDelta(to, to), { rx: 0, tx: 0 });
    });

    it('a counter that went back gives no value for the period', () => {
        assert.equal(netDelta({ eth0: { rx: 100, tx: 50 } }, { eth0: { rx: 20, tx: 60 } }), null);
        assert.equal(netDelta({ eth0: { rx: 100, tx: 50 } }, { eth0: { rx: 120, tx: 10 } }), null);
    });
});

describe('what a state message reports', () => {
    it('the deltas start again only once the message went out', async () => {
        let net: NetCounters | null = { eth0: { rx: 1000, tx: 500 } };
        const meter = new TrafficMeter(() => Promise.resolve(net));
        await meter.start();
        net = { eth0: { rx: 1600, tx: 700 } };
        const first = await meter.reading();
        assert.deepEqual(first.count, { tx: 0, rx: 0, netTx: 200, netRx: 600 });
        // not sent: the next reading still counts from the start
        net = { eth0: { rx: 2000, tx: 900 } };
        const second = await meter.reading();
        assert.deepEqual(second.count, { tx: 0, rx: 0, netTx: 400, netRx: 1000 });
        meter.commit(second);
        net = { eth0: { rx: 2100, tx: 950 } };
        assert.deepEqual((await meter.reading()).count, { tx: 0, rx: 0, netTx: 50, netRx: 100 });
    });

    it('after a reset of the counters: no value of the system for that period, then again', async () => {
        let net: NetCounters | null = { eth0: { rx: 5000, tx: 5000 } };
        const meter = new TrafficMeter(() => Promise.resolve(net));
        await meter.start();
        // the modem connected anew: its counters start at 0
        net = { eth0: { rx: 300, tx: 200 } };
        const reading = await meter.reading();
        assert.deepEqual(reading.count, { tx: 0, rx: 0 });
        meter.commit(reading);
        net = { eth0: { rx: 400, tx: 250 } };
        assert.deepEqual((await meter.reading()).count, { tx: 0, rx: 0, netTx: 50, netRx: 100 });
    });

    it('without counters of the system (not Linux) only the bytes of the agent', async () => {
        const meter = new TrafficMeter(() => Promise.resolve(null));
        await meter.start();
        assert.deepEqual((await meter.reading()).count, { tx: 0, rx: 0 });
        const failing = new TrafficMeter(() => Promise.reject(new Error('no')));
        await failing.start();
        assert.deepEqual((await failing.reading()).count, { tx: 0, rx: 0 });
    });

    it('picks the agent by the scheme', () => {
        const meter = new TrafficMeter(() => Promise.resolve(null));
        assert.equal(agentFor(meter.agents, 'https://example.org/x'), meter.agents.https);
        assert.equal(agentFor(meter.agents, new URL('wss://example.org/t')), meter.agents.https);
        assert.equal(agentFor(meter.agents, 'http://192.168.1.2/x'), meter.agents.http);
        assert.equal(agentFor(undefined, 'https://example.org/x'), undefined);
    });
});

describe('bytes of the agent', () => {
    const servers: { close(): void }[] = [];
    after(() => servers.forEach(s => s.close()));
    const body = 'x'.repeat(10_000);

    it('counts plain HTTP on the socket', async () => {
        const server = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => res.end(body));
        });
        servers.push(server);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        const meter = new TrafficMeter(() => Promise.resolve(null));
        const upload = 'y'.repeat(5000);
        const got = await new Promise<string>((resolve, reject) => {
            const req = http.request(
                `http://127.0.0.1:${port}/up`,
                { method: 'POST', agent: meter.agents.http },
                res => {
                    let text = '';
                    res.setEncoding('utf8');
                    res.on('data', c => (text += c));
                    res.on('end', () => resolve(text));
                },
            );
            req.on('error', reject);
            req.end(upload);
        });
        assert.equal(got.length, body.length);
        const { tx, rx } = meter.totals();
        assert.ok(tx > upload.length && tx < upload.length + 500, `tx ${tx}`);
        assert.ok(rx > body.length && rx < body.length + 500, `rx ${rx}`);
        meter.agents.http.destroy();
    });

    it('counts HTTPS with handshake and records, and resumes the TLS session on the next connection', async () => {
        const resumed: boolean[] = [];
        let plain = 0;
        const server = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => {
            req.resume();
            req.on('end', () => res.end(body));
        });
        server.on('secureConnection', (s: TLSSocket) => {
            resumed.push(s.isSessionReused());
        });
        servers.push(server);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        const meter = new TrafficMeter(() => Promise.resolve(null));
        const get = (): Promise<number> =>
            new Promise((resolve, reject) => {
                const req = https.get(
                    `https://127.0.0.1:${port}/down`,
                    // a new connection per request: the session comes from the agent
                    { agent: meter.agents.https, ca: TEST_CERT, headers: { connection: 'close' } },
                    res => {
                        let n = 0;
                        res.on('data', (c: Buffer) => (n += c.length));
                        res.on('end', () => {
                            plain += (res.socket as TLSSocket).bytesRead;
                            resolve(n);
                        });
                    },
                );
                req.on('error', reject);
            });
        assert.equal(await get(), body.length);
        const first = meter.totals();
        assert.equal(await get(), body.length);
        // the sockets are closed: their bytes are in the totals
        await new Promise(r => setTimeout(r, 50));
        const both = meter.totals();
        assert.deepEqual(resumed, [false, true]);
        // more than the plain text: the handshake and the framing of TLS
        assert.ok(both.rx > plain + 300, `rx ${both.rx}, plain ${plain}`);
        // the second handshake is shorter: no certificate
        const second = { tx: both.tx - first.tx, rx: both.rx - first.rx };
        assert.ok(second.rx < first.rx, `second ${second.rx} < first ${first.rx}`);
        meter.agents.https.destroy();
    });
});

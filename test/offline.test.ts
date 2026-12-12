import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
    checkFolder,
    copyFiles,
    decideOffline,
    measureFiles,
    neededFiles,
    nodeDebFor,
    OfflineManager,
    offlineRefusal,
    pickFolder,
    splitPems,
    verifySignature,
    type OfflineCheck,
    type OfflineDeps,
    type StickIdentity,
} from '../src/lib/offline';
import {
    OFFLINE_FORMAT,
    offlinePackageFile,
    offlinePackument,
    type DesiredMessage,
    type OfflineDeb,
    type OfflineManifest,
    type OfflineStatus,
} from '../src/lib/protocol';
import {
    OFFLINE_CA,
    OFFLINE_DEVICE_CERT,
    OFFLINE_DEVICE_KEY,
    OFFLINE_FOREIGN_CA,
    OFFLINE_FOREIGN_SIGNER_CERT,
    OFFLINE_FOREIGN_SIGNER_KEY,
    OFFLINE_FUTURE_SIGNER_CERT,
    OFFLINE_FUTURE_SIGNER_KEY,
    OFFLINE_SIGNER_CERT,
    OFFLINE_SIGNER_KEY,
} from './offlineFixture';

const silent = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    silly: () => {},
    level: 'info',
} as unknown as ioBroker.Logger;

const root = mkdtempSync(join(tmpdir(), 'bee-offline-'));
after(() => rm(root, { recursive: true, force: true }));
let counter = 0;
const fresh = (name: string): string => join(root, `${name}-${++counter}`);

const ME: StickIdentity = { ca: OFFLINE_CA, tenantId: 'ten_1', deviceId: 'dev_1', assetId: 'ast_1' };

function sha(data: Buffer | string): string {
    return createHash('sha256').update(data).digest('hex');
}

function desired(hash: string, ts: number, extra: Partial<DesiredMessage> = {}): DesiredMessage {
    return {
        v: 1,
        ts,
        assetId: 'ast_1',
        mode: 'managed',
        profile: {
            id: `prf_${hash}`,
            name: `womo-${hash}`,
            hash,
            jsController: '7.0.7',
            node: '22',
            adapters: { admin: { version: '7.7.2' } },
        },
        tolerated: [],
        remove: [],
        retry: 0,
        ...extra,
    };
}

interface FolderOptions {
    id?: string;
    createdAt?: number;
    tenantId?: string;
    deviceId?: string;
    desired?: DesiredMessage;
    packages?: string[];
    node?: OfflineDeb[];
    extra?: Record<string, string>;
    key?: string;
    cert?: string;
    format?: number;
    /** changes these files after the hashes were taken */
    damage?: string[];
}

/** Writes a signed update folder as the portal builds it */
async function makeFolder(dir: string, o: FolderOptions = {}): Promise<OfflineManifest> {
    const d = o.desired ?? desired('h1', 1000);
    const packages = o.packages ?? ['iobroker.admin@7.7.2', 'iobroker.admin@7.6.17', '@iobroker/adapter-core@3.2.3'];
    const files: Record<string, string> = { ...o.extra };
    const docs = new Map<string, string[]>();
    for (const key of packages) {
        const at = key.lastIndexOf('@');
        const name = key.slice(0, at);
        docs.set(name, [...(docs.get(name) ?? []), key.slice(at + 1)]);
        files[offlinePackageFile(name, key.slice(at + 1))] = `tarball of ${key}`;
    }
    for (const [name, versions] of docs) {
        files[offlinePackument(name)] = JSON.stringify({
            name,
            'dist-tags': { latest: versions[0] },
            versions: Object.fromEntries(versions.map(v => [v, { name, version: v }])),
        });
    }
    for (const deb of o.node ?? []) {
        files[deb.file] = `deb ${deb.version}`;
    }
    const manifest: OfflineManifest = {
        format: o.format ?? OFFLINE_FORMAT,
        id: o.id ?? 'womo-h1-20261212',
        tenantId: o.tenantId ?? 'ten_1',
        createdAt: o.createdAt ?? 2000,
        server: 'https://portal.example',
        profile: { id: d.profile!.id, name: d.profile!.name, hash: d.profile!.hash },
        assets: [
            { assetId: 'ast_2', deviceId: 'dev_2', name: 'Womo 2', desired: { ...d, assetId: 'ast_2' }, packages },
            ...(o.deviceId === undefined || o.deviceId === 'dev_1'
                ? [{ assetId: 'ast_1', deviceId: 'dev_1', name: 'Womo 1', desired: d, packages }]
                : []),
        ],
        node: o.node ?? [],
        jsController: null,
        files: Object.fromEntries(Object.entries(files).map(([path, content]) => [path, sha(content)])),
    };
    for (const [path, content] of Object.entries(files)) {
        const target = join(dir, ...path.split('/'));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, o.damage?.includes(path) ? `${content}!` : content);
    }
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2));
    await writeFile(join(dir, 'manifest.json'), bytes);
    await writeFile(
        join(dir, 'manifest.sig'),
        `${sign('sha256', bytes, o.key ?? OFFLINE_SIGNER_KEY).toString('base64')}\n`,
    );
    await writeFile(join(dir, 'signer.crt'), o.cert ?? OFFLINE_SIGNER_CERT);
    return manifest;
}

describe('offline: signature of the update folder', () => {
    const manifest = Buffer.from('{"format":1}');
    const signature = sign('sha256', manifest, OFFLINE_SIGNER_KEY).toString('base64');

    it('accepts a folder signed with the codeSigning certificate of the own CA', () => {
        assert.equal(verifySignature({ manifest, signature, signer: OFFLINE_SIGNER_CERT, ca: OFFLINE_CA }), null);
    });

    it('finds the CA in a bundle of several', () => {
        assert.equal(splitPems(`${OFFLINE_FOREIGN_CA}\n${OFFLINE_CA}`).length, 2);
        assert.equal(
            verifySignature({
                manifest,
                signature,
                signer: OFFLINE_SIGNER_CERT,
                ca: `${OFFLINE_FOREIGN_CA}${OFFLINE_CA}`,
            }),
            null,
        );
    });

    it('does not check notBefore (devices without a clock)', () => {
        const s = sign('sha256', manifest, OFFLINE_FUTURE_SIGNER_KEY).toString('base64');
        assert.equal(
            verifySignature({ manifest, signature: s, signer: OFFLINE_FUTURE_SIGNER_CERT, ca: OFFLINE_CA }),
            null,
        );
    });

    it('rejects a changed manifest', () => {
        assert.match(
            verifySignature({
                manifest: Buffer.from('{"format":2}'),
                signature,
                signer: OFFLINE_SIGNER_CERT,
                ca: OFFLINE_CA,
            })!,
            /Signatur passt nicht/,
        );
        assert.match(
            verifySignature({ manifest, signature: '', signer: OFFLINE_SIGNER_CERT, ca: OFFLINE_CA })!,
            /Signatur passt nicht/,
        );
    });

    it('rejects a certificate without the extended key usage codeSigning (e.g. of a device)', () => {
        const s = sign('sha256', manifest, OFFLINE_DEVICE_KEY).toString('base64');
        assert.match(
            verifySignature({ manifest, signature: s, signer: OFFLINE_DEVICE_CERT, ca: OFFLINE_CA })!,
            /nicht zum Signieren von Updates/,
        );
    });

    it('rejects a signer of another CA, also with the same name', () => {
        const s = sign('sha256', manifest, OFFLINE_FOREIGN_SIGNER_KEY).toString('base64');
        assert.match(
            verifySignature({ manifest, signature: s, signer: OFFLINE_FOREIGN_SIGNER_CERT, ca: OFFLINE_CA })!,
            /nicht von der Flottenverwaltung/,
        );
        // and the own signer against the foreign CA
        assert.match(
            verifySignature({ manifest, signature, signer: OFFLINE_SIGNER_CERT, ca: OFFLINE_FOREIGN_CA })!,
            /nicht von der Flottenverwaltung/,
        );
    });

    it('rejects garbage as certificate', () => {
        assert.match(verifySignature({ manifest, signature, signer: 'x', ca: OFFLINE_CA })!, /kein Zertifikat/);
    });
});

describe('offline: checking a folder', () => {
    it('finds the entry of this device', async () => {
        const dir = fresh('folder');
        await makeFolder(dir);
        const check = await checkFolder(dir, ME);
        assert.equal(check.ok, true);
        assert.equal(check.ok && check.entry.deviceId, 'dev_1');
    });

    it('says foreign for a folder of other assets or of another tenant', async () => {
        const other = fresh('folder');
        await makeFolder(other, { deviceId: 'dev_9' });
        const a = await checkFolder(other, ME);
        assert.equal(!a.ok && a.state, 'foreign');
        assert.match(!a.ok ? a.detail : '', /nicht für diese Anlage/);

        const tenant = fresh('folder');
        await makeFolder(tenant, { tenantId: 'ten_2' });
        const b = await checkFolder(tenant, ME);
        assert.equal(!b.ok && b.state, 'foreign');
        assert.match(!b.ok ? b.detail : '', /anderen Mandanten/);

        // the device id fits, the asset not (the device moved to another asset)
        const moved = fresh('folder');
        await makeFolder(moved);
        const c = await checkFolder(moved, { ...ME, assetId: 'ast_7' });
        assert.equal(!c.ok && c.state, 'foreign');

        const empty = fresh('folder');
        await mkdir(empty);
        const e = await checkFolder(empty, ME);
        assert.equal(!e.ok && e.state, 'invalid');
        assert.match(!e.ok ? e.detail : '', /manifest.json nicht lesbar/);
    });

    it('says invalid for unsigned, foreign-signed or unknown formats', async () => {
        const unsigned = fresh('folder');
        await makeFolder(unsigned);
        await rm(join(unsigned, 'manifest.sig'));
        const a = await checkFolder(unsigned, ME);
        assert.equal(!a.ok && a.state, 'invalid');
        assert.match(!a.ok ? a.detail : '', /nicht signiert/);

        const foreign = fresh('folder');
        await makeFolder(foreign, { key: OFFLINE_FOREIGN_SIGNER_KEY, cert: OFFLINE_FOREIGN_SIGNER_CERT });
        const b = await checkFolder(foreign, ME);
        assert.equal(!b.ok && b.state, 'invalid');

        const device = fresh('folder');
        await makeFolder(device, { key: OFFLINE_DEVICE_KEY, cert: OFFLINE_DEVICE_CERT });
        const c = await checkFolder(device, ME);
        assert.equal(!c.ok && c.state, 'invalid');

        const format = fresh('folder');
        await makeFolder(format, { format: 2 });
        const d = await checkFolder(format, ME);
        assert.match(!d.ok ? d.detail : '', /Format 2 wird nicht unterstützt/);

        const changed = fresh('folder');
        await makeFolder(changed);
        const text = await readFile(join(changed, 'manifest.json'), 'utf8');
        await writeFile(join(changed, 'manifest.json'), text.replace('dev_1', 'dev_3'));
        const e = await checkFolder(changed, ME);
        assert.match(!e.ok ? e.detail : '', /Signatur passt nicht/);
    });

    it('takes the newest folder valid for the device, else foreign before invalid', () => {
        const ok = (id: string, createdAt: number) =>
            ({ ok: true, dir: id, manifest: { id, createdAt }, entry: {} }) as never;
        const foreign = { ok: false, dir: 'f', state: 'foreign', detail: 'x' } as const;
        const invalid = { ok: false, dir: 'i', state: 'invalid', detail: 'y' } as const;
        assert.equal(pickFolder([ok('a', 1), invalid, ok('b', 3), ok('c', 2)])?.dir, 'b');
        assert.equal(pickFolder([invalid, foreign])?.dir, 'f');
        assert.equal(pickFolder([invalid])?.dir, 'i');
        assert.equal(pickFolder([]), null);
    });
});

describe('offline: decision', () => {
    it('is only the source with the same profile', () => {
        assert.equal(decideOffline(desired('h1', 10), desired('h1', 50)), 'source');
    });

    it('adopts without a desired state or with an older one', () => {
        assert.equal(decideOffline(desired('h1', 10), null), 'adopt');
        assert.equal(decideOffline(desired('h2', 60), desired('h1', 50)), 'adopt');
    });

    it('waits when the server set another profile after the stick', () => {
        assert.equal(decideOffline(desired('h2', 40), desired('h1', 50)), 'older');
    });

    it('refuses with the emergency stop or for an asset that is not managed', () => {
        assert.equal(offlineRefusal(desired('h1', 1), false), null);
        assert.match(offlineRefusal(desired('h1', 1), true)!, /Not-Aus/);
        assert.match(offlineRefusal(desired('h1', 1, { mode: 'self' }), false)!, /nicht verwaltet/);
    });

    it('picks the newest Node.js package of the major line', () => {
        const debs: OfflineDeb[] = [
            { arch: 'arm64', version: '22.9.0-1nodesource1', file: 'node/a.deb' },
            { arch: 'arm64', version: '22.12.0-1nodesource1', file: 'node/b.deb' },
            { arch: 'arm64', version: '20.18.1-1nodesource1', file: 'node/c.deb' },
        ];
        assert.equal(nodeDebFor(debs, '22')?.file, 'node/b.deb');
        assert.equal(nodeDebFor(debs, '20')?.file, 'node/c.deb');
        assert.equal(nodeDebFor(debs, '24'), undefined);
    });
});

describe('offline: copy', () => {
    it('lists what the asset needs and copies it with the check of every hash', async () => {
        const stick = fresh('stick');
        const d = desired('h1', 1000);
        d.profile!.adapters.custom = {
            version: '1.0.0',
            tarball: { url: 'x', sha256: sha('custom package'), size: 14 },
        };
        const node: OfflineDeb[] = [
            { arch: 'arm64', version: '22.12.0-1nodesource1', file: 'node/nodejs_22.12.0-1nodesource1_arm64.deb' },
            { arch: 'amd64', version: '22.12.0-1nodesource1', file: 'node/nodejs_22.12.0-1nodesource1_amd64.deb' },
        ];
        const m = await makeFolder(stick, {
            desired: d,
            node,
            extra: { [`packages/${sha('custom package')}.tgz`]: 'custom package' },
        });
        const files = neededFiles(m, m.assets[1], 'arm64');
        assert.deepEqual(files, [
            'node/nodejs_22.12.0-1nodesource1_arm64.deb',
            'npm/@iobroker/adapter-core/-/adapter-core-3.2.3.tgz',
            'npm/@iobroker/adapter-core/index.json',
            'npm/iobroker.admin/-/iobroker.admin-7.6.17.tgz',
            'npm/iobroker.admin/-/iobroker.admin-7.7.2.tgz',
            'npm/iobroker.admin/index.json',
            `packages/${sha('custom package')}.tgz`,
        ]);
        const sizes = await measureFiles(stick, files, m.files);
        const target = fresh('copy');
        const seen: number[] = [];
        await copyFiles({ from: stick, to: target, sizes, hashes: m.files, progress: done => seen.push(done) });
        for (const f of files) {
            assert.equal(sha(await readFile(join(target, ...f.split('/')))), m.files[f]);
        }
        assert.equal(
            seen[seen.length - 1],
            Object.values(sizes).reduce((a, b) => a + b, 0),
        );

        // copied again (restart): what is there stays
        await copyFiles({ from: stick, to: target, sizes, hashes: m.files });
    });

    it('rejects a damaged file and leaves no part of it', async () => {
        const stick = fresh('stick');
        const m = await makeFolder(stick, { damage: ['npm/iobroker.admin/-/iobroker.admin-7.7.2.tgz'] });
        const files = neededFiles(m, m.assets[1], null);
        const sizes = await measureFiles(stick, files, m.files);
        const target = fresh('copy');
        await assert.rejects(
            copyFiles({ from: stick, to: target, sizes, hashes: m.files }),
            /iobroker.admin-7.7.2.tgz auf dem Stick ist beschädigt/,
        );
        assert.equal(existsSync(join(target, 'npm', 'iobroker.admin', '-', 'iobroker.admin-7.7.2.tgz')), false);
        assert.equal(existsSync(join(target, 'npm', 'iobroker.admin', '-', 'iobroker.admin-7.7.2.tgz.part')), false);
    });

    it('says what is missing on the stick or not in the manifest', async () => {
        const stick = fresh('stick');
        const m = await makeFolder(stick);
        await rm(join(stick, 'npm', 'iobroker.admin', 'index.json'));
        await assert.rejects(
            measureFiles(stick, neededFiles(m, m.assets[1], null), m.files),
            /npm\/iobroker.admin\/index.json fehlt auf dem Stick/,
        );
        await assert.rejects(measureFiles(stick, ['npm/x/index.json'], m.files), /ist nicht im Manifest/);
        assert.throws(
            () => neededFiles(m, { ...m.assets[1], packages: ['../../etc@1.0.0'] }, null),
            /Ungültiger Paketname/,
        );
    });
});

/** The manager with fake surroundings */
function harness(o: { folders?: string[]; desired?: DesiredMessage | null; check?: OfflineCheck; free?: number }) {
    const dataDir = fresh('data');
    const state = {
        folders: o.folders ?? [],
        refused: undefined as string | undefined,
        desired: o.desired ?? null,
        halted: false,
        check: o.check ?? { job: true },
        free: o.free ?? 10 * 1024 ** 3,
        jobUses: null as string | null,
        now: 1_000_000,
        adopted: [] as DesiredMessage[],
        reconciles: 0,
        releases: 0,
        checks: 0,
        statuses: [] as (OfflineStatus | null)[],
    };
    const deps: OfflineDeps = {
        dataDir,
        log: silent,
        scanner: {
            scan: async () => ({ folders: state.folders, ...(state.refused ? { refused: state.refused } : {}) }),
            release: async () => {
                state.releases++;
            },
        },
        identity: () => ME,
        desired: () => state.desired,
        halted: () => state.halted,
        arch: async () => 'arm64',
        freeBytes: async () => state.free,
        check: async () => {
            state.checks++;
            return state.check;
        },
        adopt: async d => {
            state.desired = d;
            state.adopted.push(d);
        },
        reconcile: () => {
            state.reconciles++;
        },
        jobUses: () => state.jobUses,
        onStatus: s => state.statuses.push(s),
        now: () => state.now,
    };
    return { state, deps, manager: new OfflineManager(deps), dataDir };
}

describe('offline: manager', () => {
    it('adopts a newer stick, copies it, runs the job from the copy and cleans up', async () => {
        const stick = fresh('stick');
        const m = await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        await h.manager.load();
        await h.manager.tick();

        const copy = h.manager.state.copy!;
        assert.equal(copy.complete, true);
        assert.equal(copy.id, m.id);
        assert.equal(h.state.adopted.length, 1);
        assert.equal(h.state.desired?.profile?.hash, 'h2');
        assert.equal(h.state.reconciles, 1);
        assert.equal(h.state.releases, 1);
        assert.deepEqual(
            h.state.statuses.filter(s => s).map(s => s!.state),
            ['copying', 'ready'],
        );
        assert.equal(h.manager.report()?.detail, 'Kopiert, Stick kann abgezogen werden');
        assert.equal(existsSync(join(copy.dir, 'npm', 'iobroker.admin', 'index.json')), true);
        // the replaced desired state of the server is remembered
        assert.equal(h.manager.state.adopted?.hash, 'h2');

        // the reconciliation takes the copy for the desired state of the stick only
        assert.equal(h.manager.sourceFor(h.state.desired)?.id, m.id);
        assert.equal(h.manager.sourceFor(desired('h1', 9000)), null);

        // the server restarts and sends its old desired state with a new ts: the stick stays
        assert.equal(h.manager.acceptsDesired(desired('h1', 9000)), false);
        // a new one of the server replaces it
        assert.equal(h.manager.acceptsDesired(desired('h3', 9000)), true);
        assert.equal(h.manager.acceptsDesired(desired('h2', 9000)), true);
        assert.equal(h.manager.acceptsDesired(desired('h3', 4000)), false);

        await h.manager.jobStarted(copy);
        h.state.jobUses = copy.id;
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'running');

        h.state.jobUses = null;
        await h.manager.jobFinished(copy.id, 'done', '3 Schritte erfolgreich');
        assert.equal(h.manager.state.copy, undefined);
        assert.equal(existsSync(copy.dir), false);
        assert.deepEqual(
            { state: h.manager.report()?.state, detail: h.manager.report()?.detail, id: h.manager.report()?.id },
            { state: 'done', detail: '3 Schritte erfolgreich', id: m.id },
        );

        // the stick is still in: not used twice
        const checks = h.state.checks;
        await h.manager.tick();
        assert.equal(h.state.checks, checks);
        assert.equal(h.manager.report()?.state, 'done');
        assert.equal(h.manager.state.copy, undefined);

        // out: the outcome stays an hour in the state message
        h.state.folders = [];
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'done');
        h.state.now += 3600_001;
        assert.equal(h.manager.report(), null);
    });

    it('is only the source of the packages with the profile of the server', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h1', 500) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.state.adopted.length, 0);
        assert.equal(h.manager.state.copy?.complete, true);
        assert.equal(h.manager.sourceFor(h.state.desired)?.profile.hash, 'h1');
        assert.equal(h.manager.state.adopted, undefined);
    });

    it('waits for a stick older than the desired state of the server', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h1', 500) });
        const h = harness({ folders: [stick], desired: desired('h2', 1000) });
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'older');
        assert.equal(h.manager.state.copy, undefined);
        assert.equal(h.state.adopted.length, 0);
    });

    it('is done right away when the system has the state already, and takes the desired state', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: null, check: { job: false } });
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'done');
        assert.equal(h.manager.report()?.detail, 'Anlage hat den Stand schon');
        assert.equal(h.manager.state.copy, undefined);
        assert.equal(h.state.adopted.length, 1);
    });

    it('does nothing with the emergency stop, or when the planner refuses', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        h.state.halted = true;
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'failed');
        assert.match(h.manager.report()?.detail ?? '', /Not-Aus/);
        assert.equal(h.manager.state.copy, undefined);

        // released: it goes on (the emergency stop is not a final outcome)
        h.state.halted = false;
        h.state.check = { job: false, blocked: 'Eigeninstallation erkannt (zigbee): kein Update vom Stick' };
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'failed');
        assert.match(h.manager.report()?.detail ?? '', /Eigeninstallation/);
        assert.equal(h.state.adopted.length, 0);
    });

    it('reports foreign and invalid folders, and a stick it could not mount', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { deviceId: 'dev_9' });
        const h = harness({ folders: [stick] });
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'foreign');

        h.state.folders = [];
        await h.manager.tick();
        assert.equal(h.manager.report(), null);

        h.state.refused = '/dev/sda1: sudo erlaubt dem Benutzer kein mount (sudo: a password is required)';
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'failed');
        assert.match(h.manager.report()?.detail ?? '', /^Stick erkannt, aber nicht eingehängt: \/dev\/sda1/);
    });

    it('needs room for the copy', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000), free: 100 * 1024 * 1024 });
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'failed');
        assert.match(h.manager.report()?.detail ?? '', /Zu wenig Speicher für die Kopie: 100 MB frei/);
        assert.equal(h.state.adopted.length, 0);
    });

    it('does not copy a damaged stick again while it is in', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 5000), damage: ['npm/iobroker.admin/index.json'] });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'failed');
        assert.match(h.manager.report()?.detail ?? '', /Kopieren fehlgeschlagen: .*beschädigt/);
        assert.equal(h.manager.state.copy, undefined);
        assert.equal(h.state.adopted.length, 0);
        const checks = h.state.checks;
        await h.manager.tick();
        assert.equal(h.state.checks, checks);
        // out and in again: a new attempt
        h.state.folders = [];
        await h.manager.tick();
        h.state.folders = [stick];
        await h.manager.tick();
        assert.equal(h.state.checks, checks + 1);
    });

    it('takes the newest of several folders on the stick', async () => {
        const a = fresh('stick');
        const b = fresh('stick');
        await makeFolder(a, { id: 'old', createdAt: 1000, desired: desired('h2', 2000) });
        await makeFolder(b, { id: 'new', createdAt: 3000, desired: desired('h3', 4000) });
        const h = harness({ folders: [a, b], desired: desired('h1', 1000) });
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.manager.state.copy?.id, 'new');
        assert.equal(h.state.desired?.profile?.hash, 'h3');
    });

    it('drops a copy that was interrupted by a restart and one the server made obsolete', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        await h.manager.load();
        await h.manager.tick();
        const dir = h.manager.state.copy!.dir;

        // restart of the agent: a complete copy stays and is offered once more
        const again = new OfflineManager(h.deps);
        await again.load();
        h.state.folders = [];
        const reconciles = h.state.reconciles;
        await again.tick();
        assert.equal(again.state.copy?.complete, true);
        assert.equal(h.state.reconciles, reconciles + 1);

        // the server sets another profile after the stick: the copy goes
        h.state.desired = desired('h9', 9000);
        await again.tick();
        assert.equal(again.state.copy, undefined);
        assert.equal(existsSync(dir), false);
        // without the stick and the copy there is nothing to report
        assert.equal(again.state.status?.state, 'older');
        assert.equal(again.report(), null);

        // an incomplete copy after a restart goes when its stick is not there
        const h2 = harness({});
        await mkdir(join(h2.dataDir, 'offline', 'x'), { recursive: true });
        await writeFile(
            join(h2.dataDir, 'offline.json'),
            JSON.stringify({ copy: { id: 'x', dir: join(h2.dataDir, 'offline', 'x'), complete: false } }),
        );
        await h2.manager.load();
        assert.equal(h2.manager.state.copy, undefined);
        assert.equal(h2.manager.copying, false, 'the reconciliation does not wait for it');
        await h2.manager.tick();
        assert.equal(existsSync(join(h2.dataDir, 'offline', 'x')), false);
    });

    it('goes on with a copy interrupted by a restart, and removes stray folders', async () => {
        const stick = fresh('stick');
        const m = await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        const offline = join(h.dataDir, 'offline');
        const dir = join(offline, m.id);
        const done = 'npm/iobroker.admin/index.json';
        await mkdir(join(dir, 'npm', 'iobroker.admin'), { recursive: true });
        await writeFile(join(dir, ...done.split('/')), await readFile(join(stick, ...done.split('/'))));
        await mkdir(join(offline, 'old-copy'), { recursive: true });
        await mkdir(join(offline, 'npm-cache', '1234'), { recursive: true });
        await writeFile(join(h.dataDir, 'offline.json'), JSON.stringify({ copy: { id: m.id, dir, complete: false } }));

        await h.manager.load();
        assert.equal(existsSync(join(offline, 'old-copy')), false);
        assert.equal(existsSync(join(offline, 'npm-cache', '1234')), true, 'a job may use it');
        assert.equal(existsSync(join(dir, ...done.split('/'))), true);

        await h.manager.tick();
        assert.equal(h.manager.state.copy?.complete, true);
        assert.equal(h.manager.state.copy?.dir, dir);
        for (const file of neededFiles(m, m.assets[1], 'arm64')) {
            assert.equal(sha(await readFile(join(dir, ...file.split('/')))), m.files[file]);
        }
        assert.equal(h.manager.report()?.state, 'ready');
    });

    it('keeps the copy for a job that waits, and fails with a blocked job', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        await h.manager.load();
        await h.manager.tick();
        const copy = h.manager.state.copy!;
        await h.manager.waiting(copy, 'Bedingung Fahrzeug steht nicht erfüllt');
        assert.equal(h.manager.report()?.state, 'ready');
        assert.match(h.manager.report()?.detail ?? '', /wartet: Bedingung/);
        assert.equal(h.manager.copying, false);

        await h.manager.jobStarted(copy);
        await h.manager.jobFinished(copy.id, 'waiting', 'Not-Aus während des Rollouts; keine Änderung erfolgt');
        assert.equal(h.manager.report()?.state, 'ready');
        assert.ok(h.manager.state.copy);

        await h.manager.jobFinished(
            copy.id,
            'blocked',
            'admin: Instanz startet nicht; vorheriger Stand wiederhergestellt',
        );
        assert.equal(h.manager.report()?.state, 'failed');
        assert.equal(h.manager.state.copy, undefined);
        assert.equal(h.manager.state.handled?.[copy.id]?.state, 'failed');
    });
});

describe('offline: review fixes', () => {
    it('decides again after copying: a desired state of the server that came meanwhile wins over an older stick', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        // the server sends a newer profile while the agent copies (here: right before)
        h.deps.freeBytes = async () => {
            h.state.desired = desired('h3', 9000);
            return h.state.free;
        };
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.state.adopted.length, 0);
        assert.equal(h.state.desired?.profile?.hash, 'h3');
        assert.equal(h.manager.state.copy, undefined);
        assert.equal(h.manager.report()?.state, 'older');
        assert.equal(h.manager.state.adopted, undefined);
    });

    it('holds the job back while a stick for the desired state is in and not copied yet', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 500) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        await h.manager.load();
        // nothing scanned yet
        assert.equal(h.manager.waitsFor(desired('h2', 2000)), false);
        await h.manager.tick();
        // older than the desired state: the job of h1 does not wait for it
        assert.equal(h.manager.report()?.state, 'older');
        assert.equal(h.manager.waitsFor(h.state.desired), false);
        // over radio the server releases the profile of the stick: its job waits for the copy
        assert.equal(h.manager.waitsFor(desired('h2', 2000)), true);
        h.state.desired = desired('h2', 2000);
        await h.manager.tick();
        assert.equal(h.manager.state.copy?.complete, true);
        assert.equal(h.manager.waitsFor(h.state.desired), false);
        assert.equal(h.manager.sourceFor(h.state.desired)?.profile.hash, 'h2');
    });

    it('does not hold the job back for a stick that failed (no room) or with the emergency stop', async () => {
        const stick = fresh('stick');
        await makeFolder(stick, { desired: desired('h2', 5000) });
        const h = harness({ folders: [stick], desired: desired('h1', 1000), free: 1024 });
        await h.manager.load();
        await h.manager.tick();
        assert.equal(h.manager.report()?.state, 'failed');
        assert.equal(h.manager.waitsFor(h.state.desired), false);
        h.state.free = 10 * 1024 ** 3;
        h.state.halted = true;
        await h.manager.tick();
        assert.equal(h.manager.waitsFor(h.state.desired), false);
    });

    it('tries an incomplete folder again once it was out', async () => {
        const stick = fresh('stick');
        const m = await makeFolder(stick, { desired: desired('h2', 5000) });
        const file = join(stick, 'npm', 'iobroker.admin', 'index.json');
        const content = await readFile(file);
        await rm(file);
        const h = harness({ folders: [stick], desired: desired('h1', 1000) });
        await h.manager.load();
        await h.manager.tick();
        assert.match(h.manager.report()?.detail ?? '', /unvollständig: .*fehlt auf dem Stick/);
        assert.equal(h.manager.state.handled?.[m.id], undefined);
        // completed and plugged in again
        await writeFile(file, content);
        h.state.folders = [];
        await h.manager.tick();
        h.state.folders = [stick];
        await h.manager.tick();
        assert.equal(h.manager.state.copy?.complete, true);
    });

    it('copies regular files only and rejects ids that are no plain name', async () => {
        const stick = fresh('stick');
        const m = await makeFolder(stick);
        const file = join(stick, 'npm', 'iobroker.admin', 'index.json');
        await rm(file);
        await mkdir(file);
        await assert.rejects(measureFiles(stick, neededFiles(m, m.assets[1], null), m.files), /ist keine Datei/);

        const other = fresh('stick');
        await makeFolder(other, { id: '..' });
        const check = await checkFolder(other, ME);
        assert.equal(check.ok, false);
        assert.equal(check.state, 'invalid');
    });

    it('does not read a manifest.json that is no file', async () => {
        const stick = fresh('stick');
        await mkdir(join(stick, 'manifest.json'), { recursive: true });
        const check = await checkFolder(stick, ME);
        assert.equal(check.ok, false);
        assert.deepEqual(check.ok ? null : [check.state, check.detail], [
            'invalid',
            'Update-Ordner ungültig: manifest.json nicht lesbar',
        ]);
    });
});

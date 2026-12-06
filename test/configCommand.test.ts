import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { cleanInstance, configRefusal, runConfigCommand, sha256 } from '../src/lib/configCommand';
import {
    applyConfigChanges,
    diffConfig,
    MAX_CONFIG_SIZE,
    maskSecrets,
    SECRET_MASK,
    stableJson,
    type ConfigChange,
} from '../src/lib/protocol';

const ID = 'system.adapter.hm-rpc.0';
const mask = (path: string): string => `${SECRET_MASK}${path}`;
const encrypt = (plain: string): string => `$/aes-192-cbc:11:${Buffer.from(plain).toString('hex')}`;

/** An instance with secrets: encryptedNative (also in a table) and protectedNative only */
const instance = (): Record<string, any> => ({
    _id: ID,
    type: 'instance',
    common: { name: 'hm-rpc', version: '2.0.0', enabled: true, host: 'pi', title: 'HomeMatic RPC' },
    native: {
        port: 2001,
        user: 'admin',
        password: '$/aes-192-cbc:aa:stored-pw',
        token: 'plain-token',
        empty: '',
        hosts: [
            { name: 'a', ip: '10.0.0.1', password: '$/aes-192-cbc:aa:stored-a' },
            { name: 'b', ip: '10.0.0.2', password: '$/aes-192-cbc:aa:stored-b' },
        ],
    },
    encryptedNative: ['password', 'empty', 'hosts.password'],
    protectedNative: ['password', 'token', 'hosts.password'],
    ts: 1000,
    from: 'system.host.pi',
    user: 'system.user.admin',
});

/** The objects of js-controller, as the agent sees them */
function fakeAdapter(objects: Record<string, any> = { [ID]: instance() }): {
    adapter: ioBroker.Adapter;
    objects: Record<string, any>;
    written: string[];
    encrypted: string[];
} {
    const written: string[] = [];
    const encrypted: string[] = [];
    const copy = (o: unknown): any => JSON.parse(JSON.stringify(o));
    const adapter = {
        name: 'bee',
        namespace: 'bee.0',
        // the view gives the object as stored
        getObjectViewAsync: async (_d: string, search: string, p: { startkey: string; endkey: string }) => ({
            rows: Object.entries(objects)
                .filter(([id, o]) => id >= p.startkey && id <= p.endkey && o.type === search)
                .map(([id, o]) => ({ id, value: copy(o) })),
        }),
        // as js-controller does it for every adapter but admin and a few others
        getForeignObjectAsync: async (id: string) => {
            const o = copy(objects[id] ?? null);
            for (const attr of o?.protectedNative ?? []) {
                delete o.native[attr.split('.')[0]];
            }
            return o;
        },
        setForeignObjectAsync: async (id: string, obj: unknown) => {
            written.push(id);
            objects[id] = { ...copy(obj), ts: Date.now(), from: 'system.adapter.bee.0', user: 'system.user.admin' };
            return { id };
        },
        encrypt: (plain: string) => {
            encrypted.push(plain);
            return encrypt(plain);
        },
    } as unknown as ioBroker.Adapter;
    return { adapter, objects, written, encrypted };
}

/** What the portal keeps after a read */
async function read(adapter: ioBroker.Adapter): Promise<{ content: string; hash: string; masked: any }> {
    const answer = await runConfigCommand(adapter, { action: 'read', instance: 'hm-rpc.0' });
    assert.equal(answer.state, 'done', answer.message);
    return { content: answer.content!, hash: answer.hash!, masked: JSON.parse(answer.content!) };
}

/** A write of the changes the portal makes from an edit of the masked object */
async function write(
    adapter: ioBroker.Adapter,
    changes: ConfigChange[],
): Promise<Awaited<ReturnType<typeof runConfigCommand>>> {
    return runConfigCommand(adapter, { action: 'write', instance: 'hm-rpc.0', changes });
}

describe('command config', () => {
    it('reads the object with every secret masked, also those of a table', async () => {
        const { adapter } = fakeAdapter();
        const { content, hash, masked } = await read(adapter);
        assert.equal(hash, createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex'));
        assert.equal(content, stableJson(maskSecrets(cleanInstance(instance()))));
        assert.equal(masked.ts, undefined);
        assert.equal(masked.from, undefined);
        assert.equal(masked.user, undefined);
        assert.equal(masked.native.port, 2001);
        assert.equal(masked.native.user, 'admin');
        assert.equal(masked.native.password, mask('/native/password'));
        // protectedNative: getForeignObject would not even have it
        assert.equal(masked.native.token, mask('/native/token'));
        assert.equal(masked.native.empty, '');
        assert.deepEqual(masked.native.hosts, [
            { name: 'a', ip: '10.0.0.1', password: mask('/native/hosts/0/password') },
            { name: 'b', ip: '10.0.0.2', password: mask('/native/hosts/1/password') },
        ]);
        assert.doesNotMatch(content, /stored-|plain-token/);
    });

    it('refuses a read of what is not there or too large', async () => {
        const { adapter, objects } = fakeAdapter();
        assert.match(
            (await runConfigCommand(adapter, { action: 'read', instance: 'hm-rpc.1' })).message!,
            /gibt es auf dem Gerät nicht/,
        );
        objects['system.adapter.x.0'] = { _id: 'system.adapter.x.0', type: 'state', common: {}, native: {} };
        assert.equal((await runConfigCommand(adapter, { action: 'read', instance: 'x.0' })).state, 'error');
        objects[ID].native.big = 'x'.repeat(MAX_CONFIG_SIZE);
        const big = await runConfigCommand(adapter, { action: 'read', instance: 'hm-rpc.0' });
        assert.equal(big.state, 'error');
        assert.match(big.message!, /zu groß/);
        assert.equal(big.content, undefined);
    });

    it('refuses malformed requests', () => {
        assert.match(configRefusal(undefined, 'bee')!, /Unvollständig/);
        assert.match(configRefusal({ action: 'delete', instance: 'hm-rpc.0' }, 'bee')!, /Aktion/);
        assert.match(
            configRefusal({ action: 'read', instance: 'system.adapter.hm-rpc.0' }, 'bee')!,
            /Ungültige Instanz/,
        );
        assert.match(configRefusal({ action: 'read', instance: '../x.0' }, 'bee')!, /Ungültige Instanz/);
        assert.equal(configRefusal({ action: 'read', instance: 'bee.0' }, 'bee'), null);
        assert.match(
            configRefusal(
                { action: 'write', instance: 'bee.0', changes: [{ path: '/native/allowConsole', value: true }] },
                'bee',
            )!,
            /Besitzer/,
        );
        assert.match(configRefusal({ action: 'write', instance: 'hm-rpc.0' }, 'bee')!, /Keine Änderungen/);
        assert.match(configRefusal({ action: 'write', instance: 'hm-rpc.0', changes: [] }, 'bee')!, /Keine Änderungen/);
        const many = Array.from({ length: 501 }, (_, i) => ({ path: `/native/k${i}`, value: i }));
        assert.match(configRefusal({ action: 'write', instance: 'hm-rpc.0', changes: many }, 'bee')!, /Zu viele/);
        assert.equal(configRefusal({ action: 'write', instance: 'hm-rpc.0', changes: many.slice(1) }, 'bee'), null);
        assert.match(
            configRefusal({ action: 'write', instance: 'hm-rpc.0', changes: [null] }, 'bee')!,
            /Ungültige Änderung/,
        );
        assert.match(
            configRefusal({ action: 'write', instance: 'hm-rpc.0', changes: [{ value: 1 }] }, 'bee')!,
            /ohne Pfad/,
        );
    });

    it('refuses a write when the device has something else there by now, and changes nothing', async () => {
        const { adapter, written } = fakeAdapter();
        const answer = await write(adapter, [
            { path: '/native/user', old: 'admin', value: 'root' },
            { path: '/native/port', old: 2000, value: 2002 },
        ]);
        assert.equal(answer.state, 'error');
        assert.equal(
            answer.message,
            'Auf dem Gerät hat sich /native/port inzwischen geändert: die Konfiguration neu holen',
        );
        // missing old: nothing was there
        const added = await write(adapter, [{ path: '/native/user', value: 'root' }]);
        assert.match(added.message!, /\/native\/user inzwischen geändert/);
        // a secret compares by its mask
        const secret = await write(adapter, [{ path: '/native/password', old: 'geheim', value: 'neu' }]);
        assert.match(secret.message!, /\/native\/password inzwischen geändert/);
        assert.deepEqual(written, []);
    });

    it('refuses paths outside common and native', async () => {
        const { adapter, written } = fakeAdapter();
        for (const path of [
            '/common/name',
            '/_id',
            '/common/version',
            '/encryptedNative/0',
            '/native',
            '/type',
            'native/port',
            '/native/__proto__/x',
        ]) {
            const answer = await write(adapter, [{ path, value: 'x' }]);
            assert.equal(answer.state, 'error', path);
            assert.match(answer.message!, /lässt sich nicht ändern/, path);
        }
        assert.deepEqual(written, []);
    });

    it('refuses to change the agent itself', async () => {
        const { adapter, objects, written } = fakeAdapter();
        objects['system.adapter.bee.0'] = {
            _id: 'system.adapter.bee.0',
            type: 'instance',
            common: {},
            native: { allowConsole: false },
        };
        const answer = await runConfigCommand(adapter, {
            action: 'write',
            instance: 'bee.0',
            changes: [{ path: '/native/allowConsole', old: false, value: true }],
        });
        assert.match(answer.message!, /Besitzer/);
        assert.deepEqual(written, []);
    });

    it('keeps a masked secret when its row of the table moved', async () => {
        const { adapter, objects, encrypted } = fakeAdapter();
        const { masked } = await read(adapter);
        // the person deletes the first row: the table goes back as a whole
        const edited = structuredClone(masked);
        edited.native.hosts = [edited.native.hosts[1]];
        const changes = diffConfig(masked, edited);
        assert.deepEqual(
            changes.map(c => c.path),
            ['/native/hosts'],
        );
        const answer = await write(adapter, changes);
        assert.equal(answer.state, 'done', answer.message);
        assert.equal(answer.message, '1 Änderung geschrieben');
        // the mask of row 1, now in row 0: the stored value, not encrypted again
        assert.deepEqual(objects[ID].native.hosts, [
            { name: 'b', ip: '10.0.0.2', password: '$/aes-192-cbc:aa:stored-b' },
        ]);
        assert.equal(objects[ID].native.password, '$/aes-192-cbc:aa:stored-pw');
        assert.equal(objects[ID].native.token, 'plain-token');
        assert.deepEqual(encrypted, []);
    });

    it('keeps a masked secret that moved within a table of the same length, next to a new one', async () => {
        const { adapter, objects, encrypted } = fakeAdapter();
        const { masked } = await read(adapter);
        // first row deleted, a new one added: the portal sends each field of the rows
        const edited = structuredClone(masked);
        edited.native.hosts = [edited.native.hosts[1], { name: 'c', ip: '10.0.0.3', password: 'pw-c' }];
        const changes = diffConfig(masked, edited);
        assert.ok(
            changes.some(c => c.path === '/native/hosts/0/password' && c.value === mask('/native/hosts/1/password')),
        );
        const answer = await write(adapter, changes);
        assert.equal(answer.state, 'done', answer.message);
        assert.deepEqual(objects[ID].native.hosts, [
            { name: 'b', ip: '10.0.0.2', password: '$/aes-192-cbc:aa:stored-b' },
            { name: 'c', ip: '10.0.0.3', password: encrypt('pw-c') },
        ]);
        assert.deepEqual(encrypted, ['pw-c']);
    });

    it('encrypts a new value of encryptedNative, and writes protectedNative as it is', async () => {
        const { adapter, objects, written } = fakeAdapter();
        const { masked } = await read(adapter);
        const edited = structuredClone(masked);
        edited.native.password = 'geheim';
        edited.native.token = 'new-token';
        edited.native.empty = 'erstes';
        edited.native.port = 2010;
        const answer = await write(adapter, diffConfig(masked, edited));
        assert.equal(answer.state, 'done', answer.message);
        assert.equal(answer.message, '4 Änderungen geschrieben');
        assert.deepEqual(written, [ID]);
        assert.equal(objects[ID].native.password, encrypt('geheim'));
        assert.equal(objects[ID].native.empty, encrypt('erstes'));
        assert.equal(objects[ID].native.token, 'new-token');
        assert.equal(objects[ID].native.port, 2010);
        assert.equal(objects[ID].native.hosts[0].password, '$/aes-192-cbc:aa:stored-a');
        // everything else as it was
        assert.deepEqual(objects[ID].common, instance().common);
        assert.deepEqual(objects[ID].encryptedNative, instance().encryptedNative);
    });

    it('answers with the hash of the masked object after the write, the same the portal makes', async () => {
        const { adapter, objects } = fakeAdapter();
        const { content, masked } = await read(adapter);
        const edited = structuredClone(masked);
        edited.native.hosts = [edited.native.hosts[1], { name: 'c', ip: '10.0.0.3', password: 'pw-c' }];
        edited.native.password = 'geheim';
        edited.common.enabled = false;
        const changes = diffConfig(masked, edited);
        const answer = await write(adapter, changes);
        assert.equal(answer.state, 'done', answer.message);
        assert.equal(answer.content, undefined);
        assert.equal(answer.hash, sha256(stableJson(maskSecrets(cleanInstance(objects[ID])))));
        // the portal applies the changes to what it read
        assert.equal(answer.hash, sha256(stableJson(maskSecrets(applyConfigChanges(JSON.parse(content), changes)))));
        assert.equal(answer.hash, (await read(adapter)).hash);
    });

    it('refuses a mask that names no secret any more, or that goes where no secret of its kind is', async () => {
        const { adapter, written } = fakeAdapter();
        const gone = await write(adapter, [
            { path: '/native/password', old: mask('/native/password'), value: mask('/native/hosts/5/password') },
        ]);
        assert.equal(gone.message, 'Das Geheimnis unter /native/password ist nicht mehr da: neu eingeben');
        // a field the portal sees would show it
        const shown = await write(adapter, [{ path: '/native/user', old: 'admin', value: mask('/native/token') }]);
        assert.match(shown.message!, /lässt sich nicht nach \/native\/user übernehmen/);
        const common = await write(adapter, [
            { path: '/common/title', old: 'HomeMatic RPC', value: mask('/native/password') },
        ]);
        assert.match(common.message!, /nicht nach \/common\/title/);
        // not encrypted where js-controller decrypts
        const kind = await write(adapter, [
            { path: '/native/password', old: mask('/native/password'), value: mask('/native/token') },
        ]);
        assert.match(kind.message!, /nicht nach \/native\/password/);
        assert.deepEqual(written, []);
    });

    it('writes nothing when nothing changes', async () => {
        const { adapter, written } = fakeAdapter();
        const { hash } = await read(adapter);
        const answer = await write(adapter, [{ path: '/native/port', old: 2001, value: 2001 }]);
        assert.equal(answer.state, 'done');
        assert.equal(answer.hash, hash);
        assert.deepEqual(written, []);
    });

    it('answers an error when the write fails', async () => {
        const { adapter } = fakeAdapter();
        (adapter as any).setForeignObjectAsync = async () => {
            throw new Error('permissionError');
        };
        const answer = await write(adapter, [{ path: '/native/port', old: 2001, value: 2002 }]);
        assert.deepEqual(answer, { state: 'error', message: 'permissionError' });
    });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { repoCatalog } from '../src/lib/repo';
import { normalizeVendorRepo, planVendorRepo } from '../src/lib/vendorRepo';

const SOURCE = { name: 'repo-acme', link: 'https://iobroker.live/repo/repo-acme.json' };
const stable = {
    link: 'http://download.iobroker.net/sources-dist.json',
    hash: 'a',
    json: { admin: { version: '7.6.0' }, web: { version: '7.0.0' } },
};
const beta = { link: 'http://download.iobroker.net/sources-dist-latest.json', json: null };

describe('vendor repository of the fleet management', () => {
    it('takes only a name of the server and a link js-controller can load', () => {
        assert.deepEqual(normalizeVendorRepo({ ...SOURCE, more: 1 }), SOURCE);
        assert.ok(normalizeVendorRepo({ name: 'repo-acme-boats', link: 'http://localhost:8080/repo/repo-acme-boats.json' }));
        for (const bad of [
            undefined,
            null,
            'repo-acme',
            {},
            { name: 'stable', link: SOURCE.link },
            { name: '12', link: SOURCE.link },
            { name: 'repo-a b', link: SOURCE.link },
            { name: 'repo-acme', link: '/etc/passwd.json' },
            { name: 'repo-acme', link: 'file:///tmp/repo.json' },
            { name: 'repo-acme', link: 'https://iobroker.live/repo/' },
        ]) {
            assert.equal(normalizeVendorRepo(bad), null, JSON.stringify(bad));
        }
    });

    it('makes it the first row, active, and with priority over stable', () => {
        const rows = { stable, beta };
        const plan = planVendorRepo(rows, ['stable'], SOURCE, null);
        assert.deepEqual(Object.keys(plan.repositories!), ['repo-acme', 'stable', 'beta']);
        assert.deepEqual(plan.repositories!['repo-acme'], { link: SOURCE.link, json: null, hash: '' });
        assert.equal(plan.repositories!.stable, stable, 'the loaded content of the others stays');
        assert.deepEqual(plan.activeRepo, ['stable', 'repo-acme']);
        assert.equal(plan.own, 'repo-acme');
        assert.equal(plan.load, true);
        assert.deepEqual(Object.keys(rows), ['stable', 'beta'], 'the objects read are not changed');

        // the version the vendor chose wins, the other adapters of stable stay available
        const loaded = { ...plan.repositories, 'repo-acme': { link: SOURCE.link, json: { admin: { version: '7.4.1' } } } };
        assert.deepEqual(repoCatalog(plan.activeRepo, loaded)?.versions, { admin: '7.4.1', web: '7.0.0' });

        // and then there is nothing left to write, or the agent would answer its own change forever
        const again = planVendorRepo(loaded, plan.activeRepo, SOURCE, plan.own);
        assert.equal(again.repositories, undefined);
        assert.equal(again.activeRepo, undefined);
        assert.equal(again.load, false);
    });

    it('takes activeRepo as a plain name (old installations) and an entry that is only a link', () => {
        const plan = planVendorRepo({ stable: stable.link }, 'stable', SOURCE, null);
        assert.deepEqual(plan.activeRepo, ['stable', 'repo-acme']);
        assert.equal(plan.repositories!.stable, stable.link);
        const none = planVendorRepo(undefined, undefined, SOURCE, null);
        assert.deepEqual(Object.keys(none.repositories!), ['repo-acme']);
        assert.deepEqual(none.activeRepo, ['repo-acme']);
    });

    it('puts it back after admin sorted the active ones by the rows, or someone moved or switched it off', () => {
        const entry = { link: SOURCE.link, json: null, file: 'repo-acme.json.gz', hash: 'h' };
        const sorted = planVendorRepo({ 'repo-acme': entry, stable }, ['repo-acme', 'stable'], SOURCE, 'repo-acme');
        assert.equal(sorted.repositories, undefined);
        assert.deepEqual(sorted.activeRepo, ['stable', 'repo-acme']);
        const moved = planVendorRepo({ stable, 'repo-acme': entry }, ['stable'], SOURCE, 'repo-acme');
        assert.deepEqual(Object.keys(moved.repositories!), ['repo-acme', 'stable']);
        assert.equal(moved.repositories!['repo-acme'], entry, 'not loaded again');
        assert.equal(moved.load, false);
        assert.deepEqual(moved.activeRepo, ['stable', 'repo-acme']);
    });

    it('uses a row the owner made for the same file, and leaves it when switched off', () => {
        const plan = planVendorRepo({ stable, Haus: { link: SOURCE.link, json: null } }, ['stable'], SOURCE, null);
        assert.deepEqual(Object.keys(plan.repositories!), ['Haus', 'stable']);
        assert.deepEqual(plan.activeRepo, ['stable', 'Haus']);
        assert.equal(plan.own, null);
        const off = planVendorRepo(plan.repositories, plan.activeRepo, null, plan.own);
        assert.deepEqual([off.repositories, off.activeRepo], [undefined, undefined]);
    });

    it('replaces its row when the server names another file', () => {
        const rows = { 'repo-acme': { link: SOURCE.link, json: {} }, stable };
        const boats = { name: 'repo-acme-boats', link: 'https://iobroker.live/repo/repo-acme-boats.json' };
        const plan = planVendorRepo(rows, ['stable', 'repo-acme'], boats, 'repo-acme');
        assert.deepEqual(Object.keys(plan.repositories!), ['repo-acme-boats', 'stable']);
        assert.deepEqual(plan.activeRepo, ['stable', 'repo-acme-boats']);
        assert.equal(plan.own, 'repo-acme-boats');
        // the same name with another link: loaded again, nothing of the old content stays
        const moved = planVendorRepo(rows, ['stable', 'repo-acme'], { ...SOURCE, link: 'https://x.test/repo-acme.json' }, 'repo-acme');
        assert.deepEqual(moved.repositories!['repo-acme'], { link: 'https://x.test/repo-acme.json', json: null, hash: '' });
        assert.equal(moved.load, true);
        assert.equal(moved.activeRepo, undefined);
    });

    it('takes its row away when switched off, and leaves some repository active', () => {
        const rows = { 'repo-acme': { link: SOURCE.link, json: {} }, beta, stable };
        const off = planVendorRepo(rows, ['beta', 'repo-acme'], null, 'repo-acme');
        assert.deepEqual(Object.keys(off.repositories!), ['beta', 'stable']);
        assert.deepEqual(off.activeRepo, ['beta']);
        assert.equal(off.own, null);
        assert.deepEqual(planVendorRepo(rows, ['repo-acme'], null, 'repo-acme').activeRepo, ['stable']);
        // nothing was ever switched on: the settings of the owner are not touched
        const never = planVendorRepo(rows, ['repo-acme'], null, null);
        assert.deepEqual([never.repositories, never.activeRepo], [undefined, undefined]);
    });
});

// Starts the adapter in a temporary js-controller installation (standard test of @iobroker/testing)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tests } = require('@iobroker/testing');

const REPOS = 'system.repositories';
const CONFIG = 'system.config';
const OFFICIAL = 'http://download.iobroker.net/sources-dist.json';
const VENDOR = { name: 'repo-acme', link: 'http://127.0.0.1:9/repo/repo-acme.json' };

const rows = repos => Object.keys(repos.native.repositories);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** One start of the adapter: the harness of a suite takes no second one */
function vendorSuite(suite, title, { repositories, activeRepo, vendorRepo, state }, defineTest) {
    suite(title, getHarness => {
        let harness;
        const until = async check => {
            let last;
            for (let i = 0; i < 100; i++) {
                const repos = await harness.objects.getObjectAsync(REPOS);
                const config = await harness.objects.getObjectAsync(CONFIG);
                last = JSON.stringify([rows(repos), config.common.activeRepo]);
                if (check(repos, config)) {
                    return { repos, config };
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            throw new Error(`not reached, last: ${last}`);
        };

        before(async () => {
            harness = getHarness();
            await harness.objects.setObjectAsync(REPOS, {
                _id: REPOS,
                type: 'config',
                common: { name: 'System repositories' },
                native: { repositories },
            });
            const config = (await harness.objects.getObjectAsync(CONFIG)) || { type: 'config', common: {}, native: {} };
            config.common.activeRepo = activeRepo;
            config.common.city = 'Karlsruhe';
            await harness.objects.setObjectAsync(CONFIG, config);
            // what the agent keeps of the server and of its own work
            const data = path.join(harness.testDir, 'iobroker-data', 'bee.0');
            fs.mkdirSync(data, { recursive: true });
            const desired = { v: 1, ts: 1, assetId: 'ast_1', mode: 'free', profile: null, tolerated: [], remove: [] };
            fs.writeFileSync(path.join(data, 'desired.json'), JSON.stringify({ ...desired, retry: 0, vendorRepo }));
            fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ notified: {}, ...state }));
        });

        defineTest(() => harness, until);
    });
}

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        const stable = { link: OFFICIAL, json: { admin: { version: '7.6.0' } } };

        vendorSuite(
            suite,
            'Vendor repository switched on',
            { repositories: { stable }, activeRepo: ['stable'], vendorRepo: VENDOR, state: {} },
            (getHarness, until) => {
                it('becomes the first row with priority, and comes back after a change in admin', async function () {
                    this.timeout(60_000);
                    const harness = getHarness();
                    const set = (repos, config) =>
                        same(rows(repos), ['repo-acme', 'stable']) &&
                        same(config.common.activeRepo, ['stable', 'repo-acme']);
                    await harness.startAdapterAndWait();
                    const { repos, config } = await until(set);
                    assert.equal(repos.native.repositories['repo-acme'].link, VENDOR.link);
                    assert.equal(repos.native.repositories.stable.json.admin.version, '7.6.0');
                    assert.equal(config.common.city, 'Karlsruhe', 'the other system settings stay');

                    // admin sorts the active ones by its rows
                    config.common.activeRepo = ['repo-acme', 'stable'];
                    await harness.objects.setObjectAsync(CONFIG, config);
                    await until(set);

                    // the owner deletes the row
                    delete repos.native.repositories['repo-acme'];
                    await harness.objects.setObjectAsync(REPOS, repos);
                    await until(set);
                });
            },
        );

        vendorSuite(
            suite,
            'Vendor repository switched off',
            {
                repositories: { 'repo-acme': { link: VENDOR.link }, stable },
                activeRepo: ['stable', 'repo-acme'],
                state: { vendorRepo: 'repo-acme' },
            },
            (getHarness, until) => {
                it('takes the row of the agent away', async function () {
                    this.timeout(60_000);
                    await getHarness().startAdapterAndWait();
                    await until((r, c) => same(rows(r), ['stable']) && same(c.common.activeRepo, ['stable']));
                });
            },
        );
    },
});

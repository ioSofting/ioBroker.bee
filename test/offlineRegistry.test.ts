import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
    compareSemver,
    missingPackages,
    parseRequest,
    registryEnv,
    servedPackument,
    startRegistry,
    tarballName,
    type OfflineRegistry,
} from '../src/lib/offlineRegistry';
import { offlinePackageFile, offlinePackument } from '../src/lib/protocol';

const root = mkdtempSync(join(tmpdir(), 'bee-registry-'));
after(() => rm(root, { recursive: true, force: true }));

describe('offline registry: documents', () => {
    const doc = {
        name: 'iobroker.admin',
        'dist-tags': { latest: '7.7.2', beta: '7.8.0-beta.1', old: '7.0.0' },
        versions: {
            '7.6.17': { name: 'iobroker.admin', version: '7.6.17', dist: { tarball: 'https://registry.npmjs.org/x', integrity: 'sha512-a' } },
            '7.7.2': { name: 'iobroker.admin', version: '7.7.2', dist: { tarball: 'https://registry.npmjs.org/y' } },
            '7.8.0-beta.1': { name: 'iobroker.admin', version: '7.8.0-beta.1', dist: {} },
        },
        time: { created: 'c', modified: 'm', '7.6.17': 't1', '7.7.2': 't2', '7.8.0-beta.1': 't3' },
    };

    it('lists only the versions on the stick, with the address of the registry', () => {
        const served = servedPackument(doc, 'iobroker.admin', 'http://127.0.0.1:1234', v => v !== '7.7.2') as {
            versions: Record<string, { dist: { tarball: string; integrity?: string } }>;
            'dist-tags': Record<string, string>;
            time: Record<string, string>;
        };
        assert.deepEqual(Object.keys(served.versions).sort(), ['7.6.17', '7.8.0-beta.1']);
        assert.equal(
            served.versions['7.6.17'].dist.tarball,
            'http://127.0.0.1:1234/iobroker.admin/-/iobroker.admin-7.6.17.tgz',
        );
        // the integrity stays: npm checks the tarball against it
        assert.equal(served.versions['7.6.17'].dist.integrity, 'sha512-a');
        // latest to the newest release there, other tags only to versions there
        assert.deepEqual(served['dist-tags'], { beta: '7.8.0-beta.1', latest: '7.6.17' });
        assert.deepEqual(served.time, { created: 'c', modified: 'm', '7.6.17': 't1', '7.8.0-beta.1': 't3' });
    });

    it('names scoped tarballs without the scope', () => {
        assert.equal(tarballName('@iobroker/adapter-core', '3.2.3'), 'adapter-core-3.2.3.tgz');
        const served = servedPackument(
            { versions: { '3.2.3': { version: '3.2.3' } } },
            '@iobroker/adapter-core',
            'http://127.0.0.1:1',
            () => true,
        ) as { versions: Record<string, { dist: { tarball: string } }>; 'dist-tags': Record<string, string> };
        assert.equal(
            served.versions['3.2.3'].dist.tarball,
            'http://127.0.0.1:1/@iobroker/adapter-core/-/adapter-core-3.2.3.tgz',
        );
        assert.equal(served['dist-tags'].latest, '3.2.3');
        assert.equal(offlinePackageFile('@iobroker/adapter-core', '3.2.3').endsWith(tarballName('@iobroker/adapter-core', '3.2.3')), true);
    });

    it('has no document without any version', () => {
        assert.equal(servedPackument(doc, 'iobroker.admin', 'http://x', () => false), null);
    });

    it('parses what npm asks for and nothing else', () => {
        assert.deepEqual(parseRequest('/semver'), { name: 'semver' });
        assert.deepEqual(parseRequest('/@iobroker%2fadapter-core'), { name: '@iobroker/adapter-core' });
        assert.deepEqual(parseRequest('/@iobroker%2Fadapter-core'), { name: '@iobroker/adapter-core' });
        assert.deepEqual(parseRequest('/@iobroker/adapter-core'), { name: '@iobroker/adapter-core' });
        assert.deepEqual(parseRequest('/@iobroker/adapter-core/-/adapter-core-3.2.3.tgz'), {
            name: '@iobroker/adapter-core',
            file: 'adapter-core-3.2.3.tgz',
        });
        assert.deepEqual(parseRequest('/semver/-/semver-7.6.3.tgz'), { name: 'semver', file: 'semver-7.6.3.tgz' });
        assert.equal(parseRequest('/../etc/passwd'), null);
        assert.equal(parseRequest('/%2e%2e%2fetc'), null);
        assert.equal(parseRequest('/semver/-/../../x.tgz'), null);
        assert.equal(parseRequest('/-/v1/search'), null);
        assert.equal(parseRequest('/%E0%A4%A'), null);
    });

    it('sorts versions like semver', () => {
        const list = ['1.10.0', '1.2.0', '1.2.0-beta.2', '1.2.0-beta.10', '1.2.0-alpha', '0.9.9'];
        assert.deepEqual(list.sort(compareSemver), ['0.9.9', '1.2.0-alpha', '1.2.0-beta.2', '1.2.0-beta.10', '1.2.0', '1.10.0']);
    });

    it('sets the environment for npm', () => {
        assert.deepEqual(registryEnv('http://127.0.0.1:5', '/data/offline/npm-cache', false), {
            npm_config_registry: 'http://127.0.0.1:5/',
            npm_config_audit: 'false',
            npm_config_fund: 'false',
            npm_config_update_notifier: 'false',
            npm_config_cache: '/data/offline/npm-cache',
        });
        assert.equal(registryEnv('http://x', '/c', true).npm_config_nodedir, '/usr');
    });

    it('names what is missing on the stick', () => {
        assert.deepEqual(
            missingPackages('npm error notarget No matching version found for iobroker.admin@7.9.9.\n', [
                '@iobroker/adapter-core/-/adapter-core-3.2.3.tgz',
                'semver',
            ]),
            ['@iobroker/adapter-core@3.2.3', 'iobroker.admin@7.9.9', 'semver'],
        );
    });
});

describe('offline registry: server', () => {
    const dir = join(root, 'served');
    let registry: OfflineRegistry;
    const lines: string[] = [];

    before(async () => {
        const files: Record<string, string> = {
            [offlinePackument('@beetest/base')]: JSON.stringify({
                name: '@beetest/base',
                versions: { '1.0.0': { name: '@beetest/base', version: '1.0.0' } },
            }),
            [offlinePackageFile('@beetest/base', '1.0.0')]: 'tgz bytes',
            [offlinePackument('broken')]: '{',
        };
        for (const [path, content] of Object.entries(files)) {
            await mkdir(dirname(join(dir, path)), { recursive: true });
            await writeFile(join(dir, path), content);
        }
        registry = await startRegistry(dir, line => lines.push(line));
    });
    after(() => registry.close());

    it('serves the document in both spellings of a scoped name, and the tarball', async () => {
        assert.match(registry.url, /^http:\/\/127\.0\.0\.1:\d+$/);
        for (const path of ['/@beetest%2fbase', '/@beetest/base']) {
            const res = await fetch(`${registry.url}${path}`);
            assert.equal(res.status, 200);
            const doc = (await res.json()) as { versions: Record<string, { dist: { tarball: string } }> };
            assert.equal(doc.versions['1.0.0'].dist.tarball, `${registry.url}/@beetest/base/-/base-1.0.0.tgz`);
        }
        const tgz = await fetch(`${registry.url}/@beetest/base/-/base-1.0.0.tgz`);
        assert.equal(tgz.status, 200);
        assert.equal(await tgz.text(), 'tgz bytes');
        const head = await fetch(`${registry.url}/@beetest/base/-/base-1.0.0.tgz`, { method: 'HEAD' });
        assert.equal(head.headers.get('content-length'), '9');
        assert.equal(registry.missing.size, 0);
    });

    it('answers 404 for anything else and notes the missing packages', async () => {
        for (const path of ['/semver', '/@beetest/base/-/base-2.0.0.tgz', '/broken', '/-/v1/search?text=x', '/..%2f..%2fetc']) {
            const res = await fetch(`${registry.url}${path}`);
            assert.equal(res.status, 404, path);
            await res.text();
        }
        assert.deepEqual([...registry.missing].sort(), ['@beetest/base/-/base-2.0.0.tgz', 'broken', 'semver']);
        assert.equal(lines.length, 5);
        assert.match(lines[0], /^404 \/semver/);
        const post = await fetch(`${registry.url}/semver`, { method: 'POST', body: '{}' });
        assert.equal(post.status, 405);
    });
});

/**
 * npm as the CLI of ioBroker calls it (shell on Windows: npm.cmd); not synchronous, the registry runs in this process
 */
function npm(
    args: string[],
    cwd: string,
    env: Record<string, string> = {},
): Promise<{ status: number | null; output: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn('npm', args, {
            cwd,
            env: { ...process.env, ...env },
            shell: process.platform === 'win32',
            windowsHide: true,
        });
        let output = '';
        child.stdout.on('data', (d: Buffer) => (output += d.toString()));
        child.stderr.on('data', (d: Buffer) => (output += d.toString()));
        const timer = setTimeout(() => child.kill(), 120_000);
        child.on('error', reject);
        child.on('close', status => {
            clearTimeout(timer);
            resolve({ status, output });
        });
    });
}

/**
 * Packs a package with npm and puts it into the folder as the portal does: the tarball and its document with the
 * integrity
 */
async function pack(folder: string, work: string, pkg: Record<string, unknown>): Promise<void> {
    const src = join(work, `${String(pkg.name).replace('/', '-')}-${String(pkg.version)}`);
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'package.json'), JSON.stringify(pkg));
    await writeFile(join(src, 'index.js'), `module.exports = ${JSON.stringify(`${String(pkg.name)}@${String(pkg.version)}`)};\n`);
    const r = await npm(['pack', '--silent'], src);
    assert.equal(r.status, 0, r.output);
    const file = readdirSync(src).find(f => f.endsWith('.tgz'))!;
    const bytes = await readFile(join(src, file));
    const name = String(pkg.name);
    const version = String(pkg.version);
    const target = join(folder, ...offlinePackageFile(name, version).split('/'));
    await mkdir(dirname(target), { recursive: true });
    await rename(join(src, file), target);
    const docFile = join(folder, ...offlinePackument(name).split('/'));
    const doc = existsSync(docFile)
        ? (JSON.parse(await readFile(docFile, 'utf8')) as { 'dist-tags': Record<string, string>; versions: Record<string, unknown> })
        : { name, 'dist-tags': { latest: version }, versions: {} as Record<string, unknown> };
    doc.versions[version] = {
        ...pkg,
        dist: {
            tarball: `https://registry.npmjs.org/${name}/-/${tarballName(name, version)}`,
            integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
            shasum: createHash('sha1').update(bytes).digest('hex'),
        },
    };
    // the packages are packed in ascending order: latest is the newest, as on npm
    doc['dist-tags'].latest = version;
    await writeFile(docFile, JSON.stringify(doc));
}

describe('offline registry: npm install', { timeout: 300_000 }, () => {
    const folder = join(root, 'stick');
    const work = join(root, 'work');
    const userconfig = join(root, 'npmrc');

    before(async () => {
        await mkdir(work, { recursive: true });
        // the npmrc of the developer stays out of it
        await writeFile(userconfig, '');
        await pack(folder, work, { name: '@beetest/base', version: '1.0.0', main: 'index.js' });
        await pack(folder, work, { name: '@beetest/base', version: '1.1.0', main: 'index.js' });
        await pack(folder, work, {
            name: 'beetest-app',
            version: '2.0.0',
            main: 'index.js',
            dependencies: { '@beetest/base': '^1.0.0' },
        });
        // a version listed in the document whose tarball is not on the stick
        const docFile = join(folder, ...offlinePackument('beetest-app').split('/'));
        const doc = JSON.parse(await readFile(docFile, 'utf8')) as { versions: Record<string, unknown> };
        doc.versions['2.1.0'] = { name: 'beetest-app', version: '2.1.0', dist: { integrity: 'sha512-x' } };
        await writeFile(docFile, JSON.stringify(doc));
    });

    async function project(name: string): Promise<string> {
        const dir = join(work, name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', private: true }));
        return dir;
    }

    it('installs a package and its scoped dependency from the stick only', async () => {
        const registry = await startRegistry(folder);
        try {
            const dir = await project('install');
            const env = { ...registryEnv(registry.url, join(work, 'cache-1'), false), npm_config_userconfig: userconfig };
            const r = await npm(['install', '--save-exact', '--loglevel', 'error', 'beetest-app@^2.0.0'], dir, env);
            assert.equal(r.status, 0, r.output);
            const app = JSON.parse(await readFile(join(dir, 'node_modules', 'beetest-app', 'package.json'), 'utf8'));
            const base = JSON.parse(await readFile(join(dir, 'node_modules', '@beetest', 'base', 'package.json'), 'utf8'));
            // 2.1.0 is not on the stick: the newest there
            assert.equal(app.version, '2.0.0');
            assert.equal(base.version, '1.1.0');
            const own = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
            assert.equal(own.dependencies['beetest-app'], '2.0.0');
            assert.equal(registry.missing.size, 0);
        } finally {
            await registry.close();
        }
    });

    it('says which package is missing on the stick', async () => {
        const registry = await startRegistry(folder);
        try {
            const dir = await project('missing');
            const env = { ...registryEnv(registry.url, join(work, 'cache-2'), false), npm_config_userconfig: userconfig };
            const a = await npm(['install', '--loglevel', 'error', 'beetest-app@2.1.0'], dir, env);
            assert.notEqual(a.status, 0);
            assert.deepEqual(missingPackages(a.output, registry.missing), ['beetest-app@2.1.0']);

            registry.missing.clear();
            const b = await npm(['install', '--loglevel', 'error', 'beetest-other@1.0.0'], dir, env);
            assert.notEqual(b.status, 0);
            assert.deepEqual(missingPackages(b.output, registry.missing), ['beetest-other']);
        } finally {
            await registry.close();
        }
    });
});

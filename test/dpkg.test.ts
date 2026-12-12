import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { DPKG_QUERY_FORMAT, parseDeb822, parseDpkgQuery, parseSourcesList, readDpkgInfo } from '../src/lib/dpkg';

const temp = mkdtempSync(join(tmpdir(), 'bee-dpkg-'));
after(() => rmSync(temp, { recursive: true, force: true }));

describe('dpkg: packages', () => {
    it('keeps installed packages and those on hold, with the architecture only for a foreign one', () => {
        const out = [
            'ii \topenssl\tarm64\t3.0.15-1~deb12u1',
            'hi \tnodejs\tarm64\t22.12.0-1nodesource1',
            'ii \ttzdata\tall\t2024b-0+deb12u1',
            'ii \tlibc6\tarmhf\t2.36-9+deb12u9',
            'rc \told-package\tarm64\t1.0',
            'iU \thalf\tarm64\t2.0',
            'un \tnever\t\t',
            '',
        ].join('\n');
        assert.deepEqual(parseDpkgQuery(out, 'arm64'), {
            'libc6:armhf': '2.36-9+deb12u9',
            nodejs: '22.12.0-1nodesource1',
            openssl: '3.0.15-1~deb12u1',
            tzdata: '2024b-0+deb12u1',
        });
        assert.equal(DPKG_QUERY_FORMAT, '${db:Status-Abbrev}\t${Package}\t${Architecture}\t${Version}\n');
    });
});

describe('dpkg: sources', () => {
    it('reads the one-line format: options, comments, deb-src, user and password, flat sources', () => {
        const text = [
            '# the mirror',
            'deb http://deb.debian.org/debian bookworm main contrib non-free-firmware',
            'deb-src http://deb.debian.org/debian bookworm main',
            'deb [arch=arm64,armhf signed-by=/usr/share/keyrings/raspi.gpg] http://archive.raspberrypi.com/debian/ bookworm main # comment',
            'deb [ arch=amd64 ] https://user:secret@repo.example.com/apt/ ./',
            '#deb http://old.example.com/debian buster main',
            'deb file:/media/cdrom bookworm main',
            'deb cdrom:[Debian]/ bookworm main',
            '',
        ].join('\n');
        assert.deepEqual(parseSourcesList(text), [
            {
                uri: 'http://deb.debian.org/debian',
                suite: 'bookworm',
                components: ['main', 'contrib', 'non-free-firmware'],
            },
            {
                uri: 'http://archive.raspberrypi.com/debian',
                suite: 'bookworm',
                components: ['main'],
                archs: ['arm64', 'armhf'],
            },
            { uri: 'https://repo.example.com/apt', suite: './', components: [], archs: ['amd64'] },
        ]);
    });

    it('reads deb822: several uris and suites, a key in Signed-By, Enabled: no, deb-src only', () => {
        const text = [
            '# Debian',
            'Types: deb deb-src',
            'URIs: http://deb.debian.org/debian/',
            'Suites: bookworm bookworm-updates',
            'Components: main non-free-firmware',
            'Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg',
            '',
            'Types: deb',
            'URIs: https://deb.nodesource.com/node_22.x',
            'Suites: nodistro',
            'Components: main',
            'Architectures: arm64',
            'Signed-By:',
            ' -----BEGIN PGP PUBLIC KEY BLOCK-----',
            ' .',
            ' mQINBGQ',
            ' -----END PGP PUBLIC KEY BLOCK-----',
            '',
            '',
            'Types: deb',
            'URIs: http://disabled.example.com/debian',
            'Suites: bookworm',
            'Components: main',
            'Enabled: no',
            '',
            'Types: deb-src',
            'URIs: http://deb.debian.org/debian',
            'Suites: bookworm',
            'Components: main',
            '',
            'Types: deb',
            '# a comment in the stanza',
            'URIs: https://a:b@flat.example.com/repo/ http://mirror.example.com/repo',
            'Suites: ./',
            'Components: ignored',
            '',
            'Types: deb',
            'URIs: file:/srv/repo',
            'Suites: local/',
        ].join('\n');
        assert.deepEqual(parseDeb822(text), [
            { uri: 'http://deb.debian.org/debian', suite: 'bookworm', components: ['main', 'non-free-firmware'] },
            {
                uri: 'http://deb.debian.org/debian',
                suite: 'bookworm-updates',
                components: ['main', 'non-free-firmware'],
            },
            { uri: 'https://deb.nodesource.com/node_22.x', suite: 'nodistro', components: ['main'], archs: ['arm64'] },
            { uri: 'https://flat.example.com/repo', suite: './', components: [] },
            { uri: 'http://mirror.example.com/repo', suite: './', components: [] },
        ]);
    });
});

describe('dpkg: reading the host', () => {
    function host(): { root: string; calls: string[]; paths: Parameters<typeof readDpkgInfo>[0] } {
        const root = mkdtempSync(join(temp, 'host-'));
        const dir = join(root, 'sources.list.d');
        mkdirSync(dir);
        writeFileSync(join(root, 'status'), 'Package: openssl\n');
        writeFileSync(join(root, 'sources.list'), 'deb http://deb.debian.org/debian bookworm main\n');
        writeFileSync(
            join(dir, 'debian.sources'),
            'Types: deb\nURIs: http://deb.debian.org/debian\nSuites: bookworm\nComponents: main\n',
        );
        writeFileSync(join(dir, 'raspi.list'), 'deb http://archive.raspberrypi.com/debian bookworm main\n');
        writeFileSync(join(dir, 'old.list.save'), 'deb http://ignored.example.com/debian bookworm main\n');
        const calls: string[] = [];
        const outputs: Record<string, string> = {
            dpkg: 'arm64\n',
            'dpkg-query': 'ii \topenssl\tarm64\t3.0.15-1~deb12u1\nhi \tnodejs\tarm64\t22.12.0-1nodesource1\n',
            'apt-mark': 'nodejs\n',
        };
        return {
            root,
            calls,
            paths: {
                platform: 'linux',
                status: join(root, 'status'),
                sourcesList: join(root, 'sources.list'),
                sourcesDir: dir,
                run: (cmd, args) => {
                    calls.push(`${cmd} ${args.join(' ')}`);
                    return Promise.resolve({ ok: true, out: outputs[cmd] });
                },
            },
        };
    }

    it('reads packages, holds and sources once, and again after a change', async () => {
        const h = host();
        const info = await readDpkgInfo(h.paths);
        assert.deepEqual(info, {
            arch: 'arm64',
            packages: { nodejs: '22.12.0-1nodesource1', openssl: '3.0.15-1~deb12u1' },
            held: ['nodejs'],
            sources: [
                { uri: 'http://deb.debian.org/debian', suite: 'bookworm', components: ['main'] },
                { uri: 'http://archive.raspberrypi.com/debian', suite: 'bookworm', components: ['main'] },
            ],
        });
        assert.deepEqual(h.calls, [
            'dpkg --print-architecture',
            `dpkg-query -W -f=${DPKG_QUERY_FORMAT}`,
            'apt-mark showhold',
        ]);
        // nothing changed: from the cache
        assert.deepEqual(await readDpkgInfo(h.paths), info);
        assert.equal(h.calls.length, 3);

        // dpkg installed something
        const later = new Date(Date.now() + 60_000);
        utimesSync(join(h.root, 'status'), later, later);
        await readDpkgInfo(h.paths);
        assert.equal(h.calls.length, 6);
        // a new file of sources
        writeFileSync(join(h.root, 'sources.list.d', 'new.list'), 'deb https://new.example.com/debian bookworm main\n');
        assert.equal((await readDpkgInfo(h.paths))?.sources.length, 3);
        assert.equal(h.calls.length, 9);
    });

    it('is null without Linux, without dpkg or when a command fails', async () => {
        const h = host();
        assert.equal(await readDpkgInfo({ ...h.paths, platform: 'win32' }), null);
        assert.equal(await readDpkgInfo({ ...h.paths, status: join(h.root, 'missing') }), null);
        assert.equal(h.calls.length, 0, 'no command without the status of dpkg');
        const failing = { ...h.paths, run: () => Promise.resolve({ ok: false, out: '' }) };
        assert.equal(await readDpkgInfo(failing), null);
    });
});

import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AptSource, DpkgInfo } from './protocol';

/**
 * The Debian packages and apt sources of this host for the inventory (Inventory.dpkg): what the portal needs to put the
 * updates of the operating system on a USB stick. Read again only when the status of dpkg or a file of the sources
 * changed: the inventory asks for it every few minutes.
 */

/** The format of dpkg-query -W for parseDpkgQuery */
export const DPKG_QUERY_FORMAT = '${db:Status-Abbrev}\t${Package}\t${Architecture}\t${Version}\n';

/**
 * The installed packages from the output of `dpkg-query -W -f=DPKG_QUERY_FORMAT`: installed ("ii") or installed on hold
 * ("hi"), by name; a package of another architecture than the native one as "name:arch"
 *
 * @param out output of dpkg-query
 * @param nativeArch dpkg --print-architecture
 */
export function parseDpkgQuery(out: string, nativeArch: string): Record<string, string> {
    const found: [string, string][] = [];
    for (const line of out.split('\n')) {
        const [status, name, arch, version] = line.replace(/\r$/, '').split('\t');
        if (!name || !version || !/^[ih]i/.test(status ?? '')) {
            continue;
        }
        const key = !arch || arch === nativeArch || arch === 'all' ? name : `${name}:${arch}`;
        found.push([key, version.trim()]);
    }
    found.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return Object.fromEntries(found);
}

/**
 * The uri as the inventory shows it: http and https only, without user and password and without "/" at the end; null
 * for other schemes (file, cdrom, tor+http ...)
 */
function cleanUri(uri: string): string | null {
    if (!/^https?:\/\//i.test(uri)) {
        return null;
    }
    return uri.replace(/^(https?:\/\/)[^/@]*@/i, '$1').replace(/\/+$/, '');
}

/** One source per uri and suite; a flat suite ("./", "nodistro/") has no components */
function sourcesOf(uris: string[], suites: string[], components: string[], archs?: string[]): AptSource[] {
    const result: AptSource[] = [];
    for (const raw of uris) {
        const uri = cleanUri(raw);
        if (!uri) {
            continue;
        }
        for (const suite of suites) {
            result.push({
                uri,
                suite,
                components: suite.endsWith('/') ? [] : components,
                ...(archs?.length ? { archs } : {}),
            });
        }
    }
    return result;
}

/**
 * The sources of type deb of a file in the one-line format (sources.list, sources.list.d/*.list), e.g.
 * "deb [arch=arm64 signed-by=/usr/share/keyrings/x.gpg] http://deb.debian.org/debian bookworm main contrib"
 *
 * @param text content of the file
 */
export function parseSourcesList(text: string): AptSource[] {
    const result: AptSource[] = [];
    for (const raw of text.split('\n')) {
        let line = raw.replace(/#.*$/, '').trim();
        if (!/^deb\s/.test(line)) {
            // comments, deb-src, empty lines
            continue;
        }
        line = line.slice(3).trim();
        let archs: string[] | undefined;
        if (line.startsWith('[')) {
            const end = line.indexOf(']');
            if (end < 0) {
                continue;
            }
            for (const option of line.slice(1, end).trim().split(/\s+/)) {
                const m = /^arch=(.+)$/.exec(option);
                if (m) {
                    archs = m[1].split(',').filter(Boolean);
                }
            }
            line = line.slice(end + 1).trim();
        }
        const [uri, suite, ...components] = line.split(/\s+/);
        if (uri && suite) {
            result.push(...sourcesOf([uri], [suite], components, archs));
        }
    }
    return result;
}

/**
 * The sources of type deb of a file in the format deb822 (sources.list.d/*.sources): stanzas with Types, URIs, Suites,
 * Components, Architectures and Enabled; a line that starts with a space continues the field before (e.g. a key in
 * Signed-By)
 *
 * @param text content of the file
 */
export function parseDeb822(text: string): AptSource[] {
    const result: AptSource[] = [];
    const stanzas: Record<string, string>[] = [];
    let fields: Record<string, string> = {};
    let last = '';
    for (const raw of [...text.split('\n'), '']) {
        const line = raw.replace(/\r$/, '');
        if (!line.trim()) {
            if (Object.keys(fields).length) {
                stanzas.push(fields);
            }
            fields = {};
            last = '';
        } else if (line.startsWith('#')) {
            // a comment, also within a stanza
        } else if (/^\s/.test(line)) {
            if (last) {
                fields[last] += `\n${line.trim()}`;
            }
        } else {
            const colon = line.indexOf(':');
            if (colon > 0) {
                last = line.slice(0, colon).trim().toLowerCase();
                fields[last] = line.slice(colon + 1).trim();
            }
        }
    }
    const list = (value: string | undefined): string[] => (value ?? '').split(/\s+/).filter(Boolean);
    for (const f of stanzas) {
        if (!list(f.types).includes('deb') || /^(no|false|off|disable|without|0)$/i.test(f.enabled ?? '')) {
            continue;
        }
        const archs = list(f.architectures);
        result.push(...sourcesOf(list(f.uris), list(f.suites), list(f.components), archs.length ? archs : undefined));
    }
    return result;
}

/** Where readDpkgInfo looks, and how it runs commands; other values only for the tests */
export interface DpkgPaths {
    platform: string;
    status: string;
    sourcesList: string;
    sourcesDir: string;
    /** Runs a command: whether it ended with 0, and its output */
    run: (cmd: string, args: string[]) => Promise<{ ok: boolean; out: string }>;
}

function runCommand(cmd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
    return new Promise(resolve => {
        execFile(cmd, args, { timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout) =>
            resolve({ ok: !error, out: String(stdout) }),
        );
    });
}

const DEFAULTS: DpkgPaths = {
    platform: process.platform,
    status: '/var/lib/dpkg/status',
    sourcesList: '/etc/apt/sources.list',
    sourcesDir: '/etc/apt/sources.list.d',
    run: runCommand,
};

/** The last result and what it was read from (times of the files) */
let cache: { key: string; info: DpkgInfo } | null = null;

async function mtime(path: string): Promise<string> {
    try {
        return String((await stat(path)).mtimeMs);
    } catch {
        return '-';
    }
}

/** The files of sources.list.d that apt reads, in its order */
async function sourceFiles(dir: string): Promise<string[]> {
    try {
        return (await readdir(dir))
            .filter(n => /^[\w.-]+\.(list|sources)$/.test(n))
            .sort()
            .map(n => join(dir, n));
    } catch {
        return [];
    }
}

/**
 * The packages and apt sources of this host (Inventory.dpkg); null without dpkg (no Linux, no Debian) or when it
 * cannot be read. The result stays until the status of dpkg (also a hold) or a file of the sources changes.
 *
 * @param paths other paths and commands, only for the tests
 */
export async function readDpkgInfo(paths: Partial<DpkgPaths> = {}): Promise<DpkgInfo | null> {
    const p = { ...DEFAULTS, ...paths };
    if (p.platform !== 'linux') {
        return null;
    }
    const statusTime = await mtime(p.status);
    if (statusTime === '-') {
        return null;
    }
    const files = await sourceFiles(p.sourcesDir);
    const key = [
        `${p.status}=${statusTime}`,
        ...(await Promise.all([p.sourcesList, p.sourcesDir, ...files].map(async f => `${f}=${await mtime(f)}`))),
    ].join('|');
    if (cache?.key === key) {
        return cache.info;
    }
    const arch = await p.run('dpkg', ['--print-architecture']);
    if (!arch.ok || !arch.out.trim()) {
        return null;
    }
    const [query, held] = await Promise.all([
        p.run('dpkg-query', ['-W', `-f=${DPKG_QUERY_FORMAT}`]),
        p.run('apt-mark', ['showhold']),
    ]);
    if (!query.ok || !held.ok) {
        return null;
    }
    const sources: AptSource[] = [];
    const seen = new Set<string>();
    for (const file of [p.sourcesList, ...files]) {
        let text: string;
        try {
            text = await readFile(file, 'utf8');
        } catch {
            continue;
        }
        for (const s of file.endsWith('.sources') ? parseDeb822(text) : parseSourcesList(text)) {
            const id = JSON.stringify([s.uri, s.suite, s.components, s.archs ?? null]);
            if (!seen.has(id)) {
                seen.add(id);
                sources.push(s);
            }
        }
    }
    const info: DpkgInfo = {
        arch: arch.out.trim(),
        packages: parseDpkgQuery(query.out, arch.out.trim()),
        held: held.out
            .split('\n')
            .map(l => l.trim())
            .filter(Boolean)
            .sort(),
        sources,
    };
    cache = { key, info };
    return info;
}

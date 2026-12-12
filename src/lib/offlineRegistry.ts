/**
 * An npm registry on 127.0.0.1 for the packages of an update folder (offline update from a USB stick, see
 * OfflineManifest in protocol.ts). npm asks it for the document of a package (GET /<name>, also /@scope%2fname) and
 * then for the tarballs; both come from the copy of the folder: npm/<name>/index.json and
 * npm/<name>/-/<name without scope>-<version>.tgz. The document lists only the versions whose tarball is there, with
 * the address of this registry; npm checks each tarball against dist.integrity of the document.
 *
 * No dependencies besides Node.js built-ins (and no imports of the agent): the detached runner uses it, and the script
 * for js-controller runs it on its own as the owner of the ioBroker directory:
 *     node offlineRegistry.js <folder> <file>
 * which writes the address to <file> once it listens and runs until it gets SIGTERM.
 */
import { createReadStream, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

/** A name of npm, with or without scope; no path tricks */
const NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i;
/** A tarball in the folder of a package */
const FILE = /^[a-z0-9][\w.~+-]*\.tgz$/i;

/** The name without scope, as npm names the tarball: "@iobroker/adapter-core" -> "adapter-core" */
export function unscopedName(name: string): string {
    return name.replace(/^@[^/]+\//, '');
}

/** File name of the tarball of name@version, e.g. "adapter-core-3.2.3.tgz" */
export function tarballName(name: string, version: string): string {
    return `${unscopedName(name)}-${version}.tgz`;
}

/**
 * Compares two versions as semver does it for valid versions (major.minor.patch, then a prerelease before the release),
 * without the package semver: the runner has no dependencies
 *
 * @returns negative if a < b, 0 if equal, positive if a > b
 */
export function compareSemver(a: string, b: string): number {
    const split = (v: string): { core: number[]; pre: string[] } => {
        const [main, ...rest] = v.replace(/\+.*$/, '').split('-');
        return {
            core: main.split('.').map(n => parseInt(n, 10) || 0),
            pre: rest.length ? rest.join('-').split('.') : [],
        };
    };
    const x = split(a);
    const y = split(b);
    for (let i = 0; i < 3; i++) {
        const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
        if (d) {
            return d;
        }
    }
    if (!x.pre.length || !y.pre.length) {
        // a release comes after its prereleases
        return y.pre.length - x.pre.length;
    }
    for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
        const p = x.pre[i];
        const q = y.pre[i];
        if (p === undefined || q === undefined) {
            return p === undefined ? -1 : 1;
        }
        const pn = /^\d+$/.test(p);
        const qn = /^\d+$/.test(q);
        if (pn && qn) {
            const d = Number(p) - Number(q);
            if (d) {
                return d;
            }
        } else if (pn !== qn) {
            return pn ? -1 : 1;
        } else if (p !== q) {
            return p < q ? -1 : 1;
        }
    }
    return 0;
}

/**
 * The document of a package as this registry sends it: only the versions whose tarball is there, each with the
 * address of this registry; dist-tags only to versions that are there, latest to the newest one if its own is not
 *
 * @param doc the document from the folder (npm/<name>/index.json)
 * @param name name of the package
 * @param base address of the registry, e.g. "http://127.0.0.1:41234"
 * @param has whether the tarball of the version is there
 * @returns null if no version is there
 */
export function servedPackument(
    doc: Record<string, unknown>,
    name: string,
    base: string,
    has: (version: string) => boolean,
): Record<string, unknown> | null {
    const versions: Record<string, unknown> = {};
    const all = (doc.versions && typeof doc.versions === 'object' ? doc.versions : {}) as Record<string, unknown>;
    for (const [version, raw] of Object.entries(all)) {
        if (!raw || typeof raw !== 'object' || !has(version)) {
            continue;
        }
        const manifest = raw as Record<string, unknown>;
        const dist = (manifest.dist && typeof manifest.dist === 'object' ? manifest.dist : {}) as Record<
            string,
            unknown
        >;
        versions[version] = {
            ...manifest,
            dist: { ...dist, tarball: `${base}/${name}/-/${tarballName(name, version)}` },
        };
    }
    const list = Object.keys(versions).sort(compareSemver);
    if (!list.length) {
        return null;
    }
    const tags: Record<string, string> = {};
    const docTags = (doc['dist-tags'] && typeof doc['dist-tags'] === 'object' ? doc['dist-tags'] : {}) as Record<
        string,
        unknown
    >;
    for (const [tag, version] of Object.entries(docTags)) {
        if (typeof version === 'string' && versions[version]) {
            tags[tag] = version;
        }
    }
    if (!tags.latest) {
        // the newest release, or the newest at all
        tags.latest = [...list].reverse().find(v => !v.includes('-')) ?? list[list.length - 1];
    }
    const result: Record<string, unknown> = { ...doc, name, 'dist-tags': tags, versions };
    if (doc.time && typeof doc.time === 'object') {
        const time: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(doc.time as Record<string, unknown>)) {
            if (key === 'created' || key === 'modified' || versions[key]) {
                time[key] = value;
            }
        }
        result.time = time;
    }
    return result;
}

/**
 * What npm asks for: the document of a package ("/semver", "/@scope%2fname", "/@scope/name") or a tarball
 * ("/semver/-/semver-7.6.3.tgz", "/@scope/name/-/name-1.0.0.tgz"); null for anything else
 *
 * @param pathname path of the request
 */
export function parseRequest(pathname: string): { name: string; file?: string } | null {
    let path: string;
    try {
        path = decodeURIComponent(pathname);
    } catch {
        return null;
    }
    path = path.replace(/^\/+/, '');
    const tarball = /^(.+)\/-\/([^/]+)$/.exec(path);
    if (tarball) {
        return NAME.test(tarball[1]) && FILE.test(tarball[2]) ? { name: tarball[1], file: tarball[2] } : null;
    }
    return NAME.test(path) ? { name: path } : null;
}

/** The registry while it runs */
export interface OfflineRegistry {
    /** Its address, e.g. "http://127.0.0.1:41234" (npm wants it with a slash at the end, see registryEnv) */
    url: string;
    /** Packages npm asked for that are not in the folder ("name" or "name/-/file") since the last clear */
    missing: Set<string>;
    close(): Promise<void>;
}

/**
 * Starts the registry on 127.0.0.1 on a free port
 *
 * @param dir the copy of the update folder (with npm/)
 * @param log a line for every request it cannot answer
 */
export function startRegistry(dir: string, log?: (line: string) => void): Promise<OfflineRegistry> {
    const missing = new Set<string>();
    let base = '';
    const fileOf = (name: string, file?: string): string =>
        join(dir, 'npm', ...name.split('/'), ...(file ? ['-', file] : ['index.json']));
    const exists = (path: string): boolean => {
        try {
            return statSync(path).isFile();
        } catch {
            return false;
        }
    };
    const notFound = (res: http.ServerResponse, what: string, key?: string): void => {
        if (key) {
            missing.add(key);
        }
        log?.(`404 ${what}`);
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    };
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url || '/', 'http://localhost').pathname;
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405);
            res.end();
            return;
        }
        const request = parseRequest(pathname);
        if (!request) {
            notFound(res, pathname);
            return;
        }
        if (request.file) {
            const path = fileOf(request.name, request.file);
            if (!exists(path)) {
                notFound(res, pathname, `${request.name}/-/${request.file}`);
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': statSync(path).size });
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            createReadStream(path)
                .on('error', () => res.destroy())
                .pipe(res);
            return;
        }
        let doc: Record<string, unknown>;
        try {
            doc = JSON.parse(readFileSync(fileOf(request.name), 'utf8')) as Record<string, unknown>;
        } catch {
            notFound(res, pathname, request.name);
            return;
        }
        const served = servedPackument(doc, request.name, base, version =>
            exists(fileOf(request.name, tarballName(request.name, version))),
        );
        if (!served) {
            notFound(res, pathname, request.name);
            return;
        }
        const body = Buffer.from(JSON.stringify(served));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length });
        res.end(req.method === 'HEAD' ? undefined : body);
    });
    // npm keeps its connections open: they must not hold the end
    server.keepAliveTimeout = 2000;
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            resolve({
                url: base,
                missing,
                close: () =>
                    new Promise<void>(done => {
                        server.close(() => done());
                        server.closeAllConnections();
                    }),
            });
        });
    });
}

/** Where NodeSource puts the headers of Node.js: node-gyp builds native modules with them, without a download */
export const NODE_HEADERS = '/usr/include/node/node.h';

/**
 * The environment for npm (and the CLI of ioBroker, whose npm inherits it): only this registry, no audit, no fund, no
 * check for a newer npm, an own cache; the headers of Node.js from the system if there
 *
 * @param url address of the registry
 * @param cache the cache of npm for this job (deleted afterwards)
 * @param headers whether the headers of Node.js are in /usr/include/node
 */
export function registryEnv(url: string, cache: string, headers = existsSync(NODE_HEADERS)): Record<string, string> {
    return {
        npm_config_registry: `${url}/`,
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
        npm_config_cache: cache,
        ...(headers ? { npm_config_nodedir: '/usr' } : {}),
    };
}

/**
 * Packages a failed npm call missed: those the registry did not have, and the versions npm found no match for
 * ("No matching version found for x@1.2.3", the version is not on the stick)
 *
 * @param output what the CLI printed
 * @param missing what the registry did not have
 */
export function missingPackages(output: string, missing: Iterable<string>): string[] {
    const names = new Set<string>();
    for (const m of output.matchAll(/No matching version found for (\S+?)\.?(?:\s|$)/g)) {
        names.add(m[1]);
    }
    for (const key of missing) {
        const file = /^(.+)\/-\/(.+)\.tgz$/.exec(key);
        names.add(file ? `${file[1]}@${file[2].slice(unscopedName(file[1]).length + 1)}` : key);
    }
    return [...names].sort();
}

if (require.main === module) {
    const [dir, file] = process.argv.slice(2);
    if (!dir || !file) {
        process.stderr.write('Usage: node offlineRegistry.js <folder> <file for the address>\n');
        process.exit(2);
    }
    startRegistry(dir, line => process.stderr.write(`[registry] ${line}\n`))
        .then(registry => {
            writeFileSync(`${file}.tmp`, `${registry.url}\n`);
            renameSync(`${file}.tmp`, file);
            const stop = (): void => void registry.close().then(() => process.exit(0));
            process.on('SIGTERM', stop);
            process.on('SIGINT', stop);
            // the script deletes the file when it ends: also an end if the signal does not reach this process
            setInterval(() => !existsSync(file) && stop(), 2000);
        })
        .catch(e => {
            process.stderr.write(`[registry] ${(e as Error).message}\n`);
            process.exit(1);
        });
}

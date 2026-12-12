import { createHash, verify, X509Certificate } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { majorOf } from './node';
import {
    OFFLINE_FORMAT,
    OID_CODE_SIGNING,
    offlinePackageFile,
    offlinePackument,
    splitPackageKey,
    type DesiredMessage,
    type OfflineAsset,
    type OfflineDeb,
    type OfflineManifest,
    type OfflineOs,
    type OfflineStatus,
} from './protocol';
import { readJson, writeJsonAtomic } from './util';

/**
 * Offline update from a USB stick (OfflineManifest in protocol.ts). The portal builds a signed folder with everything
 * the assets of a profile need without internet; the agent finds it on a stick (stick.ts), checks it, decides what to
 * do with it, copies what its asset needs into its data directory and runs the job from the copy: npm gets the packages
 * from a registry on 127.0.0.1 (offlineRegistry.ts), Node.js, js-controller and the updates of the operating system
 * (osUpdate.ts) come from the copy as well.
 *
 * What the agent does with a folder:
 * - the desired state of the server has the profile of the stick (same hash): the stick is the source of the packages
 *   for the regular job
 * - no desired state, or one older than the stick: the desired state of the stick replaces it, as if the server had
 *   sent it (a newer one of the server replaces it again)
 * - otherwise it waits (older): the server releases the profile of the stick when it sees StateMessage.offline
 * Only for a managed asset and without the emergency stop. The folder is a deliberate act of a person on site: no
 * rollout ring, no maintenance window, no fleet backup before Node.js (there is no internet for it).
 */

/** Data of the agent below its directory */
export const OFFLINE_COPIES = 'offline';
export const OFFLINE_FILE = 'offline.json';
/** Room left over besides the copy: npm keeps the tarballs once more in its cache while it installs */
export const COPY_MARGIN = 256 * 1024 * 1024;
/** A final outcome stays in the state message this long after the stick and the copy are gone */
export const FINAL_KEEP_MS = 3600_000;

export type StickState = OfflineStatus['state'];

/** The certificates of a PEM bundle, e.g. the platform CA of the enrollment (may hold several) */
export function splitPems(bundle: string): string[] {
    return bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

/** Extended key usages of a certificate (Node.js names them keyUsage, newer versions also extKeyUsage) */
function extendedKeyUsage(cert: X509Certificate): string[] {
    const c = cert as X509Certificate & { extKeyUsage?: string[] };
    return c.extKeyUsage ?? c.keyUsage ?? [];
}

/**
 * Checks the signature of manifest.json: signer.crt issued by the CA the agent trusts (the platform CA of its
 * enrollment), with the extended key usage codeSigning, which no certificate of a device or of the broker has; the
 * signature of the exact bytes with its key. The times of the certificate are not checked: devices without a clock.
 *
 * @param o what is in the folder
 * @param o.manifest bytes of manifest.json
 * @param o.signature content of manifest.sig (base64)
 * @param o.signer content of signer.crt (PEM)
 * @param o.ca the trusted CA (PEM, may hold several)
 * @returns null if it is fine, else why not (German, for the status)
 */
export function verifySignature(o: { manifest: Buffer; signature: string; signer: string; ca: string }): string | null {
    let signer: X509Certificate;
    try {
        signer = new X509Certificate(o.signer);
    } catch {
        return 'signer.crt ist kein Zertifikat';
    }
    const cas = splitPems(o.ca).flatMap(pem => {
        try {
            return [new X509Certificate(pem)];
        } catch {
            return [];
        }
    });
    if (!cas.some(ca => signer.checkIssued(ca) && signer.verify(ca.publicKey))) {
        return 'nicht von der Flottenverwaltung dieses Geräts signiert';
    }
    if (!extendedKeyUsage(signer).includes(OID_CODE_SIGNING)) {
        return 'das Zertifikat ist nicht zum Signieren von Updates bestimmt';
    }
    let ok = false;
    try {
        ok = verify('sha256', o.manifest, signer.publicKey, Buffer.from(o.signature.trim(), 'base64'));
    } catch {
        // no signature at all
    }
    return ok ? null : 'die Signatur passt nicht zu manifest.json (verändert oder beschädigt)';
}

/** A relative path in the folder: no way out of it */
export function safePath(path: unknown): path is string {
    return (
        typeof path === 'string' &&
        /^[\w@+.~-]+(\/[\w@+.~-]+)*$/.test(path) &&
        !path.split('/').some(p => p === '.' || p === '..')
    );
}

/** The device the agent is: what a folder must be for */
export interface StickIdentity {
    /** Platform CA of the enrollment (PEM) */
    ca: string;
    tenantId: string;
    deviceId: string;
    assetId?: string;
}

/** A folder on the stick, checked */
export type FolderCheck =
    | { ok: true; dir: string; manifest: OfflineManifest; entry: OfflineAsset }
    | { ok: false; dir: string; state: 'invalid' | 'foreign'; detail: string; manifest?: OfflineManifest };

function isManifest(m: unknown): m is OfflineManifest {
    const x = m as OfflineManifest;
    return (
        !!x &&
        typeof x === 'object' &&
        typeof x.id === 'string' &&
        // becomes the name of a directory of the copy
        /^[A-Za-z0-9_-]{1,64}$/.test(x.id) &&
        typeof x.tenantId === 'string' &&
        typeof x.createdAt === 'number' &&
        !!x.profile &&
        typeof x.profile.hash === 'string' &&
        Array.isArray(x.assets) &&
        Array.isArray(x.node) &&
        !!x.files &&
        typeof x.files === 'object'
    );
}

/** The updates of the operating system of an entry (OfflineAsset.os), if it has them: their files stay in os/ */
function isOs(os: OfflineOs): boolean {
    return (
        !!os &&
        typeof os === 'object' &&
        typeof os.dir === 'string' &&
        /^os\/[\w-]+$/.test(os.dir) &&
        Array.isArray(os.packages) &&
        os.packages.every(
            p =>
                !!p &&
                typeof p === 'object' &&
                typeof p.name === 'string' &&
                typeof p.version === 'string' &&
                (p.from === undefined || typeof p.from === 'string') &&
                safePath(p.file) &&
                p.file.startsWith('os/pool/'),
        ) &&
        typeof os.kernel === 'boolean' &&
        typeof os.reboot === 'boolean'
    );
}

/**
 * Whether the entry of an asset in the manifest is complete and well-formed
 *
 * @param e the entry
 */
export function isEntry(e: OfflineAsset): boolean {
    return (
        !!e.desired?.profile &&
        typeof e.desired.ts === 'number' &&
        Array.isArray(e.packages) &&
        e.packages.every(p => typeof p === 'string') &&
        (e.os === undefined || isOs(e.os))
    );
}

/** Largest manifest.json, manifest.sig and signer.crt read before the signature is checked */
const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_SMALL = 64 * 1024;

/**
 * Reads a regular file of the stick of at most max bytes (no link, no device, no pipe)
 *
 * @param file path
 * @param max largest size
 */
async function readCapped(file: string, max: number): Promise<Buffer> {
    const s = await lstat(file);
    if (!s.isFile() || s.size > max) {
        throw new Error(`${basename(file)}: keine Datei oder zu groß`);
    }
    return readFile(file);
}

/**
 * Checks a folder beekeeper-update: signature, format, tenant, and the entry of this device
 *
 * @param dir the folder
 * @param me this device
 */
export async function checkFolder(dir: string, me: StickIdentity): Promise<FolderCheck> {
    const invalid = (detail: string, manifest?: OfflineManifest): FolderCheck => ({
        ok: false,
        dir,
        state: 'invalid',
        detail: `Update-Ordner ungültig: ${detail}`,
        ...(manifest ? { manifest } : {}),
    });
    let bytes: Buffer;
    let signature: string;
    let signer: string;
    try {
        bytes = await readCapped(join(dir, 'manifest.json'), MAX_MANIFEST);
    } catch {
        return invalid('manifest.json nicht lesbar');
    }
    try {
        signature = (await readCapped(join(dir, 'manifest.sig'), MAX_SMALL)).toString('utf8');
        signer = (await readCapped(join(dir, 'signer.crt'), MAX_SMALL)).toString('utf8');
    } catch {
        return invalid('nicht signiert (manifest.sig oder signer.crt fehlt)');
    }
    const bad = verifySignature({ manifest: bytes, signature, signer, ca: me.ca });
    if (bad) {
        return invalid(bad);
    }
    let manifest: unknown;
    try {
        manifest = JSON.parse(bytes.toString('utf8'));
    } catch {
        return invalid('manifest.json ist kein JSON');
    }
    if ((manifest as OfflineManifest)?.format !== OFFLINE_FORMAT) {
        return invalid(
            `Format ${(manifest as OfflineManifest)?.format} wird nicht unterstützt (ioBroker.bee aktualisieren)`,
        );
    }
    if (!isManifest(manifest)) {
        return invalid('manifest.json ist unvollständig');
    }
    if (manifest.tenantId !== me.tenantId) {
        return { ok: false, dir, state: 'foreign', detail: 'Update-Ordner eines anderen Mandanten', manifest };
    }
    const entry = manifest.assets.find(a => a?.deviceId === me.deviceId);
    if (!entry || (me.assetId && entry.assetId !== me.assetId)) {
        return {
            ok: false,
            dir,
            state: 'foreign',
            detail: `Update-Ordner ist nicht für diese Anlage (${manifest.assets.length} andere Anlagen)`,
            manifest,
        };
    }
    if (!isEntry(entry)) {
        return invalid('der Eintrag dieser Anlage ist unvollständig', manifest);
    }
    return { ok: true, dir, manifest, entry };
}

/**
 * The folder to take when the stick has several: the newest one for this device; else why none fits (foreign before
 * invalid: a folder of another asset tells the person more)
 *
 * @param checks the folders found
 */
export function pickFolder(checks: FolderCheck[]): FolderCheck | null {
    const valid = checks
        .filter((c): c is Extract<FolderCheck, { ok: true }> => c.ok)
        .sort((a, b) => b.manifest.createdAt - a.manifest.createdAt);
    return valid[0] ?? checks.find(c => !c.ok && c.state === 'foreign') ?? checks[0] ?? null;
}

export type OfflineDecision = 'source' | 'adopt' | 'older';

/**
 * What the desired state of a stick is to the agent
 *
 * @param stick the desired state of the stick (OfflineAsset.desired)
 * @param current the desired state the agent follows now (of the server, or of an earlier stick)
 * @returns source: the same profile, the stick only brings the packages; adopt: the stick is newer, its desired state
 *     replaces the current one; older: the server set another profile after the stick was built, it waits
 */
export function decideOffline(stick: DesiredMessage, current: DesiredMessage | null): OfflineDecision {
    if (current?.profile && stick.profile && current.profile.hash === stick.profile.hash) {
        return 'source';
    }
    if (!current || stick.ts > current.ts) {
        return 'adopt';
    }
    return 'older';
}

/**
 * Why the agent does not use the stick at all: an asset that is not managed, the emergency stop
 *
 * @param stick the desired state of the stick
 * @param halted the emergency stop is on
 */
export function offlineRefusal(stick: DesiredMessage, halted: boolean): string | null {
    if (halted) {
        return 'Not-Aus der Flottenverwaltung aktiv: der Stick wird nicht verwendet';
    }
    if (stick.mode !== 'managed') {
        return `Die Anlage ist nicht verwaltet (Modus ${stick.mode}): der Stick wird nicht verwendet`;
    }
    return null;
}

/** The packages of Node.js on the stick for this architecture */
export function debsFor(manifest: OfflineManifest, arch: string | null): OfflineDeb[] {
    return arch ? manifest.node.filter(d => d?.arch === arch && safePath(d.file)) : [];
}

/**
 * The package of Node.js for the major line, if the stick has one (the newest)
 *
 * @param debs packages of this architecture
 * @param major the major line, e.g. "22"
 */
export function nodeDebFor(debs: OfflineDeb[], major: string): OfflineDeb | undefined {
    return debs
        .filter(d => String(majorOf(d.version)) === major)
        .sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }))[0];
}

/**
 * The files of the folder this asset needs: the npm packages with their documents, the packages of the server of its
 * profile, Node.js for its architecture, the updates of its operating system (its source and the packages)
 *
 * @param manifest the manifest
 * @param entry the entry of this asset
 * @param arch architecture as dpkg names it; null: no Debian, no Node.js
 */
export function neededFiles(manifest: OfflineManifest, entry: OfflineAsset, arch: string | null): string[] {
    const files = new Set<string>();
    for (const key of entry.packages) {
        const p = splitPackageKey(key);
        const doc = p ? offlinePackument(p.name) : '';
        const tgz = p ? offlinePackageFile(p.name, p.version) : '';
        if (!p || !safePath(doc) || !safePath(tgz)) {
            throw new Error(`Ungültiger Paketname im Manifest: ${key}`);
        }
        files.add(doc);
        files.add(tgz);
    }
    for (const a of Object.values(entry.desired.profile?.adapters ?? {})) {
        if (a.tarball) {
            if (!/^[0-9a-f]{64}$/.test(a.tarball.sha256)) {
                throw new Error('Ungültige Prüfsumme eines Pakets im Manifest');
            }
            files.add(`packages/${a.tarball.sha256}.tgz`);
        }
    }
    for (const d of debsFor(manifest, arch)) {
        files.add(d.file);
    }
    if (entry.os) {
        files.add(`${entry.os.dir}/Packages`);
        files.add(`${entry.os.dir}/Release`);
        for (const p of entry.os.packages) {
            files.add(p.file);
        }
    }
    return [...files].sort();
}

/**
 * Size of the files on the stick; each must be listed in the manifest
 *
 * @param from the folder on the stick
 * @param files paths in it
 * @param hashes OfflineManifest.files
 * @returns bytes per file
 */
export async function measureFiles(
    from: string,
    files: string[],
    hashes: Record<string, string>,
): Promise<Record<string, number>> {
    const sizes: Record<string, number> = {};
    for (const file of files) {
        if (!/^[0-9a-f]{64}$/.test(hashes[file] ?? '')) {
            throw new Error(`${file} ist nicht im Manifest`);
        }
        let s;
        try {
            s = await lstat(join(from, ...file.split('/')));
        } catch {
            throw new Error(`${file} fehlt auf dem Stick`);
        }
        // a regular file only: a link, a device or a pipe could block the copy or fill the disk
        if (!s.isFile()) {
            throw new Error(`${file} auf dem Stick ist keine Datei`);
        }
        sizes[file] = s.size;
    }
    return sizes;
}

async function hashOf(file: string): Promise<string | null> {
    try {
        const hash = createHash('sha256');
        await pipeline(createReadStream(file), hash);
        return hash.digest('hex');
    } catch {
        return null;
    }
}

/**
 * Copies the files and checks each against its SHA-256 of the manifest while it copies; a file that is there already
 * with the right content stays (a copy interrupted by a restart goes on)
 *
 * @param o what to copy
 * @param o.from the folder on the stick
 * @param o.to the copy
 * @param o.sizes the files with their size (measureFiles)
 * @param o.hashes OfflineManifest.files
 * @param o.progress bytes copied so far and of all
 */
export async function copyFiles(o: {
    from: string;
    to: string;
    sizes: Record<string, number>;
    hashes: Record<string, string>;
    progress?: (done: number, total: number) => void;
}): Promise<void> {
    const total = Object.values(o.sizes).reduce((a, b) => a + b, 0);
    let done = 0;
    for (const [file, size] of Object.entries(o.sizes)) {
        const target = join(o.to, ...file.split('/'));
        if ((await hashOf(target)) === o.hashes[file]) {
            done += size;
            o.progress?.(done, total);
            continue;
        }
        await mkdir(dirname(target), { recursive: true });
        const hash = createHash('sha256');
        const tap = new Transform({
            transform(chunk: Buffer, _enc, cb) {
                hash.update(chunk);
                done += chunk.length;
                o.progress?.(done, total);
                cb(null, chunk);
            },
        });
        try {
            // no more than measured (and checked against the free space): a file that grew fails the checksum
            await pipeline(
                size > 0
                    ? createReadStream(join(o.from, ...file.split('/')), { start: 0, end: size - 1 })
                    : Readable.from([]),
                tap,
                createWriteStream(`${target}.part`),
            );
        } catch (e) {
            await rm(`${target}.part`, { force: true });
            throw new Error(`${file} nicht kopiert: ${(e as Error).message}`);
        }
        if (hash.digest('hex') !== o.hashes[file]) {
            await rm(`${target}.part`, { force: true });
            throw new Error(`${file} auf dem Stick ist beschädigt (Prüfsumme stimmt nicht)`);
        }
        await rename(`${target}.part`, target);
    }
}

/** The copy of a folder in the data directory, for the job */
export interface OfflineCopy {
    /** OfflineManifest.id */
    id: string;
    /** Directory of the copy: the same paths as in the folder */
    dir: string;
    createdAt: number;
    profile: OfflineManifest['profile'];
    /** The entry of this asset */
    entry: OfflineAsset;
    /** Node.js on the stick for this architecture */
    node: OfflineDeb[];
    jsController: string | null;
    /** All files are there and checked */
    complete: boolean;
}

/** What the agent keeps in offline.json */
export interface OfflineFile {
    copy?: OfflineCopy;
    status?: OfflineStatus;
    /** When the status was set (ms) */
    statusTs?: number;
    /**
     * The desired state of a stick replaced the one of the server: its ts and the hash of its profile, and the one it
     * replaced (JSON without ts), which the server sends again after its own restart (with a new ts)
     */
    adopted?: { ts: number; hash: string; replaced: string | null };
    /** How a folder ended, by its id: a stick that stays in is not used twice */
    handled?: Record<string, { state: 'done' | 'failed'; detail: string; ts: number }>;
}

/** What a search for sticks found */
export interface StickScan {
    /** Folders beekeeper-update that can be read now */
    folders: string[];
    /** A stick that could not be mounted, and why (German) */
    refused?: string;
}

/** What the planner of the agent says about a desired state of a stick */
export interface OfflineCheck {
    /** A job would change something */
    job: boolean;
    /** Why no job would run for it at all (own installations, blocked before) */
    blocked?: string;
}

export interface OfflineDeps {
    dataDir: string;
    log: ioBroker.Logger;
    /** Searches the sticks (stick.ts); release unmounts what it mounted */
    scanner: { scan(): Promise<StickScan>; release(): Promise<void> };
    /** This device; null while it is not enrolled */
    identity: () => StickIdentity | null;
    /** The desired state the agent follows now */
    desired: () => DesiredMessage | null;
    halted: () => boolean;
    /** Architecture as dpkg names it (null: no Debian) */
    arch: () => Promise<string | null>;
    /** Free bytes at the data directory (null: unknown) */
    freeBytes: () => Promise<number | null>;
    /**
     * Whether a job would run for the desired state of a stick, with what is on the stick
     *
     * @param desired desired state of the stick
     * @param copy what the stick offers besides the adapters (Node.js, js-controller, the operating system)
     */
    check: (
        desired: DesiredMessage,
        copy: Pick<OfflineCopy, 'node' | 'jsController' | 'entry'>,
    ) => Promise<OfflineCheck>;
    /** Takes the desired state of the stick as if the server had sent it */
    adopt: (desired: DesiredMessage) => Promise<void>;
    /** A copy is ready: try the job now */
    reconcile: () => void;
    /** The id of the copy the running job uses, if any */
    jobUses: () => string | null;
    /**
     * The status changed
     *
     * @param status the new one (null: nothing to report)
     * @param changed its state changed (not only the detail): send it now
     */
    onStatus: (status: OfflineStatus | null, changed: boolean) => void;
    /** The clock (ms); tests */
    now?: () => number;
}

/**
 * The offline update on this device: searches the stick (tick, every 30 s), checks and copies the folder, offers the
 * copy to the reconciliation (sourceFor) and keeps the status for the state message.
 */
export class OfflineManager {
    private file: OfflineFile = {};
    private readonly path: string;
    private busy = false;
    private saving: Promise<void> = Promise.resolve();
    /** The first search after the start: a copy that waits is offered to the reconciliation once */
    private kick = true;
    /** A stick was there at the last search */
    private present = false;
    private lastProgress = 0;
    private readonly now: () => number;
    /** Checks by folder: path, size and time of manifest.json */
    private readonly checked = new Map<string, { key: string; check: FolderCheck }>();
    /** The folder of a copy interrupted by a restart: the copy of the same stick goes on in it */
    private leftover: string | null = null;
    /** Folders whose copy failed (damaged): not again before the stick was out */
    private readonly copyFailed = new Set<string>();
    /** The folder the last scan chose */
    private lastBest: FolderCheck | null = null;

    constructor(private readonly deps: OfflineDeps) {
        this.path = join(deps.dataDir, OFFLINE_FILE);
        this.now = deps.now ?? Date.now;
    }

    /** Directory of the copies */
    get copiesDir(): string {
        return join(this.deps.dataDir, OFFLINE_COPIES);
    }

    /** The copy and its state (tests, main) */
    get state(): Readonly<OfflineFile> {
        return this.file;
    }

    /** A copy is being made: a job waits for it instead of loading the packages from the internet */
    get copying(): boolean {
        return !!this.file.copy && !this.file.copy.complete;
    }

    /**
     * Reads offline.json. A copy that was not finished goes on with the same stick (the files copied and checked
     * stay), else its folder goes; folders of copies nobody knows any more go as well.
     */
    async load(): Promise<void> {
        this.file = (await readJson<OfflineFile>(this.path)) ?? {};
        const copy = this.file.copy;
        if (copy && !copy.complete) {
            this.deps.log.info(`USB stick: the copy of ${copy.id} was interrupted, it goes on with the stick`);
            this.leftover = copy.dir;
            delete this.file.copy;
            await this.save();
        } else if (copy && this.file.status?.state === 'running' && this.deps.jobUses() !== copy.id) {
            // the job ended while the agent was gone and did not say how: the copy is ready again
            await this.setStatus({ ...this.statusOf(copy), state: 'ready', detail: 'Kopiert, wartet auf den Auftrag' });
        }
        await this.removeStrays();
        // nothing reported yet: the stick may still be in
        this.deps.onStatus(this.report(), false);
    }

    /** The directory of the copy of a folder */
    private copyDir(id: string): string {
        // isManifest allows letters, digits, _ and - only; never . or .. (dropCopy removes the directory)
        return join(this.copiesDir, id.replace(/[^\w-]/g, '_') || '_');
    }

    /** Folders of copies that are neither the copy nor the one to go on with (the caches of npm stay: jobs) */
    private async removeStrays(): Promise<void> {
        const keep = new Set([this.file.copy?.dir, this.leftover].filter(d => !!d).map(d => basename(d!)));
        let entries: string[] = [];
        try {
            entries = await readdir(this.copiesDir);
        } catch {
            return;
        }
        for (const name of entries) {
            if (!keep.has(name) && !name.startsWith('npm-cache') && !name.startsWith('registry-address')) {
                await rm(join(this.copiesDir, name), { recursive: true, force: true }).catch(() => {});
            }
        }
    }

    /** One write at a time: the progress of the copy writes while the copy goes on */
    private save(): Promise<void> {
        const data = JSON.parse(JSON.stringify(this.file)) as OfflineFile;
        this.saving = this.saving
            .catch(() => {})
            .then(async () => {
                await mkdir(this.deps.dataDir, { recursive: true });
                await writeJsonAtomic(this.path, data);
            });
        return this.saving;
    }

    private statusOf(copy: { id: string; profile: OfflineManifest['profile'] }): Omit<OfflineStatus, 'state'> {
        return { id: copy.id, profileId: copy.profile.id, profileHash: copy.profile.hash };
    }

    private async setStatus(status: OfflineStatus | null): Promise<void> {
        const before = this.file.status;
        if (JSON.stringify(before ?? null) === JSON.stringify(status)) {
            return;
        }
        const changed = before?.state !== status?.state || before?.id !== status?.id;
        if (status) {
            this.file.status = status;
            this.file.statusTs = this.now();
        } else {
            delete this.file.status;
            delete this.file.statusTs;
        }
        await this.save();
        this.deps.onStatus(this.report(), changed);
    }

    /** The status for the state message: while a stick is in or a copy is used, a final one for an hour after */
    report(): OfflineStatus | null {
        const s = this.file.status;
        if (!s) {
            return null;
        }
        const final = s.state === 'done' || s.state === 'failed';
        if (this.present || this.file.copy || (final && this.now() - (this.file.statusTs ?? 0) < FINAL_KEEP_MS)) {
            return s;
        }
        return null;
    }

    /**
     * A stick for this desired state is plugged in and not copied yet: the job waits for the copy (the next tick)
     * instead of loading the packages from the internet, e.g. over radio right after the server released the profile
     *
     * @param desired the desired state the job would follow
     */
    waitsFor(desired: DesiredMessage | null): boolean {
        const best = this.lastBest;
        if (!desired?.profile || !best?.ok || this.file.copy?.complete) {
            return false;
        }
        const id = best.manifest.id;
        if (this.file.handled?.[id] || this.copyFailed.has(best.dir)) {
            return false;
        }
        // refused, not enough space: the status says why, the job does not wait for it
        if (this.file.status?.id === id && this.file.status.state === 'failed') {
            return false;
        }
        return (
            !offlineRefusal(best.entry.desired, this.deps.halted()) &&
            decideOffline(best.entry.desired, desired) !== 'older'
        );
    }

    /**
     * The complete copy that has the profile of this desired state, for the job
     *
     * @param desired the desired state the job follows
     */
    sourceFor(desired: DesiredMessage | null): OfflineCopy | null {
        const copy = this.file.copy;
        return copy?.complete && desired?.profile && copy.entry.desired.profile?.hash === desired.profile.hash
            ? copy
            : null;
    }

    /**
     * Whether a desired state of the server replaces the one the agent took from a stick: a newer one does, unless it
     * is the one the stick replaced (the server sends it again with a new ts after its restart)
     *
     * @param msg desired state of the server
     */
    acceptsDesired(msg: DesiredMessage | null): boolean {
        const adopted = this.file.adopted;
        if (!adopted || !msg) {
            return true;
        }
        if (msg.profile?.hash === adopted.hash) {
            return true;
        }
        return msg.ts > adopted.ts && JSON.stringify({ ...msg, ts: 0 }) !== adopted.replaced;
    }

    /** A desired state of the server was taken (acceptsDesired): it ends the one of a stick */
    async desiredAccepted(): Promise<void> {
        if (this.file.adopted) {
            delete this.file.adopted;
            await this.save();
        }
    }

    /** The job started from the copy */
    async jobStarted(copy: OfflineCopy): Promise<void> {
        await this.setStatus({
            ...this.statusOf(copy),
            state: 'running',
            detail: `Update auf ${copy.profile.name} läuft`,
        });
    }

    /**
     * The job of the copy ended
     *
     * @param id the copy (JobFile.offline)
     * @param result how
     * @param detail what the job says
     */
    async jobFinished(id: string, result: 'done' | 'blocked' | 'waiting', detail: string): Promise<void> {
        const copy = this.file.copy?.id === id ? this.file.copy : null;
        if (result === 'waiting') {
            // emergency stop during the rollout: the job comes again, with the copy
            if (copy) {
                await this.setStatus({ ...this.statusOf(copy), state: 'ready', detail: `Wartet: ${detail}` });
            }
            return;
        }
        await this.finish(
            copy ?? { id, profile: { id: '', name: '', hash: '' } },
            result === 'done' ? 'done' : 'failed',
            detail,
        );
    }

    /**
     * The reconciliation found nothing to do for the copy: the system has the profile already
     *
     * @param copy the copy
     */
    async nothingToDo(copy: OfflineCopy): Promise<void> {
        await this.finish(copy, 'done', 'Anlage hat den Stand schon');
    }

    /**
     * The reconciliation will not run the job of the copy (blocked, own installations, not managed)
     *
     * @param copy the copy
     * @param reason why
     */
    async refused(copy: OfflineCopy, reason: string): Promise<void> {
        await this.finish(copy, 'failed', reason);
    }

    /**
     * The job of the copy waits (maintenance conditions, emergency stop)
     *
     * @param copy the copy
     * @param reason why
     */
    async waiting(copy: OfflineCopy, reason: string): Promise<void> {
        await this.setStatus({
            ...this.statusOf(copy),
            state: 'ready',
            detail: `Kopiert, Stick kann abgezogen werden; wartet: ${reason}`,
        });
    }

    private async finish(
        copy: { id: string; profile: OfflineManifest['profile'] },
        state: 'done' | 'failed',
        detail: string,
    ): Promise<void> {
        const handled = { ...this.file.handled, [copy.id]: { state, detail, ts: this.now() } };
        // the last 20 are enough: a stick stays in, it is not a history
        this.file.handled = Object.fromEntries(
            Object.entries(handled)
                .sort((a, b) => b[1].ts - a[1].ts)
                .slice(0, 20),
        );
        if (this.file.copy?.id === copy.id) {
            await this.dropCopy();
        }
        await this.setStatus({
            ...(copy.profile.hash ? this.statusOf(copy) : { id: copy.id }),
            state,
            detail,
        });
    }

    private async dropCopy(): Promise<void> {
        const copy = this.file.copy;
        delete this.file.copy;
        await this.save();
        if (copy) {
            await rm(copy.dir, { recursive: true, force: true }).catch(() => {});
        }
        await rm(join(this.copiesDir, 'npm-cache'), { recursive: true, force: true }).catch(() => {});
    }

    /** Looks for a stick and acts on it; every 30 s, and when the desired state or a job changed */
    async tick(): Promise<void> {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            await this.step();
        } catch (e) {
            this.deps.log.warn(`USB stick: ${(e as Error).message}`);
        } finally {
            this.busy = false;
        }
    }

    /** Checks a folder once per version of its manifest.json */
    private async checkCached(dir: string, me: StickIdentity): Promise<FolderCheck> {
        let key = '';
        try {
            const s = await stat(join(dir, 'manifest.json'));
            key = `${s.size}:${s.mtimeMs}:${me.deviceId}`;
        } catch {
            // checkFolder says what is missing
        }
        const cached = this.checked.get(dir);
        if (key && cached?.key === key) {
            return cached.check;
        }
        const check = await checkFolder(dir, me);
        if (key) {
            this.checked.set(dir, { key, check });
        }
        return check;
    }

    private async step(): Promise<void> {
        const me = this.deps.identity();
        if (!me) {
            return;
        }
        const scan = await this.deps.scanner.scan();
        const checks: FolderCheck[] = [];
        for (const dir of scan.folders) {
            checks.push(await this.checkCached(dir, me));
        }
        for (const dir of [...this.checked.keys(), ...this.copyFailed]) {
            if (!scan.folders.includes(dir)) {
                this.checked.delete(dir);
                this.copyFailed.delete(dir);
            }
        }
        const wasPresent = this.present;
        this.present = checks.length > 0 || !!scan.refused;
        const best = pickFolder(checks);
        this.lastBest = best ?? null;
        let copy = this.file.copy;
        if (this.leftover && !(best?.ok && this.copyDir(best.manifest.id) === this.leftover)) {
            // the stick of the interrupted copy is not there (any more)
            await rm(this.leftover, { recursive: true, force: true }).catch(() => {});
            this.leftover = null;
        }

        if (copy && this.deps.jobUses() === copy.id) {
            // the job runs from the copy, the stick is not needed any more
            await this.deps.scanner.release();
            return;
        }
        if (copy?.complete) {
            const newer = best?.ok && best.manifest.id !== copy.id && best.manifest.createdAt > copy.createdAt;
            if (!newer) {
                await this.keepCopy(copy);
                return;
            }
            this.deps.log.info(`USB stick: ${best.manifest.id} is newer than the copy of ${copy.id}, which goes`);
            await this.dropCopy();
            copy = undefined;
        }
        if (!best) {
            if (copy) {
                // an unfinished copy without its stick
                await this.dropCopy();
            }
            if (scan.refused) {
                await this.setStatus({
                    state: 'failed',
                    detail: `Stick erkannt, aber nicht eingehängt: ${scan.refused}`,
                });
            } else if (wasPresent || this.file.status) {
                const s = this.file.status;
                // what is not final has no meaning without the stick
                if (s && s.state !== 'done' && s.state !== 'failed') {
                    await this.setStatus(null);
                } else {
                    this.deps.onStatus(this.report(), false);
                }
            }
            return;
        }
        if (!best.ok) {
            await this.setStatus({
                ...(best.manifest ? this.statusOf(best.manifest) : {}),
                state: best.state,
                detail: best.detail,
            });
            return;
        }
        const { manifest, entry } = best;
        const base = this.statusOf(manifest);
        const handled = this.file.handled?.[manifest.id];
        if (handled) {
            await this.setStatus({ ...base, state: handled.state, detail: handled.detail });
            await this.deps.scanner.release();
            return;
        }
        if (this.copyFailed.has(best.dir)) {
            // the status says why; plugged in again, it is tried again
            return;
        }
        const refusal = offlineRefusal(entry.desired, this.deps.halted());
        if (refusal) {
            await this.setStatus({ ...base, state: 'failed', detail: refusal });
            return;
        }
        const current = this.deps.desired();
        const decision = decideOffline(entry.desired, current);
        if (decision === 'older') {
            await this.setStatus({
                ...base,
                state: 'older',
                detail: `Die Flottenverwaltung hat nach dem Stick einen anderen Stand festgelegt (${current?.profile?.name ?? 'kein Profil'}); wartet auf die Freigabe von ${manifest.profile.name}`,
            });
            return;
        }
        const arch = await this.deps.arch();
        const offer = { node: debsFor(manifest, arch), jsController: manifest.jsController, entry };
        // with the same profile the job follows the desired state of the server
        const check = await this.deps.check(decision === 'source' && current ? current : entry.desired, offer);
        if (check.blocked) {
            this.deps.log.warn(`USB stick: ${manifest.id} (${manifest.profile.name}) not used: ${check.blocked}`);
            await this.finish(manifest, 'failed', check.blocked);
            return;
        }
        if (!check.job) {
            // taken also when nothing changes: else the agent goes back to the older profile of the server later
            if (decision === 'adopt') {
                await this.adopt(entry.desired);
            }
            this.deps.log.info(`USB stick: ${manifest.id} (${manifest.profile.name}): the system has it already`);
            await this.finish(manifest, 'done', 'Anlage hat den Stand schon');
            await this.deps.scanner.release();
            return;
        }
        if (!(await this.copy(best.dir, manifest, entry, arch))) {
            return;
        }
        // decided again: a desired state of the server may have come while copying (then an older stick is not taken)
        this.kick = true;
        await this.keepCopy(this.file.copy!);
    }

    /**
     * A copy waits for its job: it stays while its profile is the one to reach (or the stick is newer than the desired
     * state of the server, then that one is taken), else it goes
     *
     * @param copy the copy
     */
    private async keepCopy(copy: OfflineCopy): Promise<void> {
        await this.deps.scanner.release();
        const refusal = offlineRefusal(copy.entry.desired, this.deps.halted());
        const decision = decideOffline(copy.entry.desired, this.deps.desired());
        if (decision === 'older' || (refusal && !this.deps.halted())) {
            this.deps.log.info(`USB stick: the copy of ${copy.id} is not needed any more`);
            await this.dropCopy();
            await this.setStatus(
                refusal
                    ? { ...this.statusOf(copy), state: 'failed', detail: refusal }
                    : {
                          ...this.statusOf(copy),
                          state: 'older',
                          detail: `Die Flottenverwaltung hat einen anderen Stand festgelegt (${this.deps.desired()?.profile?.name ?? 'kein Profil'})`,
                      },
            );
            return;
        }
        let offer = this.kick;
        this.kick = false;
        if (decision === 'adopt' && !refusal) {
            await this.adopt(copy.entry.desired);
            offer = true;
        }
        if (this.file.status?.state !== 'ready') {
            await this.setStatus({
                ...this.statusOf(copy),
                state: 'ready',
                detail: 'Kopiert, Stick kann abgezogen werden',
            });
            offer = true;
        }
        // otherwise the reconciliation comes at its interval (maintenance conditions, emergency stop)
        if (offer) {
            this.deps.reconcile();
        }
    }

    private async adopt(desired: DesiredMessage): Promise<void> {
        const current = this.deps.desired();
        if (current?.profile?.hash === desired.profile?.hash && current?.ts === desired.ts) {
            return;
        }
        // the one of the server it replaces: the server sends it again after its restart, with a new ts
        const replaced =
            this.file.adopted?.replaced ??
            (current && !this.file.adopted ? JSON.stringify({ ...current, ts: 0 }) : null);
        this.file.adopted = { ts: desired.ts, hash: desired.profile!.hash, replaced };
        await this.save();
        await this.deps.adopt(desired);
    }

    /**
     * Copies what the asset needs; status copying, then ready (or failed)
     *
     * @returns true once the copy is complete
     */
    private async copy(
        from: string,
        manifest: OfflineManifest,
        entry: OfflineAsset,
        arch: string | null,
    ): Promise<boolean> {
        const base = this.statusOf(manifest);
        const dir = this.copyDir(manifest.id);
        // a copy interrupted by a restart goes on here (copyFiles keeps what is there and right)
        this.leftover = null;
        const copy: OfflineCopy = {
            id: manifest.id,
            dir,
            createdAt: manifest.createdAt,
            profile: manifest.profile,
            entry,
            node: debsFor(manifest, arch),
            jsController: manifest.jsController,
            complete: false,
        };
        let sizes: Record<string, number>;
        try {
            const files = neededFiles(manifest, entry, arch);
            sizes = await measureFiles(from, files, manifest.files);
        } catch (e) {
            // not handled: complete (e.g. the ZIP extracted to the end) and plugged in again, it is tried again
            this.copyFailed.add(from);
            await this.setStatus({
                ...base,
                state: 'failed',
                detail: `Update-Ordner unvollständig: ${(e as Error).message}`,
            });
            return false;
        }
        const total = Object.values(sizes).reduce((a, b) => a + b, 0);
        const free = await this.deps.freeBytes();
        const needed = total + Math.max(COPY_MARGIN, total);
        if (free !== null && free < needed) {
            const mb = (n: number): number => Math.ceil(n / 1024 / 1024);
            // not handled: after cleaning up, the stick works again
            await this.setStatus({
                ...base,
                state: 'failed',
                detail: `Zu wenig Speicher für die Kopie: ${mb(free)} MB frei, ${mb(needed)} MB nötig`,
            });
            return false;
        }
        this.deps.log.info(
            `USB stick: ${manifest.id} (${manifest.profile.name}) found, copying ${Object.keys(sizes).length} files (${Math.round(total / 1024 / 1024)} MB)`,
        );
        this.file.copy = copy;
        await this.save();
        await this.setStatus({ ...base, state: 'copying', detail: 'Kopiere 0 %' });
        this.lastProgress = 0;
        try {
            await copyFiles({
                from,
                to: dir,
                sizes,
                hashes: manifest.files,
                progress: (done, all) => {
                    const pct = all ? Math.floor((done / all) * 100) : 100;
                    if (pct >= this.lastProgress + 5 && this.now() - (this.file.statusTs ?? 0) > 3000) {
                        this.lastProgress = pct;
                        void this.setStatus({
                            ...base,
                            state: 'copying',
                            detail: `Kopiere ${pct} % (${Math.round(done / 1024 / 1024)} von ${Math.round(all / 1024 / 1024)} MB)`,
                        });
                    }
                },
            });
        } catch (e) {
            this.deps.log.warn(`USB stick: copy of ${manifest.id} failed: ${(e as Error).message}`);
            this.copyFailed.add(from);
            await this.dropCopy();
            await this.setStatus({
                ...base,
                state: 'failed',
                detail: `Kopieren fehlgeschlagen: ${(e as Error).message}`,
            });
            return false;
        }
        copy.complete = true;
        this.file.copy = copy;
        await this.save();
        this.deps.log.info(`USB stick: ${manifest.id} copied, the stick may be removed`);
        await this.setStatus({ ...base, state: 'ready', detail: 'Kopiert, Stick kann abgezogen werden' });
        return true;
    }
}

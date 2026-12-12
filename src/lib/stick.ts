import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rmdir, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { sudoDenied } from './apt';
import { asRoot, run as runCommand } from './node';
import type { StickScan } from './offline';
import { OFFLINE_DIR } from './protocol';

/**
 * Finds the update folder of the portal on a USB stick (offline update, see offline.ts). Linux only.
 *
 * Every search (every 30 s) looks for beekeeper-update/manifest.json at the root of the file systems mounted below
 * /media, /run/media and /mnt (a desktop mounts sticks there, or the person did it by hand), and one level below: the
 * portal delivers a ZIP, and "Extract all" of Windows puts the folder into one named like the ZIP. If there is none and
 * the system has a USB or removable disk, the agent mounts its partitions that nobody mounted itself, read-only, below
 * its data directory (sudo mount, which the installer of ioBroker allows the user iobroker), and unmounts them again
 * when it does not need them any more. A disk it looked at stays unmounted until it is plugged in again.
 *
 * Cheap on small devices: a search reads /proc/mounts and /sys/block; lsblk and mount only run when a removable disk
 * comes or goes.
 */

// paths of Linux, also when the tests run elsewhere
const { basename, join } = posix;

/** Where desktops and people mount sticks */
export const STICK_ROOTS = ['/media', '/run/media', '/mnt'];
/** File systems the agent mounts itself */
export const STICK_FS = ['vfat', 'exfat', 'ntfs', 'ntfs3', 'ext2', 'ext3', 'ext4', 'btrfs'];
/** ...of these, the ones without owners: the files belong to the agent */
const NO_OWNERS = ['vfat', 'exfat', 'ntfs', 'ntfs3'];

/** A line of /proc/mounts escapes space, tab, newline and backslash as octal */
export function decodeMount(text: string): string {
    return text.replace(/\\([0-7]{3})/g, (_m, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** The mounts of /proc/mounts */
export function parseMounts(procMounts: string): { device: string; mount: string; fstype: string }[] {
    return procMounts
        .split('\n')
        .map(line => line.trim().split(/\s+/))
        .filter(f => f.length >= 3)
        .map(f => ({ device: decodeMount(f[0]), mount: decodeMount(f[1]), fstype: f[2] }));
}

/**
 * Whether a mount point is one of the roots or below it
 *
 * @param mount the mount point
 * @param roots e.g. STICK_ROOTS
 */
export function underRoots(mount: string, roots: string[]): boolean {
    return roots.some(r => mount === r || mount.startsWith(`${r}/`));
}

async function isFile(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isFile();
    } catch {
        return false;
    }
}

/** Folders that never hold the update folder */
const SKIP_DIRS = /^(\.|\$|System Volume Information$|lost\+found$)/;

/**
 * Folders beekeeper-update with a manifest.json at the root of a file system and one level below
 *
 * @param mount the mount point
 */
export async function findFolders(mount: string): Promise<string[]> {
    const found: string[] = [];
    const direct = join(mount, OFFLINE_DIR);
    if (await isFile(join(direct, 'manifest.json'))) {
        found.push(direct);
    }
    let entries: { name: string; isDirectory(): boolean }[] = [];
    try {
        entries = await readdir(mount, { withFileTypes: true });
    } catch {
        // not readable
    }
    for (const e of entries) {
        if (!e.isDirectory() || e.name === OFFLINE_DIR || SKIP_DIRS.test(e.name)) {
            continue;
        }
        const dir = join(mount, e.name, OFFLINE_DIR);
        if (await isFile(join(dir, 'manifest.json'))) {
            found.push(dir);
        }
    }
    return found;
}

/** A block device as lsblk lists it, with the transport and removability of its disk */
export interface BlockDevice {
    path: string;
    type: string;
    /** usb, sata, ... of the disk */
    tran: string | null;
    /** the disk is removable */
    rm: boolean;
    fstype: string | null;
    mountpoint: string | null;
    /** a partition, or a disk without partitions */
    leaf: boolean;
}

interface LsblkRow {
    name?: string;
    path?: string;
    type?: string;
    tran?: string | null;
    rm?: boolean | string | number | null;
    fstype?: string | null;
    mountpoint?: string | null;
    mountpoints?: (string | null)[] | null;
    children?: LsblkRow[];
}

/**
 * The output of lsblk -J -p -o NAME,TYPE,TRAN,RM,FSTYPE,MOUNTPOINT (older versions say "1" for true)
 *
 * @param json the output
 */
export function parseLsblk(json: string): BlockDevice[] {
    let rows: LsblkRow[] = [];
    try {
        rows = (JSON.parse(json) as { blockdevices?: LsblkRow[] }).blockdevices ?? [];
    } catch {
        return [];
    }
    const truthy = (v: unknown): boolean => v === true || v === '1' || v === 1 || v === 'true';
    const result: BlockDevice[] = [];
    const walk = (row: LsblkRow, disk: { tran: string | null; rm: boolean } | null): void => {
        const own = { tran: row.tran ?? null, rm: truthy(row.rm) };
        const parent = disk ?? own;
        const mountpoint = row.mountpoint ?? row.mountpoints?.find(m => !!m) ?? null;
        result.push({
            path: row.path ?? row.name ?? '',
            type: row.type ?? '',
            tran: parent.tran ?? own.tran,
            rm: parent.rm || own.rm,
            fstype: row.fstype ?? null,
            mountpoint,
            leaf: !row.children?.length,
        });
        for (const child of row.children ?? []) {
            walk(child, parent);
        }
    };
    rows.forEach(r => walk(r, null));
    return result;
}

/**
 * Partitions of USB or removable disks (or such a disk without partitions) that nobody mounted, with a file system the
 * agent reads
 *
 * @param devices from parseLsblk
 */
export function mountable(devices: BlockDevice[]): BlockDevice[] {
    return devices.filter(
        d =>
            !!d.path &&
            (d.tran === 'usb' || d.rm) &&
            (d.type === 'part' || (d.type === 'disk' && d.leaf)) &&
            !!d.fstype &&
            STICK_FS.includes(d.fstype) &&
            !d.mountpoint,
    );
}

/** Block devices that are removable or on USB, with their partitions, e.g. ["sda", "sda1"] */
async function removableBlocks(): Promise<string[]> {
    const names: string[] = [];
    let disks: string[] = [];
    try {
        disks = await readdir('/sys/block');
    } catch {
        return names;
    }
    for (const disk of disks) {
        if (/^(loop|ram|zram|dm-|md|sr|nbd|fd)/.test(disk)) {
            continue;
        }
        const removable = (await readFile(`/sys/block/${disk}/removable`, 'utf8').catch(() => '0')).trim() === '1';
        const usb = (await realpath(`/sys/block/${disk}`).catch(() => '')).includes('/usb');
        if (!removable && !usb) {
            continue;
        }
        const parts = (await readdir(`/sys/block/${disk}`).catch(() => [] as string[])).filter(p => p.startsWith(disk));
        // a new number per disk plugged in (Linux 5.15 and later): pulled and plugged in again between two looks
        const seq = (await readFile(`/sys/block/${disk}/diskseq`, 'utf8').catch(() => '')).trim();
        names.push(seq ? `${disk}@${seq}` : disk, ...parts);
    }
    return names.sort();
}

export type RunCommand = (
    cmd: string,
    args: string[],
    timeout?: number,
) => Promise<{ ok: boolean; out: string; err: string }>;

export interface StickScannerDeps {
    dataDir: string;
    log: ioBroker.Logger;
    /** Tests: the platform, the commands, /proc/mounts, the removable block devices, the roots */
    platform?: string;
    run?: RunCommand;
    readMounts?: () => Promise<string>;
    removable?: () => Promise<string[]>;
    exists?: (path: string) => boolean;
    roots?: string[];
}

export class StickScanner {
    /** Mounted by the agent: device -> mount point */
    private readonly mounted = new Map<string, string>();
    /** Devices that stay unmounted while they are there: looked at (null), or mount refused (why) */
    private readonly skip = new Map<string, string | null>();
    /** The removable block devices at the last lsblk */
    private lastBlocks: string | null = null;
    private readonly run: RunCommand;
    private readonly exists: (path: string) => boolean;

    constructor(private readonly deps: StickScannerDeps) {
        this.run = deps.run ?? runCommand;
        this.exists = deps.exists ?? existsSync;
    }

    /** Where the agent mounts sticks: <data directory>/stick/<device> */
    get ownRoot(): string {
        return join(this.deps.dataDir, 'stick');
    }

    /** The update folders readable now; mounts a USB partition itself if there is none */
    async scan(): Promise<StickScan> {
        if ((this.deps.platform ?? process.platform) !== 'linux') {
            return { folders: [] };
        }
        const mounts = parseMounts(
            await (this.deps.readMounts?.() ?? readFile('/proc/mounts', 'utf8').catch(() => '')),
        );
        const own = this.ownRoot;
        // mounted by the agent before its restart
        for (const m of mounts) {
            if (m.mount.startsWith(`${own}/`) && !this.mounted.has(m.device)) {
                this.mounted.set(m.device, m.mount);
            }
        }
        // pulled out: away with the mount
        for (const [device, mount] of [...this.mounted]) {
            if (!this.exists(device)) {
                this.deps.log.info(`USB stick: ${device} was removed`);
                await this.unmount(device, mount, true);
            }
        }
        for (const device of [...this.skip.keys()]) {
            if (!this.exists(device)) {
                this.skip.delete(device);
            }
        }
        const roots = [...(this.deps.roots ?? STICK_ROOTS), own];
        const folders: string[] = [];
        for (const m of mounts) {
            // file systems of a block device only: no network shares (NFS, SMB, sshfs) every 30 seconds
            if (
                m.device.startsWith('/dev/') &&
                underRoots(m.mount, roots) &&
                (!m.mount.startsWith(`${own}/`) || this.mounted.has(m.device))
            ) {
                folders.push(...(await findFolders(m.mount)));
            }
        }
        if (!folders.length) {
            folders.push(...(await this.mountNew()));
        }
        const refused = [...this.skip.values()].find(r => !!r);
        return folders.length || !refused ? { folders } : { folders, refused };
    }

    /** Mounts the partitions of removable disks that came since the last look, and keeps those with a folder */
    private async mountNew(): Promise<string[]> {
        const blocks = (await (this.deps.removable?.() ?? removableBlocks())).join(',');
        if (!blocks || blocks === this.lastBlocks) {
            this.lastBlocks = blocks;
            return [];
        }
        this.lastBlocks = blocks;
        // the disks changed: a stick pulled and plugged in again (or another one in the same port) is looked at anew
        this.skip.clear();
        const list = await this.run('lsblk', ['-J', '-p', '-o', 'NAME,TYPE,TRAN,RM,FSTYPE,MOUNTPOINT']);
        if (!list.ok) {
            this.deps.log.debug(`USB stick: lsblk: ${list.err}`);
            return [];
        }
        const folders: string[] = [];
        for (const dev of mountable(parseLsblk(list.out))) {
            if (this.mounted.has(dev.path) || this.skip.has(dev.path)) {
                continue;
            }
            const mount = join(this.ownRoot, basename(dev.path));
            await mkdir(mount, { recursive: true });
            const options = ['ro', 'nosuid', 'nodev', 'noexec'];
            if (NO_OWNERS.includes(dev.fstype!) && process.getuid) {
                options.push(`uid=${process.getuid()}`, `gid=${process.getgid!()}`);
            }
            const r = await this.run(...asRoot(['mount', '-o', options.join(','), dev.path, mount]), 30_000);
            if (!r.ok) {
                await rmdir(mount).catch(() => {});
                const why = sudoDenied(r.err)
                    ? `sudo erlaubt dem Benutzer kein mount (${r.err.split('\n')[0]})`
                    : r.err.split('\n')[0] || 'mount fehlgeschlagen';
                this.deps.log.warn(`USB stick: ${dev.path} not mounted: ${r.err}`);
                this.skip.set(dev.path, `${dev.path}: ${why}`);
                continue;
            }
            this.mounted.set(dev.path, mount);
            const found = await findFolders(mount);
            if (!found.length) {
                await this.unmount(dev.path, mount, false);
                this.skip.set(dev.path, null);
                continue;
            }
            this.deps.log.info(`USB stick: ${dev.path} mounted read-only at ${mount}`);
            folders.push(...found);
        }
        return folders;
    }

    private async unmount(device: string, mount: string, lazy: boolean): Promise<void> {
        const r = await this.run(...asRoot(['umount', ...(lazy ? ['-l'] : []), mount]), 30_000);
        if (!r.ok) {
            this.deps.log.warn(`USB stick: ${mount} not unmounted: ${r.err}`);
        }
        await rmdir(mount).catch(() => {});
        this.mounted.delete(device);
    }

    /** Unmounts what the agent mounted: the copy is there, or nothing is to be done with the stick */
    async release(): Promise<void> {
        for (const [device, mount] of [...this.mounted]) {
            await this.unmount(device, mount, false);
            this.deps.log.info(`USB stick: ${device} unmounted, it may be removed`);
            // not mounted again while it is in
            this.skip.set(device, null);
        }
    }
}

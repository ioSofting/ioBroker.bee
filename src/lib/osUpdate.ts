import { launchScript } from './node';
import { compareDebVersions, type OfflineOsPackage } from './protocol';

/**
 * Updates of the operating system from the copy of a USB stick (offline update, OfflineAsset.os): the newer versions of
 * the Debian packages of this host, which the portal took from its own apt sources (Inventory.dpkg). The step os comes
 * right after the backup, before Node.js and js-controller. apt-get needs root, so it runs like the update of Node.js:
 * scripts/os-update.sh as root in a systemd unit of its own (sudo systemd-run). ioBroker keeps running; the script
 * installs with apt-get full-upgrade from the source of the stick alone, after a simulation: if apt would remove a
 * package or a package is missing on the stick, nothing changes. There is no way back (apt cannot go back to the
 * versions before). A new kernel needs a restart: the agent restarts the system after the job, if the stick allows it.
 * Files in the data directory: os-status.json (script), os-update.log, os-apt/ (the lists of apt while it runs),
 * os-reboot.json (a restart after the job, read again after it).
 */

export const OS_STATUS = 'os-status.json';
export const OS_LOG = 'os-update.log';
export const OS_REBOOT = 'os-reboot.json';
const OS_SCRIPT = 'os-update.sh';

/** What os-update.sh writes for the agent */
export interface OsStatus {
    state: 'running' | 'ok' | 'failed';
    detail: string;
    ts: number;
    pid: number;
    /** With ok: a kernel came, or the system asks for a restart (/run/reboot-required) */
    reboot?: boolean;
    /** With ok: the packages apt installed */
    count?: number;
}

/** The restart after the job, kept over it in os-reboot.json */
export interface OsReboot {
    ts: number;
    /** The kernel that ran before (os.release()) */
    kernel: string;
    /** The copy of the stick (OfflineManifest.id) */
    id: string;
}

/** What the update of the operating system needs on this system */
export interface OsFacts {
    platform: string;
    /** dpkg is there (Inventory.dpkg could be read) */
    dpkg: boolean;
    /** systemd runs the system (not a container) */
    systemd: boolean;
    /** root, or sudo without password for systemd-run */
    sudo: boolean;
}

/** Reasons that keep the script from running here; empty if it can run */
export function osBlockers(f: OsFacts): string[] {
    if (f.platform !== 'linux') {
        return ['nur unter Linux möglich'];
    }
    return [
        ...(f.dpkg ? [] : ['kein Debian (dpkg fehlt)']),
        ...(f.systemd ? [] : ['kein systemd (Docker?)']),
        ...(f.sudo ? [] : ['kein sudo ohne Passwort für systemd-run (Installation mit --hardened?)']),
    ];
}

/**
 * The packages of the stick that are newer than the installed ones, or not installed (dependencies)
 *
 * @param packages OfflineOs.packages
 * @param installed DpkgInfo.packages
 */
export function newerOsPackages(packages: OfflineOsPackage[], installed: Record<string, string>): OfflineOsPackage[] {
    return packages.filter(p => !installed[p.name] || compareDebVersions(p.version, installed[p.name]) > 0);
}

/**
 * Whether a job from a stick installs its updates of the operating system; else why not, for the job
 *
 * @param o what is known
 * @param o.packages OfflineOs.packages
 * @param o.installed DpkgInfo.packages (null: not readable)
 * @param o.blockers osBlockers
 * @returns os: the number of packages for the step (JobStep.to); nothing if the system has them already
 */
export function osPlan(o: {
    packages: OfflineOsPackage[];
    installed: Record<string, string> | null;
    blockers: string[];
}): { os?: { count: number }; note?: string } {
    if (!o.packages.length) {
        return {};
    }
    const installed = o.installed;
    const newer = installed ? newerOsPackages(o.packages, installed) : o.packages;
    // a dependency alone is no reason: apt installs it only for a package that is updated
    if (installed && !newer.some(p => installed[p.name])) {
        return {};
    }
    if (o.blockers.length || !installed) {
        return { note: `Betriebssystem bleibt: ${o.blockers.join('; ') || 'die Pakete sind nicht lesbar'}` };
    }
    return { os: { count: newer.length } };
}

/** Name of the systemd unit for an update of the operating system */
export function osUnit(now = Date.now()): string {
    return `bee-os-${now}`;
}

/**
 * Starts scripts/os-update.sh as root in a unit of its own; ioBroker keeps running
 *
 * @param o what to start
 * @param o.dir data directory of the agent
 * @param o.unit name of the unit, see osUnit
 * @param o.offline the copy of the update folder
 * @param o.source the source of this asset in it (OfflineOs.dir, e.g. "os/ast_1")
 */
export async function launchOsUpdate(o: { dir: string; unit: string; offline: string; source: string }): Promise<void> {
    await launchScript({
        dir: o.dir,
        script: OS_SCRIPT,
        files: [OS_STATUS],
        unit: o.unit,
        description: 'Betriebssystem vom USB-Stick',
        args: [o.dir, o.offline, o.source],
    });
}

/**
 * What the agent says after the restart it made for the update of the operating system
 *
 * @param before the kernel before (OsReboot.kernel)
 * @param now os.release() now
 */
export function rebootText(before: string, now: string): string {
    return before && before !== now
        ? `Neu gestartet nach dem Update des Betriebssystems (Kernel ${before} → ${now})`
        : `Neu gestartet nach dem Update des Betriebssystems (Kernel ${now} blieb)`;
}

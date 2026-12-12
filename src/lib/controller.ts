import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchScript, type NodeFacts } from './node';
import type { JobStep } from './protocol';
import { compareVersions } from './util';

/**
 * Update of js-controller from the copy of a USB stick (offline update, OfflineManifest.jsController), only upwards and
 * only on a system with one host. It stops ioBroker, so it runs like the update of Node.js: scripts/controller-update.sh
 * as root in a systemd unit of its own (sudo systemd-run). The script does what the upgrade of js-controller does
 * (upgradeManager of js-controller: stop, npm install iobroker.js-controller@<version>, start), with npm as the owner of
 * the ioBroker directory and the registry of the agent (offlineRegistry.js) for the packages. After the restart the agent
 * checks that js-controller has the version and the instances that ran before run again, and writes its verdict; without
 * a positive one the script installs the old version again. Files in the data directory: controller-status.json
 * (script), controller-verdict.json (agent), controller-update.log.
 */

export const CONTROLLER_STATUS = 'controller-status.json';
export const CONTROLLER_VERDICT = 'controller-verdict.json';
const CONTROLLER_SCRIPT = 'controller-update.sh';
const REGISTRY_FILE = 'offlineRegistry.js';

/**
 * The step to the version of the stick; null if the installed one is that or newer
 *
 * @param from installed js-controller
 * @param to version of the stick
 */
export function controllerStep(from: string, to: string | null | undefined): JobStep | null {
    if (!from || !to || compareVersions(to, from) <= 0) {
        return null;
    }
    return { action: 'controller', from, to, status: 'pending' };
}

/** Reasons that keep the script from running here: as for Node.js, without the package questions */
export function controllerBlockers(f: Pick<NodeFacts, 'platform' | 'service' | 'sudo'>): string[] {
    if (f.platform !== 'linux') {
        return ['nur unter Linux möglich'];
    }
    return [
        ...(f.service ? [] : ['ioBroker läuft nicht als systemd-Dienst']),
        ...(f.sudo ? [] : ['kein sudo ohne Passwort für systemd-run (Installation mit --hardened?)']),
    ];
}

/**
 * Whether a job from a stick takes js-controller to the version of the stick; else why not, for the job
 *
 * @param o what is known
 * @param o.target OfflineManifest.jsController
 * @param o.installed js-controller installed now
 * @param o.otherHosts number of the other hosts of the system
 * @param o.packages OfflineAsset.packages: both versions must be there (the way back as well)
 * @param o.blockers controllerBlockers
 */
export function controllerPlan(o: {
    target: string | null;
    installed: string;
    otherHosts: number;
    packages: string[];
    blockers: string[];
}): { controller?: { from: string; to: string }; note?: string } {
    if (!o.target || !controllerStep(o.installed, o.target)) {
        return {};
    }
    const keep = `js-controller bleibt ${o.installed}`;
    if (o.otherHosts) {
        return {
            note: `${keep}: das Update vom Stick ist nur auf einem System mit einem Host möglich (hier ${o.otherHosts + 1})`,
        };
    }
    if (o.blockers.length) {
        return { note: `${keep}: ${o.blockers.join('; ')}` };
    }
    const missing = [o.target, o.installed].filter(v => !o.packages.includes(`iobroker.js-controller@${v}`));
    if (missing.length) {
        return { note: `${keep}: ${missing.map(v => `iobroker.js-controller@${v}`).join(', ')} fehlt auf dem Stick` };
    }
    return { controller: { from: o.installed, to: o.target } };
}

/** Name of the systemd unit for an update of js-controller */
export function controllerUnit(now = Date.now()): string {
    return `bee-controller-${now}`;
}

/**
 * Starts scripts/controller-update.sh as root in a unit of its own. It stops ioBroker, so this process ends soon.
 *
 * @param o what to start
 * @param o.dir data directory of the agent
 * @param o.to the version
 * @param o.service systemd service of ioBroker
 * @param o.unit name of the unit, see controllerUnit
 * @param o.waitSeconds how long the script waits for the verdict of the agent
 * @param o.iobrokerDir the directory of ioBroker (with node_modules)
 * @param o.offline the copy of the update folder
 */
export async function launchControllerUpdate(o: {
    dir: string;
    to: string;
    service: string;
    unit: string;
    waitSeconds: number;
    iobrokerDir: string;
    offline: string;
}): Promise<void> {
    // the registry runs from a copy as well
    const registry = join(o.dir, REGISTRY_FILE);
    await copyFile(join(__dirname, REGISTRY_FILE), registry);
    await launchScript({
        dir: o.dir,
        script: CONTROLLER_SCRIPT,
        files: [CONTROLLER_STATUS, CONTROLLER_VERDICT],
        unit: o.unit,
        description: `js-controller ${o.to}`,
        args: [o.dir, o.to, o.service, String(o.waitSeconds), o.iobrokerDir, o.offline, registry],
    });
}

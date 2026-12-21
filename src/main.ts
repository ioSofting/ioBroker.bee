import * as utils from '@iobroker/adapter-core';
import { existsSync, mkdirSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import { basename, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import {
    ACTION_DONE,
    chooseAdminInstance,
    chooseOsPackages,
    controllerRefusal,
    instanceRefusal,
    osUpdatesFrom,
    REBOOT_REQUIRED,
    REPO_TIMEOUT,
    supportedCommands,
} from './lib/commands';
import { aiAccess, aiUserId, AiAccessManager, type McpClient } from './lib/ai';
import { aptFailure, aptUpdateArgs, aptUpgradeArgs, hasAptGet, runApt } from './lib/apt';
import { Monitor, monitorText, validRules } from './lib/monitor';
import {
    backupPath,
    changeBackup,
    OWN_BACKUPS_KEEP,
    pruneOwnBackups,
    recentOffDeviceBackup,
    type ChangeBackup,
} from './lib/backup';
import { configHash, encryptBackup, runBackup, uploadParts, uploadUrlAllowed } from './lib/fleetBackup';
import {
    archiveHasObject,
    decryptBackup,
    downloadBackup,
    freeBytes,
    launchRestore,
    MAX_SETTING_WRITES,
    readRestoreStatus,
    readRestoreVerdict,
    restorable,
    RESTORE_DIR,
    RESTORE_FILE,
    RESTORE_WAIT_SECONDS,
    restoreFacts,
    restoreRefusal,
    restoreUnit,
    sameSettings,
    spaceNeeded,
    writeRestoreVerdict,
    type RestoreMarker,
} from './lib/restore';
import { runConfigCommand, type ConfigAnswer } from './lib/configCommand';
import { consoleUser, findScript, MAX_SHELLS, startShell } from './lib/console';
import {
    findGateway,
    gatewayText,
    KnxConnector,
    MAX_KNX_STREAMS,
    parseGateway,
    type KnxGateway,
    type KnxTransport,
} from './lib/knx';
import { addressRefusal, lanInfo, MAX_LAN_STREAMS, ownNetworks, relayTcp, targetRefusal } from './lib/lan';
import { describeWebDevices, resolveWebDevice, webDevices } from './lib/web';
import { instanceRunning, onlyWww } from './lib/instances';
import { enroll } from './lib/enrollment';
import { identityAction, tokenHash, type DeviceFile } from './lib/identity';
import {
    adaptersFromInstalled,
    collectHosts,
    HostExec,
    hostCommands,
    logFileData,
    MAX_REMOTE_LOG_BYTES,
    remoteLogFiles,
} from './lib/hosts';
import {
    collectInventory,
    cpuPercent,
    cpuTemperature,
    cpuTimes,
    describeInstance,
    type CpuTimes,
    diskInfo,
    installedVersions,
    packageVersion,
    sdWrites,
} from './lib/inventory';
import { executeStep, type CallResult, type StepHost } from './lib/steps';
import { JobManager, type JobFile } from './lib/jobs';
import { findLogFile, listLogFiles, logDirs, readConfig, uploadLog } from './lib/logs';
import {
    asRoot,
    engineConflicts,
    launchNodeUpdate,
    nodeBlockers,
    nodeFacts,
    nodeStep,
    readEngines,
    run as runCommand,
    serviceOf,
    unitActive,
} from './lib/node';
import { controllerBlockers, controllerPlan, controllerStep, launchControllerUpdate } from './lib/controller';
import { readDpkgInfo } from './lib/dpkg';
import { launchOsUpdate, OS_REBOOT, osBlockers, osPlan, rebootText, type OsReboot } from './lib/osUpdate';
import { nodeDebFor, OfflineManager, type OfflineCheck, type OfflineCopy } from './lib/offline';
import { StickScanner } from './lib/stick';
import { ensurePackage, packageFile, packagesOf, trustedPackageUrl, type Tarball } from './lib/packages';
import { checkDependencies, computePlan, foreignAdapters, type PlanOptions } from './lib/planner';
import { combined, degrees, makePosition, type PositionSource } from './lib/position';
import { preflight, type Condition } from './lib/preflight';
import { repoCatalog, repoInfo, type RepoCatalog } from './lib/repo';
import {
    normalizeComment,
    normalizeTelemetry,
    PROTOCOL_VERSION,
    type AccessKind,
    type AgentCommand,
    type BackupRequest,
    type BackupResult,
    type ConfigRequest,
    type ControlMessage,
    type DesiredMessage,
    type EnrollResponse,
    type GeoPosition,
    type HostInventory,
    type Inventory,
    type JobMessage,
    type JobState,
    type JobStep,
    type McpReply,
    type McpRequest,
    type OfflineStatus,
    type ReplyMessage,
    type RestoreRequest,
    type ResultMessage,
    type SampleBatch,
    type SampleGroup,
    type StateMessage,
    type TelemetrySettings,
    type LanTarget,
    type TunnelRequest,
} from './lib/protocol';
import {
    ACCESS_LABEL,
    chooseTarget,
    describeTargets,
    visProjects,
    findTargets,
    trustedTunnelUrl,
    TunnelClient,
    type AccessTarget,
} from './lib/remote';
import {
    ownValueSettings,
    readOwnValues,
    sampleFields,
    Telemetry,
    telemetryInfo,
    type OwnValueSetting,
} from './lib/telemetry';
import { normalizeVendorRepo, planVendorRepo, VENDOR_REPO_WRITES } from './lib/vendorRepo';
import { TrafficMeter } from './lib/traffic';
import { Transport, trustedCas } from './lib/transport';
import { CONSOLE, consoleMessage, metaPort, type TunnelStream } from './lib/tunnel';
import { diffFlat, flatten, readJson, writeJsonAtomic } from './lib/util';
import {
    adapterCommandPaths,
    adapterCommandState,
    adapterRefusal,
    adapterStep,
    clearAdapterCommand,
    startAdapterCommand,
} from './lib/adapterCommand';
import {
    softwarePlan,
    softwareRefusal,
    validAdapterName,
    type SoftwareContext,
    type SoftwareInstance,
} from './lib/softwareCommand';

interface BeeConfig {
    enrollUrl: string;
    enrollToken: string;
    /** Free text shown in the fleet management, e.g. "Womo Mercedes KA-1525" */
    comment: string;
    /** Remote access from the fleet management to admin, and to web/vis-2 */
    allowAdmin: boolean;
    allowVis: boolean;
    /** A shell on this system for the fleet management (off unless the owner switches it on) */
    allowConsole: boolean;
    /** KNX for ETS from afar (off unless the owner switches it on); the gateway, empty: from the adapter knx */
    allowKnx: boolean;
    knxGateway: string;
    knxTransport: KnxTransport;
    /**
     * Devices in the network (a LOGO!, an S7) for their tools from afar, off unless the owner switches it on; the
     * networks (empty: the own subnets) and the ports (empty: any). The networks also bound the KNX gateways the
     * fleet management names besides the one above.
     */
    allowLan: boolean;
    lanNetworks: string;
    lanPorts: string;
    /**
     * Web interfaces of devices in the network for the browser of the fleet management (table "Weboberflächen im
     * Netz": name and address); a line in it is the consent, an empty table offers none
     */
    webDevices: unknown;
    /** AI access: the MCP server of ioBroker for an AI of the fleet management (off unless the owner allows it) */
    allowAi: boolean;
    /** ...with writing states, with changing objects and files; as this ioBroker user */
    aiSetState: boolean;
    aiObjectChange: boolean;
    aiUser: string;
    windowStart: string;
    windowEnd: string;
    ignoreWindow: boolean;
    conditions: Condition[];
    /** Monitoring: rules on states, reported to the fleet management (table "Überwachung") */
    monitors: unknown;
    minFreeMb: number;
    signalStateId: string;
    /** Position for the map of the fleet management (tab Position): off unless the owner allows it */
    positionSource: PositionSource;
    /** ...from states: the latitude, or both in one; the longitude */
    positionLatId: string;
    positionLonId: string;
    /**
     * Values of the owner the agent measures and sends (table "Eigene Werte": state, name, unit, decimals, key); a
     * line is the consent. Measured only as often as the fleet management sets it (DesiredMessage.telemetry).
     */
    ownValues: unknown;
    heartbeatMinutes: number;
    checkMinutes: number;
    keepaliveSeconds: number;
    verifySeconds: number;
    startTimeoutSeconds: number;
    backupBeforeUpdate: boolean;
}

interface Persisted {
    /** Results per `${profileHash}:${retry}` so that a blocked job is not repeated */
    results: Record<string, 'done' | 'blocked'>;
    lastResult: ResultMessage | null;
    lastBackup: Inventory['backup']['lastLocal'];
    /** Backups the agent made itself before jobs, oldest first; it keeps OWN_BACKUPS_KEEP of them */
    ownBackups?: string[];
    /** The last fleet backup uploaded or confirmed unchanged (ms): counts as a backup outside the device */
    fleetBackupOk?: number;
    /** The last fleet backup that failed */
    fleetBackupFailed?: { ts: number; message: string };
    /** A job that updates Node.js asked for a fleet backup right before it (ResultMessage.wantsBackup) */
    changeBackupAsked?: number;
    /** The row in the repositories of admin the agent made for DesiredMessage.vendorRepo (lib/vendorRepo) */
    vendorRepo?: string;
    notified: Record<string, number>;
}

/** Host of the broker for the status, e.g. "beekeeper.one" */
function hostOf(url: string | undefined): string {
    try {
        return new URL(url || '').hostname || 'der Flottenverwaltung';
    } catch {
        return 'der Flottenverwaltung';
    }
}

class BeeAdapter extends utils.Adapter {
    declare config: BeeConfig;
    private dataDir = '';
    private creds: EnrollResponse | null = null;
    private transport: Transport | null = null;
    private jobs: JobManager | null = null;
    private desired: DesiredMessage | null = null;
    private control: ControlMessage | null = null;
    private persisted: Persisted = { results: {}, lastResult: null, lastBackup: null, notified: {} };
    /** Timers of the adapter that onUnload clears before it disconnects (js-controller clears them only afterwards) */
    private intervals: (ioBroker.Interval | undefined)[] = [];
    private timeouts: (ioBroker.Timeout | undefined)[] = [];
    private enrollTimer: ioBroker.Timeout | undefined;
    private enrollBackoff = 30_000;
    private seq = 0;
    private lastFlat: Record<string, unknown> | null = null;
    /** Monitoring of states (lib/monitor); null without rules */
    private monitor: Monitor | null = null;
    private monitorSendTimer: ioBroker.Timeout | undefined;
    private uuid = '';
    private errorLog: { ts: number; from: string; message: string }[] = [];
    private errorsSinceHeartbeat = 0;
    /** Error log lines since the previous sample of the group system (telemetry) */
    private errorsSinceSample = 0;
    /** Measuring and sending as the fleet management sets it (lib/telemetry); also the heartbeat without that */
    private telemetry: Telemetry | null = null;
    /** Bytes of the agent and of the system for the state message */
    private readonly traffic = new TrafficMeter();
    /** The values of the owner (table "Eigene Werte") */
    private ownValues: OwnValueSetting[] = [];
    /** The values of now for the state messages of one sending (several if many samples are due) */
    private stateNow: Promise<StateMessage> | null = null;
    private reconciling = false;
    /** A command of the fleet management is being carried out (one at a time) */
    private commandRunning = false;
    /** Waits for the runner of the command 'adapter' (also one started before a restart of the agent) */
    private adapterWaiting = false;
    /** AI access (command 'mcp') */
    private ai: AiAccessManager | null = null;
    private logUploading = false;
    /** The fleet backup runs (command backup) */
    private backupRunning = false;
    /** The CPU times at the previous heartbeat, and at the previous sample of the group system */
    private readonly cpuMarks: Record<'heartbeat' | 'sample', CpuTimes | null> = { heartbeat: null, sample: null };
    /** "no valid position" is in the log already */
    private positionWarned = false;
    /** A restore of a fleet backup was started and has no outcome yet (restore.json, command restore) */
    private restoring: RestoreMarker | null = null;
    private restoreFollowing = false;
    /** A restore can run here: Linux, ioBroker as systemd service, systemd-run as root */
    private canRestore = false;
    /** The repositories set in admin: read on start and when admin loads them again */
    private repos: RepoCatalog | undefined;
    private activeRepoKey = '';
    /** Checks of the vendor repository run one after the other: each reads and writes the same two objects */
    private vendorRepoRun: Promise<void> = Promise.resolve();
    /** When the agent wrote the vendor repository into the system settings (ms), see VENDOR_REPO_WRITES */
    private vendorRepoWrites: number[] = [];
    private lastWaitReason = '';
    private unloading = false;
    /** Offline update from a USB stick (lib/offline, lib/stick) */
    private offline: OfflineManager | null = null;
    private stick: StickScanner | null = null;
    /** dpkg --print-architecture, once (null: no Debian) */
    private dpkgArch: Promise<string | null> | null = null;
    /** Open remote access sessions by session id */
    private readonly tunnels = new Map<string, TunnelClient>();
    /** Running shells of the console per session */
    private readonly shells = new Map<string, number>();
    /** Connections of ETS per KNX session */
    private readonly knxStreams = new Map<string, number>();
    /** The other hosts of the system as last collected, by name */
    private readonly knownHosts = new Map<string, HostInventory>();
    /** The CLI on the other hosts of the system */
    private readonly hostExec = new HostExec(
        (host, command, message) => this.sendToHost(host, command, message as ioBroker.MessagePayload),
        this,
    );

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        // messages to the agent: the output of the CLI on the other hosts (cmdExec)
        const ref: { adapter?: BeeAdapter } = {};
        super({ ...options, name: 'bee', message: obj => void ref.adapter?.hostExec.onMessage(obj) });
        ref.adapter = this;
        this.on('ready', () => this.onReady());
        this.on('stateChange', (id, state) => this.onStateChange(id, state));
        this.on('objectChange', (id, obj) => void this.onObjectChange(id, obj));
        this.on('unload', callback => void this.onUnload(callback));
        this.on('log', (msg: ioBroker.LogMessage) => this.onLog(msg));
    }

    // ------------------------------------------------------------------ lifecycle

    private async onReady(): Promise<void> {
        this.dataDir = utils.getAbsoluteInstanceDataDir(this);
        mkdirSync(this.dataDir, { recursive: true });
        await this.setState('info.connection', false, true);

        const meta = await this.getForeignObjectAsync('system.meta.uuid');
        this.uuid = (meta?.native as { uuid?: string } | undefined)?.uuid || '';

        // after `iobroker restore` this instance has the settings of the backup: those from before go back first
        // (the token of this device, the consents of the owner), js-controller then restarts the instance
        this.restoring = await readJson<RestoreMarker>(join(this.dataDir, RESTORE_FILE));
        if (this.restoring && (await this.settingsBackAfterRestore(this.restoring))) {
            return;
        }

        // the stored identity, unless the settings carry another token than the one it came from
        // (js-controller keeps iobroker-data/bee.N when the instance is deleted)
        const stored = await readJson<DeviceFile>(join(this.dataDir, 'device.json'));
        const identity = identityAction(stored, this.config.enrollToken);
        const reenroll = !!stored && identity === 'enroll';
        if (reenroll) {
            this.log.warn(
                `Another enrollment token is set: device ${stored.deviceId} (tenant ${stored.tenantId}, asset ${stored.assetId}) is given up, the agent enrolls anew`,
            );
            // what came from the old asset must not act on the new one; device.json goes on success
            for (const file of ['desired.json', 'control.json', 'tunnels.json', 'samples.jsonl']) {
                await rm(join(this.dataDir, file), { force: true });
            }
        }

        this.persisted = { ...this.persisted, ...(await readJson<Persisted>(join(this.dataDir, 'state.json'))) };
        if (reenroll) {
            this.persisted.results = {};
            this.persisted.lastResult = null;
            await this.savePersisted();
        }
        this.desired = await readJson<DesiredMessage>(join(this.dataDir, 'desired.json'));
        this.control = await readJson<ControlMessage>(join(this.dataDir, 'control.json'));

        this.jobs = new JobManager({
            dataDir: this.dataDir,
            iobrokerJs: join(utils.controllerDir, 'iobroker.js'),
            cwd: join(utils.controllerDir, '..', '..'),
            log: this.log,
            verifySeconds: this.config.verifySeconds || 120,
            startTimeoutSeconds: this.config.startTimeoutSeconds || 300,
            report: job => this.reportJob(job),
            installed: async () => installedVersions(await this.inventory(false)),
            instancesOf: adapter => this.instancesOf(adapter),
            errorsSince: (ts, adapters) =>
                this.errorLog.filter(e => e.ts >= ts && adapters.some(a => e.from.startsWith(`${a}.`))),
            onFinished: (job, result) => this.onJobFinished(job, result),
            running: async () => (await this.instancesOf()).filter(i => i.alive).map(i => i.id),
            launchNode: async (target, unit, waitSeconds, debs) => {
                const service = serviceOf(await readFile('/proc/self/cgroup', 'utf8').catch(() => ''));
                if (!service) {
                    throw new Error('ioBroker läuft nicht als systemd-Dienst');
                }
                this.log.warn(
                    `Node.js is updated to ${target}${debs ? ' from the USB stick' : ''}: ioBroker (${service}) restarts (fleet management)`,
                );
                await launchNodeUpdate({ dir: this.dataDir, target, service, unit, waitSeconds, debs });
            },
            launchController: async (target, unit, waitSeconds, offline) => {
                const service = serviceOf(await readFile('/proc/self/cgroup', 'utf8').catch(() => ''));
                if (!service) {
                    throw new Error('ioBroker läuft nicht als systemd-Dienst');
                }
                this.log.warn(
                    `js-controller is updated to ${target} from the USB stick: ioBroker (${service}) restarts (fleet management)`,
                );
                await launchControllerUpdate({
                    dir: this.dataDir,
                    to: target,
                    service,
                    unit,
                    waitSeconds,
                    iobrokerDir: join(utils.controllerDir, '..', '..'),
                    offline,
                });
            },
            launchOs: async (unit, offline, source) => {
                this.log.warn(
                    `The operating system is updated from the USB stick (apt-get full-upgrade from ${source}, fleet management)`,
                );
                await launchOsUpdate({ dir: this.dataDir, unit, offline, source });
            },
            controllerVersion: () => packageVersion(join(utils.controllerDir, '..'), 'js-controller'),
            unitActive: unit => unitActive(unit),
        });
        await this.jobs.load();
        await this.jobs.setHalt(!!this.control?.halt);
        await this.afterOsReboot();
        await this.startOffline();
        this.canRestore = restorable(await restoreFacts());
        // count error log lines of all instances (verification and heartbeat)
        await this.requireLog?.(true);

        await this.subscribeStatesAsync('control.*');
        await this.startMonitor();
        this.checkWebDevices();
        // the repositories of admin, for the updates of the adapters in the fleet management
        await this.subscribeForeignObjectsAsync('system.repositories');
        await this.subscribeForeignObjectsAsync('system.config');
        await this.readRepos();
        this.checkVendorRepo();
        await this.updateInfoStates();
        await this.startTelemetry();
        this.ai = new AiAccessManager({
            settings: this.config,
            nodeVersion: process.versions.node,
            create: settings => this.startMcp(settings),
            log: this.log,
            timers: this,
            onChange: () => void this.updateAccessStates(),
        });

        this.creds = identity === 'enroll' ? null : stored;
        if (identity === 'adopt') {
            await writeJsonAtomic(join(this.dataDir, 'device.json'), {
                ...stored,
                tokenHash: tokenHash(this.config.enrollToken),
            });
        }
        await this.updateAccessStates();
        if (this.creds) {
            this.startTransport();
            // sessions that were open before a restart (e.g. after a change of the settings)
            for (const t of (await readJson<TunnelRequest[]>(join(this.dataDir, 'tunnels.json'))) || []) {
                await this.openTunnel(t, true);
            }
        } else {
            await this.tryEnroll();
        }

        this.intervals.push(this.setInterval(() => void this.jobs?.poll(), 2000));
        // the USB stick of an offline update: now (the identity is known) and every 30 s
        void this.offline?.tick();
        this.intervals.push(this.setInterval(() => void this.offline?.tick(), 30_000));
        // the heartbeat is in lib/telemetry: at the interval of the instance, or as the fleet management sets it
        this.intervals.push(
            this.setInterval(
                () => {
                    void this.sendInventory(false);
                    void this.reconcile();
                },
                (this.config.checkMinutes || 5) * 60_000,
            ),
        );
    }

    private async onUnload(callback: () => void): Promise<void> {
        this.unloading = true;
        try {
            this.intervals.forEach(t => this.clearInterval(t));
            this.timeouts.forEach(t => this.clearTimeout(t));
            this.clearTimeout(this.enrollTimer);
            this.clearTimeout(this.monitorSendTimer);
            this.hostExec.stop();
            // the samples not sent yet stay in samples.jsonl
            await Promise.race([this.telemetry?.stop(), wait(300, undefined, { ref: false })]);
            // the sessions stay in tunnels.json and are resumed after the restart
            for (const client of [...this.tunnels.values()]) {
                client.stop('agent stops');
            }
            // While the adapter stops, its own timers start nothing (this.delay never resolves), so the
            // longest waits here are timers of Node.js, which do not hold the process.
            // AI sessions come back with their next request
            await Promise.race([this.ai?.stop(), wait(500, undefined, { ref: false })]);
            // js-controller kills slow adapters; the Last Will covers a disconnect that does not finish in time
            await Promise.race([this.transport?.stop(), wait(800, undefined, { ref: false })]);
            await this.setState('info.connection', false, true);
        } finally {
            callback();
        }
    }

    private async savePersisted(): Promise<void> {
        await writeJsonAtomic(join(this.dataDir, 'state.json'), this.persisted);
    }

    // ------------------------------------------------------------------ enrollment

    private async stopWithReason(reason: string): Promise<void> {
        this.log.error(`Beekeeper rejected this device: ${reason}. The agent stops.`);
        await this.setState('info.status', `Abgewiesen: ${reason}`, true);
        await this.notify('rejected', `Die Flottenverwaltung hat dieses Gerät abgewiesen: ${reason}`);
        // explicit rejection: stop instead of knocking again; js-controller does not restart us
        this.terminate(reason, utils.EXIT_CODES.ADAPTER_REQUESTED_TERMINATION);
    }

    private async tryEnroll(): Promise<void> {
        if (!this.config.enrollUrl || !this.config.enrollToken) {
            await this.setState('info.status', 'Nicht konfiguriert: Enrollment-URL und Token fehlen', true);
            this.log.warn('Enrollment URL or token missing, please configure the adapter');
            return;
        }
        await this.setState('info.status', 'Anmeldung beim Server …', true);
        const result = await enroll(this.config.enrollUrl, {
            token: this.config.enrollToken,
            uuid: this.uuid,
            hostname: os.hostname(),
            agentVersion: this.version,
            comment: normalizeComment(this.config.comment),
        });
        if (result.kind === 'ok') {
            this.creds = result.creds;
            const file: DeviceFile = { ...result.creds, tokenHash: tokenHash(this.config.enrollToken) };
            await writeJsonAtomic(join(this.dataDir, 'device.json'), file);
            this.log.info(
                `Enrolled as ${result.creds.deviceId} (tenant ${result.creds.tenantId}, asset ${result.creds.assetId})`,
            );
            await this.updateInfoStates();
            this.startTransport();
        } else if (result.kind === 'rejected') {
            await this.stopWithReason(result.reason);
        } else {
            // network or server trouble is no reason to stop: retry with growing distance
            const delay = this.enrollBackoff;
            this.enrollBackoff = Math.min(this.enrollBackoff * 2, 24 * 3600_000);
            this.log.warn(`Enrollment failed (${result.reason}), retry in ${Math.round(delay / 1000)} s`);
            await this.setState(
                'info.status',
                `Anmeldung fehlgeschlagen, neuer Versuch in ${Math.round(delay / 60000)} min`,
                true,
            );
            this.enrollTimer = this.setTimeout(() => {
                this.enrollTimer = undefined;
                void this.tryEnroll();
            }, delay);
        }
    }

    // ------------------------------------------------------------------ transport

    private startTransport(): void {
        const transport = new Transport(this.creds!, {
            keepalive: this.keepalive(),
            log: this.log,
            timers: this,
            traffic: this.traffic,
        });
        this.transport = transport;
        transport.on('connected', planned => void this.onConnected(planned));
        transport.on('disconnected', () => {
            void this.setState('info.connection', false, true);
        });
        transport.on('desired', msg => void this.onDesired(msg));
        transport.on('control', msg => void this.onControl(msg));
        transport.on('job', msg => void this.onJob(msg));
        transport.on('rejected', reason => void this.stopWithReason(reason));
        transport.start();
    }

    /**
     * Connected to the broker
     *
     * @param planned a reconnect of the agent itself for a new keepalive: the server has the inventory and results
     */
    private async onConnected(planned = false): Promise<void> {
        this.log.info(planned ? 'Connected to beekeeper again (new keepalive)' : 'Connected to beekeeper');
        await this.setState('info.connection', true, true);
        await this.setState('info.status', `Verbunden mit ${hostOf(this.creds?.mqttUrl)}`, true);
        await this.heartbeat();
        await this.sendInventory(!planned);
        if (planned) {
            return;
        }
        // results produced while offline
        if (this.jobs?.job) {
            await this.reportJob(this.jobs.job);
        } else if (this.persisted.lastResult) {
            await this.transport?.publish('result', this.persisted.lastResult);
        }
        // an adapter installed on request, e.g. the agent itself: the answer comes from the new process
        void this.waitAdapterCommand();
        // a restore of a fleet backup: its outcome, after the restart of ioBroker
        void this.followRestore();
    }

    private async onDesired(msg: DesiredMessage | null): Promise<void> {
        // the desired state of a USB stick stays until the server sends a newer one
        const accepted = this.offline?.acceptsDesired(msg) ?? true;
        if (!accepted) {
            this.log.info(
                `Desired state of the server (${msg?.profile?.name ?? 'none'}) is older than the one of the USB stick (${this.desired?.profile?.name}): the stick stays`,
            );
            return;
        }
        await this.offline?.desiredAccepted();
        this.desired = msg;
        await writeJsonAtomic(join(this.dataDir, 'desired.json'), msg);
        this.applyTelemetry();
        this.checkVendorRepo();
        this.log.info(
            msg?.profile
                ? `Desired state: ${msg.profile.name} (${msg.mode}${msg.retry ? `, retry ${msg.retry}` : ''})`
                : 'No desired state',
        );
        await this.updateInfoStates();
        this.lastWaitReason = '';
        await this.reconcile();
        // a stick that waited for this profile is the source now, a copy for another one goes
        void this.offline?.tick();
    }

    /**
     * The desired state of a USB stick replaces the one of the server, as if the server had sent it (OfflineManager)
     *
     * @param msg the desired state of the stick
     */
    private async adoptDesired(msg: DesiredMessage): Promise<void> {
        this.desired = msg;
        await writeJsonAtomic(join(this.dataDir, 'desired.json'), msg);
        this.applyTelemetry();
        this.checkVendorRepo();
        this.log.info(`Desired state from the USB stick: ${msg.profile?.name} (${msg.mode})`);
        await this.updateInfoStates();
        this.lastWaitReason = '';
    }

    private async onControl(msg: ControlMessage): Promise<void> {
        // log only real changes, not the retained state delivered on every connect
        const changed = msg.halt !== !!this.control?.halt;
        this.control = msg;
        await writeJsonAtomic(join(this.dataDir, 'control.json'), msg);
        await this.jobs?.setHalt(msg.halt);
        await this.setState('control.halted', msg.halt, true);
        if (changed) {
            this.log.warn(msg.halt ? `Emergency stop: ${msg.reason || 'no reason given'}` : 'Emergency stop released');
            if (!msg.halt) {
                this.checkVendorRepo();
                await this.reconcile();
            }
            void this.offline?.tick();
        }
    }

    private async onJob(msg: JobMessage): Promise<void> {
        if (msg.cmd === 'resync' || msg.cmd === 'refresh') {
            await this.sendInventory(true);
        } else if (msg.cmd === 'tunnel' && msg.tunnel) {
            await this.openTunnel(msg.tunnel, false);
        } else if (
            msg.ref &&
            (msg.cmd === 'instance' ||
                msg.cmd === 'restart' ||
                msg.cmd === 'osUpgrade' ||
                msg.cmd === 'adapter' ||
                msg.cmd === 'software' ||
                msg.cmd === 'repoUpdate')
        ) {
            await this.runCommand(msg);
        } else if (msg.ref && msg.cmd === 'visProjects') {
            // only reads: also during a job or another command
            await this.visProjectsCommand(msg.ref);
        } else if (msg.ref && msg.cmd === 'config') {
            await this.configCommand(msg.ref, msg.by || 'Flottenverwaltung', msg.config);
        } else if (msg.ref && msg.cmd === 'logList') {
            // only reads: also during a job or another command
            await this.logListCommand(msg.ref, msg.host);
        } else if (msg.ref && msg.cmd === 'logFetch') {
            // may take minutes on a mobile connection: the other messages go on meanwhile
            void this.logFetchCommand(msg.ref, msg.by || 'Flottenverwaltung', msg.logFetch, msg.host);
        } else if (msg.ref && msg.cmd === 'mcp') {
            // the AI waits for it; independent of jobs and other commands
            void this.mcpCommand(msg.ref, msg.mcp);
        } else if (msg.ref && msg.cmd === 'backup') {
            // takes minutes, the upload over a mobile connection longer: the other messages go on meanwhile
            void this.backupCommand(msg.ref, msg.by || 'Flottenverwaltung', msg.backup);
        } else if (msg.ref && msg.cmd === 'restore') {
            // the download takes minutes: the other messages go on meanwhile
            void this.restoreCommand(msg.ref, msg.by || 'Flottenverwaltung', msg.restore);
        }
    }

    // ------------------------------------------------------------------ AI access

    /** Starts the MCP server of ioBroker in this process, with the rights the owner gives */
    private async startMcp(settings: {
        aiUser: string;
        aiSetState: boolean;
        aiObjectChange: boolean;
    }): Promise<McpClient> {
        const user = aiUserId(settings.aiUser);
        if (!user || !(await this.getForeignObjectAsync(user))) {
            throw new Error(`ioBroker-Nutzer ${settings.aiUser} gibt es nicht`);
        }
        const { createInProcessMcp } = await import('@iobroker/mcp-server');
        const mcp = await createInProcessMcp({
            adapter: this,
            defaultUser: user,
            language: this.language || 'en',
            allowSetState: settings.aiSetState === true,
            setStateDestructive: true,
            allowObjectChange: settings.aiObjectChange === true,
            allowInstanceControl: false,
            allowAdapterManagement: false,
            allowPackageInstall: false,
            allowScriptChange: false,
            sendToAllowlist: '',
            // the person opened the session in the fleet management; the AI client asks its user itself
            confirmDangerous: false,
            clientName: 'ioBroker.bee',
            clientVersion: this.version || '',
        });
        this.log.info(`MCP server of ioBroker started for the AI access, as ${user}`);
        return mcp;
    }

    private async mcpCommand(ref: string, req: McpRequest | undefined): Promise<void> {
        try {
            if (!this.ai) {
                throw new Error('Der Agent startet noch');
            }
            const mcp = await this.ai.handle(req);
            await this.reply(ref, 'done', undefined, undefined, mcp);
        } catch (e) {
            // e.g. the MCP server does not start: the person opening the session reads why, and may try again
            this.log.debug(`AI request refused: ${e.message}`);
            await this.reply(ref, 'error', e.message);
        }
    }

    // ------------------------------------------------------------------ commands of the fleet management

    private async reply(
        ref: string,
        state: ReplyMessage['state'],
        message?: string,
        files?: ReplyMessage['files'],
        mcp?: McpReply,
        backup?: BackupResult,
    ): Promise<void> {
        const msg: ReplyMessage = {
            v: PROTOCOL_VERSION,
            ts: Date.now(),
            ref,
            state,
            ...(message ? { message } : {}),
            ...(files ? { files } : {}),
            ...(mcp ? { mcp } : {}),
            ...(backup ? { backup } : {}),
        };
        await this.transport?.publish('reply', msg);
    }

    /** Directories of the log files of ioBroker (file transports of iobroker.json) */
    private logDirs(): string[] {
        let config: unknown = null;
        try {
            config = readConfig(utils.controllerDir);
        } catch (e) {
            this.log.warn(`iobroker.json not readable: ${e.message}`);
        }
        return logDirs(config, join(utils.controllerDir, '..', '..'));
    }

    // ------------------------------------------------------------------ other hosts of the system

    /**
     * Sends a host command and waits for the answer
     *
     * @param host name of the host
     * @param command host command of js-controller
     * @param message its message
     * @param timeoutMs longest wait
     * @returns undefined if no answer came in time
     */
    private sendHost(host: string, command: string, message: unknown, timeoutMs: number): Promise<unknown> {
        return new Promise(resolve => {
            const timer = this.setTimeout(() => resolve(undefined), timeoutMs);
            this.sendToHost(`system.host.${host}`, command, message as ioBroker.MessagePayload, answer => {
                this.clearTimeout(timer);
                resolve(answer);
            });
        });
    }

    private async hostAlive(host: string): Promise<boolean> {
        return !!(await this.getForeignStateAsync(`system.host.${host}.alive`))?.val;
    }

    /**
     * The host a command is for: the own one, or another host of the system that runs
     *
     * @param host JobMessage.host
     * @param command the command, one of HostInventory.commands of that host
     * @returns the name and whether it is another host, or why not
     */
    private async targetHost(
        host: unknown,
        command: AgentCommand,
    ): Promise<{ name: string; remote: boolean; refusal?: undefined } | { refusal: string }> {
        if (host === undefined || host === null || host === '' || host === this.host) {
            return { name: this.host || '', remote: false };
        }
        if (typeof host !== 'string' || !/^[\w.-]{1,100}$/.test(host)) {
            return { refusal: 'Ungültiger Host' };
        }
        const obj = await this.getForeignObjectAsync(`system.host.${host}`);
        if (obj?.type !== 'host') {
            return { refusal: `Den Host ${host} gibt es im System nicht` };
        }
        if (!(await this.hostAlive(host))) {
            return { refusal: `Der Host ${host} ist offline` };
        }
        const known = this.knownHosts.get(host);
        if (known && !known.commands.includes(command)) {
            return { refusal: `Auf dem Host ${host} nicht möglich` };
        }
        return { name: host, remote: true };
    }

    /** Version of an adapter whose package is on another host; null if none */
    private async remoteVersion(host: string, adapter: string): Promise<string | null> {
        const adapters = adaptersFromInstalled(await this.sendHost(host, 'getInstalled', null, 60_000));
        if (!adapters) {
            throw new Error(`Der Host ${host} sagt nicht, was installiert ist`);
        }
        return adapters[adapter]?.version ?? null;
    }

    /**
     * Runs a step on another host with its js-controller (cmdExec), as the runner does here, and answers the server
     *
     * @param ref reference of the command
     * @param host the other host
     * @param step the step
     * @param texts what the answers say
     * @param texts.what e.g. "frigate 3.3.0"
     * @param texts.done the answer when it worked
     * @param pkg local package (tgz) of the server instead of npm
     */
    private async remoteStep(
        ref: string,
        host: string,
        step: JobStep,
        texts: { what: string; done: string },
        pkg?: string,
    ): Promise<void> {
        if (this.control?.halt) {
            await this.reply(ref, 'error', `${texts.what}: durch Not-Aus angehalten`);
            return;
        }
        let files: { name: string; file: string }[] | undefined;
        const name = pkg ? basename(pkg) : undefined;
        if (pkg) {
            const feature = (await this.sendHost(
                host,
                'checkFeatureSupported',
                'CONTROLLER_CMD_EXEC_FILES',
                10_000,
            )) as { result?: boolean } | undefined;
            if (!feature?.result) {
                await this.reply(
                    ref,
                    'error',
                    `${texts.what}: js-controller auf ${host} kann keine Pakete annehmen (zu alt); aus npm installieren`,
                );
                return;
            }
            files = [{ name: name!, file: (await readFile(pkg)).toString('base64') }];
        }
        const runner: StepHost = {
            run: args => {
                this.log.info(`${host}: iobroker ${args.join(' ')}`);
                return this.hostExec.run(host, args, name && args.includes(name) ? files : undefined);
            },
            installed: adapter => this.remoteVersion(host, adapter),
            note: text => this.log.info(`${host}: ${text}`),
        };
        let result: CallResult & { mismatch: string | null };
        try {
            result = await executeStep(step, runner, name);
        } catch (e) {
            result = { code: 1, output: e.message, mismatch: null };
        }
        if (result.code === 0 && !result.mismatch) {
            this.log.info(`${host}: ${texts.done}`);
            await this.reply(ref, 'done', `${texts.done} (Host ${host})`);
        } else {
            const lines = result.output
                .split(/\r?\n/)
                .map(l => l.trim())
                .filter(Boolean)
                .slice(-6)
                .join(' | ');
            const reason = result.mismatch ?? `fehlgeschlagen (Exit-Code ${result.code})`;
            this.log.warn(`${host}: ${texts.what}: ${reason}: ${lines}`);
            await this.reply(
                ref,
                'error',
                `${texts.what} auf ${host}: ${reason}${lines ? `: ${lines}` : ''}`.slice(0, 1000),
            );
        }
        this.inventorySoon();
    }

    private async logListCommand(ref: string, host?: string): Promise<void> {
        try {
            const target = await this.targetHost(host, 'logs');
            if (target.refusal !== undefined) {
                throw new Error(target.refusal);
            }
            if (target.remote) {
                const answer = await this.sendHost(target.name, 'getLogFiles', null, 30_000);
                if (!answer) {
                    throw new Error(`Keine Antwort von ${target.name}`);
                }
                const files = remoteLogFiles(answer, target.name).map(({ name, size, mtime }) => ({
                    name,
                    size,
                    mtime,
                }));
                await this.reply(ref, 'done', `${files.length} Log-Dateien auf ${target.name}`, files);
                return;
            }
            const dirs = this.logDirs();
            const files = await listLogFiles(dirs);
            await this.reply(ref, 'done', `${files.length} Log-Dateien in ${dirs.join(', ')}`, files);
        } catch (e) {
            await this.reply(ref, 'error', e.message);
        }
    }

    /** The projects of vis-2 right now, for the remote access of the fleet management */
    private async visProjectsCommand(ref: string): Promise<void> {
        const projects = await visProjects(this);
        const msg: ReplyMessage = {
            v: PROTOCOL_VERSION,
            ts: Date.now(),
            ref,
            state: 'done',
            message: `${projects.length} Projekte in vis-2`,
            projects,
        };
        await this.transport?.publish('reply', msg);
    }

    /**
     * The configuration of an instance for the portal (command config, lib/configCommand): a read also during a job
     * or another command; a write not, and only one at a time. Instance objects are the same for every host of the
     * system: JobMessage.host does not matter.
     *
     * @param ref reference of the command
     * @param by who asked
     * @param req the request of the server
     */
    private async configCommand(ref: string, by: string, req: ConfigRequest | undefined): Promise<void> {
        const write = req?.action === 'write';
        let busy = '';
        let mine = false;
        let answer: ConfigAnswer;
        try {
            if (write) {
                if (this.reconciling || this.jobs?.isActive()) {
                    busy = 'Während eines Auftrags (Update) nicht möglich';
                } else if (this.restoring) {
                    busy = 'Es wird gerade eine Sicherung eingespielt';
                } else if (
                    this.commandRunning ||
                    (await adapterCommandState(adapterCommandPaths(this.dataDir))) === null
                ) {
                    busy = 'Es läuft schon ein Befehl';
                } else {
                    this.commandRunning = mine = true;
                }
            }
            answer = busy ? { state: 'error', message: busy } : await runConfigCommand(this, req);
        } catch (e) {
            answer = { state: 'error', message: e.message };
        } finally {
            if (mine) {
                this.commandRunning = false;
            }
        }
        const what = `Configuration of ${typeof req?.instance === 'string' ? req.instance.slice(0, 100) : '?'}`;
        if (answer.state === 'error') {
            // the messages name paths, never values
            this.log.warn(`${what} for ${by}: ${answer.message}`);
        } else if (write) {
            const paths = (req?.changes ?? []).map(c => c.path);
            this.log.info(
                `${what}: ${paths.length} changes on request of ${by} (fleet management): ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ` and ${paths.length - 10} more` : ''}`,
            );
        } else {
            this.log.info(`${what} read on request of ${by} (fleet management)`);
        }
        const msg: ReplyMessage = { v: PROTOCOL_VERSION, ts: Date.now(), ref, ...answer };
        await this.transport?.publish('reply', msg);
    }

    /** Uploads a log file to the own server, one at a time */
    /** A log file of another host, as it is */
    private async remoteLog(host: string, name: unknown): Promise<{ name: string; data: Buffer }> {
        const list = remoteLogFiles(await this.sendHost(host, 'getLogFiles', null, 30_000), host);
        const entry = list.find(f => f.name === name);
        if (!entry) {
            throw new Error(`Log-Datei ${String(name)} gibt es auf ${host} nicht`);
        }
        if (entry.size > MAX_REMOTE_LOG_BYTES) {
            throw new Error(
                `${entry.name} ist größer als ${MAX_REMOTE_LOG_BYTES / 1024 / 1024} MB: von einem anderen Host nicht übertragbar`,
            );
        }
        const answer = await this.sendHost(
            host,
            'getLogFile',
            { transport: entry.transport, filename: entry.name },
            120_000,
        );
        if (answer === undefined) {
            throw new Error(`Keine Antwort von ${host}`);
        }
        return { name: entry.name, data: logFileData(answer) };
    }

    /**
     * The fleet backup (command backup): `iobroker backup` (kept as one of the own backups), the hash of the
     * configuration; unchanged since the newest backup in the fleet, a daily run only says so. Otherwise the archive
     * is encrypted with the key of the asset (which the agent does not keep) and uploaded part by part straight into
     * the storage of the fleet. Not during a job or another command: a job does not start meanwhile.
     *
     * @param ref reference of the command
     * @param by who asked (or Zeitplan)
     * @param req the request of the server
     */
    private async backupCommand(ref: string, by: string, req: BackupRequest | undefined): Promise<void> {
        let mine = false;
        let encrypted = '';
        let configured: string | undefined;
        // the job that asked for it (before Node.js) ends its check right after the request
        for (let i = 0; i < 100 && this.reconciling; i++) {
            await new Promise(r => setTimeout(r, 300));
        }
        try {
            if (this.backupRunning) {
                throw new Error('Es läuft schon eine Sicherung');
            }
            if (this.restoring) {
                throw new Error('Es wird gerade eine Sicherung eingespielt');
            }
            if (this.reconciling || this.jobs?.isActive() || this.adapterWaiting) {
                throw new Error('Während eines Auftrags (Update) nicht möglich');
            }
            if (this.commandRunning) {
                throw new Error('Es läuft gerade ein Befehl');
            }
            const key = typeof req?.key === 'string' ? Buffer.from(req.key, 'base64') : Buffer.alloc(0);
            if (
                !req ||
                typeof req.id !== 'string' ||
                !/^bak_[\w-]{1,40}$/.test(req.id) ||
                key.length !== 32 ||
                !Number.isInteger(req.partSize) ||
                req.partSize < 5 * 1024 * 1024 ||
                !Array.isArray(req.parts) ||
                !req.parts.length ||
                !req.parts.every(u => typeof u === 'string' && uploadUrlAllowed(u)) ||
                typeof req.expiresAt !== 'number' ||
                req.expiresAt < Date.now()
            ) {
                throw new Error('Unvollständige oder ungültige Anfrage');
            }
            this.backupRunning = mine = true;
            this.log.info(`Fleet backup (${req.reason}) on request of ${by}`);
            await this.reply(ref, 'running', 'Sicherung wird erstellt');
            const archive = await runBackup(
                join(utils.controllerDir, 'iobroker.js'),
                join(utils.controllerDir, '..', '..'),
            );
            const made = Date.now();
            await this.keepOwnBackup(archive, made);
            await this.savePersisted();
            await this.reply(ref, 'running', 'Konfiguration wird verglichen');
            configured = await configHash(archive);
            if (req.reason === 'scheduled' && req.unchangedHash === configured) {
                this.persisted.fleetBackupOk = Date.now();
                await this.savePersisted();
                this.log.info(
                    'Fleet backup: the configuration is unchanged since the last backup in the fleet, nothing uploaded',
                );
                await this.reply(ref, 'done', 'unverändert', undefined, undefined, {
                    configHash: configured,
                    unchanged: true,
                });
                return;
            }
            encrypted = join(this.dataDir, `${req.id}.bee`);
            const { size, sha256 } = await encryptBackup(archive, encrypted, key, req.id);
            if (Math.ceil(size / req.partSize) > req.parts.length) {
                const mb = Math.round(size / 1024 / 1024);
                this.log.warn(`Fleet backup: ${mb} MB is more than the storage takes, not uploaded`);
                this.persisted.fleetBackupFailed = { ts: Date.now(), message: `zu groß (${mb} MB)` };
                await this.savePersisted();
                await this.reply(ref, 'error', `Sicherung zu groß (${mb} MB)`, undefined, undefined, {
                    configHash: configured,
                    tooLarge: size,
                });
                return;
            }
            const etags = await uploadParts(encrypted, size, req, {
                onPart: (done, total) => void this.reply(ref, 'running', `Hochladen ${done} von ${total}`),
                stopped: () => this.unloading,
                log: text => this.log.info(`Fleet backup: ${text}`),
                agents: this.traffic.agents,
            });
            const inv = await this.inventory(false);
            const plainSize = (await stat(archive)).size;
            this.persisted.fleetBackupOk = Date.now();
            await this.savePersisted();
            this.log.info(
                `Fleet backup uploaded: ${basename(archive)}, ${Math.round(size / 1024 / 1024)} MB in ${etags.length} parts`,
            );
            await this.reply(ref, 'done', 'hochgeladen', undefined, undefined, {
                configHash: configured,
                size,
                sha256,
                etags,
                manifest: {
                    uuid: this.uuid,
                    hostname: inv.hostname,
                    jsController: inv.software.jsController,
                    node: inv.software.node,
                    adapters: Object.fromEntries(Object.entries(inv.software.adapters).map(([n, a]) => [n, a.version])),
                    agentVersion: this.version || '',
                    file: basename(archive),
                    plainSize,
                    ts: made,
                },
            });
        } catch (e) {
            this.log.warn(`Fleet backup failed: ${e.message}`);
            if (mine) {
                this.persisted.fleetBackupFailed = { ts: Date.now(), message: String(e.message).slice(0, 200) };
                await this.savePersisted().catch(() => {});
            }
            await this.reply(
                ref,
                'error',
                String(e.message).slice(0, 500),
                undefined,
                undefined,
                configured ? { configHash: configured } : undefined,
            );
        } finally {
            if (mine) {
                this.backupRunning = false;
                // a job waited for it (before Node.js), or did not start meanwhile
                this.timeouts.push(this.setTimeout(() => void this.reconcile(), 1000));
            }
            if (encrypted) {
                await rm(encrypted, { force: true }).catch(() => {});
            }
        }
    }

    /**
     * Plays a fleet backup back (command restore, see RestoreRequest and lib/restore): download, check and decrypt,
     * a backup of the state of now to go back to, then restore.sh, which stops ioBroker and this process with it.
     * The outcome is answered after the restart (followRestore).
     */
    private async restoreCommand(ref: string, by: string, req: RestoreRequest | undefined): Promise<void> {
        let mine = false;
        const dir = join(this.dataDir, RESTORE_DIR);
        const mb = (n: number): number => Math.round(n / 1024 / 1024);
        try {
            if (this.restoring) {
                throw new Error('Es wird schon eine Sicherung eingespielt');
            }
            if (this.backupRunning) {
                throw new Error('Es läuft gerade eine Sicherung');
            }
            if (this.reconciling || this.jobs?.isActive() || this.adapterWaiting) {
                throw new Error('Während eines Auftrags (Update) nicht möglich');
            }
            if (this.commandRunning) {
                throw new Error('Es läuft gerade ein Befehl');
            }
            this.commandRunning = mine = true;
            const facts = await restoreFacts();
            const hostObj = await this.getForeignObjectAsync(`system.host.${this.host}`);
            const installed = String(hostObj?.common?.installedVersion || '');
            const hosts = (await this.getObjectViewAsync('system', 'host', {})).rows.length;
            const refusal = restoreRefusal(req, facts, installed, hosts);
            if (refusal || !req || !facts.service) {
                throw new Error(refusal || 'Anfrage fehlt');
            }
            await rm(dir, { recursive: true, force: true });
            mkdirSync(dir, { recursive: true });
            const free = await freeBytes(dir);
            if (free !== null && free < spaceNeeded(req.size)) {
                throw new Error(
                    `Zu wenig Platz: ${mb(free)} MB frei, gebraucht werden etwa ${mb(spaceNeeded(req.size))} MB`,
                );
            }
            const when = new Date(req.ts).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
            this.log.warn(
                `Fleet restore of the backup of ${new Date(req.ts).toISOString()} on request of ${by} (fleet management)`,
            );
            await this.reply(ref, 'running', `Sicherung vom ${when} wird geladen`);
            const encrypted = join(dir, `${req.id}.bee`);
            let shown = 0;
            await downloadBackup(encrypted, req, {
                onProgress: (done, total) => {
                    const pct = Math.floor((done / total) * 10) * 10;
                    if (pct > shown) {
                        shown = pct;
                        void this.reply(ref, 'running', `Laden ${pct} %`);
                    }
                },
                stopped: () => this.unloading,
                log: text => this.log.info(`Fleet restore: ${text}`),
                agents: this.traffic.agents,
            });
            await this.reply(ref, 'running', 'Sicherung wird entschlüsselt und geprüft');
            const archive = join(dir, `${req.id}.tar.gz`);
            await decryptBackup(encrypted, archive, Buffer.from(req.key, 'base64'), req.id);
            await rm(encrypted, { force: true });
            if ((await archiveHasObject(archive, `system.adapter.${this.namespace}`)) === false) {
                throw new Error(
                    `Die Sicherung hat keine Instanz ${this.namespace}: nach dem Einspielen liefe dieser Agent nicht mehr`,
                );
            }
            await this.reply(ref, 'running', 'Der Stand von jetzt wird gesichert, um zurückgehen zu können');
            const rollback = await runBackup(
                join(utils.controllerDir, 'iobroker.js'),
                join(utils.controllerDir, '..', '..'),
            );
            await this.keepOwnBackup(rollback, Date.now());
            await this.savePersisted();
            const marker: RestoreMarker = {
                ref,
                by,
                id: req.id,
                ts: req.ts,
                archive,
                rollback,
                unit: restoreUnit(),
                startedAt: Date.now(),
                native: { ...(this.config as unknown as Record<string, unknown>) },
            };
            await writeJsonAtomic(join(this.dataDir, RESTORE_FILE), marker);
            this.restoring = marker;
            const force = !!req.jsController && req.jsController !== installed;
            await this.reply(
                ref,
                'running',
                `Sicherung vom ${when} wird eingespielt: ioBroker stoppt dafür und ist einige Minuten nicht erreichbar${
                    force ? ` (Sicherung von js-controller ${req.jsController}, installiert ist ${installed})` : ''
                }`,
            );
            await launchRestore({
                dir: this.dataDir,
                iobrokerDir: join(utils.controllerDir, '..', '..'),
                archive,
                rollback,
                service: facts.service,
                unit: marker.unit,
                waitSeconds: RESTORE_WAIT_SECONDS,
                force,
                user: os.userInfo().username,
                node: process.execPath,
            });
            // the script stops ioBroker, and this process with it, in a moment
        } catch (e) {
            this.log.warn(`Fleet restore failed: ${e.message}`);
            if (this.restoring?.ref === ref) {
                this.restoring = null;
                await rm(join(this.dataDir, RESTORE_FILE), { force: true }).catch(() => {});
            }
            await rm(dir, { recursive: true, force: true }).catch(() => {});
            await this.reply(ref, 'error', String(e.message).slice(0, 500));
        } finally {
            if (mine) {
                this.commandRunning = false;
            }
        }
    }

    /**
     * After `iobroker restore` the instance has the settings of the backup: those from before the restore are written
     * back (the token of this device, the consents of the owner). js-controller restarts the instance for them; until
     * then nothing else starts.
     *
     * @param m the restore
     * @returns true if the instance restarts (or must not go on with the settings of the backup)
     */
    private async settingsBackAfterRestore(m: RestoreMarker): Promise<boolean> {
        if (sameSettings(m.native, this.config as unknown as Record<string, unknown>)) {
            return false;
        }
        const writes = (m.writes ?? 0) + 1;
        if (writes > MAX_SETTING_WRITES) {
            this.log.error('Fleet restore: the settings of this instance are overwritten again and again');
            await writeRestoreVerdict(
                this.dataDir,
                false,
                'Die Einstellungen von bee werden nach dem Einspielen immer wieder überschrieben',
            );
            return true;
        }
        const id = `system.adapter.${this.namespace}`;
        try {
            const obj = await this.getForeignObjectAsync(id);
            if (!obj) {
                throw new Error(`${id} fehlt`);
            }
            // encrypted as js-controller decrypts them for this instance
            const native: Record<string, unknown> = { ...m.native };
            for (const key of (obj as { encryptedNative?: string[] }).encryptedNative ?? []) {
                const value = native[key];
                if (typeof value === 'string' && value) {
                    native[key] = this.encrypt(value);
                }
            }
            m.writes = writes;
            await writeJsonAtomic(join(this.dataDir, RESTORE_FILE), m);
            this.log.warn(
                'Fleet restore: the settings of this instance from before the restore are written back, it restarts',
            );
            obj.native = native;
            await this.setForeignObjectAsync(id, obj);
        } catch (e) {
            this.log.error(`Fleet restore: settings not written back: ${e.message}`);
            await writeRestoreVerdict(
                this.dataDir,
                false,
                `Die Einstellungen von bee ließen sich nicht zurückschreiben: ${e.message}`,
            );
            return true;
        }
        // js-controller restarts the instance for its new settings; in case it does not
        this.timeouts.push(this.setTimeout(() => this.restart(), 60_000));
        return true;
    }

    /**
     * After the restart: follows restore.sh to its outcome, gives the verdict once this agent runs with its settings
     * and reaches the fleet management, and answers the command
     */
    private async followRestore(): Promise<void> {
        if (!this.restoring || this.restoreFollowing) {
            return;
        }
        this.restoreFollowing = true;
        try {
            while (this.restoring && !this.unloading) {
                const m = this.restoring;
                const status = await readRestoreStatus(this.dataDir);
                const when = new Date(m.ts).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
                if (status?.state === 'ok') {
                    await this.restoreDone(m, 'done', `Sicherung vom ${when} eingespielt`);
                } else if (status?.state === 'restored') {
                    await this.restoreDone(m, 'error', `${status.detail}; der Stand von vorher ist wieder eingespielt`);
                } else if (status?.state === 'failed') {
                    await this.restoreDone(m, 'error', status.detail || 'Einspielen fehlgeschlagen');
                } else if (Date.now() - m.startedAt > 120_000 && !(await unitActive(m.unit))) {
                    // running, waiting or nothing, and the unit is gone: a power loss, killed
                    await this.restoreDone(
                        m,
                        'error',
                        'Das Skript zum Einspielen endete ohne Ergebnis: restore.log im Datenordner von bee ansehen',
                    );
                } else if (status?.state === 'waiting') {
                    if (this.transport?.connected && !(await readRestoreVerdict(this.dataDir))) {
                        this.log.info('Fleet restore: the agent runs with its settings and is connected');
                        await writeRestoreVerdict(this.dataDir, true);
                    }
                }
                if (this.restoring) {
                    await wait(5000, undefined, { ref: false });
                }
            }
        } catch (e) {
            this.log.warn(`Fleet restore: ${e.message}`);
        } finally {
            this.restoreFollowing = false;
        }
    }

    private async restoreDone(m: RestoreMarker, state: 'done' | 'error', message: string): Promise<void> {
        let text = message;
        if (state === 'done') {
            const down = (await this.instancesOf()).filter(i => !i.alive).map(i => i.id);
            if (down.length) {
                text += `; noch nicht gestartet: ${down.slice(0, 10).join(', ')}${down.length > 10 ? ' …' : ''} (fehlende Adapter installiert js-controller selbst)`;
            }
            this.log.info(`Fleet restore: ${text}`);
        } else {
            this.log.warn(`Fleet restore: ${text}`);
        }
        await this.reply(m.ref, state, text.slice(0, 1000));
        this.restoring = null;
        await rm(join(this.dataDir, RESTORE_FILE), { force: true });
        await rm(join(this.dataDir, RESTORE_DIR), { recursive: true, force: true });
        await this.sendInventory(true);
        void this.reconcile();
    }

    private async logFetchCommand(ref: string, by: string, req: JobMessage['logFetch'], host?: string): Promise<void> {
        let mine = false;
        try {
            if (this.logUploading) {
                throw new Error('Es wird schon eine Log-Datei übertragen');
            }
            this.logUploading = mine = true;
            if (!req || typeof req.url !== 'string' || typeof req.ticket !== 'string') {
                throw new Error('Unvollständige Anfrage');
            }
            if (!trustedPackageUrl(req.url, [this.config.enrollUrl, this.creds?.mqttUrl || ''])) {
                throw new Error(`${req.url} gehört nicht zum Flottenserver`);
            }
            const target = await this.targetHost(host, 'logs');
            if (target.refusal !== undefined) {
                throw new Error(target.refusal);
            }
            const file = target.remote
                ? await this.remoteLog(target.name, req.file)
                : await findLogFile(this.logDirs(), req.file);
            if (!file) {
                throw new Error(`Log-Datei ${String(req.file)} gibt es nicht`);
            }
            this.log.info(
                `Log file ${req.file}${target.remote ? ` of ${target.name}` : ''} is uploaded on request of ${by} (fleet management)`,
            );
            await this.reply(ref, 'running', `${req.file} wird komprimiert übertragen`);
            const bytes = await uploadLog(
                file,
                req.url,
                req.ticket,
                trustedCas(this.creds?.ca || ''),
                this.traffic.agents,
            );
            await this.reply(ref, 'done', `${req.file}: ${(bytes / 1024 / 1024).toFixed(1)} MB übertragen`);
        } catch (e) {
            this.log.warn(`Log file ${String(req?.file)} for ${by}: ${e.message}`);
            await this.reply(ref, 'error', e.message);
        } finally {
            if (mine) {
                this.logUploading = false;
            }
        }
    }

    /** Sends the inventory again a while after a command, when the instances show its effect */
    private inventorySoon(): void {
        for (const ms of [5_000, 30_000]) {
            this.timeouts.push(this.setTimeout(() => void this.sendInventory(false), ms));
        }
    }

    private async runCommand(msg: JobMessage): Promise<void> {
        const ref = msg.ref!;
        const by = msg.by || 'Flottenverwaltung';
        if (this.reconciling || this.jobs?.isActive()) {
            await this.reply(ref, 'error', 'Während eines Auftrags (Update) nicht möglich');
            return;
        }
        if (this.restoring) {
            await this.reply(ref, 'error', 'Es wird gerade eine Sicherung eingespielt');
            return;
        }
        if (this.commandRunning || (await adapterCommandState(adapterCommandPaths(this.dataDir))) === null) {
            await this.reply(ref, 'error', 'Es läuft schon ein Befehl');
            return;
        }
        this.commandRunning = true;
        try {
            const target = await this.targetHost(msg.host, msg.cmd as AgentCommand);
            if (target.refusal !== undefined) {
                await this.reply(ref, 'error', target.refusal);
                return;
            }
            const remote = target.remote ? target.name : null;
            if (msg.cmd === 'instance') {
                await this.instanceCommand(ref, by, msg.instance, target.name);
            } else if (msg.cmd === 'restart') {
                this.log.warn(
                    `Restart of ioBroker${remote ? ` on ${remote}` : ''} on request of ${by} (fleet management)`,
                );
                // the answer goes out first, the restart of the own host takes the agent down too
                await this.reply(ref, 'done', remote ? `ioBroker auf ${remote} startet neu` : 'ioBroker startet neu');
                this.sendToHost(`system.host.${target.name}`, 'restartController', {});
                if (remote) {
                    this.inventorySoon();
                }
            } else if (msg.cmd === 'osUpgrade') {
                await this.osUpgradeCommand(ref, by, msg.osUpgrade, target.name);
            } else if (msg.cmd === 'adapter') {
                await this.adapterCommand(ref, by, msg.adapter, remote);
            } else if (msg.cmd === 'software') {
                await this.softwareCommand(ref, by, msg.software, remote);
            } else if (msg.cmd === 'repoUpdate') {
                await this.repoUpdateCommand(ref, by, remote);
            } else if (msg.cmd === 'controller') {
                await this.controllerCommand(ref, by, msg.controller, target.name);
            }
        } catch (e) {
            this.log.warn(`Command ${msg.cmd} of ${by} failed: ${e.message}`);
            await this.reply(ref, 'error', e.message);
        } finally {
            this.commandRunning = false;
        }
    }

    /**
     * Upgrades js-controller of this or another host, as admin does it: js-controller starts its upgrade manager as a
     * process of its own, which stops ioBroker (with this agent on the own host), installs the version with npm and
     * starts ioBroker again. The answer is "running"; the server sees the outcome in the version of the next inventory.
     *
     * @param ref reference of the command
     * @param by who asked
     * @param req the version
     * @param hostName the host
     */
    private async controllerCommand(
        ref: string,
        by: string,
        req: JobMessage['controller'],
        hostName: string,
    ): Promise<void> {
        const remote = hostName !== this.host;
        const hostObj = await this.getForeignObjectAsync(`system.host.${hostName}`);
        const installed = String(hostObj?.common?.installedVersion || '');
        const platform = remote ? this.knownHosts.get(hostName)?.system?.platform || '' : process.platform;
        const refusal = controllerRefusal(req, installed, platform);
        if (refusal) {
            await this.reply(ref, 'error', refusal);
            return;
        }
        const version = req!.version;
        const admins = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.admin.',
            endkey: 'system.adapter.admin.香',
        });
        const adminInstance = chooseAdminInstance(
            admins.rows.map(r => r.value),
            hostName,
        );
        if (adminInstance === null) {
            await this.reply(
                ref,
                'error',
                'Das Update von js-controller braucht eine Instanz von admin: auf ihrem Port zeigt js-controller den Fortschritt',
            );
            return;
        }
        this.log.warn(
            `Upgrade of js-controller${remote ? ` on ${hostName}` : ''} from ${installed} to ${version} on request of ${by} (fleet management)`,
        );
        const answer = (await this.sendHost(hostName, 'upgradeController', { version, adminInstance }, 60_000)) as
            { result?: boolean } | undefined;
        if (!answer?.result) {
            await this.reply(
                ref,
                'error',
                answer === undefined
                    ? 'js-controller hat nicht geantwortet'
                    : 'js-controller kann sich hier nicht selbst aktualisieren (etwa in Docker ohne das offizielle Image)',
            );
            return;
        }
        // the answer goes out first: on the own host the upgrade manager stops ioBroker with this agent in a moment
        await this.reply(
            ref,
            'running',
            `js-controller ${version} wird installiert; ioBroker${remote ? ` auf ${hostName}` : ''} ist dabei einige Minuten nicht erreichbar`,
        );
        if (remote) {
            // the inventory of the other hosts shows the new version once it runs again
            for (const ms of [3, 6, 10, 15, 20].map(m => m * 60_000)) {
                this.timeouts.push(this.setTimeout(() => void this.sendInventory(false), ms));
            }
        }
    }

    /**
     * Loads the active adapter repositories again, as admin does with "update adapter list": js-controller of the own
     * host downloads them, keeps them in system.repositories and checks for OS updates on the way. The repositories
     * are the same for every host of the system.
     */
    private async repoUpdateCommand(ref: string, by: string, remote: string | null): Promise<void> {
        if (remote) {
            await this.reply(ref, 'error', 'Die Repositories gelten für das ganze System: ohne Host aufrufen');
            return;
        }
        const config = await this.getForeignObjectAsync('system.config');
        const active: unknown = config?.common?.activeRepo;
        const names = (Array.isArray(active) ? active : [active]).filter(
            (n): n is string => typeof n === 'string' && !!n,
        );
        if (!names.length) {
            await this.reply(ref, 'error', 'In admin ist kein Repository aktiv');
            return;
        }
        this.log.info(`Repositories ${names.join(', ')} loaded again on request of ${by} (fleet management)`);
        await this.reply(ref, 'running', `Repository ${names.join(', ')} wird geladen`);
        const answer = await this.sendHost(
            this.host || '',
            'getRepository',
            { repo: names, update: true },
            REPO_TIMEOUT,
        );
        const count = answer && typeof answer === 'object' && !Array.isArray(answer) ? Object.keys(answer).length : 0;
        await this.readRepos();
        await this.sendInventory(false);
        if (!count) {
            await this.reply(
                ref,
                'error',
                answer === undefined
                    ? `js-controller hat nach ${REPO_TIMEOUT / 1000} s nicht geantwortet`
                    : 'js-controller hat kein Repository geliefert: Log von ioBroker ansehen (Download fehlgeschlagen?)',
            );
            return;
        }
        await this.reply(ref, 'done', `Repository ${names.join(', ')} geladen: ${count} Adapter`);
    }

    /** Start, stop or restart an instance of a host, the same way admin does it */
    private async instanceCommand(ref: string, by: string, req: JobMessage['instance'], host: string): Promise<void> {
        const id = req?.id;
        const action = req?.action;
        const objId = `system.adapter.${id}`;
        const obj = typeof id === 'string' && /^[\w.-]+$/.test(id) ? await this.getForeignObjectAsync(objId) : null;
        const refusal = instanceRefusal(id, action, this.namespace, obj, host);
        if (refusal || !req) {
            await this.reply(ref, 'error', refusal || 'Instanz fehlt');
            return;
        }
        this.log.info(`Instance ${req.id}: ${req.action} on request of ${by} (fleet management)`);
        const own = req.id === this.namespace;
        if (own) {
            // a restart of this instance ends this process: answer first
            await this.reply(ref, 'done', `${req.id} startet neu`);
        }
        await this.extendForeignObjectAsync(
            objId,
            req.action === 'restart' ? {} : { common: { enabled: req.action === 'start' } },
        );
        if (!own) {
            await this.reply(ref, 'done', `${req.id} ${ACTION_DONE[req.action]}`);
            this.inventorySoon();
        }
    }

    /**
     * Installs one version of one adapter right away, for an asset without desired profile
     *
     * @param ref reference of the command
     * @param by who asked
     * @param req the request
     * @param remote another host of the system to install it on; null: this host
     */
    private async adapterCommand(
        ref: string,
        by: string,
        req: JobMessage['adapter'],
        remote: string | null,
    ): Promise<void> {
        const refusal = adapterRefusal(req, this.desired);
        if (refusal || !req) {
            await this.reply(ref, 'error', refusal || 'Adapter fehlt');
            return;
        }
        if (remote && req.name === this.name) {
            await this.reply(ref, 'error', `${this.name} läuft nur auf dem Host ${this.host}`);
            return;
        }
        // what is on the host: the objects are the same for all hosts of the system
        const installed = remote
            ? ((await this.remoteVersion(remote, req.name)) ?? undefined)
            : (packageVersion(join(utils.controllerDir, '..'), req.name) ?? undefined);
        let file: string | undefined;
        if (req.tarball) {
            await this.reply(ref, 'running', `Paket für ${req.name} wird geladen`);
            file = await ensurePackage(join(this.dataDir, 'packages'), req.tarball, {
                serverUrls: [this.config.enrollUrl, this.creds?.mqttUrl || ''],
                ca: trustedCas(this.creds?.ca || ''),
                agents: this.traffic.agents,
            });
        }
        const step = adapterStep(req.name, req.version, installed, !!file);
        if (!step) {
            await this.reply(ref, 'done', `${req.name} ${req.version} ist schon installiert`);
            return;
        }
        this.log.info(
            `Adapter ${req.name}${remote ? ` on ${remote}` : ''}: ${step.action} ${installed ?? '-'} -> ${req.version} on request of ${by} (fleet management)`,
        );
        const running = installed
            ? `${req.name} ${installed} → ${req.version} wird installiert`
            : `${req.name} ${req.version} wird installiert`;
        if (remote) {
            await this.reply(ref, 'running', `${running} (Host ${remote})`);
            const what = `${req.name} ${req.version}`;
            await this.remoteStep(ref, remote, step, { what, done: `${what} installiert` }, file);
            return;
        }
        await startAdapterCommand(
            adapterCommandPaths(this.dataDir),
            { ref, by, name: req.name, version: req.version, startedAt: Date.now() },
            step,
            {
                iobrokerJs: join(utils.controllerDir, 'iobroker.js'),
                cwd: join(utils.controllerDir, '..', '..'),
                haltFile: join(this.dataDir, 'halt'),
                logFile: join(this.dataDir, 'runner.log'),
                file,
            },
        );
        await this.reply(ref, 'running', running);
        await this.waitAdapterCommand();
    }

    /**
     * The hosts of the system the package of an adapter is on: this host and the target asked now, the others as
     * last collected
     *
     * @param adapter name of the adapter
     * @param remote another host the command is for; null: this host
     */
    private async hostsWithPackage(adapter: string, remote: string | null): Promise<string[]> {
        const hosts = [...this.knownHosts.values()]
            .filter(h => h.name !== remote && h.adapters?.[adapter])
            .map(h => h.name);
        if (remote && (await this.remoteVersion(remote, adapter))) {
            hosts.unshift(remote);
        }
        if (packageVersion(join(utils.controllerDir, '..'), adapter)) {
            hosts.unshift(this.host || '');
        }
        return hosts;
    }

    /** All instances of an adapter with their host */
    private async instancesWithHost(adapter: string): Promise<SoftwareInstance[]> {
        const prefix = `system.adapter.${adapter}.`;
        const res = await this.getObjectViewAsync('system', 'instance', { startkey: prefix, endkey: `${prefix}香` });
        return res.rows
            .filter(row => row.value)
            .map(row => ({ id: row.value._id.replace('system.adapter.', ''), host: String(row.value.common.host) }));
    }

    /**
     * Removes an adapter, adds or deletes an instance right away, with the runner of the command 'adapter'
     *
     * @param ref reference of the command
     * @param by who asked
     * @param req the request
     * @param remote another host of the system to do it on; null: this host
     */
    private async softwareCommand(
        ref: string,
        by: string,
        req: JobMessage['software'],
        remote: string | null,
    ): Promise<void> {
        const adapter = validAdapterName(req?.adapter) ? req.adapter : null;
        const host = remote ?? (this.host || '');
        const ctx: SoftwareContext = {
            own: this.namespace,
            host,
            desired: this.desired,
            adapterObj: adapter ? await this.getForeignObjectAsync(`system.adapter.${adapter}`) : null,
            instances: adapter ? await this.instancesWithHost(adapter) : [],
            // an instance belongs to a host, whatever is installed where
            installedOn:
                adapter && req?.action !== 'removeInstance' ? await this.hostsWithPackage(adapter, remote) : undefined,
        };
        const refusal = softwareRefusal(req, ctx);
        if (refusal || !req) {
            await this.reply(ref, 'error', refusal || 'Anfrage fehlt');
            return;
        }
        const plan = softwarePlan(req, ctx);
        this.log.info(
            `Software ${req.action} ${plan.what}${remote ? ` on ${remote}` : ''} on request of ${by} (fleet management)`,
        );
        if (remote) {
            await this.reply(ref, 'running', `${plan.running} (Host ${remote})`);
            await this.remoteStep(ref, remote, plan.step, { what: plan.what, done: plan.done });
            return;
        }
        await startAdapterCommand(
            adapterCommandPaths(this.dataDir),
            {
                ref,
                by,
                name: req.adapter,
                version: '',
                what: plan.what,
                done: plan.done,
                startedAt: Date.now(),
            },
            plan.step,
            {
                iobrokerJs: join(utils.controllerDir, 'iobroker.js'),
                cwd: join(utils.controllerDir, '..', '..'),
                haltFile: join(this.dataDir, 'halt'),
                logFile: join(this.dataDir, 'runner.log'),
            },
        );
        await this.reply(ref, 'running', plan.running);
        await this.waitAdapterCommand();
    }

    /** Waits for the runner of the commands 'adapter' and 'software' and answers the server */
    private async waitAdapterCommand(): Promise<void> {
        if (this.adapterWaiting || !this.dataDir) {
            return;
        }
        this.adapterWaiting = true;
        const paths = adapterCommandPaths(this.dataDir);
        try {
            while (!this.unloading) {
                const result = await adapterCommandState(paths);
                if (result === undefined) {
                    return;
                }
                if (result) {
                    if (!this.transport?.connected) {
                        // answered after the next connect
                        return;
                    }
                    await this.reply(result.command.ref, result.state, result.message);
                    this.log[result.state === 'done' ? 'info' : 'warn'](
                        `Adapter command of ${result.command.by}: ${result.message}`,
                    );
                    await clearAdapterCommand(paths);
                    this.inventorySoon();
                    return;
                }
                await this.delay(2000);
            }
        } finally {
            this.adapterWaiting = false;
        }
    }

    /** Upgrade OS packages through js-controller, only those it listed itself */
    private async osUpgradeCommand(
        ref: string,
        by: string,
        req: JobMessage['osUpgrade'],
        hostName: string,
    ): Promise<void> {
        const remote = hostName !== this.host;
        const host = `system.host.${hostName}`;
        const hostObj = await this.getForeignObjectAsync(host);
        const jsController = String(hostObj?.common?.installedVersion || '');
        const supported = remote
            ? hostCommands(jsController, this.knownHosts.get(hostName)?.system?.platform || '')
            : supportedCommands(jsController);
        if (!supported.includes('osUpgrade')) {
            await this.reply(ref, 'error', 'OS-Updates brauchen Linux und js-controller ab 6');
            return;
        }
        const listed =
            osUpdatesFrom(await this.getForeignStateAsync(`${host}.osPackageUpdates`), false)?.packages ?? [];
        const { packages, unknown } = chooseOsPackages(listed, req?.packages);
        if (!packages.length || unknown.length) {
            await this.reply(
                ref,
                'error',
                unknown.length ? `Nicht als aktualisierbar gelistet: ${unknown.join(', ')}` : 'Keine Pakete angegeben',
            );
            return;
        }
        const names = packages.map(p => p.name).join(', ');
        this.log.warn(
            `Upgrade of OS packages ${names}${remote ? ` on ${hostName}` : ''} on request of ${by} (fleet management)`,
        );
        await this.reply(ref, 'running', `apt${remote ? ` auf ${hostName}` : ''}: ${names}`);
        if (
            !remote &&
            hasAptGet() &&
            (await this.osUpgradeOwn(
                ref,
                packages.map(p => p.name),
                !!req?.restart,
                hostName,
            ))
        ) {
            return;
        }
        // another host, or sudo does not allow apt-get here: js-controller runs apt (with sudo if it is not root) and
        // answers when it is through
        const answer = (await Promise.race([
            this.sendToHostAsync(host, 'upgradeOsPackages', {
                packages: packages.map(p => ({ name: p.name })),
                restart: !!req?.restart,
            }),
            new Promise(resolve => {
                this.timeouts.push(
                    this.setTimeout(
                        () => resolve({ error: 'Keine Antwort von js-controller nach 30 Minuten' }),
                        30 * 60_000,
                    ),
                );
            }),
        ])) as { success?: boolean; error?: string } | undefined;
        if (answer?.success) {
            this.log.info(`OS packages upgraded: ${names}`);
            await this.reply(
                ref,
                'done',
                `${packages.length} ${packages.length === 1 ? 'Paket' : 'Pakete'} aktualisiert${req?.restart ? ', ioBroker startet neu' : ''}`,
            );
            this.inventorySoon();
        } else {
            const error = answer?.error
                ? aptFailure(answer.error, remote ? hostName : undefined)
                : 'js-controller meldet einen Fehler';
            this.log.warn(`OS upgrade failed: ${answer?.error || error}`);
            await this.reply(ref, 'error', error);
        }
    }

    /**
     * OS updates of the own host with apt-get (see lib/apt): package lists first, then only the chosen packages,
     * without questions
     *
     * @param ref the command
     * @param names the chosen packages
     * @param restart restart ioBroker afterwards
     * @param hostName the own host
     * @returns false if sudo does not allow apt-get here; js-controller tries then
     */
    private async osUpgradeOwn(ref: string, names: string[], restart: boolean, hostName: string): Promise<boolean> {
        const update = await runApt(aptUpdateArgs(), 10 * 60_000);
        if (update.denied) {
            this.log.info('sudo does not allow apt-get here, js-controller upgrades the packages');
            return false;
        }
        if (!update.ok) {
            // one source that fails (a repository that moved, say) does not keep the others from being read
            this.log.warn(`apt-get update: ${aptFailure(update.output)}`);
        }
        const upgrade = await runApt(aptUpgradeArgs(names), 45 * 60_000);
        if (upgrade.ok) {
            this.log.info(`OS packages upgraded: ${names.join(', ')}`);
            await this.reply(
                ref,
                'done',
                `${names.length} ${names.length === 1 ? 'Paket' : 'Pakete'} aktualisiert${update.ok ? '' : ' (nicht alle Paketlisten ließen sich aktualisieren)'}${restart ? ', ioBroker startet neu' : ''}`,
            );
        } else {
            const error = aptFailure(upgrade.output);
            this.log.warn(`OS upgrade failed: ${error}`);
            await this.reply(ref, 'error', error);
        }
        // fresh lists show other packages: js-controller lists them anew when it reads the repository
        await this.refreshOsList(hostName);
        if (upgrade.ok && restart) {
            await this.sendHost(hostName, 'restartController', null, 10_000);
        } else {
            this.inventorySoon();
        }
        return true;
    }

    /** js-controller lists the OS updates anew (apt list --upgradeable) only after it read the repository */
    private async refreshOsList(hostName: string): Promise<void> {
        const id = `system.host.${hostName}.osPackageUpdates`;
        const before = (await this.getForeignStateAsync(id))?.ts ?? 0;
        await this.sendHost(hostName, 'getRepository', { update: false }, 120_000);
        // it answers first and lists afterwards
        for (let i = 0; i < 15 && ((await this.getForeignStateAsync(id))?.ts ?? 0) <= before; i++) {
            await this.delay(2_000);
        }
    }

    // ------------------------------------------------------------------ remote access

    /** Kinds of remote access the owner allows in the instance settings */
    private allowedAccess(): AccessKind[] {
        const kinds: AccessKind[] = [];
        if (this.config.allowAdmin !== false) {
            kinds.push('admin');
        }
        if (this.config.allowVis !== false) {
            kinds.push('vis');
        }
        if (this.config.allowConsole === true && findScript()) {
            kinds.push('console');
        }
        if (this.config.allowKnx === true) {
            kinds.push('knx');
        }
        if (this.config.allowLan === true) {
            kinds.push('lan');
        }
        if (webDevices(this.config.webDevices).devices.length) {
            kinds.push('web');
        }
        return kinds;
    }

    /** Says in the log which lines of the table "Weboberflächen im Netz" are not used, and why */
    private checkWebDevices(): void {
        const { devices, errors } = webDevices(this.config.webDevices);
        for (const e of errors) {
            this.log.warn(`Web interfaces in the network: ${e} (not offered)`);
        }
        if (devices.length) {
            this.log.info(
                `Web interfaces in the network offered to the fleet management: ${devices.map(d => `${d.name} (${d.secure ? 'https://' : ''}${d.address}:${d.port})`).join(', ')}`,
            );
        }
    }

    private knxGateway(): Promise<KnxGateway | null> {
        return findGateway(this, this.config.knxGateway || '', this.config.knxTransport || 'auto');
    }

    /** One connection of ETS to the gateway, at most MAX_KNX_STREAMS at the same time */
    private openKnx(t: TunnelRequest, connector: KnxConnector, stream: Duplex): void {
        const running = this.knxStreams.get(t.id) ?? 0;
        if (running >= MAX_KNX_STREAMS) {
            stream.destroy(new Error(`Höchstens ${MAX_KNX_STREAMS} Verbindungen von ETS je Sitzung`));
            return;
        }
        this.knxStreams.set(t.id, running + 1);
        void this.updateAccessStates();
        connector.relay(stream, () => {
            const n = (this.knxStreams.get(t.id) ?? 1) - 1;
            if (n > 0) {
                this.knxStreams.set(t.id, n);
            } else {
                this.knxStreams.delete(t.id);
            }
            if (!this.unloading) {
                void this.updateAccessStates();
            }
        });
    }

    /** One connection of a tool to a device in the network, on the port its stream names */
    private openLan(t: TunnelRequest, lan: LanTarget, stream: TunnelStream): void {
        const port = metaPort(stream.meta);
        const allowed = lanInfo(this.config).ports;
        if (!port || !lan.ports.includes(port) || (allowed && !allowed.includes(port))) {
            stream.destroy(new Error(`Port ${port ?? '?'} ist für ${lan.name} nicht freigegeben`));
            return;
        }
        const running = this.knxStreams.get(t.id) ?? 0;
        if (running >= MAX_LAN_STREAMS) {
            stream.destroy(new Error(`Höchstens ${MAX_LAN_STREAMS} Verbindungen je Sitzung`));
            return;
        }
        this.knxStreams.set(t.id, running + 1);
        void this.updateAccessStates();
        relayTcp(stream, lan.host, port, error => {
            if (error) {
                this.log.info(`Remote access to ${lan.name} (${lan.host}:${port}): ${error}`);
            }
            const n = (this.knxStreams.get(t.id) ?? 1) - 1;
            if (n > 0) {
                this.knxStreams.set(t.id, n);
            } else {
                this.knxStreams.delete(t.id);
            }
            if (!this.unloading) {
                void this.updateAccessStates();
            }
        });
    }

    /** One shell for a stream of a console session, at most MAX_SHELLS at the same time */
    private openShell(t: TunnelRequest, stream: Duplex): void {
        const running = this.shells.get(t.id) ?? 0;
        if (running >= MAX_SHELLS) {
            stream.end(
                Buffer.concat([
                    consoleMessage(CONSOLE.DATA, Buffer.from(`Höchstens ${MAX_SHELLS} Shells je Sitzung.\r\n`)),
                    consoleMessage(CONSOLE.EXIT, Buffer.from('zu viele Shells')),
                ]),
            );
            return;
        }
        this.shells.set(t.id, running + 1);
        void this.updateAccessStates();
        startShell(stream, {
            cwd: join(utils.controllerDir, '..', '..'),
            log: this.log,
            by: t.by,
            timers: this,
            onEnd: () => {
                const n = (this.shells.get(t.id) ?? 1) - 1;
                if (n > 0) {
                    this.shells.set(t.id, n);
                } else {
                    this.shells.delete(t.id);
                }
                if (!this.unloading) {
                    void this.updateAccessStates();
                }
            },
        });
    }

    /**
     * Opens the tunnel of an access session, or refuses it with a reason the operator sees.
     *
     * @param t request of the server
     * @param resumed the session was open before a restart of the agent
     */
    private async openTunnel(t: TunnelRequest, resumed: boolean): Promise<void> {
        if (this.tunnels.has(t.id) || t.expiresAt <= Date.now() || this.unloading) {
            // repeated delivery of the job, or over
            return;
        }
        if (!trustedTunnelUrl(t.url, [this.config.enrollUrl, this.creds?.mqttUrl || ''])) {
            this.log.warn(`Remote access: tunnel URL ${t.url} does not belong to the fleet server, ignored`);
            return;
        }
        let refusal: string | null = null;
        let target: AccessTarget | null = null;
        let knx: KnxConnector | null = null;
        let lan: LanTarget | null = null;
        const isConsole = t.kind === 'console';
        if (!this.allowedAccess().includes(t.kind)) {
            refusal =
                t.kind === 'knx'
                    ? 'KNX ist am Gerät nicht freigegeben'
                    : t.kind === 'lan'
                      ? 'Geräte im Netz sind am Gerät nicht freigegeben'
                      : t.kind === 'web'
                        ? 'Am Gerät ist keine Weboberfläche im Netz eingetragen'
                        : !isConsole
                          ? `Fernzugriff auf ${ACCESS_LABEL[t.kind]} ist am Gerät abgeschaltet`
                          : this.config.allowConsole === true
                            ? 'Die Konsole braucht Linux mit script (util-linux)'
                            : 'Die Konsole ist am Gerät nicht freigegeben';
        } else if (t.kind === 'lan') {
            // the device the server names, only inside what the owner allows here
            const own = ownNetworks();
            refusal =
                targetRefusal(t.lan, lanInfo(this.config, own), own.addresses) ??
                (this.tunnels.size >= 4 ? 'Zu viele gleichzeitige Fernzugriffe auf dem Gerät' : null);
            if (!refusal) {
                lan = t.lan!;
            }
        } else if (t.kind === 'knx') {
            // the gateway set here; another one of the list in the portal only inside the allowed network
            let gateway: KnxGateway | null = null;
            if (t.knxGateway) {
                const own = ownNetworks();
                gateway = parseGateway(t.knxGateway, this.config.knxTransport || 'auto');
                const why = gateway
                    ? addressRefusal(gateway.host, lanInfo(this.config, own), own.addresses)
                    : `${t.knxGateway} ist kein Gateway`;
                if (why) {
                    refusal = `KNX-Gateway: ${why}`;
                    gateway = null;
                }
            } else {
                gateway = await this.knxGateway();
            }
            if (refusal) {
                // said above
            } else if (!gateway) {
                refusal = 'Kein KNX-Gateway: in der Instanz bee eintragen oder den Adapter knx einrichten';
            } else if (this.tunnels.size >= 4) {
                refusal = 'Zu viele gleichzeitige Fernzugriffe auf dem Gerät';
            } else {
                knx = new KnxConnector(gateway, { log: this.log, timers: this });
            }
        } else if (isConsole) {
            if (this.tunnels.size >= 4) {
                refusal = 'Zu viele gleichzeitige Fernzugriffe auf dem Gerät';
            }
        } else if (t.kind === 'web') {
            // only a device of the table of this instance, by its name: the server never names an address
            const device = webDevices(this.config.webDevices).devices.find(d => d.name === t.instance);
            const resolved = device ? await resolveWebDevice(device) : null;
            if (!device) {
                refusal = `${t.instance || 'Das Gerät'} steht nicht in der Liste der Weboberflächen am Gerät`;
            } else if (typeof resolved === 'string') {
                refusal = resolved;
            } else if (this.tunnels.size >= 4) {
                refusal = 'Zu viele gleichzeitige Fernzugriffe auf dem Gerät';
            } else {
                target = resolved;
            }
        } else {
            // only an instance of this kind on this host, whatever the server asks for
            target = chooseTarget(await findTargets(this, t.kind), t.instance);
            if (!target) {
                refusal = t.instance
                    ? `Instanz ${t.instance} ist auf dem Gerät nicht aktiv`
                    : `Keine aktive ${t.kind === 'admin' ? 'admin' : 'web'}-Instanz auf dem Gerät`;
            } else if (this.tunnels.size >= 4) {
                refusal = 'Zu viele gleichzeitige Fernzugriffe auf dem Gerät';
            }
        }
        const client = new TunnelClient(t, {
            target,
            ...(isConsole && !refusal ? { handler: (stream: Duplex) => this.openShell(t, stream) } : {}),
            ...(knx && !refusal ? { handler: (stream: Duplex) => this.openKnx(t, knx, stream) } : {}),
            ...(lan && !refusal ? { handler: (stream: TunnelStream) => this.openLan(t, lan, stream) } : {}),
            refusal,
            ca: trustedCas(this.creds?.ca || ''),
            agents: this.traffic.agents,
            log: this.log,
            timers: this,
            onEnd: (c, reason) => {
                if (this.tunnels.get(t.id) === c) {
                    this.tunnels.delete(t.id);
                    this.shells.delete(t.id);
                    this.knxStreams.delete(t.id);
                    this.log.info(`Remote access to ${ACCESS_LABEL[t.kind]} by ${t.by} ended (${reason})`);
                }
                if (!this.unloading) {
                    void this.saveTunnels();
                    void this.updateAccessStates();
                }
            },
        });
        if (refusal) {
            this.log.warn(`Remote access to ${ACCESS_LABEL[t.kind]} by ${t.by} refused: ${refusal}`);
        } else {
            this.tunnels.set(t.id, client);
            this.log.info(
                `Remote access to ${ACCESS_LABEL[t.kind]}${target ? ` (${target.instance}${t.kind === 'web' ? `, ${target.secure ? 'https://' : ''}${target.host}:${target.port}` : ''})` : ''}${knx ? ` (gateway ${gatewayText(knx.gateway)})` : ''}${lan ? ` ${lan.name} (${lan.host}, ports ${lan.ports.join(', ')})` : ''} ${resumed ? 'resumed' : 'opened'} by ${t.by} until ${new Date(t.expiresAt).toLocaleTimeString()}: ${t.purpose}`,
            );
        }
        client.start();
        await this.saveTunnels();
        await this.updateAccessStates();
    }

    private async saveTunnels(): Promise<void> {
        await writeJsonAtomic(
            join(this.dataDir, 'tunnels.json'),
            [...this.tunnels.values()].map(c => c.req),
        );
    }

    /** " (2 Shells offen)" for a console */
    private shellText(t: TunnelRequest): string {
        if (t.kind === 'knx') {
            return this.knxStreams.get(t.id) ? ' (ETS verbunden)' : '';
        }
        if (t.kind === 'lan') {
            const n = this.knxStreams.get(t.id) ?? 0;
            return `${t.lan ? ` ${t.lan.name}` : ''}${n ? ` (${n} ${n === 1 ? 'Verbindung' : 'Verbindungen'})` : ''}`;
        }
        if (t.kind !== 'console') {
            return '';
        }
        const n = this.shells.get(t.id) ?? 0;
        return n ? ` (${n} ${n === 1 ? 'Shell' : 'Shells'} offen)` : '';
    }

    /** Shows the owner who is connected right now, and why: remote access and AI access */
    private async updateAccessStates(): Promise<void> {
        const active = [...this.tunnels.values()].map(c => c.req);
        const ai = this.ai?.list() ?? [];
        const until = (ts: number): string =>
            new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        await this.setState('info.remoteAccess', active.length + ai.length > 0, true);
        await this.setState(
            'info.remoteAccessBy',
            [
                ...active.map(
                    t =>
                        `${ACCESS_LABEL[t.kind]}${t.instance ? ` (${t.instance})` : ''}${this.shellText(t)}: ${t.by}, ${t.purpose} (bis ${until(t.expiresAt)})`,
                ),
                ...ai.map(s => `KI: ${s.by}, ${s.purpose} (bis ${until(s.expiresAt)})`),
            ]
                // in the settings an empty value would show the label alone
                .join('; ') || 'keiner',
            true,
        );
    }

    // ------------------------------------------------------------------ inventory and heartbeat

    /**
     * Reads the active repositories. system.repositories has several megabytes: only on start, when admin loads
     * the repositories again and when another repository is set.
     *
     * @param repositories the changed object system.repositories; undefined: read it
     */
    private async readRepos(repositories?: ioBroker.Object | null): Promise<void> {
        try {
            const config = await this.getForeignObjectAsync('system.config');
            const active: unknown = config?.common?.activeRepo;
            this.activeRepoKey = JSON.stringify(active ?? null);
            const repos =
                repositories === undefined ? await this.getForeignObjectAsync('system.repositories') : repositories;
            this.repos = repoCatalog(active, repos?.native?.repositories);
        } catch (e) {
            this.log.debug(`Repositories not readable: ${(e as Error).message}`);
            this.repos = undefined;
        }
    }

    private async onObjectChange(id: string, obj: ioBroker.Object | null | undefined): Promise<void> {
        if (id === 'system.config') {
            const active: unknown = (obj?.common as { activeRepo?: unknown } | undefined)?.activeRepo;
            if (JSON.stringify(active ?? null) === this.activeRepoKey) {
                return;
            }
            await this.readRepos();
        } else if (id === 'system.repositories') {
            await this.readRepos(obj ?? null);
        } else {
            return;
        }
        this.checkVendorRepo();
        await this.sendInventory(false);
    }

    /**
     * The vendor repository of the fleet management as the first row in admin, active and with priority
     * (DesiredMessage.vendorRepo, lib/vendorRepo): on start, for a new desired state and whenever someone changes the
     * repositories, because admin sorts the active ones by its rows. Not during the emergency stop.
     */
    private checkVendorRepo(): void {
        this.vendorRepoRun = this.vendorRepoRun
            .then(() => this.applyVendorRepo())
            .catch(e => this.log.warn(`Vendor repository not set: ${(e as Error).message}`));
    }

    private async applyVendorRepo(): Promise<void> {
        const source = normalizeVendorRepo(this.desired?.vendorRepo);
        const own = this.persisted.vendorRepo ?? null;
        if (this.unloading || this.control?.halt || (!source && !own)) {
            return;
        }
        if (!source && this.desired?.vendorRepo) {
            this.log.warn('Vendor repository of the fleet management ignored: name or link is not valid');
            return;
        }
        const repos = await this.getForeignObjectAsync('system.repositories');
        const config = await this.getForeignObjectAsync('system.config');
        if (!repos || !config) {
            return;
        }
        const plan = planVendorRepo(repos.native?.repositories, config.common?.activeRepo, source, own);
        if (plan.repositories || plan.activeRepo) {
            const now = Date.now();
            this.vendorRepoWrites = this.vendorRepoWrites.filter(ts => now - ts < 3_600_000);
            if (this.vendorRepoWrites.length >= VENDOR_REPO_WRITES) {
                this.log.warn(
                    `Vendor repository: something else changes the repositories again and again, the agent leaves them for now`,
                );
                return;
            }
            this.vendorRepoWrites.push(now);
        }
        // first the note of the own row: a row without it would stay for ever after the source is switched off
        if (source && plan.own !== own) {
            await this.keepVendorRepo(plan.own);
        }
        if (plan.repositories) {
            repos.native.repositories = plan.repositories as typeof repos.native.repositories;
            await this.setForeignObjectAsync('system.repositories', repos);
        }
        if (plan.activeRepo) {
            config.common.activeRepo = plan.activeRepo;
            await this.setForeignObjectAsync('system.config', config);
        }
        if (!source) {
            await this.keepVendorRepo(null);
            this.log.info(
                `Repository ${own} removed (fleet management), active: ${plan.activeRepo?.join(', ') ?? 'as before'}`,
            );
            return;
        }
        if (plan.repositories || plan.activeRepo) {
            this.log.info(
                `Repository ${plan.name} (${source.link}) set as first row and with priority (fleet management)`,
            );
        }
        if (plan.load && plan.name) {
            // not awaited: js-controller answers after the download, and the next check must not wait for that
            void this.loadVendorRepo(plan.name);
        }
    }

    /**
     * js-controller downloads what it has not loaded yet; the change of system.repositories brings the content in here
     *
     * @param name the row, for the log
     */
    private async loadVendorRepo(name: string): Promise<void> {
        if (!this.host) {
            return;
        }
        const answer = await this.sendHost(this.host, 'getRepository', { update: false }, REPO_TIMEOUT);
        if (answer === undefined && !this.unloading) {
            this.log.warn(`Repository ${name}: js-controller did not answer, it loads it with the next update`);
        }
    }

    private async keepVendorRepo(name: string | null): Promise<void> {
        if (name) {
            this.persisted.vendorRepo = name;
        } else {
            delete this.persisted.vendorRepo;
        }
        await this.savePersisted();
    }

    private async inventory(withHosts = true): Promise<Inventory> {
        const inv = await collectInventory(this, {
            agentVersion: this.version || '',
            dataDir: this.dataDir,
            lastBackup: this.persisted.lastBackup,
            nodeModules: join(utils.controllerDir, '..'),
        });
        inv.uuid = this.uuid;
        const comment = normalizeComment(this.config.comment);
        if (comment) {
            inv.comment = comment;
        }
        // also tells the server that this agent can open a tunnel at all
        inv.remoteAccess = this.allowedAccess();
        inv.accessTargets = {
            admin: describeTargets(await findTargets(this, 'admin')),
            vis: describeTargets(await findTargets(this, 'vis')),
            web: describeWebDevices(webDevices(this.config.webDevices).devices),
        };
        // the remote access opens a project of vis-2 directly
        if (inv.accessTargets.vis?.length) {
            inv.visProjects = await visProjects(this);
        }
        if (inv.remoteAccess.includes('console')) {
            inv.consoleUser = consoleUser();
        }
        if (this.monitor) {
            inv.monitors = this.monitor.status();
        }
        if (inv.remoteAccess.includes('knx')) {
            const gateway = await this.knxGateway();
            inv.knx = { gateway: gateway ? gatewayText(gateway) : null, transport: this.config.knxTransport || 'auto' };
        }
        if (inv.remoteAccess.includes('lan') || inv.remoteAccess.includes('knx')) {
            inv.lan = lanInfo(this.config);
        }
        inv.commands = [
            ...supportedCommands(inv.software.jsController),
            'hosts',
            'repoUpdate',
            'visProjects',
            'backup',
            'config',
            ...(this.canRestore ? (['restore'] as const) : []),
        ];
        if (withHosts) {
            try {
                inv.hosts = await this.collectOtherHosts();
            } catch (e) {
                this.log.warn(`Other hosts of the system not readable: ${e.message}`);
                inv.hosts = [...this.knownHosts.values()];
            }
        }
        const ai = aiAccess(this.config, process.versions.node);
        if (ai) {
            inv.ai = ai;
        }
        const names = new Set([
            ...Object.keys(inv.software.adapters),
            ...(inv.hosts ?? []).flatMap(h => Object.keys(h.adapters ?? {})),
        ]);
        const repo = repoInfo(this.repos, [...names]);
        if (repo) {
            inv.repo = repo;
        }
        inv.telemetry = telemetryInfo({
            own: this.ownValues,
            position: this.positionAllowed(),
            signal: !!this.config.signalStateId,
            applied: this.telemetry?.applied ?? null,
        });
        if (inv.commands.includes('osUpgrade')) {
            const updates = osUpdatesFrom(
                await this.getForeignStateAsync(`system.host.${this.host}.osPackageUpdates`),
                existsSync(REBOOT_REQUIRED),
            );
            if (updates) {
                inv.osUpdates = updates;
            }
        }
        return inv;
    }

    /** The other hosts of the system, see collectHosts */
    private async collectOtherHosts(): Promise<HostInventory[]> {
        const instances = async (): Promise<ioBroker.InstanceObject[]> =>
            (
                await this.getObjectViewAsync('system', 'instance', {
                    startkey: 'system.adapter.',
                    endkey: 'system.adapter.香',
                })
            ).rows
                .map(r => r.value as ioBroker.InstanceObject | undefined)
                .filter((o): o is ioBroker.InstanceObject => !!o);
        return collectHosts(
            {
                own: this.host || '',
                hostObjects: async () =>
                    (
                        await this.getObjectViewAsync('system', 'host', {
                            startkey: 'system.host.',
                            endkey: 'system.host.香',
                        })
                    ).rows
                        .map(r => r.value)
                        .filter((o): o is ioBroker.HostObject => !!o),
                alive: host => this.hostAlive(host),
                send: (host, command, message, timeoutMs) => this.sendHost(host, command, message, timeoutMs),
                instances,
                describe: obj =>
                    describeInstance(
                        obj,
                        id => this.getForeignStateAsync(id),
                        () => this.webInstances(),
                    ),
                installedFrom: async () => {
                    const rows = await this.getObjectViewAsync('system', 'adapter', {
                        startkey: 'system.adapter.',
                        endkey: 'system.adapter.香',
                    });
                    return Object.fromEntries(
                        rows.rows
                            .filter(r => r.value?.common?.name)
                            .map(r => [r.value.common.name, r.value.common.installedFrom]),
                    );
                },
                osUpdates: async host =>
                    osUpdatesFrom(await this.getForeignStateAsync(`system.host.${host}.osPackageUpdates`), false),
            },
            this.knownHosts,
        );
    }

    /** Watches the states of the rules in the table "Überwachung" */
    private async startMonitor(): Promise<void> {
        const rules = validRules(this.config.monitors);
        if (!rules.length) {
            return;
        }
        const monitor = new Monitor(rules);
        for (const id of monitor.stateIds()) {
            try {
                monitor.setUnit(id, (await this.getForeignObjectAsync(id))?.common?.unit);
                monitor.update(id, await this.getForeignStateAsync(id));
                await this.subscribeForeignStatesAsync(id);
            } catch (e) {
                this.log.warn(`Monitoring: ${id} not readable: ${e.message}`);
            }
        }
        this.monitor = monitor;
        this.log.info(
            `Monitoring ${rules.length} ${rules.length === 1 ? 'rule' : 'rules'} on ${monitor.stateIds().length} states`,
        );
        // the delays and "no update for n minutes" run out without any new value
        this.intervals.push(this.setInterval(() => this.checkMonitor(), 10_000));
        this.checkMonitor();
    }

    /** An alert that starts or stops goes to the fleet management right away, not with the next inventory */
    private checkMonitor(): void {
        const changed = this.monitor?.evaluate() ?? [];
        for (const m of changed) {
            const text = `Monitoring: ${monitorText(m)}`;
            if (m.alert || m.missing) {
                this.log.warn(text);
            } else {
                this.log.info(text);
            }
        }
        if (changed.length && !this.monitorSendTimer) {
            // several rules on one state flip together: one inventory for all
            this.monitorSendTimer = this.setTimeout(() => {
                this.monitorSendTimer = undefined;
                void this.sendInventory(false);
            }, 2_000);
        }
    }

    private async sendInventory(full: boolean): Promise<void> {
        if (!this.transport?.connected) {
            return;
        }
        const inv = await this.inventory();
        // the packages of Debian: only in the inventory that goes out (read again only after a change)
        const dpkg = await readDpkgInfo().catch(() => null);
        if (dpkg) {
            inv.dpkg = dpkg;
        }
        const flat = flatten(inv);
        if (full || !this.lastFlat) {
            this.seq++;
            await this.transport.publish('inventory', {
                v: PROTOCOL_VERSION,
                ts: Date.now(),
                seq: this.seq,
                type: 'full',
                data: inv,
            });
        } else {
            const { set, unset } = diffFlat(this.lastFlat, flat);
            if (!Object.keys(set).length && !unset.length) {
                return;
            }
            this.seq++;
            await this.transport.publish('inventory', {
                v: PROTOCOL_VERSION,
                ts: Date.now(),
                seq: this.seq,
                type: 'diff',
                baseSeq: this.seq - 1,
                set,
                unset,
            });
        }
        this.lastFlat = flat;
    }

    // ------------------------------------------------------------------ state messages, measuring and sending

    /** The heartbeat: a state message with the samples that are due (lib/telemetry), also on connect */
    private async heartbeat(): Promise<void> {
        await this.telemetry?.send();
    }

    /** Measures and sends as the desired state says (DesiredMessage.telemetry); without it, as before */
    private async startTelemetry(): Promise<void> {
        this.ownValues = ownValueSettings(this.config.ownValues);
        const listed = Array.isArray(this.config.ownValues)
            ? (this.config.ownValues as { stateId?: unknown }[]).filter(
                  r => typeof r?.stateId === 'string' && r.stateId.trim(),
              ).length
            : 0;
        if (listed > this.ownValues.length) {
            this.log.warn(`Own values: only the first ${this.ownValues.length} of ${listed} are measured`);
        }
        await this.traffic.start();
        this.telemetry = new Telemetry({
            file: join(this.dataDir, 'samples.jsonl'),
            timers: this,
            log: this.log,
            heartbeatMs: (this.config.heartbeatMinutes || 60) * 60_000,
            measure: group => this.measure(group),
            fields: () => sampleFields({ own: this.ownValues, position: this.positionAllowed() }),
            publish: (samples, part) => this.publishState(samples, part),
        });
        await this.telemetry.start(this.telemetrySettings());
        this.logTelemetry();
    }

    /** The settings of the fleet management for measuring and sending; null: none */
    private telemetrySettings(): TelemetrySettings | null {
        return normalizeTelemetry(this.desired?.telemetry);
    }

    /** Keepalive of MQTT: as the fleet management sets it, else of the instance */
    private keepalive(): number {
        return this.telemetrySettings()?.keepalive ?? (this.config.keepaliveSeconds || 300);
    }

    /** A new desired state: other settings restart the timers (and the inventory says so); the keepalive follows */
    private applyTelemetry(): void {
        if (this.telemetry?.apply(this.telemetrySettings())) {
            this.cpuMarks.sample = null;
            this.errorsSinceSample = 0;
            this.logTelemetry();
            void this.sendInventory(false);
        }
        this.transport?.setKeepalive(this.keepalive());
    }

    private logTelemetry(): void {
        const s = this.telemetry?.applied;
        if (!s) {
            this.log.info(
                `Heartbeat every ${this.config.heartbeatMinutes || 60} min (no settings of the fleet management)`,
            );
            return;
        }
        const groups = Object.entries(s.sample)
            .filter(([, seconds]) => seconds > 0)
            .map(([group, seconds]) => `${group} ${seconds} s`);
        this.log.info(
            `Link ${s.link}: measuring ${groups.join(', ') || 'nothing'}, sending every ${s.send} s, keepalive ${s.keepalive} s${s.minDistance ? `, new position after ${s.minDistance} m` : ''}${this.ownValues.length ? `, ${this.ownValues.length} own values` : ''}`,
        );
    }

    /**
     * One state message: the values of now, the samples (lib/telemetry) and the bytes since the previous one. The
     * error count and the bytes start again only once it went out.
     *
     * @param samples samples that are due
     * @param part 0 for the first message of a sending; the values of now are measured once for all of them
     * @returns true once the broker has it
     */
    private async publishState(samples: SampleBatch | undefined, part: number): Promise<boolean> {
        if (!this.transport?.connected) {
            return false;
        }
        if (part === 0 || !this.stateNow) {
            this.stateNow = this.stateValues();
        }
        const now = await this.stateNow;
        const errors = this.errorsSinceHeartbeat;
        const traffic = await this.traffic.reading();
        const msg: StateMessage = {
            ...now,
            ts: Date.now(),
            logErrors: errors,
            traffic: traffic.count,
            ...(samples ? { samples } : {}),
        };
        if (!(await this.transport.publish('state', msg))) {
            return false;
        }
        this.errorsSinceHeartbeat = Math.max(0, this.errorsSinceHeartbeat - errors);
        this.traffic.commit(traffic);
        return true;
    }

    /** The values of now for the state message, as in the heartbeat before 0.12.0 */
    private async stateValues(): Promise<StateMessage> {
        const disk = await diskInfo(this.dataDir);
        return {
            v: PROTOCOL_VERSION,
            ts: Date.now(),
            online: true,
            agentVersion: this.version,
            uptime: Math.round(os.uptime()),
            load: Math.round(os.loadavg()[0] * 100) / 100,
            cpu: (await this.cpuSince('heartbeat')) ?? undefined,
            memFree: os.freemem(),
            diskFree: disk?.free,
            temperature: (await cpuTemperature()) ?? undefined,
            jobState: this.jobs?.job?.state,
            signal: this.config.signalStateId ? await this.signal() : null,
            position: await this.position(),
            sdWrites: await sdWrites(),
            offline: this.offline?.report() ?? undefined,
        };
    }

    /**
     * Measures a group for the samples (SAMPLE_FIELDS)
     *
     * @param group the group
     * @returns null if it is not measured here: position not allowed, no state for the signal, no own values
     */
    private async measure(group: SampleGroup): Promise<Record<string, number | null> | null> {
        switch (group) {
            case 'system': {
                const logErrors = this.errorsSinceSample;
                this.errorsSinceSample = 0;
                return {
                    uptime: Math.round(os.uptime()),
                    load: os.loadavg()[0],
                    cpu: await this.cpuSince('sample'),
                    memFree: os.freemem(),
                    logErrors,
                };
            }
            case 'disk':
                return { diskFree: (await diskInfo(this.dataDir))?.free ?? null, sdWrites: await sdWrites() };
            case 'temperature':
                return { temperature: await cpuTemperature() };
            case 'position': {
                const p = await this.position();
                return p === undefined ? null : { lat: p?.lat ?? null, lon: p?.lon ?? null };
            }
            case 'signal':
                return this.config.signalStateId ? { signal: await this.signal() } : null;
            case 'own':
                return this.ownValues.length
                    ? await readOwnValues(this.ownValues, id => this.getForeignStateAsync(id))
                    : null;
        }
        return null;
    }

    /** The value of the state with the signal quality, if it is a number */
    private async signal(): Promise<number | null> {
        const s = await this.getForeignStateAsync(this.config.signalStateId);
        return typeof s?.val === 'number' ? s.val : null;
    }

    /** The owner allows the position (tab Position) */
    private positionAllowed(): boolean {
        return this.config.positionSource === 'system' || this.config.positionSource === 'states';
    }

    /**
     * Where this system is, if the owner allows it (tab Position). undefined: not allowed, the fleet management
     * forgets the position; null: allowed, but no valid value right now (a GPS without fix)
     */
    private async position(): Promise<GeoPosition | null | undefined> {
        const source = this.config.positionSource;
        if (!this.positionAllowed()) {
            return undefined;
        }
        let position: GeoPosition | null = null;
        let what = '';
        try {
            if (source === 'system') {
                what = 'latitude and longitude in the system settings';
                const c = (await this.getForeignObjectAsync('system.config'))?.common as
                    { latitude?: unknown; longitude?: unknown } | undefined;
                position = makePosition(degrees(c?.latitude), degrees(c?.longitude), 'system');
            } else if (this.config.positionLatId) {
                const a = await this.getForeignStateAsync(this.config.positionLatId);
                if (this.config.positionLonId) {
                    what = `${this.config.positionLatId} and ${this.config.positionLonId}`;
                    const b = await this.getForeignStateAsync(this.config.positionLonId);
                    position = makePosition(
                        degrees(a?.val),
                        degrees(b?.val),
                        'state',
                        Math.max(a?.ts ?? 0, b?.ts ?? 0),
                    );
                } else {
                    what = this.config.positionLatId;
                    const both = combined(a?.val);
                    position = both && makePosition(both.lat, both.lon, 'state', a?.ts);
                }
            }
        } catch (e) {
            this.log.debug(`Position: ${(e as Error).message}`);
        }
        // once until it works again: a GPS without fix should not fill the log every hour
        if (!position && !this.positionWarned) {
            this.positionWarned = true;
            this.log.info(
                `Position for the fleet management: no valid value in ${what || 'the states'} (tab Position)`,
            );
        } else if (position) {
            this.positionWarned = false;
        }
        return position;
    }

    /**
     * Use of the CPU since the previous heartbeat, or since the previous sample of the group system; at the first
     * one, or right after one, over a second
     */
    private async cpuSince(which: 'heartbeat' | 'sample'): Promise<number | null> {
        let from = this.cpuMarks[which];
        if (!from || Date.now() - from.ts < 10_000) {
            from = cpuTimes();
            await new Promise(r => setTimeout(r, 1000));
        }
        const to = cpuTimes();
        this.cpuMarks[which] = to;
        return cpuPercent(from, to);
    }

    private onLog(msg: ioBroker.LogMessage): void {
        if (msg.severity !== 'error' || msg.from?.startsWith(`${this.namespace}`)) {
            return;
        }
        this.errorsSinceHeartbeat++;
        this.errorsSinceSample++;
        this.errorLog.push({ ts: Date.now(), from: msg.from, message: String(msg.message) });
        if (this.errorLog.length > 500) {
            this.errorLog.splice(0, this.errorLog.length - 500);
        }
    }

    /**
     * Enabled instances with a process of their own on this host and whether they run
     *
     * @param adapter only of this adapter; missing: all
     */
    private async instancesOf(adapter?: string): Promise<{ id: string; alive: boolean }[]> {
        const prefix = adapter ? `system.adapter.${adapter}.` : 'system.adapter.';
        const res = await this.getObjectViewAsync('system', 'instance', {
            startkey: prefix,
            endkey: `${prefix}香`,
        });
        const list: { id: string; alive: boolean }[] = [];
        for (const row of res.rows) {
            const obj = row.value;
            if (!obj?.common.enabled || obj.common.host !== this.host) {
                continue;
            }
            // scheduled instances are not running permanently, and for files for web nothing runs at all
            if (obj.common.mode !== 'daemon' || onlyWww(obj)) {
                continue;
            }
            const alive = await instanceRunning(
                obj,
                id => this.getForeignStateAsync(id),
                () => this.webInstances(),
            );
            list.push({ id: obj._id.replace('system.adapter.', ''), alive });
        }
        return list;
    }

    /** Enabled web instances, e.g. ["web.0"], for web extensions that run in every one of them */
    private async webInstances(): Promise<string[]> {
        const res = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.web.',
            endkey: 'system.adapter.web.香',
        });
        return res.rows.filter(r => r.value?.common.enabled).map(r => r.id.replace('system.adapter.', ''));
    }

    // ------------------------------------------------------------------ reconciliation

    private async report(
        state: JobState,
        detail: string,
        steps?: JobFile['steps'],
        wantsBackup = false,
        offline?: string,
    ): Promise<void> {
        const d = this.desired;
        if (!d?.profile) {
            return;
        }
        const msg: ResultMessage = {
            v: PROTOCOL_VERSION,
            ts: Date.now(),
            profileId: d.profile.id,
            profileHash: d.profile.hash,
            retry: d.retry,
            state,
            detail,
            steps,
            ...(wantsBackup ? { wantsBackup: true } : {}),
            ...(offline ? { offline } : {}),
        };
        this.persisted.lastResult = msg;
        await this.savePersisted();
        await this.setState('job.state', state, true);
        await this.setState('job.detail', detail, true);
        await this.transport?.publish('result', msg);
    }

    private async reportJob(job: JobFile): Promise<void> {
        const msg: ResultMessage = {
            v: PROTOCOL_VERSION,
            ts: Date.now(),
            profileId: job.profileId,
            profileHash: job.profileHash,
            retry: job.retry,
            state: job.state,
            detail: job.detail,
            steps: job.steps,
            ...(job.offline ? { offline: job.offline.id } : {}),
        };
        this.persisted.lastResult = msg;
        await this.savePersisted();
        await this.setState('job.state', job.state, true);
        await this.setState('job.detail', job.detail, true);
        await this.setState('job.steps', JSON.stringify(job.steps), true);
        await this.transport?.publish('result', msg);
    }

    private async onJobFinished(job: JobFile, result: 'done' | 'blocked' | 'waiting'): Promise<void> {
        if (result !== 'waiting') {
            this.persisted.results[job.key] = result;
        }
        const backup = job.steps.find(s => s.action === 'backup' && s.status === 'ok');
        if (backup?.detail) {
            await this.keepOwnBackup(backupPath(backup.detail), backup.ts || Date.now());
        }
        await this.savePersisted();
        this.log.info(`Job ${job.profileName}: ${result} (${job.detail})`);
        if (result !== 'waiting' && job.osReboot) {
            await this.rebootAfterOs(job);
        }
        if (job.offline) {
            // the notification comes with the status of the stick (done or failed)
            await this.offline?.jobFinished(job.offline.id, result, job.detail);
        } else if (result === 'done') {
            await this.notify('updated', `Das System wurde auf den Stand ${job.profileName} gebracht.`);
        }
        await this.sendInventory(false);
        await this.updateInfoStates();
        // the desired state may have changed while the job was running
        this.timeouts.push(this.setTimeout(() => void this.reconcile(), 1000));
    }

    /**
     * Notes a backup made before a job and deletes the own ones beyond OWN_BACKUPS_KEEP: without that, every update
     * left another archive on the card. BackItUp and backups made by hand stay untouched.
     */
    private async keepOwnBackup(file: string, ts: number): Promise<void> {
        let size = 0;
        try {
            size = (await stat(file)).size;
        } catch {
            // gone already
        }
        // before 0.5.0 only the last one was noted (with its size in the text): it counts as the first own one
        const earlier =
            this.persisted.ownBackups ??
            (this.persisted.lastBackup?.file ? [backupPath(this.persisted.lastBackup.file)] : []);
        const { keep, remove } = pruneOwnBackups(earlier, file);
        for (const old of remove) {
            try {
                await rm(old, { force: true });
                this.log.info(`Deleted own backup ${old} (keeping the last ${OWN_BACKUPS_KEEP})`);
            } catch (e) {
                this.log.warn(`Cannot delete own backup ${old}: ${e.message}`);
            }
        }
        this.persisted.ownBackups = keep;
        this.persisted.lastBackup = { ts, file, size };
    }

    /** Converges on the desired state if possible. Never runs two jobs at once, nor one during the fleet backup. */
    private async reconcile(): Promise<void> {
        if (
            this.reconciling ||
            this.unloading ||
            !this.jobs ||
            this.jobs.isActive() ||
            this.adapterWaiting ||
            this.backupRunning ||
            this.restoring ||
            // the packages of a USB stick are being copied, or about to be: the job waits for them instead of going
            // to the internet
            this.offline?.copying ||
            this.offline?.waitsFor(this.desired)
        ) {
            return;
        }
        this.reconciling = true;
        try {
            await this.reconcileInner();
        } catch (e) {
            this.log.error(`Reconcile: ${e.stack || e.message}`);
        } finally {
            this.reconciling = false;
        }
    }

    private async reconcileInner(): Promise<void> {
        const d = this.desired;
        if (!d?.profile) {
            return;
        }
        // the copy of a USB stick with this profile: the packages come from there (offline update)
        const copy = this.offline?.sourceFor(d) ?? null;
        const inv = await this.inventory(false);
        const installed = installedVersions(inv);
        const key = `${d.profile.hash}:${d.retry}`;
        // a package with the version number of what is installed: once per job, never in a loop
        const from =
            this.persisted.results[key] === 'done'
                ? undefined
                : Object.fromEntries(Object.entries(inv.software.adapters).map(([n, a]) => [n, a.installedFrom]));
        const stick = copy ? await this.stickPlanOptions(d, copy, inv) : null;
        const plan = computePlan(d, installed, this.name, from, process.version, stick?.opts);
        await this.setState('info.onTarget', plan.length === 0, true);
        if (copy) {
            const refusal = this.stickRefusal(d, installed);
            if (refusal) {
                await this.offline!.refused(copy, refusal);
            } else if (!plan.length) {
                await this.offline!.nothingToDo(copy);
            } else if (this.persisted.results[key] === 'blocked' && this.persisted.lastResult?.offline === copy.id) {
                // the job of this stick ended blocked while the agent was gone (before the stick heard it): not again
                await this.offline!.jobFinished(copy.id, 'blocked', this.persisted.lastResult.detail ?? '');
                return;
            } else if (this.persisted.results[key] === 'blocked') {
                // blocked before without the stick (e.g. npm not reachable): the stick is one new attempt; its own
                // outcome is kept per folder (OfflineManager), so it does not loop
                delete this.persisted.results[key];
                await this.savePersisted();
                this.log.info(`Job ${d.profile.name} was blocked; the USB stick ${copy.id} tries it again`);
            }
        }

        if (d.mode === 'self') {
            // self-managed: no automatic rollout, only a hint about the new state
            if (plan.length && !this.persisted.notified[`update:${d.profile.hash}`]) {
                this.persisted.notified[`update:${d.profile.hash}`] = Date.now();
                await this.savePersisted();
                await this.notify(
                    'updateAvailable',
                    `Neuer Softwarestand ${d.profile.name} verfügbar (${plan.length} Änderungen). Die Anlage ist eigenverantwortlich und wird nicht automatisch aktualisiert.`,
                );
            }
            return;
        }
        const foreign = foreignAdapters(d, installed);
        if (foreign.length) {
            // own installations: do not touch anything; the server switches the mode and informs the dealer
            const key = `foreign:${foreign.join(',')}`;
            if (!this.persisted.notified[key]) {
                this.persisted.notified[key] = Date.now();
                await this.savePersisted();
                await this.notify(
                    'modeChanged',
                    `Selbst installierte Adapter erkannt (${foreign.join(', ')}). Die Anlage erhält keine automatischen Updates mehr, bis sie in den verwalteten Modus zurückgeführt wird.`,
                );
            }
            await this.setState('info.status', `Eigeninstallation erkannt: ${foreign.join(', ')}`, true);
            return;
        }
        if (this.persisted.results[key] === 'blocked') {
            return;
        }
        if (!plan.length) {
            if (this.persisted.results[key] !== 'done') {
                this.persisted.results[key] = 'done';
                await this.report('done', 'Bereits auf Sollstand');
            }
            return;
        }
        // drift after an earlier success (e.g. manual change): converge again
        delete this.persisted.results[key];
        const nodeTarget = plan.find(s => s.action === 'node')?.to ?? undefined;
        // before Node.js a fleet backup of right now, if the fleet backup is on; not from a stick: no internet for it
        const change =
            nodeTarget && d.fleetBackup && !copy
                ? changeBackup(Date.now(), {
                      okAt: this.persisted.fleetBackupOk,
                      askedAt: this.persisted.changeBackupAsked,
                      failed: this.persisted.fleetBackupFailed,
                  })
                : undefined;

        const pf = await preflight({
            now: new Date(),
            halted: !!this.control?.halt,
            haltReason: this.control?.reason,
            window: {
                start: this.config.windowStart || '02:00',
                end: this.config.windowEnd || '05:00',
                // plugging in the stick is the deliberate act of a person on site
                ignore: !!this.config.ignoreWindow || !!copy,
            },
            conditions: (this.config.conditions || []).filter(c => c?.stateId),
            readState: async id => (await this.getForeignStateAsync(id))?.val ?? undefined,
            diskPath: this.dataDir,
            minFreeMb: this.config.minFreeMb || 1024,
            dependencyErrors: checkDependencies(d, installed, {
                jsController: stick?.opts.controller?.to ?? inv.software.jsController,
                node: process.version,
                nodeMajor: nodeTarget ? Number(nodeTarget) : undefined,
            }),
            nodeErrors: nodeTarget
                ? { target: nodeTarget, errors: await this.nodeErrors(nodeTarget, inv, plan, change, !!copy) }
                : undefined,
        });
        if (!pf.ok) {
            if (pf.kind === 'block') {
                this.persisted.results[key] = 'blocked';
                await this.report('blocked', pf.reason, plan, false, copy?.id);
                if (copy) {
                    await this.offline!.refused(copy, pf.reason);
                }
            } else {
                if (pf.reason !== this.lastWaitReason) {
                    this.lastWaitReason = pf.reason;
                    await this.report('waiting', pf.reason, plan, false, copy?.id);
                }
                if (copy) {
                    await this.offline!.waiting(copy, pf.reason);
                }
            }
            return;
        }
        if (change?.step === 'ask' || change?.step === 'wait') {
            const reason = `Wartet auf die Sicherung vor dem Eingriff (Node.js ${nodeTarget})`;
            if (change.step === 'ask') {
                this.persisted.changeBackupAsked = Date.now();
                await this.savePersisted();
                this.log.info(
                    `Job ${d.profile.name}: asks for a fleet backup before the update of Node.js to ${nodeTarget}`,
                );
                this.lastWaitReason = reason;
                await this.report('waiting', reason, plan, true);
            } else if (reason !== this.lastWaitReason) {
                this.lastWaitReason = reason;
                await this.report('waiting', reason, plan);
            }
            return;
        }
        if (change?.step === 'without') {
            this.log.warn(
                `Job ${d.profile.name}: no fleet backup right before Node.js (${change.why}); a recent backup outside the device counts`,
            );
        }
        // packages of the server for single assets: loaded before anything changes
        const files: Record<string, string> = {};
        for (const [adapter, tarball] of Object.entries(packagesOf(d, plan))) {
            try {
                files[adapter] = await this.serverPackage(tarball, copy);
            } catch (e) {
                const reason = `Paket für ${adapter} nicht ladbar: ${e.message}`;
                this.log.warn(reason);
                if (reason !== this.lastWaitReason) {
                    this.lastWaitReason = reason;
                    await this.report('waiting', reason, plan, false, copy?.id);
                }
                if (copy) {
                    await this.offline!.refused(copy, reason);
                }
                return;
            }
        }
        this.lastWaitReason = '';
        const note = stick?.notes.join('; ') || undefined;
        this.log.info(
            `Starting job for ${d.profile.name}${copy ? ` from the USB stick ${copy.id}` : ''}: ${plan.map(s => `${s.action} ${s.adapter ?? s.to}`).join(', ')}${note ? ` (${note})` : ''}`,
        );
        await this.report(
            'preflight',
            `${plan.length} Schritte geplant, Vorprüfung bestanden${copy ? ', Pakete vom USB-Stick' : ''}${note ? `; ${note}` : ''}`,
            plan,
            false,
            copy?.id,
        );
        const os = plan.some(s => s.action === 'os') ? copy?.entry.os : undefined;
        await this.jobs!.start(d, plan, this.config.backupBeforeUpdate !== false, files, {
            offline: copy ? { id: copy.id, dir: copy.dir } : undefined,
            note,
            os: os ? { dir: os.dir, reboot: os.reboot } : undefined,
        });
        if (copy) {
            await this.offline!.jobStarted(copy);
        }
    }

    /**
     * A package of the server (ProfileAdapter.tarball) on this device: from the copy of a stick, else loaded from the
     * server. It stays in packages/: npm notes the file in the package.json of ioBroker.
     *
     * @param tarball the package
     * @param copy the copy of a USB stick, if the job runs from it
     */
    private async serverPackage(tarball: Tarball, copy: OfflineCopy | null): Promise<string> {
        const dir = join(this.dataDir, 'packages');
        if (copy && /^[0-9a-f]{64}$/.test(tarball.sha256)) {
            const target = packageFile(dir, tarball.sha256);
            if (!existsSync(target)) {
                await mkdir(dir, { recursive: true });
                await copyFile(join(copy.dir, 'packages', `${tarball.sha256}.tgz`), target);
            }
        }
        // checks the SHA-256 of a file that is there; loads it from the server only if it is not
        return ensurePackage(dir, tarball, {
            serverUrls: [this.config.enrollUrl, this.creds?.mqttUrl || ''],
            ca: trustedCas(this.creds?.ca || ''),
            agents: this.traffic.agents,
        });
    }

    /**
     * Why a job for this desired state does not run at all from a stick (not managed, own installations); null if it
     * may. A result blocked before does not count: the stick is a new attempt (reconcileInner).
     *
     * @param d the desired state
     * @param installed installed versions
     */
    private stickRefusal(d: DesiredMessage, installed: Record<string, string>): string | null {
        if (d.mode !== 'managed') {
            return `Die Anlage ist nicht verwaltet (Modus ${d.mode}): kein Update vom Stick`;
        }
        const foreign = foreignAdapters(d, installed);
        if (foreign.length) {
            return `Eigeninstallation erkannt (${foreign.join(', ')}): kein Update vom Stick`;
        }
        return null;
    }

    /**
     * What a job from the copy of a stick does besides the adapters: the updates of the operating system, Node.js if the
     * stick has its package, js-controller to the version of the stick on a system with one host; and what it leaves as
     * it is, for the result
     *
     * @param d the desired state
     * @param copy the copy (or what the stick offers before the copy)
     * @param copy.node packages of Node.js for this architecture
     * @param copy.jsController OfflineManifest.jsController
     * @param copy.entry the entry of this asset
     * @param inv the inventory
     */
    private async stickPlanOptions(
        d: DesiredMessage,
        copy: Pick<OfflineCopy, 'node' | 'jsController' | 'entry'>,
        inv: Inventory,
    ): Promise<{ opts: PlanOptions; notes: string[] }> {
        const notes: string[] = [];
        const opts: PlanOptions = { nodeAvailable: major => !!nodeDebFor(copy.node, major) };
        const node = nodeStep(d.profile?.node, process.version);
        if (node && !opts.nodeAvailable!(node.to!)) {
            notes.push(
                `Node.js bleibt ${process.version}: kein Paket für Node.js ${node.to} (${(await this.arch()) ?? 'diese Architektur'}) auf dem Stick`,
            );
        }
        const installedController =
            packageVersion(join(utils.controllerDir, '..'), 'js-controller') || inv.software.jsController;
        if (controllerStep(installedController, copy.jsController)) {
            const plan = controllerPlan({
                target: copy.jsController,
                installed: installedController,
                otherHosts: await this.otherHostCount(),
                packages: copy.entry.packages,
                blockers: controllerBlockers(await nodeFacts(false)),
            });
            if (plan.controller) {
                opts.controller = plan.controller;
            }
            if (plan.note) {
                notes.push(plan.note);
            }
        }
        if (copy.entry.os?.packages.length) {
            const dpkg = await readDpkgInfo().catch(() => null);
            const facts = await nodeFacts(false);
            const plan = osPlan({
                packages: copy.entry.os.packages,
                installed: dpkg?.packages ?? null,
                blockers: osBlockers({
                    platform: process.platform,
                    dpkg: !!dpkg,
                    systemd: existsSync('/run/systemd/system'),
                    sudo: facts.sudo,
                }),
            });
            if (plan.os) {
                opts.os = plan.os;
            }
            if (plan.note) {
                notes.push(plan.note);
            }
        }
        return { opts, notes };
    }

    /**
     * The step os asks for a restart and the stick allows it: the system restarts in a minute, after the result went
     * out; os-reboot.json tells the agent after the restart what it did
     *
     * @param job the finished job
     */
    private async rebootAfterOs(job: JobFile): Promise<void> {
        const file = join(this.dataDir, OS_REBOOT);
        const marker: OsReboot = { ts: Date.now(), kernel: os.release(), id: job.offline?.id ?? '' };
        await writeJsonAtomic(file, marker);
        const r = await runCommand(
            ...asRoot([
                'systemd-run',
                '--on-active=60',
                `--unit=bee-reboot-${Date.now()}`,
                '--collect',
                '--quiet',
                '/bin/systemctl',
                'reboot',
            ]),
        );
        if (!r.ok) {
            await rm(file, { force: true });
            this.log.warn(`Restart after the update of the operating system not possible: ${r.err || r.out}`);
            await this.notify(
                'offline',
                `Das Betriebssystem braucht nach dem Update einen Neustart, der Agent kann ihn nicht auslösen: ${r.err || r.out || 'systemd-run fehlgeschlagen'}`,
            );
            return;
        }
        this.log.warn('The operating system restarts in one minute for its update (fleet management)');
        await this.notify(
            'offline',
            'Das System startet in einer Minute neu, um das Update des Betriebssystems abzuschließen.',
        );
    }

    /** After the restart for the update of the operating system: the log and a notification say so */
    private async afterOsReboot(): Promise<void> {
        const file = join(this.dataDir, OS_REBOOT);
        const marker = await readJson<OsReboot>(file);
        if (!marker) {
            return;
        }
        const bootedAt = Date.now() - os.uptime() * 1000;
        if (bootedAt < marker.ts) {
            // not restarted yet (the instance restarted within the minute); after 10 minutes it will not come any more
            if (Date.now() - marker.ts > 600_000) {
                await rm(file, { force: true });
                this.log.warn('The restart after the update of the operating system did not happen');
            }
            return;
        }
        await rm(file, { force: true });
        const text = rebootText(marker.kernel, os.release());
        this.log.info(`${text}${marker.id ? ` (USB stick ${marker.id})` : ''}`);
        await this.notify('offline', `${text}.`);
    }

    /** The other hosts of the system (host objects): js-controller from a stick only with one host */
    private async otherHostCount(): Promise<number> {
        const rows = await this.getObjectViewAsync('system', 'host', {
            startkey: 'system.host.',
            endkey: 'system.host.香',
        });
        return rows.rows.filter(r => r.id !== `system.host.${this.host}`).length;
    }

    /** dpkg --print-architecture, once */
    private arch(): Promise<string | null> {
        this.dpkgArch ??=
            process.platform === 'linux'
                ? runCommand('dpkg', ['--print-architecture']).then(r => (r.ok && r.out ? r.out : null))
                : Promise.resolve(null);
        return this.dpkgArch;
    }

    /**
     * Whether a job would run for the desired state of a stick, with what the stick offers (OfflineManager)
     *
     * @param d the desired state
     * @param offer what the stick has besides the adapters
     */
    private async stickCheck(
        d: DesiredMessage,
        offer: Pick<OfflineCopy, 'node' | 'jsController' | 'entry'>,
    ): Promise<OfflineCheck> {
        if (!d.profile) {
            return { job: false };
        }
        const inv = await this.inventory(false);
        const installed = installedVersions(inv);
        const blocked = this.stickRefusal(d, installed);
        if (blocked) {
            return { job: false, blocked };
        }
        const stick = await this.stickPlanOptions(d, offer, inv);
        return { job: computePlan(d, installed, this.name, undefined, process.version, stick.opts).length > 0 };
    }

    /** The offline update: the search for the stick, its copy, its status */
    private async startOffline(): Promise<void> {
        this.stick = new StickScanner({ dataDir: this.dataDir, log: this.log });
        this.offline = new OfflineManager({
            dataDir: this.dataDir,
            log: this.log,
            scanner: this.stick,
            identity: () =>
                this.creds
                    ? {
                          ca: this.creds.ca,
                          tenantId: this.creds.tenantId,
                          deviceId: this.creds.deviceId,
                          assetId: this.creds.assetId,
                      }
                    : null,
            desired: () => this.desired,
            halted: () => !!this.control?.halt,
            arch: () => this.arch(),
            freeBytes: async () => (await diskInfo(this.dataDir))?.free ?? null,
            check: (d, offer) => this.stickCheck(d, offer),
            adopt: d => this.adoptDesired(d),
            reconcile: () => {
                this.lastWaitReason = '';
                void this.reconcile();
            },
            jobUses: () => this.jobs?.job?.offline?.id ?? null,
            onStatus: (status, changed) =>
                void this.onOfflineStatus(status, changed).catch(e => this.log.warn(`USB stick: ${e.message}`)),
        });
        await this.offline.load();
    }

    /**
     * The status of the offline update changed: states, log, notification, and the state message right away when its
     * state changed
     *
     * @param status the status
     * @param changed its state changed, not only the detail
     */
    private async onOfflineStatus(status: OfflineStatus | null, changed: boolean): Promise<void> {
        await this.setState('offline.state', status?.state ?? '', true);
        await this.setState('offline.detail', status?.detail ?? '', true);
        await this.setState('offline.id', status?.id ?? '', true);
        const profile =
            status?.profileHash && this.offline?.state.copy?.profile.hash === status.profileHash
                ? this.offline.state.copy.profile.name
                : status?.profileHash && this.desired?.profile?.hash === status.profileHash
                  ? this.desired.profile.name
                  : '';
        await this.setState('offline.profile', profile, true);
        if (!changed) {
            return;
        }
        if (status) {
            const text = `USB stick${status.id ? ` ${status.id}` : ''}: ${status.state}${status.detail ? ` (${status.detail})` : ''}`;
            if (status.state === 'failed' || status.state === 'invalid') {
                this.log.warn(text);
            } else {
                this.log.info(text);
            }
            if (status.state === 'done' && status.id) {
                await this.notify(
                    'offline',
                    `Update vom USB-Stick${profile ? ` (${profile})` : ''} abgeschlossen: ${status.detail ?? ''}`,
                );
            } else if (status.state === 'failed') {
                await this.notify(
                    'offline',
                    `Update vom USB-Stick${profile ? ` (${profile})` : ''} nicht möglich: ${status.detail ?? ''}`,
                );
            }
        }
        // the portal sees it now, not only with the next heartbeat
        await this.heartbeat();
    }

    /**
     * Why Node.js cannot go to the major line: the system, and installed packages that exclude it
     * (those the plan changes are checked with their new version by checkDependencies)
     *
     * @param target major line
     * @param inv inventory
     * @param plan steps of the job
     * @param change the fleet backup right before it (with the fleet backup on): while it may still come, no other
     * backup is needed
     */
    private async nodeErrors(
        target: string,
        inv: Inventory,
        plan: JobStep[],
        change?: ChangeBackup,
        offline = false,
    ): Promise<string[]> {
        const changed = new Set(plan.map(s => s.adapter));
        const names = ['js-controller', ...Object.keys(inv.software.adapters).filter(n => !changed.has(n))];
        const recent = recentOffDeviceBackup(inv.backup, Date.now(), this.persisted.fleetBackupOk);
        return [
            ...nodeBlockers(await nodeFacts(recent || (!!change && change.step !== 'without')), offline),
            ...(change?.step === 'without' && !recent ? [`Sicherung vor dem Eingriff ${change.why}`] : []),
            ...engineConflicts(Number(target), readEngines(join(utils.controllerDir, '..', '..'), names)),
        ];
    }

    // ------------------------------------------------------------------ states, notifications

    private async updateInfoStates(): Promise<void> {
        await this.setState('info.deviceId', this.creds?.deviceId || '', true);
        await this.setState('info.assetId', this.creds?.assetId || '', true);
        await this.setState('info.mode', this.desired?.mode || '', true);
        await this.setState('info.profile', this.desired?.profile?.name || '', true);
    }

    private async notify(
        category: 'modeChanged' | 'updateAvailable' | 'updated' | 'rejected' | 'offline',
        message: string,
    ): Promise<void> {
        try {
            await this.registerNotification('bee', category, message);
        } catch (e) {
            this.log.debug(`Notification not possible: ${e.message}`);
        }
    }

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (this.monitor?.watches(id)) {
            this.monitor.update(id, state);
            this.checkMonitor();
        }
        if (!state || state.ack) {
            return;
        }
        if (id === `${this.namespace}.control.refresh`) {
            await this.sendInventory(true);
            await this.setState('control.refresh', false, true);
        } else if (id === `${this.namespace}.control.check`) {
            this.lastWaitReason = '';
            await this.reconcile();
            await this.setState('control.check', false, true);
        }
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new BeeAdapter(options);
} else {
    (() => new BeeAdapter())();
}

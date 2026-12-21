/**
 * Wire protocol between beekeeper (server) and its agents: ioBroker.bee on ioBroker, bee-ha (beekeeper-server/bee-ha)
 * next to Home Assistant, bee-linux on a Linux server.
 *
 * This file exists in three repositories: beekeeper-server/src/protocol.ts, ioBroker.bee/src/lib/protocol.ts and
 * bee-linux/src/lib/protocol.ts. All copies must stay identical. Bump PROTOCOL_VERSION on breaking changes.
 *
 * Topics (one tree per tenant and device, ACL restricts a device to its own tree):
 *   fleet/<tenant>/<device>/state      device -> server  heartbeat, online flag (also Last Will)
 *   fleet/<tenant>/<device>/inventory  device -> server  full inventory or diff to the last one
 *   fleet/<tenant>/<device>/result     device -> server  progress and result of reconciliation
 *   fleet/<tenant>/<device>/reply      device -> server  progress and result of a command (JobMessage.ref)
 *   fleet/<tenant>/<device>/desired    server -> device  desired state, RETAINED
 *   fleet/<tenant>/<device>/job        server -> device  one-shot requests (resync, refresh, tunnel, commands)
 *   fleet/<tenant>/control             server -> device  fleet-wide control (emergency stop), RETAINED
 *
 * Payloads are JSON, gzip-compressed. Receivers accept plain JSON as well.
 *
 * Remote access to admin and vis-2 does not run over MQTT: on a job "tunnel" the agent opens a
 * WebSocket to TUNNEL_PATH of the server and carries the connections of the browser (see tunnel.ts).
 */

export const PROTOCOL_VERSION = 1;

export type Topic = 'state' | 'inventory' | 'result' | 'reply' | 'desired' | 'job';

export function deviceTopic(tenantId: string, deviceId: string, topic: Topic): string {
    return `fleet/${tenantId}/${deviceId}/${topic}`;
}

export function controlTopic(tenantId: string): string {
    return `fleet/${tenantId}/control`;
}

/** Longest comment a device reports (Inventory.comment, EnrollRequest.comment) */
export const MAX_COMMENT_LENGTH = 200;

/**
 * Comment as both sides handle it: one line, no control characters, trimmed and shortened.
 * Empty or not a string: undefined.
 */
export function normalizeComment(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const s = value
        .replace(/\p{Cc}+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_COMMENT_LENGTH)
        .trim();
    return s || undefined;
}

/** Heartbeat. Small, sent periodically and on connect. `online: false` is the Last Will. */
export interface StateMessage {
    v: number;
    ts: number;
    online: boolean;
    agentVersion?: string;
    uptime?: number;
    load?: number;
    /**
     * Use of the CPU in percent of all cores together: the mean since the previous heartbeat, at the first one after
     * a start over one second (ioBroker.bee from 0.10.0)
     */
    cpu?: number;
    memFree?: number;
    diskFree?: number;
    temperature?: number;
    /** Error log lines since the previous heartbeat */
    logErrors?: number;
    /** Sectors written to the SD card since boot, if readable (write load, wear of the card) */
    sdWrites?: number | null;
    /** Local job state, if a job is active */
    jobState?: JobState;
    /** Values of configured signal states, e.g. LTE quality (no measured values of the end customer) */
    signal?: number | null;
    /**
     * Where the asset is: only when the owner allows it in the instance bee (ioBroker.bee from 0.11.0). null: allowed,
     * but no valid value right now (a GPS without fix); the server keeps the last one. Missing: not allowed (any
     * more); the server then forgets the last one and the route.
     */
    position?: GeoPosition | null;
    /**
     * The values measured since the previous state message, when the portal sets how often (DesiredMessage.telemetry,
     * ioBroker.bee from 0.12.0), see SampleBatch. The fields above then carry the values of now, for the display and
     * for older servers; the server keeps the samples instead of them. Missing: nothing measured meanwhile.
     */
    samples?: SampleBatch;
    /** Bytes sent and received since the previous state message, see TrafficCount (ioBroker.bee from 0.12.0) */
    traffic?: TrafficCount;
    /**
     * An update folder of the portal on a stick, and what the agent does with it (ioBroker.bee from 0.13.0), see
     * OfflineManifest. Missing: no stick, and no copy of one in use.
     */
    offline?: OfflineStatus;
}

/** A position in decimal degrees (WGS 84) */
export interface GeoPosition {
    lat: number;
    lon: number;
    /** When it was measured (ms): the time of the state; missing for the system settings */
    ts?: number;
    /** 'system': the position in the system settings of ioBroker; 'state': read from states, e.g. of a router with GPS */
    source: 'system' | 'state';
}

export interface AdapterInventory {
    version: string;
    installedFrom?: string;
}

export interface InstanceInventory {
    enabled: boolean;
    alive: boolean;
    mode?: string;
    /** Runs as a web extension inside this web instance ("*": every one), without a process of its own */
    webInstance?: string;
    /** Only files for web (common.onlyWWW): js-controller starts no process for it */
    onlyWWW?: boolean;
}

/**
 * The system an agent looks after: ioBroker (ioBroker.bee), Home Assistant (bee-ha) or a Linux server (bee-linux).
 * For Home Assistant and Linux the parts of the inventory about ioBroker (software, hosts, repo, backup by BackItUp)
 * stay empty, and there are no profiles or rollouts.
 */
export type Platform = 'iobroker' | 'homeassistant' | 'linux';

/** A filesystem of a Linux server (LinuxInfo.mounts); percentages rounded, so that the inventory rarely changes */
export interface LinuxMount {
    /** e.g. "/", "/var/lib/docker" */
    path: string;
    /** e.g. "/dev/sda1" */
    device: string;
    /** e.g. "ext4" */
    fstype: string;
    /** Bytes */
    size: number;
    /** Used share of the space, 0-100 */
    usedPct: number;
    /** Used share of the inodes, 0-100; null: the filesystem reports none (btrfs) */
    inodesPct: number | null;
}

/**
 * What the agent checks on a Linux server, set in the portal (command 'checks'):
 * - service: a unit of systemd is active (target: "nginx" or "nginx.service")
 * - tcp: a port answers (target: "host:port")
 * - http: an address answers with status (default 200-399) and optionally a text in the body (target: the URL)
 * - cert: the TLS certificate of "host:port" (SNI host) is valid for at least warnDays more (default 14)
 * - file: a file or the newest file in a folder is at most maxAgeHours old (default 26), e.g. a backup
 * - journal: lines of the journal matching the regular expression `text` in the last windowMinutes (default 60),
 *   of the unit `target` (empty: all); more than maxCount (default 0) is a failure
 */
export type CheckKind = 'service' | 'tcp' | 'http' | 'cert' | 'file' | 'journal';
export const CHECK_KINDS: CheckKind[] = ['service', 'tcp', 'http', 'cert', 'file', 'journal'];

export interface CheckSpec {
    /** Stable id, given by the portal */
    id: string;
    /** Name shown in the portal, e.g. "Webseite Shop" */
    name: string;
    kind: CheckKind;
    target: string;
    /** http: expected status */
    status?: number;
    /** http: text the body must contain; journal: regular expression */
    text?: string;
    /** Seconds for tcp, http and cert (default 10) */
    timeout?: number;
    /** cert: days before the end that count as warning */
    warnDays?: number;
    /** file */
    maxAgeHours?: number;
    /** journal */
    windowMinutes?: number;
    maxCount?: number;
    /** Severity of the deviation when the check fails: 1 mittel, 2 hoch (default), 3 kritisch */
    severity?: 1 | 2 | 3;
}

/** Result of a check; the text has no times or durations, so that the inventory only changes with the result */
export interface CheckResult {
    id: string;
    /** ok, warn (works, but not for long: certificate), fail */
    state: 'ok' | 'warn' | 'fail';
    /** e.g. "active", "HTTP 503", "gültig bis 2026-12-01" */
    text: string;
    /** Since when the check has this state */
    since: number;
}

/** A process of pm2 (LinuxInfo.pm2) */
export interface Pm2Process {
    name: string;
    /** online, stopped, errored, launching ... */
    status: string;
    restarts: number;
}

/** A container of Docker (LinuxInfo.docker) */
export interface DockerContainer {
    name: string;
    image: string;
    /** running, exited, restarting, paused, created, dead */
    state: string;
    /** healthy, unhealthy, starting; missing: no health check */
    health?: string;
    /** Exit code of an exited container */
    exitCode?: number;
}

/**
 * A Linux server as bee-linux sees it (Inventory.linux). Load, memory and the free space of / come with the
 * heartbeat (StateMessage). Not part of the history.
 */
export interface LinuxInfo {
    /** PRETTY_NAME of /etc/os-release, e.g. "Debian GNU/Linux 12 (bookworm)" (also in system.os) */
    distro: string;
    cpus: number;
    swapTotal: number;
    mounts: LinuxMount[];
    /** Units of systemd in state failed */
    failedUnits: string[];
    /** The clock is synchronized (timedatectl); null: unknown */
    ntpSynced: boolean | null;
    /** The checks of the portal the agent runs: the hash it got with them (JobMessage.checks), null: none yet */
    checksHash: string | null;
    checks: CheckResult[];
    /**
     * The journal of the last 24 hours, counted every 10 minutes: lines of priority error and worse per unit (the 10
     * with the most), of the kernel, and failed logins of SSH. null: the agent may not read the journal (group
     * systemd-journal).
     */
    journal: {
        errors: { unit: string; count: number }[];
        kernelErrors: number;
        sshFailed: number;
    } | null;
    /** Processes of pm2 (of BEE_PM2_USER through sudo); null: no pm2 */
    pm2: Pm2Process[] | null;
    /** Containers of Docker; null: no Docker, or the agent may not ask it */
    docker: DockerContainer[] | null;
    /** What sudo allows the agent: apt (update and upgrade of packages), reboot */
    sudo: { apt: boolean; reboot: boolean };
    /**
     * The newest version of bee-linux on npm, looked up by the agent every few hours when it may update itself
     * (command agentUpdate; since 0.3.0). null: not known.
     */
    agentLatest?: string | null;
}

/** Home Assistant as bee-ha sees it next to it (Inventory.homeassistant) */
export interface HomeAssistantInfo {
    /** e.g. "2026.11.1"; null: not known (the configuration folder is not readable for the agent) */
    version: string | null;
    /** How it is installed, as far as the agent knows: container, os (Home Assistant OS), supervised, core */
    installation: string;
    /** Name of the home (core.config), if readable */
    locationName?: string;
    /** Home Assistant answers on its address (the last check of the agent) */
    reachable: boolean;
}

/** Slowly changing inventory. Volatile metrics belong into StateMessage, they would flood the history. */
export interface Inventory {
    /** Missing: ioBroker (every ioBroker.bee) */
    platform?: Platform;
    /** Only with platform 'homeassistant' */
    homeassistant?: HomeAssistantInfo;
    /** Only with platform 'linux' */
    linux?: LinuxInfo;
    agentVersion: string;
    uuid: string;
    hostname: string;
    /**
     * Free text from the instance configuration of the agent, e.g. "Womo Mercedes KA-1525".
     * Helps people recognize the installation; reported by the device itself, so it is no proof
     * of identity (that is the client certificate). Not part of the history.
     */
    comment?: string;
    /**
     * Web interfaces the owner allows to reach through the tunnel (instance configuration of the agent).
     * Missing: the agent cannot open a tunnel at all. Not part of the history.
     */
    remoteAccess?: AccessKind[];
    /**
     * Enabled instances per kind on the host of the agent (admin; web for vis-2, only with vis-2 installed),
     * to choose from when opening a remote access; for kind web the web interfaces of devices in the network the
     * owner lists in the instance of bee, by name (since agent 0.6.0). An empty list: nothing to offer. Missing:
     * older agent, it takes the first instance. Not part of the history.
     */
    accessTargets?: Partial<Record<AccessKind, AccessInstance[]>>;
    /**
     * Projects of vis-2: folders in the file storage of vis-2.0 with a vis-views.json, sorted (since agent 0.3.2).
     * The remote access opens one of them directly, in the runtime or the editor. Missing: unknown.
     */
    visProjects?: string[];
    /** User the shell of the console runs as; only reported while the console is allowed */
    consoleUser?: string;
    /**
     * KNX for ETS (remote access of kind knx): the gateway in the LAN of the device, set in the instance of bee
     * or taken from the adapter knx/openknx (since agent 0.4.0). Only while the owner allows KNX; gateway null:
     * allowed, but no gateway known.
     */
    knx?: KnxInfo;
    /**
     * Devices in the network (remote access of kind lan, and KNX gateways named by the server): the boundary the
     * owner sets in the instance of bee (since agent 0.5.0). Only while the owner allows devices in the network or
     * KNX; missing: neither, or an older agent.
     */
    lan?: LanInfo;
    /**
     * Monitoring: rules on states set in the instance of bee, e.g. "victron.0.voltage < 11.5, warning", and how they
     * stand (since agent 0.5.0). A rule that alerts is a deviation of the asset. Missing: no rules or older agent.
     * Not part of the history.
     */
    monitors?: MonitorStatus[];
    /**
     * Updates of operating system packages as js-controller (6 and newer) lists them, see OsUpdates.
     * Missing: unknown (older agent, older js-controller, no Linux). Not part of the history.
     */
    osUpdates?: OsUpdates;
    /**
     * The Debian packages and apt sources of the host of the agent, see DpkgInfo (ioBroker.bee from 0.13.0): what the
     * portal needs to put the updates of the operating system on a USB stick (OfflineAsset.os). Missing: no Debian, or
     * an older agent. Not part of the history.
     */
    dpkg?: DpkgInfo;
    /**
     * The adapter repositories set in admin and the versions of the installed adapters there, see RepoInfo.
     * Missing: unknown (older agent, no repository active). Not part of the history.
     */
    repo?: RepoInfo;
    /**
     * The owner allows the AI access (instance setting of the agent, off by default), see AiAccess.
     * Missing: not allowed, or an older agent. Not part of the history.
     */
    ai?: AiAccess;
    /** Commands this agent understands (JobMessage.cmd); missing: none */
    commands?: AgentCommand[];
    /**
     * The agent measures and sends as DesiredMessage.telemetry says (ioBroker.bee from 0.12.0), see TelemetryInfo.
     * Missing: older agent, it sends a heartbeat at an interval of its own. Not part of the history.
     */
    telemetry?: TelemetryInfo;
    /**
     * The other hosts of this ioBroker system (multihost), see HostInventory; the agent runs on the host of
     * `hostname` and maintains these through js-controller (command 'hosts'). Empty: a single host. Missing: older
     * agent (before 0.3.0), which also listed the adapters of other hosts as its own.
     */
    hosts?: HostInventory[];
    /**
     * Adapters and instances of the host of the agent only: an adapter whose package is not on this host (installed
     * on another host of the system) is in HostInventory.adapters of that host.
     */
    software: {
        jsController: string;
        node: string;
        npm: string;
        adapters: Record<string, AdapterInventory>;
        instances: Record<string, InstanceInventory>;
    };
    system: {
        platform: string;
        arch: string;
        os: string;
        kernel: string;
        model: string;
        memTotal: number;
        diskTotal: number;
    };
    backup: {
        /** Last local backup created by the agent */
        lastLocal?: { ts: number; file: string; size: number } | null;
        /** Is an off-device backup target configured (backitup)? */
        offDevice: boolean;
        /**
         * BackItUp of the system (since 0.3.0 on any host, before only the host of the agent), see BackitupInfo.
         * null: no instance of BackItUp. Missing:
         * older agent (before 0.2.11). Only the settings are part of the history, not the runs.
         */
        backitup?: BackitupInfo | null;
        /**
         * The automatic backup of Home Assistant (bee-ha), see HaBackupInfo. null: never set up. Missing: not a Home
         * Assistant, or the configuration folder is not mounted for the agent.
         */
        homeassistant?: HaBackupInfo | null;
    };
}

/**
 * Another host of the ioBroker system (multihost, since agent 0.3.0), as its js-controller reports it to the agent:
 * the agent maintains it with host commands (sendToHost), without an instance of its own there. Node.js, desired
 * profiles, the console and remote access to admin are for the host of the agent only.
 */
export interface HostInventory {
    /** Name of the host in ioBroker (system.host.<name>) */
    name: string;
    /** js-controller of the host runs (system.host.<name>.alive) */
    alive: boolean;
    jsController: string;
    /** Missing: not known yet (the host did not answer since the agent started) */
    node?: string;
    npm?: string;
    system?: {
        platform: string;
        arch: string;
        /** As far as js-controller tells it, e.g. "linux" or "docker" */
        os: string;
        kernel: string;
        model: string;
        memTotal: number;
        diskTotal: number;
    };
    /**
     * Adapters whose package is on this host (host command getInstalled), without js-controller. Missing: the host did
     * not answer since the agent started.
     */
    adapters?: Record<string, AdapterInventory>;
    /** Instances of this host */
    instances: Record<string, InstanceInventory>;
    /** As Inventory.osUpdates; rebootRequired is always false: not readable from another host */
    osUpdates?: OsUpdates;
    /** Commands of the agent that work on this host (JobMessage.host) */
    commands: AgentCommand[];
}

/**
 * The automatic backup of Home Assistant, as set in Settings, System, Backups: bee-ha reads it from the storage file
 * .storage/backup in the configuration folder (Home Assistant 2025.1 and newer), without a token.
 */
export interface HaBackupInfo {
    /** Automatic backups are set up and not on "never" */
    scheduled: boolean;
    /** Longest gap between two automatic backups in days (daily: 1; custom days, e.g. Monday and Thursday: 4) */
    everyDays: number;
    /** Locations outside the device (backup agents other than backup.local and hassio.local), e.g. "cloud.cloud" */
    targets: string[];
    /** The last automatic backup started (ms) */
    lastAttempt: number | null;
    /** The last automatic backup finished (ms); with a target outside the device, it went there too */
    lastOk: number | null;
    /** Size of the last finished one (bytes) */
    lastSize: number | null;
}

/**
 * The backup of ioBroker by BackItUp (since agent 0.2.11): what is set up and how the last runs went, from the
 * settings of the instance and its states history.*. The fleet management judges from it whether the installation is
 * backed up; the agent requires a recent backup outside the device for the update of Node.js.
 */
export interface BackitupInfo {
    /** Instance, e.g. "backitup.0" */
    instance: string;
    /** The instance is enabled */
    enabled: boolean;
    /** The automatic backup of ioBroker is switched on */
    scheduled: boolean;
    /** Days between two automatic backups: 1 = daily; with an own cron schedule estimated from it */
    everyDays: number;
    /** Targets outside the device that are switched on: ftp, cifs, nfs, dropbox, webdav, googledrive, onedrive */
    targets: string[];
    /** The last backup of ioBroker: its end, whether it worked and if not why (shortened); null: none yet */
    lastRun: { ts: number; ok: boolean; error?: string } | null;
    /** The newest backup of ioBroker without error in the history of BackItUp (start of the run, bytes) */
    lastOk: { ts: number; size: number | null } | null;
    /** Start of the newest backup of ioBroker without error that went to a target outside the device */
    lastOffDevice: number | null;
}

/**
 * Days a backup may be old before it is overdue: the interval of the schedule and one day for the run
 *
 * @param b the settings of BackItUp
 */
export function backupMaxAgeDays(b: Pick<BackitupInfo, 'everyDays'>): number {
    return Math.max(1, b.everyDays || 1) + 1;
}

/**
 * AI access (command 'mcp', since agent 0.2.9): an AI of the integrator works with the MCP server of ioBroker
 * (package `@iobroker/mcp-server`), which the agent runs in its own process. Only while a person opened an AI session
 * in the fleet management, and only with the rights the owner gives here.
 */
export interface AiAccess {
    /** ioBroker user the tools run as, e.g. "admin" */
    user: string;
    /** Writing states (set_state) is allowed; otherwise reading only */
    setState: boolean;
    /** Changing objects, files and scripts is allowed */
    objectChange: boolean;
    /** Managing users is allowed (Home Assistant: the switch "Benutzer verwalten" of the integration Beekeeper) */
    users?: boolean;
    /** Why the MCP server cannot run on this device, e.g. Node.js too old; missing: it can */
    error?: string;
}

/** A tool of the MCP server on the device, as MCP lists it */
export interface McpTool {
    name: string;
    title?: string;
    description?: string;
    /** JSON Schema of the arguments */
    inputSchema: Record<string, unknown>;
    annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
}

/**
 * A request of the AI to the device. Every request carries the session, so the agent knows it after its own restart
 * as well; it refuses requests after expiresAt.
 * open: check that the MCP server runs and show the session on the device; tools: list the tools; call: call one;
 * close: the session ended (the agent forgets it)
 */
export interface McpRequest {
    session: string;
    action: 'open' | 'tools' | 'call' | 'close';
    expiresAt: number;
    /** Who opened the session and why; shown on the device */
    by: string;
    purpose: string;
    /** For call */
    tool?: string;
    args?: Record<string, unknown>;
}

/** Answer of the agent to an McpRequest (ReplyMessage.mcp); errors of the request itself come as state 'error' */
export interface McpReply {
    /** For open and tools */
    tools?: McpTool[];
    /** For call: the text of the tool, isError if the tool failed */
    result?: { text: string; isError: boolean; truncated?: boolean };
}

/** Longest text of a tool result the agent sends back (characters); longer ones are cut and marked truncated */
export const MAX_MCP_RESULT = 512 * 1024;

/**
 * Tools of Home Assistant (integration Beekeeper) that only the portal calls, not the AI directly: create_user gets
 * a password the portal makes and keeps in the access data of the asset (src/mcp.ts device_create_ha_login)
 */
export const HA_PORTAL_TOOLS = ['create_user'];

/**
 * Tools of Home Assistant that install something, as device_update_adapter for ioBroker: the AI gets them only with
 * the permission assign and where an admin allowed updates by the AI for the asset (aiPolicy.update)
 */
export const HA_UPDATE_TOOLS = ['install_update'];

/** A package of the operating system that can be upgraded, from a line of `apt list --upgradeable` */
export interface OsPackage {
    name: string;
    /** Version after the upgrade */
    version?: string;
    /** Installed version */
    from?: string;
    /** From a security suite, e.g. "bookworm-security", "noble-security" */
    security?: boolean;
}

/**
 * The adapter repositories active in admin (system.config common.activeRepo), as js-controller keeps them in
 * system.repositories. Admin loads them daily and shows from them which adapters have an update.
 */
export interface RepoInfo {
    /**
     * Active repositories in their order, e.g. beta with http://download.iobroker.net/sources-dist-latest.json;
     * the link without user, password and query. time: when js-controller loaded it, null: not loaded yet.
     */
    active: { name: string; link: string; time: number | null }[];
    /**
     * Version of each installed adapter and of js-controller in the active repositories, merged as js-controller
     * does it (a later repository wins). Missing: not in a repository, or no repository loaded yet.
     */
    versions: Record<string, string>;
}

export interface OsUpdates {
    packages: OsPackage[];
    /** When js-controller last listed them (it does on every update of the repository, admin does that daily) */
    checkedAt: number | null;
    /** The system asks for a reboot (/var/run/reboot-required) */
    rebootRequired: boolean;
}

/**
 * The installed Debian packages and the apt sources of a host (Inventory.dpkg). The agent reads them again when
 * /var/lib/dpkg/status or a file of the sources changed; after the first full inventory only the changed packages go
 * over the link (inventory diff).
 */
export interface DpkgInfo {
    /** dpkg --print-architecture, e.g. "arm64" */
    arch: string;
    /**
     * Installed packages (dpkg status "install ok installed", also on hold) with their version, e.g. "openssl":
     * "3.0.15-1~deb12u1". A package of another architecture than arch (multiarch) as "name:arch", e.g. "libc6:armhf";
     * packages of the architecture "all" without it.
     */
    packages: Record<string, string>;
    /** Packages on hold (apt-mark showhold): apt leaves them as they are */
    held: string[];
    /** Enabled sources of type deb (sources.list, sources.list.d/*.list and *.sources), only http and https */
    sources: AptSource[];
}

/** A source of apt, e.g. "deb http://deb.debian.org/debian-security bookworm-security main" */
export interface AptSource {
    /** e.g. "http://deb.debian.org/debian-security", without user and password */
    uri: string;
    /** e.g. "bookworm-security"; a flat source ends with "/" (e.g. "./") and has no components */
    suite: string;
    components: string[];
    /** The option arch= (Architectures: in a .sources file); missing: the architectures of dpkg */
    archs?: string[];
}

/**
 * Packages after which the system restarts to use them (a kernel, the firmware and boot files of the Raspberry Pi)
 */
export const OS_KERNEL_PACKAGE =
    /^(linux-image-|raspberrypi-kernel|raspberrypi-bootloader|raspi-firmware|linux-firmware-raspi)/;

/** Order of a character in a version of Debian: "~" before everything, even the end; letters before other signs */
function debOrder(c: string | undefined): number {
    if (c === undefined || (c >= '0' && c <= '9')) {
        return 0;
    }
    if (c === '~') {
        return -1;
    }
    return /[A-Za-z]/.test(c) ? c.charCodeAt(0) : c.charCodeAt(0) + 256;
}

/** Compares the upstream part or the revision of two versions as dpkg does (verrevcmp) */
function debPartCompare(a: string, b: string): number {
    const digit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
        while ((i < a.length && !digit(a[i])) || (j < b.length && !digit(b[j]))) {
            const diff = debOrder(a[i]) - debOrder(b[j]);
            if (diff) {
                return diff;
            }
            i++;
            j++;
        }
        while (a[i] === '0') {
            i++;
        }
        while (b[j] === '0') {
            j++;
        }
        let first = 0;
        while (digit(a[i]) && digit(b[j])) {
            if (!first) {
                first = a.charCodeAt(i) - b.charCodeAt(j);
            }
            i++;
            j++;
        }
        if (digit(a[i])) {
            return 1;
        }
        if (digit(b[j])) {
            return -1;
        }
        if (first) {
            return first;
        }
    }
    return 0;
}

/**
 * Compares two versions of Debian packages as dpkg does, e.g. "1:2.36-9+deb12u9" (epoch, upstream version, revision)
 *
 * @returns less than 0 if a is older than b, 0 if equal, more than 0 if newer
 */
export function compareDebVersions(a: string, b: string): number {
    const split = (v: string): [number, string, string] => {
        const colon = v.indexOf(':');
        const epoch = colon > 0 ? Number(v.slice(0, colon)) || 0 : 0;
        const rest = colon > 0 ? v.slice(colon + 1) : v;
        const dash = rest.lastIndexOf('-');
        return dash > 0 ? [epoch, rest.slice(0, dash), rest.slice(dash + 1)] : [epoch, rest, ''];
    };
    const [ea, ua, ra] = split(a.trim());
    const [eb, ub, rb] = split(b.trim());
    if (ea !== eb) {
        return ea - eb;
    }
    return debPartCompare(ua, ub) || debPartCompare(ra, rb);
}

/**
 * Parses a line of `apt list --upgradeable`, e.g.
 * "openssl/stable-security 3.0.15-1~deb12u1 arm64 [upgradable from: 3.0.14-1~deb12u2]"
 */
export function parseOsPackage(line: string): OsPackage | null {
    const m = /^([a-z0-9][a-z0-9+.-]*)\/(\S*)\s+(\S+)(?:.*\[[^\]:]*:\s*([^\]\s]+)\])?/i.exec(line.trim());
    if (!m) {
        return null;
    }
    return {
        name: m[1],
        version: m[3],
        ...(m[4] ? { from: m[4] } : {}),
        ...(/(^|[,-])security(,|$)/.test(m[2]) ? { security: true } : {}),
    };
}

/** Instance id as the commands accept it, e.g. "javascript.0" */
export const INSTANCE_ID = /^[a-z0-9][a-z0-9_-]*\.\d{1,4}$/;

export type InstanceAction = 'start' | 'stop' | 'restart';

/**
 * Commands from the asset detail an agent may understand (Inventory.commands). hosts: the agent reports the other
 * hosts of the system (Inventory.hosts) and carries out commands there (JobMessage.host). controller: js-controller
 * can upgrade itself (ioBroker.bee from 0.5.0, Linux, js-controller 5 or newer). backup: the fleet backup
 * (ioBroker.bee from 0.7.0, JobMessage.backup). config: the configuration of instances, read and changed from the portal
 * (ioBroker.bee from 0.12.0, JobMessage.config). files: text files the owner allowed, read and changed from the portal
 * (bee-linux from 0.6.0, JobMessage.files).
 */
export type AgentCommand =
    | 'instance'
    | 'restart'
    | 'osUpgrade'
    | 'logs'
    | 'adapter'
    | 'software'
    | 'mcp'
    | 'hosts'
    | 'repoUpdate'
    | 'visProjects'
    | 'checks'
    | 'reboot'
    | 'agentUpdate'
    | 'diagnose'
    | 'unit'
    | 'controller'
    | 'backup'
    | 'restore'
    | 'config'
    | 'files';

/**
 * Command 'software' (since agent 0.2.7): removeAdapter removes an adapter with all its instances (not the agent,
 * not js-controller), addInstance creates one more instance of an installed adapter on the host of the agent,
 * removeInstance deletes one instance there
 */
export type SoftwareAction = 'removeAdapter' | 'addInstance' | 'removeInstance';
export const SOFTWARE_ACTIONS: SoftwareAction[] = ['removeAdapter', 'addInstance', 'removeInstance'];

/** A log file of ioBroker on the device, in the directory of a file transport of iobroker.json */
export interface LogFile {
    /** File name, e.g. "iobroker.2026-11-10.log" or "iobroker.2026-11-03.log.gz" */
    name: string;
    size: number;
    mtime: number;
}

/** Largest log file the agent uploads, compressed (nginx in front of the server allows 52 MB) */
export const MAX_LOG_UPLOAD_BYTES = 50 * 1024 * 1024;

export interface InventoryMessage {
    v: number;
    ts: number;
    /** Monotonic counter per device */
    seq: number;
    type: 'full' | 'diff';
    /** For type 'diff': seq the diff is based on */
    baseSeq?: number;
    /** For type 'full' */
    data?: Inventory;
    /** For type 'diff': flattened paths (JSON pointer) to set */
    set?: Record<string, unknown>;
    /** For type 'diff': flattened paths to remove */
    unset?: string[];
}

export interface ProfileAdapter {
    version: string;
    /** From io-package.json of this version, e.g. [{"js-controller": ">=6.0.0"}] */
    dependencies?: Record<string, string>[];
    globalDependencies?: Record<string, string>[];
    /** engines.node of this version */
    node?: string;
    /**
     * Install from this package of the fleet server instead of npm (uploaded tgz, set per asset).
     * The agent downloads it only from its own server and checks the SHA-256 before installing.
     */
    tarball?: { url: string; sha256: string; size: number };
    /**
     * Only on the server, never sent to the agent: the version was the one of this channel when it was set, so the
     * editor can bring it to the current one of the channel. The version itself stays fixed.
     */
    channel?: 'stable' | 'latest';
}

/**
 * What happens with the adapters on an asset that are not in its profile (set per profile):
 * self: the asset becomes self-managed, nothing is touched (the dealer decides); tolerate: they stay, are not
 * updated, the asset stays managed; remove: the agent removes them with a job, also the ones installed later.
 */
export type OthersPolicy = 'self' | 'tolerate' | 'remove';

export interface DesiredProfile {
    id: string;
    name: string;
    hash: string;
    jsController: string;
    /** Node.js major line, e.g. "22" */
    node: string;
    adapters: Record<string, ProfileAdapter>;
}

export interface DesiredMessage {
    v: number;
    ts: number;
    assetId: string;
    /**
     * managed: follows the profile; self: no automatic rollouts, only hints; free (server from November
     * 2026): without profile, always with profile null (an older agent handles it like no profile)
     */
    mode: 'managed' | 'self' | 'free';
    profile: DesiredProfile | null;
    /** Adapters installed by the owner that are accepted as exceptions */
    tolerated: string[];
    /** Adapters to remove on return to managed mode */
    remove: string[];
    /**
     * The profile says what happens with adapters that are not in it (server from December 2026, missing for
     * "self"): tolerate, they are in `tolerated`; remove, they are in `remove`. The server keeps both lists up to
     * date with the inventory; an agent that knows the field does not report them as own installations meanwhile.
     */
    others?: 'tolerate' | 'remove';
    /** Incremented by the server to retry a blocked job for the same profile */
    retry: number;
    rollout?: { id: string; ring: number } | null;
    /**
     * The fleet backup is on for this asset and has a storage (server from 28.11.2026, otherwise missing): before it
     * updates Node.js the agent asks for a fleet backup with reason change (ResultMessage.wantsBackup) and starts the
     * job once it is uploaded (ioBroker.bee from 0.9.0)
     */
    fleetBackup?: boolean;
    /**
     * How the asset is connected and how often the agent measures and sends, as set in the portal (server from
     * December 2026), see TelemetrySettings. Missing: not set, the agent keeps its own settings (an older server, or
     * nobody chose it): the hash of the desired state stays as it was for those assets.
     */
    telemetry?: TelemetrySettings;
    /**
     * The vendor repo of the tenant as a source of the adapters, switched on for the group in the portal (server from
     * December 2026, ioBroker.bee from 0.13.0), see VendorRepoSource. Missing: off, the agent removes the row it made.
     */
    vendorRepo?: VendorRepoSource;
}

/**
 * An adapter repository the agent keeps in the system settings of ioBroker: as the first row of system.repositories
 * and as the last one of common.activeRepo in system.config. js-controller merges the active repositories in that
 * order and a later one wins, so the versions of this repository have priority over stable and beta.
 */
export interface VendorRepoSource {
    /** Name of the row, e.g. "repo-acme" or "repo-acme-boats" */
    name: string;
    /** Link of the published file, e.g. "https://iobroker.live/repo/repo-acme.json" */
    link: string;
}

export interface ControlMessage {
    v: number;
    ts: number;
    halt: boolean;
    reason?: string;
}

export interface JobMessage {
    v: number;
    ts: number;
    /**
     * instance: start, stop or restart an instance on the host of the agent
     * restart: restart ioBroker (js-controller with all instances)
     * osUpgrade: upgrade packages of the operating system that js-controller listed (OsUpdates)
     * logList: list the log files of ioBroker (answer: ReplyMessage.files)
     * logFetch: upload one of them (command 'logs' of Inventory.commands for both)
     * adapter: install a version of an adapter right away, for an asset without desired profile (since 0.2.6)
     * software: remove an adapter, add or delete an instance right away (since 0.2.7)
     * mcp: a request of the AI access to the MCP server on the device (since 0.2.9)
     * repoUpdate: load the active adapter repositories again, as admin does with "update adapter list"; they are the
     * same for every host of the system (since 0.3.1)
     * visProjects: list the projects of vis-2 right now, as Inventory.visProjects (answer: ReplyMessage.projects; since
     * 0.3.2); only reads, also during a job
     * checks: the checks of the portal for a Linux server (bee-linux), replacing the ones before; no answer, the agent
     * reports LinuxInfo.checksHash
     * reboot: restart the operating system (bee-linux)
     * agentUpdate: install the newest version of the agent itself (bee-linux from 0.4.0: from npm, never from the
     * server); the agent answers when the installation started, then it restarts
     * diagnose: details for a deviation, for a person who clicks on it (bee-linux from 0.5.0; answer: ReplyMessage.text);
     * only reads, with fixed arguments per code
     * unit: restart a failed unit of systemd, or clear its failed state (bee-linux from 0.5.0, SERVICES=1)
     * controller: upgrade js-controller, as admin does it: js-controller starts its upgrade manager, which stops
     * ioBroker, installs the version with npm and starts ioBroker again (ioBroker.bee from 0.5.0). The agent answers
     * "running" once js-controller took the order; the outcome is the version in the next inventory of that host.
     * backup: the fleet backup, see BackupRequest (ioBroker.bee from 0.7.0); the agent answers "running" with the
     * progress, then "done" or "error" with ReplyMessage.backup. Not during a job or another command.
     */
    cmd:
        | 'resync'
        | 'refresh'
        | 'tunnel'
        | 'instance'
        | 'restart'
        | 'osUpgrade'
        | 'logList'
        | 'logFetch'
        | 'adapter'
        | 'software'
        | 'mcp'
        | 'repoUpdate'
        | 'visProjects'
        | 'checks'
        | 'reboot'
        | 'agentUpdate'
        | 'diagnose'
        | 'unit'
        | 'controller'
        | 'backup'
        | 'restore'
        | 'config'
        | 'files';
    /** For cmd 'config' (ioBroker.bee from 0.12.0) */
    config?: ConfigRequest;
    /** For cmd 'files' (bee-linux from 0.6.0) */
    files?: FilesRequest;
    /** For cmd 'backup' */
    backup?: BackupRequest;
    /** For cmd 'restore' (since agent 0.8.0) */
    restore?: RestoreRequest;
    /** For cmd 'diagnose': the code of the deviation and what it is about */
    diagnose?: { code: string; subject?: string };
    /** For cmd 'unit' */
    unit?: { name: string; action: 'restart' | 'reset-failed' };
    /** For cmd 'controller': the version of js-controller to install, newer than the installed one */
    controller?: { version: string };
    /** For cmd 'tunnel' */
    tunnel?: TunnelRequest;
    /** Commands: the agent answers on topic reply with this reference */
    ref?: string;
    /** Who asked, for the log on the device */
    by?: string;
    /**
     * For instance, restart, osUpgrade, logList, logFetch, adapter, software and controller: on this other host of the system
     * (HostInventory.name, one of its HostInventory.commands); missing: on the host of the agent. Only to an agent
     * with the command 'hosts': an older one would do it on its own host.
     */
    host?: string;
    /** For cmd 'instance' */
    instance?: { id: string; action: InstanceAction };
    /**
     * For cmd 'osUpgrade': names out of OsUpdates.packages (the agent takes no others); restart: restart ioBroker
     * after it; reboot: restart the operating system after it (bee-linux)
     */
    osUpgrade?: { packages: string[]; restart: boolean; reboot?: boolean };
    /** For cmd 'checks': all checks and a hash of them, which the agent reports back (LinuxInfo.checksHash) */
    checks?: { hash: string; list: CheckSpec[] };
    /**
     * For cmd 'logFetch': upload the file (a name out of the list) compressed with gzip, "POST url" with the
     * header "Authorization: Bearer <ticket>". The url must belong to the own server; the ticket is good once.
     */
    logFetch?: { file: string; url: string; ticket: string };
    /**
     * For cmd 'adapter': install this version (upgrade, downgrade, or a new adapter with one instance), from
     * npm or from a package of the own server (same rules as ProfileAdapter.tarball). Not js-controller, and
     * not while the asset follows a desired profile in managed mode: that would turn it back.
     */
    adapter?: { name: string; version: string; tarball?: { url: string; sha256: string; size: number } };
    /**
     * For cmd 'software': instance is the id for removeInstance (e.g. "javascript.1"). removeAdapter not for an
     * adapter of the desired profile in managed mode: the server removes it with a job (DesiredMessage.remove).
     */
    software?: { action: SoftwareAction; adapter: string; instance?: string };
    /** For cmd 'mcp' */
    mcp?: McpRequest;
}

/** Answer to a command: 'running' first if it takes a while, then 'done' or 'error' */
export interface ReplyMessage {
    v: number;
    ts: number;
    ref: string;
    state: 'running' | 'done' | 'error';
    message?: string;
    /** For cmd 'logList': the log files, newest first */
    files?: LogFile[];
    /** For cmd 'visProjects': the projects of vis-2, sorted */
    projects?: string[];
    /** For cmd 'diagnose': the details, plain text */
    text?: string;
    /** For cmd 'mcp' */
    mcp?: McpReply;
    /** For cmd 'backup', with done and with an error about the size */
    backup?: BackupResult;
    /**
     * For cmd 'config' and 'files' with read: what is on the device (config: stableJson of the instance object with
     * masked secrets; files: the text of the file)
     */
    content?: string;
    /** For cmd 'config' and 'files' with read and write: sha256 (hex) of the content now on the device */
    hash?: string;
    /** For cmd 'files' with read and write: modification time of the file (ms) */
    mtime?: number;
    /** For cmd 'files' with list */
    editable?: EditableFiles;
}

/**
 * Why the fleet backup runs: scheduled (once a day, uploaded only if the configuration changed), manual (Jetzt sichern,
 * always uploaded), change (right before an update of the platform, always uploaded: the server sends the command
 * controller only after it, and a job that updates Node.js asks for it with ResultMessage.wantsBackup)
 */
export type BackupReason = 'scheduled' | 'manual' | 'change';

/**
 * The fleet backup (cmd 'backup'): the agent makes `iobroker backup`, keeps it as one of its own backups, encrypts it
 * and puts it in parts straight into the object storage of the fleet, with the presigned addresses of this request
 * (HTTP PUT of each part, the ETag of the answer back to the server). The server never sees the data on the way up.
 *
 * Encrypted file: BACKUP_MAGIC (8 bytes), IV (12 bytes), the archive encrypted with AES-256-GCM, the tag (16 bytes);
 * additional authenticated data: magic, IV and the id of the backup, so a file cannot pass for another backup.
 */
export interface BackupRequest {
    /** Id of the backup in the fleet */
    id: string;
    reason: BackupReason;
    /**
     * Only with scheduled: the configuration hash of the newest backup in the fleet. If the configuration still has
     * it, the agent uploads nothing and answers done with BackupResult.unchanged
     */
    unchangedHash?: string;
    /** Key of the asset for AES-256-GCM, base64 (32 bytes); the agent does not store it */
    key: string;
    /** Bytes per part; the last part is smaller */
    partSize: number;
    /** Presigned PUT addresses of the parts 1..n: a backup larger than n * partSize is refused (BackupResult.tooLarge) */
    parts: string[];
    /** The addresses are valid until then (ms) */
    expiresAt: number;
}

export const BACKUP_MAGIC = 'BEEBAK01';
/** Magic and IV before the encrypted archive, the tag after it */
export const BACKUP_HEADER_BYTES = 20;
export const BACKUP_TAG_BYTES = 16;

/** What a backup holds, next to it in the fleet */
export interface BackupManifest {
    uuid: string;
    hostname: string;
    jsController: string;
    node: string;
    /** Adapters of the host of the agent with their versions */
    adapters: Record<string, string>;
    agentVersion: string;
    /** File name of the archive on the device, e.g. "2026_11_20-02_41_00_backupiobroker.tar.gz" */
    file: string;
    /** Size of the archive before encryption */
    plainSize: number;
    /** When the archive was made (ms) */
    ts: number;
}

/**
 * Command 'restore' (since agent 0.8.0): one fleet backup of this asset back onto its device, also after a device
 * swap. The agent downloads the encrypted file from the presigned address, checks size and SHA-256, decrypts it
 * (BACKUP_MAGIC, AAD with the id) and makes a local backup of the state as it is now, to go back to. Then a
 * script in a systemd unit of its own stops ioBroker and runs `iobroker restore`: the configuration (objects,
 * states, files, iobroker.json) comes from the backup, the installed software stays (node_modules is put back
 * after the restore), the settings of the instance bee stay as they are now (token, consents of the owner).
 * Adapters of the backup that are not installed are installed by js-controller at the start; afterwards the
 * versions follow the profile again. Without all enabled instances running after the start, the script plays the
 * local backup from before back.
 *
 * The agent answers running, goes down with ioBroker and answers done or error with the same ref after its
 * restart.
 */
export interface RestoreRequest {
    /** Id of the backup in the fleet (additional authenticated data of the encryption) */
    id: string;
    /** Key of the asset, base64 (32 bytes); the agent does not store it */
    key: string;
    /** Presigned GET address of the encrypted file */
    url: string;
    /** Size and SHA-256 of the encrypted file */
    size: number;
    sha256: string;
    /** When the backup was made (ms), for the messages */
    ts: number;
    /** From its manifest: js-controller of the backup; another one than installed needs restore --force */
    jsController?: string;
    /** The address is valid until then (ms) */
    expiresAt: number;
}

export interface BackupResult {
    /** Hash of the configuration in the archive: objects, files and config.json, without states and caches */
    configHash: string;
    /** As BackupRequest.unchangedHash: nothing uploaded */
    unchanged?: boolean;
    /** Uploaded: size and SHA-256 of the encrypted file, the ETags of the parts in their order */
    size?: number;
    sha256?: string;
    etags?: string[];
    manifest?: BackupManifest;
    /** Not uploaded, larger than the parts allow: the size of the encrypted file */
    tooLarge?: number;
}

/**
 * Kinds of remote access through the tunnel: the web interfaces admin, and web with vis-2, a shell on the
 * device (console; off unless the owner switches it on, see tunnel.ts for its messages), and KNX for ETS
 * (knx; off unless the owner switches it on). A stream of knx carries KNXnet/IP frames back to back as over
 * TCP (HPAIs "TCP, 0.0.0.0:0"); the agent passes them to its gateway, over UDP if the gateway has no TCP.
 * ha: the web interface of Home Assistant (agent bee-ha only). lan: a device in the network of the asset, e.g. a
 * LOGO! or an S7 (off unless the owner switches it on): every stream is one TCP connection to TunnelRequest.lan,
 * its OPEN frame names the port (portMeta in tunnel.ts). web: the web interface of a device in the network, e.g. a
 * router, an inverter or a camera, in the browser as admin: the owner lists name and address in the instance of bee
 * (Inventory.accessTargets.web), the server names the device (TunnelRequest.instance), the agent connects to the
 * address of its own list and nowhere else (since agent 0.6.0).
 */
export type AccessKind = 'admin' | 'vis' | 'console' | 'knx' | 'ha' | 'lan' | 'web';
export const ACCESS_KINDS: AccessKind[] = ['admin', 'vis', 'console', 'knx', 'ha', 'lan', 'web'];

/** Web interfaces of devices in the network one agent offers (kind web) */
export const MAX_WEB_DEVICES = 32;

/**
 * What the owner lets the fleet reach in the network of the device (Inventory.lan). The agent checks every request
 * against it; the portal only shows it.
 */
export interface LanInfo {
    /** Devices in the network may be reached (switch in the instance) */
    devices: boolean;
    /** Networks the devices and KNX gateways named by the server must be in, e.g. "192.168.0.0/24"; only private ones */
    networks: string[];
    /** Ports the devices may be reached on; null: any */
    ports: number[] | null;
}

/** A device in the network for a remote access of kind lan, from the list of the asset in the portal */
export interface LanTarget {
    name: string;
    /** IPv4 address */
    host: string;
    /** TCP ports, at most MAX_LAN_PORTS */
    ports: number[];
}

/** Ports of one device in the network: LOGO! 8 needs two (102, 10005), an S7 one */
export const MAX_LAN_PORTS = 8;

/** What a rule of the monitoring raises: info = Hinweis, warning = Mittel, error = Hoch, critical = Kritisch */
export type MonitorSeverity = 'info' | 'warning' | 'error' | 'critical';
export const MONITOR_SEVERITIES: MonitorSeverity[] = ['info', 'warning', 'error', 'critical'];

/** When a rule alerts: the value compared with its limit, or stale: no update of the state for `value` minutes */
export type MonitorOp = '<' | '<=' | '>' | '>=' | '==' | '!=' | 'stale';
export const MONITOR_OPS: MonitorOp[] = ['<', '<=', '>', '>=', '==', '!=', 'stale'];

/** A rule of the monitoring and how it stands right now (Inventory.monitors) */
export interface MonitorStatus {
    /** The same as long as state, condition and limit stay: "victron.0.voltage < 11.5" */
    id: string;
    label?: string;
    stateId: string;
    op: MonitorOp;
    /** The limit as set ("11.5"); with stale the minutes */
    value: string;
    severity: MonitorSeverity;
    /** common.unit of the state, e.g. "V" */
    unit?: string;
    /** The condition holds, longer than the delay of the rule: a deviation of the asset */
    alert: boolean;
    /** Since when the condition holds (ms), with alert */
    since?: number;
    /** The value: when the alert began, otherwise the last one seen */
    val?: string | number | boolean | null;
    /** Last update of the state (ms) */
    ts?: number;
    /** The state does not exist or has no value */
    missing?: boolean;
}

export interface KnxInfo {
    /** "192.168.1.20" or "host:port" */
    gateway: string | null;
    /** As set by the owner; auto: TCP if the gateway answers on it, otherwise UDP */
    transport: 'auto' | 'tcp' | 'udp';
}

/** A local web interface the agent can carry a remote access to (Inventory.accessTargets) */
export interface AccessInstance {
    /** e.g. "admin.1", "web.0"; kind web: the name of the device as the owner entered it, e.g. "Router" */
    instance: string;
    port: number;
    /** HTTPS (instance setting "secure"; kind web: https:// or port 443 in the address) */
    secure: boolean;
    /** Login required (instance setting "auth"); kind web: false, the device asks for its own login */
    auth: boolean;
    /** Without login every request runs as this user (instance setting "defaultUser") */
    defaultUser?: string;
    /**
     * Kind web: where the device is in the network of the asset, as the owner entered it (IPv4 address or host
     * name, without port), e.g. "192.168.0.1". The portal shows it, and sends it to the device as Host header.
     */
    address?: string;
}

/** WebSocket path of the tunnel endpoint on the server */
export const TUNNEL_PATH = '/tunnel';

/**
 * Request to open a tunnel for one access session. The agent connects to `url` with the header
 * "Authorization: Bearer <ticket>" and carries the connections to the local web interface of `kind`.
 * After a connection loss it reconnects until `expiresAt`; a regular close by the server ends the session.
 */
export interface TunnelRequest {
    /** Access session */
    id: string;
    kind: AccessKind;
    /** wss://<server>/tunnel */
    url: string;
    ticket: string;
    expiresAt: number;
    /** Who opens the access and why; shown on the device */
    by: string;
    purpose: string;
    /**
     * Instance to connect to, one of Inventory.accessTargets of this kind; missing: the first one. Kind web: the
     * name of the device, required (the agent looks up its address in its own list)
     */
    instance?: string;
    /** Kind lan: the device in the network (the agent checks it against Inventory.lan) */
    lan?: LanTarget;
    /**
     * Kind knx: a gateway from the list of the asset instead of the one set in the instance, "192.168.0.10" or
     * "host:port" (since agent 0.5.0; the agent checks it against Inventory.lan). Missing: the one of the instance.
     */
    knxGateway?: string;
}

export type JobState =
    'assigned' | 'waiting' | 'preflight' | 'blocked' | 'backup' | 'rollout' | 'verify' | 'done' | 'rollback';

export const TERMINAL_JOB_STATES: JobState[] = ['done', 'blocked'];

/**
 * A step of a job. node: Node.js to the major line of the profile (from: process.version, to: the major,
 * e.g. "22"); it comes right after the backup and stays when a later step fails. controller: js-controller to the
 * version of a stick (OfflineManifest.jsController, from: the installed one), after node, and it stays as well.
 * os: the updates of the operating system of a stick (OfflineAsset.os; to: the number of packages, e.g. "37"), right
 * after the backup and before node; it stays as well (apt has no way back).
 * addInstance and removeInstance only for the command 'software', with the instance (e.g. "javascript.1").
 */
export interface JobStep {
    action:
        | 'backup'
        | 'os'
        | 'node'
        | 'controller'
        | 'install'
        | 'upgrade'
        | 'downgrade'
        | 'remove'
        | 'addInstance'
        | 'removeInstance';
    adapter?: string;
    instance?: string;
    from?: string | null;
    to?: string | null;
    status: 'pending' | 'running' | 'ok' | 'error' | 'skipped';
    ts?: number;
    detail?: string;
}

export interface ResultMessage {
    v: number;
    ts: number;
    profileId: string;
    profileHash: string;
    retry: number;
    state: JobState;
    detail?: string;
    steps?: JobStep[];
    /**
     * With state waiting (ioBroker.bee from 0.9.0, with DesiredMessage.fleetBackup): the job updates Node.js and waits
     * for a fleet backup right before it; the server starts one (command backup, reason change). Without one in 10
     * minutes, or if it fails, the agent goes on with the rule for a backup outside the device as before.
     */
    wantsBackup?: boolean;
    /** The packages came from this update folder (OfflineManifest.id, ioBroker.bee from 0.13.0) */
    offline?: string;
}

export interface EnrollRequest {
    token: string;
    uuid: string;
    hostname?: string;
    agentVersion?: string;
    /** See Inventory.comment: shown right after enrollment, before the first inventory */
    comment?: string;
}

export interface EnrollResponse {
    deviceId: string;
    tenantId: string;
    assetId: string;
    mqttUrl: string;
    /** PEM: device certificate, private key and platform CA */
    cert: string;
    key: string;
    ca: string;
}

export interface EnrollError {
    error: 'rejected' | 'rate-limited' | 'invalid';
    reason: string;
}

// ---------------------------------------------------------------------------------- configuration and files

/**
 * Configurations and files are edited in the portal without a connection to the device: one read, then only the
 * changes go back. This is for slow links (radio) as well, where the web interface of admin is no option. The
 * portal keeps what it read; a write names what it was based on, and the agent refuses it if the device has
 * something else there by now.
 */

/** Largest instance object or file the agents send or write: bytes in UTF-8 */
export const MAX_CONFIG_SIZE = 512 * 1024;

/**
 * Command 'config' (ioBroker.bee from 0.12.0).
 * read: the instance object system.adapter.<instance> as stored (not through getForeignObject, which leaves out
 * protectedNative for other adapters) without ts, from and user, secrets masked (maskSecrets), as stableJson in
 * ReplyMessage.content with its hash. The settings of bee itself are only read: they are the consent of the owner.
 * write: the changes, each with the value the portal saw there (in the masked object). The agent refuses all of
 * them if one of these values is no longer what is on the device or a path is not allowed (configPathAllowed);
 * otherwise it puts back the secrets that stay masked (a mask names where the secret was, so a row of a table may
 * move), encrypts new values of encryptedNative, writes the object (js-controller restarts the instance) and answers
 * with the hash of the new masked object.
 */
export interface ConfigRequest {
    action: 'read' | 'write';
    /** e.g. "hm-rpc.0" (INSTANCE_ID) */
    instance: string;
    /** For write */
    changes?: ConfigChange[];
}

/** One change of an instance object: at path (JSON pointer, e.g. "/native/port") */
export interface ConfigChange {
    path: string;
    /** What the portal saw there; missing: nothing */
    old?: unknown;
    /** The new value; missing: remove it */
    value?: unknown;
}

/**
 * Command 'files' (bee-linux from 0.6.0): text files below what the owner allowed in /etc/bee-linux/files.conf
 * (through the helper bee-root, as root). list: the allowed paths and the files in them (ReplyMessage.editable).
 * read: one file (ReplyMessage.content, hash, mtime). write: an edit of the content the portal read (`base`, the
 * hash; '' for a new file in an allowed folder); the agent refuses it if the file has another hash by now or the
 * result does not have `hash`, keeps owner and mode, and answers with the new hash and mtime.
 */
export interface FilesRequest {
    action: 'list' | 'read' | 'write';
    /** For read and write: an absolute path */
    path?: string;
    /** For write */
    edit?: TextEdit;
}

/**
 * A change of a text: from `at` remove `remove` characters and put `insert` there (positions in UTF-16 code units, as
 * JavaScript counts them); base: sha256 of the text before (hex, of its UTF-8); hash: sha256 of the text after
 */
export interface TextEdit {
    base: string;
    at: number;
    remove: number;
    insert: string;
    hash: string;
}

/** A file the portal may edit */
export interface EditableFile {
    path: string;
    size: number;
    /** ms */
    mtime: number;
}

/** What the owner allowed (files and folders of files.conf) and the files in it */
export interface EditableFiles {
    roots: string[];
    files: EditableFile[];
    /** More files than listed */
    truncated?: boolean;
}

/** Applies a TextEdit (without the check of the hashes) */
export function applyTextEdit(text: string, edit: Pick<TextEdit, 'at' | 'remove' | 'insert'>): string {
    const fits =
        Number.isInteger(edit.at) &&
        Number.isInteger(edit.remove) &&
        edit.at >= 0 &&
        edit.remove >= 0 &&
        edit.at + edit.remove <= text.length;
    if (!fits) {
        throw new Error('Die Änderung passt nicht zum Inhalt');
    }
    return text.slice(0, edit.at) + edit.insert + text.slice(edit.at + edit.remove);
}

/** JSON with the keys of every object sorted, without spaces: the same text for the same content on every side */
export function stableJson(value: unknown): string {
    return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sortKeys);
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort()) {
            const v = (value as Record<string, unknown>)[key];
            if (v !== undefined) {
                out[key] = sortKeys(v);
            }
        }
        return out;
    }
    return value;
}

/** Start of a masked secret; the rest is the JSON pointer of the secret in the masked object */
export const SECRET_MASK = '$/bee-secret:';

/** Parts of a JSON pointer ("/native/a~1b" -> ["native", "a/b"]) */
export function pointerParts(path: string): string[] {
    if (path === '') {
        return [];
    }
    if (!path.startsWith('/')) {
        throw new Error(`Kein JSON-Pointer: ${path}`);
    }
    return path
        .slice(1)
        .split('/')
        .map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** JSON pointer of parts */
export function pointerOf(parts: (string | number)[]): string {
    return parts.map(p => `/${String(p).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

/** The value at a JSON pointer; undefined: not there */
export function pointerGet(obj: unknown, path: string): unknown {
    let cur: unknown = obj;
    for (const part of pointerParts(path)) {
        if (Array.isArray(cur)) {
            if (!/^(0|[1-9]\d*)$/.test(part)) {
                return undefined;
            }
            cur = cur[Number(part)];
        } else if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
            cur = (cur as Record<string, unknown>)[part];
        } else {
            return undefined;
        }
    }
    return cur;
}

/**
 * What a change of an instance object may touch: what is below common and native, but not what the installation
 * decides (name, version, where it came from)
 */
export function configPathAllowed(path: string): boolean {
    let parts: string[];
    try {
        parts = pointerParts(path);
    } catch {
        return false;
    }
    if (parts.length < 2 || (parts[0] !== 'common' && parts[0] !== 'native')) {
        return false;
    }
    if (parts.some(p => p === '__proto__' || p === 'constructor' || p === 'prototype')) {
        return false;
    }
    return !(parts[0] === 'common' && ['name', 'version', 'installedVersion', 'installedFrom'].includes(parts[1]));
}

/**
 * Applies the changes to a copy of the object (without the check of `old`): sets the value, or removes the key if
 * `value` is missing; parents that are missing become objects. An element of an array is only replaced, never
 * removed (a change of the length replaces the whole array).
 */
export function applyConfigChanges<T>(obj: T, changes: ConfigChange[]): T {
    const out = JSON.parse(JSON.stringify(obj)) as T;
    for (const change of changes) {
        const parts = pointerParts(change.path);
        if (!parts.length) {
            throw new Error('Das ganze Objekt lässt sich nicht ersetzen');
        }
        let cur: unknown = out;
        for (let i = 0; i < parts.length - 1; i++) {
            const part = parts[i];
            const container = cur as Record<string, unknown>;
            if (Array.isArray(container) && !/^(0|[1-9]\d*)$/.test(part)) {
                throw new Error(`${change.path}: ${part} ist kein Index`);
            }
            const next = container[part];
            if (!next || typeof next !== 'object') {
                container[part] = {};
            }
            cur = container[part];
        }
        const last = parts[parts.length - 1];
        const container = cur as Record<string, unknown>;
        if (Array.isArray(container)) {
            if (!/^(0|[1-9]\d*)$/.test(last) || Number(last) > container.length || !('value' in change)) {
                throw new Error(`${change.path}: ein Element einer Liste lässt sich nur ersetzen`);
            }
            container[Number(last)] = change.value;
        } else if ('value' in change) {
            container[last] = change.value;
        } else {
            delete container[last];
        }
    }
    return out;
}

/** Equal as JSON (order of keys does not matter) */
export function sameJson(a: unknown, b: unknown): boolean {
    return stableJson(a) === stableJson(b);
}

/**
 * The changes from one object to another: per key of an object; an array of the same length per element, of another
 * length as a whole. `old` is the value of `from` there.
 */
export function diffConfig(from: unknown, to: unknown, path: (string | number)[] = []): ConfigChange[] {
    if (sameJson(from, to)) {
        return [];
    }
    const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
    if (isObj(from) && isObj(to)) {
        const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])].sort();
        return keys.flatMap(k => diffConfig(from[k], to[k], [...path, k]));
    }
    if (path.length && Array.isArray(from) && Array.isArray(to) && from.length === to.length) {
        return from.flatMap((v, i) => diffConfig(v, to[i], [...path, i]));
    }
    const change: ConfigChange = { path: pointerOf(path) };
    if (from !== undefined) {
        change.old = from;
    }
    if (to !== undefined) {
        change.value = to;
    }
    return [change];
}

/**
 * JSON pointers of the secrets of an instance object: what encryptedNative (and with `all` also protectedNative)
 * names in native, through arrays (an entry "hosts.password" reaches the password of every row of the table hosts),
 * where there is a string that is not empty; a list of strings there is a list of secrets, as js-controller encrypts
 * each of them
 */
export function secretPaths(obj: unknown, all = true): string[] {
    const o = obj as { native?: unknown; encryptedNative?: unknown; protectedNative?: unknown } | null;
    if (!o || typeof o !== 'object' || !o.native || typeof o.native !== 'object') {
        return [];
    }
    const names = [
        ...(Array.isArray(o.encryptedNative) ? o.encryptedNative : []),
        ...(all && Array.isArray(o.protectedNative) ? o.protectedNative : []),
    ].filter((n): n is string => typeof n === 'string' && !!n);
    const found = new Set<string>();
    const walk = (cur: unknown, rest: string[], at: (string | number)[]): void => {
        if (!cur || typeof cur !== 'object') {
            return;
        }
        if (Array.isArray(cur)) {
            cur.forEach((entry, i) => walk(entry, rest, [...at, i]));
            return;
        }
        const [part, ...more] = rest;
        const next = (cur as Record<string, unknown>)[part];
        if (!more.length) {
            if (typeof next === 'string' && next) {
                found.add(pointerOf([...at, part]));
            } else if (Array.isArray(next)) {
                next.forEach((v, i) => typeof v === 'string' && v && found.add(pointerOf([...at, part, i])));
            }
            return;
        }
        walk(next, more, [...at, part]);
    };
    for (const name of names) {
        walk(o.native, name.split('.'), ['native']);
    }
    return [...found].sort();
}

/** A copy of the instance object with each secret (secretPaths) replaced by SECRET_MASK and its JSON pointer */
export function maskSecrets<T>(obj: T): T {
    const paths = secretPaths(obj);
    if (!paths.length) {
        return obj;
    }
    return applyConfigChanges(
        obj,
        paths.map(path => ({ path, value: `${SECRET_MASK}${path}` })),
    );
}

// ---------------------------------------------------------------- measuring and sending over slow links

/**
 * How the asset is connected, as set in the portal. It gives how often the agent measures and sends
 * (TELEMETRY_PRESETS), and what the portal asks before it moves much data over the link: over radio no scheduled
 * fleet backups, a new profile only after a release for the asset, large downloads only after a question.
 */
export type LinkKind = 'normal' | 'mobile' | 'radio';
export const LINK_KINDS: LinkKind[] = ['normal', 'mobile', 'radio'];

/** What the agent measures, each group with an interval of its own */
export type SampleGroup = 'system' | 'disk' | 'temperature' | 'position' | 'signal' | 'own';
export const SAMPLE_GROUPS: SampleGroup[] = ['system', 'disk', 'temperature', 'position', 'signal', 'own'];

/**
 * The fields of the samples per group, with their decimals (SampleSeries.d), as in StateMessage: uptime in s, load,
 * cpu in percent (the mean since the sample before), memFree and diskFree in bytes (to the megabyte), logErrors since
 * the sample before, sdWrites, temperature in °C, lat and lon in degrees (about a meter), signal. The values of the
 * owner (group own) are "own.<key>" (OwnValue), with the decimals the owner set.
 */
export const SAMPLE_FIELDS: Record<Exclude<SampleGroup, 'own'>, Record<string, number>> = {
    system: { uptime: 0, load: 2, cpu: 1, memFree: -6, logErrors: 0 },
    disk: { diskFree: -6, sdWrites: 0 },
    temperature: { temperature: 1 },
    position: { lat: 5, lon: 5 },
    signal: { signal: 1 },
};

/**
 * How often the agent measures and sends (DesiredMessage.telemetry). It measures each group at whole multiples of
 * its interval on its clock (so that the groups fall on the same times), keeps the samples, also across a restart,
 * and sends them every `send` seconds packed in one state message (StateMessage.samples). Alerts of the monitoring
 * rules, results and replies go at once as before.
 */
export interface TelemetrySettings {
    link: LinkKind;
    /** Seconds between two samples per group; 0: not measured. Position and own values only if the owner allows them */
    sample: Record<SampleGroup, number>;
    /** Seconds between two state messages with the samples collected meanwhile */
    send: number;
    /** A new position only after a move of at least so many meters; 0: at every sample */
    minDistance: number;
    /** Keepalive of MQTT in seconds: how often the connection is checked while nothing else goes over it */
    keepalive: number;
}

/** Choices for the intervals in seconds */
export const SAMPLE_INTERVALS = [0, 60, 300, 900, 1800, 3600, 4 * 3600];
export const SEND_INTERVALS = [60, 300, 900, 1800, 3600, 2 * 3600, 4 * 3600, 6 * 3600, 12 * 3600, 24 * 3600];
export const KEEPALIVE_CHOICES = [60, 120, 300, 600, 1200, 1800, 3600];
export const MIN_DISTANCE_CHOICES = [0, 10, 25, 50, 100, 250, 500, 1000];

/** What the portal proposes per kind of link */
export const TELEMETRY_PRESETS: Record<LinkKind, Omit<TelemetrySettings, 'link'>> = {
    normal: {
        sample: { system: 300, disk: 900, temperature: 300, position: 300, signal: 300, own: 300 },
        send: 300,
        minDistance: 0,
        keepalive: 300,
    },
    mobile: {
        sample: { system: 300, disk: 3600, temperature: 900, position: 300, signal: 900, own: 900 },
        send: 3600,
        minDistance: 50,
        keepalive: 300,
    },
    radio: {
        sample: { system: 900, disk: 3600, temperature: 900, position: 900, signal: 900, own: 900 },
        send: 4 * 3600,
        minDistance: 100,
        keepalive: 1800,
    },
};

/**
 * Settings as both sides take them: a value that is not one of the choices gets the one of the preset of the link.
 * null: no settings (no object, or no known link).
 */
export function normalizeTelemetry(value: unknown): TelemetrySettings | null {
    const v = value as Partial<TelemetrySettings> | null;
    if (!v || typeof v !== 'object' || !LINK_KINDS.includes(v.link as LinkKind)) {
        return null;
    }
    const link = v.link as LinkKind;
    const preset = TELEMETRY_PRESETS[link];
    const pick = (x: unknown, choices: number[], def: number): number =>
        typeof x === 'number' && choices.includes(x) ? x : def;
    const sample = {} as Record<SampleGroup, number>;
    for (const g of SAMPLE_GROUPS) {
        sample[g] = pick((v.sample as Record<string, unknown> | undefined)?.[g], SAMPLE_INTERVALS, preset.sample[g]);
    }
    return {
        link,
        sample,
        send: pick(v.send, SEND_INTERVALS, preset.send),
        minDistance: pick(v.minDistance, MIN_DISTANCE_CHOICES, preset.minDistance),
        keepalive: pick(v.keepalive, KEEPALIVE_CHOICES, preset.keepalive),
    };
}

/** What the agent reports about it (Inventory.telemetry) */
export interface TelemetryInfo {
    /** The values of the owner it measures (set in the instance of bee); empty: none */
    own: OwnValue[];
    /** The owner allows the position (tab Position of the instance of bee) */
    position: boolean;
    /** A state for the signal is set */
    signal: boolean;
    /** The settings it follows: those of the desired state; null: its own (none from the portal) */
    applied: TelemetrySettings | null;
}

/** A value of the owner the agent measures (e.g. the voltage of the battery), see TelemetryInfo */
export interface OwnValue {
    /** In the samples as "own.<key>"; OWN_VALUE_KEY */
    key: string;
    name: string;
    unit?: string;
}
export const OWN_VALUE_KEY = /^[a-z0-9_]{1,32}$/;
export const MAX_OWN_VALUES = 20;

/** Most sample times in one state message; more go in several */
export const MAX_BATCH_SAMPLES = 1440;

/**
 * Values of one field at the times of SampleBatch.t: integers, the value times 10^d (d may be negative: -6 is to the
 * megabyte). The first value as it is, every further one as the difference to the one before that is not null; null:
 * no value at that time. With gzip a day of samples is a few hundred bytes.
 */
export interface SampleSeries {
    d: number;
    v: (number | null)[];
}

/** Samples collected on the device: one time axis, the fields with a value or null at each time */
export interface SampleBatch {
    /** Times on the clock of the device: the first in ms, every further one in seconds after the one before */
    t: number[];
    /** Per field (SAMPLE_FIELDS, "own.<key>") */
    s: Record<string, SampleSeries>;
    /**
     * Samples the agent dropped because its buffer was full (the oldest go first) and no batch reported yet; a batch
     * that does not go out (nothing in it may be sent) leaves the count to the next one
     */
    dropped?: number;
}

/** Bytes over the link since the previous state message */
export interface TrafficCount {
    /** Of the agent: MQTT with TLS, tunnels, its uploads and downloads */
    tx: number;
    rx: number;
    /** Of all network interfaces of the system but loopback, if the agent can read them (Linux: /proc/net/dev) */
    netTx?: number;
    netRx?: number;
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** The times of the samples (ms, ascending) as SampleBatch.t */
export function packTimes(times: number[]): number[] {
    return times.map((t, i) => (i ? Math.round((t - times[i - 1]) / 1000) : Math.round(t)));
}

/** The times in ms back from SampleBatch.t */
export function unpackTimes(t: number[]): number[] {
    const out: number[] = [];
    for (let i = 0; i < t.length; i++) {
        out.push(i ? out[i - 1] + t[i] * 1000 : t[i]);
    }
    return out;
}

/** Values (null, undefined, NaN: none) to integers at d decimals, as differences */
export function packSeries(values: (number | null | undefined)[], d: number): SampleSeries {
    let prev: number | null = null;
    const v = values.map(x => {
        if (!finite(x)) {
            return null;
        }
        const n = Math.round(d >= 0 ? x * 10 ** d : x / 10 ** -d);
        const out = prev === null ? n : n - prev;
        prev = n;
        return out;
    });
    return { d, v };
}

/** The values back from SampleSeries, as many as there are times */
export function unpackSeries(series: SampleSeries, length: number): (number | null)[] {
    const d = Number.isInteger(series?.d) ? series.d : 0;
    const out: (number | null)[] = [];
    let prev: number | null = null;
    for (let i = 0; i < length; i++) {
        const x = series?.v?.[i];
        if (!finite(x)) {
            out.push(null);
            continue;
        }
        const n: number = prev === null ? x : prev + x;
        prev = n;
        out.push(d >= 0 ? Number((n / 10 ** d).toFixed(d)) : n * 10 ** -d);
    }
    return out;
}

/** Samples to one SampleBatch: the times (ms) and per field the decimals and the values at these times */
export function packBatch(
    times: number[],
    fields: Record<string, { d: number; values: (number | null | undefined)[] }>,
): SampleBatch {
    const s: Record<string, SampleSeries> = {};
    for (const [key, f] of Object.entries(fields)) {
        if (f.values.some(finite)) {
            s[key] = packSeries(f.values, f.d);
        }
    }
    return { t: packTimes(times), s };
}

/** A SampleBatch back to times (ms) and the values per field; a broken one gives no times */
export function unpackBatch(batch: SampleBatch): { times: number[]; fields: Record<string, (number | null)[]> } {
    if (!batch || !Array.isArray(batch.t) || !batch.t.every(finite) || batch.t.length > MAX_BATCH_SAMPLES) {
        return { times: [], fields: {} };
    }
    const times = unpackTimes(batch.t);
    const fields: Record<string, (number | null)[]> = {};
    for (const [key, series] of Object.entries(batch.s ?? {})) {
        fields[key] = unpackSeries(series, times.length);
    }
    return { times, fields };
}

/**
 * Offline update from a USB stick (server from December 2026, ioBroker.bee from 0.13.0). For a profile the portal builds
 * a folder OFFLINE_DIR with everything its assets need without internet: the npm packages of the target versions with
 * all their dependencies and those of the versions installed now (for the rollback), packages of the server
 * (ProfileAdapter.tarball), the Node.js packages of NodeSource, js-controller and the updates of the operating system if
 * asked for. The agent finds the folder on a stick, checks it, copies what its asset needs and offers the npm packages
 * to npm as a registry on 127.0.0.1 while the job runs.
 *
 * In the folder:
 * - manifest.json: OfflineManifest
 * - manifest.sig: signature of the bytes of manifest.json (RSA, SHA-256), base64
 * - signer.crt: certificate of the signing key, issued by the CA of the server with the extended key usage codeSigning,
 *   which no certificate of a device or of the broker has
 * - npm/<name>/index.json: the document of the package as the registry sends it (abbreviated), only the versions on
 *   the stick; npm/<name>/-/<name without scope>-<version>.tgz: the packages (offlinePackageFile)
 * - packages/<sha256>.tgz: packages of the server (ProfileAdapter.tarball of OfflineAsset.desired)
 * - node/<file>.deb: Node.js (OfflineDeb)
 * - os/<assetId>/Packages and os/<assetId>/Release: a flat apt source per asset with its updates of the operating
 *   system (OfflineOs); os/pool/<sha256>.deb: the packages of all assets
 * - LIESMICH.txt: what it is and how to use it
 */
export const OFFLINE_DIR = 'beekeeper-update';
export const OFFLINE_FORMAT = 1;
/** Extended key usage codeSigning: only the certificate of an update folder has it */
export const OID_CODE_SIGNING = '1.3.6.1.5.5.7.3.3';

/** Path of the npm package name@version in the folder, e.g. "npm/@iobroker/adapter-core/-/adapter-core-3.2.3.tgz" */
export function offlinePackageFile(name: string, version: string): string {
    return `npm/${name}/-/${name.replace(/^@[^/]+\//, '')}-${version}.tgz`;
}

/** Path of the document of the npm package in the folder */
export function offlinePackument(name: string): string {
    return `npm/${name}/index.json`;
}

/** "name@version" (also "@scope/name@version") to name and version */
export function splitPackageKey(key: string): { name: string; version: string } | null {
    const at = key.lastIndexOf('@');
    return at > 0 ? { name: key.slice(0, at), version: key.slice(at + 1) } : null;
}

export interface OfflineAsset {
    assetId: string;
    /** The device (certificate) the stick is for: the agent finds itself by it */
    deviceId: string;
    name: string;
    /**
     * Its desired state with the profile of the stick, as the server built it with the folder (also when the profile
     * waits for a release over radio). The agent takes it when its own desired state is older than the stick; with the
     * same profile as its own desired state the stick is only the source of the packages.
     */
    desired: DesiredMessage;
    /**
     * npm packages it needs, "name@version": the versions it gets, the installed ones of what changes (rollback), and
     * their dependencies
     */
    packages: string[];
    /** Installed adapters whose version is not on the stick (not on npm): going back to them needs the internet */
    missing?: string[];
    /** Updates of the operating system (built with them, from Inventory.dpkg); missing: none for this asset */
    os?: OfflineOs;
}

/**
 * Updates of the operating system for one asset: the newer versions of its Debian packages from its own apt sources
 * (Inventory.dpkg), and the packages they need besides; not nodejs (JobStep node) and not what is on hold. In the folder
 * a flat apt source <dir>/Packages with <dir>/Release (Filename relative to "os"), the files in os/pool/. The agent
 * installs them with apt-get full-upgrade from this source alone (JobStep os), after a simulation: apt removes
 * nothing, and what it wants is on the stick, else nothing changes. Recommended packages that would be new stay out.
 */
export interface OfflineOs {
    /** Directory of the source in the folder, e.g. "os/ast_1a2b3c" */
    dir: string;
    packages: OfflineOsPackage[];
    /** A kernel or the firmware of the Raspberry Pi is among them (OS_KERNEL_PACKAGE) */
    kernel: boolean;
    /**
     * Restart the operating system after the job when it needs it (a kernel came, or /run/reboot-required), as chosen
     * when the folder was built
     */
    reboot: boolean;
}

export interface OfflineOsPackage {
    /** As in DpkgInfo.packages: "name", or "name:arch" for another architecture */
    name: string;
    version: string;
    /** The installed version; missing: a new package (a dependency) */
    from?: string;
    /** Path in the folder, e.g. "os/pool/<sha256>.deb" */
    file: string;
}

/** Node.js from NodeSource (package nodejs) */
export interface OfflineDeb {
    /** As dpkg names the architecture: arm64, armhf, amd64 */
    arch: string;
    /** Version of the package, e.g. "22.12.0-1nodesource1" */
    version: string;
    /** Path in the folder, e.g. "node/nodejs_22.12.0-1nodesource1_arm64.deb" */
    file: string;
}

export interface OfflineManifest {
    format: number;
    id: string;
    tenantId: string;
    createdAt: number;
    /** Address of the portal that built it, for the display */
    server: string;
    profile: { id: string; name: string; hash: string };
    assets: OfflineAsset[];
    /**
     * Node.js for the step to the major line of the profile (DesiredProfile.node), per architecture of the assets that
     * need it: the newest package of that line, and the ones installed now (rollback). Empty: no asset needs it.
     */
    node: OfflineDeb[];
    /**
     * js-controller to this version (only upwards, before the adapters, JobStep action controller); its npm packages
     * are in OfflineAsset.packages. null: the stick leaves js-controller as it is.
     */
    jsController: string | null;
    /** SHA-256 (hex) of every other file in the folder by its path, e.g. "npm/semver/index.json" */
    files: Record<string, string>;
}

/** What the agent does with an update folder (StateMessage.offline) */
export interface OfflineStatus {
    /** OfflineManifest.id; missing if the folder cannot be read */
    id?: string;
    profileId?: string;
    profileHash?: string;
    /**
     * invalid: damaged, or not signed by the server of the agent; foreign: not for this asset; older: another profile
     * than the desired state of the server, which is newer than the stick (it waits: over radio the server releases the
     * profile of a stick it built for the asset); copying: copies what the asset needs; ready: copied, the stick may
     * go; running: the job installs from it; done, failed: how the job ended
     */
    state: 'invalid' | 'foreign' | 'older' | 'copying' | 'ready' | 'running' | 'done' | 'failed';
    detail?: string;
}

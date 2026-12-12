import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';
import type { DesiredMessage, JobState, JobStep } from './protocol';
import { CONTROLLER_STATUS, CONTROLLER_VERDICT, controllerUnit } from './controller';
import { NODE_STATUS, NODE_VERDICT, nodeUnit, readNodeStatus, readVerdict, writeVerdict } from './node';
import { OS_LOG, OS_STATUS, osUnit, type OsStatus } from './osUpdate';
import { rollbackPlan } from './planner';
import type { RunnerFile } from '../runner';
import { readJson, writeJsonAtomic } from './util';

/**
 * Job lifecycle on the installation: backup -> rollout -> verify -> done, or rollback -> blocked.
 * The job is persisted, so a restart of the adapter (e.g. during its own update) continues
 * where it left off. The actual CLI work runs in the detached runner.
 * A step for Node.js (phase node) runs between backup and the adapters as a script as root, see node.ts; one for
 * js-controller (phase controller, only from a USB stick) after it in the same way, see controller.ts. The updates of
 * the operating system (phase os, only from a USB stick) come before both, also as a script as root, which does not
 * stop ioBroker, see osUpdate.ts.
 */

export type JobPhase = 'apply' | 'os' | 'node' | 'controller' | 'verify' | 'rollback' | 'finished';

/** A script as root: its unit, its start, the instances that ran before (none for the operating system) */
export interface ScriptRun {
    unit: string;
    startedAt: number;
    instances: string[];
}

export interface JobFile {
    key: string;
    profileId: string;
    profileName: string;
    profileHash: string;
    retry: number;
    targets: Record<string, string | null>;
    state: JobState;
    detail: string;
    steps: JobStep[];
    phase: JobPhase;
    createdAt: number;
    verifyStartedAt?: number;
    failure?: string;
    /** Rollback was caused by the emergency stop: wait instead of blocking */
    halted?: boolean;
    /** Packages of the server per adapter, for the runner after the step for Node.js */
    files?: Record<string, string>;
    /** Step for Node.js: unit of the script, its start, instances that ran before */
    node?: ScriptRun;
    /** Step for js-controller, the same */
    controller?: ScriptRun;
    /** Step for the operating system, the same */
    os?: ScriptRun;
    /**
     * The updates of the operating system of the stick (OfflineOs): their source in the copy (e.g. "os/ast_1") and
     * whether the stick allows a restart after the job
     */
    osUpdate?: { dir: string; reboot: boolean };
    /** The step os asks for a restart of the system after the job, and the stick allows it */
    osReboot?: boolean;
    /** The packages come from the copy of a USB stick (OfflineManifest.id, the directory of the copy) */
    offline?: { id: string; dir: string };
    /** What the job leaves as it is and why (e.g. js-controller on a system with several hosts), for the result */
    note?: string;
}

export interface JobDeps {
    dataDir: string;
    iobrokerJs: string;
    cwd: string;
    log: ioBroker.Logger;
    verifySeconds: number;
    startTimeoutSeconds: number;
    report: (job: JobFile) => Promise<void>;
    installed: () => Promise<Record<string, string>>;
    /** enabled instances of an adapter and whether they are alive */
    instancesOf: (adapter: string) => Promise<{ id: string; alive: boolean }[]>;
    /** error log lines of the given adapters since ts */
    errorsSince: (ts: number, adapters: string[]) => { from: string; message: string }[];
    onFinished: (job: JobFile, result: 'done' | 'blocked' | 'waiting') => Promise<void>;
    /** Instances that run now (enabled daemons of this host) */
    running: () => Promise<string[]>;
    /**
     * Starts the script for Node.js (launchNodeUpdate); throws if it did not start. With debs (the packages of Node.js
     * of a USB stick) it installs from there.
     */
    launchNode: (target: string, unit: string, waitSeconds: number, debs?: string) => Promise<void>;
    /** Starts the script for js-controller from the copy of a stick (launchControllerUpdate); throws if not */
    launchController?: (target: string, unit: string, waitSeconds: number, offline: string) => Promise<void>;
    /**
     * Starts the script for the operating system from the copy of a stick (launchOsUpdate); throws if not
     *
     * @param unit name of the unit
     * @param offline the copy of the update folder
     * @param source the source of this asset in it (OfflineOs.dir)
     */
    launchOs?: (unit: string, offline: string, source: string) => Promise<void>;
    /** The version of js-controller installed now (in node_modules) */
    controllerVersion?: () => string | null;
    /** Whether the unit of the script still runs */
    unitActive: (unit: string) => Promise<boolean>;
}

function pidAlive(pid: number | undefined): boolean {
    if (!pid) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

/** What differs between the scripts for Node.js and js-controller */
interface ScriptKind {
    action: 'node' | 'controller';
    status: string;
    verdict: string;
    log: string;
    /** "Node.js 22", "js-controller 7.0.7" */
    name: (version: string) => string;
    /** What runs now: process.version, the installed js-controller */
    now: () => string;
    /** Whether that is the version of the step */
    reached: (step: JobStep) => boolean;
    unit: () => string;
    launch: (step: JobStep, unit: string, waitSeconds: number) => Promise<void>;
}

export class JobManager {
    job: JobFile | null = null;
    private readonly jobFile: string;
    private readonly runnerFile: string;
    readonly haltFile: string;
    private busy = false;
    private readonly kinds: Record<'node' | 'controller', ScriptKind>;

    constructor(private readonly deps: JobDeps) {
        this.jobFile = join(deps.dataDir, 'job.json');
        this.runnerFile = join(deps.dataDir, 'runner.json');
        this.haltFile = join(deps.dataDir, 'halt');
        const controllerNow = (): string => deps.controllerVersion?.() ?? 'unbekannt';
        this.kinds = {
            node: {
                action: 'node',
                status: NODE_STATUS,
                verdict: NODE_VERDICT,
                log: 'node-update.log',
                name: v => `Node.js ${v}`,
                now: () => process.version,
                reached: step => String(semver.major(process.version)) === step.to,
                unit: () => nodeUnit(),
                launch: (step, unit, wait) =>
                    deps.launchNode(
                        step.to!,
                        unit,
                        wait,
                        this.job?.offline ? join(this.job.offline.dir, 'node') : undefined,
                    ),
            },
            controller: {
                action: 'controller',
                status: CONTROLLER_STATUS,
                verdict: CONTROLLER_VERDICT,
                log: 'controller-update.log',
                name: v => `js-controller ${v}`,
                now: controllerNow,
                reached: step => controllerNow() === step.to,
                unit: () => controllerUnit(),
                launch: (step, unit, wait) => {
                    if (!deps.launchController || !this.job?.offline) {
                        return Promise.reject(new Error('nur mit der Kopie eines USB-Sticks möglich'));
                    }
                    return deps.launchController(step.to!, unit, wait, this.job.offline.dir);
                },
            },
        };
    }

    async load(): Promise<void> {
        this.job = await readJson<JobFile>(this.jobFile);
        if (this.job?.phase === 'finished') {
            this.job = null;
        }
    }

    isActive(): boolean {
        return !!this.job && this.job.phase !== 'finished';
    }

    private async save(): Promise<void> {
        if (this.job) {
            await writeJsonAtomic(this.jobFile, this.job);
        }
    }

    private async setState(state: JobState, detail: string): Promise<void> {
        if (!this.job) {
            return;
        }
        const changed = this.job.state !== state || this.job.detail !== detail;
        this.job.state = state;
        this.job.detail = detail;
        await this.save();
        if (changed) {
            await this.deps.report(this.job);
        }
    }

    async setHalt(halt: boolean): Promise<void> {
        if (halt) {
            await writeJsonAtomic(this.haltFile, { ts: Date.now() });
        } else {
            await rm(this.haltFile, { force: true });
        }
    }

    private async spawnRunner(
        mode: RunnerFile['mode'],
        steps: JobStep[],
        files?: Record<string, string>,
    ): Promise<void> {
        const offline = this.job?.offline;
        const file: RunnerFile = {
            mode,
            steps,
            ...(files && Object.keys(files).length ? { files } : {}),
            // the rollback takes the old versions from the stick as well
            ...(offline
                ? { offline: { dir: offline.dir, cache: join(this.deps.dataDir, 'offline', 'npm-cache') } }
                : {}),
            iobroker: this.deps.iobrokerJs,
            cwd: this.deps.cwd,
            haltFile: this.haltFile,
            logFile: join(this.deps.dataDir, 'runner.log'),
            phase: 'start',
        };
        await writeJsonAtomic(this.runnerFile, file);
        const child = spawn(process.execPath, [join(__dirname, '..', 'runner.js'), this.runnerFile], {
            detached: true,
            stdio: 'ignore',
            cwd: this.deps.cwd,
            windowsHide: true,
        });
        child.unref();
        this.deps.log.info(
            `Runner started (${mode}, ${steps.length} steps${offline ? `, packages of the USB stick ${offline.id}` : ''}, pid ${child.pid})`,
        );
    }

    /**
     * Starts a job
     *
     * @param desired desired state
     * @param steps plan
     * @param withBackup backup first
     * @param files local packages per adapter instead of npm (the rollback takes npm)
     * @param opts a job from the copy of a USB stick, and what it leaves as it is
     * @param opts.offline the copy of a stick
     * @param opts.offline.id OfflineManifest.id
     * @param opts.offline.dir the directory of the copy
     * @param opts.note for the result, e.g. why js-controller stays
     * @param opts.os the updates of the operating system of the stick: their source in the copy, whether a restart
     *     after the job is allowed
     * @param opts.os.dir OfflineOs.dir
     * @param opts.os.reboot OfflineOs.reboot
     */
    async start(
        desired: DesiredMessage,
        steps: JobStep[],
        withBackup: boolean,
        files: Record<string, string> = {},
        opts: { offline?: { id: string; dir: string }; note?: string; os?: { dir: string; reboot: boolean } } = {},
    ): Promise<void> {
        const profile = desired.profile!;
        const all: JobStep[] = withBackup ? [{ action: 'backup', status: 'pending' }, ...steps] : steps;
        this.job = {
            key: `${profile.hash}:${desired.retry}`,
            profileId: profile.id,
            profileName: profile.name,
            profileHash: profile.hash,
            retry: desired.retry,
            targets: Object.fromEntries(steps.filter(s => s.adapter).map(s => [s.adapter!, s.to ?? null])),
            state: 'preflight',
            detail: '',
            steps: all,
            phase: 'apply',
            createdAt: Date.now(),
            ...(Object.keys(files).length ? { files } : {}),
            ...(opts.offline ? { offline: opts.offline } : {}),
            ...(opts.note ? { note: opts.note } : {}),
            ...(opts.os ? { osUpdate: opts.os } : {}),
        };
        await this.save();
        await this.spawnRunner('apply', all, files);
        await this.setState(withBackup ? 'backup' : 'rollout', withBackup ? 'Sicherung wird erstellt' : 'Ausrollen');
    }

    /** Called periodically while a job is active */
    async poll(): Promise<void> {
        if (!this.job || this.busy) {
            return;
        }
        this.busy = true;
        try {
            if (this.job.phase === 'apply' || this.job.phase === 'rollback') {
                await this.pollRunner();
            } else if (this.job.phase === 'os') {
                await this.pollOs();
            } else if (this.job.phase === 'node' || this.job.phase === 'controller') {
                await this.pollScript(this.kinds[this.job.phase]);
            } else if (this.job.phase === 'verify') {
                await this.verify();
            }
        } catch (e) {
            this.deps.log.error(`Job: ${e.stack || e.message}`);
        } finally {
            this.busy = false;
        }
    }

    private async pollRunner(): Promise<void> {
        const job = this.job!;
        const runner = await readJson<RunnerFile>(this.runnerFile);
        if (!runner) {
            return;
        }
        const finished =
            runner.phase === 'done' ||
            runner.phase === 'failed' ||
            runner.phase === 'halted' ||
            runner.phase === 'os' ||
            runner.phase === 'node' ||
            runner.phase === 'controller';
        if (!finished && runner.phase === 'running' && !pidAlive(runner.pid)) {
            // runner died (power loss, reboot)
            runner.phase = 'failed';
            runner.error = 'Ausführung wurde unterbrochen (Neustart oder Stromausfall)';
        } else if (!finished) {
            if (job.phase === 'apply') {
                job.steps = runner.steps;
                const current = runner.steps.find(s => s.status === 'running');
                if (current?.action === 'backup') {
                    await this.setState('backup', 'Sicherung wird erstellt');
                } else if (current) {
                    await this.setState('rollout', `${current.action} ${current.adapter} ${current.to ?? ''}`.trim());
                }
            }
            return;
        }

        if (job.phase === 'apply') {
            job.steps = runner.steps;
            if (runner.phase === 'os') {
                await this.startOs();
            } else if (runner.phase === 'node' || runner.phase === 'controller') {
                await this.startScript(this.kinds[runner.phase]);
            } else if (runner.phase === 'done') {
                job.phase = 'verify';
                job.verifyStartedAt = Date.now();
                await this.setState('verify', 'Instanzen und Log werden geprüft');
            } else {
                await this.startRollback(
                    runner.phase === 'halted' ? 'Not-Aus während des Rollouts' : runner.error || 'Fehler',
                    runner.phase === 'halted',
                );
            }
            return;
        }
        // rollback finished
        const ok = runner.phase === 'done';
        const detail = `${job.failure}; ${ok ? 'vorheriger Stand wiederhergestellt' : `Rollback unvollständig (${runner.error}), Sicherung vorhanden`}`;
        for (const s of runner.steps) {
            const original = job.steps.find(o => o.adapter === s.adapter && o.status === 'ok');
            if (original) {
                original.status = s.status === 'ok' ? 'skipped' : 'error';
                original.detail = s.status === 'ok' ? 'zurückgerollt' : `Rollback: ${s.detail || 'fehlgeschlagen'}`;
            }
        }
        await this.finish(job.halted && ok ? 'waiting' : 'blocked', detail);
    }

    /** Time the agent gives the instances under the new Node.js; the script waits 15 minutes longer */
    private get nodeWaitSeconds(): number {
        return Math.max(this.deps.startTimeoutSeconds, 600);
    }

    private async startScript(kind: ScriptKind): Promise<void> {
        const job = this.job!;
        const step = job.steps.find(s => s.action === kind.action && s.status === 'pending')!;
        step.status = 'running';
        step.ts = Date.now();
        job.phase = kind.action;
        const run: ScriptRun = { unit: kind.unit(), startedAt: Date.now(), instances: await this.deps.running() };
        job[kind.action] = run;
        // saved before: the script stops ioBroker and with it this process
        await this.setState('rollout', `${kind.name(step.to!)} wird installiert, ioBroker startet dafür neu`);
        try {
            await kind.launch(step, run.unit, this.nodeWaitSeconds + 900);
        } catch (e) {
            await this.scriptFailed(kind, `${kind.name(step.to!)} nicht gestartet: ${e.message}`);
        }
    }

    /** The script for Node.js or js-controller runs, or ran while this process was gone */
    private async pollScript(kind: ScriptKind): Promise<void> {
        const job = this.job!;
        const step = job.steps.find(s => s.action === kind.action)!;
        const run = job[kind.action]!;
        const dir = this.deps.dataDir;
        const status = await readNodeStatus(dir, kind.status);
        if (status?.state === 'restored') {
            await this.scriptFailed(
                kind,
                `${kind.name(step.to!)}: ${status.detail}; ${kind.name(step.from!)} wiederhergestellt`,
            );
            return;
        }
        if (status?.state === 'failed') {
            await this.scriptFailed(kind, `${kind.name(step.to!)}: ${status.detail}`);
            return;
        }
        const verdict = await readVerdict(dir, kind.verdict);
        if (status?.state === 'ok' || verdict?.ok) {
            await this.scriptDone(kind);
            return;
        }
        const interrupted = `${kind.name(step.to!)}: Skript wurde unterbrochen, jetzt läuft ${kind.name(kind.now())}; siehe ${kind.log}`;
        if (status?.state !== 'waiting') {
            // running: the script works (this process normally does not live that long)
            if (Date.now() - run.startedAt > 60_000 && !(await this.deps.unitActive(run.unit))) {
                await this.scriptFailed(kind, interrupted);
            }
            return;
        }
        if (verdict) {
            // negative: the script goes back to the old version and restarts ioBroker
            return;
        }
        if (!(await this.deps.unitActive(run.unit))) {
            await this.scriptFailed(kind, interrupted);
            return;
        }
        if (!kind.reached(step)) {
            await writeVerdict(
                dir,
                false,
                kind.action === 'node'
                    ? `Der Agent läuft weiter unter Node.js ${process.version}`
                    : `Installiert ist ${kind.name(kind.now())} statt ${step.to}`,
                kind.verdict,
            );
            return;
        }
        const running = new Set(await this.deps.running());
        const down = run.instances.filter(id => !running.has(id));
        const now = kind.name(kind.now());
        if (!down.length) {
            await writeVerdict(dir, true, '', kind.verdict);
            await this.scriptDone(kind);
        } else if (Date.now() - status.ts > this.nodeWaitSeconds * 1000) {
            await writeVerdict(
                dir,
                false,
                `${kind.action === 'node' ? 'Unter' : 'Mit'} ${now} laufen nicht: ${down.join(', ')}`,
                kind.verdict,
            );
            await this.setState('rollout', `Instanzen starten nicht, zurück zu ${kind.name(step.from!)}`);
        } else {
            await this.setState('rollout', `${now}: warte auf ${down.join(', ')}`);
        }
    }

    /** Node.js or js-controller is new: the rest of the steps, or the verification */
    private async scriptDone(kind: ScriptKind): Promise<void> {
        const job = this.job!;
        const step = job.steps.find(s => s.action === kind.action)!;
        const now = kind.now();
        step.status = 'ok';
        step.detail = `${step.from} → ${now}`;
        this.deps.log.info(`${kind.name('updated:')} ${step.detail}`);
        await this.continueAfterScript(kind.name(now));
    }

    /**
     * A script as root is done: the runner again for the steps left, or the verification
     *
     * @param done what is new, for the state, e.g. "Node.js 22.12.0"
     */
    private async continueAfterScript(done: string): Promise<void> {
        const job = this.job!;
        if (job.steps.some(s => s.status === 'pending')) {
            job.phase = 'apply';
            await this.save();
            await this.spawnRunner('apply', job.steps, job.files);
            await this.setState('rollout', `${done}, weiter mit den Adaptern`);
        } else {
            job.phase = 'verify';
            job.verifyStartedAt = Date.now();
            await this.setState('verify', 'Instanzen und Log werden geprüft');
        }
    }

    /** The runner stopped at the step for the operating system: the script from the copy of the stick */
    private async startOs(): Promise<void> {
        const job = this.job!;
        const step = job.steps.find(s => s.action === 'os' && s.status === 'pending')!;
        step.status = 'running';
        step.ts = Date.now();
        job.phase = 'os';
        job.os = { unit: osUnit(), startedAt: Date.now(), instances: [] };
        // the status of an earlier job must not count for this one
        await rm(join(this.deps.dataDir, OS_STATUS), { force: true });
        const n = step.to === '1' ? '1 Paket wird' : `${step.to} Pakete werden`;
        await this.setState('rollout', `Betriebssystem: ${n} eingespielt`);
        try {
            if (!this.deps.launchOs || !job.offline || !job.osUpdate) {
                throw new Error('nur mit der Kopie eines USB-Sticks möglich');
            }
            this.deps.log.info(`Operating system: ${step.to} packages from the USB stick (${job.osUpdate.dir})`);
            await this.deps.launchOs(job.os.unit, job.offline.dir, job.osUpdate.dir);
        } catch (e) {
            await this.osFailed(`Betriebssystem nicht gestartet: ${e.message}`);
        }
    }

    /** The script for the operating system runs, or ran while this process was gone; it does not stop ioBroker */
    private async pollOs(): Promise<void> {
        const job = this.job!;
        const run = job.os!;
        const status = await readJson<OsStatus>(join(this.deps.dataDir, OS_STATUS));
        if (status?.state === 'ok') {
            await this.osDone(status);
            return;
        }
        if (status?.state === 'failed') {
            await this.osFailed(`Betriebssystem: ${status.detail}`);
            return;
        }
        if (Date.now() - run.startedAt > 60_000 && !(await this.deps.unitActive(run.unit))) {
            await this.osFailed(`Betriebssystem: Skript wurde unterbrochen; siehe ${OS_LOG}`);
            return;
        }
        if (status?.detail) {
            await this.setState('rollout', `Betriebssystem: ${status.detail}`);
        }
    }

    /** The packages are installed: on with the rest; a restart, if needed, comes after the job */
    private async osDone(status: OsStatus): Promise<void> {
        const job = this.job!;
        const step = job.steps.find(s => s.action === 'os')!;
        step.status = 'ok';
        step.detail = status.detail || `${step.to} ${step.to === '1' ? 'Paket' : 'Pakete'} aktualisiert`;
        job.osReboot = !!status.reboot && !!job.osUpdate?.reboot;
        if (status.reboot) {
            const reboot = job.osReboot
                ? 'Betriebssystem: Neustart nach dem Auftrag'
                : 'Betriebssystem: Neustart nötig, vom Stick nicht freigegeben';
            job.note = job.note ? `${job.note}; ${reboot}` : reboot;
        }
        this.deps.log.info(`Operating system updated: ${step.detail}${status.reboot ? ' (needs a restart)' : ''}`);
        await this.continueAfterScript('Betriebssystem aktualisiert');
    }

    /**
     * The script for the operating system failed: the rest of the job stays as it is (it came first; apt may have
     * installed a part of the packages, it has no way back)
     */
    private async osFailed(reason: string): Promise<void> {
        const job = this.job!;
        const step = job.steps.find(s => s.action === 'os')!;
        step.status = 'error';
        step.detail = reason;
        job.steps.filter(s => s.status === 'pending').forEach(s => (s.status = 'skipped'));
        job.failure = reason;
        this.deps.log.warn(reason);
        await this.finish('blocked', reason);
    }

    /**
     * Nothing after the backup has changed (the script went back to the old version, if it got so far); a step for
     * Node.js before stays
     */
    private async scriptFailed(kind: ScriptKind, reason: string): Promise<void> {
        const job = this.job!;
        const step = job.steps.find(s => s.action === kind.action)!;
        step.status = 'error';
        step.detail = reason;
        job.steps.filter(s => s.status === 'pending').forEach(s => (s.status = 'skipped'));
        job.failure = reason;
        this.deps.log.warn(reason);
        await this.finish('blocked', reason);
    }

    private async startRollback(reason: string, halted = false): Promise<void> {
        const job = this.job!;
        job.failure = reason;
        job.halted = halted;
        const steps = rollbackPlan(job.steps);
        if (!steps.length) {
            await this.finish(halted ? 'waiting' : 'blocked', `${reason}; keine Änderung erfolgt`);
            return;
        }
        job.phase = 'rollback';
        await this.save();
        await this.spawnRunner('rollback', steps);
        await this.setState('rollback', reason);
    }

    private async verify(): Promise<void> {
        const job = this.job!;
        const elapsed = (Date.now() - (job.verifyStartedAt ?? Date.now())) / 1000;
        const installed = await this.deps.installed();
        for (const [name, version] of Object.entries(job.targets)) {
            if ((installed[name] ?? null) !== version) {
                await this.startRollback(
                    `${name}: installiert ${installed[name] ?? 'nichts'}, erwartet ${version ?? 'entfernt'}`,
                );
                return;
            }
        }
        const changed = Object.entries(job.targets)
            .filter(([, v]) => v)
            .map(([n]) => n);
        const errors = this.deps.errorsSince(job.verifyStartedAt!, changed);
        if (errors.length) {
            await this.startRollback(`Fehler im Log von ${errors[0].from}: ${errors[0].message.slice(0, 200)}`);
            return;
        }
        const down: string[] = [];
        for (const name of changed) {
            for (const inst of await this.deps.instancesOf(name)) {
                if (!inst.alive) {
                    down.push(inst.id);
                }
            }
        }
        if (down.length) {
            if (elapsed > this.deps.startTimeoutSeconds) {
                await this.startRollback(`Instanz ${down.join(', ')} startet nach dem Update nicht`);
            }
            return;
        }
        if (elapsed >= this.deps.verifySeconds) {
            const n = job.steps.filter(s => s.action !== 'backup').length;
            await this.finish(
                'done',
                `${n} Schritte erfolgreich, Instanzen laufen, keine neuen Fehler im Log${job.note ? `; ${job.note}` : ''}`,
            );
        }
    }

    private async finish(result: 'done' | 'blocked' | 'waiting', detail: string): Promise<void> {
        const job = this.job!;
        job.phase = 'finished';
        await this.setState(result === 'waiting' ? 'waiting' : result, detail);
        await this.deps.onFinished(job, result);
        this.job = null;
        if (existsSync(this.runnerFile)) {
            await rm(this.runnerFile, { force: true });
        }
    }
}

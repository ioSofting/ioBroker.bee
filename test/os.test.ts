import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { JobManager, type JobDeps, type JobFile } from '../src/lib/jobs';
import { isEntry, neededFiles } from '../src/lib/offline';
import { newerOsPackages, osBlockers, osPlan, osUnit, rebootText } from '../src/lib/osUpdate';
import { computePlan, rollbackPlan } from '../src/lib/planner';
import type { DesiredMessage, JobStep, OfflineAsset, OfflineManifest, OfflineOs } from '../src/lib/protocol';
import { cliArgs, type RunnerFile } from '../src/runner';

const temp = mkdtempSync(join(tmpdir(), 'bee-os-'));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, silly: () => {}, level: 'info' };

const desired = (): DesiredMessage => ({
    v: 1,
    ts: 1,
    assetId: 'ast_1',
    mode: 'managed',
    profile: {
        id: 'p',
        name: 'P',
        hash: 'h',
        jsController: '7.0.7',
        node: '22',
        adapters: { admin: { version: '7.7.2' }, bee: { version: '0.13.0' } },
    },
    tolerated: [],
    remove: [],
    retry: 0,
});

const pool = (n: number): string => `os/pool/${String(n).repeat(64).slice(0, 64)}.deb`;

const OS: OfflineOs = {
    dir: 'os/ast_1',
    packages: [
        { name: 'openssl', version: '3.0.15-1~deb12u1', from: '3.0.14-1~deb12u2', file: pool(1) },
        { name: 'libc6:armhf', version: '2.36-9+deb12u9', from: '2.36-9+deb12u8', file: pool(2) },
        { name: 'linux-image-6.1.0-28-arm64', version: '6.1.119-1', file: pool(3) },
    ],
    kernel: true,
    reboot: true,
};

describe('os: plan', () => {
    const show = (plan: JobStep[]): string[] =>
        plan.map(s => `${s.action} ${s.adapter ?? '-'} ${s.from ?? '-'} ${s.to ?? '-'}`);

    it('puts the operating system before Node.js, js-controller and the adapters', () => {
        const plan = computePlan(desired(), { admin: '7.6.17', bee: '0.13.0' }, 'bee', undefined, 'v20.18.1', {
            nodeAvailable: () => true,
            controller: { from: '7.0.6', to: '7.0.7' },
            os: { count: 37 },
        });
        assert.deepEqual(show(plan), [
            'os - - 37',
            'node - v20.18.1 22',
            'controller - 7.0.6 7.0.7',
            'upgrade admin 7.6.17 7.7.2',
        ]);
        assert.deepEqual(plan[0], { action: 'os', from: null, to: '37', status: 'pending' });
        assert.deepEqual(cliArgs(plan[0]), [], 'not with the CLI');
        // only the operating system: a job all the same
        assert.deepEqual(
            show(computePlan(desired(), { admin: '7.7.2', bee: '0.13.0' }, 'bee', undefined, 'v22.12.0', { os: { count: 3 } })),
            ['os - - 3'],
        );
        assert.deepEqual(computePlan(desired(), { admin: '7.7.2', bee: '0.13.0' }, 'bee', undefined, 'v22.12.0', { os: { count: 0 } }), []);
    });

    it('a rollback keeps the operating system', () => {
        const steps: JobStep[] = [
            { action: 'backup', status: 'ok' },
            { action: 'os', from: null, to: '37', status: 'ok' },
            { action: 'upgrade', adapter: 'admin', from: '7.6.17', to: '7.7.2', status: 'ok' },
        ];
        assert.deepEqual(
            rollbackPlan(steps).map(s => `${s.action} ${s.adapter}`),
            ['downgrade admin'],
        );
    });

    it('takes the packages newer than the installed ones, and says why the system stays', () => {
        const installed = { openssl: '3.0.14-1~deb12u2', 'libc6:armhf': '2.36-9+deb12u9', 'linux-image-6.1.0-27-arm64': '6.1.115-1' };
        assert.deepEqual(
            newerOsPackages(OS.packages, installed).map(p => p.name),
            ['openssl', 'linux-image-6.1.0-28-arm64'],
            'libc6 has the version already, the new kernel is a new package',
        );
        assert.deepEqual(osPlan({ packages: OS.packages, installed, blockers: [] }), { os: { count: 2 } });
        assert.deepEqual(osPlan({ packages: [], installed, blockers: [] }), {});
        // the system has them already, or only a dependency is left
        assert.deepEqual(
            osPlan({ packages: OS.packages, installed: { ...installed, openssl: '3.0.15-1~deb12u1' }, blockers: [] }),
            {},
        );
        assert.deepEqual(
            osPlan({ packages: OS.packages, installed, blockers: ['kein Debian (dpkg fehlt)'] }),
            { note: 'Betriebssystem bleibt: kein Debian (dpkg fehlt)' },
        );
        assert.match(osPlan({ packages: OS.packages, installed: null, blockers: [] }).note!, /^Betriebssystem bleibt: /);

        assert.deepEqual(osBlockers({ platform: 'win32', dpkg: false, systemd: false, sudo: false }), [
            'nur unter Linux möglich',
        ]);
        assert.deepEqual(osBlockers({ platform: 'linux', dpkg: true, systemd: true, sudo: true }), []);
        assert.deepEqual(osBlockers({ platform: 'linux', dpkg: false, systemd: false, sudo: false }), [
            'kein Debian (dpkg fehlt)',
            'kein systemd (Docker?)',
            'kein sudo ohne Passwort für systemd-run (Installation mit --hardened?)',
        ]);
        assert.match(osUnit(), /^bee-os-\d+$/);
        assert.equal(rebootText('6.1.0-27-arm64', '6.1.0-28-arm64'), 'Neu gestartet nach dem Update des Betriebssystems (Kernel 6.1.0-27-arm64 → 6.1.0-28-arm64)');
        assert.match(rebootText('6.1.0-28-arm64', '6.1.0-28-arm64'), /Kernel 6\.1\.0-28-arm64 blieb/);
    });
});

describe('os: entry of the stick', () => {
    const entry = (os?: unknown): OfflineAsset =>
        ({
            assetId: 'ast_1',
            deviceId: 'dev_1',
            name: 'Womo 1',
            desired: desired(),
            packages: ['iobroker.admin@7.7.2'],
            ...(os === undefined ? {} : { os }),
        }) as OfflineAsset;

    it('checks the updates of the operating system', () => {
        assert.equal(isEntry(entry()), true);
        assert.equal(isEntry(entry(OS)), true);
        assert.equal(isEntry(entry({ ...OS, packages: [] })), true);
        for (const bad of [
            { ...OS, dir: 'os/../etc' },
            { ...OS, dir: 'pool/ast_1' },
            { ...OS, dir: 'os/ast_1/x' },
            { ...OS, packages: 'openssl' },
            { ...OS, packages: [null] },
            { ...OS, packages: [{ ...OS.packages[0], version: 3 }] },
            { ...OS, packages: [{ ...OS.packages[0], name: undefined }] },
            { ...OS, packages: [{ ...OS.packages[0], file: 'os/pool/../../etc/shadow' }] },
            { ...OS, packages: [{ ...OS.packages[0], file: 'npm/x/-/x-1.0.0.tgz' }] },
            { ...OS, packages: [{ ...OS.packages[0], file: '/etc/shadow' }] },
            { ...OS, kernel: 'yes' },
            { ...OS, reboot: undefined },
            'os',
            null,
        ]) {
            assert.equal(isEntry(entry(bad)), false, JSON.stringify(bad));
        }
    });

    it('copies the source and the packages of the asset', () => {
        const manifest = { node: [] } as unknown as OfflineManifest;
        assert.deepEqual(neededFiles(manifest, entry(OS), 'arm64'), [
            'npm/iobroker.admin/-/iobroker.admin-7.7.2.tgz',
            'npm/iobroker.admin/index.json',
            'os/ast_1/Packages',
            'os/ast_1/Release',
            pool(1),
            pool(2),
            pool(3),
        ]);
        assert.deepEqual(neededFiles(manifest, entry(), 'arm64'), [
            'npm/iobroker.admin/-/iobroker.admin-7.7.2.tgz',
            'npm/iobroker.admin/index.json',
        ]);
    });
});

describe('os: job', () => {
    interface Setup {
        phase: JobFile['phase'];
        os: JobStep['status'];
        status?: Record<string, unknown> | null;
        runner?: RunnerFile['phase'];
        unitActive?: boolean;
        startedAt?: number;
        reboot?: boolean;
        adapters?: boolean;
        launch?: () => Promise<void>;
    }

    /** A job from a USB stick with the step for the operating system before an adapter */
    async function osJob(o: Setup) {
        const dir = mkdtempSync(join(temp, 'job-'));
        const steps: JobStep[] = [
            { action: 'backup', status: 'ok' },
            { action: 'os', from: null, to: '37', status: o.os },
            ...(o.adapters === false
                ? []
                : [{ action: 'upgrade', adapter: 'admin', from: '7.6.17', to: '7.7.2', status: 'pending' } as JobStep]),
        ];
        const job: JobFile = {
            key: 'h:0',
            profileId: 'p',
            profileName: 'P',
            profileHash: 'h',
            retry: 0,
            targets: o.adapters === false ? {} : { admin: '7.7.2' },
            state: 'rollout',
            detail: '',
            steps,
            phase: o.phase,
            createdAt: Date.now(),
            offline: { id: 'womo-1', dir: join(dir, 'offline', 'womo-1') },
            osUpdate: { dir: 'os/ast_1', reboot: o.reboot ?? true },
            ...(o.phase === 'os' ? { os: { unit: 'bee-os-1', startedAt: o.startedAt ?? Date.now(), instances: [] } } : {}),
        };
        writeFileSync(join(dir, 'job.json'), JSON.stringify(job));
        if (o.status) {
            writeFileSync(join(dir, 'os-status.json'), JSON.stringify(o.status));
        }
        if (o.runner) {
            writeFileSync(join(dir, 'runner.json'), JSON.stringify({ mode: 'apply', steps, phase: o.runner }));
        }
        const finished: string[] = [];
        const launched: unknown[][] = [];
        const deps: JobDeps = {
            dataDir: dir,
            iobrokerJs: '',
            // the runner (spawned when the step is done) must not hold the folder of the job (Windows)
            cwd: tmpdir(),
            log: silent as unknown as ioBroker.Logger,
            verifySeconds: 120,
            startTimeoutSeconds: 300,
            report: () => Promise.resolve(),
            installed: () => Promise.resolve({}),
            instancesOf: () => Promise.resolve([]),
            errorsSince: () => [],
            onFinished: (_job, result) => {
                finished.push(result);
                return Promise.resolve();
            },
            running: () => Promise.resolve([]),
            launchNode: () => Promise.reject(new Error('not here')),
            launchOs: (...args) => {
                launched.push(args);
                return o.launch ? o.launch() : Promise.resolve();
            },
            unitActive: () => Promise.resolve(o.unitActive ?? true),
        };
        const jobs = new JobManager(deps);
        await jobs.load();
        await jobs.poll();
        return { jobs, dir, finished, launched };
    }
    const ok = (reboot: boolean): Record<string, unknown> => ({
        state: 'ok',
        detail: '37 Pakete aktualisiert',
        ts: Date.now(),
        pid: 1,
        reboot,
        count: 37,
    });

    it('starts the script with the copy and the source of the stick when the runner reaches the step', async () => {
        const { jobs, dir, launched } = await osJob({
            phase: 'apply',
            os: 'pending',
            runner: 'os',
            // of an earlier job
            status: ok(false),
        });
        assert.equal(jobs.job?.phase, 'os');
        assert.equal(jobs.job?.steps[1].status, 'running');
        assert.deepEqual(jobs.job?.os?.instances, []);
        assert.match(jobs.job!.os!.unit, /^bee-os-\d+$/);
        assert.equal(jobs.job?.detail, 'Betriebssystem: 37 Pakete werden eingespielt');
        assert.deepEqual(launched, [[jobs.job!.os!.unit, jobs.job?.offline?.dir, 'os/ast_1']]);
        assert.equal(existsSync(join(dir, 'os-status.json')), false, 'the status of an earlier job is gone');
        // persisted: an agent that restarts goes on polling
        const saved = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8')) as JobFile;
        assert.equal(saved.phase, 'os');
        assert.equal(saved.os?.unit, jobs.job!.os!.unit);
    });

    it('blocks when the script does not start', async () => {
        const { jobs, finished } = await osJob({
            phase: 'apply',
            os: 'pending',
            runner: 'os',
            launch: () => Promise.reject(new Error('systemd-run: Access denied')),
        });
        assert.deepEqual(finished, ['blocked']);
        assert.equal(jobs.job, null);
    });

    it('shows what the script does while it runs', async () => {
        const { jobs, finished } = await osJob({
            phase: 'os',
            os: 'running',
            status: { state: 'running', detail: '37 Pakete werden geprüft', ts: Date.now(), pid: 1 },
        });
        assert.deepEqual(finished, []);
        assert.equal(jobs.job?.detail, 'Betriebssystem: 37 Pakete werden geprüft');
    });

    it('goes on with the adapters after the packages, and restarts after the job for a kernel', async () => {
        const { jobs, dir } = await osJob({ phase: 'os', os: 'running', status: ok(true) });
        assert.equal(jobs.job?.phase, 'apply');
        assert.equal(jobs.job?.steps[1].status, 'ok');
        assert.equal(jobs.job?.steps[1].detail, '37 Pakete aktualisiert');
        assert.equal(jobs.job?.osReboot, true);
        assert.equal(jobs.job?.note, 'Betriebssystem: Neustart nach dem Auftrag');
        assert.equal(jobs.job?.detail, 'Betriebssystem aktualisiert, weiter mit den Adaptern');
        // the runner gets the rest, with the copy of the stick
        const runner = JSON.parse(readFileSync(join(dir, 'runner.json'), 'utf8')) as RunnerFile;
        assert.equal(runner.mode, 'apply');
        assert.equal(runner.steps[2].status, 'pending');
        assert.equal(runner.offline?.dir, jobs.job?.offline?.dir);
    });

    it('does not restart when the stick does not allow it, or nothing asks for it', async () => {
        const denied = await osJob({ phase: 'os', os: 'running', status: ok(true), reboot: false });
        assert.equal(denied.jobs.job?.osReboot, false);
        assert.match(denied.jobs.job!.note!, /Neustart nötig, vom Stick nicht freigegeben/);
        const none = await osJob({ phase: 'os', os: 'running', status: ok(false) });
        assert.equal(none.jobs.job?.osReboot, false);
        assert.equal(none.jobs.job?.note, undefined);
    });

    it('verifies right away when the operating system was the only step', async () => {
        const { jobs } = await osJob({ phase: 'os', os: 'running', status: ok(false), adapters: false });
        assert.equal(jobs.job?.phase, 'verify');
    });

    it('blocks when the script failed, and leaves the adapters', async () => {
        const { jobs, finished } = await osJob({
            phase: 'os',
            os: 'running',
            status: { state: 'failed', detail: 'apt würde Pakete entfernen: foo; nichts geändert', ts: 1, pid: 1 },
        });
        assert.deepEqual(finished, ['blocked']);
        assert.equal(jobs.job, null);
    });

    it('says how it ended in the steps', async () => {
        const dir = mkdtempSync(join(temp, 'steps-'));
        let last: JobFile | null = null;
        const job: JobFile = {
            key: 'h:0',
            profileId: 'p',
            profileName: 'P',
            profileHash: 'h',
            retry: 0,
            targets: { admin: '7.7.2' },
            state: 'rollout',
            detail: '',
            steps: [
                { action: 'backup', status: 'ok' },
                { action: 'os', from: null, to: '37', status: 'running' },
                { action: 'upgrade', adapter: 'admin', from: '7.6.17', to: '7.7.2', status: 'pending' },
            ],
            phase: 'os',
            createdAt: Date.now(),
            offline: { id: 'womo-1', dir },
            osUpdate: { dir: 'os/ast_1', reboot: true },
            os: { unit: 'bee-os-1', startedAt: Date.now() - 120_000, instances: [] },
        };
        writeFileSync(join(dir, 'job.json'), JSON.stringify(job));
        const jobs = new JobManager({
            dataDir: dir,
            iobrokerJs: '',
            cwd: tmpdir(),
            log: silent as unknown as ioBroker.Logger,
            verifySeconds: 120,
            startTimeoutSeconds: 300,
            report: j => {
                last = JSON.parse(JSON.stringify(j)) as JobFile;
                return Promise.resolve();
            },
            installed: () => Promise.resolve({}),
            instancesOf: () => Promise.resolve([]),
            errorsSince: () => [],
            onFinished: () => Promise.resolve(),
            running: () => Promise.resolve([]),
            launchNode: () => Promise.resolve(),
            unitActive: () => Promise.resolve(false),
        });
        await jobs.load();
        await jobs.poll();
        const result = last as JobFile | null;
        assert.equal(result?.state, 'blocked');
        assert.equal(result?.detail, 'Betriebssystem: Skript wurde unterbrochen; siehe os-update.log');
        assert.deepEqual(
            result?.steps.map(s => s.status),
            ['ok', 'error', 'skipped'],
        );
    });

    it('fails when the unit is gone without a result, not within the first minute', async () => {
        const gone = await osJob({
            phase: 'os',
            os: 'running',
            status: { state: 'running', detail: '', ts: 1, pid: 1 },
            unitActive: false,
            startedAt: Date.now() - 120_000,
        });
        assert.deepEqual(gone.finished, ['blocked']);
        const missing = await osJob({ phase: 'os', os: 'running', unitActive: false, startedAt: Date.now() - 120_000 });
        assert.deepEqual(missing.finished, ['blocked']);
        const starting = await osJob({ phase: 'os', os: 'running', unitActive: false });
        assert.deepEqual(starting.finished, [], 'the unit may still come');
        const working = await osJob({ phase: 'os', os: 'running', startedAt: Date.now() - 3_600_000 });
        assert.deepEqual(working.finished, [], 'a long upgrade');
    });
});

/**
 * The script with stand-ins for apt-get, dpkg and chown: apt-get writes its calls and answers the simulation from the
 * file "sim"; a file "fail-<update|sim|download|install>" makes that call fail with its content.
 */
describe('os: script', { skip: process.platform !== 'linux' && !process.env.BEE_TEST_BASH }, () => {
    const script = join(__dirname, '..', 'scripts', 'os-update.sh');
    const stubs: Record<string, string> = {
        chown: 'true',
        dpkg: 'echo "dpkg $*" >> "$STATE/calls"',
        'apt-get': [
            'echo "apt-get $*" >> "$STATE/calls"',
            // the call without the options -o, for the order of the calls
            'short=""; skip=""',
            'for a in "$@"; do',
            '  if [ -n "$skip" ]; then skip=""; elif [ "$a" = -o ]; then skip=1; else short="$short $a"; fi',
            'done',
            'echo "apt-get$short" >> "$STATE/modes"',
            'mode=""',
            'for a in "$@"; do',
            '  case $a in',
            '    Dir::Etc::SourceList=*) cp "${a#*=}" "$STATE/sources.list" ;;',
            '    update) mode=update ;;',
            '    -s) mode=sim ;;',
            '    --download-only) mode=download ;;',
            '    full-upgrade) [ -z "$mode" ] && mode=install ;;',
            '  esac',
            'done',
            'if [ -f "$STATE/fail-$mode" ]; then cat "$STATE/fail-$mode"; exit 100; fi',
            '[ "$mode" = update ] && [ -f "$STATE/warn" ] && cat "$STATE/warn"',
            '[ "$mode" = sim ] && cat "$STATE/sim"',
            '[ "$mode" = install ] && touch "$STATE/installed"',
            'exit 0',
        ].join('\n'),
    };
    const SIM = [
        'Reading package lists...',
        'Inst openssl [3.0.14-1~deb12u2] (3.0.15-1~deb12u1 file:/x/os ast_1/ [arm64])',
        'Inst libc6:armhf [2.36-9+deb12u8] (2.36-9+deb12u9 file:/x/os ast_1/ [armhf])',
        'Conf openssl (3.0.15-1~deb12u1 file:/x/os ast_1/ [arm64])',
        '',
    ].join('\n');
    const KERNEL = `${SIM}Inst linux-image-6.1.0-28-arm64 (6.1.119-1 file:/x/os ast_1/ [arm64])\n`;

    function run(o: {
        sim?: string;
        fail?: Record<string, string>;
        warn?: string;
        rebootRequired?: boolean;
        source?: string;
        noPackages?: boolean;
    }): {
        status: { state: string; detail: string; reboot?: boolean; count?: number };
        calls: string;
        modes: string[];
        sources: string;
        installed: boolean;
        data: string;
        log: string;
    } {
        const root = mkdtempSync(join(temp, 'script-'));
        const bin = join(root, 'bin');
        const state = join(root, 'state');
        const data = join(root, 'data');
        const copy = join(data, 'offline', 'womo-1');
        for (const d of [bin, state, join(copy, 'os', 'ast_1'), join(copy, 'os', 'pool')]) {
            mkdirSync(d, { recursive: true });
        }
        if (!o.noPackages) {
            writeFileSync(join(copy, 'os', 'ast_1', 'Packages'), 'Package: openssl\n');
            writeFileSync(join(copy, 'os', 'ast_1', 'Release'), 'Date: x\n');
        }
        for (const [name, body] of Object.entries(stubs)) {
            writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
            chmodSync(join(bin, name), 0o755);
        }
        writeFileSync(join(state, 'calls'), '');
        writeFileSync(join(state, 'modes'), '');
        writeFileSync(join(state, 'sim'), o.sim ?? SIM);
        for (const [mode, text] of Object.entries(o.fail ?? {})) {
            writeFileSync(join(state, `fail-${mode}`), text);
        }
        if (o.warn) {
            writeFileSync(join(state, 'warn'), o.warn);
        }
        const reboot = join(state, 'reboot-required');
        if (o.rebootRequired) {
            writeFileSync(reboot, '*** System restart required ***\n');
        }
        const r = spawnSync('bash', [script, data, copy, o.source ?? 'os/ast_1'], {
            env: {
                ...process.env,
                PATH: `${bin}${delimiter}${process.env.PATH}`,
                STATE: state,
                BEE_REBOOT_REQUIRED: reboot,
            },
            encoding: 'utf8',
            timeout: 30_000,
        });
        assert.equal(r.error, undefined);
        return {
            status: JSON.parse(readFileSync(join(data, 'os-status.json'), 'utf8')),
            calls: readFileSync(join(state, 'calls'), 'utf8'),
            modes: readFileSync(join(state, 'modes'), 'utf8').split('\n').filter(Boolean),
            sources: existsSync(join(state, 'sources.list')) ? readFileSync(join(state, 'sources.list'), 'utf8') : '',
            installed: existsSync(join(state, 'installed')),
            data,
            log: readFileSync(join(data, 'os-update.log'), 'utf8'),
        };
    }
    it('installs from the source of the stick alone, after the simulation and the check of the files', () => {
        const r = run({});
        assert.deepEqual(r.status, { ...r.status, state: 'ok', detail: '2 Pakete aktualisiert', reboot: false, count: 2 });
        assert.deepEqual(r.modes, [
            'apt-get -q update',
            'apt-get -q -s full-upgrade',
            'apt-get -q -y --download-only full-upgrade',
            'apt-get -q -y full-upgrade',
        ]);
        assert.equal(r.installed, true);
        assert.match(r.sources, /^deb \[trusted=yes\] file:.*womo-1\/os ast_1\/\n$/);
        const first = r.calls.split('\n')[0];
        for (const option of [
            'Dir::Etc::SourceParts=',
            'Dir::State::Lists=',
            'Dir::Cache::Archives=',
            'Dir::Cache::pkgcache= ',
            'Acquire::Languages=none',
            'Acquire::Check-Valid-Until=false',
            'APT::Install-Recommends=false',
            'DPkg::Lock::Timeout=300',
            'Dpkg::Options::=--force-confold',
        ]) {
            assert.ok(first.includes(option), option);
        }
        assert.equal(existsSync(join(r.data, 'os-apt')), false, 'the lists of apt are gone');
        assert.match(r.log, /Neu: openssl libc6:armhf/);
    });

    it('asks for a restart after a kernel, or when the system asks for it', () => {
        const kernel = run({ sim: KERNEL });
        assert.equal(kernel.status.state, 'ok');
        assert.equal(kernel.status.reboot, true);
        assert.equal(kernel.status.count, 3);
        const required = run({ rebootRequired: true });
        assert.equal(required.status.reboot, true);
    });

    it('changes nothing when apt would remove a package', () => {
        const r = run({ sim: `${SIM}Remv foo [1.0]\nRemv bar [2.0]\n` });
        assert.equal(r.status.state, 'failed');
        assert.equal(r.status.detail, 'apt würde Pakete entfernen: foo bar; nichts geändert');
        assert.deepEqual(r.modes, ['apt-get -q update', 'apt-get -q -s full-upgrade']);
        assert.equal(r.installed, false);
        assert.equal(existsSync(join(r.data, 'os-apt')), false);
    });

    it('changes nothing when the simulation fails', () => {
        const r = run({ fail: { sim: 'E: Unable to correct problems, you have held broken packages.\n' } });
        assert.equal(r.status.state, 'failed');
        assert.match(r.status.detail, /nicht möglich: E: Unable to correct problems, you have held broken packages\.; nichts geändert$/);
        assert.equal(r.installed, false);
    });

    it('is done when the system has the packages already', () => {
        const r = run({ sim: 'Reading package lists...\n' });
        assert.deepEqual(r.status, {
            ...r.status,
            state: 'ok',
            detail: 'Betriebssystem hat den Stand des Sticks schon',
            reboot: false,
            count: 0,
        });
        assert.deepEqual(r.modes, ['apt-get -q update', 'apt-get -q -s full-upgrade']);
    });

    it('changes nothing when a package is missing on the stick', () => {
        const r = run({ fail: { download: 'E: Failed to fetch file:/x/os/pool/abc.deb  File not found\n' } });
        assert.equal(r.status.state, 'failed');
        assert.match(r.status.detail, /^Pakete fehlen auf dem Stick oder sind beschädigt: E: Failed to fetch/);
        assert.match(r.status.detail, /nichts geändert$/);
        assert.equal(r.installed, false);
        assert.doesNotMatch(r.calls, /dpkg/);
    });

    it('configures what dpkg left half done when the upgrade fails', () => {
        const r = run({ fail: { install: 'dpkg: error processing package foo (--configure):\nE: Sub-process /usr/bin/dpkg returned an error code (1)\n' } });
        assert.equal(r.status.state, 'failed');
        assert.match(r.status.detail, /^apt-get full-upgrade fehlgeschlagen: dpkg: error processing package foo/);
        assert.match(r.status.detail, /teilweise eingespielt, siehe os-update\.log$/);
        assert.match(r.calls, /\ndpkg --force-confdef --force-confold --configure -a\n$/);
        assert.equal(existsSync(join(r.data, 'os-apt')), false);
    });

    it('changes nothing when the list of the stick is not read', () => {
        const failed = run({ fail: { update: 'E: Failed to fetch file:/x/os/ast_1/Packages  File not found\n' } });
        assert.equal(failed.status.state, 'failed');
        assert.match(failed.status.detail, /^Paketliste des Sticks nicht lesbar: E: Failed to fetch/);
        // apt-get update ends with 0 although an index was not read
        const warned = run({ warn: 'W: Failed to fetch file:/x/os/ast_1/Packages\nW: Some index files failed to download.\n' });
        assert.equal(warned.status.state, 'failed');
        assert.deepEqual(warned.modes, ['apt-get -q update']);
    });

    it('changes nothing without the source in the copy', () => {
        const missing = run({ noPackages: true });
        assert.equal(missing.status.state, 'failed');
        assert.match(missing.status.detail, /Die Quelle os\/ast_1 fehlt in der Kopie vom Stick/);
        assert.equal(missing.calls, '');
        const bad = run({ source: 'os/../../etc' });
        assert.equal(bad.status.state, 'failed');
        assert.equal(bad.calls, '');
    });
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { controllerStep } from '../src/lib/controller';
import { JobManager, type JobDeps, type JobFile } from '../src/lib/jobs';
import type { JobStep } from '../src/lib/protocol';
import type { RunnerFile } from '../src/runner';

const temp = mkdtempSync(join(tmpdir(), 'bee-controller-'));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, silly: () => {}, level: 'info' };

describe('controller: step', () => {
    it('goes only upwards', () => {
        assert.deepEqual(controllerStep('7.0.6', '7.0.7'), { action: 'controller', from: '7.0.6', to: '7.0.7', status: 'pending' });
        assert.equal(controllerStep('7.0.7', '7.0.7'), null);
        assert.equal(controllerStep('7.1.0', '7.0.7'), null);
        assert.equal(controllerStep('7.0.6', null), null);
    });
});

describe('controller: job', () => {
    interface Setup {
        phase: JobFile['phase'];
        controller: JobStep['status'];
        status?: Record<string, unknown> | null;
        runner?: RunnerFile['phase'];
        running: string[];
        version: string;
        unitActive?: boolean;
    }

    /** A job from a USB stick with a step for js-controller before an adapter */
    async function controllerJob(o: Setup) {
        const dir = mkdtempSync(join(temp, 'job-'));
        const steps: JobStep[] = [
            { action: 'backup', status: 'ok' },
            { action: 'controller', from: '7.0.6', to: '7.0.7', status: o.controller },
            { action: 'upgrade', adapter: 'admin', from: '7.6.17', to: '7.7.2', status: 'pending' },
        ];
        const job: JobFile = {
            key: 'h:0',
            profileId: 'p',
            profileName: 'P',
            profileHash: 'h',
            retry: 0,
            targets: { admin: '7.7.2' },
            state: 'rollout',
            detail: '',
            steps,
            phase: o.phase,
            createdAt: Date.now(),
            offline: { id: 'womo-1', dir: join(dir, 'offline', 'womo-1') },
            ...(o.phase === 'controller'
                ? { controller: { unit: 'bee-controller-1', startedAt: Date.now(), instances: ['bee.0', 'admin.0'] } }
                : {}),
        };
        writeFileSync(join(dir, 'job.json'), JSON.stringify(job));
        if (o.status) {
            writeFileSync(join(dir, 'controller-status.json'), JSON.stringify(o.status));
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
            running: () => Promise.resolve(o.running),
            launchNode: () => Promise.reject(new Error('not here')),
            launchController: (...args) => {
                launched.push(args);
                return Promise.resolve();
            },
            controllerVersion: () => o.version,
            unitActive: () => Promise.resolve(o.unitActive ?? true),
        };
        const jobs = new JobManager(deps);
        await jobs.load();
        await jobs.poll();
        return { jobs, dir, finished, launched };
    }
    const verdict = (dir: string): unknown =>
        existsSync(join(dir, 'controller-verdict.json'))
            ? JSON.parse(readFileSync(join(dir, 'controller-verdict.json'), 'utf8'))
            : null;
    const waiting = (ts = Date.now()): Record<string, unknown> => ({ state: 'waiting', detail: '', ts, pid: 1 });

    it('starts the script with the copy of the stick when the runner reaches the step', async () => {
        const { jobs, launched } = await controllerJob({
            phase: 'apply',
            controller: 'pending',
            runner: 'controller',
            running: ['bee.0', 'admin.0'],
            version: '7.0.6',
        });
        assert.equal(jobs.job?.phase, 'controller');
        assert.deepEqual(jobs.job?.controller?.instances, ['bee.0', 'admin.0']);
        assert.equal(jobs.job?.steps[1].status, 'running');
        assert.match(jobs.job!.detail, /^js-controller 7\.0\.7 wird installiert, ioBroker startet dafür neu$/);
        assert.equal(launched.length, 1);
        assert.equal(launched[0][0], '7.0.7');
        assert.match(String(launched[0][1]), /^bee-controller-\d+$/);
        assert.equal(launched[0][3], jobs.job?.offline?.dir);
    });

    it('keeps the new js-controller when the instances run again, then goes on with the adapters from the stick', async () => {
        const { jobs, dir } = await controllerJob({
            phase: 'controller',
            controller: 'running',
            status: waiting(),
            running: ['bee.0', 'admin.0'],
            version: '7.0.7',
        });
        assert.deepEqual(verdict(dir), { ok: true });
        assert.equal(jobs.job?.phase, 'apply');
        assert.equal(jobs.job?.steps[1].status, 'ok');
        assert.equal(jobs.job?.steps[1].detail, '7.0.6 → 7.0.7');
        assert.equal(jobs.job?.detail, 'js-controller 7.0.7, weiter mit den Adaptern');
        // the runner gets the copy of the stick again
        const runner = JSON.parse(readFileSync(join(dir, 'runner.json'), 'utf8')) as RunnerFile;
        assert.deepEqual(runner.offline, {
            dir: jobs.job?.offline?.dir,
            cache: join(dir, 'offline', 'npm-cache'),
        });
    });

    it('says no while another version is installed, and when the instances do not come back', async () => {
        const wrong = await controllerJob({
            phase: 'controller',
            controller: 'running',
            status: waiting(),
            running: ['bee.0', 'admin.0'],
            version: '7.0.6',
        });
        assert.deepEqual(verdict(wrong.dir), {
            ok: false,
            reason: 'Installiert ist js-controller 7.0.6 statt 7.0.7',
        });

        const early = await controllerJob({
            phase: 'controller',
            controller: 'running',
            status: waiting(),
            running: ['bee.0'],
            version: '7.0.7',
        });
        assert.equal(verdict(early.dir), null);
        assert.match(early.jobs.job!.detail, /^js-controller 7\.0\.7: warte auf admin\.0$/);

        const late = await controllerJob({
            phase: 'controller',
            controller: 'running',
            status: waiting(Date.now() - 3_600_000),
            running: ['bee.0'],
            version: '7.0.7',
        });
        assert.deepEqual(verdict(late.dir), { ok: false, reason: 'Mit js-controller 7.0.7 laufen nicht: admin.0' });
        assert.equal(late.jobs.job?.phase, 'controller', 'the script restarts ioBroker with the old version');
    });

    it('blocks after the script went back to the old version, and leaves the adapters', async () => {
        const { jobs, finished } = await controllerJob({
            phase: 'controller',
            controller: 'running',
            status: { state: 'restored', detail: 'Installation von js-controller 7.0.7 fehlgeschlagen', ts: 1, pid: 1 },
            running: [],
            version: '7.0.6',
        });
        assert.deepEqual(finished, ['blocked']);
        assert.equal(jobs.job, null);
    });

    it('waits for a unit that was just started', async () => {
        const { finished } = await controllerJob({
            phase: 'controller',
            controller: 'running',
            status: { state: 'running', detail: '', ts: 1, pid: 1 },
            running: [],
            version: '7.0.6',
            unitActive: false,
        });
        // started just now: the unit may still come
        assert.deepEqual(finished, []);
    });
});

describe('controller: script', { skip: process.platform !== 'linux' && !process.env.BEE_TEST_BASH }, () => {
    const script = join(__dirname, '..', 'scripts', 'controller-update.sh');
    const stubs: Record<string, string> = {
        stat: 'echo iobroker',
        getent: 'echo "iobroker:x:1000:1000::/home/iobroker:/bin/bash"',
        chown: 'true',
        runuser: 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"',
        systemctl: [
            'echo "systemctl $*" >> "$STATE/calls"',
            'if [ "$1" = start ] && [ -f "$STATE/verdict" ] && [ ! -f "$STATE/started" ]; then',
            '  touch "$STATE/started"; cp "$STATE/verdict" "$DATA/controller-verdict.json"',
            'fi',
        ].join('\n'),
        npm: [
            'echo "npm $* registry=${npm_config_registry:-} audit=${npm_config_audit:-} home=$HOME" >> "$STATE/calls"',
            'for a in "$@"; do case $a in iobroker.js-controller@*) v=${a#iobroker.js-controller@} ;; esac; done',
            '[ -f "$STATE/fail-install" ] && [ "$v" = "$(cat "$STATE/fail-install")" ] && exit 1',
            'mkdir -p node_modules/iobroker.js-controller',
            'printf \'{"version":"%s"}\\n\' "$v" > node_modules/iobroker.js-controller/package.json',
        ].join('\n'),
    };
    // the registry of the agent: writes its address and ends when the file goes
    const REGISTRY = [
        "const fs = require('node:fs');",
        'const [, file] = process.argv.slice(2);',
        "fs.writeFileSync(file, 'http://127.0.0.1:4873\\n');",
        'setInterval(() => !fs.existsSync(file) && process.exit(0), 100);',
    ].join('\n');

    function run(o: { verdict?: string; failInstall?: string; wait?: number; noCopy?: boolean }): {
        status: { state: string; detail: string; version: string };
        calls: string;
        version: string;
        data: string;
    } {
        const root = mkdtempSync(join(temp, 'script-'));
        const bin = join(root, 'bin');
        const state = join(root, 'state');
        const data = join(root, 'data');
        const iob = join(root, 'iobroker');
        const copy = join(data, 'offline', 'womo-1');
        for (const d of [bin, state, join(data, 'offline'), join(iob, 'node_modules', 'iobroker.js-controller')]) {
            mkdirSync(d, { recursive: true });
        }
        if (!o.noCopy) {
            mkdirSync(join(copy, 'npm'), { recursive: true });
        }
        for (const [name, body] of Object.entries(stubs)) {
            writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
            chmodSync(join(bin, name), 0o755);
        }
        writeFileSync(join(iob, 'node_modules', 'iobroker.js-controller', 'package.json'), '{"version":"7.0.6"}\n');
        writeFileSync(join(data, 'offlineRegistry.js'), REGISTRY);
        writeFileSync(join(state, 'calls'), '');
        if (o.verdict) {
            writeFileSync(join(state, 'verdict'), o.verdict);
        }
        if (o.failInstall) {
            writeFileSync(join(state, 'fail-install'), o.failInstall);
        }
        const args = [script, data, '7.0.7', 'iobroker.service', String(o.wait ?? 0), iob, copy, join(data, 'offlineRegistry.js')];
        const r = spawnSync('bash', args, {
            env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, STATE: state, DATA: data },
            encoding: 'utf8',
            timeout: 60_000,
        });
        assert.equal(r.error, undefined);
        return {
            status: JSON.parse(readFileSync(join(data, 'controller-status.json'), 'utf8')),
            calls: readFileSync(join(state, 'calls'), 'utf8'),
            version: JSON.parse(readFileSync(join(iob, 'node_modules', 'iobroker.js-controller', 'package.json'), 'utf8'))
                .version,
            data,
        };
    }

    it('installs with npm as the owner from the registry of the stick and stays with a positive verdict', () => {
        const r = run({ verdict: '{"ok":true}\n', wait: 30 });
        assert.equal(r.status.state, 'ok');
        assert.equal(r.status.version, '7.0.7');
        assert.equal(r.version, '7.0.7');
        assert.match(
            r.calls,
            /^systemctl stop iobroker\.service\nnpm install --save-exact --loglevel error iobroker\.js-controller@7\.0\.7 registry=http:\/\/127\.0\.0\.1:4873\/ audit=false home=\/home\/iobroker\nsystemctl start iobroker\.service\n$/,
        );
        // the registry and its cache are gone
        assert.equal(existsSync(join(r.data, 'offline', 'registry-address')), false);
        assert.equal(existsSync(join(r.data, 'offline', 'npm-cache-controller')), false);
    });

    it('goes back to the old version on a negative verdict', () => {
        const r = run({ verdict: '{"ok":false,"reason":"Mit js-controller 7.0.7 laufen nicht: zigbee.0"}\n', wait: 30 });
        assert.equal(r.status.state, 'restored');
        assert.equal(r.status.detail, 'Mit js-controller 7.0.7 laufen nicht: zigbee.0');
        assert.equal(r.version, '7.0.6');
        assert.match(r.calls, /iobroker\.js-controller@7\.0\.6/);
        assert.equal(r.calls.match(/systemctl start/g)?.length, 2);
    });

    it('goes back without an answer of the agent', () => {
        const r = run({ wait: 0 });
        assert.equal(r.status.state, 'restored');
        assert.match(r.status.detail, /Keine Rückmeldung/);
        assert.equal(r.version, '7.0.6');
    });

    it('keeps the old version when the install fails', () => {
        const r = run({ failInstall: '7.0.7', verdict: '{"ok":true}\n', wait: 30 });
        assert.equal(r.status.state, 'restored');
        assert.match(r.status.detail, /Installation von js-controller 7\.0\.7 fehlgeschlagen/);
        assert.equal(r.version, '7.0.6');
        assert.doesNotMatch(r.calls, /js-controller@7\.0\.6/, 'nothing to reinstall');
        assert.match(r.calls, /systemctl start iobroker\.service\n$/);
    });

    it('reports failed when the old version does not come back either', () => {
        const r = run({ failInstall: '7.0.6', verdict: '{"ok":false,"reason":"x"}\n', wait: 30 });
        assert.equal(r.status.state, 'failed');
        assert.match(r.status.detail, /Rückkehr zu js-controller 7\.0\.6 gescheitert/);
        assert.match(r.calls, /systemctl start iobroker\.service\n$/, 'ioBroker runs in any case');
    });

    it('changes nothing without the copy of the stick', () => {
        const r = run({ noCopy: true });
        assert.equal(r.status.state, 'failed');
        assert.equal(r.calls, '');
    });
});

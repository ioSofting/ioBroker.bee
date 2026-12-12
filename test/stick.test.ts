import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import { after, describe, it } from 'node:test';
import {
    findFolders,
    mountable,
    parseLsblk,
    parseMounts,
    StickScanner,
    underRoots,
    type RunCommand,
} from '../src/lib/stick';

const silent = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    silly: () => {},
    level: 'info',
} as unknown as ioBroker.Logger;

// the scanner works with paths of Linux
const { join } = posix;
const root = mkdtempSync(posix.join(tmpdir(), 'bee-stick-')).replace(/\\/g, '/');
after(() => rm(root, { recursive: true, force: true }));

async function folder(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'manifest.json'), '{}');
}

const LSBLK = JSON.stringify({
    blockdevices: [
        {
            name: '/dev/mmcblk0',
            type: 'disk',
            tran: null,
            rm: false,
            fstype: null,
            mountpoint: null,
            children: [
                {
                    name: '/dev/mmcblk0p1',
                    type: 'part',
                    tran: null,
                    rm: false,
                    fstype: 'vfat',
                    mountpoint: '/boot/firmware',
                },
                { name: '/dev/mmcblk0p2', type: 'part', tran: null, rm: false, fstype: 'ext4', mountpoint: '/' },
            ],
        },
        {
            name: '/dev/sda',
            type: 'disk',
            tran: 'usb',
            rm: '1',
            fstype: null,
            mountpoint: null,
            children: [
                { name: '/dev/sda1', type: 'part', tran: null, rm: '1', fstype: 'exfat', mountpoint: null },
                { name: '/dev/sda2', type: 'part', tran: null, rm: '1', fstype: 'swap', mountpoint: null },
            ],
        },
        // a USB disk without partitions, already mounted by the desktop
        { name: '/dev/sdb', type: 'disk', tran: 'usb', rm: false, fstype: 'vfat', mountpoint: '/media/pi/STICK' },
        // a SATA disk
        { name: '/dev/sdc', type: 'disk', tran: 'sata', rm: false, fstype: 'ext4', mountpoint: null },
    ],
});

describe('stick: parsing', () => {
    it('reads /proc/mounts with escaped spaces', () => {
        const mounts = parseMounts('/dev/root / ext4 rw 0 0\n/dev/sda1 /media/pi/MY\\040STICK exfat ro 0 0\n\n');
        assert.deepEqual(mounts[1], { device: '/dev/sda1', mount: '/media/pi/MY STICK', fstype: 'exfat' });
        assert.equal(underRoots('/media/pi/MY STICK', ['/media']), true);
        assert.equal(underRoots('/mediaX', ['/media']), false);
        assert.equal(underRoots('/', ['/media', '/mnt']), false);
    });

    it('finds the unmounted partitions of USB or removable disks', () => {
        const devices = parseLsblk(LSBLK);
        assert.equal(devices.length, 8);
        assert.deepEqual(
            mountable(devices).map(d => d.path),
            ['/dev/sda1'],
        );
        assert.deepEqual(parseLsblk('not json'), []);
        // newer lsblk: mountpoints
        const newer = parseLsblk(
            JSON.stringify({
                blockdevices: [
                    { path: '/dev/sdd', type: 'disk', tran: 'usb', rm: true, fstype: 'ntfs', mountpoints: [null] },
                ],
            }),
        );
        assert.deepEqual(
            mountable(newer).map(d => d.path),
            ['/dev/sdd'],
        );
    });

    it('looks at the root of the stick and one folder below (extracted ZIP)', async () => {
        const mount = join(root, 'mount-1');
        await folder(join(mount, 'beekeeper-update'));
        await folder(join(mount, 'beekeeper-update-Womo-2026-12-12', 'beekeeper-update'));
        await folder(join(mount, 'deep', 'er', 'beekeeper-update'));
        await folder(join(mount, 'System Volume Information', 'beekeeper-update'));
        await mkdir(join(mount, 'empty', 'beekeeper-update'), { recursive: true });
        assert.deepEqual((await findFolders(mount)).sort(), [
            join(mount, 'beekeeper-update'),
            join(mount, 'beekeeper-update-Womo-2026-12-12', 'beekeeper-update'),
        ]);
        assert.deepEqual(await findFolders(join(root, 'nothing')), []);
    });
});

describe('stick: scanner', () => {
    function scanner(o: { mounts: string; removable: string[]; run: RunCommand; exists?: (p: string) => boolean }) {
        const dataDir = join(root, `data-${Math.random().toString(36).slice(2)}`);
        const calls: string[] = [];
        const s = new StickScanner({
            dataDir,
            log: silent,
            platform: 'linux',
            readMounts: async () => o.mounts,
            removable: async () => o.removable,
            exists: o.exists ?? (() => true),
            roots: [join(root, 'media')],
            run: async (cmd, args, timeout) => {
                calls.push([cmd, ...args].join(' '));
                return o.run(cmd, args, timeout);
            },
        });
        return { s, calls, dataDir };
    }

    it('does nothing off Linux', async () => {
        const s = new StickScanner({ dataDir: root, log: silent, platform: 'win32' });
        assert.deepEqual(await s.scan(), { folders: [] });
    });

    it('takes a stick the desktop mounted, without lsblk', async () => {
        const media = join(root, 'media', 'pi', 'STICK');
        await folder(join(media, 'beekeeper-update'));
        const t = scanner({
            mounts: `/dev/sdb1 ${media.replace(/ /g, '\\040')} vfat ro 0 0\n`,
            removable: ['sdb', 'sdb1'],
            run: async () => ({ ok: true, out: '', err: '' }),
        });
        assert.deepEqual(await t.s.scan(), { folders: [join(media, 'beekeeper-update')] });
        assert.deepEqual(t.calls, []);
    });

    it('does not look into network shares below the roots', async () => {
        const nfs = join(root, 'media', 'nas');
        const smb = join(root, 'media', 'smb');
        await folder(join(nfs, 'beekeeper-update'));
        await folder(join(smb, 'beekeeper-update'));
        const t = scanner({
            mounts: `nas:/export ${nfs} nfs4 rw 0 0
//server/share ${smb} cifs rw 0 0
`,
            removable: [],
            run: async () => ({ ok: true, out: '', err: '' }),
        });
        assert.deepEqual(await t.s.scan(), { folders: [] });
    });

    it('mounts a new USB partition read-only, keeps it while needed and unmounts it', async () => {
        let mounted = '';
        const t = scanner({
            mounts: '',
            removable: ['sda', 'sda1', 'sda2'],
            run: async (cmd, args) => {
                if (cmd === 'lsblk') {
                    return { ok: true, out: LSBLK, err: '' };
                }
                if (args.includes('mount')) {
                    mounted = args[args.length - 1];
                    await folder(join(mounted, 'beekeeper-update'));
                }
                return { ok: true, out: '', err: '' };
            },
        });
        const scan = await t.s.scan();
        assert.equal(mounted, join(t.dataDir, 'stick', 'sda1'));
        assert.deepEqual(scan, { folders: [join(mounted, 'beekeeper-update')] });
        const mount = t.calls.find(c => c.includes(' mount '))!;
        assert.match(mount, /mount -o ro,nosuid,nodev,noexec(,uid=\d+,gid=\d+)? \/dev\/sda1 /);
        if (process.getuid?.() !== 0) {
            assert.match(mount, /^sudo -n /);
        }

        // the next search: the own mount, no second lsblk
        t.calls.length = 0;
        await t.s.release();
        assert.equal(t.calls.length, 1);
        assert.match(t.calls[0], /umount .*sda1$/);
        t.calls.length = 0;
        await t.s.scan();
        assert.deepEqual(t.calls, []);
    });

    it('reports a mount that sudo refuses, and unmounts lazily when the stick is pulled', async () => {
        const t = scanner({
            mounts: '',
            removable: ['sda', 'sda1'],
            run: async cmd =>
                cmd === 'lsblk'
                    ? { ok: true, out: LSBLK, err: '' }
                    : { ok: false, out: '', err: 'sudo: a password is required' },
        });
        const scan = await t.s.scan();
        assert.deepEqual(scan.folders, []);
        assert.match(scan.refused!, /^\/dev\/sda1: sudo erlaubt dem Benutzer kein mount/);

        // a stick mounted by the agent before its restart, then pulled out
        let present = true;
        const own = join(root, 'own');
        const u = scanner({
            mounts: '',
            removable: [],
            exists: () => present,
            run: async () => ({ ok: true, out: '', err: '' }),
        });
        const mount = join(u.dataDir, 'stick', 'sdz1');
        await folder(join(mount, 'beekeeper-update'));
        const v = new StickScanner({
            dataDir: u.dataDir,
            log: silent,
            platform: 'linux',
            readMounts: async () => `/dev/sdz1 ${mount} vfat ro 0 0\n`,
            removable: async () => ['sdz', 'sdz1'],
            exists: () => present,
            roots: [own],
            run: async (cmd, args) => {
                u.calls.push([cmd, ...args].join(' '));
                return { ok: true, out: '', err: '' };
            },
        });
        assert.deepEqual((await v.scan()).folders, [join(mount, 'beekeeper-update')]);
        present = false;
        await v.scan();
        assert.ok(u.calls.some(c => /umount -l /.test(c)));
    });
});

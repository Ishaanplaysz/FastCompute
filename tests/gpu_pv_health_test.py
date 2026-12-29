"""In-memory Linux counters, stock files and receipt. No device or guest access."""
import io
from pathlib import Path
import runpy
import stat
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


module = runpy.run_path(str(Path(__file__).parents[1] / 'scripts' / 'gpu-pv-health.py'))
monitor, Health = module['monitor'], module['Health']
nonce = '0123456789abcdef' * 2
marker = b'FCPV6:' + b'f' * 32 + b':armed\n'


def sector(values):
    return f'FCPV6-HEALTH:{nonce}:{values}'.encode('ascii').ljust(512, b'\0')


class HealthTest(unittest.TestCase):
    def setUp(self):
        self.files = {
            '/proc/stat': b'cpu 10 0 5 100 10 1 2 3 4 5\ncpu0 0 0 0 0\n',
            '/proc/meminfo': b'MemFree: 512 kB\nMemAvailable: 524288 kB\n',
            '/proc/vmstat': b'pgfault 123\noom_kill 0\n',
            '/sys/fs/ext4/sda/errors_count': b'0\n',
            '/sys/fs/ext4/sdc/errors_count': b'0\n',
            '/base/usr/bin/bash': b'bash',
            '/base/usr/bin/setpriv': b'setpriv',
            '/base/usr/bin/dbus-run-session': b'dbus',
        }
        self.nodes = {
            '/dev/dxg': SimpleNamespace(st_mode=stat.S_IFCHR),
            '/dev/sda': SimpleNamespace(st_mode=stat.S_IFBLK, st_rdev=7),
            **{path: SimpleNamespace(st_mode=stat.S_IFDIR, st_dev=7) for path in ('/base', '/base/usr', '/base/usr/bin')},
            **{path: SimpleNamespace(st_mode=stat.S_IFREG, st_dev=7, st_size=len(data))
               for path, data in self.files.items() if path.startswith('/base/')},
        }
        self.os = Mock(ST_RDONLY=1, O_RDWR=1, O_NOFOLLOW=2, O_CLOEXEC=4, O_DSYNC=8, SEEK_END=2)
        self.os.open.return_value = 7
        self.os.fstat.return_value.st_mode = stat.S_IFBLK
        self.os.lseek.return_value = 1 << 20
        self.os.pread.return_value = sector('armed')
        self.os.statvfs.return_value.f_flag = 1
        self.os.lstat.side_effect = self.lstat
        self.signals = Mock(SIGTERM=15, SIG_BLOCK=0)
        self.read = Mock(side_effect=self.read_fixture)
        self.enterContext(patch.dict(monitor.__globals__, os=self.os, open=self.read, _signal=self.signals))

    def lstat(self, path):
        node = self.nodes[path]
        if isinstance(node, OSError):
            raise node
        return node

    def read_fixture(self, path, mode):
        self.assertEqual(mode, 'rb')
        data = self.files[path]  # Reject any unexpected reads, including renter files.
        if isinstance(data, OSError):
            raise data
        return io.BytesIO(data)

    def test_latest_aggregate_only_is_written_to_sector_two_including_final_sample(self):
        untouched = b'A' * 512 + b'B' * 512
        receipt = bytearray(untouched + sector('armed') + b'D' * 512)
        records = []

        def load(fd, length, offset):
            self.assertEqual((fd, length, offset), (7, 512, 1024))
            return bytes(receipt[offset:offset + length])

        def save(fd, data, offset):
            self.assertEqual((fd, len(data), offset), (7, 512, 1024))
            receipt[offset:offset + len(data)] = data
            records.append(data)
            return len(data)

        def wait(stop, interval):
            self.assertEqual((stop, interval), ({15}, 2))
            if len(records) == 1:
                # 100 ticks: 10 idle and 15 iowait. Don't double-count guest time.
                self.files['/proc/stat'] = b'cpu 50 0 15 110 25 6 12 13 40 34\n'
                self.files['/proc/meminfo'] = b'MemAvailable: 262145 kB\n'
                self.files['/proc/vmstat'] = b'oom_kill 2\n'
            elif len(records) == 2:
                self.files['/proc/stat'] = b'cpu 50 0 15 210 25 6 12 13 40 34\n'
                self.files['/proc/meminfo'] = b'MemAvailable: 1048576 kB\n'
            else:
                self.nodes['/dev/dxg'] = FileNotFoundError()
                self.files['/base/usr/bin/bash'] = b'bAsh'
                self.files['/proc/vmstat'] = b'oom_kill 3\n'
                return 15
            return None

        self.os.pread.side_effect = load
        self.os.pwrite.side_effect = save
        self.signals.sigtimedwait.side_effect = wait
        monitor('/dev/sdb2', 'sda', 'sdc', marker)
        self.assertEqual(records, [sector('1:x:512:0:ok:x'), sector('2:75:256:2:ok:ok'),
                                   sector('3:75:256:2:ok:ok'), sector('4:75:256:3:lost:changed')])
        self.assertEqual(receipt, untouched + records[-1] + b'D' * 512)
        self.os.open.assert_called_once_with('/dev/sdb2', 15)
        self.os.pread.assert_called_once_with(7, 512, 1024)
        self.os.close.assert_called_once_with(7)
        self.signals.pthread_sigmask.assert_called_once_with(0, {15})

    def test_only_a_canonical_fresh_sector_two_challenge_can_start_sampling(self):
        armed = sector('armed')
        for bad in (b'', bytes(512), armed[:-1], armed + b'\0', armed.replace(b'FCPV6', b'FCPV5'),
                    armed.replace(b'HEALTH', b'health'), armed.replace(b'abcdef', b'ABCDEF'),
                    armed.replace(b'0', b'g'), armed.replace(b'0', b'\xff'), armed.replace(b'01', b'') + b'\0\0',
                    armed.replace(b':armed', b'0:armed')[:-1], sector('armed\n'), armed[:-1] + b'!',
                    marker.rstrip(b'\n').ljust(512, b'\0'), sector('1:75:256:0:ok:ok')):
            with self.subTest(data=bad.rstrip(b'\0')), self.assertRaisesRegex(ValueError, 'health challenge'):
                self.os.pread.return_value = bad
                monitor('/dev/sdb2', 'sda', 'sdc', marker)
        self.os.pread.side_effect = OSError('unreadable sector')
        with self.assertRaisesRegex(OSError, 'unreadable sector'):
            monitor('/dev/sdb2', 'sda', 'sdc', marker)
        self.assertTrue(all(c.args == (7, 512, 1024) for c in self.os.pread.call_args_list))
        self.assertEqual(self.os.close.call_count, self.os.pread.call_count)
        self.os.pwrite.assert_not_called()
        self.read.assert_not_called()

    def test_same_template_uses_each_disposable_copys_challenge(self):
        self.signals.sigtimedwait.return_value = 15
        self.os.pwrite.return_value = 512
        for fresh in (b'1' * 32, b'2' * 32):
            self.os.pread.return_value = sector('armed').replace(nonce.encode(), fresh)
            monitor('/dev/sdb2', 'sda', '', marker)
            expected = sector('2:x:512:0:ok:ok').replace(nonce.encode(), fresh)
            self.os.pwrite.assert_called_with(7, expected, 1024)

    def test_missing_or_invalid_metrics_are_not_reported_as_success_or_zero(self):
        self.nodes['/dev/dxg'] = PermissionError()
        self.nodes['/base'].st_dev = 1
        self.files['/proc/stat'] = b'cpu0 123 456 789 0 0 0 0 0\n'
        self.files['/proc/meminfo'] = b'MemAvailable: 268435457 kB\n'
        self.files['/proc/vmstat'] = b'oom_kill 1000000\n'
        health = Health('sda', '')
        self.assertEqual(health.sample(nonce), sector('1:x:x:x:x:x'))
        self.nodes['/base'].st_dev = 7
        self.os.statvfs.return_value.f_flag = 0
        self.files['/proc/stat'] = FileNotFoundError()
        self.files['/proc/meminfo'] = b'MemAvailable: 234 MB\n'
        self.files['/proc/vmstat'] = b'oom_kill -1\n'
        self.assertEqual(health.sample(nonce), sector('2:x:x:x:x:x'))
        self.assertFalse(any(c.args[0].startswith('/base/') or '/sdc/' in c.args[0] for c in self.read.call_args_list))

    def test_numeric_limits_and_suspicious_cpu_resets(self):
        health = Health('sda', '')
        self.files['/proc/meminfo'] = b'MemAvailable: 268435456 kB\n'
        self.files['/proc/vmstat'] = b'oom_kill 999999\n'
        health.sample(nonce)
        self.files['/proc/stat'] = b'cpu 1 0 0 0 0 0 0 0\n'
        self.assertEqual(health.sample(nonce), sector('2:x:262144:999999:ok:ok'))
        self.files['/proc/stat'] = b'cpu 1 0 0 1 0 0 0 0\n'
        self.assertEqual(health.sample(nonce), sector('3:0:262144:999999:ok:ok'))
        self.files['/proc/stat'] = b'cpu 2 0 0 1 0 0 0 0\n'
        self.files['/proc/meminfo'] = b'MemAvailable: 0 kB\n'
        self.assertEqual(health.sample(nonce), sector('4:100:0:999999:ok:ok'))
        self.files['/proc/vmstat'] = b'oom_kill 1000000\n'
        self.assertEqual(health.sample(nonce), sector('5:100:0:x:ok:ok'))

    def test_only_bounded_read_only_stock_binaries_and_measured_counters_can_report_ok(self):
        path = '/base/usr/bin/bash'
        self.nodes[path].st_mode = stat.S_IFLNK
        health = Health('sda', 'sdc')
        self.assertEqual(health.check_system(), 'x')
        self.nodes[path].st_mode = stat.S_IFREG
        self.nodes[path].st_size = (4 << 20) + 1
        self.assertEqual(health.check_system(), 'x')
        self.assertFalse(any(c.args[0] == path for c in self.read.call_args_list))
        self.nodes[path].st_size = 4
        self.files['/sys/fs/ext4/sdc/errors_count'] = FileNotFoundError()
        self.assertEqual(health.check_system(), 'x')
        self.assertEqual(health.check_system(), 'x')
        self.files['/sys/fs/ext4/sdc/errors_count'] = b'0\n'
        self.assertEqual(health.check_system(), 'ok')
        self.files[path] = OSError('synthetic read error')
        self.assertEqual(health.check_system(), 'io')

    def test_observed_gpu_loss_and_disk_failures_survive_recovery(self):
        for path, change, status in [('/sys/fs/ext4/sda/errors_count', b'1\n', 'io'),
                                     ('/sys/fs/ext4/sdc/errors_count', b'2\n', 'io'),
                                     ('/base/usr/bin/dbus-run-session', b'dbuS', 'changed')]:
            with self.subTest(path=path):
                health = Health('sda', 'sdc')
                health.sample(nonce)
                with patch.dict(self.nodes, {'/dev/dxg': FileNotFoundError()}), patch.dict(self.files, {path: change}):
                    self.assertEqual(health.sample(nonce), sector(f'2:x:512:0:lost:{status}'))
                self.assertEqual(health.sample(nonce), sector(f'3:x:512:0:lost:{status}'))

    def test_invalid_markers_devices_and_short_writes_fail_closed(self):
        for bad in (marker.replace(b'FCPV6', b'FCPV5'), marker.upper(), marker[1:], marker + b'extra',
                    marker.replace(b'f', b'g'), marker.replace(b'ff', b'')):
            with self.subTest(marker=bad), self.assertRaises(ValueError):
                monitor('/dev/sdb2', 'sda', '', bad)
        for target, root, storage in [('/dev/sdb', 'sda', ''), ('/dev/sdb1', 'sda', 'sdc'),
                                      ('/dev/sda2', 'sda', ''), ('/dev/sdb2', 'sda', 'sda'),
                                      ('/dev/sdb2', '../other', '')]:
            with self.subTest(target=target), self.assertRaises(ValueError):
                monitor(target, root, storage, marker)
        self.os.open.assert_not_called()
        self.os.lseek.return_value = 1 << 30
        with self.assertRaises(ValueError):
            monitor('/dev/sdb2', 'sda', '', marker)
        self.os.pread.assert_not_called()
        self.os.pwrite.assert_not_called()
        self.os.close.assert_called_once_with(7)
        self.os.lseek.return_value = 1 << 20
        self.os.pwrite.return_value = 511
        with self.assertRaisesRegex(OSError, 'Short health write'):
            monitor('/dev/sdb2', 'sda', '', marker)
        self.assertEqual(self.os.close.call_count, 2)
        self.signals.sigtimedwait.assert_not_called()


if __name__ == '__main__':
    unittest.main()

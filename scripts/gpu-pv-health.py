"""Private FCPV6 initramfs sampler. No process, broker, overlay or renter data.

Windows verifies the disk before boot. Comparing a few read-only files to
their first mounted bytes is not a disk scrub; reads can hit the page cache.
The DXG check observes device presence, not utilization or job completion.
"""
import _signal
import os
import stat
import sys


SECTOR = 512
HEALTH_OFFSET = 2 * SECTOR
MAX_SAMPLES = 999999
STOCK = ('bash', 'setpriv', 'dbus-run-session')


def valid_nonce(value):
    return len(value) == 32 and all(c in b'0123456789abcdef' for c in value)


def read_challenge(fd):
    # Windows arms this sector afresh on each disposable copy, unlike the
    # template marker. A previous report is not a challenge.
    data = os.pread(fd, SECTOR, HEALTH_OFFSET)
    prefix = b'FCPV6-HEALTH:'
    nonce = data[len(prefix):len(prefix) + 32]
    if not valid_nonce(nonce) or data != (prefix + nonce + b':armed').ljust(SECTOR, b'\0'):
        raise ValueError('Invalid health challenge')
    return nonce.decode('ascii')


def cpu_ticks():
    try:
        with open('/proc/stat', 'rb') as data:
            fields = data.readline(512).split()
    except OSError:
        return None
    # The first eight counters already include guest and guest_nice.
    if len(fields) >= 9 and fields[0] == b'cpu' and all(n.isdigit() and len(n) <= 20 for n in fields[1:9]):
        return tuple(map(int, fields[1:9]))
    return None


def counter(path, key, *units):
    try:
        with open(path, 'rb') as data:
            for line in data.read(65536).splitlines():
                fields = line.split()
                if (len(fields) == 2 + len(units) and fields[0] == key and tuple(fields[2:]) == units
                        and fields[1].isdigit() and len(fields[1]) <= 20):
                    return int(fields[1])
    except OSError:
        return None
    return None


def gpu_state():
    try:
        return 'ok' if stat.S_ISCHR(os.lstat('/dev/dxg').st_mode) else 'lost'
    except FileNotFoundError:
        return 'lost'
    except OSError:
        return 'x'


def ext4_errors(disk):
    try:
        with open(f'/sys/fs/ext4/{disk}/errors_count', 'rb') as data:
            value = data.read(32).strip()
    except OSError:
        return None
    return int(value) if value.isdigit() else None


def stock_files(root):
    device = os.lstat('/dev/' + root)
    if (not stat.S_ISBLK(device.st_mode) or os.lstat('/base').st_dev != device.st_rdev
            or not os.statvfs('/base').f_flag & os.ST_RDONLY):
        return None
    for path in ('/base/usr', '/base/usr/bin'):
        directory = os.lstat(path)
        if not stat.S_ISDIR(directory.st_mode) or directory.st_dev != device.st_rdev:
            raise ValueError('Unexpected stock directory')
    # Keep at most 4 MiB total. Byte comparison needs no OpenSSL or extra
    # Python extension in the minimal Azure Linux initramfs.
    remaining = 4 << 20
    files = []
    for name in STOCK:
        path = '/base/usr/bin/' + name
        info = os.lstat(path)
        if (not stat.S_ISREG(info.st_mode) or info.st_dev != device.st_rdev
                or not 0 < info.st_size <= remaining):
            raise ValueError('Unexpected stock binary')
        with open(path, 'rb') as data:
            body = data.read(info.st_size + 1)
        if len(body) != info.st_size:
            raise OSError('Incomplete stock binary')
        remaining -= len(body)
        files.append(body)
    return files


class Health:
    def __init__(self, root, storage):
        self.root, self.storage = root, storage
        self.previous = self.peak = self.available = self.baseline = None
        self.gpu = self.system = 'x'
        self.samples = 0

    def check_system(self):
        errors = [ext4_errors(self.root)]
        if self.storage:
            errors.append(ext4_errors(self.storage))
        if any(errors):
            return 'io'
        try:
            files = stock_files(self.root)
        except (FileNotFoundError, ValueError):
            return 'changed' if self.baseline is not None else 'x'
        except PermissionError:
            return 'x'
        except OSError:
            return 'io'
        if files is None:
            return 'x'
        if self.baseline is None:
            self.baseline = files
            return 'x'
        if files != self.baseline:
            return 'changed'
        return 'ok' if None not in errors else 'x'

    def sample(self, nonce):
        self.samples += 1
        ticks = cpu_ticks()
        if ticks and self.previous:
            delta = [now - then for now, then in zip(ticks, self.previous)]
            total = sum(delta)
            if total > 0 and min(delta) >= 0:
                busy = total - delta[3] - delta[4]  # idle and iowait
                self.peak = max(self.peak or 0, (100 * busy + total // 2) // total)
        self.previous = ticks
        free = counter('/proc/meminfo', b'MemAvailable:', b'kB')
        if free is not None and free <= 262144 * 1024:
            self.available = min(262144 if self.available is None else self.available, free // 1024)
        # This is a fresh guest: oom_kill is already cumulative since boot.
        kills = counter('/proc/vmstat', b'oom_kill')
        if kills is not None and kills > 999999:
            kills = None
        if self.gpu != 'lost':
            self.gpu = gpu_state()
        if self.system not in ('changed', 'io'):
            self.system = self.check_system()
        fields = (self.samples, self.peak, self.available, kills, self.gpu, self.system)
        values = ':'.join('x' if value is None else str(value) for value in fields)
        return f'FCPV6-HEALTH:{nonce}:{values}'.encode('ascii').ljust(SECTOR, b'\0')


def monitor(receipt, root, storage, marker):
    template_nonce = marker[6:38]
    disks = [receipt[5:-1], root] + ([storage] if storage else [])
    if (marker != b'FCPV6:' + template_nonce + b':armed\n' or not valid_nonce(template_nonce)
            or receipt != '/dev/' + disks[0] + '2' or len(set(disks)) != len(disks)
            or any(not d.startswith('sd') or len(d) != 3 or not 'a' <= d[2] <= 'z' for d in disks)):
        raise ValueError('Invalid desktop probe')

    # PID 1 matched the marker and erased sector 1. All sampler I/O uses
    # explicit offsets in sector 2 only, never the receipt or credentials.
    stop = {_signal.SIGTERM}
    _signal.pthread_sigmask(_signal.SIG_BLOCK, stop)
    _signal.alarm(5)
    fd = os.open(receipt, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_DSYNC)
    try:
        if not stat.S_ISBLK(os.fstat(fd).st_mode) or os.lseek(fd, 0, os.SEEK_END) != 2048 * SECTOR:
            raise ValueError('Not a probe partition')
        nonce = read_challenge(fd)
        health = Health(root, storage)
        finishing = False
        while health.samples < MAX_SAMPLES:
            # Bound each pass independently; keep only the latest complete aggregate.
            _signal.alarm(5)
            record = health.sample(nonce)
            if os.pwrite(fd, record, HEALTH_OFFSET) != SECTOR:
                raise OSError('Short health write')
            if finishing or health.samples == MAX_SAMPLES:
                break
            _signal.alarm(0)
            finishing = _signal.sigtimedwait(stop, 2) is not None
    finally:
        os.close(fd)
        _signal.alarm(0)


if __name__ == '__main__':
    if sys.platform != 'linux' or os.getppid() != 1 or os.geteuid() != 0:
        raise SystemExit(1)
    os.closerange(3, 1 << 20)
    monitor(*sys.argv[1:], sys.stdin.buffer.read(64))

#!/usr/bin/python3
"""Stands in for Windows' Plan 9 server when no Windows host is there: shares folders read-only over a socket of this
PC (vsock_loopback), so fc-gpu-mount can be tried in QEMU:

  modprobe vsock_loopback
  fake-9p-host.py drv0=/some/folder fclib=/other/folder &
  fc-gpu-mount --cid 1

  --late <share>=<seconds>  the share is refused until then (Windows adds shares a moment after the start)
  --silent                  takes connections and never answers
Only for tests, it isn't installed in the image. It knows just what reading needs (9P2000.L)."""
import argparse
import errno
import os
import socket
import stat
import struct
import sys
import threading
import time


def text(value):
    data = value if isinstance(value, bytes) else value.encode()
    return struct.pack('<H', len(data)) + data


def qid(info):
    kind = 0x80 if stat.S_ISDIR(info.st_mode) else 0x02 if stat.S_ISLNK(info.st_mode) else 0
    return struct.pack('<BIQ', kind, 0, info.st_ino)


class Client:
    def __init__(self, sock, shares, late, started):
        self.sock, self.shares, self.late, self.started = sock, shares, late, started
        self.fids = {}

    def exactly(self, count):
        data = b''
        while len(data) < count:
            part = self.sock.recv(count - len(data))
            if not part:
                raise EOFError
            data += part
        return data

    def serve(self):
        try:
            while True:
                size, kind, tag = struct.unpack('<IBH', self.exactly(7))
                body = self.exactly(size - 7)
                try:
                    answer, data = self.handle(kind, body)
                except OSError as e:
                    answer, data = 7, struct.pack('<I', e.errno or errno.EIO)
                self.sock.sendall(struct.pack('<IBH', 7 + len(data), answer, tag) + data)
        except (EOFError, ConnectionError):
            self.sock.close()

    def handle(self, kind, b):
        if kind == 100:  # version
            size, length = struct.unpack_from('<IH', b)
            return 101, struct.pack('<I', min(size, 65536)) + text(b[6:6 + length])
        if kind == 104:  # attach
            fid, _, length = struct.unpack_from('<IIH', b)
            at = 10 + length
            length, = struct.unpack_from('<H', b, at)
            name = b[at + 2:at + 2 + length].decode()
            ready = time.monotonic() - self.started >= self.late.get(name, 0)
            print('attach %r: %s' % (name, 'ok' if name in self.shares and ready else 'refused'), flush=True)
            if name not in self.shares or not ready:
                raise OSError(errno.ENOENT, name)
            self.fids[fid] = self.shares[name]
            return 105, qid(os.lstat(self.shares[name]))
        if kind == 108:  # flush
            return 109, b''
        if kind == 110:  # walk
            fid, new, count = struct.unpack_from('<IIH', b)
            path, at, qids = self.fids[fid], 10, b''
            for i in range(count):
                length, = struct.unpack_from('<H', b, at)
                step = os.path.join(path, b[at + 2:at + 2 + length].decode())
                at += 2 + length
                try:
                    qids += qid(os.lstat(step))
                except OSError:
                    if i == 0:
                        raise
                    return 111, struct.pack('<H', i) + qids
                path = step
            self.fids[new] = path
            return 111, struct.pack('<H', count) + qids
        fid, = struct.unpack_from('<I', b)
        if kind == 120:  # clunk
            self.fids.pop(fid, None)
            return 121, b''
        path = self.fids[fid]
        if kind == 8:  # statfs
            return 9, struct.pack('<IIQQQQQQI', 0x01021997, 4096, 1 << 20, 0, 0, 1 << 20, 0, 1, 255)
        if kind == 12:  # open
            if struct.unpack_from('<I', b, 4)[0] & 3:
                raise OSError(errno.EROFS, path)
            return 13, qid(os.lstat(path)) + struct.pack('<I', 0)
        if kind == 22:  # readlink
            return 23, text(os.readlink(path))
        if kind == 24:  # getattr
            s = os.lstat(path)
            times = [part for t in (s.st_atime, s.st_mtime, s.st_ctime, 0) for part in (int(t), 0)]
            # Windows' files show up as readable and executable for everybody, and as root's.
            return 25, struct.pack('<Q', 0x7ff) + qid(s) + struct.pack(
                '<III15Q', stat.S_IFMT(s.st_mode) | 0o555, 0, 0, s.st_nlink, 0, s.st_size, 4096,
                (s.st_size + 511) // 512, *times, 0, 0)
        if kind == 40:  # readdir
            offset, count = struct.unpack_from('<QI', b, 4)
            data = b''
            for i, name in enumerate(['.', '..'] + sorted(os.listdir(path))):
                if i < offset:
                    continue
                info = os.lstat(path if i < 2 else os.path.join(path, name))
                entry = qid(info) + struct.pack('<QB', i + 1, stat.S_IFMT(info.st_mode) >> 12) + text(name)
                if len(data) + len(entry) > count:
                    break
                data += entry
            return 41, struct.pack('<I', len(data)) + data
        if kind == 116:  # read
            offset, count = struct.unpack_from('<QI', b, 4)
            with open(path, 'rb') as f:
                f.seek(offset)
                data = f.read(count)
            return 117, struct.pack('<I', len(data)) + data
        raise OSError(errno.EOPNOTSUPP if kind == 30 else errno.EROFS, 'message %d' % kind)


def main():
    pairs = lambda value: value.split('=', 1)
    args = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    args.add_argument('shares', nargs='*', type=pairs, metavar='share=folder')
    args.add_argument('--late', action='append', default=[], type=pairs)
    args.add_argument('--silent', action='store_true')
    args = args.parse_args()
    started = time.monotonic()
    late = {name: float(seconds) for name, seconds in args.late}
    server = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    server.bind((socket.VMADDR_CID_ANY, 50001))
    server.listen(16)
    print('listening', flush=True)
    quiet = []
    while True:
        sock, peer = server.accept()
        print('connection from', peer, flush=True)
        if args.silent:
            quiet.append(sock)
        else:
            threading.Thread(target=Client(sock, dict(args.shares), late, started).serve, daemon=True).start()


if __name__ == '__main__':
    sys.exit(main())
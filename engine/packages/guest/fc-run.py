# FastCompute package runner. It travels inside every work package (package 1) and runs in the part's mini-PC:
#   job.json says what to run and the files are in ./files. It runs the command in ./files, streams what the
#   command prints, then packs ONLY new or changed files into out.tar.gz (package 2) with result.json last.
# Progress markers go to stderr as "@@fc:<what>[:<detail>]@@" lines; the command's own output goes to stdout.
import hashlib
import io
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import time

TAIL = 64 * 1024
BAD = set('<>:"|?*\\')
RESERVED = {'con', 'prn', 'aux', 'nul', 'conin$', 'conout$'} | {p + d for p in ('com', 'lpt') for d in '0123456789'}


def marker(*parts):
    try:
        sys.stderr.write('@@fc:' + ':'.join(str(p) for p in parts) + '@@\n')
        sys.stderr.flush()
    except OSError:
        pass  # the renter is gone; nothing to tell


def stop_job(proc):
    try:
        if hasattr(os, 'killpg'):
            os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.kill()
    except OSError:
        pass


def snapshot(root):
    found = {}
    for top, dirs, names in os.walk(root):
        dirs.sort()
        for name in names:
            p = os.path.join(top, name)
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode):
                found[p] = (st.st_size, st.st_mtime_ns)
    return found


def windows_problem(rel):
    try:
        rel.encode('utf-8')
    except UnicodeEncodeError:
        return 'its name is not valid text'
    for part in rel.split('/'):
        if not part or any(c in BAD or ord(c) < 32 for c in part):
            return "its name has characters Windows can't use"
        if part.endswith('.') or part.endswith(' ') or part.split('.')[0].lower() in RESERVED or len(part) > 255:
            return 'its name does not work on Windows'
    if len(rel) > 900:
        return 'its name is too long'
    return None


class Hasher:
    def __init__(self, f):
        self.f = f
        self.h = hashlib.sha256()

    def read(self, n=-1):
        data = self.f.read(n)
        self.h.update(data)
        return data


def run_command(command, work):
    shell = shutil.which('bash') or shutil.which('sh') or 'sh'
    tail = bytearray()
    out = sys.stdout.buffer
    proc = subprocess.Popen([shell, '-lc', command], cwd=work, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    try:
        with open('pgid', 'w') as f:
            f.write(str(proc.pid))
    except OSError:
        pass
    lost = False
    while True:
        chunk = os.read(proc.stdout.fileno(), 65536)
        if not chunk:
            break
        try:
            out.write(chunk)
            out.flush()
        except OSError:
            # the renter's connection is gone and nobody can collect the results: stop instead of using up credits
            lost = True
            stop_job(proc)
            break
        tail += chunk
        if len(tail) > TAIL:
            del tail[:len(tail) - TAIL]
    return proc.wait(), tail, lost


def main():
    with open('job.json', encoding='utf-8') as f:
        job = json.load(f)
    work = 'files'
    os.makedirs(work, exist_ok=True)
    before = snapshot(work)

    marker('computing')
    start = time.time()
    try:
        code, tail, lost = run_command(job['command'], work)
    except OSError as e:
        marker('error', 'start', str(e).replace('@', ' ')[:200])
        return 95
    if lost:
        return 97
    seconds = round(time.time() - start, 2)

    marker('packing')
    after = snapshot(work)
    changed = sorted(p for p, v in after.items() if before.get(p) != v)
    files, skipped, seen = [], [], set()
    for p in changed:
        rel = os.path.relpath(p, work).replace(os.sep, '/')
        why = windows_problem(rel)
        if not why and rel.lower() in seen:
            why = 'another result file has the same name (only capital letters differ)'
        if why:
            skipped.append({'path': rel, 'why': why})
            continue
        seen.add(rel.lower())
        files.append((p, rel))
    total = sum(after[p][0] for p, _ in files)
    listed = []
    with tarfile.open('out.tar.gz', 'w:gz', compresslevel=1 if total > 64 * 1024 * 1024 else 6,
                      format=tarfile.PAX_FORMAT) as t:
        for p, rel in files:
            try:
                info = t.gettarinfo(p, arcname='files/' + rel)
                f = open(p, 'rb')
            except OSError:
                skipped.append({'path': rel, 'why': 'it vanished before it could be packed'})
                continue
            with f:
                if not info.isreg():
                    skipped.append({'path': rel, 'why': 'it is not a normal file'})
                    continue
                info.uid = info.gid = 0
                info.uname = info.gname = ''
                info.mode = 0o644
                h = Hasher(f)
                t.addfile(info, h)
            listed.append({'path': rel, 'size': info.size, 'sha256': h.h.hexdigest()})
        result = {
            'v': 1, 'tool': job.get('tool'), 'exitCode': code, 'seconds': seconds,
            'outputTail': tail.decode('utf-8', 'replace'), 'files': listed, 'skipped': skipped,
        }
        data = json.dumps(result).encode('utf-8')
        info = tarfile.TarInfo('result.json')
        info.size = len(data)
        info.mtime = int(time.time())
        info.mode = 0o644
        t.addfile(info, io.BytesIO(data))
    h = hashlib.sha256()
    size = 0
    with open('out.tar.gz', 'rb') as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
            size += len(b)
    marker('result', h.hexdigest(), size)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as e:  # the renter shows this as a friendly error
        marker('error', 'runner', (type(e).__name__ + ': ' + str(e)).replace('@', ' ').replace('\n', ' ')[:300])
        sys.exit(96)

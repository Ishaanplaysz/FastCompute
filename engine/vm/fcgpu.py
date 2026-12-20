#!/usr/bin/env python3
"""fcgpu: run GPU programs on the graphics card your FastCompute computer rented.

Get it inside your rented computer:   curl -O gpu.fastcompute.internal/fcgpu.py

  python3 fcgpu.py                    which graphics card this computer can use
  python3 fcgpu.py speedtest          how fast it is
  python3 fcgpu.py fractal [x.png]    draw a fractal picture
  python3 fcgpu.py example            run a small example program (it squares 1024 numbers)
  python3 fcgpu.py run PROGRAM.wgsl --workgroups 16 --buf data.bin --buf 4096 [--passes 1] [--out out]

Programs are WGSL compute shaders (the WebGPU shading language). The entry point is "fn main", and buffer N is
  @group(0) @binding(N) var<storage, read_write> name: array<...>;
--buf FILE starts a buffer with that file's bytes; --buf NUMBER makes an empty (all zero) buffer of that many bytes.
Every buffer comes back after the program ran (out0.bin, out1.bin, ...).

From Python:
  import fcgpu
  outputs = fcgpu.run(code, workgroups=16, buffers=[my_bytes, 4096])   # a list of bytes, one per buffer

Limits: 8 buffers, 16 MB each, 32 MB in total; 60 seconds per job. You pay only for the GPU-seconds your jobs use.
Jobs that cost credits are POSTs with the headers X-FastCompute-GPU: 1 and Content-Type: application/json. This helper
sends them (web pages can't). With curl:
  curl -X POST -H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json' gpu.fastcompute.internal/speedtest
Games and normal apps can't use this graphics card: it runs GPU programs written in WGSL.
"""
import argparse
import base64
import json
import os
import struct
import sys
import urllib.error
import urllib.request

ADDRESS = 'http://gpu.fastcompute.internal'
TIMEOUT = 400  # seconds: a job may take up to 5 minutes to come back

EXAMPLE = """@group(0) @binding(0) var<storage, read_write> nums: array<f32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i < arrayLength(&nums)) {
    nums[i] = nums[i] * nums[i];
  }
}
"""


class GpuError(Exception):
    """The job did not work. The message says why, in plain words."""


def _opener():
    # The computer's web traffic goes through FastCompute's link (http_proxy); use it even if it is not set here.
    proxy = os.environ.get('http_proxy') or os.environ.get('HTTP_PROXY') or 'http://127.0.0.1:3128'
    return urllib.request.build_opener(urllib.request.ProxyHandler({'http': proxy}))


def _call(path, body=None):
    # body: a job that costs credits (a POST with FastCompute's header); None: a free page (GET)
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode('utf-8')
        headers['Content-Type'] = 'application/json'
        headers['X-FastCompute-GPU'] = '1'
    req = urllib.request.Request(ADDRESS + path, data=data, headers=headers, method='GET' if data is None else 'POST')
    try:
        with _opener().open(req, timeout=TIMEOUT) as res:
            return res.read(), res.headers.get('Content-Type', '')
    except urllib.error.HTTPError as e:
        text = e.read().decode('utf-8', 'replace').strip()
        try:
            text = json.loads(text).get('error') or text
        except ValueError:
            pass
        raise GpuError(text or 'The graphics card did not answer (%s).' % e.code) from None
    except urllib.error.URLError as e:
        raise GpuError('Could not reach the FastCompute app (%s). Is FastCompute running on your PC?' % e.reason) from None


def info():
    """Which graphics card this computer can use (text)."""
    return _call('/')[0].decode('utf-8', 'replace')


def speedtest():
    """Runs the speed test; returns its text."""
    return _call('/speedtest', {})[0].decode('utf-8', 'replace')


def fractal(path='fractal.png'):
    """Draws a fractal picture and saves it as a PNG file."""
    png = _call('/fractal', {})[0]
    with open(path, 'wb') as f:
        f.write(png)
    return path


def run(code, workgroups, buffers, passes=1, read=None):
    """Runs a WGSL program on the graphics card.

    workgroups: a number or (x, y, z): how many workgroups to start.
    buffers: a list; each item is bytes (the buffer starts with them) or an int (that many zero bytes).
    passes: how many times to run the program (the buffers keep their contents in between).
    read: which buffers to send back (default: all), as a list of True/False.
    Returns a list of bytes, one for each buffer sent back.
    """
    wg = list(workgroups) if isinstance(workgroups, (list, tuple)) else [workgroups]
    bufs = []
    for i, b in enumerate(buffers):
        if isinstance(b, int):
            one = {'size': b}
        else:
            if hasattr(b, 'tobytes'):
                b = b.tobytes()  # numpy arrays and array.array
            one = {'data': base64.b64encode(bytes(b)).decode('ascii')}
        if read is not None:
            one['read'] = bool(read[i])
        bufs.append(one)
    body, _ = _call('/run', {'code': code, 'workgroups': wg, 'passes': passes, 'buffers': bufs})
    answer = json.loads(body.decode('utf-8'))
    if not answer.get('ok'):
        raise GpuError(answer.get('error') or 'The GPU job failed.')
    run.last = answer
    return [base64.b64decode(x) for x in answer.get('outputs', [])]


def _example():
    nums = struct.pack('<1024f', *range(1024))
    out = run(EXAMPLE, workgroups=16, buffers=[nums])
    squares = struct.unpack('<1024f', out[0])
    print('The program:')
    print(EXAMPLE)
    print('Numbers 0..7 squared on the graphics card:', [int(x) for x in squares[:8]])
    print('%s (%.2f GPU-seconds, %s credits)' % (run.last.get('text', ''), run.last.get('gpu_seconds', 0), run.last.get('credits', 0)))


def main(argv=None):
    p = argparse.ArgumentParser(prog='fcgpu.py', description='Run GPU programs on your rented graphics card.',
                                epilog='Example: python3 fcgpu.py example')
    sub = p.add_subparsers(dest='cmd')
    sub.add_parser('info', help='which graphics card this computer can use')
    sub.add_parser('speedtest', help='how fast the graphics card is')
    fr = sub.add_parser('fractal', help='draw a fractal picture')
    fr.add_argument('file', nargs='?', default='fractal.png')
    sub.add_parser('example', help='run a small example program')
    r = sub.add_parser('run', help='run your own WGSL program')
    r.add_argument('program', help='a .wgsl file')
    r.add_argument('--workgroups', required=True, help='X or X,Y or X,Y,Z')
    r.add_argument('--buf', action='append', required=True, help='a file (starting bytes) or a number of zero bytes; once per buffer, in order')
    r.add_argument('--passes', type=int, default=1)
    r.add_argument('--out', default='out', help='output files are OUT0.bin, OUT1.bin, ...')
    a = p.parse_args(argv)
    try:
        if a.cmd in (None, 'info'):
            print(info())
        elif a.cmd == 'speedtest':
            print(speedtest())
        elif a.cmd == 'fractal':
            print('Saved', fractal(a.file))
        elif a.cmd == 'example':
            _example()
        elif a.cmd == 'run':
            with open(a.program, encoding='utf-8') as f:
                code = f.read()
            bufs = []
            for b in a.buf:
                if b.isdigit():
                    bufs.append(int(b))
                else:
                    with open(b, 'rb') as f:
                        bufs.append(f.read())
            wg = [int(x) for x in a.workgroups.split(',')]
            outs = run(code, wg, bufs, passes=a.passes)
            for i, data in enumerate(outs):
                name = '%s%d.bin' % (a.out, i)
                with open(name, 'wb') as f:
                    f.write(data)
                print('Saved', name, '(%d bytes)' % len(data))
            print('%s (%.2f GPU-seconds, %s credits)' % (run.last.get('text', ''), run.last.get('gpu_seconds', 0), run.last.get('credits', 0)))
    except GpuError as e:
        print('fcgpu:', e, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())

#!/usr/bin/env python3
"""fcgpu: run GPU programs on the graphics card your FastCompute computer rented.

Get it inside your rented computer:   curl -O gpu.fastcompute.internal/fcgpu.py

  python3 fcgpu.py                    the default graphics card
  python3 fcgpu.py devices            list available cards, their IDs and prices
  python3 fcgpu.py speedtest          how fast it is
  python3 fcgpu.py fractal [x.png]    draw a fractal picture
  python3 fcgpu.py example            run a small example program (it squares 1024 numbers)
  blender -b --factory-startup -Y my.blend --python fcgpu.py -- blender --device ID --backend CUDA --out preview.png
                                      paid Cycles preview on a card that lists CUDA or ONEAPI
  python3 fcgpu.py run PROGRAM.wgsl --workgroups 16 --buf data.bin --buf 4096 [--passes 1] [--out out]

Add --device ID to a job to pick a card. Without it, the first card runs the job.

Programs are WGSL compute shaders (the WebGPU shading language). The entry point is "fn main", and buffer N is
  @group(0) @binding(N) var<storage, read_write> name: array<...>;
--buf FILE starts a buffer with that file's bytes; --buf NUMBER makes an empty (all zero) buffer of that many bytes.
Every buffer comes back after the program ran (out0.bin, out1.bin, ...).

From Python:
  import fcgpu
  outputs = fcgpu.run(code, workgroups=16, buffers=[my_bytes, 4096])   # a list of bytes, one per buffer
  cards = fcgpu.devices()
  outputs = cards[0].run(code, workgroups=16, buffers=[my_bytes, 4096])
  results = fcgpu.map(code, jobs, cards=cards)   # independent jobs, returned in input order

Limits: 8 buffers, 16 MB each, 32 MB in total; 60 seconds per job. You pay only for the GPU-seconds your jobs use.
Jobs that cost credits are POSTs with the headers X-FastCompute-GPU: 1 and Content-Type: application/json. This helper
sends them (web pages can't). With curl:
  curl -X POST -H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json' gpu.fastcompute.internal/speedtest
Games and normal apps can't use this graphics card: it runs GPU programs written in WGSL.
Blender previews send mesh positions, basic colors and camera angle to the chosen host.
The host sees geometry even outside the picture. Use trusted files only. 512x512, perspective, 1 to 8192 triangles.
"""
import argparse
import base64
import json
import os
import re
import struct
import sys
from typing import NamedTuple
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


class Device(NamedTuple):
    """A card assembled with this computer. Price is in credits per GPU minute."""
    id: str
    name: str
    price: float
    blender: str = None

    def run(self, code, workgroups, buffers, passes=1, read=None):
        return _run(code, workgroups, buffers, passes, read, device=self)[0]


def _device_id(device):
    key = device.id if isinstance(device, Device) else device
    if not isinstance(key, str) or not re.fullmatch(r'g[0-9a-f]{24}', key):
        raise GpuError('Use a graphics card ID from python3 fcgpu.py devices.')
    return key


def _path(job, device):
    return '/' + job if device is None else '/devices/%s/%s' % (_device_id(device), job)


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
    """The default graphics card (text)."""
    return _call('/')[0].decode('utf-8', 'replace')


def devices():
    """This computer's cards in default order. Listing cards costs no credits."""
    data, _ = _call('/devices')
    return [Device(**row) for row in json.loads(data)]


def speedtest(*, device=None):
    """Runs the speed test; returns its text."""
    return _call(_path('speedtest', device), {})[0].decode('utf-8', 'replace')


def fractal(path='fractal.png', *, device=None):
    """Draws a fractal picture and saves it as a PNG file."""
    png = _call(_path('fractal', device), {})[0]
    with open(path, 'wb') as f:
        f.write(png)
    return path


def _mesh():
    """Flatten the current frame on the renter's PC. Never send a file, node graph or script."""
    try:
        import bpy
    except ImportError:
        raise GpuError('Run this command in Blender, not ordinary Python.') from None
    scene = bpy.context.scene
    graph = bpy.context.evaluated_depsgraph_get()
    camera = scene.camera and scene.camera.evaluated_get(graph)
    if not camera or camera.data.type != 'PERSP':
        raise GpuError('Choose a perspective camera in your Blender scene.')
    view = camera.matrix_world.normalized().inverted()
    mesh = bytearray(struct.pack('<f', camera.data.angle_x))
    count = 0
    for obj in bpy.context.view_layer.objects:
        if obj.type != 'MESH' or obj.hide_render or not obj.visible_get():
            continue
        evaluated = obj.evaluated_get(graph)
        data = evaluated.data
        transform = view @ evaluated.matrix_world
        data.calc_loop_triangles()
        count += len(data.loop_triangles)
        if count > 8192:
            raise GpuError('This preview is too big. Use at most 8,192 triangles.')
        for tri in data.loop_triangles:
            coords = [v for i in tri.vertices for v in (transform @ data.vertices[i].co)]
            mat = evaluated.material_slots[tri.material_index].material if tri.material_index < len(evaluated.material_slots) else None
            rgb = mat.diffuse_color[:3] if mat else (0.65, 0.65, 0.65)
            mesh.extend(struct.pack('<12f', *coords, *(min(1, max(0, c)) for c in rgb)))
    if not count:
        raise GpuError('No visible mesh found. Add a mesh in front of the camera.')
    return base64.b64encode(mesh).decode('ascii')


def _export(args):
    """Local Blender stdout only: the saved frame, or an inclusive range for the renter app."""
    if not args:
        yield {'mesh': _mesh()}
        return
    invalid = 'Choose 2 to 8 consecutive frames between 1 and 250000.'
    if len(args) != 2 or not all(re.fullmatch(r'[1-9][0-9]{0,5}', arg) for arg in args):
        raise GpuError(invalid)
    first, last = (int(arg) for arg in args)
    if not (1 <= first < last <= 250000 and last - first < 8):
        raise GpuError(invalid)

    import bpy
    scene = bpy.context.scene
    for frame in range(first, last + 1):
        scene.frame_set(frame)
        yield {'frame': scene.frame_current, 'mesh': _mesh()}


def blender_preview(device, backend, path='preview.png'):
    """Send the current mesh to an explicitly selected Blender rental and save its PNG."""
    card = next((d for d in devices() if d.id == _device_id(device)), None)
    if not card or backend not in ('CUDA', 'ONEAPI') or card.blender != backend:
        raise GpuError('Check the card and its Blender backend with python3 fcgpu.py devices.')
    if isinstance(device, Device) and device.price != card.price:
        raise GpuError('The GPU price changed. Review the price before rendering.')
    if os.path.exists(path):
        raise GpuError('Choose a new output file. That one already exists.')
    body, _ = _call(_path('blender', card), {'backend': backend, 'price': card.price, 'mesh': _mesh()})
    result = json.loads(body)
    with open(path, 'xb') as f:
        f.write(base64.b64decode(result['png'], validate=True))
    return result


def run(code, workgroups, buffers, passes=1, read=None, *, device=None):
    """Runs a WGSL program on the graphics card.

    workgroups: a number or (x, y, z): how many workgroups to start.
    buffers: a list; each item is bytes (the buffer starts with them) or an int (that many zero bytes).
    passes: how many times to run the program (the buffers keep their contents in between).
    read: which buffers to send back (default: all), as a list of True/False.
    device: a Device or its ID from devices() (default: the first card).
    Returns a list of bytes, one for each buffer sent back.
    """
    outputs, run.last = _run(code, workgroups, buffers, passes, read, device=device)
    return outputs


def _run(code, workgroups, buffers, passes, read, *, device):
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
    body, _ = _call(_path('run', device), {'code': code, 'workgroups': wg, 'passes': passes, 'buffers': bufs})
    answer = json.loads(body.decode('utf-8'))
    if not answer.get('ok'):
        raise GpuError(answer.get('error') or 'The GPU job failed.')
    return [base64.b64decode(x) for x in answer.get('outputs', [])], answer


def map(code, jobs, *, cards=None):
    """Run independent jobs across the chosen cards (all by default), returning outputs in job order.

    Each job is a dict with workgroups, buffers and optionally passes and read. Each card costs its own
    rate. An empty batch returns [] without contacting the app. If a job fails, already submitted
    jobs may finish and cost credits. No job is retried.
    """
    from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
    from itertools import chain

    waiting = iter(jobs)
    try:
        first = next(waiting)
    except StopIteration:
        return []
    waiting = chain((first,), waiting)

    available = {d.id: d for d in devices()}
    ids = list(available) if cards is None else [_device_id(d) for d in cards]
    if not ids or any(key not in available for key in ids):
        raise GpuError('Choose available cards from python3 fcgpu.py devices.')
    if len(set(ids)) != len(ids):
        raise GpuError('Choose each graphics card only once.')

    free = [available[key] for key in ids]
    pending = {}
    results = []
    with ThreadPoolExecutor(max_workers=len(free)) as pool:
        while True:
            for card, job in zip(free, waiting):
                # A job may have failed while the caller's iterator prepared the next input.
                for task in pending:
                    if task.done():
                        task.result()
                pending[pool.submit(card.run, code, **job)] = (len(results), card)
                results.append(None)
            if not pending:
                return results
            free = []
            for finished in wait(pending, return_when=FIRST_COMPLETED).done:
                index, card = pending.pop(finished)
                results[index] = finished.result()
                free.append(card)


def _receipt(result):
    if result.get('pay_with') == 'cash_hours':
        cost = 'paid with Bonus hours'
    else:
        credits = ('%.6f' % result['credits']).rstrip('0').rstrip('.')
        cost = 'estimated %s credits' % credits
    return '(%.2f GPU-seconds, %s)' % (result['gpu_seconds'], cost)


def _example(device):
    nums = struct.pack('<1024f', *range(1024))
    out = run(EXAMPLE, workgroups=16, buffers=[nums], device=device)
    squares = struct.unpack('<1024f', out[0])
    print('The program:')
    print(EXAMPLE)
    print('Numbers 0..7 squared on the graphics card:', [int(x) for x in squares[:8]])
    print(run.last.get('text', ''), _receipt(run.last))


def main(argv=None):
    p = argparse.ArgumentParser(prog='fcgpu.py', description='Run GPU programs on your rented graphics card.',
                                epilog='Example: python3 fcgpu.py example')
    sub = p.add_subparsers(dest='cmd')
    sub.add_parser('info', help='the default graphics card')
    sub.add_parser('devices', help='show card IDs and prices')
    bl = sub.add_parser('blender', help='preview the current scene in Blender on a rented card')
    bl.add_argument('--device', required=True)
    bl.add_argument('--backend', required=True, choices=['CUDA', 'ONEAPI'])
    bl.add_argument('--out', default='preview.png')
    speed = sub.add_parser('speedtest', help='how fast the graphics card is')
    fr = sub.add_parser('fractal', help='draw a fractal picture')
    fr.add_argument('file', nargs='?', default='fractal.png')
    example = sub.add_parser('example', help='run a small example program')
    r = sub.add_parser('run', help='run your own WGSL program')
    r.add_argument('program', help='a .wgsl file')
    r.add_argument('--workgroups', required=True, help='X or X,Y or X,Y,Z')
    r.add_argument('--buf', action='append', required=True, help='a file (starting bytes) or a number of zero bytes; once per buffer, in order')
    r.add_argument('--passes', type=int, default=1)
    r.add_argument('--out', default='out', help='output files are OUT0.bin, OUT1.bin, ...')
    for cmd in (speed, fr, example, r):
        cmd.add_argument('--device', help='pick a card ID from fcgpu.py devices (default: first card)')
    a = p.parse_args(argv)
    try:
        if a.cmd in (None, 'info'):
            print(info())
        elif a.cmd == 'devices':
            cards = devices()
            if not cards:
                print('No graphics cards are available to this computer right now.')
            for card in cards:
                print('%s  %s  %s credits per GPU minute' % card[:3] + ('  Blender: ' + card.blender if card.blender else ''))
        elif a.cmd == 'blender':
            result = blender_preview(a.device, a.backend, a.out)
            print('Saved', a.out, _receipt(result))
        elif a.cmd == 'speedtest':
            print(speedtest(device=a.device))
        elif a.cmd == 'fractal':
            print('Saved', fractal(a.file, device=a.device))
        elif a.cmd == 'example':
            _example(a.device)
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
            outs = run(code, wg, bufs, passes=a.passes, device=a.device)
            for i, data in enumerate(outs):
                name = '%s%d.bin' % (a.out, i)
                with open(name, 'wb') as f:
                    f.write(data)
                print('Saved', name, '(%d bytes)' % len(data))
            print(run.last.get('text', ''), _receipt(run.last))
    except GpuError as e:
        print('fcgpu:', e, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    if 'bpy' in sys.modules and '--' in sys.argv:
        args = sys.argv[sys.argv.index('--') + 1:]
        if args[:1] == ['export']:
            try:
                for data in _export(args[1:]):
                    print('FC_SCENE:' + json.dumps(data), flush=True)
            except GpuError as exc:
                print('FC_SCENE:' + json.dumps({'error': str(exc)}), flush=True)
        elif main(args):
            raise GpuError('Could not render the Blender preview.')
    else:
        sys.exit(main())

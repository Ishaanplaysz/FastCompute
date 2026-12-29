"""Run inside a trusted, offline Ubuntu lab, not on a renter's PC.

    python3 venus-smoke.py                          # QEMU/Venus on XFCE :1
    python3 venus-smoke.py --gpu-pv                 # Hyper-V/Dozen in the current X11 session
    python3 venus-smoke.py --gpu-pv --compute-only  # Headless; NOT a graphics test

Both GPU-PV stages need Hyper-V VMBus, dxgkrnl (/dev/dxg), D3D12/DXCore and Mesa Dozen.
All modes need arc-compute.py alongside this script, Python vulkan and vulkaninfo
(vulkan-tools). Screen checks also need vkcube (vulkan-tools), xwininfo (x11-utils)
and python3-pil with XCB. Both use stdbuf (coreutils) to flush vkcube's
device selection before stopping it. Check the remote viewer and input separately.

For Venus, default presentation is diagnostic. The separate sw presentation
must show motion on the same hardware GPU, even if the default path worked.
"""
import argparse
from importlib.util import find_spec
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import time


def output(env, *args):
    return subprocess.check_output(args, env=env, text=True, timeout=10)


def arc_device(summary, gpu_pv=False):
    driver = 'DOZEN' if gpu_pv else 'VENUS'
    devices = re.split(r'^GPU\d+:\s*$', summary, flags=re.MULTILINE)[1:]
    if len(devices) != 1:
        raise RuntimeError(f'Expected exactly one Vulkan device with {driver}; found {len(devices)}')
    fields = dict(re.findall(r'^\s*(\w+)\s*=\s*(.+)$', devices[0], re.MULTILINE))
    name = fields.get('deviceName', '')
    prefix = 'Microsoft Direct3D12' if gpu_pv else 'Virtio-GPU Venus'
    if (fields.get('driverID') != f'DRIVER_ID_MESA_{driver}'
            or fields.get('deviceType') != 'PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU'
            or fields.get('vendorID') != '0x8086' or fields.get('deviceID', '').lower() != '0x7d55'
            or not name.startswith(prefix) or not re.search(r'Intel.*Arc', name)
            or re.search(r'warp|basic render|software|swrast|softpipe|llvmpipe|lavapipe|swiftshader', name, re.IGNORECASE)):
        raise RuntimeError(f"Expected {driver} on Intel Arc 8086:7d55, got {name!r} "
                           f"({fields.get('vendorID')}:{fields.get('deviceID')}, {fields.get('driverID')})")
    return name


def check_compute(env, device, backend):
    script = Path(__file__).with_name('arc-compute.py')
    raw = subprocess.check_output([sys.executable, '-B', str(script), backend], env=env, text=True, timeout=45)
    try:
        result = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError('arc-compute.py returned invalid JSON') from exc
    if not isinstance(result, dict) or result.get('device') != device or result.get('backend') != backend:
        raise RuntimeError(f'arc-compute.py did not report {device} via {backend}')
    checked = result.get('checked')
    if (not isinstance(checked, int) or checked != 65536
            or result.get('sha256') != '8c3e12a90e0a728a1d5a4f9579df676767a93e5002cfe85f98de46af2f586328'):
        raise RuntimeError('Expected 65,536 correct squares and their reference SHA-256 from arc-compute.py')
    print(f'Guest compute: {checked} correct squares on {device} ({backend})')


def cube_window(env):
    tree = output(env, 'xwininfo', '-root', '-tree')
    windows = re.findall(r'(0x[\da-f]+) "Vkcube X11".*?1280x720[+-]\d+[+-]\d+\s+([+-]\d+)([+-]\d+)', tree)
    if len(windows) > 1:
        raise RuntimeError('Close other vkcube windows before running this check')
    return windows[0] if windows else None


def moving(frames):
    from PIL import ImageChops

    def bright_pixels(rgb):
        red, green, blue = rgb.split()
        strongest = ImageChops.lighter(red, ImageChops.lighter(green, blue))
        return sum(strongest.histogram()[32:])

    counts = [bright_pixels(ImageChops.difference(a, b)) for a, b in zip(frames, frames[1:])]
    print(f'Changed pixels: {counts}')
    return (len(frames) == 3 and min(counts) > 1280 * 720 // 100
            and all(bright_pixels(f) > 1280 * 720 // 20 and f.getcolors(2) is None for f in frames))


def selected_arc(log, device):
    selected = [line.strip() for line in log.splitlines() if line.lstrip().startswith('Selected GPU ')]
    if len(selected) != 1:
        return False
    expected = f'Selected GPU 0: {device}, type: IntegratedGpu'
    # Recent Vulkan Tools append API and driver versions to the selection line.
    version = r'\d+ \(\d+\.\d+\.\d+\)'
    return re.fullmatch(re.escape(expected) + rf'(?:, apiVersion: {version}, driverVersion: {version})?', selected[0]) is not None


def check_window(env, device, *, default_venus=False):
    from PIL import ImageGrab

    def finish(cube, frames=None):
        log, _ = cube.communicate(timeout=5)
        on_arc = selected_arc(log, device)
        # Even a clean exit is premature unless we stopped the cube after sampling.
        if frames is None or cube.returncode not in (-signal.SIGTERM, 0):
            status = f'vkcube stopped unexpectedly (exit {cube.returncode})'
            if default_venus and cube.returncode == -signal.SIGABRT and on_arc:
                print(f'{status}: default Venus presentation aborted; checking sw separately', file=sys.stderr)
                return False
            raise RuntimeError(f'{status}: {log.strip()}')
        if not on_arc:
            raise RuntimeError(f'vkcube did not run on the expected Arc: {log.strip()}')
        return moving(frames)

    print(f"Presentation: {env.get('MESA_VK_WSI_DEBUG', 'default')}")
    if cube_window(env):
        raise RuntimeError('Close the existing vkcube window first')
    cmd = ['stdbuf', '-oL', '-eL', 'vkcube', '--wsi', 'xcb', '--width', '1280', '--height', '720']
    with subprocess.Popen(cmd, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as cube:
        try:
            deadline = time.monotonic() + 10
            window = None
            while time.monotonic() < deadline and cube.poll() is None:
                current = cube_window(env)
                if current and current == window:
                    break
                window = current
                time.sleep(0.2)
            else:
                if cube.poll() is not None:
                    return finish(cube)
                raise RuntimeError('No stable 1280x720 Vulkan window')

            # Measure only the client, not the clock, panel or window decorations.
            _, x, y = window
            x, y = int(x), int(y)
            frames = []
            for delay in (0.2, 0.37, 0.79):
                time.sleep(delay)
                if cube.poll() is not None:
                    return finish(cube)
                screen = ImageGrab.grab(xdisplay=env['DISPLAY'])
                if not (0 <= x <= screen.width - 1280 and 0 <= y <= screen.height - 720):
                    raise RuntimeError('Vulkan window does not fit on the desktop')
                frames.append(screen.crop((x, y, x + 1280, y + 720)).convert('RGB'))
                current = cube_window(env)
                if cube.poll() is not None:
                    return finish(cube)
                if current != window:
                    raise RuntimeError('Vulkan window moved or closed during capture')
            # A black swapchain may never reach a requested frame count. Stop our own
            # child after the timed samples, not after a number of presented frames.
            cube.terminate()
            return finish(cube, frames)
        finally:
            if cube.poll() is None:
                cube.kill()


def gpu_pv_environment(compute_only):
    if not Path('/sys/bus/vmbus').is_dir():
        raise RuntimeError('Hyper-V VMBus missing; run inside the Ubuntu Hyper-V guest')
    if not Path('/dev/dxg').is_char_device():
        raise RuntimeError('Missing /dev/dxg character device; check GPU-PV assignment and guest dxgkrnl')
    if not os.access('/dev/dxg', os.R_OK | os.W_OK):
        raise RuntimeError('The guest user needs read/write access to /dev/dxg')
    drivers = {p.resolve() for root in ('/usr', '/opt/wsl-mesa')
               for p in (Path(root) / 'share/vulkan/icd.d').glob('dzn*.json') if p.is_file()}
    if len(drivers) != 1:
        raise RuntimeError(f'Expected one Mesa Dozen ICD (dzn*.json) in /usr/share/vulkan/icd.d or '
                           f'/opt/wsl-mesa/share/vulkan/icd.d; found {len(drivers)}')
    env = dict(os.environ, LC_ALL='C', VK_DRIVER_FILES=str(drivers.pop()))
    for key in ('MESA_VK_WSI_DEBUG', 'VK_ICD_FILENAMES', 'VK_ADD_DRIVER_FILES'):
        env.pop(key, None)
    tools = {'vulkaninfo': 'vulkan-tools'}
    if compute_only:
        env.pop('DISPLAY', None)
        env.pop('WAYLAND_DISPLAY', None)
    else:
        if not env.get('DISPLAY'):
            raise RuntimeError('Missing DISPLAY; run in the Ubuntu X11 session or use --gpu-pv --compute-only '
                               'without testing graphics')
        tools.update(vkcube='vulkan-tools', xwininfo='x11-utils', stdbuf='coreutils')
    for command, package in tools.items():
        if not shutil.which(command):
            raise RuntimeError(f'Missing {command} ({package}) in the guest PATH')
    if not Path(__file__).with_name('arc-compute.py').is_file():
        raise RuntimeError('Place arc-compute.py beside venus-smoke.py')
    if find_spec('vulkan') is None:
        raise RuntimeError(f'Missing Python vulkan bindings for {sys.executable}')
    if not compute_only:
        try:
            from PIL import features
        except ImportError as exc:
            raise RuntimeError('Missing python3-pil with XCB support') from exc
        if not features.check('xcb'):
            raise RuntimeError('python3-pil needs XCB support for screen capture')
    return env


def gpu_pv_probe(compute_only):
    stage = 'prerequisite'
    try:
        env = gpu_pv_environment(compute_only)
        try:
            summary = output(env, 'vulkaninfo', '--summary')
        except subprocess.SubprocessError as exc:
            raise RuntimeError(f'Check the Dozen ICD and guest D3D12/DXCore libraries: {exc}') from exc
        device = arc_device(summary, gpu_pv=True)
        stage = 'compute'
        check_compute(env, device, 'dozen')
        if compute_only:
            print('GPU-PV compute-only passed; XCB presentation NOT TESTED. This is not graphics proof.')
            return
        stage = 'presentation'
        if not check_window(env, device):
            raise RuntimeError('Black, static or insufficiently visible GPU-PV cube; keep the XCB window unobstructed')
        print(f'Guest Dozen motion on {device}; not a GPU usage limit test')
    except (RuntimeError, OSError, subprocess.SubprocessError, ImportError) as exc:
        raise SystemExit(f'GPU-PV {stage} failed: {exc}') from exc


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
                                     allow_abbrev=False)
    parser.add_argument('--gpu-pv', action='store_true', help='Check Hyper-V/Dozen instead of QEMU/Venus')
    parser.add_argument('--compute-only', action='store_true', help='GPU-PV only: skip X11 and presentation checks')
    args = parser.parse_args(argv)
    if args.compute_only and not args.gpu_pv:
        parser.error('--compute-only requires --gpu-pv')
    if args.gpu_pv:
        gpu_pv_probe(args.compute_only)
        return

    drivers = list(Path('/usr/share/vulkan/icd.d').glob('virtio*json'))
    if len(drivers) != 1 or not os.access('/dev/dri/renderD128', os.R_OK | os.W_OK):
        raise RuntimeError('Missing virtio Vulkan driver or access to the guest render device')
    env = dict(os.environ, LC_ALL='C', DISPLAY=':1', VK_DRIVER_FILES=str(drivers[0]),
               XDG_RUNTIME_DIR=str(Path.home() / '.cache' / 'fc-runtime'))
    for key in ('MESA_VK_WSI_DEBUG', 'VK_ICD_FILENAMES', 'VK_ADD_DRIVER_FILES'):
        env.pop(key, None)
    device = arc_device(output(env, 'vulkaninfo', '--summary'))
    check_compute(env, device, 'venus')
    default = check_window(env, device, default_venus=True)
    if not check_window(dict(env, MESA_VK_WSI_DEBUG='sw'), device):
        raise RuntimeError('No moving cube with software presentation')
    print(f'Guest Vulkan: default motion={default}, sw motion=True')


if __name__ == '__main__':
    main()

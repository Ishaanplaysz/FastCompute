"""Private Ubuntu GPU-PV guest. Only the authenticated renter can reach its desktop or terminal."""
from contextlib import ExitStack, contextmanager, suppress
import ctypes as c
import errno
import os
from pathlib import Path
import re
from runpy import run_path
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time


RUNTIME = Path('/run/fc-pv')
LIB = Path('/usr/lib/wsl')
IDENTITY = 'FastCompute-GPU-PV-v6'
COMPUTE = 'd3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5'
PROOF = COMPUTE + ':motion-3'
CHECKED = 'Intel Arc / D3D12: all 65,536 GPU results matched.'
# Only these exit codes and an empty receipt identify a failed stage to PID 1.
ARC_FAILED, DISPLAY_FAILED, XFCE_FAILED, TERMINAL_FAILED, LINK_FAILED, GLX_FAILED = 21, 22, 23, 24, 25, 26
GNOME_FAILED = 27
WORKSPACE_FAILED, CONFIG_FAILED, BROKER_FAILED, ISOLATION_FAILED = 32, 33, 35, 36
VSOCK_FAILED, AUTH_FAILED = 37, 38
GNOME_SETUP_FAILED, PIPEWIRE_FAILED, GNOME_SHELL_FAILED, GNOME_CAPTURE_FAILED = 41, 42, 43, 44
GNOME_APP_FAILED, GNOME_VIEWER_FAILED, GNOME_INPUT_FAILED = 45, 46, 47
GNOME_FAILURES = (ARC_FAILED, GNOME_SETUP_FAILED, PIPEWIRE_FAILED, GNOME_SHELL_FAILED, GNOME_CAPTURE_FAILED,
                  GNOME_APP_FAILED, GNOME_VIEWER_FAILED, GNOME_INPUT_FAILED)
WELCOME = """[[ -t 0 && -t 1 && -n $WINDOWID ]] || exit 1
printf '%s\\n' 'FastCompute  |  Intel Arc GPU-PV'
arc-check || exit 1
printf '%s\\n' 'This desktop is offline. Stop turns it off and erases your files.' \\
    'See which GPU Ubuntu is using: glxinfo -B' \\
    'Open a 3D window: glxgears' \\
    'Run the GPU calculation again: arc-check'
(umask 077; printf '%s' "$WINDOWID" > /run/fc-pv/terminal-id &&
    mv -T /run/fc-pv/terminal-id /run/fc-pv/terminal-ready) || exit 1
"""


class DesktopFailure(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


@contextmanager
def stage(code, *extra_errors):
    try:
        yield
    except DesktopFailure:
        raise
    except (OSError, RuntimeError, AttributeError, ImportError, ValueError, KeyError, c.ArgumentError,
            subprocess.SubprocessError, *extra_errors) as error:
        raise DesktopFailure(code, str(error)) from error


def offline(gl):
    # The broker has already reserved its sole unbound VSOCK. Neither Xvnc nor
    # anything launched from the terminal should be able to open another one.
    class Comparison(c.Structure):
        _fields_ = [('arg', c.c_uint), ('op', c.c_int), ('mask', c.c_uint64), ('value', c.c_uint64)]

    sec = c.CDLL('libseccomp.so.2')
    bind, require = gl['bind'], gl['require']
    ptr, integer = c.c_void_p, c.c_int
    resolve = bind(sec, 'seccomp_syscall_resolve_name', integer, c.c_char_p)
    rule = bind(sec, 'seccomp_rule_add_array', integer, ptr, c.c_uint, integer, c.c_uint, ptr)
    ctx = bind(sec, 'seccomp_init', ptr, c.c_uint)(0x7fff0000)  # SCMP_ACT_ALLOW
    require(ctx, 'Cannot initialize desktop socket restrictions')
    try:
        deny = 0x00050000  # SCMP_ACT_ERRNO
        for family in (socket.AF_INET, socket.AF_INET6, socket.AF_VSOCK):
            arg = Comparison(0, 7, 0xffffffff, family)  # SCMP_CMP_MASKED_EQ on the int domain
            require(rule(ctx, deny | errno.EAFNOSUPPORT, resolve(b'socket'), 1, c.byref(arg)) == 0,
                    'Cannot restrict desktop sockets')
        # io_uring can also create sockets without a socket(2) call.
        require(rule(ctx, deny | errno.ENOSYS, resolve(b'io_uring_setup'), 0, None) == 0,
                'Cannot restrict asynchronous sockets')
        require(bind(sec, 'seccomp_load', integer, ptr)(ctx) == 0, 'Cannot isolate desktop sockets')
    finally:
        bind(sec, 'seccomp_release', None, ptr)(ctx)


def check_gpu(gl):
    with ExitStack() as stack:
        x, lib = c.CDLL('libX11.so.6'), c.CDLL('libGL.so.1')
        gl['bind'](lib, 'glGetError', gl['U'])
        gl['require'](os.environ.get('DISPLAY') == ':1', 'Not the private desktop')
        display = gl['bind'](x, 'XOpenDisplay', gl['P'], c.c_char_p)(None)
        gl['require'](display, 'Cannot open this desktop')
        stack.callback(gl['bind'](x, 'XCloseDisplay', gl['I'], gl['P']), display)
        size = tuple(gl['bind'](x, name, gl['I'], gl['P'], gl['I'])(display, 0)
                     for name in ('XDisplayWidth', 'XDisplayHeight', 'XDefaultDepth'))
        gl['require'](size == (1280, 720, 24), 'Unexpected Xvnc screen')
        gl['gl_context'](stack, x, lib, display, visible=False)
        gl['check_renderer'](lib)
        gl['require'](gl['compute'](lib) == COMPUTE, 'Incorrect GPU result')
        print(CHECKED)


def session(gl):
    # Run an unmodified Ubuntu GLX client on the interactive display, with the
    # same session bus, loader and environment as apps opened from XFCE.
    with stage(GLX_FAILED):
        info = subprocess.check_output(['glxinfo', '-B'], stdin=subprocess.DEVNULL, timeout=10)
        fields = [line.strip().partition(b':') for line in info.splitlines()]
        for label, expected in ((b'name of display', b':1'), (b'direct rendering', b'Yes'),
                                (b'Accelerated', b'yes'), (b'OpenGL renderer string', gl['ARC_RENDERER'])):
            if [value.strip() for key, _, value in fields if key == label] != [expected]:
                raise RuntimeError('Ubuntu GLX did not confirm direct rendering on Intel Arc')

    # No login manager or system bus. Run only these desktop apps on the private session bus.
    (Path.home() / 'Desktop').mkdir(exist_ok=True)
    panel = Path.home() / '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml'
    panel.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile('/etc/xdg/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml', panel)
    rc = RUNTIME / 'welcome'
    rc.write_text(WELCOME, encoding='ascii')
    processes = []
    try:
        processes.append(subprocess.Popen(['xfwm4', '--compositor=off']))
        while not (RUNTIME / 'wm-ready').exists():
            if processes[0].poll() is not None:
                raise RuntimeError('Window manager failed to start')
            time.sleep(.05)
        # The panel, desktop and terminal all depend on the WM's root properties.
        for command in (['xfdesktop'], ['xfce4-panel'], ['xfsettingsd']):
            processes.append(subprocess.Popen(command))
        with stage(TERMINAL_FAILED):
            terminal = subprocess.Popen(['xfce4-terminal', '--disable-server', '--title=FastCompute',
                                         '--execute', '/usr/bin/bash', '--rcfile', str(rc), '-i'])
        processes.append(terminal)
        while all(p.poll() is None for p in processes[:3]):
            if terminal.poll() is not None and not (RUNTIME / 'terminal-ready').exists():
                raise DesktopFailure(TERMINAL_FAILED, 'Terminal or desktop GPU check failed')
            time.sleep(.2)
        raise RuntimeError('XFCE stopped')
    finally:
        for process in reversed(processes):
            if process.poll() is None:
                process.terminate()
        deadline = time.monotonic() + 2
        for process in processes:
            try:
                process.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                process.kill()


def banner(viewer):
    # MSG_WAITALL is not reliable on a timeout socket. Consume just the greeting
    # and forward those very bytes after the proof, even when the read splits.
    data = b''
    deadline = time.monotonic() + 5
    while len(data) < 12:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError('Xvnc greeting timed out')
        viewer.settimeout(left)
        part = viewer.recv(12 - len(data))
        if not part:
            break
        data += part
    if data != b'RFB 003.008\n':
        raise RuntimeError('Xvnc did not answer')
    return data


def wait_for_desktop(gl, x, display, server, xfce, deadline):
    bind, xid, ptr, integer = gl['bind'], gl['XID'], gl['P'], gl['I']
    root = bind(x, 'XDefaultRootWindow', xid, ptr)(display)
    atom = bind(x, 'XInternAtom', xid, ptr, c.c_char_p, integer)
    wm = atom(display, b'WM_S0', 0)
    supporting = atom(display, b'_NET_SUPPORTING_WM_CHECK', 0)
    active = atom(display, b'_NET_ACTIVE_WINDOW', 0)
    owner = bind(x, 'XGetSelectionOwner', xid, ptr, xid)
    get = bind(x, 'XGetWindowProperty', integer, ptr, xid, xid, c.c_long, c.c_long, integer, xid,
               ptr, ptr, ptr, ptr, ptr)
    focus = bind(x, 'XGetInputFocus', integer, ptr, ptr, ptr)
    tree = bind(x, 'XQueryTree', integer, ptr, xid, ptr, ptr, ptr, ptr)
    free = bind(x, 'XFree', integer, ptr)

    def window(prop):
        # Xlib returns each 32-bit XA_WINDOW value as a native unsigned long.
        kind, fmt, count, left, data = xid(), integer(), xid(), xid(), c.POINTER(xid)()
        try:
            result = get(display, root, prop, 0, 2, 0, 33, c.byref(kind), c.byref(fmt),
                         c.byref(count), c.byref(left), c.byref(data))
            if result or not data or (kind.value, fmt.value, left.value) != (33, 32, 0):
                return 0
            # xfwm4 publishes [client, None] for _NET_ACTIVE_WINDOW on this Ubuntu image.
            if count.value == 1 or (prop == active and count.value == 2 and data[1] == 0):
                return data[0]
            return 0
        finally:
            if data:
                free(data)

    def has_focus(terminal):
        focused, revert = xid(), integer()
        if not focus(display, c.byref(focused), c.byref(revert)) or focused.value in (0, 1, root):
            return False
        if focused.value == terminal:
            return True
        # GTK can route keyboard input through a child of the active terminal.
        screen, parent, children, count = xid(), xid(), ptr(), c.c_uint()
        try:
            ok = tree(display, focused.value, c.byref(screen), c.byref(parent), c.byref(children), c.byref(count))
            return ok and screen.value == root and parent.value == terminal
        finally:
            if children:
                free(children)

    ready = RUNTIME / 'terminal-ready'
    released = managed = False
    while True:
        if server.poll() is not None:
            raise DesktopFailure(DISPLAY_FAILED, 'Xvnc stopped before handoff')
        exit_code = xfce.poll()
        if exit_code == GLX_FAILED:
            raise DesktopFailure(GLX_FAILED, 'Ubuntu could not use Intel Arc on the private screen')
        if exit_code == TERMINAL_FAILED:
            raise DesktopFailure(TERMINAL_FAILED, 'XFCE terminal failed to start')
        if exit_code is not None:
            raise DesktopFailure(XFCE_FAILED, 'XFCE stopped before handoff')
        if time.monotonic() >= deadline:
            if managed:
                raise DesktopFailure(TERMINAL_FAILED, 'No active, verified terminal')
            raise DesktopFailure(XFCE_FAILED, 'No working XFCE window manager')
        # xfwm4 takes WM_S0 well before it can map windows or direct keystrokes.
        managed = owner(display, wm) and window(supporting)
        if managed:
            if not released:
                (RUNTIME / 'wm-ready').touch(mode=0o600, exist_ok=False)
                released = True
            if ready.exists():
                with stage(TERMINAL_FAILED):
                    info = ready.lstat()
                    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 1000 or info.st_mode & 0o077
                            or not 1 <= info.st_size <= 10):
                        raise RuntimeError('Invalid desktop readiness signal')
                    value = ready.read_bytes()
                    if not value.isdigit() or value.startswith(b'0') or int(value) > 0xffffffff:
                        raise RuntimeError('Invalid terminal readiness window')
                    terminal = int(value)
                    if window(active) == terminal and has_focus(terminal):
                        return
        time.sleep(.1)


def desktop_request():
    desktop, size = os.environ.get('FC_PV_DESKTOP'), os.environ.get('FC_PV_STORAGE_GB')
    selection = os.environ.get('FC_PV_SELECTION')
    if desktop is None and size is None and selection is None:
        return 'xfce', ''
    match = re.fullmatch(r'([a-f0-9]{64}):(gnome|xfce|server):([1-9][0-9]?):([1-9][0-9]{0,2}):([1-9][0-9]?)',
                         selection or '')
    if (not match or match[2] != desktop or match[5] != size or not 4 <= int(size) <= 64
            or not 2 <= int(match[3]) <= 64 or not 4 <= int(match[4]) <= 256):
        raise RuntimeError('Invalid Ubuntu desktop or storage disk selection')
    return desktop, f':storage-{size}:cores-{match[3]}:ram-{match[4]}:root-{match[1]}'


def check_gnome(session):
    code = session.poll()
    if code is not None:
        raise DesktopFailure(code if code in GNOME_FAILURES else GNOME_FAILED, 'GNOME stopped')


def wait_for_gnome(server, session, deadline):
    ready = RUNTIME / 'gnome-ready'
    while time.monotonic() < deadline:
        if server.poll() is not None:
            raise DesktopFailure(DISPLAY_FAILED, 'Xvnc stopped before handoff')
        check_gnome(session)
        if ready.exists():
            info = ready.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 1000 or info.st_mode & 0o077 or info.st_size):
                raise RuntimeError('Invalid GNOME readiness signal')
            return
        time.sleep(.1)
    raise RuntimeError('No interactive GNOME screen with Intel Arc')


def serve_server(stack, link, resources, config, listener):
    # Keep the native EGL driver out of the broker holding the one-use key.
    with stage(ARC_FAILED):
        result = subprocess.check_output(['/usr/bin/python3', '-I', '-S', '-B', str(LIB / 'desktop.py'), '--check'],
                                         stdin=subprocess.DEVNULL, close_fds=True, timeout=35)
        if result != (CHECKED + '\n').encode('ascii'):
            raise RuntimeError('Headless Intel Arc check failed')
    with stage(AUTH_FAILED):
        peer = link['authenticate'](stack, time.monotonic(), IDENTITY, config=config, listener=listener)
    with stage(TERMINAL_FAILED), run_path(str(LIB / 'server.py'))['terminal']() as terminal:
        with stage(LINK_FAILED):
            peer.sendall(f'FCPV6:{COMPUTE}:egl-arc:server-pty{resources}:until-stop\n'.encode('ascii'))
            # Shell exit leaves a quiet PTY. Only the authenticated lease ends the session.
            if not link['relay'](peer, terminal, lambda: False, deadline=None):
                raise RuntimeError('Terminal relay failed')


def serve(stack, gl, link, server, display, x, session, start, config, listener):
    def stopped():
        if server.poll() is not None:
            raise DesktopFailure(DISPLAY_FAILED, 'Xvnc stopped')
        if desktop == 'gnome':
            check_gnome(session)
            return False
        return session.poll() is not None

    with stage(CONFIG_FAILED):
        desktop, resources = desktop_request()
        if desktop == 'server':
            raise RuntimeError('Server cannot use a desktop viewer')
    if desktop == 'gnome':
        with stage(GNOME_FAILED):
            wait_for_gnome(server, session, start + 75)
        start = time.monotonic()
        renderer = 'wayland-arc'
    else:
        with stage(XFCE_FAILED):
            wait_for_desktop(gl, x, display, server, session, start + 35)
        renderer = 'glxinfo-arc'
    with stage(DISPLAY_FAILED):
        path = link['private_viewer_path']()
    with stage(AUTH_FAILED):
        peer = link['authenticate'](stack, start, IDENTITY, config=config, listener=listener)
    with stage(DISPLAY_FAILED):
        viewer = stack.enter_context(socket.socket(socket.AF_UNIX))
        viewer.settimeout(5)
        viewer.connect(path)
        greeting = banner(viewer)
    with stage(LINK_FAILED):
        if stopped():
            raise RuntimeError('Desktop stopped before handoff')
        peer.sendall(f'FCPV6:{PROOF}:{renderer}:{desktop}-1280x720{resources}:until-stop\n'.encode('ascii'))
        peer.sendall(greeting)
        if not link['relay'](peer, viewer, stopped, deadline=None) or stopped():
            raise RuntimeError('Desktop relay failed')


def run(gl, link):
    with stage(CONFIG_FAILED):
        desktop, resources = desktop_request()
    with stage(WORKSPACE_FAILED):
        info = RUNTIME.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 1000 or info.st_mode & 0o077:
            raise RuntimeError('Expected a private desktop directory')
        os.chdir(Path.home())
    os.umask(0o077)
    # Keep the receipt pipe and PSK private from same-UID desktop processes in /proc.
    with stage(ISOLATION_FAILED):
        prctl = c.CDLL(None).prctl
        if prctl(39, 0, 0, 0, 0) != 1 or prctl(4, 0, 0, 0, 0) != 0:  # GET_NO_NEW_PRIVS, SET_DUMPABLE
            raise RuntimeError('Expected a restricted desktop broker')
    with stage(CONFIG_FAILED):
        config = link['configuration'](private=True)  # consumes and closes fd 4 before any child
    # The desktop and all probes must resolve the same guest-installed libraries.
    os.environ.pop('LD_LIBRARY_PATH', None)
    with stage(ARC_FAILED):
        if desktop in ('gnome', 'server'):
            # GNOME uses Wayland and Server uses surfaceless EGL, never a separate GLX workload.
            gl['require_guest']()
        else:
            # Xlib can exit on display loss. Accept the XFCE probe only after a successful child exit.
            result = subprocess.check_output(['/usr/bin/python3', '-I', '-S', '-B', str(LIB / 'gl.py'), '3'],
                                             stdin=subprocess.DEVNULL, close_fds=True, timeout=35)
            if result != (PROOF + '\n').encode('ascii'):
                raise RuntimeError('Arc compute or graphics check failed')
    os.environ.update(gl['ARC_ENV'], XDG_RUNTIME_DIR=str(RUNTIME), LANG='C.UTF-8', LC_ALL='C.UTF-8',
                      LOGNAME='fc', SHELL='/bin/bash', PATH='/usr/local/bin:/usr/bin:/bin', NO_AT_BRIDGE='1')
    start = time.monotonic()
    with ExitStack() as stack:
        with stage(VSOCK_FAILED):
            listener = stack.enter_context(socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM))
        with stage(ISOLATION_FAILED):
            offline(gl)
        if desktop == 'server':
            return serve_server(stack, link, resources, config, listener)
        os.environ.update(DISPLAY=':1', XDG_SESSION_TYPE='x11', GDK_BACKEND='x11')
        with stage(DISPLAY_FAILED):
            server = stack.enter_context(gl['desktop'](link['VIEWER'], interactive=True))
            x = c.CDLL('libX11.so.6')
            display = gl['open_display'](stack, x, server)
        with stage(GNOME_FAILED if desktop == 'gnome' else XFCE_FAILED):
            command = ['/usr/bin/dbus-run-session', '--', '/usr/bin/python3', '-I', '-B']
            if desktop == 'gnome':
                # Only the display bridge uses :1. GNOME applications must never
                # accidentally run on Xvnc instead of the guest's Wayland session.
                os.environ.pop('DISPLAY')
                os.environ.update(XDG_CURRENT_DESKTOP='ubuntu:GNOME', XDG_SESSION_TYPE='wayland',
                                  GDK_BACKEND='wayland', GSK_RENDERER='gl', WAYLAND_DISPLAY='fc-gnome')
                command.extend([str(LIB / 'gnome.py'), '--session'])
            else:
                os.environ['XDG_CURRENT_DESKTOP'] = 'XFCE'
                command.extend(['-S', str(LIB / 'desktop.py'), '--session'])
            child = stack.enter_context(subprocess.Popen(command, start_new_session=True, close_fds=True))
        try:
            serve(stack, gl, link, server, display, x, child, start, config, listener)
        finally:
            # A failed dbus-run-session leader can still leave clients in the group.
            with suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGTERM)
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)


def main(args):
    if (os.getuid(), os.geteuid(), os.getgid(), os.getegid()) != (1000,) * 4 or os.getgroups():
        raise DesktopFailure(ISOLATION_FAILED, 'Expected the unprivileged desktop user')
    if args == ['--check']:
        desktop, _ = desktop_request()
        if desktop == 'gnome':
            return os.execv('/usr/bin/python3', ['/usr/bin/python3', '-I', '-B', str(LIB / 'gnome.py'), '--check'])
        gl = run_path(str(LIB / 'gl.py'))
        if desktop == 'server':
            gl['require_guest']()
            run_path(str(LIB / 'server.py'))['check_gpu'](gl, COMPUTE)
            print(CHECKED)
        else:
            check_gpu(gl)
    elif args == ['--session']:
        session(run_path(str(LIB / 'gl.py')))
    elif args == ['6']:
        with stage(BROKER_FAILED), os.fdopen(os.dup(1), 'w') as receipt:
            os.dup2(2, 1)
            run(run_path(str(LIB / 'gl.py')), run_path(str(LIB / 'link.py')))
            print('desktop-closed', file=receipt)
    else:
        raise RuntimeError('Unexpected desktop request')


if __name__ == '__main__':
    def terminate(signum, frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, terminate)
    try:
        main(sys.argv[1:])
    except DesktopFailure as error:
        print(error, file=sys.stderr)
        raise SystemExit(error.code)

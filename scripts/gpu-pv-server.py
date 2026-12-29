"""Headless Intel Arc check and local PTY for the authenticated, offline Ubuntu guest."""
from contextlib import ExitStack, contextmanager, suppress
import ctypes as c
import errno
import os
import signal
import socket
import struct
import time


__all__ = ('check_gpu', 'terminal')


def check_gpu(gl, expected):
    bind, require = gl['bind'], gl['require']
    ptr, integer, uint = gl['P'], gl['I'], gl['U']
    with ExitStack() as stack:
        egl, lib = c.CDLL('libEGL.so.1'), c.CDLL('libGL.so.1')
        stack.callback(bind(egl, 'eglReleaseThread', uint))
        terminate = bind(egl, 'eglTerminate', uint, ptr)
        # EGL_PLATFORM_SURFACELESS_MESA, never the default window system.
        display = bind(egl, 'eglGetPlatformDisplay', ptr, uint, ptr, ptr)(0x31dd, None, None)
        require(display and bind(egl, 'eglInitialize', uint, ptr, ptr, ptr)(display, None, None),
                'Cannot initialize surfaceless EGL')
        stack.callback(terminate, display)
        require(bind(egl, 'eglBindAPI', uint, uint)(0x30a2), 'EGL OpenGL API unavailable')

        # No required surface bits, EGL_OPENGL_BIT. No window or pbuffer is created.
        attrs = (integer * 5)(0x3033, 0, 0x3040, 8, 0x3038)
        config, count = ptr(), integer()
        choose = bind(egl, 'eglChooseConfig', uint, ptr, ptr, ptr, integer, ptr)
        require(choose(display, attrs, c.byref(config), 1, c.byref(count)) and count.value == 1 and config,
                'No surfaceless OpenGL configuration')
        core43 = (integer * 7)(0x3098, 4, 0x30fb, 3, 0x30fd, 1, 0x3038)
        destroy = bind(egl, 'eglDestroyContext', uint, ptr, ptr)
        context = bind(egl, 'eglCreateContext', ptr, ptr, ptr, ptr, ptr)(display, config, None, core43)
        require(context, 'OpenGL 4.3 core unavailable')
        stack.callback(destroy, display, context)
        current = bind(egl, 'eglMakeCurrent', uint, ptr, ptr, ptr, ptr)
        require(current(display, None, None, context), 'Cannot activate the surfaceless context')
        stack.callback(current, display, None, None, None)
        bind(lib, 'glGetError', uint)
        gl['check_arc_driver'](lib)
        require(gl['compute'](lib) == expected, 'Incorrect headless GPU result')


def _resize(fd, columns, rows):
    import fcntl
    import termios
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, columns, 0, 0))


def _shell(slave):
    bash = '/usr/bin/bash'
    env = {k: os.environ[k] for k in (
        'HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR',
        'GALLIUM_DRIVER', 'MESA_D3D12_DEFAULT_ADAPTER_NAME',
        'FC_PV_DESKTOP', 'FC_PV_STORAGE_GB', 'FC_PV_SELECTION') if k in os.environ}
    env.update(SHELL=bash, TERM='xterm-256color', HISTFILE='/dev/null')
    # setsid runs before these actions. Opening the slave without O_NOCTTY
    # makes it the new session's controlling terminal, without a Python fork hook.
    actions = [(os.POSIX_SPAWN_CLOSEFROM, 3),
               (os.POSIX_SPAWN_OPEN, 0, os.ttyname(slave), os.O_RDWR, 0),
               (os.POSIX_SPAWN_DUP2, 0, 1), (os.POSIX_SPAWN_DUP2, 0, 2)]
    return os.posix_spawn(bash, [bash, '--noprofile', '--norc', '-i'], env,
                          file_actions=actions, setsid=True, setsigdef=(signal.SIGPIPE,))


class _Terminal:
    def __init__(self, master, pid, stack):
        self.master, self.pid, self.stack = master, pid, stack
        self.idle = None
        self.blocking = True
        self.length = None
        self.fragment = bytearray()

    def fileno(self):
        return self.master if self.idle is None else self.idle.fileno()

    def setblocking(self, value):
        self.blocking = value
        os.set_blocking(self.fileno(), value)

    def recv(self, max_bytes):
        if self.idle is None:
            try:
                data = os.read(self.master, max_bytes)
                if data:
                    return data
            except OSError as error:
                if error.errno != errno.EIO:  # Linux PTY hangup
                    raise
            # EOF here is not a lease cut. Keep a quiet, writable endpoint in
            # select after the notice, until relay observes the real peer close.
            self._reaped()
            idle, hold = socket.socketpair(socket.AF_UNIX)
            self.idle = self.stack.enter_context(idle)
            self.stack.enter_context(hold)
            idle.setblocking(self.blocking)
            hold.sendall(b'\r\nShell exited. Choose Stop to turn off Ubuntu and discard your files.\r\n')
        return self.idle.recv(max_bytes)

    def send(self, data):
        if self.length is None:
            used = min(len(data), 4 - len(self.fragment))
            self.fragment.extend(data[:used])
            if len(self.fragment) == 4:
                self.length, = struct.unpack('<I', self.fragment)
                self.fragment.clear()
                if self.length > 16384:
                    raise RuntimeError('Invalid terminal input length')
            return used

        needed = (self.length or 4) - len(self.fragment)
        if len(data) < needed:
            self.fragment.extend(data)
            return len(data)
        payload = self.fragment + data[:needed]
        try:
            if not self.length:
                columns, rows = struct.unpack('<HH', payload)
                if not (1 <= columns <= 1000 and 1 <= rows <= 500):
                    raise RuntimeError('Invalid terminal size')
                if self.idle is None:
                    _resize(self.master, columns, rows)
            elif self.idle is None:
                sent = os.write(self.master, payload)
                if not sent:
                    raise RuntimeError('Terminal write made no progress')
                if sent < self.length:
                    # Leave the unsent suffix in relay so it keeps polling for
                    # writability even if no more input arrives from the peer.
                    self.length -= sent
                    used = sent - len(self.fragment)
                    del self.fragment[:sent]
                    if used <= 0:
                        raise BlockingIOError
                    return used
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            # A hangup raced this write. recv still drains the final output.
        self.fragment.clear()
        self.length = None
        return needed

    def _reaped(self):
        if self.pid is not None and os.waitpid(self.pid, os.WNOHANG)[0]:
            self.pid = None
        return self.pid is None

    def stop(self):
        if self._reaped():
            return
        with suppress(ProcessLookupError):
            os.killpg(self.pid, signal.SIGHUP)
        for _ in range(20):
            if self._reaped():
                return
            time.sleep(.05)
        with suppress(ProcessLookupError):
            os.killpg(self.pid, signal.SIGKILL)
        os.waitpid(self.pid, 0)


@contextmanager
def terminal():
    with ExitStack() as stack:
        master, slave = os.openpty()
        stack.callback(os.close, master)
        try:
            _resize(slave, 100, 30)
            welcome = (b'FastCompute | Ubuntu Server (offline)\n'
                       b'Run arc-check to verify Intel Arc. Stop discards all your files.\n')
            if os.write(slave, welcome) != len(welcome):
                raise RuntimeError('Incomplete terminal greeting')
            term = _Terminal(master, _shell(slave), stack)
            stack.callback(term.stop)
        finally:
            os.close(slave)
        yield term
        if term.fragment or term.length is not None:
            raise RuntimeError('Incomplete terminal input')

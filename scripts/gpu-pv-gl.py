"""Fixed, unprivileged Arc workloads for the offline GPU-PV guest only."""
from contextlib import ExitStack, contextmanager
import ctypes as c
import hashlib
import os
from pathlib import Path
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time


COUNT = 65536
WIDTH, HEIGHT = 320, 200
CENTERS = (64, 160, 256)
VIEWER_DIR = '/run/fc-pv'
ARC_ENV = {'GALLIUM_DRIVER': 'd3d12', 'MESA_D3D12_DEFAULT_ADAPTER_NAME': 'Arc'}
ARC_RENDERER = b'D3D12 (Intel(R) Arc(TM) Graphics)'
COMPUTE = b"""#version 430 core
layout(local_size_x=64) in;
layout(std430, binding=0) writeonly buffer Result { uint squares[]; };
void main() {
    uint i = gl_GlobalInvocationID.x;
    squares[i] = i * i;
}
"""
VERTEX = b"""#version 430 core
void main() {
    vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(2.0 * p - 1.0, 0.0, 1.0);
}
"""
FRAGMENT = b"""#version 430 core
layout(location=0) uniform float center;
out vec4 color;
void main() {
    vec2 p = (gl_FragCoord.xy - vec2(center, 100.0)) / 36.0;
    float r2 = dot(p, p);
    vec3 background = vec3(0.03, 0.06, 0.14) + 0.04 * gl_FragCoord.y / 200.0;
    vec3 normal = vec3(p, sqrt(max(0.0, 1.0 - r2)));
    float light = max(dot(normal, normalize(vec3(-1.0, 1.0, 1.0))), 0.0);
    vec3 sphere = vec3(0.05, 0.62, 0.76) + light * vec3(0.25, 0.35, 0.23);
    color = vec4(r2 < 1.0 ? sphere : background, 1.0);
}
"""


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def require_guest():
    require(os.getuid() == 1000 and os.getgid() == 1000 and Path('/dev/dxg').is_char_device()
            and Path('/sys/bus/vmbus').is_dir(), 'Expected the offline GPU-PV desktop user')


def bind(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = result, args
    return fn


@contextmanager
def desktop(path, shared=False, *, interactive=False):
    # No TCP listeners, even inside this networkless VM. Only the GL client loads the test runtime.
    env = {k: os.environ[k] for k in ('HOME', 'USER', 'PATH', 'LC_ALL', 'XDG_RUNTIME_DIR')}
    options = ['-AlwaysShared=1', '-AcceptSetDesktopSize=0'] if shared else []
    if interactive:
        options = ['-rfbunixmode', '0600', '-AcceptSetDesktopSize=0', '-AcceptCutText=0',
                   '-SendCutText=0', '-SetPrimary=0', '-SendPrimary=0', '-AllowOverride=desktop']
    else:
        options.append('-nocursor')
    size = '1280x720' if interactive else f'{WIDTH}x{HEIGHT}'
    with subprocess.Popen(['/usr/bin/Xvnc', ':1', '-geometry', size, '-depth', '24',
                           '-nolisten', 'tcp', '-rfbport', '-1', '-rfbunixpath', path,
                           '-SecurityTypes', 'None', '-noreset', *options],
                          env=env, stdout=sys.stderr) as server:
        try:
            yield server
        finally:
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    server.kill()


P, I, U, XID = c.c_void_p, c.c_int, c.c_uint, c.c_ulong


class VisualInfo(c.Structure):
    # Read only the prefix of the XVisualInfo allocated by GLX.
    _fields_ = [('visual', P), ('id', XID), ('screen', I), ('depth', I)]


class WindowAttributes(c.Structure):
    _fields_ = [('background', XID), ('background_pixel', XID), ('border', XID), ('border_pixel', XID),
                ('bit_gravity', I), ('win_gravity', I), ('backing_store', I), ('backing_planes', XID),
                ('backing_pixel', XID), ('save_under', I), ('events', c.c_long), ('propagate', c.c_long),
                ('override', I), ('colormap', XID), ('cursor', XID)]


def open_display(stack, x, server):
    connect = bind(x, 'XOpenDisplay', P, c.c_char_p)
    deadline = time.monotonic() + 10
    while server.poll() is None and time.monotonic() < deadline:
        display = connect(b':1')
        if display:
            stack.callback(bind(x, 'XCloseDisplay', I, P), display)
            return display
        time.sleep(0.1)
    raise RuntimeError('Xvnc did not open a local display')


def gl_context(stack, x, gl, display, *, visible=True):
    proc = bind(gl, 'glXGetProcAddressARB', P, c.c_char_p)
    create = proc(b'glXCreateContextAttribsARB')
    require(create, 'Missing GLX_ARB_create_context')
    screen = bind(x, 'XDefaultScreen', I, P)(display)
    root = bind(x, 'XDefaultRootWindow', XID, P)(display)
    # X-renderable, RGBA, double-buffered window with 8 bits per channel.
    attrs = (I * 15)(0x8012, 1, 0x8010, 1, 0x8011, 1, 5, 1, 8, 8, 9, 8, 10, 8, 0)
    count = I()
    configs = bind(gl, 'glXChooseFBConfig', c.POINTER(P), P, I, P, P)(display, screen, attrs, c.byref(count))
    require(configs and count.value > 0, 'No suitable GLX window')
    free = bind(x, 'XFree', I, P)
    stack.callback(free, configs)
    info = bind(gl, 'glXGetVisualFromFBConfig', c.POINTER(VisualInfo), P, P)(display, configs[0])
    require(info, 'Missing GLX visual')
    stack.callback(free, info)
    visual = info.contents
    cmap = bind(x, 'XCreateColormap', XID, P, XID, P, I)(display, root, visual.visual, 0)
    stack.callback(bind(x, 'XFreeColormap', I, P, XID), display, cmap)
    window = bind(x, 'XCreateWindow', XID, P, XID, I, I, U, U, U, I, U, P, XID, P)(
        display, root, 0, 0, WIDTH, HEIGHT, 0, visual.depth, 1, visual.visual,
        (1 << 13) | (1 << 3), c.byref(WindowAttributes(colormap=cmap)))
    require(window, 'Could not create the test window')
    stack.callback(bind(x, 'XDestroyWindow', I, P, XID), display, window)
    if visible:
        bind(x, 'XMapRaised', I, P, XID)(display, window)
    bind(x, 'XSync', I, P, I)(display, 0)
    core43 = (I * 7)(0x2091, 4, 0x2092, 3, 0x9126, 1, 0)
    context = c.CFUNCTYPE(P, P, P, P, I, P)(create)(display, configs[0], None, 1, core43)
    require(context, 'OpenGL 4.3 core unavailable')
    stack.callback(bind(gl, 'glXDestroyContext', None, P, P), display, context)
    current = bind(gl, 'glXMakeCurrent', I, P, XID, P)
    require(current(display, window, context), 'Cannot activate the GLX context')
    stack.callback(current, display, 0, None)
    require(bind(gl, 'glXIsDirect', I, P, P)(display, context), 'Indirect GLX context')
    return window


def check_arc_driver(gl):
    name = bind(gl, 'glGetString', c.c_char_p, U)(0x1F01)  # GL_RENDERER
    require(name == ARC_RENDERER, 'Not the selected D3D12 Arc')
    maps = Path('/proc/self/maps').read_text()
    require('/libd3d12core.so' in maps and '/libigd12um64xeh.so' in maps, 'Missing DirectX or Arc user driver')


def check_renderer(gl):
    check_arc_driver(gl)
    query = gl.glXGetProcAddressARB(b'glXQueryCurrentRendererIntegerMESA')
    require(query, 'Missing Mesa renderer query')
    accelerated = U()
    ok = c.CFUNCTYPE(I, I, P)(query)(0x8186, c.byref(accelerated))
    require(ok and accelerated.value == 1, 'Hardware acceleration not confirmed')


def program(gl, *sources):
    handle = bind(gl, 'glCreateProgram', U)()
    for kind, source in sources:
        shader = bind(gl, 'glCreateShader', U, U)(kind)
        bind(gl, 'glShaderSource', None, U, I, P, P)(shader, 1, c.byref(c.c_char_p(source)), None)
        bind(gl, 'glCompileShader', None, U)(shader)
        ok = I()
        bind(gl, 'glGetShaderiv', None, U, U, P)(shader, 0x8B81, c.byref(ok))
        require(ok.value == 1, 'Shader compilation failed')
        bind(gl, 'glAttachShader', None, U, U)(handle, shader)
        bind(gl, 'glDeleteShader', None, U)(shader)
    bind(gl, 'glLinkProgram', None, U)(handle)
    linked = I()
    bind(gl, 'glGetProgramiv', None, U, U, P)(handle, 0x8B82, c.byref(linked))
    require(linked.value == 1, 'Shader link failed')
    bind(gl, 'glUseProgram', None, U)(handle)
    bind(gl, 'glDeleteProgram', None, U)(handle)


def verify_squares(values):
    require(len(values) == COUNT and all(v == i * i for i, v in enumerate(values)), 'Wrong GPU readback')
    return f'd3d12-arc:{COUNT}:{hashlib.sha256(bytes(values)).hexdigest()}'


def compute(gl):
    program(gl, (0x91B9, COMPUTE))
    target = 0x90D2  # GL_SHADER_STORAGE_BUFFER
    buf, result = U(), (U * COUNT)()
    c.memset(result, 0xff, c.sizeof(result))
    bind(gl, 'glGenBuffers', None, I, P)(1, c.byref(buf))
    bind(gl, 'glBindBuffer', None, U, U)(target, buf)
    bind(gl, 'glBufferData', None, U, c.c_ssize_t, P, U)(target, c.sizeof(result), result, 0x88EA)
    bind(gl, 'glBindBufferBase', None, U, U, U)(target, 0, buf)
    bind(gl, 'glDispatchCompute', None, U, U, U)(COUNT // 64, 1, 1)
    bind(gl, 'glMemoryBarrier', None, U)(0x200)  # GL_BUFFER_UPDATE_BARRIER_BIT before CPU readback
    bind(gl, 'glGetBufferSubData', None, U, c.c_ssize_t, c.c_ssize_t, P)(target, 0, c.sizeof(result), result)
    require(gl.glGetError() == 0, 'OpenGL dispatch or readback failed')
    return verify_squares(result)


def read_exact(stream, n):
    data = stream.read(n)
    require(len(data) == n, 'Short VNC response')
    return data


def viewer(sock, stream, *, size=(WIDTH, HEIGHT)):
    version = read_exact(stream, 12)
    require(version == b'RFB 003.008\n', 'Unexpected VNC version')
    sock.sendall(version)
    require(1 in read_exact(stream, read_exact(stream, 1)[0]), 'Unexpected VNC security type')
    sock.sendall(b'\x01')
    require(read_exact(stream, 4) == bytes(4), 'VNC connection failed')
    sock.sendall(b'\x01')
    w, h, length = struct.unpack('!HH16xI', read_exact(stream, 24))
    require((w, h) == size and length <= 1024, 'Wrong VNC display')
    read_exact(stream, length)
    # Request raw RGBX, not a local copy of the GL back buffer.
    sock.sendall(struct.pack('!B3xBBBBHHHBBB3x', 0, 32, 24, 0, 1, 255, 255, 255, 0, 8, 16))
    sock.sendall(struct.pack('!BxHi', 2, 1, 0))


def frame(sock, stream, *, size=(WIDTH, HEIGHT)):
    width, height = size
    sock.sendall(struct.pack('!BBHHHH', 3, 0, 0, 0, width, height))
    kind, count = struct.unpack('!BxH', read_exact(stream, 4))
    require(kind == 0 and 0 < count <= 128, 'Missing VNC framebuffer update')
    pixels = bytearray(width * height * 4)
    covered = bytearray(width * height)
    for _ in range(count):
        x, y, w, h, encoding = struct.unpack('!HHHHi', read_exact(stream, 12))
        require(encoding == 0 and 0 < w <= width - x and 0 < h <= height - y, 'Invalid VNC rectangle')
        for row in range(y, y + h):
            start = row * width + x
            require(not any(covered[start:start + w]), 'Overlapping VNC rectangles')
            covered[start:start + w] = b'\1' * w
            pixels[start * 4:(start + w) * 4] = read_exact(stream, 4 * w)
    require(all(covered), 'Incomplete VNC update')
    return pixels


def focus(x, display, window, mask):
    bind(x, 'XSelectInput', I, P, XID, c.c_long)(display, window, mask)
    bind(x, 'XSetInputFocus', I, P, XID, I, XID)(display, window, 2, 0)
    x.XSync(display, 0)


def send_key(sock, keysym):
    sock.sendall(b''.join(struct.pack('!BB2xI', 4, down, keysym) for down in (1, 0)))


def keyboard(x, display, window, sock):
    # Focus only this Xvnc window. The game consumes the X11 event, not the sent key.
    mask = 1 | 2  # KeyPressMask | KeyReleaseMask
    focus(x, display, window, mask)
    check = bind(x, 'XCheckWindowEvent', I, P, XID, c.c_long, P)
    symbol = bind(x, 'XLookupKeysym', XID, P, I)
    event = (c.c_long * 24)()  # XEvent on x86_64

    def press(key):
        send_key(sock, ord(key))
        deadline = time.monotonic() + 2
        for kind in (2, 3):
            while not check(display, window, mask, event):
                require(time.monotonic() < deadline, 'Missing VNC keyboard event')
                time.sleep(.005)
            require(I.from_buffer(event).value == kind, 'Unexpected X11 key transition')
            code = symbol(event, 0)
            require(code == ord(key), 'Wrong X11 key')
        return chr(code)

    return press


class XInputEvent(c.Structure):
    # XButtonEvent and XKeyEvent share this prefix; detail is the button or keycode.
    _fields_ = [('type', I), ('serial', XID), ('send_event', I), ('display', P),
                ('window', XID), ('root', XID), ('subwindow', XID), ('time', XID),
                ('x', I), ('y', I), ('x_root', I), ('y_root', I), ('state', U), ('detail', U)]


class ViewerError(RuntimeError):
    pass


class ViewerInput:
    # Read all four transitions in order. The local RFB verifier never sends input in v5.
    mask = 1 | 2 | 4 | 8

    def __init__(self, x, display, window, session, path):
        self.display, self.window = display, window
        self.session, self.path = session, path
        self.closed = Path(path).with_name('closed')
        self.event = (c.c_long * 24)()
        self.input = XInputEvent.from_buffer(self.event)
        self.check = bind(x, 'XCheckWindowEvent', I, P, XID, c.c_long, P)
        self.symbol = bind(x, 'XLookupKeysym', XID, P, I)
        bind(x, 'XAutoRepeatOff', I, P)(display)
        focus(x, display, window, self.mask)
        focused, revert = XID(), I()
        bind(x, 'XGetInputFocus', I, P, P, P)(display, c.byref(focused), c.byref(revert))
        require(focused.value == window, 'Game window is not focused')

    def pending(self):
        return self.check(self.display, self.window, self.mask, self.event)

    def transition(self, kind):
        while time.monotonic() < self.deadline:
            if self.closed.exists():
                raise ViewerError('Viewer disconnected before completing the route')
            if self.pending():
                if self.input.send_event or self.input.type != kind:
                    raise ViewerError('Synthetic or out-of-order X11 input')
                return
            time.sleep(.005)
        raise ViewerError('Timed out waiting for viewer input')

    def click(self):
        from runpy import run_path

        if self.pending() or self.closed.exists():
            raise ViewerError('Unexpected input or disconnect before the initial board')
        path = self.path
        try:
            Path(path).with_name('ready').touch(exist_ok=False)
            self.deadline = time.monotonic() + 75
            self.session.enter_context(run_path('/usr/lib/wsl/link.py')['renter'](path))
        except Exception as error:
            raise ViewerError('Cannot start the renter link') from error
        self.transition(4)  # ButtonPress
        self.pointer = self.input.x, self.input.y
        if self.input.detail != 1:
            raise ViewerError('Expected a left click')
        self.transition(5)  # ButtonRelease
        if self.input.detail != 1 or self.pointer != (self.input.x, self.input.y):
            raise ViewerError('Mismatched left click')
        return self.pointer

    def press(self, key):
        expected = 0xff0d if key == 'Return' else ord(key)
        for kind in (2, 3):
            self.transition(kind)
            code = self.symbol(self.event, 0)
            if code != expected:
                raise ViewerError('Wrong viewer key')
        return 'Return' if code == 0xff0d else chr(code)

    def wait_closed(self):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.pending():
                raise ViewerError('Unexpected input after Return')
            if self.closed.exists():
                return
            time.sleep(.02)
        raise ViewerError('Timed out waiting for viewer disconnect')


def matches_backbuffer(pixels, back):
    # GL starts at the bottom, RFB at the top. Ignore the unused fourth channel.
    stride = WIDTH * 4
    require(len(pixels) == len(back) == stride * HEIGHT, 'Incomplete GPU or viewer image')
    top = b''.join(back[y:y + stride] for y in range(len(back) - stride, -1, -stride))
    return all(pixels[i::4] == top[i::4] for i in range(3))


def game_and_render(x, gl, display, window, sock, stream, version='4', path=None):
    from runpy import run_path

    def draw(board=None):
        if board is not None:
            upload(0, len(board), (I * len(board))(*board))
        gl.glDrawArrays(4, 0, 3)
        read(0, 0, WIDTH, HEIGHT, 0x1908, 0x1401, back)  # RGBA, unsigned byte
        expected = bytes(back)
        gl.glXSwapBuffers(display, window)
        gl.glFinish()
        x.XSync(display, 0)
        require(gl.glGetError() == 0, 'GPU draw or readback failed')
        deadline = time.monotonic() + 2
        while True:
            pixels = frame(sock, stream)
            if matches_backbuffer(pixels, expected):
                return pixels
            require(time.monotonic() < deadline, 'Viewer disagrees with GPU readback')
            time.sleep(.03)

    stage = 'game'
    try:
        trial = run_path('/usr/lib/wsl/play.py')
        require((trial['WIDTH'], trial['HEIGHT']) == (WIDTH, HEIGHT), 'Wrong game resolution')
        read = bind(gl, 'glReadPixels', None, I, I, I, I, U, U, P)
        back = (c.c_ubyte * (WIDTH * HEIGHT * 4))()
        upload = bind(gl, 'glUniform1iv', None, I, I, P)
        program(gl, (0x8B31, VERTEX), (0x8B30, trial['GAME']))
        prefix = ''
        with ExitStack() as session:
            if version == '5':
                stage = 'viewer'
                require(path == VIEWER_DIR + '/viewer', 'Expected the private viewer socket')
                controls = ViewerInput(x, display, window, session, path)
                stage = 'game'
                shots = trial['play'](controls.press, draw, controls.click)
                stage = 'viewer'
                controls.press('Return')
                px, py = controls.pointer
                prefix = f'pointer-{px}-{py}:'
                route = trial['VIEWER_ROUTE']
            else:
                shots = trial['play'](keyboard(x, display, window, sock), draw)
                route = trial['ROUTE']
            stage = 'scene'
            program(gl, (0x8B31, VERTEX), (0x8B30, trial['ORBIT']))
            still = draw()
            trial['verify_scene'](still)
            check_renderer(gl)
            if version == '5':
                stage = 'viewer'
                controls.wait_closed()
        stage = 'evidence'
        sheet, digest = trial['contact_sheet']([*shots, still])
        # PID 1 retains the result disk. Only this already-open RAM file crosses the chroot.
        with os.fdopen(3, 'wb') as out:
            require(out.write(sheet) == 1024000, 'Short game capture')
        return f'{prefix}circuit-{len(route)}-3:orbit-{WIDTH}x{HEIGHT}:{digest}'
    except (OSError, RuntimeError, AttributeError, subprocess.SubprocessError) as error:
        if isinstance(error, ViewerError):
            stage = 'viewer'
        print(f'{stage}: {error}', file=sys.stderr)
        return stage + '-failed'


def sphere_visible(pixels, center, *, channels):
    # A misplaced, frozen or black window cannot pass by just changing the background.
    require(len(pixels) == WIDTH * HEIGHT * channels, 'Incomplete image')
    matches = 0
    for i in range(WIDTH * HEIGHT):
        x, y = i % WIDTH + 0.5, i // WIDTH + 0.5
        r, g, b = pixels[channels * i:channels * i + 3]
        if (x - center) ** 2 + (y - HEIGHT / 2) ** 2 < 36 ** 2:
            matches += r < 90 and g > 145 and b > 180
        else:
            matches += r < 25 and g < 32 and 30 < b < 55
    return matches >= WIDTH * HEIGHT * 0.99


def verify_frame(pixels, center):
    require(sphere_visible(pixels, center, channels=4), 'Frame did not show the expected moving sphere')


def sphere_scene(gl):
    program(gl, (0x8B31, VERTEX), (0x8B30, FRAGMENT))
    vao = U()
    bind(gl, 'glGenVertexArrays', None, I, P)(1, c.byref(vao))
    bind(gl, 'glBindVertexArray', None, U)(vao)
    viewport = bind(gl, 'glViewport', None, I, I, I, I)
    position = bind(gl, 'glUniform1f', None, I, c.c_float)
    triangles = bind(gl, 'glDrawArrays', None, U, I, I)

    def draw(center):
        viewport(0, 0, WIDTH, HEIGHT)
        position(0, center)
        triangles(4, 0, 3)

    return draw


def run(version):
    stage, result = 'runtime', ''
    try:
        require_guest()
        with ExitStack() as stack:
            if version == '5':
                runtime = VIEWER_DIR
                info = os.lstat(runtime)
                require(stat.S_ISDIR(info.st_mode) and info.st_uid == 1000 and not info.st_mode & 0o077,
                        'Expected a private viewer directory owned by the desktop user')
            else:
                runtime = stack.enter_context(tempfile.TemporaryDirectory(dir='/tmp'))
            path = runtime + '/viewer'
            os.environ.update(ARC_ENV, XDG_RUNTIME_DIR=runtime)
            x, gl = c.CDLL('libX11.so.6'), c.CDLL('libGL.so.1')
            bind(gl, 'glGetError', U)
            stage = 'display'
            server = stack.enter_context(desktop(path, version == '5'))
            display = open_display(stack, x, server)
            stage = 'context'
            window = gl_context(stack, x, gl, display)
            stage = 'renderer'
            check_renderer(gl)
            stage = 'compute'
            result = compute(gl) + ':'
            stage = 'display'
            sock = stack.enter_context(socket.socket(socket.AF_UNIX))
            sock.settimeout(5)
            sock.connect(path)
            stream = stack.enter_context(sock.makefile('rb'))
            viewer(sock, stream)
            stage = 'render'
            draw = sphere_scene(gl)
            for center in CENTERS:
                draw(center)
                bind(gl, 'glXSwapBuffers', None, P, XID)(display, window)
                bind(gl, 'glFinish', None)()
                x.XSync(display, 0)
                require(gl.glGetError() == 0, 'OpenGL render failed')
                stage = 'display'
                time.sleep(0.2)
                pixels = frame(sock, stream)
                stage = 'render'
                verify_frame(pixels, center)
            extra = ''
            if version in ('4', '5'):
                extra = ':' + game_and_render(x, gl, display, window, sock, stream, version, path)
        return result + 'motion-3' + extra
    except (OSError, RuntimeError, AttributeError, subprocess.SubprocessError) as error:
        print(f'{stage}: {error}', file=sys.stderr)
        return result + stage + '-failed'


if __name__ == '__main__':
    # Driver diagnostics must never be interpreted as receipt fields.
    with os.fdopen(os.dup(1), 'w') as receipt:
        os.dup2(2, 1)
        print(run(sys.argv[1]), file=receipt)

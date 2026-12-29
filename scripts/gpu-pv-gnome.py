"""Private Ubuntu 26.04 GNOME Shell, Wayland Arc check and local Xvnc display bridge."""
from contextlib import ExitStack, contextmanager
import ctypes as c
import os
from pathlib import Path
from runpy import run_path
import socket
import struct
import subprocess
import sys
import time
from types import SimpleNamespace


RUNTIME = Path('/run/fc-pv')
LIB = Path('/usr/lib/wsl')
SIZE = (1280, 720)
DISPLAY = 'fc-gnome'
COLORS = ((48, 208, 176), (48, 176, 240), (112, 112, 240), (176, 80, 208))
STRIP_HEIGHT = 12
SHIFT_L = 0xffe1
ARC_FAILED, GNOME_FAILED = 21, 27


def marker_colors(step):
    return COLORS[step:] + COLORS[:step]


def draw_marker(gl, lib, step):
    # The strip sits above the sphere in the same GTK framebuffer. GL starts at the bottom.
    bind, integer, uint = gl['bind'], gl['I'], gl['U']
    scissor = bind(lib, 'glScissor', None, integer, integer, integer, integer)
    color = bind(lib, 'glClearColor', None, *([c.c_float] * 4))
    clear = bind(lib, 'glClear', None, uint)
    band = gl['WIDTH'] // len(COLORS)
    bind(lib, 'glEnable', None, uint)(0x0c11)
    for i, (r, g, b) in enumerate(marker_colors(step)):
        scissor(i * band, gl['HEIGHT'], band, STRIP_HEIGHT)
        color(r / 255, g / 255, b / 255, 1)
        clear(0x4000)
    bind(lib, 'glDisable', None, uint)(0x0c11)
    gl['require'](lib.glGetError() == 0, 'Wayland GPU marker failed')


def graphics_test(gl, lib, expected, *, startup=False):
    # This context belongs to a native GTK Wayland window, not the Xvnc bridge.
    gl['bind'](lib, 'glGetError', gl['U'])
    gl['check_arc_driver'](lib)
    gl['require'](gl['compute'](lib) == expected, 'Incorrect Wayland GPU result')
    draw = gl['sphere_scene'](lib)
    width, height = gl['WIDTH'], gl['HEIGHT']
    pixels = (c.c_ubyte * (width * height * 4))()
    integer, uint = gl['I'], gl['U']
    read = gl['bind'](lib, 'glReadPixels', None, integer, integer, integer, integer, uint, uint, gl['P'])

    def paint(step):
        center = gl['CENTERS'][step]
        draw(center)
        read(0, 0, width, height, 0x1908, 0x1401, pixels)
        gl['require'](lib.glGetError() == 0, 'Wayland GPU drawing failed')
        gl['verify_frame'](bytes(pixels), center)
        if startup:
            draw_marker(gl, lib, step)

    return paint


def welcome(mode):
    import gi
    gi.require_version('Gdk', '3.0')
    gi.require_version('Gtk', '3.0')
    from gi.repository import Gdk, GLib, Gtk

    display = Gdk.Display.get_default()
    if os.environ.get('GDK_BACKEND') != 'wayland' or not display or display.get_name() != DISPLAY:
        raise RuntimeError('Not on the private Wayland display')
    gl = run_path(str(LIB / 'gl.py'))
    desktop = run_path(str(LIB / 'desktop.py'))
    graphics = mode == '--graphics'
    startup = mode == '--welcome'
    window = Gtk.Window(title='FastCompute GPU Check' if graphics else 'FastCompute')
    window.set_resizable(False)
    window.set_border_width(24)
    panel = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
    window.add(panel)
    area = Gtk.GLArea()
    area.set_use_es(False)
    area.set_required_version(4, 3)
    area.set_auto_render(False)
    area.set_size_request(gl['WIDTH'], gl['HEIGHT'] + (STRIP_HEIGHT if startup else 0))
    area.set_halign(Gtk.Align.CENTER)
    area.set_valign(Gtk.Align.CENTER)
    if startup:
        target = Gtk.EventBox()
        target.set_above_child(True)
        target.add(area)
        target.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK)
        panel.add(target)
    else:
        panel.add(area)
    label = Gtk.Label(label='Checking Intel Arc...')
    panel.add(label)
    passed = False
    paint = None
    position = 0

    def move_ball(button=None):
        nonlocal position, passed
        if not passed:
            return
        if button is not None:
            button.set_sensitive(False)
        passed = False
        position = (position + 1) % len(gl['CENTERS'])
        area.queue_render()

    def click(_, event):
        if position == 0 and event.button == 1:
            move_ball()

    def key(_, event):
        if position == 1 and event.keyval == SHIFT_L:
            move_ball()

    def fail(error):
        nonlocal passed
        print(error, file=sys.stderr)
        passed = False
        if graphics:
            move.set_sensitive(False)
            label.set_text(f'Intel Arc check failed.\n{error}')
        else:
            Gtk.main_quit()
        return False

    def render(widget, context):
        nonlocal passed, paint
        try:
            if widget.get_error() or context.get_use_es():
                raise RuntimeError('Wayland OpenGL 4.3 unavailable')
            if paint is None:
                paint = graphics_test(gl, c.CDLL('libGL.so.1'), desktop['COMPUTE'], startup=startup)
            paint(position)
        except (OSError, RuntimeError, AttributeError, GLib.Error, c.ArgumentError) as error:
            return fail(error)
        passed = True
        if graphics:
            label.set_text('Intel Arc drew the ball.\nAll 65,536 calculations matched.')
            move.set_sensitive(True)
        elif startup and position == len(gl['CENTERS']) - 1:
            label.set_text('Ubuntu is using Intel Arc')
        if mode == '--check':
            print('Intel Arc / D3D12: all 65,536 GPU results matched on Wayland.')
            Gtk.main_quit()
        return True

    def launch(button, args):
        try:
            subprocess.Popen(args)
        except OSError as error:
            label.set_text(str(error))

    if graphics:
        move = Gtk.Button(label='Move the ball')
        move.set_sensitive(False)
        move.connect('clicked', move_ball)
        panel.add(move)
    elif startup:
        target.connect('button-release-event', click)
        window.connect('key-release-event', key)
        panel.add(Gtk.Label(label='Offline PC. Stop erases your files.'))
        for title, command in [('Test graphics', ['/usr/bin/python3', '-I', '-B', str(LIB / 'gnome.py'), '--graphics']),
                               ('Open Storage', ['nautilus', '/home/fc/Storage']),
                               ('Open Terminal', ['ptyxis', '--standalone'])]:
            button = Gtk.Button(label=title)
            button.connect('clicked', launch, command)
            panel.add(button)
    area.connect('render', render)
    window.connect('destroy', lambda *_: Gtk.main_quit())
    window.show_all()
    window.present()
    area.queue_render()
    GLib.timeout_add_seconds(15, lambda: not passed and fail('No GPU frame appeared.'))
    Gtk.main()
    return 0 if passed else ARC_FAILED


def arc_position(pixels, step, gl):
    stride = SIZE[0] * 3
    width, height = gl['WIDTH'], gl['HEIGHT']
    marker = b''.join(bytes(rgb) * (width // len(COLORS)) for rgb in marker_colors(step))
    start = pixels.find(marker)
    if len(pixels) != stride * SIZE[1] or start < 0 or start % 3:
        return None
    y, x = divmod(start // 3, SIZE[0])
    if x + width > SIZE[0] or y + STRIP_HEIGHT + height > SIZE[1]:
        return None
    if not all(pixels.startswith(marker, start + i * stride) for i in range(STRIP_HEIGHT)):
        return None
    top = start + STRIP_HEIGHT * stride
    frame = b''.join(pixels[row:row + width * 3] for row in range(top, top + height * stride, stride))
    center = gl['CENTERS'][step]
    if not gl['sphere_visible'](frame, center, channels=3):
        return None
    return x + center, y + STRIP_HEIGHT + height // 2


@contextmanager
def startup_viewer(gl, link):
    # Exercise Xvnc and GTK's input handlers, not a shortcut straight to Mutter.
    path = link['private_viewer_path']()
    with ExitStack() as stack:
        sock = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
        sock.settimeout(5)
        sock.connect(path)
        stream = stack.enter_context(sock.makefile('rb'))
        gl['viewer'](sock, stream, size=SIZE)
        step = 0

        def check():
            nonlocal step
            pixels = gl['frame'](sock, stream, size=SIZE)
            del pixels[3::4]  # RFB RGBX padding is not part of the marker.
            position = arc_position(pixels, step, gl)
            if position is None:
                return False
            if step == 0:
                sock.sendall(b''.join(struct.pack('!BBHH', 5, mask, *position) for mask in (0, 1, 0)))
            elif step == 1:
                gl['send_key'](sock, SHIFT_L)
            else:
                # The authenticated renter gets a fresh RFB handshake, never this stream.
                stack.close()
                (RUNTIME / 'gnome-ready').touch(mode=0o600, exist_ok=False)
                return True
            step += 1
            return False

        yield check


def pointer(event, stream, notify):
    x, y = event.x_root, event.y_root
    if 0 <= x < SIZE[0] and 0 <= y < SIZE[1]:
        return notify('NotifyPointerMotionAbsolute', '(sdd)', stream, x, y)
    return False


def button(event, pressed, stream, notify):
    code = {1: 0x110, 2: 0x112, 3: 0x111, 8: 0x113, 9: 0x114}.get(event.button)
    if code and (pointer(event, stream, notify) or not pressed):
        return notify('NotifyPointerButton', '(ib)', code, pressed)
    return True


def bridge(processes, guest_env, broker):
    with broker.stage(broker.GNOME_SETUP_FAILED):
        import gi
        gi.require_version('Gdk', '3.0')
        gi.require_version('Gtk', '3.0')
        gi.require_version('Gst', '1.0')
        from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gst, Gtk

        with broker.stage(broker.GNOME_SETUP_FAILED, GLib.Error):
            Gst.init(None)
        gl = run_path(str(LIB / 'gl.py'))
        link = run_path(str(LIB / 'link.py'))
    errors = []
    pipeline = app = None
    verified = False
    start = time.monotonic()

    def fail(error, code=broker.GNOME_CAPTURE_FAILED):
        errors.append(broker.DesktopFailure(code, str(error)))
        Gtk.main_quit()
        return False

    def check_processes():
        for process, code in zip(processes, (broker.PIPEWIRE_FAILED, broker.PIPEWIRE_FAILED, broker.GNOME_SHELL_FAILED)):
            if process.poll() is not None:
                raise broker.DesktopFailure(code, 'GNOME Shell or PipeWire stopped')

    def proxy(service, interface='', path=None):
        name = 'org.gnome.Mutter.' + service
        return Gio.DBusProxy.new_for_bus_sync(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
                                               None, name, path or '/' + name.replace('.', '/'),
                                               name + interface, None)

    def call(target, method, params=None):
        return target.call_sync(method, params, Gio.DBusCallFlags.NONE, 3000, None).unpack()

    with broker.stage(broker.GNOME_SHELL_FAILED, GLib.Error):
        remote, cast = proxy('RemoteDesktop'), proxy('ScreenCast')
        ctx = GLib.MainContext.default()
        while not remote.get_name_owner() or not cast.get_name_owner() or not (RUNTIME / DISPLAY).is_socket():
            check_processes()
            if time.monotonic() - start > 35:
                raise RuntimeError('GNOME Shell did not start a private monitor')
            ctx.iteration(False)
            time.sleep(.05)
    with broker.stage(broker.GNOME_INPUT_FAILED, GLib.Error):
        if remote.get_cached_property('SupportedDeviceTypes').unpack() & 3 != 3:
            raise RuntimeError('GNOME cannot forward keyboard and pointer input')
    with broker.stage(broker.GNOME_CAPTURE_FAILED, GLib.Error, TypeError, IndexError):
        session = proxy('RemoteDesktop', '.Session', call(remote, 'CreateSession')[0])
        options = {'remote-desktop-session-id': session.get_cached_property('SessionId'),
                   'disable-animations': GLib.Variant('b', True)}
        capture = proxy('ScreenCast', '.Session', call(cast, 'CreateSession', GLib.Variant('(a{sv})', (options,)))[0])
        monitor = GLib.Variant('(sa{sv})', ('', {'cursor-mode': GLib.Variant('u', 0)}))
        path = call(capture, 'RecordMonitor', monitor)[0]
        stream = proxy('ScreenCast', '.Stream', path)

    def notify(method, signature, *values):
        try:
            call(session, method, GLib.Variant(signature, values))
        except (GLib.Error, TypeError, ValueError) as error:
            return fail(error, broker.GNOME_INPUT_FAILED)
        return True

    def scroll(_, event):
        if event.direction == Gdk.ScrollDirection.SMOOTH:
            _, dx, dy = event.get_scroll_deltas()
            return notify('NotifyPointerAxis', '(ddu)', dx * 10, dy * 10, 2)
        horizontal = event.direction in (Gdk.ScrollDirection.LEFT, Gdk.ScrollDirection.RIGHT)
        back = event.direction in (Gdk.ScrollDirection.LEFT, Gdk.ScrollDirection.UP)
        return notify('NotifyPointerAxisDiscrete', '(ui)', int(horizontal), -1 if back else 1)

    with broker.stage(broker.GNOME_VIEWER_FAILED, GLib.Error, TypeError):
        window = Gtk.Window()
        window.set_decorated(False)
        window.set_default_size(*SIZE)
        image = Gtk.Image()
        window.add(image)
        window.add_events(Gdk.EventMask.POINTER_MOTION_MASK | Gdk.EventMask.BUTTON_PRESS_MASK |
                          Gdk.EventMask.BUTTON_RELEASE_MASK | Gdk.EventMask.SCROLL_MASK | Gdk.EventMask.SMOOTH_SCROLL_MASK)
        window.connect('motion-notify-event', lambda _, e: pointer(e, path, notify))
        window.connect('button-press-event', lambda _, e: button(e, True, path, notify)
                       if e.type == Gdk.EventType.BUTTON_PRESS else True)
        window.connect('button-release-event', lambda _, e: button(e, False, path, notify))
        window.connect('scroll-event', scroll)
        for key, down in [('key-press-event', True), ('key-release-event', False)]:
            window.connect(key, lambda _, e, pressed=down: notify('NotifyKeyboardKeysym', '(ub)', e.keyval, pressed))
        window.connect('destroy', lambda *_: fail('Xvnc window closed', broker.GNOME_VIEWER_FAILED))
        window.show_all()
        window.get_window().focus(Gdk.CURRENT_TIME)

    def stream_signal(_, sender, signal, args):
        nonlocal pipeline, app
        if signal != 'PipeWireStreamAdded':
            return
        try:
            node, = args.unpack()
            if pipeline or not 0 < node < 0xffffffff:
                return fail('Invalid GNOME monitor stream')
            pipeline = Gst.parse_launch(f'pipewiresrc path={node} ! videoconvert ! '
                                        'video/x-raw,format=RGB,width=1280,height=720 ! '
                                        'appsink name=screen max-buffers=1 drop=true sync=false')
            if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
                return fail('Cannot display the GNOME monitor')
        except (OSError, GLib.Error, TypeError, ValueError) as error:
            return fail(error)
        try:
            app = subprocess.Popen(['/usr/bin/python3', '-I', '-B', str(LIB / 'gnome.py'), '--welcome'],
                                   env=guest_env)
        except OSError as error:
            return fail(error, broker.GNOME_APP_FAILED)

    def tick():
        check_processes()
        if not verified:
            if app and app.poll() is not None:
                return fail('Arc welcome app stopped', ARC_FAILED if app.returncode == ARC_FAILED else broker.GNOME_APP_FAILED)
            if time.monotonic() - start > 65:
                if not pipeline or image.get_pixbuf() is None:
                    return fail('No GNOME frame appeared')
                return fail('GNOME screen and input check timed out', broker.GNOME_VIEWER_FAILED)
        if not pipeline:
            return True
        if pipeline.get_bus().pop_filtered(Gst.MessageType.ERROR | Gst.MessageType.EOS):
            return fail('GNOME monitor disconnected')
        sample = pipeline.get_by_name('screen').emit('try-pull-sample', 0)
        if sample:
            buffer = sample.get_buffer()
            if not buffer or buffer.get_size() != SIZE[0] * SIZE[1] * 3:
                return fail('Incomplete GNOME frame')
            pixels = GLib.Bytes.new(buffer.extract_dup(0, buffer.get_size()))
            image.set_from_pixbuf(GdkPixbuf.Pixbuf.new_from_bytes(pixels, GdkPixbuf.Colorspace.RGB,
                                                                  False, 8, *SIZE, SIZE[0] * 3))
        return True

    def check_screen():
        nonlocal verified
        if (not errors and app and app.poll() is None and image.get_pixbuf() is not None
                and window.has_toplevel_focus()):
            verified = check_viewer()
        return not verified

    def monitor_tick(callback, code):
        try:
            return callback()
        except broker.DesktopFailure as error:
            return fail(error, error.code)
        except (OSError, RuntimeError, TypeError, AttributeError, GLib.Error) as error:
            return fail(error, code)

    stream.connect('g-signal', stream_signal)
    session.connect('g-signal', lambda _, sender, signal, args: fail('Remote desktop closed') if signal == 'Closed' else None)
    try:
        with broker.stage(broker.GNOME_VIEWER_FAILED), startup_viewer(gl, link) as check_viewer:
            with broker.stage(broker.GNOME_CAPTURE_FAILED, GLib.Error):
                call(session, 'Start')
            GLib.timeout_add(33, monitor_tick, tick, broker.GNOME_CAPTURE_FAILED)
            # Let GTK paint and forward input before each full-screen RFB read.
            GLib.timeout_add(100, monitor_tick, check_screen, broker.GNOME_VIEWER_FAILED, priority=GLib.PRIORITY_DEFAULT_IDLE)
            Gtk.main()
    finally:
        if pipeline:
            pipeline.set_state(Gst.State.NULL)
        if app:
            stop_processes([app])
    if errors:
        raise errors[0]
    raise broker.DesktopFailure(broker.GNOME_VIEWER_FAILED, 'GNOME display closed')


def stop_processes(processes):
    for process in reversed(processes):
        if process.poll() is None:
            process.terminate()
    deadline = time.monotonic() + 2
    for process in processes:
        try:
            process.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=1)


def session(broker):
    # This chroot has no system services. All D-Bus traffic stays on the
    # unprivileged VM's private bus; in particular there is no host login bus.
    with broker.stage(broker.GNOME_SETUP_FAILED):
        os.environ['DBUS_SYSTEM_BUS_ADDRESS'] = os.environ['DBUS_SESSION_BUS_ADDRESS']
        subprocess.run(['dbus-update-activation-environment', 'DBUS_SYSTEM_BUS_ADDRESS'], check=True, timeout=5)
        for schema, key, value in [('org.gnome.desktop.session', 'idle-delay', '0'),
                                   ('org.gnome.desktop.screensaver', 'lock-enabled', 'false'),
                                   ('org.gnome.shell', 'welcome-dialog-last-shown-version', '50.0')]:
            subprocess.run(['gsettings', 'set', schema, key, value], timeout=5, check=True)
    processes = []
    try:
        with broker.stage(broker.PIPEWIRE_FAILED):
            pipewire = subprocess.Popen(['pipewire'])
            processes.append(pipewire)
            deadline = time.monotonic() + 5
            while not (RUNTIME / 'pipewire-0').is_socket():
                if pipewire.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError('No private PipeWire socket')
                time.sleep(.05)
            processes.append(subprocess.Popen(['wireplumber']))
        with broker.stage(broker.GNOME_SHELL_FAILED):
            processes.append(subprocess.Popen(['gnome-shell', '--mode=ubuntu', '--wayland', '--no-x11', '--headless',
                                               '--wayland-display', DISPLAY, '--virtual-monitor', '1280x720@30']))
        guest_env = os.environ.copy()
        os.environ.pop('WAYLAND_DISPLAY')
        os.environ.pop('GALLIUM_DRIVER')
        os.environ.update(DISPLAY=':1', GDK_BACKEND='x11', XDG_SESSION_TYPE='x11')
        return bridge(processes, guest_env, broker)
    finally:
        stop_processes(processes)


if __name__ == '__main__':
    if ((os.getuid(), os.geteuid(), os.getgid(), os.getegid()) != (1000,) * 4 or os.getgroups()
            or os.environ.get('FC_PV_DESKTOP') != 'gnome' or os.environ.get('WAYLAND_DISPLAY') != DISPLAY):
        raise RuntimeError('Expected the private GNOME session')
    if sys.argv[1:] == ['--session']:
        broker = SimpleNamespace(**run_path(str(LIB / 'desktop.py')))
        try:
            sys.exit(session(broker))
        except broker.DesktopFailure as error:
            print(error, file=sys.stderr)
            sys.exit(error.code)
    if sys.argv[1:] in (['--welcome'], ['--check'], ['--graphics']):
        sys.exit(welcome(sys.argv[1]))
    sys.exit(GNOME_FAILED)

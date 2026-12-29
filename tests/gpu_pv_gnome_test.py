"""Private GNOME/Wayland session fixtures. No GPU, GTK display, VM or host input."""
import io
import os
from pathlib import Path
import runpy
import stat
import struct
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, call, patch

from gpu_pv_gl_test import image, link, probe


scripts = Path(__file__).parents[1] / 'scripts'
gnome = runpy.run_path(str(scripts / 'gpu-pv-gnome.py'))
broker = SimpleNamespace(**runpy.run_path(str(scripts / 'gpu-pv-desktop.py')))
scope = gnome['session'].__globals__


class GnomeTest(unittest.TestCase):
    def setUp(self):
        self.runtime = MagicMock()
        self.signal = self.runtime.__truediv__.return_value
        self.enterContext(patch.dict(scope, RUNTIME=self.runtime))

    def test_wayland_window_and_xvnc_bridge_do_not_load_gdk4_with_gtk3(self):
        # Ubuntu has both versions. An unversioned Gdk import picks the newest one.
        class Repository:
            GLib = GdkPixbuf = Gio = Gst = Mock()

            @property
            def Gdk(self):
                return versions.setdefault('Gdk', '4.0')

            @property
            def Gtk(self):
                if versions.get('Gtk') != '3.0' or self.Gdk != '3.0':
                    raise ImportError('GTK 3 needs GDK 3')
                raise StopIteration('GTK 3 display init')

        for entry, args in [('welcome', ('--welcome',)), ('welcome', ('--graphics',)), ('bridge', ([], {}, broker))]:
            versions = {}
            gi = Mock()
            gi.require_version.side_effect = versions.__setitem__
            with self.subTest(entry=entry), patch.dict('sys.modules', {'gi': gi, 'gi.repository': Repository()}), \
                    self.assertRaisesRegex(StopIteration, 'GTK 3 display init'):
                gnome[entry](*args)

    def test_wayland_graphics_checks_compute_then_reads_back_each_requested_position(self):
        lib, draw = Mock(), Mock()
        lib.glGetError.return_value = 0
        gl = dict(probe, check_arc_driver=Mock(), compute=Mock(return_value='wrong'),
                  sphere_scene=Mock(return_value=draw))
        gl['check_arc_driver'].side_effect = RuntimeError('software renderer')
        with self.assertRaisesRegex(RuntimeError, 'software renderer'):
            gnome['graphics_test'](gl, lib, 'matched')
        gl['compute'].assert_not_called()
        gl['check_arc_driver'].side_effect = None
        with self.assertRaisesRegex(RuntimeError, 'Incorrect Wayland'):
            gnome['graphics_test'](gl, lib, 'matched')
        gl['sphere_scene'].assert_not_called()
        gl['compute'].return_value = 'matched'
        paint = gnome['graphics_test'](gl, lib, 'matched', startup=True)
        gl['check_arc_driver'].assert_called_with(lib)

        def read(x, y, width, height, fmt, kind, target):
            self.assertEqual((x, y, width, height, fmt, kind), (0, 0, 320, 200, 0x1908, 0x1401))
            target[:] = pixels

        lib.glReadPixels.side_effect = read
        for step, center in enumerate(probe['CENTERS']):
            pixels = image(center)
            paint(step)
            draw.assert_called_with(center)
            self.assertEqual(lib.glScissor.call_args_list[-4:], [call(i * 80, 200, 80, 12) for i in range(4)])
        lib.glClear.reset_mock()
        with self.assertRaisesRegex(RuntimeError, 'sphere'):
            paint(0)  # previous frame is still showing
        lib.glClear.assert_not_called()
        gnome['graphics_test'](gl, lib, 'matched')(2)
        lib.glClear.assert_not_called()  # the standalone graphics app has no startup marker
        lib.glGetError.return_value = 0x0502
        with self.assertRaisesRegex(RuntimeError, 'drawing'):
            paint(2)

    def test_welcome_moves_only_after_a_click_then_shift_on_the_rendered_frames(self):
        repository = MagicMock()
        gtk = repository.Gtk
        repository.Gdk.Display.get_default.return_value.get_name.return_value = 'fc-gnome'
        area, context = gtk.GLArea.return_value, Mock()
        area.get_error.return_value = None
        context.get_use_es.return_value = False
        paint = Mock()

        def handler(widget, name):
            return next(c.args[1] for c in widget.connect.call_args_list if c.args[0] == name)

        def main():
            render = handler(area, 'render')
            click = handler(gtk.EventBox.return_value, 'button-release-event')
            key = handler(gtk.Window.return_value, 'key-release-event')
            shift = Mock(keyval=gnome['SHIFT_L'])
            click(None, Mock(button=1))
            render(area, context)
            area.queue_render.reset_mock()
            key(None, shift)
            click(None, Mock(button=3))
            area.queue_render.assert_not_called()
            click(None, Mock(button=1))
            key(None, shift)  # the middle position hasn't been drawn yet
            area.queue_render.assert_called_once()
            render(area, context)
            click(None, Mock(button=1))
            key(None, Mock(keyval=32))
            area.queue_render.assert_called_once()
            key(None, shift)
            render(area, context)
            key(None, shift)
            self.assertEqual(area.queue_render.call_count, 2)

        gtk.main.side_effect = main
        with patch.dict('sys.modules', {'gi': Mock(), 'gi.repository': repository}), \
                patch.dict(os.environ, GDK_BACKEND='wayland'), patch('ctypes.CDLL'), \
                patch.dict(scope, run_path=Mock(side_effect=[probe, {'COMPUTE': 'matched'}]),
                           graphics_test=Mock(return_value=paint)):
            self.assertEqual(gnome['welcome']('--welcome'), 0)
            self.assertTrue(scope['graphics_test'].call_args.kwargs['startup'])
        self.assertEqual(paint.call_args_list, [call(0), call(1), call(2)])

    def open_viewer(self, size=(1280, 720), mode=0o600):
        self.wire = io.BytesIO(b'RFB 003.008\n\x01\x01' + bytes(4) + struct.pack('!HH16xI', *size, 0))
        self.client = MagicMock()
        self.client.__enter__.return_value = self.client
        self.client.makefile.return_value = self.wire
        sockets = Mock(AF_UNIX=1, SOCK_STREAM=1)
        sockets.socket.return_value = self.client
        info = Mock(st_mode=stat.S_IFSOCK | mode, st_uid=1000)
        with patch.dict(scope, socket=sockets), patch('os.lstat', return_value=info):
            confirm = self.enterContext(gnome['startup_viewer'](probe, link))
        sockets.socket.assert_called_once_with(1, 1)
        self.client.connect.assert_called_once_with('/run/fc-pv/viewer')
        self.client.sendall.reset_mock()
        return confirm

    def test_only_three_visible_spheres_in_input_order_release_the_viewer(self):
        check = self.open_viewer()
        request = struct.pack('!BBHHHH', 3, 0, 0, 0, 1280, 720)

        def confirm(pixels):
            self.wire.seek(0)
            self.wire.write(struct.pack('!BxHHHHHi', 0, 1, 0, 0, 1280, 720, 0))
            self.wire.write(pixels)
            self.wire.seek(0)
            self.client.sendall.reset_mock()
            return check()

        def frame(step, center, x=150, y=100):
            pixels = bytearray(5120 * 720)
            colors = gnome['COLORS']
            marker = b''.join(bytes((*rgb, 255)) * 80 for rgb in colors[step:] + colors[:step])
            ball = image(center)
            for dy in range(min(212, 720 - y)):
                start = 5120 * (y + dy) + x * 4
                pixels[start:start + 1280] = marker if dy < 12 else ball[(dy - 12) * 1280:(dy - 11) * 1280]
            return pixels

        left, middle, right = [frame(step, x) for step, x in enumerate(probe['CENTERS'])]
        for wrong in (bytes(len(left)), right, frame(0, 64, y=530), frame(0, 160)):
            self.assertFalse(confirm(wrong))
            self.client.sendall.assert_called_once_with(request)
        self.assertFalse(confirm(left))
        click = bytes.fromhex('050000d600d4 050100d600d4 050000d600d4')
        self.assertEqual(self.client.sendall.call_args_list, [call(request), call(click)])
        for wrong in (left, right, frame(1, 64)):
            self.assertFalse(confirm(wrong))
            self.client.sendall.assert_called_once_with(request)
        self.assertFalse(confirm(middle))
        shift = bytes.fromhex('040100000000ffe1 040000000000ffe1')
        self.assertEqual(self.client.sendall.call_args_list, [call(request), call(shift)])
        self.assertFalse(confirm(middle))
        self.assertFalse(confirm(frame(2, 160)))
        self.signal.touch.assert_not_called()
        self.client.__exit__.assert_not_called()

        def ready(**kwargs):
            self.assertTrue(self.wire.closed)
            self.client.__exit__.assert_called_once()

        self.signal.touch.side_effect = ready
        self.assertTrue(confirm(right))
        self.client.sendall.assert_called_once_with(request)
        self.signal.touch.assert_called_once_with(mode=0o600, exist_ok=False)

    def test_private_viewer_rejects_exposed_socket_wrong_size_and_truncated_frame(self):
        with self.assertRaisesRegex(RuntimeError, 'private Xvnc'):
            self.open_viewer(mode=0o604)
        self.client.connect.assert_not_called()
        with self.assertRaisesRegex(RuntimeError, 'Wrong VNC display'):
            self.open_viewer(size=(320, 200))
        self.assertTrue(self.wire.closed)
        check = self.open_viewer()
        self.wire.seek(0)
        self.wire.write(struct.pack('!BxHHHHHi', 0, 1, 0, 0, 1280, 720, 0))
        self.wire.seek(0)
        with self.assertRaisesRegex(RuntimeError, 'Short VNC response'):
            check()
        self.signal.touch.assert_not_called()

    def test_bridge_waits_for_a_focused_frame_and_retires_only_the_probe_after_handoff(self):
        repo, startup, app = MagicMock(), MagicMock(), Mock()
        repo.GLib.Error = OSError
        app.poll.return_value = None
        check = startup.return_value.__enter__.return_value
        check.side_effect = [False, True]
        remote, cast, session, capture, stream = [MagicMock() for _ in range(5)]
        repo.Gio.DBusProxy.new_for_bus_sync.side_effect = [remote, cast, session, capture, stream]
        remote.get_cached_property.return_value.unpack.return_value = 3
        pipeline = repo.Gst.parse_launch.return_value
        bus = pipeline.get_bus.return_value
        bus.pop_filtered.return_value = None
        sink = pipeline.get_by_name.return_value
        sample = Mock()
        sample.get_buffer.return_value.get_size.return_value = 1280 * 720 * 3
        image = repo.Gtk.Image.return_value
        focus = repo.Gtk.Window.return_value.has_toplevel_focus

        def main():
            timers = list(repo.GLib.timeout_add.call_args_list)

            def cycle():
                for timer in timers.copy():
                    _, callback, *args = timer.args
                    if not callback(*args):
                        timers.remove(timer)

            signal = stream.connect.call_args.args[1]
            signal(None, None, 'PipeWireStreamAdded', Mock(unpack=Mock(return_value=(11,))))
            sink.emit.return_value = image.get_pixbuf.return_value = None
            focus.return_value = True
            cycle()
            check.assert_not_called()
            focus.return_value = False
            sink.emit.return_value = sample
            cycle()
            image.get_pixbuf.return_value = image.set_from_pixbuf.call_args.args[0]
            sink.emit.return_value = None
            cycle()
            check.assert_not_called()
            focus.return_value = True
            cycle()
            cycle()
            app.poll.return_value = 0  # Closing the welcome window must not stop the renter's desktop.
            sink.emit.return_value = sample
            cycle()
            self.assertEqual(check.call_count, 2)
            self.assertEqual(image.set_from_pixbuf.call_count, 2)
            bus.pop_filtered.return_value = 'disconnected'
            cycle()

        repo.Gtk.main.side_effect = main
        with patch.dict('sys.modules', {'gi': Mock(), 'gi.repository': repo}), \
                patch.dict(scope, run_path=Mock(side_effect=[probe, link]), startup_viewer=startup), \
                patch('subprocess.Popen', return_value=app), \
                self.assertRaisesRegex(broker.DesktopFailure, 'monitor disconnected') as failure:
            gnome['bridge']([], {}, broker)
        self.assertEqual(failure.exception.code, broker.GNOME_CAPTURE_FAILED)
        startup.return_value.__exit__.assert_called_once()

    def test_gnome_distinguishes_missing_input_capture_and_viewer_during_startup(self):
        for code in (broker.GNOME_INPUT_FAILED, broker.GNOME_CAPTURE_FAILED, broker.GNOME_VIEWER_FAILED):
            repo, startup = MagicMock(), MagicMock()
            repo.GLib.Error = OSError
            remote, cast, session, capture, stream = [MagicMock() for _ in range(5)]
            repo.Gio.DBusProxy.new_for_bus_sync.side_effect = [remote, cast, session, capture, stream]
            remote.get_cached_property.return_value.unpack.return_value = 3
            if code == broker.GNOME_INPUT_FAILED:
                remote.get_cached_property.return_value.unpack.return_value = 1
            elif code == broker.GNOME_CAPTURE_FAILED:
                cast.call_sync.side_effect = OSError('Cannot record')
            else:
                startup.side_effect = RuntimeError('No viewer')
            with self.subTest(code=code), patch.dict('sys.modules', {'gi': Mock(), 'gi.repository': repo}), \
                    patch.dict(scope, run_path=Mock(side_effect=[probe, link]), startup_viewer=startup), \
                    self.assertRaises(broker.DesktopFailure) as failure:
                gnome['bridge']([], {}, broker)
            self.assertEqual(failure.exception.code, code)
            repo.Gtk.main.assert_not_called()

    def test_session_distinguishes_setup_and_shell_launch_failures(self):
        with patch.dict(os.environ, clear=True), patch('subprocess.Popen') as start, \
                self.assertRaises(broker.DesktopFailure) as failure:
            gnome['session'](broker)
        self.assertEqual(failure.exception.code, broker.GNOME_SETUP_FAILED)
        start.assert_not_called()
        processes = [Mock(poll=Mock(return_value=None)) for _ in range(2)]
        with patch.dict(os.environ, DBUS_SESSION_BUS_ADDRESS='private'), patch('subprocess.run'), \
                patch('subprocess.Popen', side_effect=[*processes, FileNotFoundError('gnome-shell')]), \
                self.assertRaises(broker.DesktopFailure) as failure:
            gnome['session'](broker)
        self.assertEqual(failure.exception.code, broker.GNOME_SHELL_FAILED)
        for process in processes:
            process.terminate.assert_called_once()

    def test_private_wayland_apps_stay_off_the_xvnc_display_and_cleanup_on_bridge_failure(self):
        env = {'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/run/fc-pv/bus', 'WAYLAND_DISPLAY': 'fc-gnome',
               'GALLIUM_DRIVER': 'd3d12', 'GDK_BACKEND': 'wayland', 'XDG_SESSION_TYPE': 'wayland'}
        processes = [Mock(poll=Mock(return_value=None)) for _ in range(3)]
        self.signal.is_socket.side_effect = [False, True]
        bridge = Mock(side_effect=RuntimeError('capture stopped'))
        with patch.dict(os.environ, env, clear=True), patch.dict(scope, bridge=bridge), \
                patch('subprocess.run'), patch('subprocess.Popen', side_effect=processes) as start, patch('time.sleep'):
            with self.assertRaisesRegex(RuntimeError, 'capture stopped'):
                gnome['session'](broker)
            self.assertEqual(os.environ['DISPLAY'], ':1')
            self.assertNotIn('GALLIUM_DRIVER', os.environ)
        args = [c.args[0] for c in start.call_args_list]
        self.assertEqual([a[0] for a in args], ['pipewire', 'wireplumber', 'gnome-shell'])
        self.assertTrue({'--mode=ubuntu', '--headless', '--wayland', '--no-x11'} <= set(args[2]))
        self.assertEqual(args[2][args[2].index('--virtual-monitor') + 1], '1280x720@30')
        self.assertEqual(args[2][args[2].index('--wayland-display') + 1], 'fc-gnome')
        guest = bridge.call_args.args[1]
        self.assertNotIn('DISPLAY', guest)
        self.assertEqual(guest['GALLIUM_DRIVER'], 'd3d12')
        self.assertEqual(guest['GDK_BACKEND'], 'wayland')
        for process in processes:
            process.terminate.assert_called_once()
            process.wait.assert_called_once()

    def test_dead_or_stalled_pipewire_never_starts_a_shell(self):
        self.signal.is_socket.return_value = False
        for exit_code in (1, None):
            process = Mock(poll=Mock(return_value=exit_code))
            if exit_code is None:
                process.wait.side_effect = [subprocess.TimeoutExpired('pipewire', 2), 0]
            with self.subTest(exit_code=exit_code), patch.dict(os.environ, DBUS_SESSION_BUS_ADDRESS='private'), \
                    patch('subprocess.run'), patch('subprocess.Popen', return_value=process) as start, \
                    patch('time.monotonic', side_effect=[0, 6, 7, 8]), \
                    self.assertRaisesRegex(broker.DesktopFailure, 'PipeWire') as failure:
                gnome['session'](broker)
            self.assertEqual(failure.exception.code, broker.PIPEWIRE_FAILED)
            start.assert_called_once_with(['pipewire'])
            if exit_code is None:
                process.kill.assert_called_once()
            else:
                process.terminate.assert_not_called()


if __name__ == '__main__':
    unittest.main()

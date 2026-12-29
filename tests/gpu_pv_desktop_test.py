"""Offline checks for the installed GPU-PV guest. No display, disk, VSOCK or VM."""
from contextlib import ExitStack, nullcontext, redirect_stdout
import ctypes as c
import io
import os
from pathlib import Path, PurePosixPath
import runpy
import stat
import subprocess
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

from gpu_pv_gl_test import link, probe


desktop = runpy.run_path(str(Path(__file__).parents[1] / 'scripts' / 'gpu-pv-desktop.py'))
scope = desktop['run'].__globals__
proof = b'FCPV6:d3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5:motion-3:glxinfo-arc:xfce-1280x720:until-stop\n'
arc_info = (b'name of display: :1\ndisplay: :1  screen: 0\ndirect rendering: Yes\n'
            b'Extended renderer info (GLX_MESA_query_renderer):\n    Accelerated: yes\n'
            b'OpenGL renderer string: D3D12 (Intel(R) Arc(TM) Graphics)\n')


class DesktopTest(unittest.TestCase):
    def test_only_unprivileged_clean_exit_reports_desktop_closed(self):
        system, run, receipt = Mock(), Mock(), io.StringIO()
        system.getuid.return_value = system.getgid.return_value = system.getegid.return_value = 1000
        system.geteuid.return_value, system.getgroups.return_value = 0, []
        system.fdopen.return_value = nullcontext(receipt)
        with patch.dict(scope, os=system, run=run, run_path=Mock()):
            with self.assertRaisesRegex(desktop['DesktopFailure'], 'unprivileged') as failure:
                desktop['main'](['6'])
            self.assertEqual(failure.exception.code, desktop['ISOLATION_FAILED'])
            system.geteuid.return_value, system.getgroups.return_value = 1000, [27]
            with self.assertRaisesRegex(RuntimeError, 'unprivileged'):
                desktop['main'](['6'])
            run.assert_not_called()
            system.getgroups.return_value = []
            run.side_effect = RuntimeError('relay failed')
            with self.assertRaisesRegex(desktop['DesktopFailure'], 'relay') as failure:
                desktop['main'](['6'])
            self.assertEqual(failure.exception.code, desktop['BROKER_FAILED'])
            self.assertEqual(receipt.getvalue(), '')
            run.side_effect = None
            desktop['main'](['6'])
            system.dup2.assert_called_with(2, 1)
            self.assertEqual(receipt.getvalue(), 'desktop-closed\n')

    def test_offline_restrictions_must_load_before_xfce(self):
        sec, domains = Mock(), []
        sec.seccomp_syscall_resolve_name.side_effect = {b'socket': 41, b'io_uring_setup': 425}.__getitem__
        sec.seccomp_load.return_value = -1

        def record(ctx, action, number, count, arg):
            if number == 41:
                domains.append(arg._obj.value)
            return 0

        sec.seccomp_rule_add_array.side_effect = record
        with patch.dict(scope, socket=SimpleNamespace(AF_INET=2, AF_INET6=10, AF_VSOCK=40)), \
                patch('ctypes.CDLL', return_value=sec):
            with self.assertRaisesRegex(RuntimeError, 'isolate'):
                desktop['offline'](probe)
        self.assertEqual(domains, [2, 10, 40])
        sec.seccomp_release.assert_called_once()

    def test_terminal_checks_the_real_screen_renderer_and_full_result(self):
        x, lib = Mock(), Mock()
        x.XOpenDisplay.return_value = 7
        x.XDisplayWidth.return_value, x.XDisplayHeight.return_value, x.XDefaultDepth.return_value = 1280, 720, 24
        gl = dict(probe, gl_context=Mock(), check_renderer=Mock(), compute=Mock(return_value=desktop['COMPUTE']))
        with patch.dict(os.environ, DISPLAY=':1'), patch('ctypes.CDLL', side_effect=lambda name: x if 'X11' in name else lib):
            with redirect_stdout(io.StringIO()) as message:
                desktop['check_gpu'](gl)
            self.assertIn('65,536', message.getvalue())
            gl['check_renderer'].assert_called_once_with(lib)
            gl['compute'].assert_called_once_with(lib)
            self.assertFalse(gl['gl_context'].call_args.kwargs['visible'])
            gl['compute'].return_value = 'bad result'
            with self.assertRaisesRegex(RuntimeError, 'GPU result'):
                desktop['check_gpu'](gl)
            x.XDisplayWidth.return_value = 320
            with self.assertRaisesRegex(RuntimeError, 'screen'):
                desktop['check_gpu'](gl)
            self.assertEqual(x.XCloseDisplay.call_count, 3)

    def test_native_ubuntu_app_and_terminal_use_the_desktop_environment(self):
        launched = []
        runtime, home = MagicMock(), MagicMock()
        runtime.__truediv__.return_value.exists.return_value = True

        def start(args, **kwargs):
            self.assertNotIn('env', kwargs)
            launched.append(args[0])
            return Mock(poll=Mock(return_value=0))

        with patch.dict(scope, RUNTIME=runtime), patch.object(Path, 'home', return_value=home), \
                patch('shutil.copyfile'), patch('subprocess.Popen', side_effect=start), \
                patch('subprocess.check_output', return_value=arc_info) as check:
            with self.assertRaisesRegex(RuntimeError, 'XFCE stopped'):
                desktop['session'](probe)
            self.assertEqual(check.call_args.args[0], ['glxinfo', '-B'])
            self.assertNotIn('env', check.call_args.kwargs)
            self.assertIn('xfce4-panel', launched)
            self.assertIn('xfce4-terminal', launched)

    def test_software_indirect_missing_or_conflicting_glxinfo_blocks_the_desktop(self):
        for report in [arc_info.replace(b':1', b':2'), arc_info.replace(b'Yes', b'No'), arc_info.replace(b'yes', b'no'),
                       arc_info.replace(b'Accelerated: yes', b''), FileNotFoundError('glxinfo'),
                       arc_info.replace(b'D3D12 (Intel(R) Arc(TM) Graphics)', b'llvmpipe'),
                       arc_info + b'OpenGL renderer string: llvmpipe\n', b'',
                       subprocess.CalledProcessError(1, 'glxinfo', output=arc_info), subprocess.TimeoutExpired('glxinfo', 10)]:
            with self.subTest(report=report), patch('subprocess.check_output', side_effect=[report]), \
                    patch('subprocess.Popen') as start, self.assertRaises(desktop['DesktopFailure']) as failure:
                desktop['session'](probe)
            self.assertEqual(failure.exception.code, desktop['GLX_FAILED'])
            start.assert_not_called()

    def test_only_unlinked_private_records_can_reach_the_desktop(self):
        record = link['CONFIG'].pack(65536, bytes(range(32)))
        for owner, links, mode in ((0, 1, 0o600), (1000, 0, 0o600), (0, 0, 0o604), (0, 0, 0o600)):
            source = io.BytesIO(record)
            info = SimpleNamespace(st_size=len(record), st_uid=owner, st_nlink=links, st_mode=stat.S_IFREG | mode)
            with patch('os.fdopen', return_value=source), patch('os.fstat', return_value=info):
                if owner or links or mode != 0o600:
                    with self.assertRaises(RuntimeError):
                        link['configuration'](private=True)
                else:
                    self.assertEqual(link['configuration'](private=True), (65536, bytes(range(32))))
            self.assertTrue(source.closed)

    def test_xvnc_is_unix_only_and_does_not_inherit_the_client_driver(self):
        env = dict(probe['ARC_ENV'], XDG_RUNTIME_DIR='/run/fc-pv', USER='fc', HOME='/home/fc',
                   PATH='/usr/bin', LC_ALL='C.UTF-8', LD_LIBRARY_PATH='/usr/lib/wsl/lib')
        with patch.dict(os.environ, env), patch('subprocess.Popen') as start:
            with probe['desktop'](link['VIEWER'], interactive=True) as server:
                server.poll.return_value = None
                args = start.call_args.args[0]
                for flag, value in (('-geometry', '1280x720'), ('-rfbport', '-1'), ('-nolisten', 'tcp'),
                                    ('-rfbunixpath', link['VIEWER'])):
                    self.assertEqual(args[args.index(flag) + 1], value)
                for flag in ('-AcceptSetDesktopSize=0', '-AcceptCutText=0', '-SendCutText=0'):
                    self.assertIn(flag, args)
                self.assertNotIn('-nocursor', args)
                self.assertFalse({'GALLIUM_DRIVER', 'LD_LIBRARY_PATH'} & start.call_args.kwargs['env'].keys())
            server.terminate.assert_called_once()

    def test_failed_proof_never_opens_a_viewer_and_shutdown_reaps_the_session(self):
        runtime, system, sockets, process = MagicMock(), Mock(environ={'LD_LIBRARY_PATH': '/usr/lib/wsl/lib'}), MagicMock(), MagicMock()
        runtime.lstat.return_value = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=1000)
        result = (desktop['PROOF'] + '\n').encode('ascii')
        failures = [b'renderer-failed\n', result[:-1], result + result,
                    subprocess.CalledProcessError(1, 'gl.py', output=result),
                    subprocess.CalledProcessError(-11, 'gl.py'), subprocess.TimeoutExpired('gl.py', 35, output=result)]
        lib = Mock()
        lib.prctl.side_effect = [1, 0] * (len(failures) + 1)
        gl = dict(probe, run=Mock(side_effect=AssertionError('Native GPU probe ran in the desktop broker')),
                  desktop=Mock(return_value=nullcontext(Mock())), open_display=Mock())
        config = Mock()
        handoff = Mock(side_effect=RuntimeError('handoff failed'))
        with patch.dict(scope, RUNTIME=runtime, LIB=PurePosixPath('/usr/lib/wsl'), os=system, socket=sockets,
                        offline=Mock(), serve=handoff), patch('ctypes.CDLL', return_value=lib), \
                patch('subprocess.check_output', side_effect=[*failures, result]) as check, \
                patch('subprocess.Popen', return_value=nullcontext(process)) as start:
            for outcome in failures:
                with self.subTest(outcome=outcome), self.assertRaises(desktop['DesktopFailure']) as failure:
                    desktop['run'](gl, dict(link, configuration=config))
                self.assertEqual(failure.exception.code, desktop['ARC_FAILED'])
            sockets.socket.assert_not_called()
            start.assert_not_called()
            with self.assertRaisesRegex(RuntimeError, 'handoff failed'):
                desktop['run'](gl, dict(link, configuration=config))
            self.assertEqual(check.call_args.args[0][-2:], ['/usr/lib/wsl/gl.py', '3'])
            self.assertTrue(check.call_args.kwargs['close_fds'])
            self.assertEqual(check.call_args.kwargs['stdin'], subprocess.DEVNULL)
            self.assertLessEqual(check.call_args.kwargs['timeout'], 35)
            self.assertTrue(start.call_args.kwargs['close_fds'])
            self.assertTrue(start.call_args.kwargs['start_new_session'])
            self.assertEqual(system.environ['DISPLAY'], ':1')
            self.assertEqual(system.environ['GALLIUM_DRIVER'], 'd3d12')
            self.assertEqual(system.environ['MESA_D3D12_DEFAULT_ADAPTER_NAME'], 'Arc')
            self.assertEqual(start.call_args.args[0][:2], ['/usr/bin/dbus-run-session', '--'])
            self.assertNotIn('env', start.call_args.kwargs)
            self.assertNotIn('LD_LIBRARY_PATH', system.environ)
            self.assertIn('/usr/local/bin', system.environ['PATH'].split(':'))
            self.assertNotIn('/usr/lib/wsl', system.environ['PATH'].split(':'))
            system.killpg.assert_called_once()
            process.wait.assert_called_once()

    def test_gnome_starts_its_own_wayland_check_without_a_separate_glx_workload(self):
        runtime, sockets, process = MagicMock(), MagicMock(), MagicMock()
        runtime.lstat.return_value = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=1000)
        system = Mock(environ={'FC_PV_DESKTOP': 'gnome', 'FC_PV_STORAGE_GB': '20',
                               'FC_PV_SELECTION': 'c' * 64 + ':gnome:4:8:20'})
        lib = Mock()
        lib.prctl.side_effect = [1, 0]
        gl = dict(probe, require_guest=Mock(), desktop=Mock(return_value=nullcontext(Mock())), open_display=Mock())
        with patch.dict(scope, RUNTIME=runtime, LIB=PurePosixPath('/usr/lib/wsl'), os=system, socket=sockets,
                        offline=Mock(), serve=Mock()), patch('ctypes.CDLL', return_value=lib), \
                patch('subprocess.check_output', side_effect=AssertionError('Unexpected GLX workload')), \
                patch('subprocess.Popen', return_value=nullcontext(process)) as start:
            desktop['run'](gl, dict(link, configuration=Mock()))
            gl['require_guest'].assert_called_once()
            gl['desktop'].assert_called_once_with(link['VIEWER'], interactive=True)
            self.assertEqual(start.call_args.args[0][-2:], ['/usr/lib/wsl/gnome.py', '--session'])
            self.assertNotIn('DISPLAY', system.environ)
            self.assertEqual(system.environ['GDK_BACKEND'], 'wayland')
            self.assertEqual(system.environ['WAYLAND_DISPLAY'], 'fc-gnome')
            self.assertEqual(system.environ['GALLIUM_DRIVER'], 'd3d12')


class ServerBrokerTest(unittest.TestCase):
    def setUp(self):
        self.root = 'b' * 64
        self.env = {'FC_PV_DESKTOP': 'server', 'FC_PV_STORAGE_GB': '16',
                    'FC_PV_SELECTION': f'{self.root}:server:4:8:16', 'LD_LIBRARY_PATH': '/unwanted'}
        self.system = Mock(environ=self.env)
        self.system.getuid.return_value = self.system.getgid.return_value = 1000
        self.system.geteuid.return_value = self.system.getegid.return_value = 1000
        self.system.getgroups.return_value = []
        runtime, self.sockets = MagicMock(), MagicMock()
        runtime.lstat.return_value = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=1000)
        self.peer, self.terminal = Mock(), MagicMock()
        self.tty = self.terminal.return_value.__enter__.return_value
        self.gl = dict(probe, require_guest=Mock(), desktop=Mock(side_effect=AssertionError('Unexpected Xvnc')))
        self.egl = Mock()
        modules = {'/usr/lib/wsl/server.py': {'check_gpu': self.egl, 'terminal': self.terminal},
                   '/usr/lib/wsl/gl.py': self.gl}
        self.config = (65536, bytes(range(32)))
        self.link = dict(link, configuration=Mock(return_value=self.config), authenticate=Mock(return_value=self.peer))
        self.isolate = Mock()
        self.enterContext(patch.dict(scope, RUNTIME=runtime, os=self.system, socket=self.sockets,
                                     LIB=PurePosixPath('/usr/lib/wsl'), offline=self.isolate,
                                     run_path=modules.__getitem__, check_gpu=Mock(side_effect=AssertionError('X11'))))
        libc = Mock()
        libc.prctl.side_effect = [1, 0]
        self.enterContext(patch('ctypes.CDLL', side_effect={None: libc}.__getitem__))
        self.enterContext(patch('subprocess.Popen', side_effect=AssertionError('Unexpected GUI process')))
        self.check = self.enterContext(patch('subprocess.check_output', side_effect=self.run_check))

    def run_check(self, command, **options):
        self.link['configuration'].assert_called_once_with(private=True)
        self.isolate.assert_called_once_with(self.gl)
        self.link['authenticate'].assert_not_called()
        self.assertEqual(command, ['/usr/bin/python3', '-I', '-S', '-B', '/usr/lib/wsl/desktop.py', '--check'])
        self.assertEqual(options, {'stdin': subprocess.DEVNULL, 'close_fds': True, 'timeout': 35})
        self.assertFalse({'DISPLAY', 'GDK_BACKEND', 'WAYLAND_DISPLAY', 'LD_LIBRARY_PATH'} & self.env.keys())
        self.assertEqual(self.env['GALLIUM_DRIVER'], 'd3d12')
        with redirect_stdout(io.StringIO()) as output:
            desktop['main'](['--check'])
        return output.getvalue().encode('ascii')

    def test_only_the_authenticated_peer_receives_the_exact_proof_then_raw_terminal_bytes(self):
        message, framed = b'\x1b[0mhello\x00\xff', b'\x02\x00\x00\x00ls'
        expected = (b'FCPV6:d3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5:'
                    b'egl-arc:server-pty:storage-16:cores-4:ram-8:root-' + self.root.encode() + b':until-stop\n')
        self.peer.pending.return_value = 0
        self.peer.recv.side_effect = [framed, b'']
        self.peer.send.side_effect = self.tty.send.side_effect = len
        self.tty.recv.return_value = message
        self.terminal.side_effect = lambda: self.link['authenticate'].assert_called_once() or self.terminal.return_value
        poll = Mock(side_effect=[([self.peer, self.tty], [], []), ([], [self.tty, self.peer], []),
                                 ([self.peer], [], [])])
        with patch.dict(link['relay'].__globals__, select=Mock(select=poll)):
            desktop['run'](self.gl, self.link)
        self.egl.assert_called_once_with(self.gl, desktop['COMPUTE'])
        self.sockets.socket.assert_called_once_with(self.sockets.AF_VSOCK, self.sockets.SOCK_STREAM)
        auth = self.link['authenticate'].call_args
        self.assertEqual(auth.args[2], 'FastCompute-GPU-PV-v6')
        self.assertEqual(auth.kwargs, {'config': self.config, 'listener': self.sockets.socket.return_value.__enter__.return_value})
        self.peer.sendall.assert_called_once_with(expected)
        self.peer.send.assert_called_once_with(message)
        self.tty.send.assert_called_once_with(framed)
        self.terminal.return_value.__exit__.assert_called_once()

    def test_bad_server_selection_fails_before_consuming_configuration(self):
        for selection in ('', f'{self.root}:xfce:4:8:16', f'{self.root}:server:4:8:4',
                          f'{self.root}:server:04:8:16', f'{self.root.upper()}:server:4:8:16'):
            self.env['FC_PV_SELECTION'] = selection
            with self.subTest(selection=selection), self.assertRaises(desktop['DesktopFailure']) as failure:
                desktop['run'](self.gl, self.link)
            self.assertEqual(failure.exception.code, desktop['CONFIG_FAILED'])
        self.link['configuration'].assert_not_called()
        self.sockets.socket.assert_not_called()

    def test_bad_compute_result_cannot_reach_authentication_or_the_shell(self):
        self.check.side_effect = [b'wrong\n']
        with self.assertRaises(desktop['DesktopFailure']) as failure:
            desktop['run'](self.gl, self.link)
        self.assertEqual(failure.exception.code, desktop['ARC_FAILED'])
        self.link['authenticate'].assert_not_called()
        self.terminal.assert_not_called()

    def test_no_terminal_or_proof_on_failed_tls(self):
        self.link['authenticate'].side_effect = TimeoutError('No renter')
        with self.assertRaises(desktop['DesktopFailure']) as failure:
            desktop['run'](self.gl, self.link)
        self.assertEqual(failure.exception.code, desktop['AUTH_FAILED'])
        self.terminal.assert_not_called()
        self.peer.sendall.assert_not_called()

    def test_pty_start_failure_is_not_a_successful_lease(self):
        self.terminal.side_effect = OSError('No PTY')
        with self.assertRaises(desktop['DesktopFailure']) as failure:
            desktop['run'](self.gl, self.link)
        self.assertEqual(failure.exception.code, desktop['TERMINAL_FAILED'])
        self.peer.sendall.assert_not_called()

    def test_failed_terminal_relay_closes_the_shell_and_fails_the_receipt(self):
        self.link['relay'] = Mock(return_value=False)
        with self.assertRaises(desktop['DesktopFailure']) as failure:
            desktop['run'](self.gl, self.link)
        self.assertEqual(failure.exception.code, desktop['LINK_FAILED'])
        self.terminal.return_value.__exit__.assert_called_once()


class HandoffTest(unittest.TestCase):
    def setUp(self):
        self.server, self.xfce, self.x = Mock(), Mock(), Mock()
        self.server.poll.return_value = self.xfce.poll.return_value = None
        self.runtime, self.sockets = MagicMock(), MagicMock()
        self.wm, self.ready, self.gnome = Mock(), Mock(), Mock()
        self.runtime.__truediv__.side_effect = {'wm-ready': self.wm, 'terminal-ready': self.ready,
                                                'gnome-ready': self.gnome}.__getitem__
        self.gnome.lstat.return_value = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=1000, st_size=0)
        self.env = {}
        self.ready.lstat.return_value = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=1000, st_size=3)
        self.ready.read_bytes.return_value = b'123'
        self.x.XGetSelectionOwner.return_value = 41
        self.x.XDefaultRootWindow.return_value = 5
        atoms = {b'WM_S0': 10, b'_NET_SUPPORTING_WM_CHECK': 11, b'_NET_ACTIVE_WINDOW': 12}
        self.x.XInternAtom.side_effect = lambda display, name, create: atoms[name]
        self.windows = {11: 42, 12: 123}
        self.x.XGetWindowProperty.side_effect = self.read_window
        self.focused, self.parent = 123, 0
        self.x.XGetInputFocus.side_effect = self.read_focus
        self.x.XQueryTree.side_effect = self.read_tree
        self.local = SimpleNamespace(st_mode=stat.S_IFSOCK | 0o600, st_uid=1000)
        self.viewer = self.sockets.socket.return_value.__enter__.return_value
        self.peer = Mock()
        self.link = dict(link, authenticate=Mock(return_value=self.peer), relay=Mock(return_value=True))
        self.enterContext(patch.dict(scope, RUNTIME=self.runtime, socket=self.sockets, os=Mock(environ=self.env)))
        self.enterContext(patch('os.lstat', return_value=self.local))

    def read_window(self, display, root, atom, offset, length, delete, kind, actual, fmt, count, left, data):
        self.assertEqual((display, root, offset, delete, kind), (7, 5, 0, 0, 33))
        value = self.windows[atom]
        if value:
            words = value if isinstance(value, tuple) else (value,)
            actual._obj.value, fmt._obj.value = 33, 32
            count._obj.value = min(length, len(words))
            left._obj.value = 4 * (len(words) - count._obj.value)
            self.value = (probe['XID'] * count._obj.value)(*words[:length])
            c.cast(data, c.POINTER(c.c_void_p))[0] = c.addressof(self.value)
        return 0

    def read_focus(self, display, focused, revert):
        focused._obj.value = self.focused
        return 1

    def read_tree(self, display, child, root, parent, children, count):
        self.assertEqual(child, self.focused)
        root._obj.value, parent._obj.value = 5, self.parent
        return 1

    def serve(self):
        with ExitStack() as stack:
            desktop['serve'](stack, probe, self.link, self.server, 7, self.x, self.xfce,
                             time.monotonic(), (65536, bytes(range(32))), Mock())

    def test_wm_selection_alone_does_not_release_terminal_or_hand_off_a_blank_screen(self):
        self.windows = {11: 0, 12: 42}
        self.viewer.recv.return_value = b'RFB 003.008\n'

        def next_frame(_):
            self.link['authenticate'].assert_not_called()
            if not self.windows[11]:
                self.wm.touch.assert_not_called()
                self.windows[11] = 42
            else:
                self.wm.touch.assert_called_once()
                self.assertEqual(self.windows[12], 42)
                self.windows[12] = 123

        with patch('time.sleep', side_effect=next_frame) as wait:
            self.serve()
        self.assertEqual(wait.call_count, 2)
        self.wm.touch.assert_called_once_with(mode=0o600, exist_ok=False)
        self.link['authenticate'].assert_called_once()
        self.assertEqual(self.x.XFree.call_count, 4)

    def test_xfwm_active_terminal_with_zero_padding_and_a_focused_gtk_child(self):
        self.windows[12] = (123, 0)
        self.focused, self.parent = 124, 123
        self.viewer.recv.return_value = b'RFB 003.008\n'
        with patch('time.sleep', side_effect=AssertionError('The terminal already has focus')):
            self.serve()
        self.link['authenticate'].assert_called_once()

    def test_another_client_extra_words_or_unrelated_focus_prevents_handoff(self):
        for active, focus, parent in [((123, 456), 123, 0), ((123, 0, 0), 123, 0), (456, 123, 0),
                                      (123, 0, 0), (123, 124, 456)]:
            self.windows[12] = active
            self.focused, self.parent = focus, parent
            with self.subTest(active=active, focus=focus), patch('time.monotonic', side_effect=[0, 1, 36]), \
                    patch('time.sleep'):
                with self.assertRaises(desktop['DesktopFailure']) as failure:
                    self.serve()
                self.assertEqual(failure.exception.code, desktop['TERMINAL_FAILED'])
        self.link['authenticate'].assert_not_called()
        self.peer.sendall.assert_not_called()

    def test_missing_manager_or_inactive_terminal_times_out_without_publishing(self):
        for prop, value, stage in ((11, 0, 'XFCE_FAILED'), (11, (42, 0), 'XFCE_FAILED'), (12, 0, 'TERMINAL_FAILED')):
            self.windows = {11: 42, 12: 123}
            self.windows[prop] = value
            with self.subTest(stage=stage, value=value), patch('time.monotonic', side_effect=[0, 1, 36]), patch('time.sleep'):
                with self.assertRaises(RuntimeError) as failure:
                    self.serve()
                self.assertEqual(failure.exception.code, desktop[stage])
        self.link['authenticate'].assert_not_called()
        self.peer.sendall.assert_not_called()

    def test_invalid_terminal_window_or_dead_display_is_not_ready(self):
        for bad in (b'000', b'1\n2', b'1.2'):
            self.ready.read_bytes.return_value = bad
            with self.subTest(bad=bad), self.assertRaisesRegex(RuntimeError, 'readiness') as failure:
                self.serve()
            self.assertEqual(failure.exception.code, desktop['TERMINAL_FAILED'])
        self.server.poll.return_value = 1
        with self.assertRaises(RuntimeError) as failure:
            self.serve()
        self.assertEqual(failure.exception.code, desktop['DISPLAY_FAILED'])
        self.link['authenticate'].assert_not_called()

    def test_authenticated_proof_precedes_an_unmodified_fragmented_rfb_stream(self):
        stream = io.BytesIO(b'RFB 003.008\n\x01\x00\xfe')
        self.viewer.recv.side_effect = lambda n: stream.read(min(n, 5))
        self.serve()
        self.assertEqual(self.link['authenticate'].call_args.args[2], 'FastCompute-GPU-PV-v6')
        sent = b''.join(call.args[0] for call in self.peer.sendall.call_args_list)
        self.assertEqual(sent, proof + b'RFB 003.008\n')
        self.assertEqual(stream.read(), b'\x01\x00\xfe')
        self.assertEqual(self.link['relay'].call_args.args[:2], (self.peer, self.viewer))
        self.assertIsNone(self.link['relay'].call_args.kwargs['deadline'])

    def test_selected_desktop_root_and_resources_must_match_the_authenticated_proof(self):
        self.viewer.recv.return_value = b'RFB 003.008\n'
        for name, size, renderer in [('gnome', '64', b'wayland-arc:gnome'), ('xfce', '4', b'glxinfo-arc:xfce')]:
            root = ('c' if name == 'gnome' else 'b') * 64
            self.env.update(FC_PV_DESKTOP=name, FC_PV_STORAGE_GB=size, FC_PV_SELECTION=f'{root}:{name}:4:8:{size}')
            self.peer.sendall.reset_mock()
            self.serve()
            expected = proof.replace(b'glxinfo-arc:xfce', renderer).replace(
                b':until-stop', f':storage-{size}:cores-4:ram-8:root-{root}:until-stop'.encode('ascii'))
            self.assertEqual([call.args[0] for call in self.peer.sendall.call_args_list],
                             [expected, b'RFB 003.008\n'])
            if name == 'gnome':
                self.x.XGetSelectionOwner.assert_not_called()
                self.gnome.lstat.assert_called_once()
        self.wm.touch.assert_called_once()

    def test_partial_or_invalid_selection_cannot_downgrade_to_legacy_xfce(self):
        root = 'b' * 64
        for name, size in [(None, '4'), ('gnome', None), ('xfce', '3'), ('gnome', '65'),
                           ('GNOME', '10'), ('xfce', '04'), ('terminal', '10')]:
            self.env.update(FC_PV_DESKTOP=name, FC_PV_STORAGE_GB=size, FC_PV_SELECTION=f'{root}:{name}:4:8:{size}')
            with self.subTest(name=name, size=size), self.assertRaisesRegex(RuntimeError, 'desktop or storage'):
                self.serve()
        self.env.update(FC_PV_DESKTOP='xfce', FC_PV_STORAGE_GB='4')
        for selection in ['', 'bad:xfce:4:8:4', f'{root}:gnome:4:8:4', f'{root}:xfce:4:8:5',
                          f'{root}:xfce:1:8:4', f'{root}:xfce:65:8:4', f'{root}:xfce:4:257:4', f'{root}:xfce:4:8:4\n']:
            self.env['FC_PV_SELECTION'] = selection
            with self.subTest(selection=selection), self.assertRaisesRegex(desktop['DesktopFailure'], 'selection') as failure:
                self.serve()
            self.assertEqual(failure.exception.code, desktop['CONFIG_FAILED'])
        self.link['authenticate'].assert_not_called()

    def test_gnome_must_be_live_and_signal_readiness_before_the_viewer_connects(self):
        self.env.update(FC_PV_DESKTOP='gnome', FC_PV_STORAGE_GB='20', FC_PV_SELECTION='c' * 64 + ':gnome:4:8:20')
        for code, expected in [(21, 'ARC_FAILED'), (1, 'GNOME_FAILED'), (27, 'GNOME_FAILED'), (36, 'GNOME_FAILED'),
                               (41, 'GNOME_SETUP_FAILED'), (42, 'PIPEWIRE_FAILED'), (43, 'GNOME_SHELL_FAILED'),
                               (44, 'GNOME_CAPTURE_FAILED'), (45, 'GNOME_APP_FAILED'), (46, 'GNOME_VIEWER_FAILED'),
                               (47, 'GNOME_INPUT_FAILED')]:
            self.xfce.poll.return_value = code
            with self.assertRaises(desktop['DesktopFailure']) as failure:
                self.serve()
            self.assertEqual(failure.exception.code, desktop[expected])
        self.xfce.poll.return_value = None
        self.gnome.lstat.return_value.st_uid = 0
        with self.assertRaisesRegex(desktop['DesktopFailure'], 'readiness'):
            self.serve()
        self.gnome.exists.return_value = False
        with patch('time.monotonic', side_effect=[0, 1, 76]), patch('time.sleep'), \
                self.assertRaisesRegex(desktop['DesktopFailure'], 'interactive GNOME') as failure:
            self.serve()
        self.assertEqual(failure.exception.code, desktop['GNOME_FAILED'])
        self.link['authenticate'].assert_not_called()
        self.peer.sendall.assert_not_called()

    def test_private_connection_failure_is_distinct_from_a_dropped_gnome_monitor(self):
        self.env.update(FC_PV_DESKTOP='gnome', FC_PV_STORAGE_GB='20', FC_PV_SELECTION='c' * 64 + ':gnome:4:8:20')
        self.link['authenticate'].side_effect = TimeoutError('No viewer')
        with self.assertRaises(desktop['DesktopFailure']) as failure:
            self.serve()
        self.assertEqual(failure.exception.code, desktop['AUTH_FAILED'])
        self.peer.sendall.assert_not_called()
        self.link['authenticate'].side_effect = None
        self.viewer.recv.return_value = b'RFB 003.008\n'
        self.xfce.poll.side_effect = [None, None, desktop['GNOME_CAPTURE_FAILED']]
        with self.assertRaises(desktop['DesktopFailure']) as failure:
            self.serve()
        self.assertEqual(failure.exception.code, desktop['GNOME_CAPTURE_FAILED'])

    def test_unready_or_exposed_desktop_is_not_advertised(self):
        self.xfce.poll.return_value = desktop['GLX_FAILED']
        with self.assertRaises(desktop['DesktopFailure']) as failure:
            self.serve()
        self.assertEqual(failure.exception.code, desktop['GLX_FAILED'])
        self.xfce.poll.return_value = 1
        with self.assertRaisesRegex(RuntimeError, 'XFCE') as failure:
            self.serve()
        self.assertEqual(failure.exception.code, desktop['XFCE_FAILED'])
        self.xfce.poll.return_value = desktop['TERMINAL_FAILED']
        with self.assertRaisesRegex(RuntimeError, 'terminal') as failure:
            self.serve()
        self.assertEqual(failure.exception.code, desktop['TERMINAL_FAILED'])
        self.xfce.poll.return_value = None
        self.local.st_mode |= 0o004
        with self.assertRaisesRegex(RuntimeError, 'socket'):
            self.serve()
        self.link['authenticate'].assert_not_called()
        self.peer.sendall.assert_not_called()

    def test_no_receipt_for_a_bad_greeting_or_failed_relay(self):
        self.viewer.recv.side_effect = [b'RFB 003.', b'', b'RFB 003.007\n', b'RFB 003.008\n']
        for _ in range(2):
            with self.assertRaisesRegex(desktop['DesktopFailure'], 'Xvnc') as failure:
                self.serve()
            self.assertEqual(failure.exception.code, desktop['DISPLAY_FAILED'])
        self.peer.sendall.assert_not_called()
        self.link['relay'].return_value = False
        with self.assertRaisesRegex(RuntimeError, 'relay') as failure:
            self.serve()
        self.assertEqual(failure.exception.code, desktop['LINK_FAILED'])


if __name__ == '__main__':
    unittest.main()

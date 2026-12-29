"""Offline EGL, PTY and relay fixtures. No GPU, shell, sockets or VM."""
from contextlib import redirect_stdout
import ctypes as c
import errno
import io
from pathlib import Path
import runpy
import struct
import unittest
from unittest.mock import MagicMock, Mock, call, patch

from gpu_pv_gl_test import link, probe


server = runpy.run_path(str(Path(__file__).parents[1] / 'scripts' / 'gpu-pv-server.py'))
scope = server['check_gpu'].__globals__


class HeadlessTest(unittest.TestCase):
    def setUp(self):
        self.egl, self.lib = Mock(), Mock()
        libraries = {'libEGL.so.1': self.egl, 'libGL.so.1': self.lib}
        self.enterContext(patch('ctypes.CDLL', side_effect=libraries.__getitem__))
        self.maps = self.enterContext(patch.object(Path, 'read_text',
                                                   return_value='/libd3d12core.so\n/libigd12um64xeh.so'))
        self.egl.eglGetPlatformDisplay.return_value = 7
        self.egl.eglCreateContext.return_value = 9

        def choose(display, attrs, config, limit, count):
            config._obj.value, count._obj.value = 8, 1
            return 1

        self.egl.eglChooseConfig.side_effect = choose
        self.lib.glGetString.return_value = probe['ARC_RENDERER']
        self.lib.glGetError.return_value = 0
        self.lib.glGetShaderiv.side_effect = self.lib.glGetProgramiv.side_effect = (
            lambda handle, attr, ok: setattr(ok._obj, 'value', 1))
        self.values = (c.c_uint * 65536)(*(i * i for i in range(65536)))
        self.expected = probe['verify_squares'](self.values)

        def readback(target, offset, size, result):
            self.assertEqual(size, c.sizeof(self.values))
            result[:] = self.values

        self.lib.glGetBufferSubData.side_effect = readback

    def test_surfaceless_core_context_runs_shared_compute_silently(self):
        with redirect_stdout(io.StringIO()) as output:
            server['check_gpu'](probe, self.expected)
        self.assertEqual(output.getvalue(), '')
        self.egl.eglGetPlatformDisplay.assert_called_once_with(0x31dd, None, None)
        self.egl.eglBindAPI.assert_called_once_with(0x30a2)
        self.assertEqual(list(self.egl.eglCreateContext.call_args.args[-1]),
                         [0x3098, 4, 0x30fb, 3, 0x30fd, 1, 0x3038])
        self.egl.eglMakeCurrent.assert_has_calls([call(7, None, None, 9), call(7, None, None, None)])
        self.lib.glDispatchCompute.assert_called_once_with(1024, 1, 1)
        self.assertEqual(self.egl.mock_calls[-4:], [call.eglMakeCurrent(7, None, None, None),
                                                  call.eglDestroyContext(7, 9), call.eglTerminate(7),
                                                  call.eglReleaseThread()])

    def test_no_software_missing_driver_wrong_digest_or_partial_readback(self):
        self.lib.glGetString.return_value = b'llvmpipe'
        with self.assertRaisesRegex(RuntimeError, 'D3D12 Arc'):
            server['check_gpu'](probe, self.expected)
        self.lib.glGetString.return_value = probe['ARC_RENDERER']
        self.maps.return_value = '/libd3d12core.so'
        with self.assertRaisesRegex(RuntimeError, 'user driver'):
            server['check_gpu'](probe, self.expected)
        self.lib.glDispatchCompute.assert_not_called()
        self.maps.return_value += '\n/libigd12um64xeh.so'
        with self.assertRaisesRegex(RuntimeError, 'GPU result'):
            server['check_gpu'](probe, 'wrong digest')
        self.values[-1] ^= 1
        with self.assertRaisesRegex(RuntimeError, 'GPU readback'):
            server['check_gpu'](probe, self.expected)
        self.assertEqual(self.egl.eglDestroyContext.call_count, 4)
        self.assertEqual(self.egl.eglTerminate.call_count, 4)

    def test_failed_setup_releases_only_acquired_resources(self):
        for stage in ('eglMakeCurrent', 'eglCreateContext', 'eglInitialize'):
            getattr(self.egl, stage).return_value = 0
            with self.subTest(stage=stage), self.assertRaises(RuntimeError):
                server['check_gpu'](probe, self.expected)
        self.lib.glGetString.assert_not_called()
        self.egl.eglDestroyContext.assert_called_once_with(7, 9)
        self.assertEqual(self.egl.eglTerminate.call_count, 2)
        self.assertEqual(self.egl.eglReleaseThread.call_count, 3)


def frame(data):
    return struct.pack('<I', len(data)) + data


class TerminalTest(unittest.TestCase):
    def setUp(self):
        env = dict(probe['ARC_ENV'], HOME='/home/fc', PATH='/usr/local/bin:/usr/bin:/bin',
                   FC_PV_DESKTOP='server', PROMPT_COMMAND='unused', BASH_ENV='unused')
        self.os = Mock(environ=env, WNOHANG=1, O_RDWR=2, POSIX_SPAWN_CLOSEFROM=3,
                       POSIX_SPAWN_OPEN=0, POSIX_SPAWN_DUP2=2)
        self.os.openpty.return_value = 7, 8
        self.os.ttyname.return_value = '/dev/pts/1'
        self.os.posix_spawn.return_value = 42
        self.os.waitpid.return_value = 42, 0
        self.os.write.side_effect = lambda fd, data: len(data)
        self.resize, self.sockets = Mock(), Mock(AF_UNIX=1)
        self.enterContext(patch.dict(scope, os=self.os, _resize=self.resize, time=Mock(), socket=self.sockets,
                                     signal=Mock(SIGHUP=1, SIGKILL=9, SIGPIPE=13)))

    def feed(self, term, *chunks):
        for chunk in chunks:
            while chunk:
                sent = term.send(chunk)
                self.assertTrue(0 < sent <= len(chunk))
                chunk = chunk[sent:]

    def test_private_controlling_terminal_and_raw_output(self):
        with server['terminal']() as term:
            self.os.close.assert_called_once_with(8)
            self.resize.assert_called_once_with(8, 100, 30)
            self.assertIn(b'arc-check', self.os.write.call_args.args[1])
            executable, args, env = self.os.posix_spawn.call_args.args
            self.assertEqual(executable, '/usr/bin/bash')
            self.assertEqual(args, [executable, '--noprofile', '--norc', '-i'])
            self.assertEqual((env['HOME'], env['TERM'], env['HISTFILE']), ('/home/fc', 'xterm-256color', '/dev/null'))
            self.assertEqual((env['GALLIUM_DRIVER'], env['FC_PV_DESKTOP']), ('d3d12', 'server'))
            self.assertFalse({'BASH_ENV', 'PROMPT_COMMAND'} & env.keys())
            options = self.os.posix_spawn.call_args.kwargs
            self.assertTrue(options['setsid'])
            self.assertEqual(options['file_actions'], [(3, 3), (0, 0, '/dev/pts/1', 2, 0), (2, 0, 1), (2, 0, 2)])
            term.setblocking(False)
            self.os.set_blocking.assert_called_once_with(7, False)
            self.os.read.return_value = b'\x1b[0m\xff\x00'
            self.assertEqual(term.recv(32), self.os.read.return_value)
            self.os.read.assert_called_once_with(7, 32)
        self.os.close.assert_called_with(7)
        self.os.killpg.assert_not_called()

    def test_split_and_coalesced_binary_input_and_resize(self):
        payload = bytes(range(256)) * 64
        data = frame(payload) + struct.pack('<IHH', 0, 1000, 500) + frame(b'\x03')
        with server['terminal']() as term:
            self.feed(term, data[:1], data[1:3], data[3:17], data[17:-8], data[-8:])
        self.assertEqual(self.os.write.call_args_list[1:], [call(7, payload), call(7, b'\x03')])
        self.resize.assert_called_with(7, 1000, 500)

    def test_backpressure_drains_old_fragment_then_new_bytes_without_replay(self):
        accepted = bytearray()
        limits = iter((2, 0, 4, 1, 3))

        def write(fd, data):
            count = next(limits)
            if not count:
                raise BlockingIOError
            accepted.extend(data[:count])
            return count

        data = frame(b'0123456789')
        with server['terminal']() as term:
            self.feed(term, data[:9])
            self.os.write.side_effect = write
            request = data[9:]
            for _ in range(5):
                request = link['send'](term, request)
            self.assertEqual(request, b'')
        self.assertEqual(accepted, b'0123456789')

    def test_invalid_and_truncated_frames_do_not_reach_the_shell(self):
        invalid = [struct.pack('<I', 16385), b'\xff' * 4, b'\x02', frame(b'abc')[:-1], bytes(7)]
        invalid += [struct.pack('<IHH', 0, x, y) for x, y in ((0, 1), (1, 0), (1001, 1), (1, 501))]
        for data in invalid:
            with self.subTest(data=data), self.assertRaises(RuntimeError), server['terminal']() as term:
                self.feed(term, data)
        self.assertTrue(all(args[0] == 8 for args, kw in self.os.write.call_args_list))
        self.assertTrue(all(args[0] == 8 for args, kw in self.resize.call_args_list))

    def test_shell_hangup_sends_notice_and_waits_for_actual_peer_disconnect(self):
        idle, hold, peer = MagicMock(), MagicMock(), Mock()
        idle.__enter__.return_value, idle.fileno.return_value = idle, 30
        self.sockets.socketpair.return_value = idle, hold
        idle.recv.side_effect = lambda size: hold.sendall.call_args.args[0][:size]
        self.os.read.side_effect = OSError(errno.EIO, 'PTY hangup')
        peer.pending.return_value, peer.send.side_effect = 0, len
        peer.recv.side_effect = [frame(b'ignored'), b'']

        def poll(reads, writes, errors, timeout):
            if writes:
                return [], writes, []
            return [term if term.fileno() == 7 else peer], [], []

        with server['terminal']() as term, patch.dict(link['relay'].__globals__, select=Mock(select=poll)):
            self.assertTrue(link['relay'](peer, term, lambda: False, deadline=None))
            self.assertEqual(term.fileno(), 30)
        self.assertIn(b'Stop', peer.send.call_args.args[0])
        self.assertEqual(peer.recv.call_count, 2)
        self.assertEqual(self.os.write.call_count, 1)
        self.os.killpg.assert_not_called()
        idle.__exit__.assert_called_once()
        hold.__exit__.assert_called_once()

    def test_start_and_relay_errors_close_fds_and_reap_only_our_group(self):
        self.os.posix_spawn.side_effect = FileNotFoundError
        with self.assertRaises(FileNotFoundError), server['terminal']():
            self.fail('Failed launch must not yield')
        self.assertEqual(self.os.close.call_args_list, [call(8), call(7)])
        self.os.killpg.assert_not_called()
        self.os.posix_spawn.side_effect = None
        self.os.waitpid.side_effect = lambda pid, flags: (0 if flags else pid, 0)
        with self.assertRaisesRegex(RuntimeError, 'relay failed'), server['terminal']():
            raise RuntimeError('relay failed')
        self.assertEqual(self.os.killpg.call_args_list, [call(42, 1), call(42, 9)])
        self.os.waitpid.assert_called_with(42, 0)
        self.os.close.assert_called_with(7)


if __name__ == '__main__':
    unittest.main()

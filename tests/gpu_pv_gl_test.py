"""Synthetic readbacks and local socket pairs only. No GPU, VSOCK or VM."""
import ctypes as c
import hashlib
import io
from pathlib import Path
import runpy
import socket
import ssl
import stat
import struct
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch


probe = runpy.run_path(str(Path(__file__).parents[1] / 'scripts' / 'gpu-pv-gl.py'))
trial = runpy.run_path(str(Path(__file__).parents[1] / 'scripts' / 'gpu-pv-play.py'))
link = runpy.run_path(str(Path(__file__).parents[1] / 'scripts' / 'gpu-pv-link.py'))
width, height = probe['WIDTH'], probe['HEIGHT']


def image(center):
    data = bytearray()
    for y in range(height):
        for x in range(width):
            inside = (x + 0.5 - center) ** 2 + (y + 0.5 - height / 2) ** 2 < 36 ** 2
            data.extend(b'\x13\xb0\xd0\0' if inside else b'\x0c\x14\x2a\0')
    return data


def board(state):
    frame = bytearray(width * height * 4)

    def mark(x, y, rgb):
        i = (width * y + x) * 4
        frame[i:i + 3] = rgb

    x, y, score, won = state[-4:]
    mark(32 + x * 32, 51 + y * 32, (99, 255, 148) if won else (23, 242, 227))
    for i, tile in enumerate(state[:-4]):
        if tile == 2:
            mark(32 + i % 9 * 32, 51 + i // 9 * 32, (255, 173, 31))
    for i in range(score):
        mark(27 + 26 * i, 15, (255, 173, 31))
    return frame


class WorkloadTest(unittest.TestCase):
    def test_complete_gpu_readback_and_wrong_last_value(self):
        values = (c.c_uint32 * 65536)(*(i * i for i in range(65536)))
        self.assertEqual(probe['verify_squares'](values),
                         'd3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5')
        values[-1] ^= 1
        for bad in (values, values[:-1], []):
            with self.assertRaisesRegex(RuntimeError, 'Wrong GPU readback'):
                probe['verify_squares'](bad)

    def test_renderer_must_be_accelerated_arc_with_loaded_user_driver(self):
        gl = Mock()
        query_type = c.CFUNCTYPE(c.c_int, c.c_int, c.c_void_p)

        @query_type
        def query(attr, result):
            c.c_uint.from_address(result).value = accelerated
            return int(attr == 0x8186)

        gl.glXGetProcAddressARB.return_value = c.cast(query, c.c_void_p).value
        arc = b'D3D12 (Intel(R) Arc(TM) Graphics)'
        with patch.object(Path, 'read_text', return_value='/libd3d12core.so\n/libigd12um64xeh.so') as maps:
            gl.glGetString.return_value = arc
            accelerated = 1
            probe['check_renderer'](gl)
            for name, accelerated in ((arc, 0), (b'llvmpipe', 1), (b'D3D12 (Microsoft Basic Render Driver)', 1),
                                      (b'Venus (Intel(R) Arc(TM) Graphics)', 1)):
                gl.glGetString.return_value = name
                with self.assertRaises(RuntimeError):
                    probe['check_renderer'](gl)
            gl.glGetString.return_value = arc
            maps.return_value = '/libd3d12core.so'
            with self.assertRaisesRegex(RuntimeError, 'user driver'):
                probe['check_renderer'](gl)

    def test_visible_positions_from_split_vnc_rectangles_not_a_frozen_or_blank_screen(self):
        for center in (64, 160, 256):
            data = image(center)
            reply = bytearray(struct.pack('!BxH', 0, 2))
            for y in (height // 2, 0):
                reply.extend(struct.pack('!HHHHi', 0, y, width, height // 2, 0))
                reply.extend(data[y * width * 4:(y + height // 2) * width * 4])
            pixels = probe['frame'](Mock(), io.BytesIO(reply))
            probe['verify_frame'](pixels, center)
        for bad in (pixels, bytes(len(pixels)), pixels[:-1]):
            with self.assertRaises(RuntimeError):
                probe['verify_frame'](bad, 64)

    def test_viewer_rejects_wrong_screen_and_invalid_or_truncated_rectangles(self):
        reply = b'RFB 003.008\n\x01\x01' + bytes(4) + struct.pack('!HH16xI', width, height + 1, 0)
        with self.assertRaisesRegex(RuntimeError, 'Wrong VNC display'):
            probe['viewer'](Mock(), io.BytesIO(reply))
        for offset, encoding in ((1, 0), (0, 1), (0, 0)):
            reply = struct.pack('!BxHHHHHi', 0, 1, offset, 0, width, height, encoding)
            with self.assertRaises(RuntimeError):
                probe['frame'](Mock(), io.BytesIO(reply))

    def test_viewer_rejects_partial_updates_and_overlapping_rectangles(self):
        half = struct.pack('!HHHHi', 0, 0, width, height // 2, 0) + bytes(width * height * 2)
        for n, problem in ((1, 'Incomplete'), (2, 'Overlapping')):
            reply = struct.pack('!BxH', 0, n) + half * n
            with self.assertRaisesRegex(RuntimeError, problem):
                probe['frame'](Mock(), io.BytesIO(reply))

    def test_screen_must_match_bottom_up_gpu_pixels_except_for_padding(self):
        top = b'\x12\x34\x56\0' * width
        rest = bytes(width * (height - 1) * 4)
        screen = top + rest
        back = bytearray(rest + top)
        back[3::4] = b'\xff' * (width * height)
        self.assertTrue(probe['matches_backbuffer'](screen, back))
        self.assertFalse(probe['matches_backbuffer'](screen, screen))
        back[1] = 1
        self.assertFalse(probe['matches_backbuffer'](screen, back))
        with self.assertRaises(RuntimeError):
            probe['matches_backbuffer'](screen, back[:-1])

    def test_keyboard_requires_both_matching_x11_events_from_the_selected_window(self):
        x, sock = Mock(), Mock()
        press = probe['keyboard'](x, 17, 23, sock)
        x.XSetInputFocus.assert_called_once_with(17, 23, 2, 0)

        def event(display, window, mask, buffer):
            self.assertEqual((display, window, mask), (17, 23, 3))
            buffer[0] = next(events)
            return True

        x.XCheckWindowEvent.side_effect = event
        events = iter((2, 3))
        x.XLookupKeysym.return_value = ord('w')
        self.assertEqual(press('w'), 'w')
        sock.sendall.assert_called_once_with(bytes.fromhex('0401000000000077 0400000000000077'))
        events = iter((2, 2))
        with self.assertRaisesRegex(RuntimeError, 'transition'):
            press('w')
        events = iter((2, 3))
        with self.assertRaisesRegex(RuntimeError, 'Wrong X11 key'):
            press('s')


class GameTest(unittest.TestCase):
    def test_walls_gate_and_pickups(self):
        game = trial['Circuit']()
        for key in 'ads':
            game.move(key)
            self.assertEqual((game.x, game.y), (0, 4))
        for key in 'wwwwddadddssddwwdd':
            game.move(key)
        self.assertEqual((game.x, game.y, game.score, game.won), (7, 0, 2, False))

    def test_game_requires_delivered_keys_and_visible_progress(self):
        states = []

        def draw(state):
            states.append(tuple(state[-4:]))
            return board(state)

        keys = Mock(side_effect=lambda key: key)
        first, middle, last = trial['play'](keys, draw)
        self.assertEqual(keys.call_count, 21)
        self.assertEqual(len(states), 22)
        self.assertEqual(states[:2], [(0, 4, 0, 0)] * 2)
        self.assertEqual([state for i, state in enumerate(states) if i and state[2] != states[i-1][2]],
                         [(2, 0, 1, 0), (4, 4, 2, 0), (5, 2, 3, 0)])
        self.assertEqual(states[-1], (8, 0, 3, 1))
        self.assertNotEqual(first, middle)
        self.assertNotEqual(middle, last)
        with self.assertRaisesRegex(RuntimeError, 'Input'):
            trial['play'](lambda key: 's', board)
        for frame in (first, first[:-1], bytes(len(first))):
            with self.assertRaises(RuntimeError):
                trial['play'](lambda key: key, lambda state: frame)
        i = (15 * width + 27) * 4
        first[i:i + 3] = bytes((255, 173, 31))
        with self.assertRaisesRegex(RuntimeError, 'score'):
            trial['verify_board'](trial['Circuit'](), first)

    def test_planet_needs_a_lit_face_shadow_and_textured_sea(self):
        def scene(light=True, shadow=True, sea=True):
            frame = bytearray(b'\x78' * (width * height * 4))
            if light:
                for y in range(30, 76):
                    start = (width * y + 150) * 4
                    frame[start:start + 32 * 4] = b'\xff\xcc\x99\0' * 32
            if shadow:
                for y in range(41, 84):
                    start = (width * y + 200) * 4
                    frame[start:start + 21 * 4] = bytes(21 * 4)
            if sea:
                for i in range(512):
                    struct.pack_into('<I', frame, width * 144 * 4 + 4 * i, i)
            return frame

        trial['verify_scene'](scene())
        for bad in (scene(light=False), scene(shadow=False), scene(sea=False), scene()[:-1]):
            with self.assertRaises(RuntimeError):
                trial['verify_scene'](bad)

    def test_picture_has_four_top_down_bgrx_quadrants_and_a_digest_of_exact_bytes(self):
        shots = [bytes((i, 40, 100, 0)) * (width * height) for i in range(4)]
        sheet, digest = trial['contact_sheet'](shots)
        self.assertEqual(len(sheet), 1024000)
        self.assertEqual(digest, hashlib.sha256(sheet).hexdigest())
        for i, (x, y) in enumerate(((0, 0), (320, 0), (0, 200), (320, 200))):
            offset = (640 * y + x) * 4
            self.assertEqual(sheet[offset:offset + 4], bytes((100, 40, i, 255)))
        for invalid in (shots[:3], shots + shots, [*shots[:3], shots[3][:-1]]):
            with self.assertRaises(RuntimeError):
                trial['contact_sheet'](invalid)


class LinkTest(unittest.TestCase):
    path = '/run/fc-pv/viewer'
    identity = 'FastCompute-GPU-PV-v5'
    key = bytes(range(32))

    def record(self, data):
        self.os.fdopen.return_value = io.BytesIO(data)
        self.os.fstat.return_value = SimpleNamespace(st_mode=stat.S_IFREG, st_size=len(data))

    def setUp(self):
        self.os = Mock()
        self.os.getuid.return_value = self.os.geteuid.return_value = 1000
        self.ready = SimpleNamespace(st_mode=stat.S_IFREG, st_size=0, st_uid=1000, st_mtime=time.time())
        self.os.lstat.side_effect = {'/run/fc-pv/ready': self.ready,
                                     self.path: SimpleNamespace(st_mode=stat.S_IFSOCK, st_uid=1000)}.__getitem__
        self.record(struct.pack('<I32s', 123456789, self.key))
        self.sockets = Mock(AF_VSOCK=40, VMADDR_CID_ANY=0xffffffff, VMADDR_CID_HOST=2,
                            AF_UNIX=1, SOCK_STREAM=1)
        self.namespace = link['configuration'].__globals__
        self.enterContext(patch.dict(self.namespace, os=self.os, socket=self.sockets))
        self.closed = threading.Event()
        self.marker = self.enterContext(patch.object(Path, 'touch', autospec=True,
                                                     side_effect=lambda *a, **kw: self.closed.set()))

    def test_config_requires_one_plain_record_with_high_port_and_nonzero_key(self):
        for port in (65536, 2147483647):
            self.record(struct.pack('<I32s', port, self.key))
            self.assertEqual(link['configuration'](), (port, self.key))
            self.assertTrue(self.os.fdopen.return_value.closed)
        record = struct.pack('<I32s', 65536, self.key)
        for invalid in (record[:-1], record + b'\0', struct.pack('<I32s', 65535, self.key),
                        struct.pack('<I32s', 2147483648, self.key), record[:4] + bytes(32)):
            self.record(invalid)
            with self.assertRaises(RuntimeError):
                link['configuration']()
        self.record(record)
        self.os.fstat.return_value.st_mode = stat.S_IFIFO
        with self.assertRaises(RuntimeError):
            link['configuration']()

    def connect_fixture(self):
        self.host, tls_socket = socket.socketpair()
        self.xvnc, local = socket.socketpair()
        for sock in (self.host, tls_socket, self.xvnc, local):
            self.addCleanup(sock.close)
            sock.settimeout(2)
        self.secure = Mock(wraps=tls_socket)
        self.secure.pending = Mock(return_value=0)
        self.secure.version = Mock(return_value='TLSv1.2')
        self.secure.cipher = Mock(return_value=('ECDHE-PSK-CHACHA20-POLY1305', 'TLSv1.2', 256))
        self.secure.send.side_effect = lambda data: tls_socket.send(data[:1024])
        self.viewer = Mock(wraps=local)
        self.viewer.connect = Mock()
        self.listener, self.wire = Mock(), Mock()
        self.listener.accept.return_value = self.wire, (2, 1234)
        self.sockets.socket.side_effect = [self.listener, self.viewer]
        self.context = Mock(options=0)
        self.enterContext(patch.object(ssl, 'SSLContext', return_value=self.context))

        def authenticate(wire, *, server_side, suppress_ragged_eofs):
            self.assertIs(wire, self.wire)
            self.assertTrue(server_side)
            self.assertFalse(suppress_ragged_eofs)
            self.viewer.connect.assert_not_called()
            callback = self.context.set_psk_server_callback.call_args.args[0]
            if callback(self.identity) != self.key:
                raise ssl.SSLError('PSK not accepted')
            return self.secure

        self.context.wrap_socket.side_effect = authenticate

    def test_authenticated_raw_rfb_duplex_partial_writes_and_disconnect_in_context(self):
        self.connect_fixture()
        with link['renter'](self.path):
            self.os.fdopen.assert_called_once_with(4, 'rb')
            self.assertEqual(self.sockets.socket.call_args_list, [call(40, 1), call(1, 1)])
            self.listener.bind.assert_called_once_with((0xffffffff, 123456789))
            self.listener.accept.assert_called_once()
            self.listener.close.assert_called_once()
            self.assertTrue(0 < self.listener.settimeout.call_args.args[0] <= 50)
            self.context.set_ciphers.assert_called_once_with('ECDHE-PSK-CHACHA20-POLY1305')
            self.assertEqual(self.context.minimum_version, ssl.TLSVersion.TLSv1_2)
            self.assertEqual(self.context.maximum_version, ssl.TLSVersion.TLSv1_2)
            self.viewer.connect.assert_called_once_with(self.path)
            frame, request = bytes(range(256)) * 150, b'RFB 003.008\n' + bytes(17000)
            self.xvnc.sendall(frame)
            self.host.sendall(request)
            with self.xvnc.makefile('rb') as rx, self.host.makefile('rb') as tx:
                self.assertEqual(rx.read(len(request)), request)
                self.assertEqual(tx.read(len(frame)), frame)
            self.marker.assert_not_called()
            self.host.shutdown(socket.SHUT_WR)
            self.assertTrue(self.closed.wait(2))
            self.marker.assert_called_once_with(Path('/run/fc-pv/closed'), mode=0o600, exist_ok=False)

    def test_wrong_user_or_path_never_opens_a_listener(self):
        with self.assertRaises(RuntimeError), link['renter'](self.path + '.other'):
            self.fail()
        self.os.geteuid.return_value = 0
        with self.assertRaises(RuntimeError), link['renter'](self.path):
            self.fail()
        self.sockets.socket.assert_not_called()

    def test_wrong_cid_stops_before_authentication(self):
        self.connect_fixture()
        self.listener.accept.return_value = self.wire, (3, 1234)
        with self.assertRaises(RuntimeError), link['renter'](self.path):
            self.fail()
        self.context.wrap_socket.assert_not_called()
        self.wire.close.assert_called_once()
        self.viewer.connect.assert_not_called()
        self.marker.assert_not_called()

    def test_wrong_identity_cannot_reach_xvnc(self):
        self.connect_fixture()
        self.identity += '-other'
        with self.assertRaises(ssl.SSLError), link['renter'](self.path):
            self.fail()
        self.viewer.connect.assert_not_called()
        self.marker.assert_not_called()

    def test_other_psk_cipher_cannot_reach_xvnc(self):
        self.connect_fixture()
        self.secure.cipher.return_value = ('PSK-AES256-GCM-SHA384', 'TLSv1.2', 256)
        with self.assertRaisesRegex(RuntimeError, 'TLS negotiation'), link['renter'](self.path):
            self.fail()
        self.viewer.connect.assert_not_called()
        self.secure.close.assert_called_once()

    def test_stale_ready_does_not_allow_a_new_accept_window(self):
        self.connect_fixture()
        self.ready.st_mtime -= 51
        with self.assertRaises(TimeoutError), link['renter'](self.path):
            self.fail()
        self.listener.accept.assert_not_called()
        self.listener.close.assert_called_once()
        self.viewer.connect.assert_not_called()
        self.marker.assert_not_called()

    def test_abrupt_lease_cut_counts_as_peer_disconnect(self):
        self.connect_fixture()
        self.secure.recv.side_effect = ssl.SSLEOFError()
        with link['renter'](self.path):
            self.host.sendall(b'trigger')
            self.assertTrue(self.closed.wait(2))

    def test_bad_tls_record_does_not_count_as_peer_disconnect(self):
        self.connect_fixture()
        self.secure.recv.side_effect = ssl.SSLError('record error')
        with self.assertRaisesRegex(RuntimeError, 'without a peer'), link['renter'](self.path):
            self.host.sendall(b'trigger')
            self.assertEqual(self.xvnc.recv(1), b'')
        self.marker.assert_not_called()

    def test_local_failure_does_not_count_as_peer_disconnect(self):
        self.connect_fixture()
        with self.assertRaisesRegex(RuntimeError, 'without a peer'), link['renter'](self.path):
            self.xvnc.shutdown(socket.SHUT_WR)
            self.assertEqual(self.host.recv(1), b'')
        self.marker.assert_not_called()

    def test_timeout_never_creates_closed(self):
        self.connect_fixture()
        clock = Mock()
        clock.time.return_value = self.ready.st_mtime
        clock.monotonic.return_value = 100
        with patch.dict(self.namespace, time=clock):
            with self.assertRaisesRegex(RuntimeError, 'without a peer'), link['renter'](self.path):
                clock.monotonic.return_value = 190
                self.assertEqual(self.host.recv(1), b'')

    def test_interactive_link_allows_long_idle_and_more_than_a_trial_of_input(self):
        peer, viewer = Mock(), Mock()
        peer.pending.return_value = 0
        packet = bytes(16384)
        peer.recv.side_effect = [packet] * 65 + [b'']
        viewer.send.return_value = len(packet)
        clock = Mock()
        clock.monotonic.return_value = 0

        def poll(reads, writes, _, timeout):
            if writes:
                return [], writes, []
            clock.monotonic.return_value += 600
            return [peer], [], []

        with patch.dict(self.namespace, time=clock, select=Mock(select=poll)):
            self.assertTrue(link['relay'](peer, viewer, lambda: False, deadline=None))
        self.assertEqual(viewer.send.call_count, 65)

    def test_interactive_link_still_bounds_a_stalled_write(self):
        peer, viewer = Mock(), Mock()
        peer.pending.return_value = 0
        peer.recv.return_value = b'input'
        clock = Mock()
        clock.monotonic.side_effect = [100, 116]
        poll = Mock(select=Mock(side_effect=[([peer], [], []), ([], [], [])]))
        with patch.dict(self.namespace, time=clock, select=poll), self.assertRaises(TimeoutError):
            link['relay'](peer, viewer, lambda: False, deadline=None)
        self.marker.assert_not_called()


if __name__ == '__main__':
    unittest.main()

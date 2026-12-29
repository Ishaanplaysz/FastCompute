"""Offline v5 viewer transitions with synthetic X11 events and board pixels."""
from contextlib import ExitStack
from itertools import count
from pathlib import Path
import unittest
from unittest.mock import MagicMock, Mock, patch

from gpu_pv_gl_test import board, probe, trial


def pair(kind, detail, x=0, y=0):
    return [(kind, detail, x, y, 0), (kind + 1, detail, x, y, 0)]


class ViewerTest(unittest.TestCase):
    def setUp(self):
        self.ready = self.enterContext(patch.object(Path, 'touch', autospec=True))
        self.closed = self.enterContext(patch.object(Path, 'exists', return_value=False))
        self.renter = MagicMock()
        self.link = self.enterContext(patch('runpy.run_path', return_value={'renter': self.renter}))
        self.session = self.enterContext(ExitStack())
        self.enterContext(patch('time.monotonic', side_effect=count()))
        self.enterContext(patch('time.sleep'))
        self.events = []
        event = probe['XInputEvent'].from_buffer

        def read(display, window, mask, buf):
            self.assertEqual((display, window, mask), (17, 23, 15))
            if not self.ready.called or not self.events:
                return False
            e = event(buf)
            e.type, e.detail, e.x, e.y, e.send_event = self.events.pop(0)
            return True

        x = Mock()
        x.XGetInputFocus.side_effect = lambda _, out, __: setattr(out._obj, 'value', 23)
        x.XCheckWindowEvent.side_effect = read
        x.XLookupKeysym.side_effect = lambda buf, _: event(buf).detail
        self.controls = probe['ViewerInput'](x, 17, 23, self.session, '/run/fc-pv/viewer')

    def test_click_then_nineteen_keys_gives_the_same_verified_shots_as_v4(self):
        self.events = pair(4, 1, 24, 150)
        for key in 'wwwddddsssswwddwwdd':
            self.events += pair(2, ord(key))
        self.events += pair(2, 0xff0d)
        states = []

        def draw(state):
            states.append(state[-4:])
            return board(state)

        self.ready.side_effect = lambda *a, **kw: self.assertEqual(states, [[0, 4, 0, 0]])
        shots = trial['play'](self.controls.press, draw, self.controls.click)
        self.ready.assert_called_once_with(Path('/run/fc-pv/ready'), exist_ok=False)
        self.link.assert_called_once_with('/usr/lib/wsl/link.py')
        self.renter.assert_called_once_with('/run/fc-pv/viewer')
        self.renter.return_value.__enter__.assert_called_once()
        self.assertEqual(self.controls.pointer, (24, 150))
        self.assertEqual(states[1], [0, 3, 0, 0])
        self.assertEqual(shots, trial['play'](lambda key: key, board))
        self.controls.press('Return')
        self.closed.side_effect = (False, True)
        self.controls.wait_closed()
        self.renter.return_value.__exit__.assert_not_called()
        self.session.close()
        self.renter.return_value.__exit__.assert_called_once()
        self.assertFalse(self.events)

    def test_missing_link_cannot_fall_back_to_local_input(self):
        self.link.side_effect = FileNotFoundError()
        self.events = pair(4, 1, 32, 142)
        with self.assertRaisesRegex(probe['ViewerError'], 'renter link'):
            self.controls.click()
        self.assertEqual(len(self.events), 2)

    def test_missed_click_and_frozen_board_stop_before_any_key(self):
        for point in ((23, 142), (41, 142), (32, 133), (32, 151)):
            with self.assertRaisesRegex(RuntimeError, 'missed'):
                trial['play'](self.fail, board, lambda: point)
        frozen = board(trial['Circuit']().uniforms())
        with self.assertRaisesRegex(RuntimeError, 'player'):
            trial['play'](self.fail, lambda _: frozen, lambda: (40, 134))

    def test_wrong_order_button_key_and_synthetic_transitions_fail(self):
        for index, bad in ((0, (4, 3, 32, 142, 0)), (1, (5, 1, 32, 142, 1)),
                           (1, (2, 119, 0, 0, 0)), (2, (2, 119, 0, 0, 1)),
                           (3, (3, ord('d'), 0, 0, 0)), (3, (2, 119, 0, 0, 0))):
            self.ready.reset_mock()
            self.events = pair(4, 1, 32, 142) + pair(2, ord('w'))
            self.events[index] = bad
            with self.subTest(index=index, bad=bad), self.assertRaises(probe['ViewerError']):
                self.controls.click()
                self.controls.press('w')

    def test_missing_return_release_and_missing_disconnect_are_bounded(self):
        self.events = pair(4, 1, 32, 142) + pair(2, 0xff0d)[:1]
        self.controls.click()
        with self.assertRaisesRegex(probe['ViewerError'], 'Timed out'):
            self.controls.press('Return')
        with self.assertRaisesRegex(probe['ViewerError'], 'Timed out'):
            self.controls.wait_closed()


if __name__ == '__main__':
    unittest.main()

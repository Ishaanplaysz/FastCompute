"""Exercise the offline DXG probe without opening a device or issuing an ioctl."""
from pathlib import Path
import runpy
import struct
import unittest
from unittest.mock import patch


inspect_adapter = runpy.run_path(str(Path(__file__).parents[1] / 'scripts' / 'gpu-pv-dxg.py'))['inspect_adapter']


class DxgTest(unittest.TestCase):
    def probe(self, *, caps=0, flags=0x20a1, device=0x7d55, fail=None, state=1):
        buffers = {}
        self.closed = []

        # Keep simulated guest pointers inside the test's own buffer table.
        class Buffer(list):
            def __mul__(self, count):
                return Buffer(super().__mul__(count))

            def buffer_info(self):
                buffers[id(self)] = self
                return id(self), len(self)

        def ioctl(fd, code, data):
            self.assertEqual(len(data), (code >> 16) & 0x3fff)
            if code == fail:
                raise OSError(22, 'test failure')
            if code == 0xc0104714:
                buffers[struct.unpack_from('<Q', data, 8)[0]][0] = 11
                struct.pack_into('<I', data, 0, 1)
            elif code == 0xc0184709:
                adapter, kind, address, size = struct.unpack('<IIQI4x', data)
                self.assertEqual(adapter, 11)
                reply = {15: [flags], 31: [0, 0x8086, device, 0, 0, 0, 0], 70: [caps]}[kind]
                self.assertEqual(size, len(reply) * 4)
                buffers[address][:] = reply
            elif code == 0xc0404702:
                self.assertEqual(data, struct.pack('<I60x', 11))
                struct.pack_into('<I', data, 12, 12)
            elif code == 0xc0284704:
                self.assertEqual(data, struct.pack('<IIII12xI8x', 12, 0, 1, 16 if caps & 2 else 0, 2))
                struct.pack_into('<I', data, 32, 13)
            elif code == 0xc038470e:
                self.assertEqual(data, struct.pack('<II48x', 12, 1))
                struct.pack_into('<I', data, 8, state)
            else:
                handle = {0xc0044705: 13, 0xc0044719: 12, 0xc0044715: 11}[code]
                self.assertEqual(data, struct.pack('<I', handle))
                self.closed.append(handle)
            return 0

        with patch.dict(inspect_adapter.__globals__, array=lambda kind, data: Buffer(data)):
            return inspect_adapter(7, ioctl)

    def test_active_device_with_and_without_hardware_scheduling(self):
        for caps in (1, 3):
            self.assertEqual(self.probe(caps=caps), 'id-00008086-00007d55-000020a1:active')
            self.assertEqual(self.closed, [13, 12, 11])

    def test_wrong_device_software_or_non_virtual_adapter_never_opens_a_context(self):
        for args in ({'device': 0x7d54}, {'flags': 0xa5}, {'flags': 0x21}, {'flags': 0x881}):
            self.assertNotIn(':', self.probe(**args))
            self.assertEqual(self.closed, [11])

    def test_failures_preserve_identity_and_release_only_created_handles(self):
        for code, status, released in [(0xc0404702, 'device-error-22', [11]),
                                       (0xc0284704, 'context-error-22', [12, 11]),
                                       (0xc038470e, 'state-error-22', [13, 12, 11]),
                                       (None, 'state-2', [13, 12, 11])]:
            self.assertEqual(self.probe(fail=code, state=2), 'id-00008086-00007d55-000020a1:' + status)
            self.assertEqual(self.closed, released)

    def test_failed_context_release_cannot_report_success(self):
        with self.assertRaises(OSError):
            self.probe(fail=0xc0044705)
        self.assertEqual(self.closed, [12, 11])


if __name__ == '__main__':
    unittest.main()

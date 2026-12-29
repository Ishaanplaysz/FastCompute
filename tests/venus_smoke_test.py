"""Synthetic Ubuntu Venus and GPU-PV checks. No VM, Vulkan, display or hardware required."""
from contextlib import ExitStack, redirect_stderr, redirect_stdout
import hashlib
import importlib.util
from io import StringIO
import json
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch


script = Path(__file__).resolve().parents[1] / 'scripts' / 'venus-smoke.py'
spec = importlib.util.spec_from_file_location('probe', script)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)

HEADLESS = ['--gpu-pv', '--compute-only']
DEVICE = 'Microsoft Direct3D12 (Intel(R) Arc(TM) Graphics)'
SUMMARY = f"""GPU0:
vendorID = 0x8086
deviceID = 0x7D55
deviceType = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU
deviceName = {DEVICE}
driverID = DRIVER_ID_MESA_DOZEN
"""
VENUS = SUMMARY.replace('DOZEN', 'VENUS').replace('Microsoft Direct3D12', 'Virtio-GPU Venus')
DATA = b''.join(struct.pack('<I', ((i * 7919 + 23) & 65535) ** 2) for i in range(65536))
RESULT = dict(device=DEVICE, backend='dozen', checked=65536, sha256=hashlib.sha256(DATA).hexdigest())
SELECTED = f'Selected GPU 0: {DEVICE}, type: IntegratedGpu\n'
VENUS_DEVICE = 'Virtio-GPU Venus (Intel(R) Arc(TM) Graphics)'
VENUS_SELECTED = SELECTED.replace(DEVICE, VENUS_DEVICE)
VENUS_RESULT = dict(RESULT, device=VENUS_DEVICE, backend='venus')
TREE = '0x1 "Vkcube X11"  1280x720+0+0  +0+0'


class GuestProbe(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        use = stack.enter_context
        self.out = use(redirect_stdout(StringIO()))
        self.err = use(redirect_stderr(StringIO()))
        use(patch.dict(os.environ, {'MESA_VK_WSI_DEBUG': 'sw', 'VK_ICD_FILENAMES': 'virtio.json'}, clear=True))
        use(patch.object(Path, 'home', return_value=Path('.')))
        use(patch.object(signal, 'SIGABRT', 6))  # Ubuntu signal number, even on a Windows test host.
        self.driver = Path('dzn_fixture.json').resolve()
        use(patch.object(Path, 'is_dir', return_value=True))
        use(patch.object(Path, 'is_char_device', return_value=True))
        self.drivers = use(patch.object(Path, 'glob', return_value=[self.driver]))
        use(patch.object(Path, 'is_file', return_value=True))
        use(patch('os.access', return_value=True))
        self.which = use(patch('shutil.which', return_value='available'))
        use(patch.object(probe, 'find_spec', return_value=object()))
        self.commands = use(patch('subprocess.check_output', side_effect=[SUMMARY, json.dumps(RESULT)]))
        self.popen = use(patch('subprocess.Popen'))
        self.pil = Mock()
        use(patch.dict(sys.modules, PIL=self.pil))
        use(patch('time.sleep'))

    def test_compute_only_is_explicit_and_never_an_implicit_fallback(self):
        with redirect_stderr(StringIO()) as err, self.assertRaises(SystemExit):
            probe.main(['--compute-only'])
        self.assertIn('requires --gpu-pv', err.getvalue())
        with self.assertRaisesRegex(SystemExit, 'prerequisite failed: Missing DISPLAY'):
            probe.main(['--gpu-pv'])
        self.commands.assert_not_called()

    def test_default_venus_still_checks_both_presentation_paths(self):
        self.drivers.return_value = [Path('virtio.json')]
        self.commands.side_effect = [VENUS, json.dumps(VENUS_RESULT)]
        with patch.object(probe, 'check_window', side_effect=[False, True]) as window:
            probe.main([])
        self.assertEqual(self.commands.call_args.args[0][-1], 'venus')
        default, sw = window.call_args_list
        self.assertEqual(default.args[0]['DISPLAY'], ':1')
        self.assertNotIn('MESA_VK_WSI_DEBUG', default.args[0])
        self.assertNotIn('VK_ICD_FILENAMES', default.args[0])
        self.assertEqual(sw.args[0]['MESA_VK_WSI_DEBUG'], 'sw')

    def run_venus(self, *attempts, motions=(True,)):
        self.drivers.return_value = [Path('virtio.json')]
        outputs = [VENUS, json.dumps(VENUS_RESULT)]
        cubes = []
        for code, log, stage in attempts:
            cube = Mock(returncode=code)
            cube.poll.return_value = code if stage == 'startup' else None
            cube.communicate.return_value = (log, None)
            cubes.append(cube)
            outputs.append('')  # No existing window before launch.
            if stage == 'capture':
                outputs.extend([TREE, TREE, ''])
                cube.poll.side_effect = lambda code=code: code if self.pil.ImageGrab.grab.called else None
            elif stage == 'stop':
                outputs.extend([TREE] * 5)
        self.commands.side_effect = outputs
        self.popen.return_value.__enter__.side_effect = cubes
        screen = self.pil.ImageGrab.grab.return_value
        screen.width, screen.height = 1280, 720
        with patch.object(probe, 'moving', side_effect=motions) as moving:
            probe.main([])
        return moving

    def test_only_verified_venus_default_abort_allows_a_separate_motion_check(self):
        for attempt, stage in enumerate(('startup', 'capture', 'stop'), 1):
            with self.subTest(stage=stage):
                self.popen.reset_mock()
                self.pil.reset_mock()
                moving = self.run_venus((-6, VENUS_SELECTED, stage), (-signal.SIGTERM, VENUS_SELECTED, 'stop'))
                default, sw = [call.kwargs['env'] for call in self.popen.call_args_list]
                self.assertNotIn('MESA_VK_WSI_DEBUG', default)
                self.assertEqual(sw, dict(default, MESA_VK_WSI_DEBUG='sw'))
                self.assertEqual(self.err.getvalue().count('vkcube stopped unexpectedly (exit -6):'), attempt)
                self.assertEqual(self.out.getvalue().count('Guest Vulkan: default motion=False, sw motion=True'), attempt)
                moving.assert_called_once()
                self.assertEqual(len(moving.call_args.args[0]), 3)

    def test_venus_default_abort_cannot_mask_unverified_selection_or_other_exits(self):
        for code, log in ((-6, ''), (-6, VENUS_SELECTED + VENUS_SELECTED), (-6, VENUS_SELECTED.replace('Arc', 'WARP')),
                          (-6, VENUS_SELECTED.rstrip() + ' invalid'), (-11, VENUS_SELECTED), (1, VENUS_SELECTED),
                          (0, VENUS_SELECTED)):
            with self.subTest(code=code, log=log):
                self.popen.reset_mock()
                with self.assertRaises(RuntimeError):
                    self.run_venus((code, log, 'startup'))
                self.popen.assert_called_once()
        self.assertNotIn('Guest Vulkan:', self.out.getvalue())

    def test_venus_sw_motion_remains_mandatory(self):
        for code, log, motion, reason in ((-6, VENUS_SELECTED, True, 'stopped unexpectedly'),
                                          (0, SELECTED, True, 'expected Arc'),
                                          (0, VENUS_SELECTED, False, 'No moving cube')):
            with self.subTest(reason=reason), self.assertRaisesRegex(RuntimeError, reason):
                self.run_venus((0, VENUS_SELECTED, 'stop'), (code, log, 'stop'), motions=(True, motion))
        with self.assertRaisesRegex(RuntimeError, 'No moving cube'):
            self.run_venus((-6, VENUS_SELECTED, 'startup'), (0, VENUS_SELECTED, 'stop'), motions=(False,))
        self.assertNotIn('Guest Vulkan:', self.out.getvalue())

    def test_venus_rejects_bad_device_or_compute_before_starting_a_cube(self):
        for summary, result in ((SUMMARY, VENUS_RESULT), (VENUS * 2, VENUS_RESULT),
                                (VENUS.replace('Intel', 'llvmpipe Intel'), VENUS_RESULT),
                                (VENUS, dict(VENUS_RESULT, checked=65535)), (VENUS, RESULT)):
            self.commands.side_effect = [summary, json.dumps(result)]
            with self.subTest(summary=summary, result=result), self.assertRaises(RuntimeError):
                probe.main([])
        self.commands.side_effect = [VENUS, subprocess.CalledProcessError(1, 'arc-compute.py')]
        with self.assertRaises(subprocess.CalledProcessError):
            probe.main([])
        self.popen.assert_not_called()

    def test_vkcube_requires_a_single_exact_adapter_with_or_without_version_details(self):
        for device in (DEVICE, probe.arc_device(VENUS)):
            old = SELECTED.replace(DEVICE, device)
            new = old.rstrip() + ', apiVersion: 4206600 (1.3.8), driverVersion: 12 (0.0.12) \n'
            self.assertTrue(probe.selected_arc(old, device))
            self.assertTrue(probe.selected_arc(new, device))
            for bad in (new + old, new.replace('GPU 0', 'GPU 1'), new.replace('Arc', 'Basic Render'),
                        new.replace('IntegratedGpu', 'IntegratedGpu (software)'), old.rstrip() + ' unexpected'):
                self.assertFalse(probe.selected_arc(bad, device))

    def test_headless_runs_only_dozen_compute_without_display_or_graphics_tools(self):
        self.which.side_effect = lambda name: name if name == 'vulkaninfo' else None
        with patch.dict(sys.modules, PIL=None):
            probe.main(HEADLESS)
        info, compute = self.commands.call_args_list
        self.assertEqual(info.args[0], ('vulkaninfo', '--summary'))
        self.assertEqual(compute.args[0][-1], 'dozen')
        for command in (info, compute):
            self.assertGreater(command.kwargs['timeout'], 0)
            env = command.kwargs['env']
            self.assertEqual(env['VK_DRIVER_FILES'], str(self.driver))
            self.assertFalse({'MESA_VK_WSI_DEBUG', 'VK_ICD_FILENAMES', 'DISPLAY'} & env.keys())
        self.popen.assert_not_called()
        self.assertIn('65536 correct squares', self.out.getvalue())
        self.assertIn('compute-only passed; XCB presentation NOT TESTED', self.out.getvalue())
        self.assertNotIn('Dozen motion', self.out.getvalue())

    def test_missing_prerequisites_prevent_dispatch(self):
        for missing, reason in (
                (patch.object(Path, 'is_dir', return_value=False), 'VMBus'),
                (patch.object(Path, 'is_char_device', return_value=False), 'dxgkrnl'),
                (patch('os.access', return_value=False), 'read/write'),
                (patch.object(Path, 'glob', return_value=[]), 'Dozen ICD.*found 0'),
                (patch.object(Path, 'glob', return_value=[self.driver, Path('dzn_other.json')]), 'Dozen ICD.*found 2'),
                (patch('shutil.which', return_value=None), 'vulkaninfo'),
                (patch.object(probe, 'find_spec', return_value=None), 'Python vulkan')):
            with self.subTest(reason), missing, self.assertRaisesRegex(SystemExit, 'prerequisite failed: .*' + reason):
                probe.main(HEADLESS)
        os.environ['DISPLAY'] = ':7'
        for missing in ('vkcube', 'xwininfo', 'stdbuf'):
            self.which.side_effect = lambda name: name if name != missing else None
            with self.assertRaisesRegex(SystemExit, 'prerequisite failed: Missing ' + missing):
                probe.main(['--gpu-pv'])
        self.which.side_effect = None
        self.pil.features.check.return_value = False
        with self.assertRaisesRegex(SystemExit, 'prerequisite failed: .*XCB'):
            probe.main(['--gpu-pv'])
        self.commands.assert_not_called()

    def test_rejects_venus_software_wrong_and_ambiguous_devices(self):
        self.assertIn('Arc', probe.arc_device(VENUS))
        for bad in (VENUS, SUMMARY * 2, SUMMARY.replace('7D55', '7D1D'), SUMMARY.replace('INTEGRATED_GPU', 'CPU'),
                    SUMMARY.replace('Intel', 'WARP Intel'), SUMMARY.replace('Intel', 'Basic Render Intel'),
                    SUMMARY.replace('DOZEN', 'VENUS'),
                    subprocess.CalledProcessError(1, 'vulkaninfo')):
            self.commands.side_effect = [bad]
            with self.subTest(bad), self.assertRaisesRegex(SystemExit, 'prerequisite failed'):
                probe.main(HEADLESS)

    def test_compute_failure_never_reaches_presentation(self):
        os.environ['DISPLAY'] = ':7'
        for change in (dict(device=probe.arc_device(VENUS)), dict(backend='venus'), dict(checked=65535),
                       dict(checked=65536.0), dict(sha256='wrong'), None):
            for args in (HEADLESS, ['--gpu-pv']):
                self.commands.side_effect = [SUMMARY, json.dumps({**RESULT, **change}) if change else 'bad JSON']
                with self.subTest(args=args, change=change), self.assertRaisesRegex(SystemExit, 'compute failed'):
                    probe.main(args)
        self.popen.assert_not_called()
        self.assertNotIn('passed', self.out.getvalue())

    def full_probe(self, log, motion):
        os.environ['DISPLAY'] = ':7'
        self.commands.side_effect = [SUMMARY, json.dumps(RESULT), '', *([TREE] * 5)]
        cube = self.popen.return_value.__enter__.return_value
        cube.poll.return_value = None
        cube.returncode = -signal.SIGTERM
        cube.communicate.return_value = (log, None)
        screen = self.pil.ImageGrab.grab.return_value
        screen.width, screen.height = 1280, 720
        with patch.object(probe, 'moving', return_value=motion):
            probe.main(['--gpu-pv'])

    def test_full_probe_requires_visible_motion_and_only_the_expected_gpu(self):
        for log, motion in (('', True), (SELECTED.replace('Intel', 'llvmpipe'), True),
                            (SELECTED + 'Selected GPU 1: WARP\n', True), (SELECTED, False)):
            with self.subTest(log=log, motion=motion), self.assertRaisesRegex(SystemExit, 'presentation failed'):
                self.full_probe(log, motion)
        self.assertNotIn('Dozen motion', self.out.getvalue())
        self.full_probe(SELECTED, True)
        self.assertIn('Guest Dozen motion', self.out.getvalue())
        self.assertEqual(self.popen.call_args.args[0][:6], ['stdbuf', '-oL', '-eL', 'vkcube', '--wsi', 'xcb'])
        self.assertNotIn('MESA_VK_WSI_DEBUG', self.popen.call_args.kwargs['env'])


class ScreenEvidence(unittest.TestCase):
    @unittest.skipUnless(importlib.util.find_spec('PIL'), 'Pillow not installed; skipping only pixel arithmetic')
    def test_motion_rejects_a_frozen_or_black_swapchain(self):
        from PIL import Image

        black = Image.new('RGB', (1280, 720))
        frames = []
        for x in (100, 250, 400):
            frame = black.copy()
            frame.paste((255, 0, 0), (x, 100, x + 400, 400))
            frame.paste((0, 0, 255), (x, 100, x + 100, 300))
            frames.append(frame)
        self.assertTrue(probe.moving(frames))
        self.assertFalse(probe.moving([frames[0]] * 3))
        self.assertFalse(probe.moving([frames[0], black, frames[2]]))


if __name__ == '__main__':
    unittest.main()

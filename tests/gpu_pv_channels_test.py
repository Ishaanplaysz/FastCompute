"""Offline GPU-PV builder and receipt checks. No disk images, mounts or VM."""
from contextlib import nullcontext, redirect_stderr, redirect_stdout
import hashlib
import io
from itertools import permutations
import lzma
import os
from pathlib import Path
import runpy
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import uuid
from unittest.mock import Mock, patch


scripts = Path(__file__).parents[1] / 'scripts'
shell = shutil.which('sh')
roots = {'xfce': 'b' * 64, 'gnome': 'c' * 64}
with patch.dict(os.environ, SystemRoot='.'), patch.dict(sys.modules, {
        'pyfatfs.PyFat': Mock(), 'pyfatfs.PyFatFS': Mock()}):
    builder = runpy.run_path(str(scripts / 'gpu-pv-channels.py'))
scope = builder['build'].__globals__


def desktop_script(dual):
    with patch.dict(scope, PyFat=Mock(), PyFatFS=Mock(return_value=nullcontext(Mock())), azure_boot=Mock()):
        builder['boot_partition'](Path('.'), Mock(), '1' * 32, True, Path('.'), desktop=True,
                                  desktop_roots=roots if dual else None)
        call = scope['azure_boot'].call_args
        assert call.kwargs['with_gnome'] == dual
        return call.args[2].decode('ascii')


class ChannelsTest(unittest.TestCase):
    def test_renter_requires_both_inputs_and_excludes_scripted_game(self):
        for args in ([], ['--azure-linux'], ['--ubuntu-gl', '.'],
                     ['--azure-linux', '--ubuntu-gl', '.', '--game-render']):
            with self.subTest(args=args), patch.dict(scope, build=Mock()) as env, redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as error:
                    builder['main'](['.', '--renter-view', *args])
                self.assertEqual(error.exception.code, 2)
                env['build'].assert_not_called()

    def test_live_command_only_for_v5(self):
        probe, root = 'a' * 64, 'b' * 64
        for choice in ('--game-render', '--renter-view'):
            output = io.StringIO()
            with patch.dict(scope, sha256=Mock(side_effect=[builder['IMG_SHA'], probe]),
                            boot_partition=Mock(), write_disk=Mock(), ubuntu_root=Mock(return_value=root),
                            subprocess=Mock(), tempfile=Mock(TemporaryDirectory=Mock(return_value=nullcontext('.')))), \
                    patch.dict(os.environ, LOCALAPPDATA='.'), patch.object(Path, 'rename'), redirect_stdout(output):
                builder['main'](['.', '--azure-linux', '--ubuntu-gl', '.', choice])
                for step in ('boot_partition', 'write_disk'):
                    self.assertEqual(scope[step].call_args.args[-2:], (choice == '--game-render', choice == '--renter-view'))
            if choice == '--renter-view':
                self.assertEqual(output.getvalue().splitlines(), [
                    fr'node .\scripts\gpu-pv-viewer.js --live --probe {probe} --root {root}'])
            else:
                self.assertEqual(output.getvalue().splitlines()[-1],
                                 fr'powershell.exe -NoProfile -File .\scripts\gpu-pv-test.ps1 -ProbeSha256 {probe} -RootSha256 {root} -GameRender')

    def test_app_desktop_only_accepts_a_private_azure_arc_build(self):
        candidate = uuid.uuid4()
        args = ['.', '--app-desktop', str(candidate)]
        arc = ['--azure-linux', '--ubuntu-gl', '.']
        for extra in ([], ['--azure-linux'], ['--ubuntu-gl', '.'], [*arc, '--renter-view'], [*arc, '--game-render'],
                      [*arc, '--app-terminal']):
            with self.subTest(extra=extra), patch.dict(scope, build=Mock()), redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    builder['main'](args + extra)
                scope['build'].assert_not_called()
        probe, root = 'a' * 64, 'b' * 64
        output = io.StringIO()
        with patch.dict(scope, sha256=Mock(side_effect=[builder['IMG_SHA'], probe]), boot_partition=Mock(),
                        write_disk=Mock(), ubuntu_root=Mock(return_value=root), subprocess=Mock(),
                        tempfile=Mock(TemporaryDirectory=Mock(return_value=nullcontext('.'))), publish_candidate=Mock()), \
                patch.dict(os.environ, LOCALAPPDATA='.'), redirect_stdout(output):
            builder['main'](args + arc)
            for step in ('boot_partition', 'write_disk'):
                self.assertTrue(scope[step].call_args.kwargs['desktop'])
            scope['publish_candidate'].assert_called_once_with(Path('FastCompute-GpuPv') / str(candidate), [
                (Path('ubuntu-root.vhdx'), root), (Path('probe.vhdx'), probe)])
        self.assertEqual(output.getvalue(), f'FCPV6 {candidate} {probe} {root}\n')

    def test_gnome_needs_the_private_desktop_and_stages_both_roots_once(self):
        arc = ['.', '--azure-linux', '--ubuntu-gl', '.', '--with-gnome']
        for extra in ([], ['--game-render'], ['--renter-view']):
            with self.subTest(extra=extra), patch.dict(scope, build=Mock()), redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    builder['main'](arc + extra)
                scope['build'].assert_not_called()
        with self.assertRaisesRegex(ValueError, '--app-desktop'):
            builder['build'](Path('.'), True, Path('.'), with_gnome=True)

        candidate, probe, root, gnome = uuid.uuid4(), 'a' * 64, 'b' * 64, 'c' * 64
        output = io.StringIO()
        with patch.dict(scope, sha256=Mock(side_effect=[builder['IMG_SHA'], probe]), boot_partition=Mock(),
                        write_disk=Mock(), ubuntu_root=Mock(side_effect=[root, gnome]), subprocess=Mock(),
                        tempfile=Mock(TemporaryDirectory=Mock(return_value=nullcontext('.'))), publish_candidate=Mock()), \
                patch.dict(os.environ, LOCALAPPDATA='.'), redirect_stdout(output):
            builder['main'](arc + ['--app-desktop', str(candidate)])
            scope['boot_partition'].assert_called_once()
            self.assertEqual(scope['boot_partition'].call_args.kwargs, {'desktop': True, 'desktop_roots': roots})
            scope['write_disk'].assert_called_once()
            self.assertEqual([c.kwargs.get('gnome', False) for c in scope['ubuntu_root'].call_args_list], [False, True])
            scope['publish_candidate'].assert_called_once_with(Path('FastCompute-GpuPv') / str(candidate), [
                (Path('ubuntu-root.vhdx'), root), (Path('gnome-root.vhdx'), gnome), (Path('probe.vhdx'), probe)])
        self.assertEqual(output.getvalue(), f'FCPV6 {candidate} {probe} {root} {gnome}\n')

    def test_rebuild_adds_new_disks_and_preserves_existing_files_and_identical_roots(self):
        with tempfile.TemporaryDirectory() as local:
            destination = Path(local) / 'FastCompute-GpuPv' / str(uuid.uuid4())

            def publish(*names):
                with tempfile.TemporaryDirectory(dir=local) as work:
                    disks = []
                    for name in names:
                        source = Path(work) / name
                        source.write_bytes(name.encode())
                        disks.append((source, builder['sha256'](source)))
                    builder['publish_candidate'](destination, disks)

            publish('same-root', 'first-gnome', 'first-probe')
            (destination / 'untouched').write_bytes(b'keep')
            original = {p: (p.read_bytes(), p.stat().st_ino) for p in destination.iterdir()}
            publish('same-root', 'second-gnome', 'second-probe')
            for path, values in original.items():
                self.assertEqual((path.read_bytes(), path.stat().st_ino), values)
            disks = list(destination.glob('*.vhdx'))
            self.assertEqual(sorted(p.read_bytes() for p in disks),
                             [b'first-gnome', b'first-probe', b'same-root', b'second-gnome', b'second-probe'])
            self.assertTrue(all(p.stat().st_nlink == 1 and p.name == f'FastCompute-PV-{builder["sha256"](p)}.vhdx'
                                for p in disks))

    def test_conflicts_and_linked_candidate_paths_are_rejected_before_publication(self):
        with tempfile.TemporaryDirectory() as local:
            source = Path(local) / 'source'
            source.write_bytes(b'fixture')
            digest = builder['sha256'](source)
            destination = Path(local) / 'FastCompute-GpuPv' / str(uuid.uuid4())
            destination.mkdir(parents=True)
            conflict = destination / f'FastCompute-PV-{digest}.vhdx'
            conflict.write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'Conflicting'):
                builder['publish_candidate'](destination, [(source, 'a' * 64), (source, digest)])
            self.assertEqual(list(destination.iterdir()), [conflict])
            self.assertEqual(conflict.read_bytes(), b'changed')
            conflict.unlink()
            os.link(source, conflict)
            with self.assertRaisesRegex(ValueError, 'Conflicting'):
                builder['publish_candidate'](destination, [(source, digest)])
            linked = Mock(st_mode=stat.S_IFDIR, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
            for path in (destination, destination.parent):
                lstat = Path.lstat
                with patch.object(Path, 'lstat', lambda p: linked if p == path else lstat(p)), \
                        self.assertRaisesRegex(ValueError, 'unlinked'):
                    builder['publish_candidate'](destination, [(source, 'a' * 64)])
            self.assertEqual(list(destination.iterdir()), [conflict])

    def test_gnome_converts_only_the_pinned_ext4_range_and_rechecks_the_source(self):
        pin = '261c12e569fe0be015c823dfc1e6b1e4c58cb176dfdc059b2ad1fa63ae11b3dd'
        base = Path('local') / 'FastCompute' / 'test' / 'desktop-iso' / 'images' / 'fc-ubuntu2604-desktop-v2.qcow2'
        output = Path('desktop.vhdx')
        source = (f'driver=raw,offset=2097152,size=32209108992,file.driver=qcow2,'
                  f'file.file.driver=file,file.file.filename={base}')
        with patch.dict(os.environ, LOCALAPPDATA='local'), patch.dict(scope, subprocess=Mock(), sha256=Mock()):
            digest, run = scope['sha256'], scope['subprocess'].run
            digest.side_effect = ['wrong']
            with self.assertRaisesRegex(ValueError, 'verified lab Ubuntu'):
                builder['ubuntu_root']('tool', output, gnome=True)
            run.assert_not_called()
            digest.side_effect = [pin, 'changed']
            with self.assertRaisesRegex(ValueError, 'changed during conversion'):
                builder['ubuntu_root']('tool', output, gnome=True)
            run.reset_mock()
            digest.reset_mock()
            digest.side_effect = [pin, pin, 'converted']
            self.assertEqual(builder['ubuntu_root']('tool', output, gnome=True), 'converted')
            self.assertEqual([c.args[0] for c in digest.call_args_list], [base, base, output])
            self.assertEqual([c.args[0] for c in run.call_args_list], [
                ['tool', 'convert', '--image-opts', '-O', 'vhdx', '-o',
                 'subformat=dynamic,block_size=1048576', source, output],
                ['tool', 'compare', '-q', '--image-opts', source, f'driver=vhdx,file.driver=file,file.filename={output}']])
            self.assertTrue(all(c.kwargs['check'] for c in run.call_args_list))

    def test_marker_selects_version_and_next_sector_is_empty_in_the_template(self):
        nonce = '1' * 32
        for version in range(1, 7):
            raw, esp, stream = Mock(), Mock(), io.BytesIO()
            raw.open.return_value = nullcontext(stream)
            esp.stat.return_value.st_size = 512
            esp.open.return_value = io.BytesIO(bytes(512))
            builder['write_disk'](raw, esp, nonce, version >= 2, version >= 3, version == 4, version == 5,
                                  desktop=version == 6)
            stream.seek((1 << 20) + 512)
            self.assertEqual(stream.read(1536), f'FCPV{version}:{nonce}:armed'.encode().ljust(1536, b'\0'))

    def test_ubuntu_tools_come_from_the_verified_deb_with_its_notice(self):
        package = b'fixture deb'
        with patch.object(Path, 'read_bytes', return_value=package), patch('subprocess.check_output') as unpack:
            with self.assertRaisesRegex(ValueError, 'Unexpected Ubuntu package'):
                list(builder['mesa_files'](Path('.')))
            unpack.assert_not_called()
            unpack.side_effect = [b'payload', b'info', b'gears', b'notice']
            with patch.dict(scope, MESA_UTILS_SHA=hashlib.sha256(package).hexdigest()):
                entries = {name: (data, mode) for name, data, mode in builder['mesa_files'](Path('.'))}
            self.assertEqual(entries['runtime/glxinfo'], (b'info', 0o100755))
            self.assertEqual(entries['runtime/glxgears'], (b'gears', 0o100755))
            self.assertEqual(entries['runtime/mesa-utils-copyright'], (b'notice', 0o100644))
            self.assertIn(b'Exec=glxgears\n', entries['runtime/glxgears.desktop'][0])
            self.assertEqual([call.kwargs['input'] for call in unpack.call_args_list],
                             [package, b'payload', b'payload', b'payload'])

    def test_server_egl_uses_only_the_verified_dispatcher_and_matching_mesa_vendor(self):
        dispatch, mesa = b'dispatch deb', b'mesa deb'
        with patch.dict(scope, EGL_DISPATCH_SHA=hashlib.sha256(dispatch).hexdigest(),
                        EGL_MESA_SHA=hashlib.sha256(mesa).hexdigest(), member=Mock()) as env, \
                patch.object(Path, 'read_bytes', side_effect=[b'bad', dispatch, b'bad', dispatch, mesa]):
            unpack = env['member']
            with self.assertRaisesRegex(ValueError, 'libegl1'):
                list(builder['server_egl_files'](Path('.')))
            unpack.assert_not_called()
            unpack.side_effect = lambda source, path: source + b':' + path.encode()
            with self.assertRaisesRegex(ValueError, 'libegl-mesa0'):
                list(builder['server_egl_files'](Path('.')))
            unpack.assert_called_once_with(dispatch, 'data.tar.zst')
            files = {name: data for name, data, mode in builder['server_egl_files'](Path('.')) if mode == 0o100644}
        self.assertEqual(files, {
            'runtime/egl/libEGL.so.1': dispatch + b':data.tar.zst:./usr/lib/x86_64-linux-gnu/libEGL.so.1.1.0',
            'runtime/egl/libegl1-copyright': dispatch + b':data.tar.zst:./usr/share/doc/libegl1/copyright',
            'runtime/egl/libEGL_mesa.so.0': mesa + b':data.tar.zst:./usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0.0.0',
            'runtime/egl/50_mesa.json': mesa + b':data.tar.zst:./usr/share/glvnd/egl_vendor.d/50_mesa.json',
            'runtime/egl/libegl-mesa0-copyright': mesa + b':data.tar.zst:./usr/share/doc/libegl-mesa0/copyright'})

    def test_only_the_desktop_needs_the_additional_pinned_intel_libraries(self):
        lib = b'frontend'
        with patch.dict(scope, ARC_LIBS={}, DX_PACKAGES={},
                        DESKTOP_ARC_LIBS={'libigdfcl.so': hashlib.sha256(lib).hexdigest()}), \
                patch.dict(os.environ, SystemRoot='.'), patch.object(Path, 'read_bytes', return_value=b'wrong') as read:
            list(builder['gl_files'](Path('.')))
            with self.assertRaisesRegex(ValueError, 'libigdfcl.so'):
                list(builder['gl_files'](Path('.'), desktop=True))
            read.return_value = lib
            entries = {Path(name).name: (data, mode) for name, data, mode in builder['gl_files'](Path('.'), desktop=True)}
            self.assertEqual(entries['libigdfcl.so'], (lib, 0o100644))
            self.assertEqual(entries['libigdfcl.so.2'], (b'libigdfcl.so', 0o120777))

    def test_linked_guests_pack_the_right_runtime_and_require_matching_busybox_applets(self):
        def member(rpm, name):
            if name.endswith('busybox'):
                return busybox
            return lzma.compress(b'module') if name.endswith('.xz') else b'fixture'

        def digest(path):
            return builder['AZURE_RPMS'][path.name.removesuffix('.x86_64.rpm')]

        busybox = b'\0grep\0rm\0wc\0ln\0'
        archive = Mock(return_value=b'')
        gl_files = Mock(return_value=[])
        with patch.dict(scope, member=member, sha256=digest, gl_files=gl_files, initramfs=archive,
                        server_egl_files=lambda _: [('runtime/egl/libEGL.so.1', b'loader', 0o100644)],
                        mesa_files=lambda _: [('runtime/glxinfo', b'info', 0o100755)]):
            for version in (3, 4, 5, 6):
                builder['azure_boot'](Path('.'), Mock(), b'init', True, version == 4, version == 5,
                                      desktop=version == 6)
                files = {path: body for path, body, mode in archive.call_args.args[0]}
                self.assertEqual('runtime/play.py' in files, version in (4, 5))
                self.assertEqual('runtime/link.py' in files, version >= 5)
                self.assertEqual(gl_files.call_args.kwargs['desktop'], version == 6)
                for path in ('health.py', 'runtime/desktop.py', 'runtime/arc-check', 'runtime/glxinfo', 'bin/ln'):
                    self.assertEqual(path in files, version == 6)
                self.assertNotIn('runtime/health.py', files)
                self.assertNotIn('runtime/gnome.py', files)
                self.assertNotIn('runtime/server.py', files)
                self.assertNotIn('runtime/egl/libEGL.so.1', files)
                self.assertNotIn('runtime/fastcompute-arc.desktop', files)
                self.assertNotIn('runtime/terminal.py', files)
            self.assertEqual(files['runtime/link.py'], (scripts / 'gpu-pv-link.py').read_bytes())
            self.assertEqual(files['runtime/desktop.py'], (scripts / 'gpu-pv-desktop.py').read_bytes())
            self.assertIn(('health.py', (scripts / 'gpu-pv-health.py').read_bytes(), 0o100600), archive.call_args.args[0])
            self.assertIn(('runtime/arc-check', files['runtime/arc-check'], 0o100755), archive.call_args.args[0])
            self.assertIn(b'/usr/lib/wsl/desktop.py --check\n', files['runtime/arc-check'])
            for name in ('grep', 'rm', 'wc'):
                self.assertEqual(files['bin/' + name], b'busybox')
            with patch.object(Path, 'read_bytes', autospec=True, return_value=b'fixture') as read:
                builder['azure_boot'](Path('.'), Mock(), b'init', True, False, desktop=True, with_gnome=True)
                read.assert_any_call(scripts / 'gpu-pv-gnome.py')
                read.assert_any_call(scripts / 'gpu-pv-server.py')
                self.assertIn(('health.py', b'fixture', 0o100600), archive.call_args.args[0])
                self.assertIn(('runtime/gnome.py', b'fixture', 0o100644), archive.call_args.args[0])
                self.assertIn(('runtime/server.py', b'fixture', 0o100644), archive.call_args.args[0])
                self.assertIn(('runtime/egl/libEGL.so.1', b'loader', 0o100644), archive.call_args.args[0])
                launcher, = [body for path, body, mode in archive.call_args.args[0]
                             if path == 'runtime/fastcompute-arc.desktop' and mode == 0o100644]
                self.assertIn(b'Exec=/usr/bin/python3 -I -B /usr/lib/wsl/gnome.py --graphics\n', launcher)
                self.assertIn(b'Terminal=false\n', launcher)
            busybox = b'\0grep\0rm\0wc\0'
            with self.assertRaisesRegex(ValueError, 'applet: ln'):
                builder['azure_boot'](Path('.'), Mock(), b'init', True, False, desktop=True)
            busybox = b'\0grep\0rm\0notwc\0'
            with self.assertRaisesRegex(ValueError, 'applet: wc'):
                builder['azure_boot'](Path('.'), Mock(), b'init', True, False, True)

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_dual_disk_selection_requires_unique_slots_sizes_and_receipt_in_any_order(self):
        source = desktop_script(True)
        marker = 'FCPV6:' + '1' * 32 + ':armed'
        # Only the discovery functions, against tiny ordinary files. Windows
        # cannot store a colon in a name, so put the SCSI address inside it.
        check = source[source.index('matches_probe()'):source.index('\nif [ "$dual" = 1 ]; then')]
        check = check.replace('/sys/', 'sys/').replace('/dev/', 'dev/').replace('[ -b ', '[ -f ')
        check = check.replace('address=${1##*/}', 'IFS= read -r address < "$1/address" || return 1')
        check += f'\nmarker={marker}\ndesktop_disks || exit 19\n'
        check += 'echo "$probe $root $storage $desktop $storage_gb $root_sectors"\n'

        def discover(names='abc', root=62908416, gb=4, changes=None):
            files = {}
            for slot, letter in enumerate(names):
                disk = 'sd' + letter
                node = f'sys/block/{disk}'
                files.update({f'dev/{disk}': '', f'{node}/device/type': '0', f'{node}/ro': '0',
                              f'{node}/device/scsi_device/entry/address': f'7:0:0:{slot}',
                              f'{node}/size': (530432, root, gb * 2097152, 8388608)[slot], f'{node}/diskseq': 7})
                if slot == 0:
                    files.update({f'dev/{disk}2': marker, f'sys/class/block/{disk}2/start': 526336,
                                  f'sys/class/block/{disk}2/size': 2048})
            with tempfile.TemporaryDirectory() as work:
                for name, value in (files | (changes or {})).items():
                    path = Path(work) / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(f'{value}\n'.encode('ascii'))
                result = subprocess.run([shell, '-s'], input=check.encode('ascii'), cwd=work,
                                        stdout=subprocess.PIPE, timeout=10)
            return result.returncode, result.stdout.decode('ascii').strip()

        for i, names in enumerate(permutations('abc')):
            desktop, root, gb = ('xfce', 31229912, 4) if i % 2 else ('gnome', 62908416, 64)
            with self.subTest(names=names):
                self.assertEqual(discover(names, root, gb),
                                 (0, f'sd{names[0]} sd{names[1]} sd{names[2]} {desktop} {gb} {root}'))
        address = 'sys/block/sdc/device/scsi_device/entry/address'
        for kwargs in ({'names': 'ab'}, {'names': 'abcd'}, {'root': 62908415}, {'gb': 3}, {'gb': 65},
                       {'changes': {'sys/block/sdc/size': 8388609}}, {'changes': {'sys/block/sdc/ro': 1}},
                       {'changes': {'sys/block/sdc/sdc1/partition': 1}}, {'changes': {'dev/sda2': 'wrong'}},
                       {'changes': {address: '7:0:0:1'}}, {'changes': {address: '8:0:0:2'}},
                       {'changes': {'sys/block/sdc/device/scsi_device/second/address': '7:0:0:2'}}):
            with self.subTest(kwargs=kwargs):
                self.assertEqual(discover(**kwargs), (19, ''))

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_one_use_record_matches_the_built_root_and_guest_before_formatting(self):
        source = desktop_script(True)
        config = source[source.index('viewer_config()'):source.index('health_pid=')]
        config = config.replace('/fc-', 'fc-').replace('LD_LIBRARY_PATH=/usr/lib timeout 5 python3.12', 'python')
        config = config.replace('import os, sys', '''import os, sys
os.cpu_count = lambda: 4
os.sysconf = {"SC_PHYS_PAGES": 1966080, "SC_PAGE_SIZE": 4096}.__getitem__''')
        private = bytes(range(1, 37))
        for name in ('gnome', 'xfce', 'server'):
            layout = 'xfce' if name == 'server' else name
            record = f'{roots[layout]}:{name}:4:8:48'.encode()
            other = 'gnome' if layout == 'xfce' else 'xfce'
            cases = [record, b'', record.replace(roots[layout].encode(), roots[other].encode()),
                     record.replace(name.encode(), other.encode()), record.replace(b':4:', b':3:'),
                     record.replace(b':8:', b':4:'), record.replace(b':8:', b':16:'),
                     record.replace(b':8:', b':08:'), record[:-1], record + b'\0extra', record + b'\n']
            if name == 'gnome':
                cases.extend([record.replace(b'gnome', b'server'), f'{roots["xfce"]}:server:4:8:48'.encode()])
            elif name == 'server':
                cases.extend([record.replace(b'server', b'Server'), record.replace(b'server', b'server:xfce')])
            for data in cases:
                with self.subTest(data=data), tempfile.TemporaryDirectory() as work:
                    disk = Path(work) / 'probe'
                    marker = b'armed'.ljust(512, b'\0')
                    disk.write_bytes(marker + private + data.ljust(476, b'\0'))
                    fixture = ('sync() { :; }\npoweroff() { exit 19; }\n'
                               f'receipt=probe version=6 dual=1 desktop={layout} storage_gb=48\n' + config +
                               '\n[ "$config_ok" = 1 ] || exit 33\necho "$selection"\necho "$desktop"\n')
                    result = subprocess.run([shell, '-s'], input=fixture.encode(), cwd=work, capture_output=True, timeout=10)
                    self.assertEqual(result.returncode, 0 if data == record else 33, result.stderr)
                    self.assertEqual(result.stdout.splitlines(), [record, name.encode()] if data == record else [])
                    self.assertEqual(disk.read_bytes(), marker + bytes(512))
                    self.assertEqual((Path(work) / 'fc-renter').read_bytes(), private)

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_only_rejected_public_selection_after_erasure_can_report_config_failure(self):
        source = desktop_script(True)
        decision = source[source.index('config_ok=1'):source.index('health_pid=')]
        report = source[source.index('report="FCPV$version'):source.index('has_sheet()')]
        fixture = '''PATH=/dev/null
version=6 nonce=test bus=1 global=1 adapter=1 render=1 compute=0 dxg=1 loaded=1
viewer_config() { return "$code"; }
poweroff() { exit 19; }
uname() { echo kernel; }
timeout() { echo id-00008086-00007d55-000000a1:active; }
ubuntu() { exit 20; }
'''
        for code in (1, 33):
            script = fixture + f'code={code}\n' + decision + report
            result = subprocess.run([shell, '-s'], input=script.encode('ascii'), capture_output=True, timeout=5)
            self.assertEqual(result.returncode, 19 if code == 1 else 0, result.stderr)
            self.assertEqual(result.stdout.strip(), b'' if code == 1 else
                             b'FCPV6:test:kernel:1:1:1:1:0:1:1:1:id-00008086-00007d55-000000a1:active:config-failed')

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_only_v6_runs_an_isolated_sampler_between_erasure_and_the_final_receipt(self):
        source = desktop_script(True)
        start = source[source.index('config_ok=1'):source.index('desktop_runtime()')]
        report = source[source.index('report="FCPV$version'):source.index('has_sheet()')]
        # Only shell stubs and an ordinary file fixture. Never signal a process
        # or open a real partition, and never run PID 1 or the guest interpreter.
        start = start.replace('exec python3.12 ', 'sample ')
        report = report.replace('kill -TERM', 'request_stop -TERM')
        fixture = r'''PATH=/dev/null
bus=1 global=1 adapter=1 render=1 compute=0 dxg=1 loaded=1
nonce=11111111111111111111111111111111 receipt=/dev/sdb2 root=sda storage=sdc
exec 3</dev/null 4</dev/null 5</dev/null
viewer_config() { : >erased; echo private-selection; return "$config"; }
poweroff() { exit 19; }
uname() { echo kernel; }
timeout() { echo id-00008086-00007d55-000000a1:active; }
ubuntu() {
    if [ "$version" = 6 ]; then [ -n "$health_pid" ] || exit 20; fi
    setup_failure=mount-failed
    return 1
}
sample() {
    [ -f erased ] && IFS= read -r provided || exit 21
    if ( : <&3 ) || ( : <&4 ) || ( : <&5 ); then exit 22; fi
    printf '%s\n%s\n' "$*" "$provided" >observed
    echo unexpected-stdout
    echo unexpected-stderr >&2
}
request_stop() { [ "$1" = -TERM ] && [ "$2" = "$health_pid" ] && echo stop; }
wait() { command wait "$1" || exit 23; echo reaped; }
'''
        for version, code in [(i, 0) for i in range(1, 7)] + [(6, 33), (6, 1)]:
            with self.subTest(version=version, code=code), tempfile.TemporaryDirectory() as work:
                marker = f'FCPV{version}:' + '1' * 32 + ':armed'
                script = fixture + f'version={version} config={code} marker={marker}\n' + start + report
                result = subprocess.run([shell, '-s'], input=script.encode('ascii'), cwd=work, capture_output=True, timeout=5)
                self.assertEqual(result.returncode, 19 if code == 1 else 0, result.stderr)
                self.assertEqual(result.stderr, b'')
                output = result.stdout.splitlines()
                observed = Path(work) / 'observed'
                if version == 6 and code != 1:
                    self.assertEqual(observed.read_bytes().splitlines(),
                                     [b'-I -S -B /health.py /dev/sdb2 sda sdc', marker.encode()])
                    self.assertEqual(output[:-1], [b'stop', b'reaped'])
                    self.assertTrue(output[-1].endswith(b':config-failed' if code == 33 else b':mount-failed'))
                else:
                    self.assertFalse(observed.exists())
                    self.assertEqual(len(output), 0 if code == 1 else 1)

    def test_blank_disk_check_reads_the_exact_extent_including_interior_bytes(self):
        source = desktop_script(True).split('guest_storage() (', 1)[1]
        code = source.split("python3.12 -I -S -B -c '", 1)[1].split("\n'", 1)[0]
        size = 8 << 20

        def check(data):
            with patch.object(sys, 'stdin', Mock(buffer=io.BytesIO(data))), patch.object(sys, 'argv', ['-c', str(size // 512)]):
                exec(code, {})

        check(bytes(size))
        for length in (size - 1, size + 1):
            with self.assertRaises(SystemExit):
                check(bytes(length))
        for offset in (0, size // 2 + 5, size - 1):
            data = bytearray(size)
            data[offset] = 1
            with self.assertRaises(SystemExit):
                check(data)

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_guest_storage_rejects_changed_disks_and_stops_on_each_failure(self):
        source = desktop_script(True)
        body = source[source.index('guest_storage()'):source.index('\nubuntu()')]
        # No external commands are reachable. The timeout stub records the
        # format request rather than executing anything from the guest.
        body = body.replace('exec 5<"/dev/$storage"', 'exec 5</dev/null')
        fixture = r'''PATH=/dev/null
storage=sda storage_gb=4 storage_seq=15 desktop=xfce
mkdir() { [ "$1" = /ubuntu/home/fc/Storage ]; }
cat() { [ "$1" = /sys/block/sda/diskseq ] && echo "$seq"; }
timeout() {
    shift
    if [ "$1" = python3.12 ]; then [ "$7" = 8388608 ] && [ "$mode" != dirty ]; return; fi
    echo "$*"
    [ "$mode" != format ]
}
mount() { [ "$1" != -o ] || return 0; echo "mount $*"; [ "$mode" != mount ]; }
chown() { echo "chown $*"; }
chmod() { echo "chmod $*"; }
''' + body
        expected = ['chroot /ubuntu /usr/sbin/mkfs.ext4 -q -m 0 -E nodiscard /proc/self/fd/5',
                    'mount -t ext4 -o rw,nosuid,nodev /proc/self/fd/5 /ubuntu/home/fc/Storage',
                    'chown 1000:1000 /ubuntu/home/fc/Storage', 'chmod 700 /ubuntu/home/fc/Storage']
        for mode, seq, count, stage in [('dirty', 15, 0, 'storage-check-failed'), ('changed', 16, 0, 'storage-check-failed'),
                                        ('format', 15, 1, 'storage-format-failed'), ('mount', 15, 2, 'storage-mount-failed'),
                                        ('ok', 15, 4, '')]:
            with self.subTest(mode=mode):
                script = fixture + f'\nmode={mode} seq={seq}\ndual_desktop || {{ echo "$setup_failure"; exit 1; }}\n'
                result = subprocess.run([shell, '-s'], input=script.encode('ascii'), stdout=subprocess.PIPE, timeout=5)
                self.assertEqual(result.returncode == 0, mode == 'ok')
                self.assertEqual(result.stdout.decode('ascii').splitlines(), expected[:count] + ([stage] if stage else []))

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_only_dual_guests_set_the_desktop_and_storage_on_the_unprivileged_v6_broker(self):
        for dual, desktop, gb in [(False, 'xfce', 0), (True, 'xfce', 4), (True, 'gnome', 64), (True, 'server', 48)]:
            source = desktop_script(dual)
            setup = source[source.index('dual_desktop()'):source.index('\nubuntu()')]
            setup = setup.replace('/ubuntu/etc/machine-id', 'machine-id').replace('/proc/sys/kernel/random/uuid', 'uuid')
            workload = source[source.index('workload()'):source.index('desktop_status()')]
            workload = workload.replace('4</fc-renter', '4</dev/null')
            fixture = r'''translate=$(command -v tr)
PATH=/dev/null
unset FC_PV_DESKTOP FC_PV_STORAGE_GB FC_PV_SELECTION
tr() { "$translate" "$@"; }
chown() { :; }
chmod() { :; }
mkdir() { :; }
mount() { :; }
ln() { :; }
rm() { :; }
guest_storage() { :; }
chroot() { echo "$FC_PV_DESKTOP:$FC_PV_STORAGE_GB:$FC_PV_SELECTION:$*"; }
''' + setup + workload
            fixture += '\ndual=' + source.split('\ndual=', 1)[1].splitlines()[0]
            selection = f'{roots["xfce" if desktop == "server" else desktop]}:{desktop}:4:8:{gb}'
            fixture += f'\nversion=6 desktop={desktop} storage_gb={gb} selection={selection}\n'
            fixture += '[ "$dual" != 1 ] || dual_desktop || exit 1\nworkload\n'
            with self.subTest(dual=dual, desktop=desktop), tempfile.TemporaryDirectory() as work:
                machine_id = Path(work) / 'machine-id'
                machine_id.touch()
                value = uuid.uuid4()
                (Path(work) / 'uuid').write_bytes(f'{value}\n'.encode('ascii'))
                result = subprocess.check_output([shell, '-s'], input=fixture.encode('ascii'), cwd=work, timeout=5)
                self.assertEqual(machine_id.read_bytes(), f'{value.hex}\n'.encode() if desktop == 'gnome' else b'')
                prefix = f'{desktop}:{gb}:{selection}:' if dual else ':::'
                self.assertEqual(result.decode('ascii').strip(), prefix + '/ubuntu /usr/bin/setpriv --reuid=1000 '
                                 '--regid=1000 --clear-groups --no-new-privs /usr/bin/python3 -I -S -B '
                                 '/usr/lib/wsl/desktop.py 6')

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_desktop_config_open_failure_and_scoped_broker_descriptor(self):
        source = desktop_script(True)
        body = source[source.index('workload()'):source.index('\nreport="FCPV$version')]
        # Git's sh needs POSIX mode to reproduce fatal redirection errors on exec.
        fixture = r'''if (set -o posix) 2>/dev/null; then set -o posix; fi
translate=$(command -v tr)
child=$(command -v sh)
PATH=/dev/null
version=6 dual=1 desktop=gnome storage_gb=4 selection=fixture
exec 4<&-
tr() { "$translate" "$@"; }
chown() { :; }
chmod() { :; }
mkdir() { :; }
mount() { ! ( : <&4 ) 2>/dev/null; }
ln() { :; }
rm() { [ "$1" = /fc-renter ] && ! ( : <&4 ) 2>/dev/null && removed=1; }
chroot() {
    [ "$removed" = 1 ] || return 35
    "$child" -c ': <&4 || exit 35; exit 21'
}
''' + body.replace('4</fc-renter', '4<"$record"')
        for record, expected in [('/dev/null/missing', 'config-failed'), ('/dev/null', 'arc-failed')]:
            with self.subTest(record=record):
                script = fixture + f'\nrecord={record}\ndesktop_status\necho "$status"\n'
                result = subprocess.run([shell, '-s'], input=script.encode('ascii'), capture_output=True, timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.splitlines(), [expected.encode()])

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_desktop_links_libraries_and_tools_into_ubuntu_without_replacing_files(self):
        source = (scripts / 'gpu-pv-channels.sh').read_text(encoding='ascii')
        body = source.split('desktop_runtime() {', 1)[1].split('\n}', 1)[0]
        body = body.replace('/runtime/', 'runtime/').replace('/ubuntu/', 'ubuntu/').replace('@ARC_DIRECTORY@', 'intel')
        # Record link requests only. No chroot, system files or Windows symlink privileges.
        fixture = ('''ln() {
    [ "$1" = -s ] && [ "$3" != "$blocked" ] || return 1
    printf '%s -> %s\\n' "$3" "$2"
}
mkdir() { return 0; }
desktop_runtime() {''' + body + '\n}\ndesktop_runtime\n').encode('ascii')
        with tempfile.TemporaryDirectory() as work:
            for name in ('lib/libdxcore.so', 'drivers/intel/libigc.so', 'arc-check', 'glxinfo', 'glxgears', 'server.py',
                         'egl/libEGL.so.1', 'egl/libEGL_mesa.so.0', 'egl/50_mesa.json',
                         'fastcompute-arc.desktop', 'glxgears.desktop'):
                path = Path(work) / 'runtime' / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b'#!/bin/sh\n')
                path.chmod(0o755)
            args = [shell, '-s']
            output = subprocess.check_output(args, input=fixture, cwd=work, timeout=10).decode('ascii').splitlines()
            self.assertIn('ubuntu/usr/lib/x86_64-linux-gnu/libigc.so -> /usr/lib/wsl/drivers/intel/libigc.so', output)
            self.assertIn('ubuntu/usr/lib/x86_64-linux-gnu/libdxcore.so -> /usr/lib/wsl/lib/libdxcore.so', output)
            for tool in ('glxinfo', 'glxgears', 'arc-check'):
                self.assertIn(f'ubuntu/usr/local/bin/{tool} -> /usr/lib/wsl/{tool}', output)
            self.assertIn('ubuntu/usr/share/applications/glxgears.desktop -> /usr/lib/wsl/glxgears.desktop', output)
            self.assertFalse(any('fastcompute-arc' in line for line in output))
            self.assertFalse(any('/egl/' in line for line in output))
            wayland = b'desktop=gnome\n' + fixture
            links = subprocess.check_output(args, input=wayland, cwd=work, timeout=10).decode('ascii').splitlines()
            self.assertIn('ubuntu/usr/share/applications/fastcompute-arc.desktop -> /usr/lib/wsl/fastcompute-arc.desktop', links)
            self.assertIn('ubuntu/usr/local/bin/arc-check -> /usr/lib/wsl/arc-check', links)
            self.assertFalse(any('/glx' in line or '/egl/' in line for line in links))
            (Path(work) / 'runtime' / 'fastcompute-arc.desktop').unlink()
            with self.assertRaises(subprocess.CalledProcessError):
                subprocess.check_output(args, input=wayland, cwd=work, timeout=10)
            blocked = b'blocked=ubuntu/usr/lib/x86_64-linux-gnu/libigc.so\n'
            with self.assertRaises(subprocess.CalledProcessError):
                subprocess.check_output(args, input=blocked + fixture, cwd=work, timeout=10)
            (Path(work) / 'runtime' / 'glxinfo').unlink()
            with self.assertRaises(subprocess.CalledProcessError):
                subprocess.check_output(args, input=fixture, cwd=work, timeout=10)
            server = b'desktop=server\n' + fixture
            links = subprocess.check_output(args, input=server, cwd=work, timeout=10).decode('ascii').splitlines()
            self.assertIn('ubuntu/usr/local/bin/arc-check -> /usr/lib/wsl/arc-check', links)
            for name in ('libEGL.so.1', 'libEGL_mesa.so.0'):
                self.assertIn(f'ubuntu/usr/lib/x86_64-linux-gnu/{name} -> /usr/lib/wsl/egl/{name}', links)
            self.assertIn('ubuntu/usr/share/glvnd/egl_vendor.d/50_mesa.json -> /usr/lib/wsl/egl/50_mesa.json', links)
            self.assertFalse(any('/glx' in line or '/applications/' in line for line in links))
            with self.assertRaises(subprocess.CalledProcessError):
                subprocess.check_output(args, input=b'blocked=ubuntu/usr/lib/x86_64-linux-gnu/libEGL.so.1\n' + server,
                                        cwd=work, timeout=10)
            (Path(work) / 'runtime' / 'egl' / '50_mesa.json').unlink()
            with self.assertRaises(subprocess.CalledProcessError):
                subprocess.check_output(args, input=server, cwd=work, timeout=10)
            (Path(work) / 'runtime' / 'egl' / '50_mesa.json').write_bytes(b'fixture')
            (Path(work) / 'runtime' / 'server.py').unlink()
            with self.assertRaises(subprocess.CalledProcessError):
                subprocess.check_output(args, input=server, cwd=work, timeout=10)

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_only_a_clean_desktop_exit_can_report_a_successful_disconnect(self):
        source = (scripts / 'gpu-pv-channels.sh').read_text(encoding='ascii')
        body = source[source.index('guest_failure()'):source.index('report="FCPV$version')]
        fixture = ('set -e\nworkload() { printf "%b" "$output"; return "$code"; }\n' + body +
                   '\nwhile read -r code output; do desktop_status; echo "$status"; done')
        guest = runpy.run_path(str(scripts / 'gpu-pv-desktop.py'))
        cases = [(1, 'desktop-closed', 'guest-exit-1'), (0, 'desktop-closed', 'desktop-closed'),
                 (0, r'desktop-closed\n', 'desktop-closed'), (0, r'desktop-closed\000', 'guest-exit-1'),
                 (0, '', 'guest-exit-1'), (0, 'anything', 'guest-exit-1'), (143, '', 'guest-signal-15'),
                 (27, '', 'gnome-failed'), (27, 'desktop-closed', 'guest-exit-27'), (28, '', 'guest-exit-28'),
                 (27, r'\000', 'guest-exit-27'), (27, r'\n', 'guest-exit-27'),
                 (0, 'gnome-failed', 'guest-exit-1'), (0, 'terminal-failed', 'guest-exit-1'),
                 (128, '', 'guest-exit-128'), (129, '', 'guest-signal-1'), (192, '', 'guest-signal-64'),
                 (193, '', 'guest-exit-193'), (255, ':21', 'guest-exit-255'), (137, 'fake:0', 'guest-signal-9')]
        cases.extend([(31, '', 'device-access-failed'), (34, '', 'devpts-failed'),
                      (1, '', 'broker-failed'), (126, '', 'broker-failed'), (127, '', 'broker-failed')])
        for name in ('arc', 'display', 'glx', 'xfce', 'terminal', 'link', 'workspace', 'config', 'broker', 'isolation',
                     'vsock', 'auth', 'gnome-setup', 'pipewire', 'gnome-shell', 'gnome-capture', 'gnome-app',
                     'gnome-viewer', 'gnome-input'):
            code = guest[name.upper().replace('-', '_') + '_FAILED']
            cases.extend([(code, '', name + '-failed'), (code, 'desktop-closed', f'guest-exit-{code}')])
        rows = ''.join(f'{code} {output}\n' for code, output, _ in cases)
        for dual, name in [(0, 'xfce'), (1, 'gnome'), (1, 'xfce'), (1, 'server')]:
            selection = f'{roots["xfce" if name == "server" else name]}:{name}:4:8:48'
            script = f'dual={dual} selection={selection}\n' + fixture
            results = subprocess.check_output([shell, '-c', script], input=rows.encode('ascii'), timeout=30)
            self.assertEqual(results.decode('ascii').splitlines(), [
                f'{expected}:{selection}' if dual and expected == 'desktop-closed' else expected
                for _, _, expected in cases])

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_legacy_guest_workloads_report_the_real_exit_or_signal_not_partial_output(self):
        source = desktop_script(False)
        body = source[source.index('guest_failure()'):source.index('has_sheet()')]
        fixture = '''PATH=/dev/null
nonce=fixture bus=1 global=1 adapter=1 render=1 compute=0 dxg=1 loaded=1 config_ok=1
uname() { echo kernel; }
timeout() { echo id-00008086-00007d55-000000a1:active; }
ubuntu() { :; }
workload() { echo partial; return "$code"; }
for version in 3 4 5; do
    for code in 1 21 128 129 139 192 193 255; do
''' + body.replace('3>/ram/sheet.bgrx', '3>/dev/null') + '    done\ndone\n'
        records = subprocess.check_output([shell, '-s'], input=fixture.encode('ascii'), timeout=10).decode('ascii')
        self.assertEqual([s.rsplit(':', 1)[1] for s in records.splitlines()],
                         ['guest-exit-1', 'guest-exit-21', 'guest-exit-128', 'guest-signal-1', 'guest-signal-11',
                          'guest-signal-64', 'guest-exit-193', 'guest-exit-255'] * 3)

    @unittest.skipUnless(shell, 'Needs a local POSIX shell')
    def test_guest_only_accepts_the_matching_trial_for_picture_output(self):
        source = (scripts / 'gpu-pv-channels.sh').read_text(encoding='ascii')
        subprocess.run([shell, '-n'], input=source.encode(), check=True, timeout=5)
        # Execute only the receipt predicate, never PID 1's device operations.
        predicate = source.split('has_sheet() {', 1)[1].split('\n}', 1)[0]
        prefix = 'd3d12-arc:65536:' + '0' * 64 + ':motion-3:'
        suffix = '-3:orbit-320x200:' + 'a' * 64
        v4 = prefix + 'circuit-21' + suffix
        v5 = prefix + 'pointer-24-150:circuit-19' + suffix
        cases = (
            (4, v4, True), (4, v5, False), (5, v4, False), (5, v5, True),
            (6, v4, False), (6, v5, False), (6, 'desktop-closed', False),
            (5, v5.replace('24-150', '40-134'), True),
            (5, v5.replace('24-150', '23-150'), False), (5, v5.replace('24-150', '24-151'), False),
            (5, v5.replace('circuit-19', 'circuit-21'), False),
            (5, v5[:-1], False), (5, v5[:-1] + 'A', False), (5, v5 + '\ninvalid', False))
        # Feed one script on stdin: Git for Windows sh splits unquoted newlines in argv.
        check = 'has_sheet() {' + predicate + '\n}\n'
        check += ''.join(f'version={version}; status={shlex.quote(status)}; has_sheet; echo "$?"\n'
                         for version, status, _ in cases)
        results = subprocess.check_output([shell, '-s'], input=check.encode('ascii'), timeout=30).splitlines()
        self.assertEqual(len(results), len(cases))
        for (version, status, expected), result in zip(cases, results):
            with self.subTest(version=version, status=status):
                self.assertEqual(result, b'0' if expected else b'1')


if __name__ == '__main__':
    unittest.main()

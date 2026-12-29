"""Build an offline Linux GPU probe or a private, same-PC desktop template.

Windows lab only: python -B scripts\\gpu-pv-channels.py <ubuntu-26.04.1-desktop-amd64.iso>
              or: python -B scripts\\gpu-pv-channels.py --azure-linux <verified-rpm-directory>
Optional: add --ubuntu-gl <authorized-local-nuget-directory> for the same-PC Arc workload.
Add --game-render for the offline keyboard game and still, or --renter-view for live input.
--app-desktop also needs the pinned Ubuntu mesa-utils-bin .deb beside the NuGets.
Add --with-gnome for the shared desktop/server probe, both roots and disposable guest storage.
It also needs the pinned libegl1 and libegl-mesa0 .debs in that same directory.
Rebuilding the same candidate adds disks by hash and never replaces the previous set.
It is for the private installer builder. Never distribute the resulting disks.
Requires pyfatfs and the lab's qemu-img. No elevation, disk mounting or VM startup.
"""
import argparse
import gzip
import hashlib
import lzma
import os
from pathlib import Path
import shutil
import stat
import struct
import subprocess
import tempfile
import uuid
import zipfile
import zlib

from pyfatfs.PyFat import PyFat
from pyfatfs.PyFatFS import PyFatFS


# Ubuntu 26.04.1 Desktop amd64, from the signed SHA256SUMS, and the private Windows lab tool.
ISO_SHA = '601e30fbf5d97759367c632e2c33630665039b7e2158fd068403da3ccf1bda1f'
IMG_SHA = '949ded007d8162572918b837a25b10ee6e659d47198cadfabb018542ac617e2b'
# Exact Microsoft Azure Linux 3.0 base RPMs, checked against the signed packages.
AZURE_RPMS = {
    'shim-16.1-2.azl3': '51721cfc553def546ec48ea24526da493f199accc105e7d84d27d8bd41c2c775',
    'grub2-efi-binary-2.06-29.azl3': '617bae76afd7fcf4dcd7d7b51de9b3ad5d1ac307771ed3dfbc58d74605e2cec0',
    'kernel-6.6.165.1-1.azl3': 'a2fd39c3af828a2a95b52f5f25b983494dd7505c70e3996297339f88d26ca986',
    'busybox-1.36.1-30.azl3': 'a91f4302a12997703cd2bcede0f5291b5d94299c158c02a3d564d6041703749f',
    'glibc-2.38-21.azl3': 'b09327e6f7df8099c76005cf4db7d0bfe10ee0d4aa572db5a2f21d0f46fafee0',
    'python3-3.12.16-2.azl3': '1cf36a3f35a5cd95596ba4e771db300af3ddaeed7735564b2ab412dbabd8a5f1',
    'python3-libs-3.12.16-2.azl3': '38ad84992ec45c2ebcfbaf2d98846288b67955f0830883268cfa4e3fbb921cea',
}
# Private, same-machine test only. Never include the runtime or generated disks in a release.
UBUNTU_SHA = '0a520c86c934eb509139f31d41dafcc4b4b39698222b7a7d765be75f2bf30c93'
GNOME_SHA = '261c12e569fe0be015c823dfc1e6b1e4c58cb176dfdc059b2ad1fa63ae11b3dd'
ARC_DIRECTORY = 'iigd_dch.inf_amd64_bf43ea4557757f0a'
ARC_LIBS = {
    'libigd12umd64.so': '9f05a4cb457e0a28702aceff50dd78b0070e82c61f1434be14f805d89b61d7cf',
    'libigd12um64xeh.so': '2b5d5be91afbb5c1bb9c81c0588a0aa63c43c6f849d5d2c77a5237f9c44d1398',
    'libigd12um64xe2.so': 'e66077a69364011736645ee47cd80597341e3c67072538aaab98ae06bcbaf764',
    'libigd12dxva64.so': '4cf10f2f4c24457fc8ebddebcada8a81603c25e3ce68a4160e255e540d8b20c9',
    'libigdgmm_w.so.12': '551a9f70049e851641f57093e6443bf4af801c809fd2286199b3a08d90cdc188',
    'libigdgmm2_w.so.2': '39b696a0f8669916edc998958fab62014a920ef09a053484aef1977ecfc1e2a3',
    'libigdgmmstaging_w.so.0': '743bcf46760b4459c3a1a94602e01a5ffbecb5aaebc5afdf17ca45f90ce79f30',
    'libUniversalAdapter64.so': 'b484b70d0acf115f28102c66c6e37a6a0e2bbb2b2449780925813679960fa221',
    'libigc.so': '6dfbfdb167b5e7d5e77f77aefd21e5eb6ad074d6987a7ba7400e1c12631de894',
    'libLLVM-14.so': 'c72edba3b8105b3768a28ef23b0843d09d4fe6b837d2db4b305f444e589ffd5d',
}
# Complete the installed driver's [igfx.UserMode_WSL] set for desktop applications.
DESKTOP_ARC_LIBS = {
    'libigdfcl.so': '31f24a86168ef4c7833dbaf8bb2616f9192ee6edfc8626b5fff0aa7232d5e158',
    'libopencl-clang2.so.14': '85e49e903fd0fbfac5463372e9fb495af3b3740b05c682602d30c702e428355f',
    'libwsl_compute_helper.so': 'ca8dfe97fa1423f62357c2aa23b1259ce3776901fe11e67fb1aaeaee5f44a89b',
}
# Ubuntu resolute amd64, from the signed archive's package index.
MESA_UTILS = 'mesa-utils-bin_9.0.0-2build1_amd64.deb'
MESA_UTILS_SHA = '4e42fc1a66d99522d50fbcade6c01ec66da7afce8931c4870fcd44c835bd4377'
# Match the small root's libglvnd0 and mesa-libgallium, not the older GNOME Mesa.
EGL_DISPATCH = 'libegl1_1.7.0-3_amd64.deb'
EGL_DISPATCH_SHA = 'cf2a6549bbc4339671901bde97c0ca41c380c5783179ef68977bf86151f03766'
EGL_MESA = 'libegl-mesa0_26.2.4-1ubuntu1~26.04.1_amd64.deb'
EGL_MESA_SHA = '27b9681671621096e8f39f0a7ae2b1608e3e359ed0b47d6dfa62fe3174fdea21'
DX_PACKAGES = {
    'microsoft.direct3d.linux.1.611.1-81528511.nupkg': (
        '2a0e23e4b1755f1a9c639a5115063db123ad172120d36520ff2aa962c50973f4',
        ['x64/libd3d12.so', 'x64/libd3d12core.so']),
    'microsoft.dxcore.linux.amd64fre.10.0.26100.1-240331-1435.ge-release.nupkg': (
        'a79ac04e0e81ddd4fb8a85ec679a08572b889c4553ec2552c3d0b646b950e9d4', ['libDXCore.so']),
}
TAR = Path(os.environ['SystemRoot']) / 'System32' / 'tar.exe'
MIB = 1 << 20
ROOT_SIZE = 3903739 * 4096
GNOME_ROOT_SIZE = 32209108992
GRUB = b"""set timeout=0
menuentry 'FastCompute - offline GPU-PV device check' {
    linux /vmlinuz rdinit=/fc-probe console=tty0 console=ttyS0,115200n8 panic=5
    initrd /initrd /probe
}
"""


def sha256(file):
    with file.open('rb') as data:
        return hashlib.file_digest(data, 'sha256').hexdigest()


def initramfs(entries):
    archive = bytearray()
    for inode, (path, body, mode) in enumerate([*entries, ('TRAILER!!!', b'', 0)], 1):
        name = path.encode('ascii') + b'\0'
        fields = (inode, mode, 0, 0, 1, 0, len(body), 0, 0, 0, 0, len(name), 0)
        archive.extend(b'070701' + b''.join(b'%08x' % i for i in fields) + name)
        archive.extend(bytes(-len(archive) % 4))
        archive.extend(body)
        archive.extend(bytes(-len(archive) % 4))
    return bytes(archive)


def member(source, name):
    blob = source if isinstance(source, bytes) else None
    data = subprocess.check_output([TAR, '-xOf', '-' if blob is not None else source, name], input=blob, timeout=90)
    if not data:
        raise ValueError(f'Empty image member: {name}')
    return data


def ubuntu_package(directory, name, digest):
    package = (directory / name).read_bytes()
    if hashlib.sha256(package).hexdigest() != digest:
        raise ValueError(f'Unexpected Ubuntu package: {name}')
    return member(package, 'data.tar.zst')


def server_egl_files(directory):
    dispatch = ubuntu_package(directory, EGL_DISPATCH, EGL_DISPATCH_SHA)
    mesa = ubuntu_package(directory, EGL_MESA, EGL_MESA_SHA)
    yield 'runtime/egl', b'', 0o40755
    for archive, path, name in (
            (dispatch, './usr/lib/x86_64-linux-gnu/libEGL.so.1.1.0', 'libEGL.so.1'),
            (dispatch, './usr/share/doc/libegl1/copyright', 'libegl1-copyright'),
            (mesa, './usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0.0.0', 'libEGL_mesa.so.0'),
            (mesa, './usr/share/glvnd/egl_vendor.d/50_mesa.json', '50_mesa.json'),
            (mesa, './usr/share/doc/libegl-mesa0/copyright', 'libegl-mesa0-copyright')):
        yield f'runtime/egl/{name}', member(archive, path), 0o100644


def mesa_files(directory):
    archive = ubuntu_package(directory, MESA_UTILS, MESA_UTILS_SHA)
    for tool in ('glxinfo', 'glxgears'):
        yield f'runtime/{tool}', member(archive, f'./usr/bin/{tool}.x86_64-linux-gnu'), 0o100755
    yield 'runtime/mesa-utils-copyright', member(archive, './usr/share/doc/mesa-utils-bin/copyright'), 0o100644
    yield 'runtime/glxgears.desktop', b"""[Desktop Entry]
Type=Application
Name=3D Gears
Exec=glxgears
Icon=applications-graphics
Terminal=false
Categories=Graphics;
""", 0o100644


def gl_files(directory, *, desktop=False):
    driver = Path(os.environ['SystemRoot']) / 'System32' / 'DriverStore' / 'FileRepository' / ARC_DIRECTORY
    dest = f'runtime/drivers/{ARC_DIRECTORY}'
    for path in ('base', 'ubuntu', 'ram', 'runtime', 'runtime/lib', 'runtime/drivers', dest):
        yield path, b'', 0o40755
    driver_libs = ARC_LIBS | DESKTOP_ARC_LIBS if desktop else ARC_LIBS
    for name, digest in driver_libs.items():
        body = (driver / name).read_bytes()
        if hashlib.sha256(body).hexdigest() != digest:
            raise ValueError(f'Expected the matching installed Intel 32.0.101.8425 driver: {name}')
        yield f'{dest}/{name}', body, 0o100644
    if desktop:
        # These two ELF SONAMEs differ from their filenames in the Windows catalog.
        yield f'{dest}/libigdfcl.so.2', b'libigdfcl.so', 0o120777
        yield f'{dest}/libigdgmmstaging_w.so.1', b'libigdgmmstaging_w.so.0', 0o120777
    for name, (digest, libs) in DX_PACKAGES.items():
        with (directory / name).open('rb') as package:
            if hashlib.file_digest(package, 'sha256').hexdigest() != digest:
                raise ValueError(f'Unexpected DirectX package: {name}')
            with zipfile.ZipFile(package) as archive:
                for lib in libs:
                    yield 'runtime/lib/' + Path(lib).name.lower(), archive.read('build/native/lib/' + lib), 0o100644
    yield 'runtime/lib/libD3D12Core.so', b'libd3d12core.so', 0o120777
    yield 'runtime/lib/libDXCore.so', b'libdxcore.so', 0o120777
    yield 'runtime/gl.py', Path(__file__).with_name('gpu-pv-gl.py').read_bytes(), 0o100644


def ubuntu_root(qemu_img, output, *, gnome=False):
    # Only the clean ext4 filesystem from the pinned stock image. No bootloader, overlays or user disks.
    local = Path(os.environ['LOCALAPPDATA']) / 'FastCompute'
    if gnome:
        base = local / 'test' / 'desktop-iso' / 'images' / 'fc-ubuntu2604-desktop-v2.qcow2'
        expected, offset, size = GNOME_SHA, 2097152, GNOME_ROOT_SIZE
    else:
        base = local / 'images' / 'fc-ubuntu2604-v2.qcow2'
        expected, offset, size = UBUNTU_SHA, 2324480 * 512, ROOT_SIZE
    if sha256(base) != expected:
        raise ValueError('Expected the verified lab Ubuntu 26.04 v2 base, not a rental disk')
    source = (f'driver=raw,offset={offset},size={size},file.driver=qcow2,'
              f'file.file.driver=file,file.file.filename={str(base).replace(",", ",,")}')
    target = f'driver=vhdx,file.driver=file,file.filename={str(output).replace(",", ",,")}'
    subprocess.run([qemu_img, 'convert', '--image-opts', '-O', 'vhdx', '-o',
                    'subformat=dynamic,block_size=1048576', source, output], check=True, timeout=180)
    subprocess.run([qemu_img, 'compare', '-q', '--image-opts', source, target], check=True, timeout=180)
    if sha256(base) != expected:
        raise ValueError('Ubuntu base changed during conversion')
    return sha256(output)


def azure_boot(directory, disk, script, runtime, game_render, renter_view=False, *, desktop=False, with_gnome=False):
    rpms = {}
    for package, digest in AZURE_RPMS.items():
        path = directory / f'{package}.x86_64.rpm'
        if sha256(path) != digest:
            raise ValueError(f'Unexpected Azure Linux RPM: {path.name}')
        rpms[package.rsplit('-', 2)[0]] = path

    release = '6.6.165.1-1.azl3'
    disk.writebytes('EFI/boot/bootx64.efi', member(rpms['shim'], './boot/efi/EFI/BOOT/bootx64.efi'))
    disk.writebytes('EFI/boot/grubx64.efi', member(rpms['grub2-efi-binary'], './boot/efi/EFI/BOOT/grubx64.efi'))
    disk.writebytes('vmlinuz', member(rpms['kernel'], f'./boot/vmlinuz-{release}'))
    disk.makedirs('boot/grub2')
    disk.writebytes('boot/grub2/grub.cfg', GRUB.replace(b'linux ', b'linuxefi ').replace(
        b'initrd /initrd /probe', b'initrdefi /probe'))

    # Use only the matching signed module. Never install it on the host or into another kernel.
    module = member(rpms['kernel'], f'./lib/modules/{release}/kernel/drivers/hv/dxgkrnl/dxgkrnl.ko.xz')
    stdlib = 'usr/lib/python3.12'
    entries = [(d, b'', 0o40755) for d in ('bin', 'lib64', 'usr', 'usr/bin', 'usr/lib', stdlib,
                                          f'{stdlib}/encodings', f'{stdlib}/collections', f'{stdlib}/lib-dynload',
                                          'dev', 'proc', 'sys')]
    busybox = member(rpms['busybox'], './sbin/busybox')
    entries.extend([
        ('fc-probe', script, 0o100755),
        ('dxgkrnl.ko', lzma.decompress(module), 0o100644),
        ('dxg.py', Path(__file__).with_name('gpu-pv-dxg.py').read_bytes(), 0o100644),
        ('bin/busybox', busybox, 0o100755),
        ('lib64/ld-linux-x86-64.so.2', member(rpms['glibc'], './usr/lib/ld-linux-x86-64.so.2'), 0o100755),
        ('usr/bin/python3.12', member(rpms['python3'], './usr/bin/python3.12'), 0o100755),
        ('usr/lib/libpython3.12.so.1.0', member(rpms['python3-libs'], './usr/lib/libpython3.12.so.1.0'), 0o100644),
    ])
    for applet in 'sh cat dd insmod mkdir mount poweroff sleep sync timeout tr uname'.split():
        entries.append((f'bin/{applet}', b'busybox', 0o120777))
    for lib in ('libc.so.6', 'libm.so.6'):
        entries.append((f'usr/lib/{lib}', member(rpms['glibc'], f'./usr/lib/{lib}'), 0o100644))
    modules = ['os.py', 'codecs.py', 'struct.py', 'collections/__init__.py', 'collections/abc.py',
               '_collections_abc.py', 'keyword.py', 'operator.py', 'reprlib.py']
    modules.extend(f'encodings/{name}.py' for name in ('__init__', 'aliases', 'ascii', 'latin_1', 'utf_8'))
    modules.extend(f'lib-dynload/{name}.cpython-312-x86_64-linux-gnu.so' for name in ('array', 'fcntl', '_struct'))
    for name in modules:
        path = f'{stdlib}/{name}'
        entries.append((path, member(rpms['python3-libs'], f'./{path}'), 0o100644))
    if runtime:
        entries.extend(gl_files(runtime, desktop=desktop))
        if game_render or renter_view:
            entries.append(('runtime/play.py', Path(__file__).with_name('gpu-pv-play.py').read_bytes(), 0o100644))
        if desktop:
            entries.extend(mesa_files(runtime))
            entries.append(('health.py', Path(__file__).with_name('gpu-pv-health.py').read_bytes(), 0o100600))
            entries.append(('runtime/desktop.py', Path(__file__).with_name('gpu-pv-desktop.py').read_bytes(), 0o100644))
            if with_gnome:
                entries.extend(server_egl_files(runtime))
                entries.append(('runtime/gnome.py', Path(__file__).with_name('gpu-pv-gnome.py').read_bytes(), 0o100644))
                entries.append(('runtime/server.py', Path(__file__).with_name('gpu-pv-server.py').read_bytes(), 0o100644))
                entries.append(('runtime/fastcompute-arc.desktop', b"""[Desktop Entry]
Type=Application
Name=FastCompute GPU Check
Comment=Check Intel Arc and move a ball with the GPU
Exec=/usr/bin/python3 -I -B /usr/lib/wsl/gnome.py --graphics
Icon=video-display-symbolic
Terminal=false
Categories=Graphics;
Keywords=GPU;Intel;Arc;OpenGL;
""", 0o100644))
            entries.append(('runtime/arc-check', b'#!/bin/sh\nexec /usr/bin/python3 -I -S -B /usr/lib/wsl/desktop.py --check\n',
                            0o100755))
        if renter_view or desktop:
            entries.append(('runtime/link.py', Path(__file__).with_name('gpu-pv-link.py').read_bytes(), 0o100644))
            # Check the new applets in the pinned BusyBox name table, not the host's PATH.
            applets = ['grep', 'rm', 'wc']
            if desktop:
                applets.append('ln')
            for applet in applets:
                if b'\0' + applet.encode('ascii') + b'\0' not in busybox:
                    raise ValueError(f'Missing Azure Linux BusyBox applet: {applet}')
                entries.append((f'bin/{applet}', b'busybox', 0o120777))
        for applet in ('chroot', 'chown', 'chmod'):
            entries.append((f'bin/{applet}', b'busybox', 0o120777))
    disk.writebytes('probe', gzip.compress(initramfs(entries), mtime=0))


def boot_partition(source, esp, nonce, azure, runtime=None, game_render=False, renter_view=False, *,
                   desktop=False, desktop_roots=None):
    size = (256 if runtime else 128) * MIB
    esp.touch(exist_ok=False)
    fat = PyFat()
    fat.mkfs(str(esp), PyFat.FAT_TYPE_FAT32, size=size, label='FCPVLAB')
    fat.close()
    script = Path(__file__).with_name('gpu-pv-channels.sh').read_text(encoding='ascii')
    script = script.replace('@RESULT_START@', str((MIB + size) // 512))
    script = script.replace('@ROOT_SECTORS@', str(ROOT_SIZE // 512)).replace('@ARC_DIRECTORY@', ARC_DIRECTORY)
    script = script.replace('@WITH_GNOME@', '1' if desktop_roots else '0')
    for name in ('xfce', 'gnome'):
        script = script.replace(f'@{name.upper()}_ROOT_HASH@', desktop_roots[name] if desktop_roots else '')
    script = script.replace('@GNOME_ROOT_SECTORS@', str(GNOME_ROOT_SIZE // 512))
    script = script.replace('@NONCE@', nonce).encode('ascii')
    with PyFatFS(str(esp)) as disk:
        disk.makedirs('EFI/boot')
        if azure:
            azure_boot(source, disk, script, runtime, game_render, renter_view, desktop=desktop, with_gnome=bool(desktop_roots))
            return
        disk.makedirs('boot/grub')
        for name in ('EFI/boot/bootx64.efi', 'EFI/boot/grubx64.efi', 'casper/vmlinuz', 'casper/initrd'):
            disk.writebytes(name.removeprefix('casper/'), member(source, name))
        disk.writebytes('boot/grub/grub.cfg', GRUB)
        disk.writebytes('probe', initramfs([('fc-probe', script, 0o100755)]))


def write_disk(raw, esp, nonce, azure, runtime=None, game_render=False, renter_view=False, *, desktop=False):
    # GPT: a firmware partition and a 1 MiB private result partition. Never mount either on Windows.
    result = (MIB + esp.stat().st_size) // 512
    end = result + 4096 - 1
    disk_id = uuid.uuid4().bytes_le
    table = bytearray(128 * 128)
    for index, (kind, start, stop, name) in enumerate([
            ('c12a7328-f81f-11d2-ba4b-00a0c93ec93b', 2048, result - 1, 'EFI'),
            ('0fc63daf-8483-4772-8e79-3d69d8477de4', result, result + 2047, 'FCPV')]):
        struct.pack_into('<16s16sQQQ72s', table, index * 128, uuid.UUID(kind).bytes_le,
                         uuid.uuid4().bytes_le, start, stop, 0, name.encode('utf-16-le'))
    with raw.open('xb') as image:
        image.truncate((end + 1) * 512)
        image.seek(446)
        image.write(struct.pack('<B3sB3sII', 0, b'\0\2\0', 0xee, b'\xff' * 3, 1, end))
        image.seek(510)
        image.write(b'\x55\xaa')
        for here, other, entries in [(1, end, 2), (end, 1, end - 32)]:
            header = bytearray(struct.pack('<8sIIIIQQQQ16sQIII', b'EFI PART', 0x10000, 92, 0, 0, here,
                                           other, 34, end - 33, disk_id, entries, 128, 128, zlib.crc32(table)))
            struct.pack_into('<I', header, 16, zlib.crc32(header))
            image.seek(here * 512)
            image.write(header)
            image.seek(entries * 512)
            image.write(table)
        image.seek(MIB)
        with esp.open('rb') as source:
            shutil.copyfileobj(source, image)
        image.seek(result * 512)
        version = 6 if desktop else 5 if renter_view else 4 if game_render else 3 if runtime else 2 if azure else 1
        image.write(f'FCPV{version}:{nonce}:armed'.encode('ascii'))


def publish_candidate(destination, disks):
    def reparse(info):
        return getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT

    for folder in (destination.parent, destination):
        folder.mkdir(exist_ok=True)
        info = folder.lstat()
        if not stat.S_ISDIR(info.st_mode) or reparse(info):
            raise ValueError('Expected a local, unlinked candidate directory')

    pending = []
    for source, digest in disks:
        target = destination / f'FastCompute-PV-{digest}.vhdx'
        try:
            info = target.lstat()
        except FileNotFoundError:
            pending.append((source, target))
        else:
            if (not stat.S_ISREG(info.st_mode) or reparse(info) or info.st_nlink != 1
                    or sha256(target) != digest):
                raise ValueError(f'Conflicting candidate disk: {target.name}')

    # LOCALAPPDATA Temp and the candidate share a volume. Link without
    # replacement, probe last; TemporaryDirectory removes only our work names.
    for source, target in pending:
        os.link(source, target)


def build(source, azure=False, runtime=None, game_render=False, renter_view=False, *, desktop=None, with_gnome=False):
    if with_gnome and desktop is None:
        raise ValueError('--with-gnome requires --app-desktop')
    if desktop is not None and (not isinstance(desktop, uuid.UUID) or desktop.version != 4
                                or game_render or renter_view or not (azure and runtime)):
        raise ValueError('Private Ubuntu needs one unique desktop candidate, signed kernel and Arc runtime')
    if renter_view and (game_render or not (azure and runtime)):
        raise ValueError('--renter-view needs --azure-linux and --ubuntu-gl without --game-render')
    if game_render and not (azure and runtime):
        raise ValueError('The game and render need the signed kernel and Ubuntu Arc runtime')
    local = Path(os.environ['LOCALAPPDATA'])
    qemu_img = local / 'FastCompute' / 'vendor' / 'qemu' / 'qemu-img.exe'
    if sha256(qemu_img) != IMG_SHA or (not azure and sha256(source) != ISO_SHA):
        raise ValueError('Expected the verified lab qemu-img and an approved image source')
    nonce = uuid.uuid4().hex
    with tempfile.TemporaryDirectory(prefix='fc-pv-', dir=local / 'Temp') as work:
        esp, raw, vhdx = (Path(work) / name for name in ('efi.img', 'probe.raw', 'probe.vhdx'))
        # Linux sees ext4 sectors, not the enclosing VHDX. Pin the two verified
        # VHDX identities in the probe independently of the launcher's record.
        desktop_roots = None
        if runtime:
            root = Path(work) / 'ubuntu-root.vhdx'
            root_digest = ubuntu_root(qemu_img, root)
            if with_gnome:
                gnome_root = Path(work) / 'gnome-root.vhdx'
                gnome_digest = ubuntu_root(qemu_img, gnome_root, gnome=True)
                desktop_roots = {'xfce': root_digest, 'gnome': gnome_digest}
        boot_partition(source, esp, nonce, azure, runtime, game_render, renter_view,
                       desktop=bool(desktop), desktop_roots=desktop_roots)
        write_disk(raw, esp, nonce, azure, runtime, game_render, renter_view, desktop=bool(desktop))
        subprocess.run([qemu_img, 'convert', '-f', 'raw', '-O', 'vhdx', '-o',
                        'subformat=fixed,block_size=1048576', raw, vhdx], check=True, timeout=90)
        subprocess.run([qemu_img, 'compare', '-q', '-f', 'raw', '-F', 'vhdx', raw, vhdx],
                       check=True, timeout=90)
        digest = sha256(vhdx)
        destination = local / 'FastCompute-GpuPv' / str(desktop) if desktop else local / 'Temp'
        output = destination / f'FastCompute-PV-{digest}.vhdx'
        if desktop:
            disks = [(root, root_digest)]
            if with_gnome:
                if len({digest, root_digest, gnome_digest}) != 3:
                    raise ValueError('Expected a distinct probe and two different desktop roots')
                disks.append((gnome_root, gnome_digest))
            publish_candidate(destination, [*disks, (vhdx, digest)])
        else:
            if runtime:
                root_output = destination / f'FastCompute-PV-{root_digest}.vhdx'
                root.rename(root_output)
                if not renter_view:
                    print(f'Offline Ubuntu root: {root_output}')
            vhdx.rename(output)
    if desktop:
        extra = f' {gnome_digest}' if with_gnome else ''
        print(f'FCPV6 {desktop} {digest} {root_digest}{extra}')
        return
    if renter_view:
        print(fr'node .\scripts\gpu-pv-viewer.js --live --probe {digest} --root {root_digest}')
        return
    print(f'Offline probe only: {output}')
    extra = f' -RootSha256 {root_digest}' if runtime else ''
    if game_render:
        extra += ' -GameRender'
    print(fr'powershell.exe -NoProfile -File .\scripts\gpu-pv-test.ps1 -ProbeSha256 {digest}{extra}')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--azure-linux', action='store_true', help='Use the pinned Azure Linux RPMs instead of Ubuntu')
    parser.add_argument('--ubuntu-gl', type=Path, help='Local-only test using authorized DirectX packages and the installed Arc driver')
    trial = parser.add_mutually_exclusive_group()
    trial.add_argument('--game-render', action='store_true', help='Also play Circuit Run and render Orbit via the guest viewer')
    trial.add_argument('--renter-view', action='store_true', help='Play Circuit Run and render Orbit from the live renter viewer')
    trial.add_argument('--app-desktop', type=uuid.UUID, metavar='CANDIDATE', help='Prepare a private XFCE desktop for one local build')
    parser.add_argument('--with-gnome', action='store_true', help='Include GNOME and Server; require a third, blank storage disk')
    parser.add_argument('source', type=Path)
    args = parser.parse_args(argv)
    if args.ubuntu_gl and not args.azure_linux:
        parser.error('--ubuntu-gl requires the signed --azure-linux kernel')
    if args.game_render and not args.ubuntu_gl:
        parser.error('--game-render requires --ubuntu-gl')
    if args.renter_view and not args.ubuntu_gl:
        parser.error('--renter-view requires --azure-linux and --ubuntu-gl')
    if args.app_desktop and not args.ubuntu_gl:
        parser.error('--app-desktop requires --azure-linux and --ubuntu-gl')
    if args.with_gnome and not args.app_desktop:
        parser.error('--with-gnome requires --app-desktop')
    build(args.source.resolve(strict=True), args.azure_linux, args.ubuntu_gl, args.game_render, args.renter_view,
          desktop=args.app_desktop, with_gnome=args.with_gnome)


if __name__ == '__main__':
    main()

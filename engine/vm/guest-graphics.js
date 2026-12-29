'use strict';
// Only for the trusted loopback preview. The installed renderer does not implement Windows Venus.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const paths = require('./paths');
const { hashFile } = require('./base-image');
const { powershell } = require('../winutil');

const device = 'virtio-gpu-gl-pci,xres=1600,yres=900,blob=on,hostmem=1G,venus=on';
const binaries = {
  'qemu-system-x86_64.exe': '391a5fbc151f66d549935fe1d5ccb69b93cc54ca838d6680e0594436ae59787c',
  'qemu-img.exe': '949ded007d8162572918b837a25b10ee6e659d47198cadfabb018542ac617e2b',
  'libvirglrenderer-1.dll': '2ef5963fdf4ab9da4b3cfbed38a3362f477ab4fb61009d39705e42280a12a795',
};

async function preflight(dir, ramGb, base) {
  if (process.platform !== 'win32' || !process.env.FASTCOMPUTE_VENDOR || !process.env.FASTCOMPUTE_IMAGES
    || process.env.FASTCOMPUTE_PREPARE_IMAGES !== '0' || process.env.FASTCOMPUTE_QEMU_LOWRIGHTS === '0'
    || base !== require('./ubuntu-image').imagePath('ubuntu2604')
    || fs.existsSync(path.join(path.dirname(process.execPath), 'resources', 'app.asar'))) {
    throw new Error('Guest graphics require a dedicated development runtime and prepared offline images.');
  }
  for (const [name, expected] of Object.entries(binaries)) {
    const file = path.join(paths.qemuDir(), name);
    if (!fs.lstatSync(file).isFile() || await hashFile(file, 'sha256') !== expected) {
      throw new Error(`Guest graphics: unrecognized ${name}`);
    }
  }
  const arc = await powershell(`
    $ErrorActionPreference = 'Stop'
    $cards = @(Get-CimInstance Win32_VideoController)
    if ($cards.Count -eq 1 -and $cards[0].PNPDeviceID -match 'VEN_8086&DEV_7D55' -and
        !(Get-Process -Name qemu-system-x86_64 -ErrorAction SilentlyContinue)) { 'ready' }`);
  const disk = fs.statfsSync(dir);
  if (arc !== 'ready' || os.freemem() <= Math.max(8, ramGb + 4) * 2 ** 30 || disk.bavail * disk.bsize <= 10 * 2 ** 30) {
    throw new Error('Guest graphics need an idle Arc 8086:7d55, free RAM and disk space.');
  }
}

async function verifyRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('The graphics process did not start.');
  const file = await powershell(`$ErrorActionPreference = 'Stop'
    (Get-Process -Id ${pid} -Module | Where-Object { $_.ModuleName -eq 'libvirglrenderer-1.dll' }).FileName`);
  const name = 'libvirglrenderer-1.dll';
  if (file.toLowerCase() !== path.join(paths.qemuDir(), name).toLowerCase() || await hashFile(file, 'sha256') !== binaries[name]) {
    throw new Error('The graphics renderer did not match the prepared runtime.');
  }
}

const selectDriver = `set -e
test -r /dev/dri/renderD128 && test -w /dev/dri/renderD128 || exit 1
set -- /usr/share/vulkan/icd.d/virtio*json
test "$#" -eq 1 && test -f "$1" || exit 1
export VK_DRIVER_FILES="$1" XDG_RUNTIME_DIR="$HOME/.cache/fc-runtime"
install -d -m 700 "$XDG_RUNTIME_DIR"
`;
const probe = `${selectDriver}timeout -k 2 35 vulkaninfo --summary`;
// XFCE's virtual X server needs a copy for presentation. Restrict it to this desktop, not other rentals.
const desktopEnv = `${selectDriver}export MESA_VK_WSI_DEBUG=sw GALLIUM_DRIVER=zink MESA_LOADER_DRIVER_OVERRIDE=zink LIBGL_KOPPER_DRI2=true\n`;

function isArc(summary) {
  return /^\s*vendorID\s*=\s*0x8086\s*$/im.test(summary) && /^\s*deviceID\s*=\s*0x7d55\s*$/im.test(summary)
    && /deviceType\s*=\s*PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU/.test(summary)
    && /deviceName\s*=\s*Virtio-GPU Venus .*Intel.*Arc/i.test(summary)
    && (summary.match(/deviceName\s*=/g) || []).length === 1 && !/llvmpipe|lavapipe|swiftshader|softpipe/i.test(summary);
}

module.exports = { device, preflight, verifyRunning, probe, isArc, desktopEnv };

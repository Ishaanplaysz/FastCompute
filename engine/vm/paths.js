'use strict';
// Electron passes the confirmed disk folder only to its engine. Leave installed
// programs and Alpine's bundled base in place even on a different drive.

const os = require('node:os');
const path = require('node:path');

function appDataDir() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'FastCompute');
}

function vendorDir() {
  return process.env.FASTCOMPUTE_VENDOR || path.join(appDataDir(), 'vendor');
}

function qemuDir() {
  return path.join(vendorDir(), 'qemu');
}

function qemuSystemExe() {
  return path.join(qemuDir(), 'qemu-system-x86_64.exe');
}

function qemuImgExe() {
  return path.join(qemuDir(), 'qemu-img.exe');
}

// Firmware (SeaBIOS etc.) shipped with the Windows QEMU build.
function qemuDataDir() {
  return path.join(qemuDir(), 'share');
}

function osStorageDir() {
  return process.env.FASTCOMPUTE_OS_STORAGE || null;
}

function downloadsDir() {
  return osStorageDir() ? path.join(osStorageDir(), 'downloads')
    : process.env.FASTCOMPUTE_DOWNLOADS || path.join(vendorDir(), 'downloads');
}

// Upstream Alpine "tiny" (tiny-cloud) cloud image the base image is built from.
const ALPINE_IMAGE = 'alpine-3.24.4-x86_64-tiny-r0.qcow2';

function alpineImage() {
  return path.join(vendorDir(), 'downloads', ALPINE_IMAGE);
}

function alpineImagesDir() {
  return process.env.FASTCOMPUTE_IMAGES || path.join(appDataDir(), 'images');
}

function imagesDir() {
  return osStorageDir() ? path.join(osStorageDir(), 'images') : alpineImagesDir();
}

module.exports = {
  appDataDir,
  vendorDir,
  qemuDir,
  qemuSystemExe,
  qemuImgExe,
  qemuDataDir,
  downloadsDir,
  osStorageDir,
  alpineImage,
  alpineImagesDir,
  imagesDir,
  ALPINE_IMAGE,
};

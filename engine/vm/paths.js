'use strict';
// Locations of FastCompute's large, machine-local files. Everything lives under
// %LOCALAPPDATA%\FastCompute so nothing big ends up in a synced project folder.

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

function downloadsDir() {
  return path.join(vendorDir(), 'downloads');
}

// Upstream Alpine "tiny" (tiny-cloud) cloud image the base image is built from.
const ALPINE_IMAGE = 'alpine-3.24.4-x86_64-tiny-r0.qcow2';

function alpineImage() {
  return path.join(downloadsDir(), ALPINE_IMAGE);
}

function imagesDir() {
  return process.env.FASTCOMPUTE_IMAGES || path.join(appDataDir(), 'images');
}

module.exports = {
  appDataDir,
  vendorDir,
  qemuDir,
  qemuSystemExe,
  qemuImgExe,
  qemuDataDir,
  downloadsDir,
  alpineImage,
  imagesDir,
  ALPINE_IMAGE,
};

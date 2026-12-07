'use strict';
// The Terms and Privacy Notice (agreed before signing in), the rules promise (agreed before every new PC) and the host
// promise (agreed every time a share is turned on). The texts live in legal/terms.txt, legal/rules.txt and
// legal/host.txt (the installer and the phone app use the same files).
// Each file says its version near the top ("Version 0.1.1", "Version 2"); a new version asks everyone again.
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'legal');
const AGE_GROUPS = ['adult', 'minor_with_parent'];

function versionOf(text, what) {
  const m = /^Version\s+([0-9][^\s|]*)/m.exec(text);
  if (!m) throw new Error(`${what} has no "Version" line`);
  return m[1];
}

let cache = null;
function load() {
  if (cache) return cache;
  const read = (name) => fs.readFileSync(path.join(DIR, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  const terms = read('terms.txt');
  const rules = read('rules.txt');
  const host = read('host.txt');
  const titled = (text, what) => {
    const [title, ...rest] = text.split('\n');
    return { version: versionOf(text, what), title: title.trim(), text: rest.filter((l) => !/^Version\s/.test(l)).join('\n').trim() };
  };
  const r = titled(rules, 'rules.txt');
  const h = titled(host, 'host.txt');
  cache = {
    termsVersion: versionOf(terms, 'terms.txt'),
    termsText: terms,
    rulesVersion: r.version,
    rulesTitle: r.title,
    rulesText: r.text,
    hostVersion: h.version,
    hostTitle: h.title,
    hostText: h.text,
  };
  return cache;
}

// The sign-in's acceptTerms: { version, ageGroup } for the Terms the person just read in the app.
function checkTerms(accept) {
  const { termsVersion } = load();
  if (!accept || typeof accept !== 'object' || accept.version !== termsVersion || !AGE_GROUPS.includes(accept.ageGroup)) {
    throw new Error('Please read and agree to the Terms first.');
  }
  return { version: termsVersion, ageGroup: accept.ageGroup };
}

// The rules promise, given right before renting a mini-PC (whole PC or RAM/CPU part) or storage.
function checkRules(agree) {
  const { rulesVersion } = load();
  if (String(agree ?? '') !== rulesVersion) throw new Error('Please agree to the FastCompute rules first.');
  return rulesVersion;
}

// The host promise, given right before turning a share on (my own PC, not a school or work PC, good cooling).
function checkHost(agree) {
  const { hostVersion } = load();
  if (String(agree ?? '') !== hostVersion) throw new Error('Please agree to the host rules first.');
  return hostVersion;
}

module.exports = { load, checkTerms, checkRules, checkHost, AGE_GROUPS };

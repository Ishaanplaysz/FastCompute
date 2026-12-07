'use strict';
// Hub errors in plain words, tagged for the app: hubOld (the hub is older than this app: status light "Updating"),
// outOfSupport (this app is too old: the update popup), blocked ('account' | 'ip': the ban screen).
function hubError(code, message, hint) {
  const text = String(message || 'The FastCompute hub had a problem.');
  if (code === 'PGRST202' || /Could not find the function|^unknown function /i.test(text)) {
    return Object.assign(new Error('FastCompute is being updated. Please try again in a few minutes.'), { hubOld: true, detail: text });
  }
  const e = new Error(text);
  if (code) e.code = code;
  if (hint === 'out_of_support' || /is out of support/i.test(text)) e.outOfSupport = true;
  if (/banned from FastCompute/i.test(text)) e.blocked = 'account';
  else if (/blocked on this internet connection/i.test(text)) e.blocked = 'ip';
  return e;
}

module.exports = { hubError };

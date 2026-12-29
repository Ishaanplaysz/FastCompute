'use strict';
// Hub errors in plain words, tagged for the app: hubOld (the hub is older than this app: status light "Updating"),
// outOfSupport (this app is too old: the update popup), tooOldToRentShare (hub v15: this app is too old to rent or
// share, everything else still works: "view only"), blocked ('account' | 'ip': the ban screen).
function hubError(code, message, hint) {
  const text = String(plainWords(message) || 'The FastCompute hub had a problem.');
  if (code === 'PGRST202' || /Could not find the function|^unknown function /i.test(text)) {
    return Object.assign(new Error('FastCompute is being updated. Please try again in a few minutes.'), { hubOld: true, detail: text });
  }
  const e = new Error(text);
  if (code) e.code = code;
  // (by the hint, or by the words: an older local hub sent no hint)
  if (hint === 'out_of_support' || /is out of support/i.test(text)) e.outOfSupport = true;
  else if (hint === 'too_old_to_rent_share' || /can[’']?t rent or share any more/i.test(text)) e.tooOldToRentShare = true;
  if (/banned from FastCompute/i.test(text)) e.blocked = 'account';
  else if (/blocked on this internet connection/i.test(text)) e.blocked = 'ip';
  return e;
}

// supabase-js passes on Node's own text when a request ran out of time (supabase-client.js sets the limit), and the
// database's own text when two calls got in each other's way (also after supabase-client.js tried again).
function plainWords(message) {
  if (/aborted due to timeout/i.test(message || '')) return 'the hub did not answer in time';
  if (/^deadlock detected|^could not serialize access/i.test(message || '')) return 'the hub is very busy, please try again';
  return message;
}

module.exports = { hubError, plainWords };

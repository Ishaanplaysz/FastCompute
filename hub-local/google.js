'use strict';
// Verifies a Google ID token with Google's tokeninfo endpoint (local test hub only;
// Supabase verifies tokens itself).

const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

async function verifyGoogleIdToken(idToken, allowedClientIds = []) {
  if (typeof idToken !== 'string' || idToken.length > 4096 || idToken.split('.').length !== 3) {
    throw new Error('bad Google token');
  }
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  if (!res.ok) throw new Error('Google rejected the sign-in token');
  const t = await res.json();
  if (!ISSUERS.has(t.iss)) throw new Error('token not issued by Google');
  if (allowedClientIds.length && !allowedClientIds.includes(t.aud)) throw new Error('token was made for a different app');
  if (!(Number(t.exp) * 1000 > Date.now())) throw new Error('sign-in token expired');
  if (String(t.email_verified) !== 'true') throw new Error('Google email is not verified');
  return { sub: t.sub, email: t.email || null, name: t.name || '', picture: t.picture || null };
}

module.exports = { verifyGoogleIdToken };

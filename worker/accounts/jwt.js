/* Signed tokens Accounts hands to apps: JWT with ES256 (P-256 + SHA-256).

   The private keys come from the SIGNING_KEYS secret: a JSON list of private JWKs, each with
   a `kid`. The first one signs; every one is published at /.well-known/jwks.json, so a key can
   be rotated without logging anyone out (add the new key first, drop the old one an hour later).

   This file is part of the kit (kit/server.js uses verifyJwt), so apps check tokens with the same code. */

const enc = new TextEncoder();
const b64url = bytes => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const b64urlBytes = s => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
};
const b64urlJson = obj => b64url(enc.encode(JSON.stringify(obj)));
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };
const SKEW_S = 60;

export class TokenError extends Error {}

// SIGNING_KEYS → { current: { kid, key }, publicJwks: [...] }. Cached per secret value.
let loaded = { raw: null, value: null };
export async function loadKeys(raw) {
  if (loaded.raw === raw && loaded.value) return loaded.value;
  if (!raw) throw new Error('SIGNING_KEYS is not set');
  const list = JSON.parse(raw);
  if (!Array.isArray(list) || !list.length) throw new Error('SIGNING_KEYS must be a non-empty JSON list');
  const keys = [];
  for (const jwk of list) {
    if (!jwk.kid || !jwk.d) throw new Error('each signing key needs kid and d');
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }, ALG, false, ['sign']);
    keys.push({ kid: jwk.kid, key, pub: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid: jwk.kid, alg: 'ES256', use: 'sig' } });
  }
  const value = { current: keys[0], publicJwks: keys.map(k => k.pub) };
  loaded = { raw, value };
  return value;
}

export async function signJwt(claims, { kid, key }) {
  const head = `${b64urlJson({ alg: 'ES256', typ: 'JWT', kid })}.${b64urlJson(claims)}`;
  const sig = new Uint8Array(await crypto.subtle.sign(SIGN, key, enc.encode(head)));
  return `${head}.${b64url(sig)}`;
}

// getKey(kid) → CryptoKey (ECDSA P-256, verify) or null.
export async function verifyJwt(token, { getKey, issuer, audience, now = Date.now() }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new TokenError('malformed token');
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1])));
  } catch { throw new TokenError('malformed token'); }
  if (header.alg !== 'ES256') throw new TokenError('unexpected algorithm');
  const key = await getKey(header.kid);
  if (!key) throw new TokenError('unknown signing key');
  let ok = false;
  try { ok = await crypto.subtle.verify(SIGN, key, b64urlBytes(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`)); } catch {}
  if (!ok) throw new TokenError('bad signature');
  if (payload.iss !== issuer) throw new TokenError('wrong issuer');
  if (!audience || payload.aud !== audience) throw new TokenError('wrong audience');
  const t = Math.floor(now / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < t - SKEW_S) throw new TokenError('expired');
  if (typeof payload.iat === 'number' && payload.iat > t + SKEW_S) throw new TokenError('issued in the future');
  return payload;
}

export const importPublicJwk = jwk =>
  crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, ALG, false, ['verify']);

// A fresh private key as a JWK with a kid (scripts/make-key.mjs and tests).
export async function newSigningJwk() {
  const pair = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const kid = new Date().toISOString().slice(0, 10) + '-' + b64url(crypto.getRandomValues(new Uint8Array(4)));
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, kid };
}

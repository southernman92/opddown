'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TOKEN_TTL_SEC = Number(process.env.TOKEN_TTL_SEC || 8 * 3600);

function loadJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const file = path.join(__dirname, '..', 'data', '.jwt_secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const s = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, s, { mode: 0o600 });
    return s;
  }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function signToken(payload, secret, ttl = TOKEN_TTL_SEC) {
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + ttl, jti: crypto.randomBytes(12).toString('hex') };
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const pl = b64url(JSON.stringify(body));
  const sig = b64url(crypto.createHmac('sha256', secret).update(`${head}.${pl}`).digest());
  return { token: `${head}.${pl}.${sig}`, exp: body.exp };
}

function verifyToken(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const expect = b64url(crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest());
  const a = Buffer.from(parts[2]);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const body = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!body.exp || body.exp < Math.floor(Date.now() / 1000)) return null;
    return body;
  } catch {
    return null;
  }
}

function hashSecret(secret, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  return { hash, salt };
}

function checkSecret(secret, hash, salt) {
  if (!hash || !salt) return false;
  const h = Buffer.from(crypto.scryptSync(String(secret), salt, 64).toString('hex'));
  const e = Buffer.from(hash);
  return h.length === e.length && crypto.timingSafeEqual(h, e);
}

function generateCredentials() {
  return {
    api_key: crypto.randomBytes(16).toString('hex'),
    secret_key: crypto.randomBytes(24).toString('base64url'),
  };
}

function bearer(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

module.exports = { loadJwtSecret, signToken, verifyToken, hashSecret, checkSecret, generateCredentials, bearer, TOKEN_TTL_SEC };

import crypto from 'node:crypto';
import { config } from './config.js';
import { getSetting, setSetting } from './db.js';

// ---------- password hashing (scrypt, node:crypto — no native deps) ----------

const SCRYPT = { N: 32768, r: 8, p: 1, keyLen: 64, maxmem: 128 * 1024 * 1024 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keyLen, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export function verifyPassword(password, stored) {
  try {
    const [algo, N, r, p, saltB64, hashB64] = stored.split('$');
    if (algo !== 'scrypt') return false;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(password, salt, expected.length, {
      N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem,
    });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function getPasswordHash(db) {
  return getSetting(db, 'password_hash');
}

export function setPassword(db, password) {
  setSetting(db, 'password_hash', hashPassword(password));
}

// ---------- sessions ----------
// The browser holds a random 256-bit token; the DB stores only its SHA-256,
// so a leaked database file cannot be replayed as a session.

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createSession(db, req) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  db.prepare(
    'INSERT INTO sessions (token_hash, created_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?)'
  ).run(tokenHash(token), now, now + config.sessionDays * 86400_000,
        String(req.get('user-agent') || '').slice(0, 300), req.ip || '');
  return token;
}

export function destroySession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
}

export function destroyAllSessions(db) {
  db.prepare('DELETE FROM sessions').run();
}

export function pruneExpiredSessions(db) {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
}

function readSessionToken(req) {
  const header = req.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === config.cookieName) return part.slice(eq + 1).trim();
  }
  return null;
}

export function setSessionCookie(res, token) {
  const attrs = [
    `${config.cookieName}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${config.sessionDays * 86400}`,
  ];
  if (config.cookieSecure) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

export function clearSessionCookie(res) {
  const attrs = [`${config.cookieName}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (config.cookieSecure) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

export function requireAuth(db) {
  return (req, res, next) => {
    const token = readSessionToken(req);
    if (token) {
      const now = Date.now();
      const row = db.prepare('SELECT token_hash, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?')
        .get(tokenHash(token), now);
      if (row) {
        // Sliding expiry, refreshed at most once a day to avoid a write per request.
        const full = now + config.sessionDays * 86400_000;
        if (full - row.expires_at > 86400_000) {
          db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(full, row.token_hash);
        }
        req.sessionToken = token;
        return next();
      }
    }
    res.status(401).json({ error: 'unauthorized' });
  };
}

// ---------- login rate limiting (per-IP sliding window) ----------

const attempts = new Map(); // ip -> { count, windowStart }

export function loginRateLimited(ip) {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || now - entry.windowStart > config.loginWindowMs) return false;
  return entry.count >= config.loginMaxAttempts;
}

export function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || now - entry.windowStart > config.loginWindowMs) {
    attempts.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
}

export function recordLoginSuccess(ip) {
  attempts.delete(ip);
}

export function pruneLoginAttempts() {
  const now = Date.now();
  for (const [ip, entry] of attempts) {
    if (now - entry.windowStart > config.loginWindowMs) attempts.delete(ip);
  }
}

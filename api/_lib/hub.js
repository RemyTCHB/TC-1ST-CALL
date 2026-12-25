// Helpers for /api/team: check the caller's Firebase sign-in, and sign requests to the Universal Team Hub.
// No packages needed: Node's own crypto checks the Google-signed token, and fetch talks to the hub.
const crypto = require('crypto');

const PROJECT_ID = 'tc-1st-call-checklist';
const DOMAIN = '@totalchb.com';
const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

const b64url = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

let certCache = { at: 0, certs: null };
async function googleCerts(fetchImpl = fetch) {
  if (certCache.certs && Date.now() - certCache.at < 60 * 60 * 1000) return certCache.certs;
  const r = await fetchImpl(CERTS_URL);
  if (!r.ok) throw new Error('certs ' + r.status);
  certCache = { at: Date.now(), certs: await r.json() };
  return certCache.certs;
}

/** Checks a Firebase ID token the way Firebase documents it (RS256, Google's keys, this project, not expired) and that
 *  the person is a verified @totalchb.com account. Returns the email, or throws. */
async function verifyIdToken(token, { projectId = PROJECT_ID, certs, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed');
  const header = JSON.parse(b64url(parts[0]).toString('utf8')), payload = JSON.parse(b64url(parts[1]).toString('utf8'));
  if (header.alg !== 'RS256' || !header.kid) throw new Error('bad header');
  const keys = certs || await googleCerts(), pem = keys[header.kid];
  if (!pem) throw new Error('unknown key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey(pem), b64url(parts[2]));
  if (!ok) throw new Error('bad signature');
  if (payload.aud !== projectId || payload.iss !== 'https://securetoken.google.com/' + projectId) throw new Error('wrong project');
  if (!(payload.exp > nowSec) || !(payload.iat <= nowSec + 60) || !payload.sub) throw new Error('expired');
  const email = String(payload.email || '').toLowerCase();
  if (payload.email_verified !== true || !email.endsWith(DOMAIN)) throw new Error('not allowed');
  return email;
}

// The hub's shared-secret signature (hub repo, api/_lib/titleagent.js): HMAC-SHA256 of "<unix seconds>.<raw body>".
function sign(secret, body, ts = Math.floor(Date.now() / 1000)) {
  return { 'X-Hub-Timestamp': String(ts), 'X-Hub-Signature': 'sha256=' + crypto.createHmac('sha256', secret).update(ts + '.' + body).digest('hex') };
}

/** Only what this app uses: name, email, photo, and the hub role, department, the departments the person sees and
 *  Dept View (Team Members shows them as the hub does; the role picks the guide Help shows). Admin (owner 2026-12-14) is
 *  the hub's role with a Manager's powers, without MGMT tasks. */
const ROLES = ['manager', 'admin', 'lead', 'member'];
const slim = people => (Array.isArray(people) ? people : []).filter(p => p && p.email)
  .map(p => ({ name: String(p.name || '').trim(), email: String(p.email).toLowerCase(), photo: String(p.photo || ''),
    role: ROLES.includes(p.role) ? p.role : 'member', dept: String(p.dept || '').toUpperCase(),
    sees: Array.isArray(p.sees) ? p.sees.filter(d => typeof d === 'string').map(d => d.toUpperCase()) : [], deptView: p.deptView === true }));
/** The hub's whole team (POST /api/title-agent/team with { all: true }), slimmed; null when the hub can't be asked. */
async function hubTeam(fetchImpl = fetch) {
  const r = await hubPost('/api/title-agent/team', { all: true }, fetchImpl);
  return r.status === 200 ? slim(r.body.people) : null;
}

/** A signed POST to the Universal Team Hub (HUB_URL, default https://hub.totalchb.com) with TC Checklist's own secret.
 *  Returns { status, body }; 503 when the connection isn't set up. */
async function hubPost(path, obj, fetchImpl = fetch) {
  const secret = process.env.HUB_SYNC_SECRET;
  if (!secret) return { status: 503, body: { error: 'The Team Hub connection is not set up yet.' } };
  const body = JSON.stringify(obj || {}), base = (process.env.HUB_URL || 'https://hub.totalchb.com').replace(/\/+$/, '');
  const r = await fetchImpl(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...sign(secret, body) }, body });
  let b = {}; try { b = await r.json(); } catch (e) { b = {}; }
  return { status: r.status, body: b && typeof b === 'object' ? b : {} };
}

/** A request the hub signed (its Team Members changed): the raw body, read exactly as the hub's own endpoints read
 *  theirs, checked against HUB_SYNC_SECRET (HMAC-SHA256 of "<unix seconds>.<raw body>", at most 5 minutes old).
 *  Returns the raw body, or throws. */
async function verifySigned(req, secret, nowSec = Math.floor(Date.now() / 1000)) {
  let raw;
  if (typeof req.body === 'string') raw = req.body;
  else if (Buffer.isBuffer(req.body)) raw = req.body.toString('utf8');
  else { const chunks = []; for await (const c of req) chunks.push(c); raw = Buffer.concat(chunks).toString('utf8'); }
  const ts = Number(req.headers['x-hub-timestamp']), got = Buffer.from(String(req.headers['x-hub-signature'] || ''));
  if (!secret || !ts || Math.abs(nowSec - ts) > 300) throw new Error('stale');
  const want = Buffer.from(sign(secret, raw, ts)['X-Hub-Signature']);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw new Error('bad signature');
  return raw;
}

/** The request's JSON body, however Vercel hands it over. */
async function jsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  let raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (!raw && typeof req[Symbol.asyncIterator] === 'function') { const chunks = []; for await (const c of req) chunks.push(c); raw = Buffer.concat(chunks).toString('utf8'); }
  return raw ? JSON.parse(raw) : {};
}

const send = (res, code, body) => {
  res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'private, no-store');
  res.end(JSON.stringify(body));
};

module.exports = { verifyIdToken, sign, slim, hubPost, hubTeam, verifySigned, jsonBody, send, PROJECT_ID };

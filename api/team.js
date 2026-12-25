// POST /api/team: who is who, from the Universal Team Hub's Team Members (the whole team, as the hub shows it).
// Owner 2026-12-15: TC Checklist keeps the hub's team in its own database (artifacts/<app>/public/data/team/hub) and it
// changes only when:
//   - the hub says its Team Members changed: a signed POST from the hub ({ event: 'team', by, people }, signed with
//     HUB_SYNC_SECRET, the hub's TC_CHECKLIST_SYNC_SECRET), or
//   - Remy presses Refresh From Hub on Team Members: { refresh: true } with his sign-in (never from a Login As sign-in).
// No timed refreshes. Any other signed-in @totalchb.com person ({}) gets the saved team; until one is saved, the hub is
// asked once and the answer saved ("Universal Team Hub"). Saved as { people, at, by }; the page reads it live.
// Vercel settings (names only): HUB_SYNC_SECRET; TC_FIREBASE_SERVICE_ACCOUNT (to save; without it the team is asked from
// the hub each time, as before); HUB_URL optional. Logs counts only.
const { verifyIdToken, slim, hubTeam, verifySigned, jsonBody, send } = require('./_lib/hub');
const { admin } = require('./_lib/admin');

const ADMIN = 'systems@totalchb.com';
const DOC = 'artifacts/tchb-checklist-live/public/data/team/hub';

const docRef = () => { const app = admin(); return app ? app.firestore().doc(DOC) : null; };
const hasManager = people => people.some(p => p.role === 'manager');

// Why a save failed, in words the owner can act on (gRPC / Firestore codes; nothing about the team is logged).
function saveError(e) {
  const c = e && e.code;
  if (c === 7 || c === 'permission-denied') return "TC Checklist's service account may not write to its database: give it the Cloud Datastore User role in the tc-1st-call-checklist project.";
  if (c === 16 || c === 'unauthenticated') return "TC Checklist's service account key was refused (deleted or disabled?): put a new key in TC_FIREBASE_SERVICE_ACCOUNT.";
  if (c === 5 || c === 'not-found') return "TC Checklist's database was not found for its service account (is TC_FIREBASE_SERVICE_ACCOUNT a key from tc-1st-call-checklist?).";
  return 'Could not save the team' + (c ? ' (error ' + String(c).slice(0, 40) + ')' : '') + '.';
}

async function save(people, by) {
  const ref = docRef(), rec = { people, at: Date.now(), by };
  if (ref) await ref.set(rec);
  return rec;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  const secret = process.env.HUB_SYNC_SECRET;

  // The hub: its Team Members changed.
  if (req.headers['x-hub-signature']) {
    if (!secret) return send(res, 503, { error: 'Team names are not connected yet.' });
    let raw;
    try { raw = await verifySigned(req, secret); } catch (e) { return send(res, 401, { error: 'Bad signature.' }); }
    let body; try { body = JSON.parse(raw || '{}') || {}; } catch (e) { return send(res, 400, { error: 'Not JSON.' }); }
    const people = slim(body.people);
    if (!hasManager(people)) return send(res, 400, { error: 'No Managers in the team; kept as it was.' });
    if (!docRef()) return send(res, 503, { error: 'TC Checklist cannot save the team yet.' });
    try {
      await save(people, String(body.by || 'Universal Team Hub').replace(/\s+/g, ' ').trim().slice(0, 80));
      console.log('hub team pushed: ' + people.length + ' people');
      return send(res, 200, { ok: true });
    } catch (e) { console.error('hub team save failed: ' + (e && e.code)); return send(res, 500, { error: saveError(e) }); }
  }

  // Someone signed in.
  let email;
  try { email = await verifyIdToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')); }
  catch (e) { return send(res, 401, { error: 'Sign in with your @totalchb.com account.' }); }
  if (!secret) return send(res, 503, { error: 'Team names are not connected yet.' });
  let ask; try { ask = await jsonBody(req) || {}; } catch (e) { ask = {}; }
  const refresh = ask.refresh === true;
  if (refresh && email !== ADMIN) return send(res, 403, { error: 'Only Remy can refresh the team.' });
  const ref = docRef();
  if (!refresh && ref) {
    try { const d = await ref.get(); if (d.exists) return send(res, 200, d.data()); }
    catch (e) { console.error('hub team read failed: ' + (e && e.code)); }   // fall through: ask the hub
  }
  let people;
  try { people = await hubTeam(); } catch (e) { console.error('hub team ask failed: ' + (e && (e.code || e.name))); people = null; }
  if (!people) return send(res, 502, { error: 'The hub did not answer.' });
  if (!hasManager(people)) return send(res, 502, { error: 'The hub sent a team with no Managers; the team was kept as it was.' });
  const me = people.find(p => p.email === email), by = refresh ? (me && me.name) || email : 'Universal Team Hub';
  try {
    const rec = await save(people, by);
    console.log('hub team ' + (refresh ? 'refreshed' : 'first copy') + ': ' + people.length + ' people');
    send(res, 200, rec);
  } catch (e) {
    // The hub answered but this app could not keep it: say why, and still show the hub's team this time.
    console.error('hub team save failed: ' + (e && e.code));
    if (refresh) return send(res, 500, { error: saveError(e) });
    send(res, 200, { people, at: Date.now(), by: 'Universal Team Hub' });
  }
};

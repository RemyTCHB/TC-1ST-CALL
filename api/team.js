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
    } catch (e) { console.error('hub team save failed: ' + (e && e.code)); return send(res, 500, { error: 'Could not save the team.' }); }
  }

  // Someone signed in.
  let email;
  try { email = await verifyIdToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')); }
  catch (e) { return send(res, 401, { error: 'Sign in with your @totalchb.com account.' }); }
  if (!secret) return send(res, 503, { error: 'Team names are not connected yet.' });
  let ask; try { ask = await jsonBody(req) || {}; } catch (e) { ask = {}; }
  const refresh = ask.refresh === true;
  if (refresh && email !== ADMIN) return send(res, 403, { error: 'Only Remy can refresh the team.' });
  try {
    const ref = docRef();
    if (!refresh && ref) { const d = await ref.get(); if (d.exists) return send(res, 200, d.data()); }
    const people = await hubTeam();
    if (!people) return send(res, 502, { error: 'The hub did not answer.' });
    if (!hasManager(people)) return send(res, 502, { error: 'The hub sent a team with no Managers; the team was kept as it was.' });
    const me = people.find(p => p.email === email);
    const rec = await save(people, refresh ? (me && me.name) || email : 'Universal Team Hub');
    console.log('hub team ' + (refresh ? 'refreshed' : 'first copy') + ': ' + people.length + ' people');
    send(res, 200, rec);
  } catch (e) {
    console.error('hub team failed: ' + (e && (e.code || e.name)));
    send(res, 502, { error: 'The hub did not answer.' });
  }
};

// TC Checklist checks. Runs inside `firebase emulators:exec` (see run.mjs) against a demo project with made-up data.
// Nothing here can reach the live database: the page only talks to the emulators on localhost (?emulator), and every
// request leaving localhost is blocked except Google Fonts. Output is counts and pass/fail lines only.
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, '..'), OUT = join(HERE, 'out');
mkdirSync(OUT, { recursive: true });
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), '/opt/node_modules', '/usr/lib/node_modules', '/usr/local/lib/node_modules'] }));
// The last version of the original app (before the hub-design revamp): the frozen contract is checked against it.
const ORIGINAL = '8b7a613';
const PROJECT = 'demo-tc-checklist', BASE = ['artifacts', 'tchb-checklist-live', 'public', 'data'];
const CL = id => [...BASE, 'checklists', id].join('/');
const safeId = a => encodeURIComponent(a).replace(/\./g, '%2E');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  pass  ' + name); }
  catch (e) { failed++; console.log('  FAIL  ' + name + '\n        ' + String(e && e.message || e).split('\n').slice(0, 6).join('\n        ')); }
}

// ---------------------------------------------------------------- the original page's question map (commit 8b7a613)
function originalMap() {
  let html;
  html = execSync(`git show ${ORIGINAL}:index.html`, { cwd: ROOT, encoding: 'utf8' });
  const main = html.slice(html.indexOf('id="checklist-container"'), html.indexOf('</main>'));
  const re = /<h2 class="text-sm[^>]*>([^<]+)<\/h2>|<label class="check-container( nested-(\d))?">[\s\S]*?<span class="check-text">([\s\S]*?)<\/span>|<div class="absolute left-3[^>]*>(HOI|Taxes)<\/div>/g;
  const out = []; let c = 0, a = 0, m;
  while ((m = re.exec(main))) {
    if (m[1]) out.push({ section: m[1].trim() });
    else if (m[5]) out.push({ extra: m[5], ans: a++ });
    else out.push({ text: m[4].replace(/&amp;/g, '&'), nest: +(m[3] || 0), chk: c++, ans: a++ });
  }
  return out;
}
const flatNew = map => { const out = [];
  for (const s of map) { out.push({ section: s.title });
    for (const q of s.qs) { out.push({ text: q.text, nest: q.nest, chk: q.chk, ans: q.ans }); (q.escrow || []).forEach(x => out.push({ extra: x.label, ans: x.ans })); } }
  return out; };

// ---------------------------------------------------------------- local web server (Date header, fake /api/team)
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
function serve(root, port, opts = {}) {
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/team') { res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ people: [{ name: 'Alex Tester', email: 'alex.tester@totalchb.com', photo: '', role: 'member', dept: 'TC' }, { name: 'Morgan Manager', email: 'morgan.manager@totalchb.com', photo: '', role: 'manager', dept: '' }] })); }
    let p = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = join(typeof root === 'function' ? root() : root, decodeURIComponent(p));
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : readFileSync(file));
  });
  return new Promise(r => srv.listen(port, '127.0.0.1', () => r(srv)));
}

// Firebase's browser files come from the npm package (the same 12.15.0 build the page loads from gstatic).
async function guard(context, errors) {
  await context.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return route.continue();
    if (u.hostname === 'www.gstatic.com' && u.pathname.startsWith('/firebasejs/12.15.0/')) {
      const f = join(HERE, 'node_modules/firebase', u.pathname.split('/').pop());
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(f) });
    }
    if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') return route.continue();
    return route.abort();
  });
  context.on('weberror', e => errors.push('pageerror: ' + e.error().message));
}
async function openApp(browser, email, { viewport = { width: 1280, height: 900 }, theme = 'light', localStorageInit = {} } = {}) {
  const context = await browser.newContext({ viewport, colorScheme: theme, serviceWorkers: 'block' });
  const errors = []; await guard(context, errors);
  await context.addInitScript(init => { try { for (const [k, v] of Object.entries(init)) if (localStorage.getItem(k) === null && !sessionStorage.getItem('seeded')) localStorage.setItem(k, v); sessionStorage.setItem('seeded', '1'); } catch (e) {} }, localStorageInit);
  const page = await context.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('http://localhost:5173/?emulator#/');
  await page.waitForFunction(() => window.__emuSignIn);
  if (email) { await page.evaluate(e => window.__emuSignIn(e), email); await page.waitForSelector('#view-home:not([hidden])', { timeout: 15000 }); }
  return { context, page, errors };
}
const noHScroll = page => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

// ---------------------------------------------------------------- made-up data
const LEGACY_ADDR = '100 Test Lane, Faketown FL 00000';
const LONG = 'Lender is Example Mortgage Co. Seller says the payoff letter is coming next week; ' + 'details repeated for length. '.repeat(14) + 'END-OF-LONG-ANSWER';
function legacyRecord() {           // exactly what the original app wrote with setDoc
  const checks = {}, answers = {};
  for (let i = 0; i < 79; i++) checks['chk_' + i] = i === 0 || i === 5 || i === 9;
  for (let i = 0; i < 81; i++) answers['ans_' + i] = '';
  answers.ans_0 = 'Example Mortgage Co'; answers.ans_6 = '$111'; answers.ans_7 = '$222'; answers.ans_8 = LONG; answers.ans_11 = 'Pat HOA (555) 000-0000';
  return { crmLink: 'https://app.gohighlevel.com/example/contacts/fake', checks, answers, address: LEGACY_ADDR, updatedAt: '2026-10-01T14:00:00.000Z' };
}

// ================================================================= run
const rulesNow = readFileSync(join(ROOT, 'firebase/firestore.rules.current'), 'utf8');
const rulesNew = readFileSync(join(ROOT, 'firebase/firestore.rules'), 'utf8');

console.log('\nData contract');
const newMapRaw = await (async () => { const b = await chromium.launch(); const c = await b.newContext(); const e = []; await guard(c, e);
  const p = await c.newPage(); await p.goto('http://localhost:5173/?emulator'); const m = await p.evaluate(() => window.__TC_MAP); await b.close(); return m; })().catch(e => { throw e; });
// The only allowed differences: a section renamed (same place, same questions), and questions marked 'added'.
const RENAMED = { 'Pictures & Seller Habits': 'Pictures' };
await check('question order, nesting and chk_/ans_ numbers match the original page exactly (added questions aside)', () => {
  const was = originalMap(), now = flatNew(newMapRaw.map(sec => ({ ...sec, title: RENAMED[sec.title] || sec.title, qs: sec.qs.filter(q => !q.added) })));
  assert.equal(now.filter(x => x.chk !== undefined).length, 79); assert.equal(was.filter(x => x.ans !== undefined).length, 81);
  assert.deepEqual(now, was);
});
await check('added questions take the next free numbers after all the original ones (chk_79/ans_81 onward, in page order)', () => {
  const added = newMapRaw.flatMap(sec => sec.qs.filter(q => q.added).map(q => ({ section: sec.title, text: q.text, chk: q.chk, ans: q.ans })));
  assert.deepEqual(added, [
    { section: 'Pictures & Seller Habits', text: 'Any Pets? If So, How Many And What Kind?', chk: 79, ans: 81 },
    { section: 'Pictures & Seller Habits', text: 'Does Anyone Smoke In The House?', chk: 80, ans: 82 },
    { section: 'SFHs', text: 'Does The Property Have Utilities Or Not?', chk: 81, ans: 83 }]);
  assert.deepEqual(newMapRaw.find(sec => sec.title === 'SFHs').qs.slice(0, 3).map(q => q.chk), [19, 81, 20], 'right after the HVAC / Roof question; the rest keep their numbers');
  assert.deepEqual(newMapRaw.find(sec => sec.title === 'Pictures & Seller Habits').qs.map(q => q.chk), [7, 79, 80], 'the photos question keeps chk_7');
});

console.log('\nSecurity rules');
let env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { host: '127.0.0.1', port: 8080, rules: rulesNow } });
const ctx = (e, email, verified = true) => e.authenticatedContext('u-' + email.replace(/\W/g, ''), { email, email_verified: verified }).firestore();
await check('today\'s rules: any signed-in account can read (the gap)', () => assertSucceeds(getDoc(doc(ctx(env, 'someone@gmail.com'), CL('x')))));
await env.cleanup();
env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { host: '127.0.0.1', port: 8080, rules: rulesNew } });
await check('new rules: @totalchb.com can read and write checklists and presence', async () => {
  const f = ctx(env, 'alex.tester@totalchb.com');
  await assertSucceeds(setDoc(doc(f, CL('rules-probe')), { address: 'rules probe' }));
  await assertSucceeds(getDoc(doc(f, CL('rules-probe'))));
  await assertSucceeds(setDoc(doc(f, [...BASE, 'active_users', 'u1'].join('/')), { email: 'alex.tester@totalchb.com' }, { merge: true }));
});
await check('new rules: other domains, unverified emails, look-alike domains and signed-out are denied', async () => {
  for (const f of [ctx(env, 'someone@gmail.com'), ctx(env, 'alex.tester@totalchb.com', false), ctx(env, 'x@totalchb.com.evil.io'), ctx(env, 'x@nottotalchb.com'), env.unauthenticatedContext().firestore()]) {
    await assertFails(getDoc(doc(f, CL('rules-probe')))); await assertFails(setDoc(doc(f, CL('rules-probe2')), { a: 1 }));
  }
});
await env.clearFirestore();
await env.withSecurityRulesDisabled(async c => { await setDoc(doc(c.firestore(), CL(safeId(LEGACY_ADDR))), legacyRecord()); });
const read = async id => { let d; await env.withSecurityRulesDisabled(async c => { const s = await getDoc(doc(c.firestore(), CL(id))); d = s.exists() ? s.data() : null; }); return d; };
const readPresence = async () => { const out = []; await env.withSecurityRulesDisabled(async c => {
  const { getDocs, collection } = await import('firebase/firestore'); (await getDocs(collection(c.firestore(), [...BASE, 'active_users'].join('/')))).forEach(d => out.push(d.data())); }); return out; };

console.log('\nApp (two people, emulator)');
const browser = await chromium.launch();
const draft = { crmLink: 'https://app.gohighlevel.com/example/draft', checks: { chk_1: true, chk_78: true }, answers: { ans_1: 'Draft payoff answer', ans_80: 'Double' } };
const A = await openApp(browser, 'alex.tester@totalchb.com', { localStorageInit: { tchb_unsaved_draft: JSON.stringify(draft), tchb_device_id: 'dev_test_a' } });
const B = await openApp(browser, 'bea.sample@totalchb.com', { viewport: { width: 390, height: 844 } });
const lid = safeId(LEGACY_ADDR);

await check('home lists an existing (old-format) record under Open with its progress', async () => {
  await A.page.waitForSelector(`.prop-card[data-id="${lid}"]`);
  const txt = await A.page.textContent(`.prop-card[data-id="${lid}"]`);
  assert.match(txt, /100 Test Lane/); assert.match(txt, /4 of 82 Answered/); assert.match(txt, /Open/);
  assert.equal(await A.page.textContent('[data-n="open"]'), '1');
});
await check('names come from the hub directory, else from the email', async () => {
  await A.page.click('#avatar-btn'); assert.match(await A.page.textContent('.menu'), /Alex Tester/); await A.page.keyboard.press('Escape');
  await B.page.click('#avatar-btn'); assert.match(await B.page.textContent('.menu'), /Bea Sample/); await B.page.keyboard.press('Escape');
});
const helpOf = async page => {
  await page.click('#avatar-btn'); await page.click('[data-help]'); await page.waitForSelector('.help-panel h2[data-sec]');
  return { title: await page.textContent('[data-help-title]'), nav: await page.$$eval('[data-help-nav] [data-go]', els => els.length),
    pdfs: await page.$$eval('[data-pdf]', els => els.map(e => e.dataset.pdf + (e.classList.contains('mine') ? '*' : ''))) };
};
// Download a guide from Help and read it: pages and text (pdfinfo / pdftotext). Made-up passwords only.
const fetchGuide = async (page, kind) => {
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click(`[data-pdf-dl="${kind}"]`)]);
  const f = join(OUT, `guide-${kind}-${Date.now()}.pdf`); await dl.saveAs(f);
  return { pages: +execSync(`pdfinfo "${f}"`, { encoding: 'utf8' }).match(/Pages:\s+(\d+)/)[1], text: execSync(`pdftotext "${f}" -`, { encoding: 'utf8' }) };
};
const pagesOf = file => +execSync(`pdfinfo "${join(ROOT, file)}"`, { encoding: 'utf8' }).match(/Pages:\s+(\d+)/)[1];
await check('Help: a Member gets the Team Guide in the app, with no passwords; the PDF opens', async () => {
  await A.page.click('#avatar-btn'); assert.match(await A.page.textContent('.menu'), /Member · TC/); await A.page.keyboard.press('Escape');
  const h = await helpOf(A.page);
  assert.equal(h.title, 'Team Guide'); assert.equal(h.nav, 15, '14 sections + the Quick Reference Card');
  assert.deepEqual(h.pdfs, ['member*']);
  assert.equal(await A.page.locator('.help-panel [data-tc-pw], .help-panel code.pw').count(), 0);
  assert.match(await A.page.textContent('.help-body'), /only Team Leaders and Managers can delete/i);
  const g = await fetchGuide(A.page, 'member');
  assert.equal(g.pages, pagesOf('guides/TC_Checklist_Team_Guide.pdf'), 'a Member gets the plain guide');
  assert.doesNotMatch(g.text, /sample-pass|sample-own/);
  await A.page.click('[data-help-nav] [data-go="9"]'); await A.page.waitForTimeout(700);
  assert.equal(await A.page.getAttribute('[data-help-nav] [data-go="9"]', 'aria-current'), 'true', 'contents follow the scroll');
  await A.page.keyboard.press('Escape'); assert.equal(await A.page.locator('.help-panel').count(), 0);
  const hb = await helpOf(B.page); assert.equal(hb.title, 'Team Guide', 'not in the hub: a Member'); await B.page.click('.help-panel [data-close]');
});
await check('Help: a Manager gets the Manager Guide with the TC and own passwords; a Team Leader the TC one', async () => {
  for (const [email, title, pdf, own, kinds] of [['morgan.manager@totalchb.com', 'Manager Guide', 'Manager', true, ['manager*', 'lead', 'member']],
    ['lee.leader@totalchb.com', 'Team Leader Guide', 'Team_Leader', false, ['lead*', 'member']]]) {
    const M = await openApp(browser, email);
    const h = await helpOf(M.page);
    assert.equal(h.title, title); assert.deepEqual(h.pdfs, kinds);
    const kind = kinds[0].slice(0, -1), mine = await fetchGuide(M.page, kind);
    assert.equal(mine.pages, pagesOf(`guides/TC_Checklist_${pdf}_Guide.pdf`) + 1, 'own copy ends with the passwords page');
    assert.match(mine.text, /Your Delete Passwords/); assert.match(mine.text, /sample-pass/);
    assert.equal(/sample-own/.test(mine.text), own, 'own passwords only for managers');
    const other = await fetchGuide(M.page, 'member');
    assert.equal(other.pages, pagesOf('guides/TC_Checklist_Team_Guide.pdf')); assert.doesNotMatch(other.text, /sample-pass/);
    await M.page.waitForSelector('.help-panel code.pw');
    const pw = await M.page.$$eval('.help-panel code.pw', els => els.map(e => e.textContent));
    assert.deepEqual(pw, own ? ['sample-pass', 'sample-own'] : ['sample-pass'], email);
    assert.match(await M.page.textContent('.help-panel [data-tc-pw]'), /TC Team Leader password/);
    if (own) { await M.page.evaluate(() => document.querySelector('[data-tc-pw]').scrollIntoView()); await M.page.waitForTimeout(300);
      await M.page.screenshot({ path: join(OUT, 'light-desktop-7c-help-manager.png') }); }
    await M.page.keyboard.press('Escape'); await M.page.click('#avatar-btn'); await M.page.click('[data-signout]'); await M.page.click('[data-m-ok]'); await M.page.waitForSelector('#gate:not([hidden])');
    await M.context.close();
  }
});
await check('the Help files and PDFs hold no passwords (only a slot the page fills after sign-in)', () => {
  const g = readFileSync(join(ROOT, 'help/guides.json'), 'utf8'), j = JSON.parse(g);
  assert.deepEqual(Object.keys(j), ['member', 'lead', 'manager']);
  assert.equal(j.member.html.includes('data-tc-pw'), false); assert.equal(j.lead.html.includes('data-tc-pw'), true); assert.equal(j.manager.html.includes('data-tc-pw'), true);
  assert.equal(/sample-pass|class="pw"/.test(g), false);
  for (const f of ['Team', 'Team_Leader', 'Manager']) assert.ok(statSync(join(ROOT, `guides/TC_Checklist_${f}_Guide.pdf`)).size > 100000, f);
});
await check('search finds a property by answer text and shows where it matched', async () => {
  await A.page.fill('#search', 'pat hoa'); await A.page.waitForSelector('.hit mark');
  assert.match(await A.page.textContent('.hit'), /Whats HOA Contact Info\?/);
  await A.page.fill('#search', 'no such thing zzz'); await A.page.waitForSelector('.empty'); await A.page.fill('#search', '');
});
await check('opening it shows every saved answer in its original place', async () => {
  await A.page.click(`.prop-card[data-id="${lid}"] .prop-title`); await A.page.waitForSelector('#view-check:not([hidden])');
  assert.equal(await A.page.inputValue('[data-ans="0"]'), 'Example Mortgage Co');
  assert.equal(await A.page.inputValue('[data-ans="6"]'), '$111'); assert.equal(await A.page.inputValue('[data-ans="7"]'), '$222');
  assert.equal(await A.page.inputValue('[data-ans="8"]'), LONG);
  assert.equal(await A.page.getAttribute('[data-mark="5"]', 'aria-label'), 'Answered');
  assert.equal(await A.page.getAttribute('[data-mark="6"]', 'aria-label'), 'Answered');
  assert.equal(await A.page.getAttribute('[data-mark="7"]', 'aria-label'), 'Open');
  assert.equal(await A.page.locator('.check, [role="checkbox"]').count(), 0, 'no tick boxes');
  assert.equal(await A.page.inputValue('#crm-link'), legacyRecord().crmLink);
  assert.ok(await A.page.isVisible('#crm-open'));
});
await check('two people editing the same property at once: both edits are kept and show live', async () => {
  await B.page.goto(`http://localhost:5173/?emulator#/p/${encodeURIComponent(lid)}`); await B.page.waitForSelector('#view-check:not([hidden])');
  await A.page.fill('[data-ans="1"]', 'A typed this payoff');            // Mortgage section (open by default)
  await B.page.fill('[data-ans="2"]', 'B typed this foreclosure note');
  await B.page.fill('[data-ans="3"]', 'B: none in 24 months');
  await A.page.waitForFunction(() => document.querySelector('[data-ans="2"]').value === 'B typed this foreclosure note', null, { timeout: 10000 });
  await B.page.waitForFunction(() => document.querySelector('[data-ans="1"]').value === 'A typed this payoff', null, { timeout: 10000 });
  await A.page.waitForFunction(() => document.querySelector('[data-mark="3"]').getAttribute('aria-label') === 'Answered', null, { timeout: 10000 });
  const d = await read(lid);
  assert.equal(d.answers.ans_1, 'A typed this payoff'); assert.equal(d.answers.ans_2, 'B typed this foreclosure note'); assert.equal(d.answers.ans_3, 'B: none in 24 months');
  assert.equal(d.answers.ans_8, LONG); assert.equal(d.answers.ans_0, 'Example Mortgage Co');
});
await check('done = the box has text: clearing it makes it open again; an old tick still counts; ticks are never written', async () => {
  const mark = n => A.page.getAttribute(`[data-mark="${n}"]`, 'aria-label');
  assert.equal(await mark(2), 'Answered');
  await A.page.fill('[data-ans="2"]', '   '); assert.equal(await mark(2), 'Open', 'spaces alone are not an answer');
  await A.page.fill('[data-ans="2"]', ''); assert.equal(await mark(2), 'Open');
  await A.page.fill('[data-ans="0"]', ''); assert.equal(await mark(0), 'Answered', 'question 0 was ticked before, so it stays done');
  await A.page.fill('[data-ans="0"]', 'Example Mortgage Co'); await A.page.fill('[data-ans="2"]', 'B typed this foreclosure note');
  await A.page.click('#p-address');
  await A.page.waitForFunction(() => ['idle', 'saved'].includes(document.getElementById('live-pill').dataset.state), null, { timeout: 8000 });
  assert.match(await A.page.textContent('#p-count'), /^7 of 82 Answered$/);
  assert.equal(await A.page.textContent('[data-sec-count="0"]'), '6 / 7');
  const d = await read(lid); assert.deepEqual(d.checks, legacyRecord().checks, 'stored ticks untouched');
});
await check('the record keeps its original shape (79 checks, 81 answers, same field types) plus approved fields only', async () => {
  const d = await read(lid);
  assert.equal(Object.keys(d.checks).length, 79); assert.equal(Object.keys(d.answers).length, 81);
  assert.ok(Object.values(d.checks).every(v => typeof v === 'boolean')); assert.ok(Object.values(d.answers).every(v => typeof v === 'string'));
  assert.equal(typeof d.updatedAt, 'string'); assert.ok(!isNaN(Date.parse(d.updatedAt)));
  const allowed = new Set(['address', 'crmLink', 'checks', 'answers', 'updatedAt', 'updatedBy', 'status', 'statusAt', 'statusBy', 'statusLog']);
  assert.deepEqual(Object.keys(d).filter(k => !allowed.has(k)), []);
  assert.ok(['alex.tester@totalchb.com', 'bea.sample@totalchb.com'].includes(d.updatedBy));   // last saver's email
});
await check('the box you are typing in is never overwritten by a teammate', async () => {
  await A.page.click('[data-ans="4"]'); await A.page.keyboard.type('A is mid-sentence');
  await B.page.fill('[data-ans="4"]', 'B overwrote');
  await A.page.waitForTimeout(1200);
  assert.equal(await A.page.inputValue('[data-ans="4"]'), 'A is mid-sentence');
  await A.page.click('#p-address');   // leave the box
});
await check('Print / PDF prints every answer in full and leaves out empty sections', async () => {
  await A.page.evaluate(() => { window.print = () => { window.__printed = true; }; });
  await A.page.click('#print-btn'); await A.page.waitForFunction(() => window.__printed);
  const sheet = await A.page.textContent('#print-sheet');
  assert.match(sheet, /END-OF-LONG-ANSWER/); assert.match(sheet, /HOI: \$111/); assert.match(sheet, /Mortgage Questions/); assert.match(sheet, /HOA Questions/);
  assert.doesNotMatch(sheet, /Mobile Homes/); assert.doesNotMatch(sheet, /Income Producing/);
  await A.page.emulateMedia({ media: 'print' });
  await A.page.pdf({ path: join(OUT, 'print.pdf'), format: 'Letter' });
  await A.page.screenshot({ path: join(OUT, 'print-preview.png'), fullPage: true });
  await A.page.emulateMedia({ media: 'screen' });
});
let picturesBefore = 0;
await check('Pictures & Seller Habits: the pets and smoking answers save to ans_81 / ans_82 and count on an Open property', async () => {
  const sec = A.page.locator('.sec').nth(1);
  assert.match(await sec.locator('h2').textContent(), /Pictures & Seller Habits/); assert.equal(await sec.locator('[data-q]').count(), 3);
  if (!(await A.page.isVisible('[data-ans="81"]'))) await sec.locator('.sec-head').click();
  const before = +(await A.page.textContent('#p-count')).split(' ')[0]; picturesBefore = before;
  await A.page.fill('[data-ans="81"]', 'Two dogs (sample)'); await A.page.fill('[data-ans="82"]', 'No');
  await A.page.click('#p-address');
  await A.page.waitForFunction(() => ['idle', 'saved'].includes(document.getElementById('live-pill').dataset.state), null, { timeout: 8000 });
  const d = await read(lid); assert.equal(d.answers.ans_81, 'Two dogs (sample)'); assert.equal(d.answers.ans_82, 'No');
  assert.equal(await A.page.textContent('#p-count'), `${before + 2} of 82 Answered`); assert.equal(await A.page.textContent('[data-sec-count="1"]'), '2 / 3');
  assert.equal(d.checks.chk_79, undefined, 'no tick written for the new questions');
});
await check('Mark Closed: confirm, logged with who and when, view-only, moves to the Closed tab', async () => {
  await A.page.click('#status-btn'); await A.page.click('[data-st="closed"]'); await A.page.click('[data-m-ok]');
  await A.page.waitForSelector('#locked-note:not([hidden])');
  const d = await read(lid);
  assert.equal(d.status, 'closed'); assert.equal(d.statusBy, 'alex.tester@totalchb.com'); assert.equal(typeof d.statusAt, 'number');
  assert.equal(d.statusLog.length, 1); assert.equal(d.statusLog[0].status, 'closed');
  assert.equal(await A.page.getAttribute('[data-ans="0"]', 'readonly'), ''); assert.equal(await A.page.getAttribute('[data-ans="6"]', 'readonly'), '');
  await B.page.waitForSelector('#locked-note:not([hidden])');
  await A.page.click('#activity-btn'); assert.match(await A.page.textContent('.menu'), /Marked Closed/); await A.page.keyboard.press('Escape');
  await A.page.click('a.link-btn'); await A.page.waitForSelector('#view-home:not([hidden])');
  assert.equal(await A.page.textContent('[data-n="closed"]'), '1'); assert.equal(await A.page.textContent('[data-n="open"]'), '0');
  await A.page.click('[data-tab="closed"]'); await A.page.waitForSelector(`.prop-card[data-id="${lid}"]`);
});
await check('Closed counts only the original 79; the new answers still show', async () => {
  await A.page.click(`.prop-card[data-id="${lid}"] .prop-title`); await A.page.waitForSelector('#locked-note:not([hidden])');
  assert.equal(await A.page.textContent('#p-count'), `${picturesBefore} of 79 Answered`); assert.equal(await A.page.textContent('[data-sec-count="1"]'), '0 / 1');
  assert.equal(await A.page.inputValue('[data-ans="81"]'), 'Two dogs (sample)');
  await A.page.click('a.link-btn'); await A.page.click('[data-tab="closed"]');
  assert.match(await A.page.textContent(`.prop-card[data-id="${lid}"]`), new RegExp(picturesBefore + ' of 79 Answered'));
});
await check('Reopen puts it back to Open and editable', async () => {
  await A.page.click(`.prop-card[data-id="${lid}"] .prop-title`); await A.page.click('#reopen-btn'); await A.page.click('[data-m-ok]');
  await A.page.waitForSelector('#locked-note', { state: 'hidden' });
  const d = await read(lid); assert.equal(d.status, 'open'); assert.equal(d.statusLog.length, 2);
  await A.page.fill('[data-ans="3"]', 'No late payments'); await A.page.waitForFunction(() => document.getElementById('live-pill').dataset.state !== 'saving', null, { timeout: 8000 });
  await A.page.click('a.link-btn');
});
await check('New Property with the old unsaved draft: same full shape as the original app, draft cleared', async () => {
  await A.page.click('[data-tab="open"]');
  assert.ok(await A.page.isVisible('#draft-note'));
  await A.page.click('#draft-use'); await A.page.fill('[data-m-input]', '  22 Sample Road, Testville FL  '); await A.page.click('[data-m-ok]');
  await A.page.waitForSelector('#view-check:not([hidden])');
  const id = safeId('22 Sample Road, Testville FL'), d = await read(id);
  // the original app's full shape, plus the approved keys for the added questions (chk_79-81, ans_81-83)
  assert.equal(d.address, '22 Sample Road, Testville FL'); assert.equal(Object.keys(d.checks).length, 82); assert.equal(Object.keys(d.answers).length, 84);
  assert.equal(d.checks.chk_81, false); assert.equal(d.answers.ans_83, '');
  assert.equal(d.checks.chk_1, true); assert.equal(d.checks.chk_78, true); assert.equal(d.answers.ans_80, 'Double'); assert.equal(d.crmLink, draft.crmLink);
  assert.equal(d.status, undefined);
  assert.equal(await A.page.evaluate(() => localStorage.getItem('tchb_unsaved_draft')), null);
  assert.equal(await A.page.inputValue('[data-ans="1"]'), 'Draft payoff answer');
  // the escrow question is done when any of its three boxes has text
  const mark5 = () => A.page.getAttribute('[data-mark="5"]', 'aria-label');
  assert.equal(await mark5(), 'Open');
  await A.page.fill('[data-ans="6"]', '$90'); assert.equal(await mark5(), 'Answered', 'HOI alone');
  await A.page.fill('[data-ans="6"]', ''); await A.page.fill('[data-ans="7"]', '$120'); assert.equal(await mark5(), 'Answered', 'Taxes alone');
  await A.page.fill('[data-ans="7"]', ''); assert.equal(await mark5(), 'Open');
  await A.page.fill('[data-ans="5"]', 'About $400 a month'); assert.equal(await mark5(), 'Answered', 'its own box');
});
await check('New Property with an address that exists opens it instead of making a copy', async () => {
  await A.page.click('a.link-btn'); await A.page.click('#new-btn'); await A.page.fill('[data-m-input]', LEGACY_ADDR); await A.page.click('[data-m-ok]');
  await A.page.waitForSelector('#view-check:not([hidden])'); assert.equal(await A.page.textContent('#p-address'), LEGACY_ADDR);
});
await check('an address with quotes, dots and slashes is shown safely and works', async () => {
  const addr = `7 O'Neil "Annex" St. Apt 2/B <b>x</b>`;
  await A.page.click('a.link-btn'); await A.page.click('#new-btn'); await A.page.fill('[data-m-input]', addr); await A.page.click('[data-m-ok]');
  await A.page.waitForSelector('#view-check:not([hidden])'); assert.equal(await A.page.textContent('#p-address'), addr);
  assert.ok(await read(safeId(addr))); await A.page.click('a.link-btn');
  assert.equal(await A.page.locator('.prop-title b').count(), 0);
  await env.withSecurityRulesDisabled(async c => { const { deleteDoc } = await import('firebase/firestore'); await deleteDoc(doc(c.firestore(), CL(safeId(addr)))); });
});
await check('Delete: a Member is offered Mark Cancelled instead; nothing is deleted', async () => {
  const id = safeId('22 Sample Road, Testville FL');
  await A.page.click(`.prop-card[data-id="${id}"] .prop-title`); await A.page.click('#delete-btn');
  await A.page.waitForSelector('.modal'); assert.match(await A.page.textContent('.modal'), /Only Team Leaders and Managers/);
  assert.equal(await A.page.locator('.modal [data-m-input]').count(), 0, 'no password box for Members');
  await A.page.click('[data-m-cancel]'); assert.ok(await read(id));
  await A.page.click('a.link-btn'); await A.page.waitForSelector('#view-home:not([hidden])');
});
await check('Delete: a Manager needs the TC Team Leader password; a wrong one deletes nothing', async () => {
  const id = safeId('22 Sample Road, Testville FL'), M = await openApp(browser, 'morgan.manager@totalchb.com');
  await M.page.click(`.prop-card[data-id="${id}"] .prop-title`); await M.page.click('#delete-btn');
  await M.page.waitForSelector('.modal [data-m-input][type="password"]');
  await M.page.fill('[data-m-input]', 'not-it'); await M.page.click('[data-m-ok]');
  await M.page.waitForSelector('[data-m-err]:not([hidden])'); assert.match(await M.page.textContent('[data-m-err]'), /not right/);
  assert.ok(await read(id), 'still there after a wrong password');
  await M.page.fill('[data-m-input]', 'sample-pass'); await M.page.click('[data-m-ok]');
  await M.page.waitForSelector('#view-home:not([hidden])'); assert.equal(await read(id), null);
  await A.page.waitForFunction(i => !document.querySelector(`.prop-card[data-id="${i}"]`), id, { timeout: 10000 });
  await M.page.click('#avatar-btn'); await M.page.click('[data-signout]'); await M.page.click('[data-m-ok]'); await M.page.waitForSelector('#gate:not([hidden])'); await M.context.close();
});
await check('presence: same active_users records as before, both people counted', async () => {
  await A.page.waitForFunction(() => document.getElementById('active-count').textContent === '2', null, { timeout: 10000 });
  const p = await readPresence(), a = p.find(x => x.email === 'alex.tester@totalchb.com');
  assert.ok(a.sessions.dev_test_a.lastActive > 0); assert.equal(a.sessions.dev_test_a.type, 'Desktop');
  assert.equal(p.find(x => x.email === 'bea.sample@totalchb.com') ? 1 : 0, 1);
});
await check('Sign Out sets this device offline (lastActive 0) and returns to sign-in', async () => {
  await B.page.click('#avatar-btn'); await B.page.click('[data-signout]'); await B.page.click('[data-m-ok]'); await B.page.waitForSelector('#gate:not([hidden])');
  const p = await readPresence(), b = p.find(x => x.email === 'bea.sample@totalchb.com');
  assert.ok(Object.values(b.sessions).every(s => s.lastActive === 0));
});
await check('a non-totalchb.com account is turned away', async () => {
  await B.page.evaluate(() => window.__emuSignIn('someone@gmail.com'));
  await B.page.waitForSelector('#auth-error:not([hidden])'); assert.match(await B.page.textContent('#auth-error'), /Access Denied/);
  assert.ok(await B.page.isHidden('#app'));
});
await check('no console errors', () => { const errs = [...A.errors, ...B.errors].filter(e => !/ERR_FAILED|net::|Failed to load resource/.test(e)); assert.deepEqual(errs, []); });

// ---------------------------------------------------------------- a changed sign-in email (will@ → nate@)
console.log('\nA changed sign-in email');
await check('what was saved under the old email shows the person\'s current name; nothing stored changes', async () => {
  const ADDR = '5 Renamed Sample Ln, Exampleton FL 33055', id = safeId(ADDR);
  await env.withSecurityRulesDisabled(async c => { await setDoc(doc(c.firestore(), CL(id)), { ...legacyRecord(), address: ADDR, updatedBy: 'will@totalchb.com',
    status: 'closed', statusAt: 1, statusBy: 'will@totalchb.com', statusLog: [{ status: 'closed', at: 1, by: 'will@totalchb.com' }] }); });
  const W = await openApp(browser, 'morgan.manager@totalchb.com'), p = W.page;
  await p.click('[data-tab="closed"]'); await p.waitForSelector(`.prop-card[data-id="${id}"]`);
  assert.match(await p.textContent(`.prop-card[data-id="${id}"]`), /by Renamed Sample/);
  await p.click(`.prop-card[data-id="${id}"] .prop-title`); await p.waitForSelector('#view-check:not([hidden])');
  await p.click('#activity-btn'); assert.match(await p.textContent('.menu'), /Renamed Sample/); await p.keyboard.press('Escape');
  const d = await read(id); assert.equal(d.updatedBy, 'will@totalchb.com'); assert.equal(d.statusBy, 'will@totalchb.com');
  await W.context.close();
});

// ---------------------------------------------------------------- moving between properties (Previous / Next / Jump To)
console.log('\nMoving between properties');
await (async () => {
  const addr = i => `${i}0 Nav Sample Way, Exampleton FL 3304${i}`, ids = [1, 2, 3].map(i => safeId(addr(i)));
  const closedAddr = '99 Nav Closed Ct, Exampleton FL 33049', closedId = safeId(closedAddr);
  await env.withSecurityRulesDisabled(async c => { const f = c.firestore();
    for (const i of [1, 2, 3]) await setDoc(doc(f, CL(ids[i - 1])), { ...legacyRecord(), address: addr(i), updatedAt: `2026-10-0${i}T15:00:00.000Z` });
    await setDoc(doc(f, CL(closedId)), { ...legacyRecord(), address: closedAddr, status: 'closed', statusAt: 1, statusBy: 'morgan.manager@totalchb.com' }); });
  const N = await openApp(browser, 'morgan.manager@totalchb.com'), p = N.page;
  const pos = () => p.textContent('#nav-pos'), at = () => p.evaluate(() => decodeURIComponent(location.hash.replace('#/p/', '')));
  const order = [ids[2], ids[1], ids[0]];   // newest first, like the Properties page
  await check('opened from a search: Previous / Next step through that list in the page\'s order', async () => {
    await p.fill('#search', 'nav sample'); await p.waitForTimeout(200);
    assert.deepEqual(await p.$$eval('.prop-card', c => c.map(x => x.dataset.id)), order);
    await p.click(`.prop-card[data-id="${order[0]}"] .prop-title`); await p.waitForSelector('#view-check:not([hidden])');
    assert.equal(await pos(), '1 of 3'); assert.ok(await p.isDisabled('#nav-prev')); assert.ok(await p.isEnabled('#nav-next'));
    await p.click('#nav-next'); await p.waitForFunction(() => document.getElementById('nav-pos').textContent === '2 of 3');
    assert.equal(await at(), order[1]);
    assert.equal(await pos(), '2 of 3'); assert.equal(await p.textContent('#p-address'), addr(2));
  });
  await check('answering a question doesn\'t reorder the list while you step through it', async () => {
    await p.fill('[data-ans="3"]', 'Answered while stepping through');
    await p.waitForFunction(() => ['idle', 'saved'].includes(document.getElementById('live-pill').dataset.state), null, { timeout: 8000 });
    assert.equal(await pos(), '2 of 3');
    await p.click('#nav-next'); await p.waitForFunction(() => document.getElementById('nav-pos').textContent === '3 of 3');
    assert.equal(await at(), order[2]); assert.ok(await p.isDisabled('#nav-next'));
    await p.click('#nav-prev'); await p.waitForFunction(() => document.getElementById('nav-pos').textContent === '2 of 3');
  });
  await check('Jump To: the same list, the open one marked, searchable, Enter opens the first match', async () => {
    await p.click('#nav-jump'); await p.waitForSelector('.menu.jump');
    assert.deepEqual(await p.$$eval('.menu.jump [data-jump]', b => b.map(x => x.dataset.jump)), order);
    assert.equal(await p.getAttribute(`.menu.jump [data-jump="${order[1]}"]`, 'aria-current'), 'true');
    await p.fill('[data-jump-q]', '10 nav'); assert.deepEqual(await p.$$eval('.menu.jump [data-jump]:not([hidden])', b => b.map(x => x.dataset.jump)), [ids[0]]);
    await p.press('[data-jump-q]', 'Enter'); await p.waitForFunction(() => document.getElementById('nav-pos').textContent === '3 of 3');
    assert.equal(await p.textContent('#p-address'), addr(1));
  });
  await check('opened from a link: its own tab\'s list (a Closed property steps through Closed)', async () => {
    await p.goto('http://localhost:5173/?emulator#/p/' + encodeURIComponent(closedId)); await p.waitForSelector('#view-check:not([hidden])');
    await p.waitForFunction(() => /of \d+$/.test(document.getElementById('nav-pos').textContent));
    await p.click('#nav-jump'); await p.waitForSelector('.menu.jump');
    const tags = await p.$$eval('.menu.jump [data-jump] .tag', t => t.map(x => x.textContent.trim().toLowerCase()));
    assert.ok(tags.length >= 1 && tags.every(t => t === 'closed'), tags.join(',')); await p.keyboard.press('Escape');
    await p.click('a.link-btn'); await p.waitForSelector('#view-home:not([hidden])');
  });
  await check('moving between properties: no console errors, no sideways scroll on a phone', async () => {
    await p.setViewportSize({ width: 360, height: 800 }); await p.click(`.prop-card .prop-title`); await p.waitForSelector('#view-check:not([hidden])');
    assert.ok(await noHScroll(p)); assert.ok(await p.isVisible('#nav-next'));
    const errs = N.errors.filter(e => !/ERR_FAILED|net::|Failed to load resource/.test(e)); assert.deepEqual(errs, []);
  });
  await N.context.close();
})();

// ---------------------------------------------------------------- Login As User (Remy only, like the Team Hub)
console.log('\nGlass controls (docs/GLASS-UI.md in the Team Hub)');
await (async () => {
  const addr = '7 Glass Sample Ln, Exampleton FL 33070', id = safeId(addr);
  await env.withSecurityRulesDisabled(async c => { await setDoc(doc(c.firestore(), CL(id)), { ...legacyRecord(), address: addr }); });
  const G = await openApp(browser, 'morgan.manager@totalchb.com'), p = G.page;
  await p.waitForFunction(i => window.__TC_MAP && document.querySelector(`.prop-card[data-id="${CSS.escape(i)}"]`), id, { timeout: 15000 }); await p.evaluate(i => { location.hash = "#/p/" + encodeURIComponent(i); }, id); await p.waitForSelector('#view-check:not([hidden])');
  await check('the kit loads once (glass.css and glass.js), and the property page uses its classes', async () => {
    assert.equal(await p.evaluate(() => typeof window.Glass), 'object');
    assert.equal(await p.evaluate(() => document.querySelectorAll('link[href="glass.css"]').length + document.querySelectorAll('script[src="glass.js"]').length), 2);
    assert.ok(await p.evaluate(() => document.getElementById('view-check').classList.contains('glass')));
    for (const b of ['nav-prev', 'nav-jump', 'nav-next', 'status-btn', 'activity-btn', 'print-btn', 'expand-btn', 'collapse-btn', 'delete-btn'])
      assert.ok(await p.evaluate(x => document.getElementById(x).classList.contains('g-btn'), b), b + ' is a glass button');
    assert.ok(await p.evaluate(() => document.getElementById('status-btn').classList.contains('g-indigo')));
    assert.ok(await p.evaluate(() => document.getElementById('delete-btn').classList.contains('g-danger')));
    assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('[data-ans="0"]')).paddingRight), '44px', 'the answer box keeps room for its link button');
  });
  await check('a title becomes a glass tip on hover, and goes back afterwards', async () => {
    await p.hover('#nav-jump'); await p.waitForSelector('.g-tip:popover-open', { timeout: 3000 });
    assert.equal(await p.textContent('.g-tip'), 'Jump to another property');
    await p.mouse.move(5, 5); await p.waitForTimeout(100);
    assert.equal(await p.getAttribute('#nav-jump', 'title'), 'Jump to another property');
  });
  await check('menus: the glass list, arrows and Home / End move through it, Escape closes it and returns to the button', async () => {
    await p.click('#status-btn'); await p.waitForSelector('.menu.g-pop');
    const items = await p.$$eval('.menu .g-item', b => b.map(x => x.textContent.trim()));
    assert.ok(items.length >= 2, 'status menu has items');
    await p.keyboard.press('ArrowDown'); assert.equal(await p.evaluate(() => document.activeElement.textContent.trim()), items[0]);
    await p.keyboard.press('ArrowDown'); assert.equal(await p.evaluate(() => document.activeElement.textContent.trim()), items[1]);
    await p.keyboard.press('End'); assert.equal(await p.evaluate(() => document.activeElement.textContent.trim()), items[items.length - 1]);
    await p.keyboard.press('Home'); assert.equal(await p.evaluate(() => document.activeElement.textContent.trim()), items[0]);
    await p.keyboard.press('Escape'); assert.equal(await p.$('.menu'), null); assert.equal(await p.evaluate(() => document.activeElement.id), 'status-btn');
  });
  await check('windows: the glass window; marking Cancelled starts on Cancel; Escape cancels it and nothing changes', async () => {
    await p.click('#status-btn'); await p.click('[data-st="cancelled"]'); await p.waitForSelector('.modal.g-window');
    assert.ok(await p.evaluate(() => document.querySelector('.modal-scrim').classList.contains('g-backdrop')));
    assert.ok(await p.evaluate(() => document.querySelector('[data-m-ok]').classList.contains('g-primary')), 'the red button confirms a removal');
    await p.waitForFunction(() => document.activeElement && document.activeElement.hasAttribute('data-m-cancel'), null, { timeout: 2000 });
    await p.keyboard.press('Escape'); await p.waitForSelector('.modal', { state: 'detached' });
    assert.equal((await read(id)).status, undefined, 'still Open');
  });
  await check('a window\'s error sits under its field in red and clears as you type', async () => {
    await p.click('#delete-btn'); await p.waitForSelector('.modal [data-m-input]');
    await p.fill('[data-m-input]', 'not-it'); await p.click('[data-m-ok]'); await p.waitForSelector('.modal .g-error:not([hidden])');
    assert.ok(await p.evaluate(() => document.querySelector('[data-m-input]').classList.contains('g-invalid')));
    await p.type('[data-m-input]', 'x'); assert.ok(await p.isHidden('.modal .g-error'));
    assert.ok(!(await p.evaluate(() => document.querySelector('[data-m-input]').classList.contains('g-invalid'))));
    await p.click('[data-m-cancel]'); assert.ok(await read(id), 'nothing deleted');
  });
  await check('the Properties page: glass tabs (Open chosen), glass search, the one red button is New Property', async () => {
    await p.click('a.link-btn'); await p.waitForSelector('#view-home:not([hidden])');
    assert.ok(await p.evaluate(() => document.documentElement.classList.contains('glass')));
    assert.ok(await p.evaluate(() => document.querySelector('.tabs-line [role="tablist"]').matches('.g-tabs.g-main')));
    assert.equal(await p.getAttribute('[data-tab="open"]', 'aria-pressed'), 'true');
    assert.equal(await p.evaluate(() => getComputedStyle(document.getElementById('search')).paddingLeft), '42px', 'the search box keeps room for its icon');
    assert.deepEqual(await p.$$eval('#view-home .g-primary', b => b.map(x => x.id)), ['new-btn']);
    assert.equal(await p.evaluate(() => document.querySelectorAll('.btn, .switch').length), 0, 'no old buttons or switches left');
  });
  await check('Team Members and Help open as glass windows; Escape closes each', async () => {
    await p.click('#avatar-btn'); await p.waitForSelector('.menu.acct .g-item'); await p.click('[data-team]'); await p.waitForSelector('.tm.g-window');
    assert.ok(await p.evaluate(() => document.querySelector('.tm-scrim').classList.contains('g-backdrop')));
    assert.ok(await p.evaluate(() => document.querySelector('.tm-x').matches('.g-btn.g-icon')));
    await p.keyboard.press('Escape'); await p.waitForSelector('.tm', { state: 'detached' });
    await p.click('#avatar-btn'); await p.click('[data-help]'); await p.waitForSelector('.help-panel');
    assert.ok(await p.evaluate(() => document.querySelector('.help-close').matches('.g-btn.g-icon')));
    assert.ok(await p.evaluate(() => getComputedStyle(document.querySelector('.help-panel')).backdropFilter.includes('blur')));
    await p.keyboard.press('Escape'); await p.waitForSelector('.help-panel', { state: 'detached' });
  });
  await check('no browser-default controls: no select, checkbox, radio, alert, confirm or prompt in the app', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
    for (const re of [/<select/, /type="checkbox"/, /type="radio"/, /\balert\(/, /[^.\w]confirm\(/, /\bprompt\(/]) assert.doesNotMatch(html, re);
  });
  await check('no console errors with the glass controls', () => { const errs = G.errors.filter(e => !/ERR_FAILED|net::|Failed to load resource/.test(e)); assert.deepEqual(errs, []); });
  await G.context.close();
})();

console.log('\nLogin As User (Remy only)');
await (async () => {
  const REMY = 'systems@totalchb.com', ALEX = 'alex.tester@totalchb.com', ADDR = '77 Login Sample Rd, Exampleton FL 33077', id = safeId(ADDR);
  await env.withSecurityRulesDisabled(async c => { await setDoc(doc(c.firestore(), CL(id)), { ...legacyRecord(), address: ADDR, updatedBy: 'morgan.manager@totalchb.com' }); });
  const call = async (body, token) => { const r = await fetch('http://localhost:5173/api/login-as', { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) }); return { code: r.status, body: await r.json() }; };
  const R = await openApp(browser, REMY);
  await check('Team Members (from the hub, read-only) for managers and Remy; Login As User on each person only for Remy', async () => {
    await A.page.click('#avatar-btn'); assert.equal(await A.page.$('[data-team]'), null, 'members: no Team Members'); await A.page.keyboard.press('Escape');
    const M2 = await openApp(browser, 'morgan.manager@totalchb.com');
    await M2.page.click('#avatar-btn'); await M2.page.click('[data-team]'); await M2.page.waitForSelector('.tm');
    const t = await M2.page.textContent('.tm'); assert.match(t, /Managers/); assert.match(t, /Alex Tester/); assert.doesNotMatch(t, /Refresh From Hub|Last refreshed|Not refreshed/, 'managers: no refresh line or button');
    assert.equal(await M2.page.$('.tm [data-as]'), null, 'managers: no Login As'); await M2.context.close();
    await R.page.click('#avatar-btn'); await R.page.click('[data-team]'); await R.page.waitForSelector(`.tm [data-as="${ALEX}"]`);
    assert.equal(await R.page.$(`.tm [data-as="${REMY}"]`), null, 'not on himself');
    assert.ok(await R.page.$('.tm [data-tm-refresh]'), 'Remy: Refresh From Hub'); assert.match(await R.page.textContent('.tm-foot'), /refreshed/);
    await R.page.click('[data-tm-close]'); assert.equal(await R.page.$('.tm'), null);
  });
  await check('the server refuses: no sign-in, anyone but Remy, other domains, unknown people, Back To Remy without Login As', async () => {
    const remyTok = await R.page.evaluate(() => window.__emuToken()), alexTok = await A.page.evaluate(() => window.__emuToken());
    assert.equal((await call({ email: ALEX })).code, 401);
    assert.equal((await call({ email: 'morgan.manager@totalchb.com' }, alexTok)).code, 403, 'a member cannot');
    assert.equal((await call({ email: 'someone@gmail.com' }, remyTok)).code, 400);
    assert.equal((await call({ email: REMY }, remyTok)).code, 400, 'not as himself');
    assert.equal((await call({ email: 'nobody.here@totalchb.com' }, remyTok)).code, 404, 'never signed in to TC Checklist');
    assert.equal((await call({ back: true }, remyTok)).code, 403);
    assert.equal((await call({ back: true }, alexTok)).code, 403);
  });
  await check('a changed email: Login As opens the old account until they sign in with the new one', async () => {
    const remyTok = await R.page.evaluate(() => window.__emuToken());
    assert.equal((await call({ email: 'nate@totalchb.com' }, remyTok)).code, 404, 'no account under either email yet');
    const Wl = await openApp(browser, 'will@totalchb.com'); await Wl.context.close();   // the old account signs in once
    assert.equal((await call({ email: 'nate@totalchb.com' }, remyTok)).code, 200);
  });
  await check('Remy logs in as a member: the amber bar, their role, their delete rights', async () => {
    await R.page.click('#avatar-btn'); await R.page.click('[data-team]'); await R.page.waitForSelector(`.tm [data-as="${ALEX}"]`);
    await R.page.click(`.tm [data-as="${ALEX}"]`); await R.page.waitForSelector('.modal h2:has-text("Login As Alex Tester?")'); await R.page.click('.modal [data-m-ok]');
    await R.page.waitForSelector('#imp-bar:not([hidden])', { timeout: 15000 });
    assert.equal(await R.page.textContent('#imp-text'), `Viewing TC Checklist as Alex Tester (${ALEX})`);
    await R.page.click('#avatar-btn'); const menu = await R.page.textContent('.menu'); assert.match(menu, /Member · TC/); assert.equal(await R.page.$('[data-team]'), null, 'viewing as a member: no Team Members');
    await R.page.keyboard.press('Escape');
    const imp = await R.page.evaluate(() => window.__emuToken());
    assert.equal((await call({ email: 'morgan.manager@totalchb.com' }, imp)).code, 403, 'no Login As from a borrowed sign-in (server)');
    await R.page.click(`.prop-card[data-id="${id}"] .prop-title`); await R.page.waitForSelector('#view-check:not([hidden])');
    await R.page.click('#delete-btn'); await R.page.waitForSelector('.modal'); assert.match(await R.page.textContent('.modal'), /Ask A Team Leader/i, 'a member cannot delete'); await R.page.click('[data-m-cancel]');
  });
  await check('what Remy changes as them is saved as them, "via Remy", and shows on the property', async () => {
    await R.page.fill('[data-ans="3"]', 'Typed while viewing as Alex');
    await R.page.waitForFunction(() => ['idle', 'saved'].includes(document.getElementById('live-pill').dataset.state), null, { timeout: 8000 });
    const d = await read(id);
    assert.equal(d.answers.ans_3, 'Typed while viewing as Alex'); assert.equal(d.updatedBy, ALEX); assert.equal(d.updatedVia, REMY);
    await R.page.waitForFunction(() => /\(via /.test(document.getElementById('p-meta').textContent));
  });
  await check('Back To Remy: his own sign-in again, without Google', async () => {
    await R.page.click('#imp-back'); await R.page.waitForSelector('#imp-bar[hidden]', { state: 'attached', timeout: 15000 });
    await R.page.waitForSelector('#app:not([hidden])'); await R.page.waitForSelector('.prop-card');
    const tok = await R.page.evaluate(() => window.__emuToken()), email = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).email;
    assert.equal(email, REMY);
    await R.page.click('#avatar-btn'); await R.page.click('[data-team]'); await R.page.waitForSelector('.tm [data-as]'); await R.page.click('[data-tm-close]');
  });
  await check('the next ordinary save clears the "via" note', async () => {
    await R.page.click(`.prop-card[data-id="${id}"] .prop-title`); await R.page.waitForSelector('#view-check:not([hidden])');
    await R.page.fill('[data-ans="4"]', 'Typed by Remy himself');
    await R.page.waitForFunction(() => ['idle', 'saved'].includes(document.getElementById('live-pill').dataset.state), null, { timeout: 8000 });
    const d = await read(id); assert.equal(d.updatedBy, REMY); assert.ok(!('updatedVia' in d));
  });
  await check('an Admin: Team Members in the hub\'s layout, Login As on Team Leaders and Members only (the server checks too), then back', async () => {
    const D = await openApp(browser, 'ada.admin@totalchb.com');
    await D.page.click('#avatar-btn'); assert.match(await D.page.textContent('.menu'), /Admin/); await D.page.click('[data-team]'); await D.page.waitForSelector('.tm');
    const t = await D.page.textContent('.tm'); assert.match(t, /Admins/); assert.match(t, /Dept View/); assert.match(t, /Sees/);
    assert.ok(await D.page.$(`.tm [data-as="${ALEX}"]`), 'on a Member'); assert.ok(await D.page.$('.tm [data-as="lee.leader@totalchb.com"]'), 'on a Team Leader');
    assert.equal(await D.page.$('.tm [data-as="morgan.manager@totalchb.com"]'), null, 'not on a Manager'); assert.equal(await D.page.$(`.tm [data-as="${REMY}"]`), null, 'not on Remy');
    await D.page.click('[data-tm-close]');
    const adaTok = await D.page.evaluate(() => window.__emuToken());
    assert.equal((await call({ email: 'morgan.manager@totalchb.com' }, adaTok)).code, 403, 'an Admin cannot log in as a Manager (server)');
    const r = await call({ email: ALEX }, adaTok); assert.equal(r.code, 200);
    assert.equal(D.errors.filter(e => !/ERR_FAILED|net::|Failed to load resource/.test(e)).length, 0);
    await D.context.close();
  });
  await check('without the key Login As is off, only this project\'s key counts, and the emulator is never used on Vercel', () => {
    const { admin } = require(join(ROOT, 'api/_lib/admin.js'));
    assert.equal(admin({}), null);
    assert.equal(admin({ TC_FIREBASE_SERVICE_ACCOUNT: 'not json' }), null);
    assert.equal(admin({ TC_FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'another-project', private_key: 'x', client_email: 'y' }) }), null);
    assert.equal(admin({ FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099', VERCEL: '1' }), null);
  });
  await check('Login As User: no console errors', () => { const errs = R.errors.filter(e => !/ERR_FAILED|net::|Failed to load resource/.test(e)); assert.deepEqual(errs, []); });
  await R.context.close();
})();

// ---------------------------------------------------------------- screenshots: light/dark x desktop/phone
console.log('\nScreens (light and dark, desktop and 390px phone)');
await env.withSecurityRulesDisabled(async c => {
  const f = c.firestore(), mk = (addr, n, extra = {}) => { const r = legacyRecord(); r.address = addr; for (let i = 0; i < 79; i++) r.checks['chk_' + i] = i < n;
    r.updatedBy = 'morgan.manager@totalchb.com'; return setDoc(doc(f, CL(safeId(addr))), { ...r, ...extra }); };
  await mk('3150 Example Ave, Sampleton FL 00001', 41); await mk('9 Placeholder Ct, Mockville FL 00002', 79);
  await mk('48 Demo Blvd, Fakeburg FL 00003', 12, { status: 'closed', statusAt: Date.parse('2026-10-30T15:00:00Z'), statusBy: 'morgan.manager@totalchb.com',
    statusLog: [{ status: 'closed', at: Date.parse('2026-10-30T15:00:00Z'), by: 'morgan.manager@totalchb.com' }] });
});
const shots = [];
for (const theme of ['light', 'dark']) for (const [w, h, size] of [[1280, 900, 'desktop'], [390, 844, 'phone']]) {
  await check(`${theme} ${size}: screens render with no sideways scroll`, async () => {
    const S = await openApp(browser, 'alex.tester@totalchb.com', { viewport: { width: w, height: h }, theme });
    const p = S.page, name = s => { const f = join(OUT, `${theme}-${size}-${s}.png`); shots.push(f); return f; };
    await p.waitForSelector('.prop-card'); await p.waitForTimeout(400);
    assert.ok(await noHScroll(p), 'home scrolls sideways'); await p.screenshot({ path: name('1-home') });
    await p.fill('#search', 'pat hoa'); await p.waitForTimeout(150); await p.screenshot({ path: name('2-search') }); await p.fill('#search', '');
    await p.click(`.prop-card[data-id="${lid}"] .prop-title`); await p.waitForSelector('#view-check:not([hidden])'); await p.waitForTimeout(300);
    assert.ok(await noHScroll(p), 'checklist scrolls sideways');
    await p.screenshot({ path: name('3-checklist') }); await p.screenshot({ path: name('4-checklist-full'), fullPage: true });
    await p.click('#status-btn'); await p.waitForTimeout(150); await p.screenshot({ path: name('5-status-menu') }); await p.keyboard.press('Escape');
    if (size === 'phone') { await p.click('#avatar-btn'); await p.click('[data-online]'); } else await p.click('#active-btn'); await p.waitForTimeout(150); await p.screenshot({ path: name('6-active-users') }); await p.keyboard.press('Escape');
    await p.click('#delete-btn'); await p.waitForSelector('.modal'); await p.waitForTimeout(150); await p.screenshot({ path: name('7-delete-confirm') }); await p.click('[data-m-cancel]');
    await p.click('#avatar-btn'); await p.click('[data-help]'); await p.waitForSelector('.help-panel h2[data-sec]'); await p.waitForTimeout(250); await p.screenshot({ path: name('7b-help') }); await p.keyboard.press('Escape');
    await p.click('a.link-btn'); await p.click('[data-tab="closed"]'); await p.click('.prop-card .prop-title'); await p.waitForSelector('#locked-note:not([hidden])'); await p.waitForTimeout(500);
    await p.screenshot({ path: name('8-closed') });
    await p.click('a.link-btn'); await p.click('#new-btn'); await p.waitForTimeout(150); await p.screenshot({ path: name('9-new-property') }); await p.click('[data-m-cancel]');
    const errs = S.errors.filter(e => !/ERR_FAILED|net::|Failed to load resource/.test(e)); assert.deepEqual(errs, []);
    await S.context.close();
  });
}
await check('sign-in and loading screens', async () => {
  for (const theme of ['light', 'dark']) for (const [w, h, size] of [[1280, 900, 'desktop'], [390, 844, 'phone']]) {
    const S = await openApp(browser, null, { viewport: { width: w, height: h }, theme });
    await S.page.waitForSelector('#gate:not([hidden])'); await S.page.waitForTimeout(400);
    await S.page.screenshot({ path: join(OUT, `${theme}-${size}-0-sign-in.png`) });
    await S.page.evaluate(() => { const s = document.getElementById('splash'); s.hidden = false; s.classList.remove('out'); });
    await S.page.screenshot({ path: join(OUT, `${theme}-${size}-0-loading.png`) });
    await S.context.close();
  }
});
await A.context.close(); await B.context.close(); await browser.close(); await env.cleanup();

// ---------------------------------------------------------------- service worker: v1 devices pick up new versions
console.log('\nApp updates (service worker)');
async function swSite(port) {
  const dir = join(OUT, 'sw-site-' + port); mkdirSync(dir, { recursive: true });
  const oldSw = execSync(`git show ${ORIGINAL}:service_worker.js`, { cwd: ROOT, encoding: 'utf8' }).replace(/'https:\/\/raw[^']*',?\s*/g, '');
  // the old page only registers; the new one also checks for a newer worker straight away, as index.html now does
  const oldPage = v => `<!doctype html><title>${v}</title><body>${v}<script>navigator.serviceWorker.register('./service_worker.js')</script>`;
  const newPage = v => `<!doctype html><title>${v}</title><body>${v}<script>navigator.serviceWorker.register('./service_worker.js').then(r => r.update())</script>`;
  writeFileSync(join(dir, 'manifest.json'), '{}'); writeFileSync(join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(dir, 'service_worker.js'), oldSw); writeFileSync(join(dir, 'index.html'), oldPage('OLD-VERSION'));
  const srv = await serve(dir, port);
  const b = await chromium.launch(), c = await b.newContext({ serviceWorkers: 'allow' }); await c.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, r => r.abort());
  const p = await c.newPage(); await p.goto(`http://localhost:${port}/`);
  await p.waitForFunction(() => navigator.serviceWorker.ready.then(() => true)); await p.reload(); await p.waitForFunction(() => !!navigator.serviceWorker.controller);
  writeFileSync(join(dir, 'index.html'), newPage('NEW-VERSION'));
  await p.reload(); assert.match(await p.textContent('body'), /OLD-VERSION/, 'the old worker should be stuck on its cached copy (the bug)');
  writeFileSync(join(dir, 'service_worker.js'), readFileSync(join(ROOT, 'service_worker.js'), 'utf8'));
  return { dir, p, b, srv, newPage };
}
const v2Only = p => p.waitForFunction(async () => (await caches.keys()).join() === 'tchb-checklist-cache-v2', null, { timeout: 10000 });
await check('old-worker devices update on the browser\'s own daily check, then always get the newest page', async () => {
  const { dir, p, b, srv, newPage } = await swSite(5174);
  await p.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update()));   // what the browser does about once a day
  await v2Only(p); await p.reload(); assert.match(await p.textContent('body'), /NEW-VERSION/);
  writeFileSync(join(dir, 'index.html'), newPage('NEWER-VERSION')); await p.reload(); assert.match(await p.textContent('body'), /NEWER-VERSION/);
  await b.close(); srv.close();
});
await check('or straight away after one hard reload (Ctrl+Shift+R)', async () => {
  const { p, b, srv } = await swSite(5175);
  const cdp = await p.context().newCDPSession(p); await cdp.send('Page.reload', { ignoreCache: true }); await p.waitForLoadState('load');
  assert.match(await p.textContent('body'), /NEW-VERSION/);
  await v2Only(p); await p.reload(); assert.match(await p.textContent('body'), /NEW-VERSION/);
  await b.close(); srv.close();
});
await check('offline: the last page still opens from the saved copy', async () => {
  const { p, b, srv } = await swSite(5176);
  await p.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update())); await v2Only(p); await p.reload();
  srv.close(); await p.context().setOffline(true); await p.reload(); assert.match(await p.textContent('body'), /NEW-VERSION/);
  await b.close();
});

// ---------------------------------------------------------------- /api/team (hub names)
console.log('\nHub names function (/api/team)');
await (async () => {
  const crypto = await import('node:crypto');
  const { verifyIdToken, sign } = require(join(ROOT, 'api/_lib/hub.js'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }), certs = { k1: pem };
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url'), t = Math.floor(Date.now() / 1000);
  const jwt = (claims, kid = 'k1') => { const h = b64({ alg: 'RS256', kid }), p = b64({ aud: 'tc-1st-call-checklist', iss: 'https://securetoken.google.com/tc-1st-call-checklist', sub: 'u1', iat: t - 10, exp: t + 3000, email: 'alex.tester@totalchb.com', email_verified: true, ...claims });
    return h + '.' + p + '.' + crypto.sign('RSA-SHA256', Buffer.from(h + '.' + p), privateKey).toString('base64url'); };
  await check('accepts a verified @totalchb.com token for this project', async () => assert.equal(await verifyIdToken(jwt({}), { certs }), 'alex.tester@totalchb.com'));
  await check('rejects other domains, unverified, other projects, expired and forged tokens', async () => {
    for (const bad of [jwt({ email: 'x@gmail.com' }), jwt({ email_verified: false }), jwt({ aud: 'other' }), jwt({ exp: t - 5 }), jwt({}, 'nope'), jwt({}).slice(0, -4) + 'AAAA', 'junk'])
      await assert.rejects(verifyIdToken(bad, { certs }));
  });
  await check('signs hub requests exactly like the hub expects (api/_lib/titleagent.js)', () => {
    const body = '{}', ts = 1700000000, h = sign('s3cret', body, ts);
    assert.equal(h['X-Hub-Signature'], 'sha256=' + crypto.createHmac('sha256', 's3cret').update(ts + '.' + body).digest('hex'));
  });
  await check('the hub team keeps Admin, Sees and Dept View; unknown roles are Members', () => {
    const { slim } = require(join(ROOT, 'api/_lib/hub.js'));
    assert.deepEqual(slim([{ name: 'A', email: 'A@totalchb.com', role: 'admin', sees: ['tc', 3], deptView: true }, { email: 'b@totalchb.com', role: 'boss' }]),
      [{ name: 'A', email: 'a@totalchb.com', photo: '', role: 'admin', dept: '', sees: ['TC'], deptView: true },
       { name: '', email: 'b@totalchb.com', photo: '', role: 'member', dept: '', sees: [], deptView: false }]);
  });
  await check('handler: 401 without sign-in, 503 until the secret is set, then the whole team from the hub, saved once', async () => {
    const handler = require(join(ROOT, 'api/team.js'));
    const call = async (headers = {}, body) => { const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
      await handler({ method: 'POST', headers, body }, res); return { code: res.statusCode, body: JSON.parse(res.body) }; };
    const realFetch = global.fetch; let hubCall = null, hubCalls = 0;
    global.fetch = async (url, init) => {
      if (String(url).includes('securetoken')) return { ok: true, status: 200, json: async () => certs };
      hubCall = { url, init }; hubCalls++; return { ok: true, status: 200, json: async () => ({ people: [{ name: 'Alex Tester', email: 'Alex.Tester@totalchb.com', role: 'manager', dept: 'TC', photo: '' }] }) };
    };
    try {
      assert.equal((await call()).code, 401);
      delete process.env.HUB_SYNC_SECRET; assert.equal((await call({ authorization: 'Bearer ' + jwt({}) })).code, 503);
      process.env.HUB_SYNC_SECRET = 'test-secret';
      const r = await call({ authorization: 'Bearer ' + jwt({}) });
      assert.equal(r.code, 200); assert.deepEqual(r.body.people, [{ name: 'Alex Tester', email: 'alex.tester@totalchb.com', photo: '', role: 'manager', dept: 'TC', sees: [], deptView: false }]);
      assert.equal(hubCall.url, (process.env.HUB_URL || 'https://hub.totalchb.com') + '/api/title-agent/team');
      const ts = hubCall.init.headers['X-Hub-Timestamp'];
      assert.equal(hubCall.init.body, '{"all":true}');
      assert.equal(hubCall.init.headers['X-Hub-Signature'], 'sha256=' + crypto.createHmac('sha256', 'test-secret').update(ts + '.' + hubCall.init.body).digest('hex'));
      assert.equal(r.body.by, 'Universal Team Hub'); assert.ok(r.body.at);
      // saved: the next person gets the saved team without asking the hub (no timed refreshes)
      const again = await call({ authorization: 'Bearer ' + jwt({}) }); assert.equal(again.code, 200); assert.equal(hubCalls, 1);
      // Refresh From Hub: Remy only
      assert.equal((await call({ authorization: 'Bearer ' + jwt({}) }, { refresh: true })).code, 403);
      const remy = await call({ authorization: 'Bearer ' + jwt({ email: 'systems@totalchb.com' }) }, { refresh: true });
      assert.equal(remy.code, 200); assert.equal(hubCalls, 2);
      // the hub says its Team Members changed (signed); a wrong signature or a team with no Managers changes nothing
      const team = { event: 'team', by: 'Sample Boss', people: [{ name: 'Boss Sample', email: 'boss@totalchb.com', role: 'manager' }] };
      const raw = JSON.stringify(team), signed = secret => ({ 'x-hub-timestamp': String(Math.floor(Date.now() / 1000)), 'x-hub-signature': sign(secret, raw, Math.floor(Date.now() / 1000))['X-Hub-Signature'] });
      assert.equal((await call(signed('nope'), raw)).code, 401);
      assert.equal((await call(signed('test-secret'), JSON.stringify({ people: [{ email: 'x@totalchb.com', role: 'member' }] }))).code, 401, 'signed for another body');
      assert.equal((await call(signed('test-secret'), raw)).code, 200);
      const now = await call({ authorization: 'Bearer ' + jwt({}) });
      assert.equal(now.body.by, 'Sample Boss'); assert.deepEqual(now.body.people.map(p => p.email), ['boss@totalchb.com']); assert.equal(hubCalls, 2);
    } finally { global.fetch = realFetch; delete process.env.HUB_SYNC_SECRET; }
  });
})();

console.log(`\n${passed} passed, ${failed} failed. Screenshots: ${shots.length + 8} in tests/out/`);
process.exit(failed ? 1 : 0);

// Glass controls screenshots (tests/out/glass/): the property page, its menu, a window and a tip, light and dark, at
// 1360, 820 and 390 wide. Made-up properties only, inside the Firebase emulators: cd tests && node run.mjs glass-shots.mjs
import { readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, '..'), OUT = join(HERE, 'out/glass');
mkdirSync(OUT, { recursive: true });
const BASE = ['artifacts', 'tchb-checklist-live', 'public', 'data'];
const safeId = a => encodeURIComponent(a).replace(/\./g, '%2E');
const FILL = ['Yes', 'No', 'Confirmed with seller', 'N/A', 'Sample answer'];
function rec(address, n, extra = {}) {
  const checks = {}, answers = {};
  for (let i = 0; i < 79; i++) checks['chk_' + i] = false;
  for (let i = 0; i < 81; i++) answers['ans_' + i] = '';
  for (let q = 0; q < n; q++) answers['ans_' + (q <= 5 ? q : q + 2)] = FILL[q % FILL.length];
  return { address, crmLink: n % 2 ? 'https://app.gohighlevel.com/v2/location/sample/contacts/detail/demo' : '', checks, answers,
    updatedAt: new Date(Date.parse('2026-11-03T15:00:00Z') - n * 3600e3).toISOString(), updatedBy: 'alex.tester@totalchb.com', ...extra };
}
const STREETS = ['Sample Palm Dr', 'Demo Oak Ln', 'Placeholder Ct', 'Fictional Ave', 'Mock Harbor Way', 'Test Ridge Rd', 'Example Bay St', 'Pretend Pine Pl', 'Imaginary Elm Blvd', 'Madeup Maple Ter', 'Dummy Dune Dr', 'Specimen Shore Ct'];
const SAMPLES = STREETS.map((st, i) => rec(`${100 + i * 37} ${st}, Exampleton FL 330${String(i).padStart(2, '0')}`, [11, 41, 79, 3, 66, 25, 0, 52, 18, 70, 33, 8][i]));
SAMPLES.push(rec('51 Closed Sample Way, Mockville FL 33090', 79, { status: 'closed', statusAt: Date.parse('2026-10-29T18:30:00Z'), statusBy: 'morgan.manager@totalchb.com' }));

const env = await initializeTestEnvironment({ projectId: 'demo-tc-checklist', firestore: { host: '127.0.0.1', port: 8080, rules: readFileSync(join(ROOT, 'firebase/firestore.rules'), 'utf8') } });
await env.clearFirestore();
await env.withSecurityRulesDisabled(async c => {
  const f = c.firestore();
  for (const r of SAMPLES) await setDoc(doc(f, [...BASE, 'checklists', safeId(r.address)].join('/')), r);
  for (const [uid, email, type] of [['u1', 'morgan.manager@totalchb.com', 'Desktop'], ['u2', 'lee.leader@totalchb.com', 'Mobile']])
    await setDoc(doc(f, [...BASE, 'active_users', uid].join('/')), { email, sessions: { d1: { lastActive: Date.now(), type } } });
});

const browser = await chromium.launch();
async function open({ width, height = 900, theme = 'light', who = 'morgan.manager@totalchb.com' }) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 2, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    const u = new URL(route.request().url());
    if (['localhost', '127.0.0.1'].includes(u.hostname)) return route.continue();
    if (u.hostname === 'www.gstatic.com' && u.pathname.startsWith('/firebasejs/12.15.0/'))
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(join(HERE, 'node_modules/firebase', u.pathname.split('/').pop())) });
    if (u.hostname.startsWith('fonts.')) return route.continue();
    return route.abort();
  });
  await context.addInitScript(t => { try { localStorage.setItem('tchb-checklist-theme', t); } catch (e) {} }, theme);
  const page = await context.newPage();
  await page.goto('http://localhost:5173/?emulator#/'); await page.waitForFunction(() => window.__emuSignIn);
  await page.evaluate(w => window.__emuSignIn(w), who); await page.waitForSelector('.prop-card'); await page.waitForTimeout(700);
  return { context, page };
}

const target = SAMPLES[1], id = safeId(target.address);
let n = 0, bad = 0;
const shot = async (page, name) => { await page.screenshot({ path: join(OUT, name + '.png') }); n++; };
for (const theme of ['light', 'dark']) for (const width of [1360, 820, 390]) {
  const { context, page } = await open({ width, theme, height: width === 390 ? 844 : 900 });
  await page.evaluate(i => { location.hash = '#/p/' + encodeURIComponent(i); }, id); await page.waitForSelector('#view-check:not([hidden])'); await page.waitForTimeout(500);
  const tag = `${width}-${theme}`;
  const r = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  if (r.sw > r.w) { bad++; console.log(`  FAIL  ${tag}: page is ${r.sw}px wide in a ${r.w}px window`); }
  await shot(page, `property-${tag}`);
  if (width !== 390) { await page.hover('#nav-jump'); await page.waitForSelector('.g-tip:popover-open'); await shot(page, `tip-${tag}`); await page.mouse.move(2, 600); }
  await page.click('#status-btn'); await page.waitForSelector('.menu.g-pop'); await page.keyboard.press('ArrowDown'); await page.waitForTimeout(250); await shot(page, `status-menu-${tag}`);
  await page.click('[data-st="cancelled"]'); await page.waitForSelector('.modal.g-window'); await page.waitForTimeout(400); await shot(page, `mark-cancelled-window-${tag}`);
  await page.keyboard.press('Escape'); await page.waitForSelector('.modal', { state: 'detached' });
  await page.click('#delete-btn'); await page.waitForSelector('.modal [data-m-input]'); await page.fill('[data-m-input]', 'wrong');
  await page.click('[data-m-ok]'); await page.waitForSelector('.modal .g-error:not([hidden])'); await page.waitForTimeout(300); await shot(page, `delete-error-${tag}`);
  await page.click('[data-m-cancel]');
  await page.click('#nav-jump'); await page.waitForSelector('.menu.jump'); await page.waitForTimeout(300); await shot(page, `jump-list-${tag}`); await page.keyboard.press('Escape');
  await page.click('a.link-btn'); await page.waitForSelector('#view-home:not([hidden])'); await page.waitForTimeout(300); await shot(page, `properties-${tag}`);
  await page.click('#avatar-btn'); await page.waitForSelector('.menu.acct'); await page.waitForTimeout(250); await shot(page, `photo-menu-${tag}`);
  await page.click('[data-team]'); await page.waitForSelector('.tm.g-window'); await page.waitForTimeout(300); await shot(page, `team-members-${tag}`);
  await page.keyboard.press('Escape'); await page.waitForSelector('.tm', { state: 'detached' });
  await page.click('#avatar-btn'); await page.click('[data-help]'); await page.waitForSelector('.help-panel'); await page.waitForTimeout(600); await shot(page, `help-${tag}`);
  await page.keyboard.press('Escape'); await page.waitForSelector('.help-panel', { state: 'detached' });
  await page.click('#new-btn'); await page.waitForSelector('.modal [data-m-input]'); await page.waitForTimeout(300); await shot(page, `new-property-${tag}`); await page.keyboard.press('Escape');
  const r2 = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  if (r2.sw > r2.w) { bad++; console.log(`  FAIL  ${tag} (Properties): page is ${r2.sw}px wide in a ${r2.w}px window`); }
  await context.close();
  if (width !== 820) {
    const c = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme: theme, deviceScaleFactor: 2, serviceWorkers: 'block' });
    await c.route('**/*', route => {
      const u = new URL(route.request().url());
      if (['localhost', '127.0.0.1'].includes(u.hostname)) return route.continue();
      if (u.hostname === 'www.gstatic.com' && u.pathname.startsWith('/firebasejs/12.15.0/'))
        return route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(join(HERE, 'node_modules/firebase', u.pathname.split('/').pop())) });
      if (u.hostname.startsWith('fonts.')) return route.continue();
      return route.abort();
    });
    await c.addInitScript(t => { try { localStorage.setItem('tchb-checklist-theme', t); } catch (e) {} }, theme);
    const g = await c.newPage(); await g.goto('http://localhost:5173/?emulator#/'); await g.waitForSelector('#gate:not([hidden])'); await g.waitForTimeout(500);
    await shot(g, `sign-in-${tag}`); await c.close();
  }
}
await browser.close(); await env.cleanup();
console.log(`${n} glass screenshots in tests/out/glass, ${bad} with sideways scrolling`);
if (bad) process.exit(1);

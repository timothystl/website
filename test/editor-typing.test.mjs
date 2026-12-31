// Typing on the page editor survives everything that happens around it.
//   node --experimental-loader ./test/html-loader.mjs test/editor-typing.test.mjs
//
// Reported: "I am having issues with typing and it resetting things." A redraw
// of the canvas replaced the field being typed in, and a redraw of the settings
// panel shut its open sections and dropped the caret. This drives the editor
// staff really use (/pages/:id/edit), which wraps the shared one.
import http from 'node:http';
import path from 'node:path';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import worker from '../website-admin-worker.js';
import { TINYMCE_VERSION } from '../admin/db.js';
import { newBlock, sanitizeBlocks } from '../admin/blocks.js';
import { ALL_PERMISSIONS } from '../admin/auth.js';

const root = (process.env.NODE_PATH || execSync('npm root -g').toString()).trim().split(path.delimiter)[0];
const { chromium } = createRequire(path.join(root, 'x.js'))('playwright');

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : (fail++, console.error('  ✗ ' + m)); };
const eq = (a, b, m) => ok(a === b, `${m} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const group = (n) => console.log('\n' + n);

function d1(db) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }; },
  });
  return { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())), exec: async (sql) => { db.exec(sql); } };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
globalThis.fetch = async () => new Response('{}', { status: 200 });
const db = new DatabaseSync(':memory:');
const env = { DB: d1(db), IMAGES: { get: async () => null, put: async () => ({}), delete: async () => {} } };
const origin = 'https://admin.timothystl.org';
await worker.fetch(new Request(origin + '/login'), env, ctx);

const token = '11'.repeat(32);
const stamp = new Date().toISOString();
db.prepare('INSERT INTO users (username, password_hash, permissions, created_at, active) VALUES (?,?,?,?,1)')
  .run('office', 'pbkdf2:1:x:y', JSON.stringify(ALL_PERMISSIONS), stamp);
const uid = db.prepare('SELECT id FROM users WHERE username = ?').get('office').id;
db.prepare('INSERT INTO sessions (token, user_id, username, permissions, expires_at, created_at) VALUES (?,?,?,?,?,?)')
  .run(token, uid, 'office', JSON.stringify(ALL_PERMISSIONS), new Date(Date.now() + 86400000).toISOString(), stamp);

const blocks = sanitizeBlocks([
  newBlock('text', { body: '<p>Opening paragraph.</p>' }),
  newBlock('callout', { title: 'Meeting', body: '<p>Details.</p>' }),
  { ...newBlock('download'), items: [], title: 'Voters Packet', url: '/docs/packet.pdf' },
]);
db.prepare("UPDATE pages SET blocks = ? WHERE id = 'about'").run(JSON.stringify(blocks));

const vendor = new URL('../admin/vendor/tinymce/', import.meta.url);
const TYPES = { '.js': 'text/javascript', '.css': 'text/css' };
let lastDraft = null;
const srv = http.createServer(async (q, r) => {
  const url = decodeURIComponent(q.url.split('?')[0]);
  const asset = '/assets/tinymce/' + TINYMCE_VERSION + '/';
  if (url.startsWith(asset)) {
    const f = new URL('./' + url.slice(asset.length), vendor);
    if (existsSync(f) && statSync(f).isFile()) {
      r.writeHead(200, { 'Content-Type': TYPES[path.extname(url)] || 'application/octet-stream' });
      return r.end(readFileSync(f));
    }
    r.writeHead(404); return r.end('nf');
  }
  const chunks = [];
  for await (const c of q) chunks.push(c);
  const sent = chunks.length ? Buffer.concat(chunks) : undefined;
  const res = await worker.fetch(new Request(origin + q.url, {
    method: q.method, body: sent,
    headers: { cookie: 'tlc_session=' + token, origin, 'content-type': q.headers['content-type'] || 'text/plain' },
  }), env, ctx);
  if (url.endsWith('/draft') && res.ok) lastDraft = JSON.parse(sent.toString()).blocks;
  const body = await res.arrayBuffer();
  r.writeHead(res.status, { 'Content-Type': res.headers.get('content-type') || 'text/html' });
  r.end(Buffer.from(body));
});
await new Promise((r) => srv.listen(0, r));

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/opt/pw-browsers/chromium' });
const p = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(String(e)));
await p.goto('http://localhost:' + srv.address().port + '/pages/about/edit', { waitUntil: 'domcontentloaded' });
await p.waitForSelector('.lp-ready .ed-paper .tlcb', { timeout: 15000 });

const jump = '[data-in="anchorId"]';
const title = '.ed-paper .tlcb--callout [data-field="title"]';
const openMore = async () => {
  if (!await p.locator('.lp-more').evaluate((d) => d.open)) await p.locator('.lp-more > summary').click();
};

group('the settings panel stays open and keeps the caret');
{
  await p.click(title);
  await p.click('#lpSettings');
  await openMore();
  await p.click(jump);
  await p.keyboard.type('voters ', { delay: 15 });
  await p.waitForTimeout(1300);
  ok(await p.locator('.lp-more').evaluate((d) => d.open), 'the section in use is still open after the redraw');
  await p.keyboard.type('meeting', { delay: 15 });
  eq(await p.inputValue(jump), 'voters meeting', 'typing carries on where it was, trailing space included');
  await p.waitForTimeout(1000);
}

group('a redraw does not wipe words being typed on the page');
{
  await p.route('**/pages/api/render', async (route) => {
    await new Promise((r) => setTimeout(r, 700));
    await route.continue();
  });
  await p.fill(jump, 'packet');
  await p.click(title);
  await p.keyboard.press('End');
  await p.keyboard.type(' on January 24 in the gym', { delay: 90 });
  eq(await p.textContent(title), 'Meeting on January 24 in the gym', 'every word is still there');
  ok(await p.evaluate((s) => document.activeElement === document.querySelector(s), title), 'and so is the caret');
  await p.waitForTimeout(2800);
  eq(lastDraft?.[1].title, 'Meeting on January 24 in the gym', 'and it saved without leaving the field');
  await p.click('#edInspHead');
  await p.waitForTimeout(1500);
  eq(await p.textContent(title), 'Meeting on January 24 in the gym', 'the redraw that waited keeps it too');
  await p.unroute('**/pages/api/render');
}

group('one visit to a field is one undo step');
{
  await p.click('#edUndo');
  await p.waitForTimeout(800);
  eq(await p.textContent(title), 'Meeting', 'undo takes back the whole edit');
  await p.click('#edRedo');
  await p.waitForTimeout(800);
}

group('several files in one download block');
{
  eq(await p.locator('.ed-paper .tlcb--download .tlcb-dl').count(), 1, 'the older single file is there');
  await p.click('.ed-paper .tlcb--download .tlcb-dl-m');
  await p.click('[data-k="item-add"]');
  await p.waitForTimeout(700);
  await p.click('.ed-paper .tlcb--download [data-item="1"]');
  await p.keyboard.type('Packet summary');
  await p.click('[data-in="item:1:url"]');
  await p.keyboard.type('/docs/summary.pdf', { delay: 15 });
  await p.waitForTimeout(3000);
  eq(JSON.stringify(lastDraft?.[2].items), JSON.stringify([
    { title: 'Voters Packet', url: '/docs/packet.pdf' },
    { title: 'Packet summary', url: '/docs/summary.pdf' },
  ]), 'both files saved');
  if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
}

eq(errors.join('; '), '', 'no page errors');
await browser.close();
srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

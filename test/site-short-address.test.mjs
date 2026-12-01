// Short addresses that forward longer addresses — run with:
//   node test/site-short-address.test.mjs
//
// timothystl.org/advent goes to the Advent devotional site; its day pages
// (timothy-advent.pages.dev/dec-9 and so on) declare timothystl.org/advent/dec-9
// as their canonical address, so those longer addresses have to forward too.
// An entry opts in with `forward` (the admin's "Also forward longer
// addresses"); everything else keeps exact-match behavior.
import worker, { resolveShortAddress } from '../site-worker.js';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('  ✗ ' + msg); } };
const eq = (a, b, msg) => ok(a === b, `${msg} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const group = (n) => console.log('\n' + n);

const LIST = [
  { path: 'advent', url: 'https://timothy-advent.pages.dev/', label: 'Advent Devotions', forward: true },
  { path: 'noslash', url: 'https://example.org/devotions', label: 'No trailing slash', forward: true },
  { path: 'withquery', url: 'https://example.org/form?ref=church', label: 'Has a query', forward: true },
  { path: 'mdo', url: 'https://mdo.timothystl.org', label: "Mother's Day Out" },
  { path: 'tap1', url: 'https://links.timothystl.org/', label: 'Tap1' },
];
// "Live on the site" off: /api/redirects leaves the row out entirely.

globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.includes('/api/redirects')) {
    return new Response(JSON.stringify({ redirects: LIST }), { headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('/api/pages')) {
    return new Response(JSON.stringify({ pages: [], menu: [], rendered: {}, redirects: {} }), { headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
};
const env = { ASSETS: { fetch: async () => new Response('<html>the site, which shows Page not found</html>', { headers: { 'Content-Type': 'text/html' } }) } };
const ctx = { waitUntil: () => {} };

const visit = async (address) => {
  const res = await worker.fetch(new Request('https://timothystl.org' + address, { headers: { 'User-Agent': 'Mozilla/5.0 test' } }), env, ctx);
  return { status: res.status, location: res.headers.get('Location') };
};
const lands = async (address, expected, msg) => {
  const r = await visit(address);
  eq(r.status, 302, `${msg}: ${address} is a temporary (302) forward`);
  eq(r.location, expected, `${msg}: ${address}`);
  console.log(`  ${address.padEnd(28)} → ${r.status} ${r.location}`);
};
const stays = async (address, msg) => {
  const r = await visit(address);
  eq(r.location, null, `${msg}: ${address} is not forwarded`);
  eq(r.status, 200, `${msg}: ${address} falls through to the site (its Page not found)`);
  console.log(`  ${address.padEnd(28)} → ${r.status} not forwarded (Page not found)`);
};

group('the addresses Andrew listed');
await lands('/advent', 'https://timothy-advent.pages.dev/', 'exact match');
await lands('/advent/', 'https://timothy-advent.pages.dev/', 'trailing slash');
await lands('/advent/dec-9', 'https://timothy-advent.pages.dev/dec-9', 'sub-path');
await lands('/advent/nov-29', 'https://timothy-advent.pages.dev/nov-29', 'sub-path');
await lands('/advent/dec-25', 'https://timothy-advent.pages.dev/dec-25', 'sub-path');
await lands('/advent/dec-9?x=1', 'https://timothy-advent.pages.dev/dec-9?x=1', 'query string');
await lands('/advent?x=1', 'https://timothy-advent.pages.dev/?x=1', 'query string on the exact address');
await lands('/ADVENT/dec-9', 'https://timothy-advent.pages.dev/dec-9', 'the short address ignores capitals');

group('whole path segments only');
await stays('/adventure', 'segment boundary');
await stays('/advent-2027', 'segment boundary');
await stays('/adventdec-9', 'segment boundary');

group('a turned-off entry stays off, exact and longer');
await stays('/bolling', 'turned off');
await stays('/bolling/anything', 'turned off');

group('destination with and without a trailing slash');
await lands('/noslash', 'https://example.org/devotions', 'exact, no slash');
await lands('/noslash/', 'https://example.org/devotions', 'trailing slash, no slash');
await lands('/noslash/week-1', 'https://example.org/devotions/week-1', 'sub-path, no slash');
await lands('/advent//dec-9', 'https://timothy-advent.pages.dev/dec-9', 'a doubled slash is not doubled again');
await lands('/withquery/step-2?name=x', 'https://example.org/form/step-2?ref=church&name=x', 'the stored query is kept');

group('entries without the setting keep working exactly as before');
await lands('/mdo', 'https://mdo.timothystl.org', 'exact');
await lands('/mdo/', 'https://mdo.timothystl.org', 'trailing slash');
await stays('/mdo/anything', 'not opted in');
await lands('/tap1', 'https://links.timothystl.org/', 'tap tag');
await stays('/tap1/anything', 'tap tag is not opted in');

group('the request can never choose the destination');
{
  const hostile = [
    '/advent//evil.example/x',
    '/advent/%2F%2Fevil.example',
    '/advent/..%2F..%2Fevil',
    '/advent/@evil.example',
    '/advent/http:%2F%2Fevil.example',
    '/advent/\\evil.example',
  ];
  for (const a of hostile) {
    const r = await visit(a);
    if (r.location) {
      ok(new URL(r.location).origin === 'https://timothy-advent.pages.dev', `${a} stays on the stored site — got ${r.location}`);
      console.log(`  ${a.padEnd(28)} → ${r.location}`);
    } else {
      ok(true, '');
      console.log(`  ${a.padEnd(28)} → not forwarded`);
    }
  }
  // The same tricks straight at the matcher, without a dotted host for the
  // junk-path filter to catch first.
  const adv = [LIST[0]];
  for (const tail of ['//evil', '/%2F%2Fevil', '/@evil', '/http:%2F%2Fevil', '/%5Cevil', '/..%2F..%2Fevil', '/%2e%2e/%2e%2e/evil']) {
    const p = new URL('https://timothystl.org/advent' + tail).pathname;
    const m = resolveShortAddress(adv, p, '');
    ok(!m || new URL(m.location).origin === 'https://timothy-advent.pages.dev',
      `matcher keeps ${tail} on the stored site — got ${m && m.location}`);
  }
  // Under a stored path, a tail cannot climb out of it.
  const m = resolveShortAddress([{ path: 'x', url: 'https://example.org/a/b/', forward: true }], '/x/%2e%2e/%2e%2e/secret', '');
  ok(!m || new URL(m.location).pathname.startsWith('/a/b/'), 'a tail cannot climb out of the stored path: ' + (m && m.location));
  // An unsafe stored destination is never used.
  eq(resolveShortAddress([{ path: 'bad', url: 'javascript:alert(1)', forward: true }], '/bad/x', ''), null, 'an unsafe destination never resolves');
}

group('encoding passes through untouched');
await lands('/advent/caf%C3%A9', 'https://timothy-advent.pages.dev/caf%C3%A9', 'encoded characters');
await lands('/advent/Dec-9', 'https://timothy-advent.pages.dev/Dec-9', 'capitals after the short address are kept');
await lands('/advent/a%20b?q=a%26b', 'https://timothy-advent.pages.dev/a%20b?q=a%26b', 'encoded space and ampersand');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);

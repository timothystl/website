// The published blocks, put into the HTML at the edge — run with:
//   node test/site-edge-render.test.mjs
//
// Dinger: "the old pages and content are always loading first and then current
// content and layout display even on hard refresh." Publishing more pages could
// never have fixed that. public/index.html ships the hardcoded markup for all
// 28 pages, and that is what paints; the published blocks arrive afterwards,
// from a request to another origin. site-worker.js now puts them into the
// document as it serves it.
//
// The assertions worth having are all about what must NOT happen: the same
// blocks twice, an injection into the wrong page, or a page that stops working
// because the admin was unreachable.
import { readFileSync } from 'node:fs';
import { pathForPageId, pageIdForPath, dynamicPageForPath, rewriteDocument, menuNavHtml, withAssetCaching, stripConditionalHeaders } from '../site-worker.js';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('  ✗ ' + msg); } };
const eq = (a, b, msg) => ok(a === b, `${msg} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const group = (n) => console.log('\n' + n);

// ── a recording stand-in for HTMLRewriter ────────────────────────────────────
// HTMLRewriter is a Workers API and does not exist in Node. What is worth
// testing here is not Cloudflare's parser — it is WHICH selectors we ask for
// and WHAT we do to the elements they match, and a recorder pins both.
function fakeElement() {
  const attrs = new Map();
  const added = [];
  return {
    added,
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, v),
    prepend: (html) => added.push({ where: 'prepend', html }),
    append: (html) => added.push({ where: 'append', html }),
    before: (html) => added.push({ where: 'before', html }),
    setInnerContent: (html, o) => added.push({ where: 'inner', html, asHtml: !!(o && o.html) }),
    attrs,
  };
}

function runRewrite(opts) {
  const seen = [];
  let transformed = null;
  class Recorder {
    on(selector, handlers) { seen.push({ selector, handlers }); return this; }
    transform(res) { transformed = res; return res; }
  }
  const prev = globalThis.HTMLRewriter;
  globalThis.HTMLRewriter = Recorder;
  try {
    rewriteDocument({ marker: 'the response' }, opts);
  } finally {
    if (prev === undefined) delete globalThis.HTMLRewriter; else globalThis.HTMLRewriter = prev;
  }
  const fire = (selector) => {
    const hit = seen.find((s) => s.selector === selector);
    if (!hit) return null;
    const el = fakeElement();
    hit.handlers.element(el);
    return el;
  };
  return { selectors: seen.map((s) => s.selector), fire, transformed };
}

// ── the address of a page ────────────────────────────────────────────────────
group('the edge and the router agree on where a page lives');
{
  eq(pathForPageId('home'), '/', 'the homepage is /');
  eq(pathForPageId('worship'), '/worship', 'an ordinary page is its own id');
  eq(pathForPageId('values'), '/about/values', 'and a nested one is nested');
  eq(pathForPageId('marketvendors'), '/christmasmarket/vendors', 'and so is the market application');
  eq(pathForPageId('marketvendorsapply'), '/christmasmarket/vendors/apply', 'and the apply page the split added');

  // ⚠ THE ASSERTION THIS FILE EXISTS FOR. site-worker.js carries a mirror of
  // tlcPathFor() in public/index.html, because the SPA routes by page ID and
  // its divs are id="page-<id>" — using pages.slug at the edge would let the
  // worker inject into a page the router does not agree it is showing. There is
  // no module both files can import, so the two copies are held together the
  // way styleVars()/wrapperVars() already are: read both, assert they agree.
  const spa = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const nested = spa.match(/var NESTED_PATHS = (\{[^}]*\});/);
  ok(!!nested, 'NESTED_PATHS is still found in the SPA');
  const fn = spa.match(/function tlcPathFor\(id\) \{ return ([^;]+); \}/);
  ok(!!fn, 'tlcPathFor is still found in the SPA');
  if (nested && fn) {
    // eslint-disable-next-line no-new-func
    const theirs = new Function('NESTED_PATHS', 'id', 'return ' + fn[1] + ';')
      .bind(null, JSON.parse(nested[1].replace(/(\w+):/g, '"$1":').replace(/'/g, '"')));
    for (const id of ['home', 'worship', 'values', 'news', 'give', 'ministries', 'marketvendors', 'marketvendorsapply']) {
      eq(pathForPageId(id), theirs(id), 'the two copies agree for ' + id);
    }
  }
}

group('a request path finds its page, or finds nothing');
{
  const data = { pages: [{ id: 'home' }, { id: 'news' }, { id: 'values' }] };
  eq(pageIdForPath(data, '/'), 'home', 'the root is the homepage');
  eq(pageIdForPath(data, '/news'), 'news', 'a page by its address');
  eq(pageIdForPath(data, '/news/'), 'news', 'a trailing slash is the same address');
  eq(pageIdForPath(data, '/NEWS'), 'news', 'and so is a shouted one');
  eq(pageIdForPath(data, '/about/values'), 'values', 'a nested address resolves');
  eq(pageIdForPath(data, '/nothing-here'), '', 'an unknown address matches nothing');
  eq(pageIdForPath(data, '/newsletter'), '', 'and a longer address is not a prefix match');
  // ⚠ Every one of these must be survivable: they are what an unreachable admin
  // or a half-written payload looks like, and the answer to all of them is
  // "inject nothing", never "throw on the way to serving the church website".
  eq(pageIdForPath(null, '/news'), '', 'no payload at all');
  eq(pageIdForPath({}, '/news'), '', 'a payload with no pages');
  eq(pageIdForPath({ pages: null }, '/news'), '', 'a payload with a null page list');
}

// ── what the rewriter is asked to do ─────────────────────────────────────────
group('the blocks go in, and the hardcoded markup is stood down');
{
  const r = runRewrite({
    socialImage: '', pageId: 'news',
    blocksHtml: '<div class="tlcb-page">real content</div>',
    blockCss: '<style id="tlcb-css">.tlcb{}</style>',
  });
  ok(r.selectors.includes('#page-news'), 'it targets the page being served');
  ok(r.selectors.includes('#page-news > *'), 'and that page\'s own children');
  ok(!r.selectors.includes('#page-home'), 'and no other page — one page per request, not all 28');

  const page = r.fire('#page-news');
  eq(page.added.length, 1, 'the blocks are added once');
  eq(page.added[0].where, 'prepend', 'above the hardcoded markup, not below it');
  // ⚠ The same host id the client-side takeover creates. Everything that later
  // looks for it — feed hydration, a takeover on SPA navigation — expects it.
  ok(page.added[0].html.startsWith('<div id="news-blocks">'), 'in the host the client also builds');
  ok(page.added[0].html.includes('real content'), 'carrying the rendered blocks');
  eq(page.getAttribute('data-tlcb-edge'), '1', 'and the page is marked, so the client does not do it again');

  const child = r.fire('#page-news > *');
  ok(/display:none/.test(child.getAttribute('style')), 'the hardcoded sections are hidden');
  // ⚠ An existing style attribute is KEPT. A section carrying its own styling
  // must not lose it on the way to being hidden, because it is still the
  // fallback if the page is ever re-rendered client-side.
  {
    const seen = [];
    class Rec { on(sel, h) { seen.push({ sel, h }); return this; } transform(x) { return x; } }
    const prev = globalThis.HTMLRewriter;
    globalThis.HTMLRewriter = Rec;
    rewriteDocument({}, { socialImage: '', pageId: 'news', blocksHtml: '<i>x</i>', blockCss: '' });
    if (prev === undefined) delete globalThis.HTMLRewriter; else globalThis.HTMLRewriter = prev;
    const styled = fakeElement();
    styled.setAttribute('style', 'background:red');
    seen.find((x) => x.sel === '#page-news > *').h.element(styled);
    eq(styled.getAttribute('style'), 'background:red;display:none', 'appended, not replaced');
  }
  // ⚠ Hidden, never removed. The client hides them too, and a page re-rendered
  // client-side later expects them to still be there.
  eq(child.added.length, 0, 'and nothing is removed');

  const head = r.fire('head');
  ok(head && head.added.length === 1 && head.added[0].where === 'append',
    'the block stylesheet is appended to the head');
  ok(head.added[0].html.includes('tlcb-css'), 'and it is the one the client would have added');
}

group('the chrome is in the first paint too');
{
  // ⚠ MEASURED AGAINST THE LIVE SITE, which is where this came from: the
  // stylesheet paints the bar `var(--sage)` (moss) and the stored appearance is
  // slate, so every page painted a moss header and snapped to slate when
  // /api/pages returned. The page BODY was already arriving rendered; the
  // chrome was not.
  const appearance = {
    fonts: { head: 'Bricolage', body: 'Newsreader', ui: 'Bricolage' },
    textScale: { body: 1.1, head: 1.05 },
    bar: '#3A4E5C', rule: '#C9973A', cta: '#C9973A', ink: '#FFFFFF', ctaInk: '#FFFFFF',
    logo: 'https://admin.timothystl.org/images/logo.png', logoShape: 'round',
    name: 'Timothy Lutheran Church', tagline: 'from our Neighborhood to the Nations',
    newsletter: { bg: '#3A4E5C', eyebrow: 'Stay Connected', heading: 'Get our weekly newsletter' },
  };
  const r = runRewrite({ socialImage: '', pageId: '', blocksHtml: '', blockCss: '', appearance });

  const head = r.fire('head');
  // ⚠ Reported, not thrown. Without the chrome the head handler is never
  // registered and `head` is null — a crash here would say "TypeError" where it
  // should say which property went missing.
  ok(!!head, 'the head is rewritten at all');
  const css = head ? head.added.map((a) => a.html).join('') : '';
  ok(css.includes('--nav-bar:#3A4E5C'), 'the header color is written into the document');
  ok(css.includes('--tlc-text-scale:1.1'), 'and the text size');
  ok(css.includes('--font-body:Newsreader'), 'and the reading face');
  // ⚠ These are the exact properties applyAppearance() sets. If the edge set
  // one name and the client set another the flash would simply move.
  for (const k of ['--nav-rule', '--nav-cta', '--nav-ink', '--nav-cta-ink', '--font-heading', '--font-ui', '--tlc-head-scale']) {
    ok(css.includes(k + ':'), k + ' is set at the edge');
  }

  const logo = r.fire('img.nav-logo-img');
  eq(logo.getAttribute('src'), appearance.logo, 'the real logo is served, not the markup default');
  const band = r.fire('#newsletter-band');
  ok(/background:#3A4E5C/.test(band.getAttribute('style')), 'the newsletter band arrives its own color');

  // ⚠ CHROME IS ON EVERY PAGE, published or not. An unconverted page flashes
  // its header exactly the same way a converted one does, so this must not be
  // gated on there being blocks.
  ok(r.selectors.includes('head'), 'with no published blocks at all');
  ok(!r.selectors.includes('#page-news'), 'and no page injection alongside it');
}

group('the saved header menu is in the first paint');
{
  // Reported from the live site: the Menu screen said About · Worship ·
  // Ministries · News & Events · Contact, and the header painted the menu
  // hardcoded into the markup (Learn, Sermons, Calendar…) until /api/pages
  // landed in the browser — or never, when that request was slow or blocked.
  const pageData = {
    pages: [{ id: 'about', slug: '/about' }, { id: 'give', slug: '/give' }, { id: 'music', slug: '/music' }],
    menu: {
      header: [
        { label: 'About', href: '/about', kind: 'page', style: 'link', children: [{ label: 'Music <b>', href: '/music', kind: 'page' }] },
        { label: 'Give', href: '/give', kind: 'page', style: 'button', children: [] },
        { label: 'School', href: 'https://example.org/"x', kind: 'external', children: [] },
      ],
      footer: [{ label: 'MDO', href: 'https://mdo.example.org', kind: 'external' }, { label: 'About', href: '/about', kind: 'page' }],
    },
  };
  const nav = menuNavHtml(pageData);
  eq(nav.desktop, '<li><button onclick="showPage(\'about\')">About</button></li>'
    + '<li><button onclick="showPage(\'give\')" class="nav-cta">Give</button></li>'
    + '<li><a href="https://example.org/&quot;x" target="_blank" rel="noopener">School</a></li>',
    'the desktop bar is exactly the saved header, top level only');
  ok(nav.mobile.includes('closeMobileNav(),showPage(\'music\')" style="padding-left:32px;">Music &lt;b></button>'),
    'the phone menu nests the children, escaped');
  ok(nav.mobile.includes('href="https://mdo.example.org"') && !/About<\/button>[^]*About<\/button>/.test(nav.mobile),
    'and repeats only the footer\'s outside links');
  eq(menuNavHtml({ pages: [], menu: { header: [] } }), null, 'an unsaved menu leaves the markup alone');

  const r = runRewrite({ socialImage: '', pageId: '', blocksHtml: '', appearance: null, nav });
  const ul = r.fire('ul.nav-links');
  eq(ul.added[0].html, nav.desktop, 'the header list is replaced at the edge');
  ok(ul.added[0].asHtml, 'as markup');
  eq(r.fire('#navMobile').added[0].html, nav.mobile, 'and so is the phone menu');
}

group('an appearance that says nothing changes nothing');
{
  // The whole change is additive: a missing record, or a field absent from it,
  // leaves the stylesheet's own fallbacks exactly as they are today.
  eq(runRewrite({ socialImage: '', pageId: '', blocksHtml: '', appearance: null }).selectors.length, 0,
    'no record, no rewriting');
  const bare = runRewrite({ socialImage: '', pageId: '', blocksHtml: '', appearance: {} });
  const head = bare.fire('head');
  ok(!head || head.added.length === 0, 'an empty record writes no stylesheet');
  const logo = bare.fire('img.nav-logo-img');
  ok(logo && logo.getAttribute('src') === null, 'and leaves the markup logo alone');

  // ⚠ A blank logo is a real choice — the church name on its own — so it hides
  // the image rather than leaving the default one in place.
  const noLogo = runRewrite({ socialImage: '', pageId: '', blocksHtml: '', appearance: { logo: '', bar: '#111' } });
  ok(/display:none/.test(noLogo.fire('img.nav-logo-img').getAttribute('style')), 'an empty logo is hidden');
  // And a band switched off is not drawn.
  ok(/display:none/.test(noLogo.fire('#newsletter-band').getAttribute('style')), 'a band switched off is hidden');

  // ⚠ These land in a stylesheet and an attribute. The values come from a fixed
  // list in admin/appearance.js rather than from anything a visitor types, but
  // the characters that could end a declaration or the block are dropped rather
  // than reasoned about.
  const nasty = runRewrite({ socialImage: '', pageId: '', blocksHtml: '',
    appearance: { bar: 'red;}body{display:none', textScale: { body: 'NaN', head: 99 } } });
  const out = nasty.fire('head').added.map((a) => a.html).join('');
  ok(!out.includes('}body{'), 'a crafted color cannot close the rule');
  ok(!/--tlc-text-scale:/.test(out), 'a non-number scale is dropped');
  ok(!/--tlc-head-scale:/.test(out), 'and so is one outside a sane range');
}

group('nothing published means nothing touched');
{
  const r = runRewrite({ socialImage: '', pageId: '', blocksHtml: '', blockCss: '' });
  eq(r.selectors.length, 0, 'no page, no rewriting at all');

  // A page that resolved but has nothing published is the same case: the
  // hardcoded markup is the page, exactly as before this existed.
  const none = runRewrite({ socialImage: '', pageId: 'news', blocksHtml: '', blockCss: '' });
  eq(none.selectors.length, 0, 'a page with no published blocks is left alone');
}

group('the social image still works, and shares the one pass');
{
  const both = runRewrite({
    socialImage: 'https://example.org/p.jpg', pageId: 'news',
    blocksHtml: '<div>x</div>', blockCss: '',
  });
  ok(both.selectors.includes('meta[property="og:image"]'), 'og:image is still rewritten');
  ok(both.selectors.includes('meta[name="twitter:image"]'), 'and the Twitter tag with it');
  ok(both.selectors.includes('#page-news'), 'in the SAME rewriter as the blocks');
  eq(both.transformed.marker, 'the response', 'one transform over the document, not two');

  const alone = runRewrite({ socialImage: 'https://example.org/p.jpg', pageId: '', blocksHtml: '' });
  eq(alone.selectors.length, 2, 'and it still works on a page with no blocks');

  // ⚠ Set only when there is one. Passing an empty string through would blank
  // the tag the markup already carries, so every shared link would lose its
  // picture the moment this ran.
  const neither = runRewrite({ socialImage: '', pageId: '', blocksHtml: '' });
  eq(neither.selectors.length, 0, 'and an unset image leaves the markup alone');
}

// ── a published page must not go invisible behind a stale ETag ──────────────
// Dinger: "we can't change the image on the worship page hero panel." Reading
// the code says why a genuine publish can look like it did nothing: the ETag
// on a rewritten document was still the STATIC index.html asset's own, which
// never changes when D1 content is edited — so a browser's conditional
// request could match it and get back a bare 304, and per HTTP semantics a
// 304 means "go on showing what you already cached", body from this response
// or not.
group('a rewritten document cannot be revalidated against the stale asset ETag');
{
  const withEtag = { headers: new Headers({ 'content-type': 'text/html', 'ETag': '"abc123"', 'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }), body: 'x', status: 200, statusText: 'OK' };
  const html = withAssetCaching(withEtag, 'worship');
  eq(html.headers.get('Cache-Control'), 'no-cache', 'still no-cache for a document');
  eq(html.headers.get('ETag'), null, 'but the stale validator is gone');
  eq(html.headers.get('Last-Modified'), null, 'both of them');

  // ⚠ An actual asset (an image, a font) is untouched — those are correctly
  // cached by filename/hash, and stripping their validators would just
  // reintroduce needless re-downloads for something that is genuinely safe
  // to cache.
  const img = { headers: new Headers({ 'content-type': 'image/webp', 'ETag': '"def456"' }), body: 'x', status: 200, statusText: 'OK' };
  const cachedImg = withAssetCaching(img, 'logo.webp');
  eq(cachedImg.headers.get('ETag'), '"def456"', 'a real asset keeps its own validator');
  ok(/max-age=86400/.test(cachedImg.headers.get('Cache-Control')), 'and its long cache');
  eq(cachedImg.headers.get('Access-Control-Allow-Origin'), null, 'an image is not given a CORS header');

  // Fonts load with CORS. The Website Admin draws the brand face (Hero) in its
  // header preview and page editor from these files, so the admin origin, and
  // only that origin, is allowed to use them.
  const font = { headers: new Headers({ 'content-type': 'font/woff2' }), body: 'x', status: 200, statusText: 'OK' };
  const cachedFont = withAssetCaching(font, '/fonts/hero-bold.woff2');
  eq(cachedFont.headers.get('Access-Control-Allow-Origin'), 'https://admin.timothystl.org', 'a font names the admin origin for CORS');
  ok(/max-age=86400/.test(cachedFont.headers.get('Cache-Control')), 'and keeps the long cache');

  // The other half: env.ASSETS.fetch() must never even see the browser's own
  // conditional headers for a document-shaped request, or it can hand back a
  // 304 with nothing in it to rewrite this visit's blocks into.
  const req = new Request('https://timothystl.org/worship', {
    headers: { 'If-None-Match': '"abc123"', 'If-Modified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT' },
  });
  const stripped = stripConditionalHeaders(req);
  ok(!stripped.headers.has('If-None-Match'), 'If-None-Match is gone');
  ok(!stripped.headers.has('If-Modified-Since'), 'If-Modified-Since is gone');
  eq(stripped.url, req.url, 'the request still goes to the same place');
}

// ── pages made in the editor ─────────────────────────────────────────────────
// A page created in the editor (id "page-xxxxxx") has no div in index.html and
// lives at its typed address. It 404'd even when published.
group('a page made in the editor answers at its own address');
{
  const data = { pages: [
    { id: 'wol', slug: '/wol' },
    { id: 'bees', slug: '/ministries/timothy-urban-beekeepers' },
    { id: 'page-62qiw1', slug: '/wishlist' },
  ] };
  eq(pageIdForPath(data, '/wishlist'), '', 'the id-derived lookup still cannot see it');
  eq(JSON.stringify(dynamicPageForPath(data, '/wishlist')), JSON.stringify({ id: 'page-62qiw1', slug: '/wishlist' }), 'the slug lookup finds it');
  eq(JSON.stringify(dynamicPageForPath(data, '/Wishlist/')), JSON.stringify({ id: 'page-62qiw1', slug: '/wishlist' }), 'case and a trailing slash do not matter');
  eq(dynamicPageForPath(data, '/ministries/timothy-urban-beekeepers'), null, 'a built-in page is never routed by its slug');
  eq(dynamicPageForPath(data, '/'), null, 'and the homepage is never one');

  const r = runRewrite({ pageId: 'page-62qiw1', blocksHtml: '<p>LIST</p>', blockCss: '<style id="tlcb-css"></style>', dynamicSlug: '/wishlist' });
  ok(!r.selectors.includes('#page-page-62qiw1'), 'nothing tries to inject into a div that does not exist');
  const el = r.fire('#page-404');
  const html = el && el.added.find((a) => a.where === 'before');
  ok(html && html.html.includes('id="page-page-62qiw1"') && html.html.includes('data-tlcb-slug="/wishlist"') && html.html.includes('data-tlcb-edge="1"'),
    'the whole page is written in, marked as edge-rendered, with its address');
  ok(html && html.html.includes('<div id="page-62qiw1-blocks"><p>LIST</p></div>'), 'holding the published blocks in the usual host');
  ok(r.fire('head').added.some((a) => a.html.includes('tlcb-css')), 'and the block stylesheet ships with it');

  const nav = menuNavHtml({ pages: data.pages, menu: { header: [{ kind: 'page', href: '/wishlist', label: 'Wishlist' }] } });
  ok(nav.desktop.includes('href="/wishlist"') && !nav.desktop.includes("showPage('page-62qiw1')"), 'the first-paint menu links to it by address');
}

const idx = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
ok(idx.includes('var DYN_PAGE_ID = /^page-[a-z0-9]+$/;'), 'the client recognizes editor-made pages by the same id shape');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

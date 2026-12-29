// Keep these in step with the public router and the short-address worker.
const reserved = new Set(['/zoom','/councilfiles','/scheduler','/events','/404','/home']);
const normalize = s => '/' + String(s || '').toLowerCase().replace(/^\/+|\/+$/g,'');
const special = /(^|\/)(wp-admin|wp-content|wp-includes|wp-json|wordpress|xmlrpc|phpmyadmin|phpinfo|myadmin|cgi-bin|node_modules|autodiscover|actuator|jenkins|solr|struts)(\/|$)/i;
export async function addressBook(db, except = '') {
  const [pages, redirects, taps, moved] = await Promise.all([
    'SELECT id,slug,short_link FROM pages',
    'SELECT path,forward_subpaths FROM redirects WHERE active != 0',
    'SELECT id FROM taps WHERE active != 0',
    'SELECT from_slug,to_slug FROM page_redirects'
  ].map(sql => db.prepare(sql).all().then(x => x.results || [])));
  const used = new Set(reserved);
  for (const p of pages) {
    if (p.id === except) continue;
    used.add(normalize(p.slug));
    used.add('/'+p.id);
    used.add('/ministries/'+p.id);
    if (p.short_link || p.slug !== '/') used.add(normalize(p.short_link || p.slug.split('/').pop()));
  }
  for (const r of redirects) used.add(normalize(r.path));
  for (const t of taps) used.add('/tap'+t.id);
  const current = pages.find(p=>p.id===except);
  for (const r of moved) if (r.to_slug !== current?.slug) used.add(normalize(r.from_slug));
  const prefixes = redirects.filter(r=>r.forward_subpaths).map(r=>normalize(r.path)+'/');
  return { has(s) {
    const path = normalize(s);
    return used.has(path) || special.test(path) || /^\/news\/\d+$/.test(path) || prefixes.some(p=>path.startsWith(p));
  }};
}

export async function addressIssue(db, id, path) {
  if (!/^page-[a-z0-9]+$/.test(id)) return '';
  const book = await addressBook(db,id);
  if (!book.has(path)) return '';
  let suggestion = '/my-' + normalize(path).slice(1).replaceAll('/','-');
  if (book.has(suggestion)) suggestion = '/new-' + id;
  return path + ' is already used or reserved. Change the page address in Settings' +
    (book.has(suggestion) ? '.' : ' and try ' + suggestion + '.');
}

// Stable across draft edits. Only public, published inputs contribute.
export async function revision(row) {
  const bytes = new TextEncoder().encode(JSON.stringify([row.id,row.slug,row.template,row.aside_top || 0,row.published_blocks]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)), x=>x.toString(16).padStart(2,'0')).join('');
}

export async function verifyPublicPage(row, expected, request = fetch) {
  if (!row.published_blocks || row.status !== 'published') return {state:'draft'};
  const version = await revision(row);
  if (expected && version !== expected) return {state:'changed'};
  const url = new URL('https://timothystl.org/');
  url.pathname = row.slug;
  try {
    const response = await request(url.href, {redirect:'manual',signal:AbortSignal.timeout(7000)});
    if (response.status >= 300 && response.status < 400) return {state:'redirect'};
    if (response.status !== 200 || !/text\/html/i.test(response.headers.get('content-type') || '')) return {state:'unavailable'};
    const html = await response.text();
    const start = html.indexOf('id="'+row.id+'-blocks"');
    const end = html.indexOf('data-tlc-revision="'+version+'"', start);
    if (start < 0 || end < 0 || !html.slice(start,end).includes('tlcb-page')) return {state:'pending'};
    return {state:'verified',url:url.href};
  } catch { return {state:'unavailable'}; }
}

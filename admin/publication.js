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

// A publish atomically queues its own check. Never let a slow request
// overwrite a newer publish, unpublish, address change or successful check.
export async function recordCheck(db,row,state,now=Date.now()) {
  if (!['verified','pending','unavailable','redirect'].includes(state)) return;
  const old = row.live_check || '';
  const [,started] = old.split(':');
  const since = Number(started) || now;
  const failed = state==='redirect' || now-since >= 75000 || old.startsWith('failed:');
  const next = state==='verified' ? null :
    [failed?'failed':'checking',since,now+(failed?3600000:0)].join(':');
  await db.prepare(`UPDATE pages SET live_check = ? WHERE id = ? AND status = 'published'
    AND live_check IS ? AND slug = ? AND template IS ? AND aside_top IS ? AND published_blocks = ?`)
    .bind(next,row.id,row.live_check ?? null,row.slug,row.template ?? null,row.aside_top ?? null,row.published_blocks).run();
}

export async function checkPublishedPages(db, request=fetch, now=Date.now()) {
  // Bound external requests per run and put first checks ahead of retries.
  const {results} = await db.prepare(`SELECT id,slug,template,aside_top,status,published_blocks,live_check
    FROM pages WHERE status='published' AND live_check IS NOT NULL AND published_blocks IS NOT NULL
    AND (live_check='queued' OR CAST(substr(live_check,-13) AS INTEGER)<=?)
    ORDER BY live_check='queued' DESC,substr(live_check,-13),id LIMIT 8`).bind(now).all();
  for(let i=0;i<results.length;i+=4) {
    await Promise.all(results.slice(i,i+4).map(async row=>{
      const result=await verifyPublicPage(row,null,request);
      await recordCheck(db,row,result.state,now);
    }));
  }
}

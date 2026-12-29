import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {checkPublishedPages,recordCheck,addressBook,addressIssue,revision,verifyPublicPage} from './publication.js';
import {promoteScheduledPages} from './editor-shared.js';
import {newBlock} from './blocks.js';
const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE pages (id TEXT, slug TEXT, short_link TEXT, title TEXT, external_url TEXT, blocks TEXT, published_blocks TEXT, publish_at TEXT, updated_at TEXT, status TEXT, change_log TEXT, live_check TEXT, template TEXT, aside_top INTEGER);
  CREATE TABLE page_revisions (page_id TEXT,blocks TEXT,note TEXT,created_at TEXT,created_by TEXT);
  CREATE TABLE taps (id INTEGER,active INTEGER);
  CREATE TABLE redirects (path TEXT,active INTEGER,forward_subpaths INTEGER);
  CREATE TABLE page_redirects (from_slug TEXT,to_slug TEXT);
  INSERT INTO redirects VALUES ('advent',1,1),('open',0,0);
  INSERT INTO taps VALUES (4,1);
  INSERT INTO page_redirects VALUES ('/old','/changed');
  INSERT INTO pages (id,slug,short_link) VALUES ('about','/about','visit');
`);
const stmt = (sql,args=[])=>({
  bind:(...a)=>stmt(sql,a),
  all:async()=>({results:db.prepare(sql).all(...args)}),
  run:async()=>({meta:db.prepare(sql).run(...args)})
});
const DB={prepare:stmt};
const book=await addressBook(DB);
for(const taken of ['/events','/Zoom/','/about','/visit','/news/123','/advent/day','/tap4','/scheduler','/old'])assert.ok(book.has(taken),taken);
assert.ok(!book.has('/open') && !book.has('/adventure'));
const blocks=JSON.stringify([newBlock('text',{body:'<p>Public copy</p>'})]);
db.prepare("INSERT INTO pages(id,slug,title,blocks,publish_at,status) VALUES(?,?,?,?,?,?)").run('page-abcdef','/supper','Supper',blocks,'2020-01-01','draft');
assert.ok(await addressIssue(DB,'page-abcdef','/zoom'));
assert.equal(await promoteScheduledPages({DB}),1);
assert.equal(await promoteScheduledPages({DB}),0);
const row=db.prepare("SELECT * FROM pages WHERE id='page-abcdef'").get();
const v=await revision(row);
const html='<div id="page-abcdef-blocks"><div class="tlcb-page">Public copy</div><span hidden data-tlc-revision="'+v+'"></span></div>';
const reply=(text,status=200)=>async(url,opts)=>{
  assert.equal(url,'https://timothystl.org/supper');
  assert.equal(opts.redirect,'manual');
  return new Response(text,{status,headers:{'Content-Type':'text/html'}});
};
for(const [text,status,want] of [[html,200,'verified'],[html.replace(v,'old'),200,'pending'],['home',200,'pending'],[html.replace('abcdef','wrong'),200,'pending'],[html,302,'redirect'],[html,503,'unavailable']]){
  assert.equal((await verifyPublicPage(row,v,reply(text,status))).state,want);
}
assert.equal((await verifyPublicPage(row,'previous',reply(html))).state,'changed');
assert.equal((await verifyPublicPage({...row,status:'draft'},v,reply(html))).state,'draft');
assert.equal((await verifyPublicPage(row,v,async()=>{throw Error('offline')})).state,'unavailable');
console.log('Publication checks passed');
const check=()=>db.prepare("SELECT live_check FROM pages WHERE id='page-abcdef'").get().live_check;
const now=Date.now();
assert.equal(check(),'queued');
await checkPublishedPages(DB,reply('stale'),now);
assert.match(check(),/^checking:/);
await checkPublishedPages(DB,reply('stale'),now+900000);
assert.match(check(),/^failed:/);
await checkPublishedPages(DB,reply(html),now+1000000);
assert.match(check(),/^failed:/);
await checkPublishedPages(DB,reply(html),now+5000000);
assert.equal(check(),null);
await recordCheck(DB,row,'redirect');
assert.equal(check(),null);

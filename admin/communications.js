import { addDays, buildCalendarFeed, plainText } from './calendar.js';
import { configuredCalendars } from './calendar-google.js';
import { getGCalAccessToken } from './gym.js';
import { churchDate } from './when.js';
import { hasPermission, logAudit } from './auth.js';
import { html, sidebarShell } from './helpers.js';

// One versioned row per announcement or occurrence exception. The planner
// never writes to a public calendar or a published newsletter.
export const PLAN_SCHEMA = `CREATE TABLE IF NOT EXISTS communication_plans (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, source TEXT UNIQUE,
  content TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`;

const weekday = day => new Date(day+'T12:00:00Z').getUTCDay();
export function sunday(day) {
  return typeof day === 'string' && /^20\d\d-\d\d-\d\d$/.test(day) &&
    addDays(day,0) === day && weekday(day) === 0;
}
export function issueWeek(start) {
  if (!sunday(start)) throw new Error('Choose a Sunday.');
  return { start, thursday:addDays(start,-3), saturday:addDays(start,6), end:addDays(start,13) };
}
export function schedule(rows) {
  if (!Array.isArray(rows) || rows.length > 520) return null;
  const seen = new Set();
  for (const r of rows) {
    if (!sunday(r?.day) || seen.has(r.day) || typeof r.email !== 'boolean' ||
        typeof r.print !== 'boolean' || !(r.email || r.print)) return null;
    seen.add(r.day);
  }
  return rows.map(({day,email,print}) => ({day,email,print})).sort((a,b)=>a.day.localeCompare(b.day));
}

async function save(request, env, user) {
  const reject = (error,status=400) => Response.json({error},{status});
  const input = await request.json().catch(()=>null);
  if (!input || !['announcement','exception'].includes(input.kind)) return reject('Choose a planning item.');
  const {kind,source,revision} = input;
  if (!Number.isSafeInteger(revision) || revision < 0 ||
      (source !== null && (typeof source !== 'string' || !/^[a-z]:\S{1,1500}$/.test(source)))) return reject('Invalid item.');
  let content;
  if (kind === 'exception') {
    if (!source || typeof input.email !== 'boolean' || typeof input.print !== 'boolean') return reject('Choose an event.');
    content = {email:input.email,print:input.print};
  } else {
    const dates = schedule(input.dates);
    if (!dates) return reject('Choose distinct Sundays for your announcement.');
    const title = typeof input.title === 'string' && input.title.trim();
    const body = typeof input.body === 'string' && input.body.trim();
    if (!title || !body || title.length > 180 || body.length > 12000) return reject('Enter a title and announcement text.');
    content = {title,body,dates};
  }
  const id = revision ? input.id : crypto.randomUUID();
  if (typeof id !== 'string' || id.length > 50) return reject('Invalid item.');
  const key = source && kind + '/' + source;
  const data = JSON.stringify(content);
  const change = revision
    ? env.DB.prepare(`UPDATE communication_plans SET content=?, updated_by=?, updated_at=CURRENT_TIMESTAMP,
        revision=revision+1 WHERE id=? AND kind=? AND source IS ? AND revision=?`)
      .bind(data,user.username,id,kind,key,revision)
    : env.DB.prepare('INSERT OR IGNORE INTO communication_plans(id,kind,source,content,updated_by) VALUES(?,?,?,?,?)')
      .bind(id,kind,key,data,user.username);
  if (!(await change.run()).meta?.changes) return reject('Someone already updated this item. Reload before saving.',409);
  await logAudit(env.DB,user,revision?'update':'create','communication',id,content.title || 'Calendar inclusion',null,
    {kind,dates:content.dates,email:content.email,print:content.print});
  return Response.json({id,kind,source,revision:revision+1,...content});
}

export async function plannerData(env, week) {
  const db = env.DB;
  const calendarIds = await configuredCalendars(env);
  const [plans,posts,feed] = await Promise.all([
    db.prepare('SELECT * FROM communication_plans ORDER BY updated_at DESC, id').all(),
    db.prepare(`SELECT n.id,n.title,n.summary,n.body,n.event_date,l.calendar_id,l.event_id,l.state
      FROM news_items n LEFT JOIN calendar_event_links l ON l.source_key='n:' || n.id
      WHERE (n.expire_date IS NULL OR n.expire_date='' OR n.expire_date>=?)
      ORDER BY COALESCE(n.event_date,n.publish_date) DESC,n.id DESC`).bind(week.thursday).all(),
    buildCalendarFeed(env,{from:week.start,to:week.end,getToken:getGCalAccessToken,calendarIds,planning:true}),
  ]);
  const googleKey = (cal,id) => 'g:'+encodeURIComponent(cal)+':'+id;
  const items = plans.results.map(r=>({id:r.id,kind:r.kind,source:r.source?.slice(r.kind.length+1) || null,
    revision:r.revision,...JSON.parse(r.content)}));
  const news = posts.results.filter(n=>n.state!=='cancelled').map(n=>({
    source:n.event_id ? googleKey(n.calendar_id,n.event_id) : 'n:'+n.id, id:n.id,
    title:n.title,body:plainText(n.summary || n.body || '').slice(0,12000),day:n.event_date,
  }));
  const events = feed.events.map(e=>({
    source:e.googleEventId ? googleKey(e.googleCalendarId,e.googleEventId) : e.id,
    title:e.title, start:e.start, end:e.end, allDay:e.allDay, location:e.location,
    recurring:!!e.recurringEventId || !!e.classId, news:e.id.startsWith('n:') ? e.id : null,
  }));
  return {week,events,news,items,complete:feed.sources.google};
}

export async function communications(request,env,user,url,badges,template) {
  if (!hasPermission(user,'news_edit')) return new Response('Access denied.',{status:403});
  if (request.method === 'POST') return save(request,env,user);
  if (request.method !== 'GET') return new Response('Method not allowed',{status:405});
  const today = churchDate();
  const start = url.searchParams.get('week') || addDays(today,(7-weekday(today))%7);
  if (!sunday(start)) return new Response('Choose a Sunday.',{status:400});
  const model = await plannerData(env,issueWeek(start));
  model.canDraft = hasPermission(user,'newsletter_edit') || hasPermission(user,'newsletter_approve');
  const content = template.replace('/*PLANNER_MODEL*/',()=>JSON.stringify(model).replace(/</g,'\\u003c'));
  const response = html(sidebarShell('communications',user,'',badges)+content,'Weekly planner — TLC Admin');
  response.headers.set('Cache-Control','private, no-store');
  return response;
}

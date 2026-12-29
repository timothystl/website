// ── PUBLIC FORM INTAKE: screening, storage, and the Filtered Mail review page ──
//
// Everything that arrives through the public contact / prayer / subscribe forms
// passes through screenSubmission() before an email is sent. The scoring rules
// themselves live in admin/spam.js (pure, unit-tested); this module is the part
// that touches D1, Turnstile and Brevo.
//
// Nothing is ever discarded. A held message is stored in full and listed at
// /filtered, where one click releases it — sending the email that was withheld
// and forwarding it on to ChMS exactly as if it had come through cleanly.

import { scoreSubmission, signupHoldReasons, signFormToken, verifyFormToken, SUSPECT_SUBJECT_PREFIX } from './spam.js';
import { html, sidebarShell, escapeHtml, formatDate } from './helpers.js';
import { hasPermission, logAudit } from './auth.js';
import { renderListSection, renderDrawer, primaryCell } from './ui.js';
import { section as sectionCfg, columnsOf, filtersOf } from './sections.js';
import { sendTransactionalEmail, requestNewsletterOptin } from './email.js';

export const OFFICE_EMAIL = 'dinger@timothystl.org';

// The signing key for form tokens. Self-provisioning: generated on first use
// and kept in site_settings, so there is no secret for staff to configure and
// nothing to go stale. Cached per isolate — this is read on every public form
// GET and POST.
// Keyed on `env` rather than a bare module variable: an isolate only ever sees
// one env in production, but keying it this way means the cache can't outlive
// the bindings it was read through.
const SECRET_CACHE = new WeakMap();
export async function formTokenSecret(env) {
  if (SECRET_CACHE.has(env)) return SECRET_CACHE.get(env);
  try {
    const row = await env.DB.prepare("SELECT value FROM site_settings WHERE key='form_token_secret'").first();
    if (row?.value) { SECRET_CACHE.set(env, row.value); return row.value; }
    const generated = crypto.randomUUID() + crypto.randomUUID();
    await env.DB.prepare("INSERT OR REPLACE INTO site_settings (key, value) VALUES ('form_token_secret', ?)").bind(generated).run();
    SECRET_CACHE.set(env, generated);
    return generated;
  } catch (_) {
    // D1 unreachable — verifyFormToken treats a missing key as 'unavailable',
    // which costs a visitor nothing. The forms keep working.
    return null;
  }
}

// What the public site asks for when a form page loads. The token is what the
// browser sends back with the submission; the site key (blank unless Turnstile
// has been set up) tells the page whether to draw a challenge widget.
// Every visitor to the site hits this once, so the site-key lookup is cached
// per isolate for a minute rather than costing a D1 read per page view. The
// token itself is always minted fresh — it carries its issue time.
const SITE_KEY_CACHE = new WeakMap();
export async function formConfig(env) {
  const secret = await formTokenSecret(env);
  let cached = SITE_KEY_CACHE.get(env);
  if (!cached || Date.now() - cached.at > 60_000) {
    let siteKey = '';
    try {
      const row = await env.DB.prepare("SELECT value FROM site_settings WHERE key='turnstile_site_key'").first();
      siteKey = row?.value || '';
    } catch (_) {}
    cached = { siteKey, at: Date.now() };
    SITE_KEY_CACHE.set(env, cached);
  }
  return {
    token: secret ? await signFormToken(secret) : '',
    turnstile_site_key: cached.siteKey,
  };
}

// 'off' unless TURNSTILE_SECRET_KEY is set on the Worker. A network failure
// talking to Cloudflare reads as 'off' rather than 'failed' — an outage at
// their end must not start holding real messages.
export async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET_KEY) return 'off';
  if (!token) return 'missing';
  try {
    const body = new FormData();
    body.append('secret', env.TURNSTILE_SECRET_KEY);
    body.append('response', token);
    if (ip) body.append('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    if (!res.ok) return 'off';
    const data = await res.json();
    return data.success ? 'ok' : 'failed';
  } catch (_) {
    return 'off';
  }
}

// Short retry window for double taps and lost responses. Keep only a digest,
// a random claim and delivery state. Never retain the text in these receipts.
export const RECEIPTS_SCHEMA = `CREATE TABLE IF NOT EXISTS form_receipts (
  fingerprint TEXT PRIMARY KEY, claim TEXT NOT NULL, kind TEXT NOT NULL,
  state TEXT NOT NULL, touched INTEGER NOT NULL
)`;
export async function claimDelivery(db,kind,values,now=Date.now()){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([kind,...values])));
  const fingerprint=Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
  const claim=crypto.randomUUID();
  const result=await db.prepare(`INSERT INTO form_receipts(fingerprint,claim,kind,state,touched)
    VALUES (?,?,?,'sending',?) ON CONFLICT(fingerprint) DO UPDATE SET
    claim=excluded.claim,state='sending',touched=excluded.touched
    WHERE state='failed' OR touched<=?`).bind(fingerprint,claim,kind,now,now-120000).run();
  if(result.meta.changes)return {claim,fingerprint};
  const prior=await db.prepare('SELECT state FROM form_receipts WHERE fingerprint=?').bind(fingerprint).first();
  return {duplicate:true,accepted:prior?.state==='accepted'};
}

export async function finishDelivery(db,receipt,accepted,id){
  const state=accepted?'accepted':'failed';
  await db.prepare('UPDATE form_receipts SET state=?,touched=? WHERE fingerprint=? AND claim=?')
    .bind(state,Date.now(),receipt.fingerprint,receipt.claim).run();
  if(id)await db.prepare("UPDATE form_submissions SET status=? WHERE id=? AND status='sending'")
    .bind(accepted?'delivered':'failed',id).run();
}

// Keep a failed confirmation to the sender from triggering another office
// email when a visitor retries after a network error.
export async function deliverOffice(env,screen,kind,{name,email,message}){
  const db=env.DB;
  const receipt=await claimDelivery(db,kind,[name,email.toLowerCase(),message]);
  if(receipt.duplicate){
    if(screen.id)await db.prepare("DELETE FROM form_submissions WHERE id=? AND status='sending'").bind(screen.id).run();
    return receipt;
  }
  let accepted=false;
  try{
    const result=await sendTransactionalEmail(env,{
      subject:officeSubject(kind,name,screen.suspect),
      htmlContent:officeEmailHtml(kind,{name,email,message}),
      toEmails:[OFFICE_EMAIL],replyTo:email?{email,name}:undefined
    });
    accepted=!!result.success;
  }catch{ /* A retry is allowed immediately on a provider failure. */ }
  await finishDelivery(db,receipt,accepted,screen.id);
  return {accepted,key:receipt.claim};
}

/**
 * Screen one public submission and record it.
 *
 * @returns {{held:boolean, suspect:boolean, score:number, reasons:string[], id:number|null}}
 */
export async function screenSubmission(env, request, sub) {
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const secret = await formTokenSecret(env);
  const tokenState = await verifyFormToken(sub.token, secret);
  const turnstile = await verifyTurnstile(env, sub.turnstileToken, ip);

  // A signup's flood count is signups only: someone who just sent a prayer
  // request and then joins the newsletter is not a flood.
  let recentFromIp = 0;
  if (ip) {
    try {
      const row = await env.DB.prepare(
        sub.kind === 'subscribe'
          ? "SELECT COUNT(*) AS n FROM form_submissions WHERE ip = ? AND kind = 'subscribe' AND created_at >= datetime('now','-1 hour')"
          : "SELECT COUNT(*) AS n FROM form_submissions WHERE ip = ? AND created_at >= datetime('now','-1 hour')"
      ).bind(ip).first();
      recentFromIp = (row?.n || 0) + 1; // counting this one
    } catch (_) {}
  }

  const result = scoreSubmission(
    { name: sub.name, email: sub.email, message: sub.message, honeypot: sub.honeypot },
    { tokenState, turnstile, recentFromIp }
  );
  // ── SCREENING IS DISABLED (2026-08-25, Andrew's call) ──────────────────────
  // Nothing is held and nothing is downgraded to "suspect" any more, whatever
  // scoreSubmission() comes back with. In practice the false-positive cost had
  // outgrown the marketing pitches it was actually catching: a Christmas
  // Market application scored "suspect" purely because TURNSTILE_SECRET_KEY
  // was set on the Worker with no site key ever saved on the Filtered Mail
  // screen — so the widget never rendered and EVERY submission site-wide
  // scored "Turnstile check missing" — which meant its own confirmation email
  // was silently never sent, and the office's copy carried a "[likely spam]"
  // subject that got it routed into Gmail's Spam folder by the receiving
  // provider, defeating the whole point of delivering it. A held real message
  // is a pastoral failure; that risk turned out to be larger than the
  // marketing spam this was built to catch.
  //
  // ⚠ scoreSubmission() STILL RUNS, and the result is STILL LOGGED below,
  // deliberately: it costs nothing, it is what a future re-enable would flip
  // back on, and it is what /filtered can still show for anything already
  // held from before this shipped. It just no longer decides what happens to
  // a submission — every one, honeypot included, is delivered exactly as if
  // it had scored clean.
  //
  // The one exception is a newsletter signup, gated on its own narrower rule
  // — see signupHoldReasons() in admin/spam.js for why.
  const signupReasons = sub.kind === 'subscribe'
    ? signupHoldReasons({ honeypot: sub.honeypot }, { tokenState, recentFromIp })
    : [];
  const held = signupReasons.length > 0;
  const suspect = false;
  if (held) result.reasons = [...new Set([...signupReasons, ...result.reasons])];

  // A held message is stored in full — it has to be readable to be released.
  // A delivered one is not: the email in the office inbox is the record, and
  // the only reason to keep a row at all is the per-address flood count. So
  // the content of everyone's prayer requests never lands in this table.
  let id = null;
  try {
    const ins = await env.DB.prepare(
      `INSERT INTO form_submissions (kind, name, email, message, ip, user_agent, score, reasons, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      sub.kind,
      held ? (sub.name || null) : null,
      held ? (sub.email || null) : null,
      held ? (sub.message || null) : null,
      ip || null, (request.headers.get('User-Agent') || '').slice(0, 300) || null,
      result.score, JSON.stringify(result.reasons),
      held ? 'held' : sub.trackEmail ? 'sending' : 'delivered'
    ).run();
    id = ins?.meta?.last_row_id ?? null;
  } catch (_) { /* logging must never block a real message */ }

  return { held, suspect, score: result.score, reasons: result.reasons, id };
}

// Delivered rows exist only to power the per-address rate limit and to give
// staff a little context on the Filtered page; they are pruned aggressively so
// the table never becomes a shadow archive of everyone's prayer requests. Held
// rows stay until someone releases or deletes them — except held signups,
// which go after thirty days (see below).
export async function pruneSubmissions(env) {
  try {
    await env.DB.prepare("DELETE FROM form_submissions WHERE status IN ('delivered','failed','sending','unconfigured') AND created_at < datetime('now','-30 days')").run();
    await env.DB.prepare("DELETE FROM form_submissions WHERE status='released' AND created_at < datetime('now','-90 days')").run();
    // A held signup is almost always a stranger's address a script entered.
    // Thirty days is long enough to notice a real one and release it; keeping
    // the rest longer would only be holding other people's email addresses.
    await env.DB.prepare("DELETE FROM form_submissions WHERE status='held' AND kind='subscribe' AND created_at < datetime('now','-30 days')").run();
  } catch (_) {}
}

export async function heldCount(env) {
  try {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM form_submissions WHERE status='held'").first();
    return row?.n || 0;
  } catch (_) { return 0; }
}

// The ChMS hand-off, shared by the live contact/prayer routes and by releasing
// a held message later. Fire-and-forget: ChMS being down must not fail the
// visitor's submission.
const CHMS_MAX_ATTEMPTS = 8;
const CHMS_TIMEOUT_MS = 4000;

async function deliverChmsRow(env, row) {
  const payload = JSON.parse(row.payload_json);
  const kind = row.kind;
  const url = kind === 'prayer'
    ? 'https://serve.timothystl.org/api/intake/prayer'
    : 'https://serve.timothystl.org/api/intake/connect-card';
  const body = kind === 'prayer'
    ? { ...payload, source: 'website-prayer', is_urgent: 0 }
    : { ...payload, source: 'website-contact' };
  const req = new Request(url, {
    method: 'POST',
    headers: {
      'X-Intake-Key': env.CHMS_INTAKE_API_KEY || '',
      'X-Idempotency-Key': row.delivery_key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CHMS_TIMEOUT_MS),
  });
  const res = env.CONNECT_WORKER ? await env.CONNECT_WORKER.fetch(req) : await fetch(req);
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
}

export async function retryChmsForwards(env) {
  const result = { delivered: 0, newlyTerminal: 0 };
  const rows = await env.DB.prepare(
    `SELECT * FROM chms_forward_outbox
     WHERE attempts < ? AND next_attempt_at <= datetime('now')
     ORDER BY created_at LIMIT 25`
  ).bind(CHMS_MAX_ATTEMPTS).all();
  for (const row of rows.results || []) {
    // Concurrent submissions and the timer share the same queue.
    const lease=await env.DB.prepare(`UPDATE chms_forward_outbox SET next_attempt_at=datetime('now','+2 minutes')
      WHERE id=? AND attempts=? AND next_attempt_at<=datetime('now')`).bind(row.id,row.attempts).run();
    if(!lease.meta.changes)continue;
    try {
      await deliverChmsRow(env, row);
      await env.DB.prepare('DELETE FROM chms_forward_outbox WHERE id=?').bind(row.id).run();
      result.delivered += 1;
    } catch (e) {
      const attempts = Number(row.attempts || 0) + 1;
      const delayMinutes = Math.min(360, 2 ** Math.min(attempts, 8));
      await env.DB.prepare(
        `UPDATE chms_forward_outbox SET attempts=?, last_status=?, last_error=?,
         next_attempt_at=datetime('now', ?), updated_at=datetime('now') WHERE id=?`
      ).bind(attempts, e?.status || null, String(e?.message || 'delivery failed').slice(0, 160), `+${delayMinutes} minutes`, row.id).run();
      if (attempts === CHMS_MAX_ATTEMPTS) result.newlyTerminal += 1;
      console.error(`ChMS intake delivery pending (${row.kind}, attempt ${attempts}, key ${row.delivery_key})`);
    }
  }
  return result;
}

export function forwardToChms(env, ctx, kind, payload, deliveryKey = crypto.randomUUID()) {
  const job = (async () => {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO chms_forward_outbox (delivery_key, kind, payload_json)
       VALUES (?, ?, ?)`
    ).bind(deliveryKey, kind, JSON.stringify(payload)).run();
    await retryChmsForwards(env);
  })().catch((e) => console.error('Could not queue secondary ChMS delivery:', e?.message));
  if (ctx?.waitUntil) ctx.waitUntil(job); else return job;
}

// The email the office gets. Shared so a released message reads exactly like
// one that came through cleanly, apart from the note at the top.
export function officeEmailHtml(kind, { name, email, message }, releasedNote = '') {
  const label = kind === 'prayer' ? 'Prayer request' : 'Message';
  return `${releasedNote}<p><strong>Name:</strong> ${name ? escapeHtml(name) : kind === 'prayer' ? '(anonymous)' : ''}</p>`
    + `<p><strong>Email:</strong> ${email ? escapeHtml(email) : '(not provided)'}</p>`
    + `<p><strong>${label}:</strong></p><p style="white-space:pre-wrap">${escapeHtml(message)}</p>`;
}

export function officeSubject(kind, name, suspect) {
  const base = kind === 'prayer'
    ? `Prayer Request — ${name || 'Anonymous'}`
    : `Contact Form — ${name}`;
  return suspect ? `${SUSPECT_SUBJECT_PREFIX}${base}` : base;
}

// ── FILTERED MAIL ADMIN PAGE ─────────────────────────────────
// Returns a Response for the routes it owns, or null so the caller's route
// chain carries on.
export async function handleFilteredRoutes(request, env, path, method, currentUser, ctx, badges = {}) {
  if (!path.startsWith('/filtered')) return null;
  if (!hasPermission(currentUser, 'settings_manage')) {
    return new Response('Access denied.', { status: 403 });
  }

  // `/filtered/:id` renders the same list with that message's drawer open, so
  // the drawer is a real address a warning row can link straight to.
  if ((path === '/filtered' || /^\/filtered\/\d+$/.test(path)) && method === 'GET') {
    await pruneSubmissions(env);
    const url = new URL(request.url);
    const msg = url.searchParams.get('msg') || '';
    const rows = await env.DB.prepare(
      `SELECT id, kind, name, email, message, score, reasons, status, created_at, released_at, released_by
       FROM form_submissions WHERE status IN ('held','released')
       ORDER BY CASE status WHEN 'held' THEN 0 ELSE 1 END, created_at DESC LIMIT 100`
    ).all();
    const deliveredRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM form_submissions WHERE status='delivered' AND kind IN ('prayer','contact') AND created_at >= datetime('now','-30 days')"
    ).first();
    const chmsRow = await env.DB.prepare(
      `SELECT COUNT(*) AS pending,
              SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS failed,
              MAX(updated_at) AS last_attempt
       FROM chms_forward_outbox`
    ).bind(CHMS_MAX_ATTEMPTS).first().catch(() => ({ pending: 0, failed: 0, last_attempt: null }));

    const incidents=await env.DB.prepare(`SELECT kind,status,COUNT(*) AS n,MAX(created_at) AS recent
      FROM form_submissions WHERE created_at>=datetime('now','-30 days') AND
      (status IN ('failed','unconfigured') OR (status='sending' AND created_at<datetime('now','-5 minutes')))
      GROUP BY kind,status ORDER BY recent DESC`).all();
    const held = rows.results.filter(r => r.status === 'held');
    const released = rows.results.filter(r => r.status === 'released');

    const KIND = { prayer: 'Prayer form', subscribe: 'Newsletter signup' };
    const kindOf = (r) => KIND[r.kind] || 'Contact form';
    const reasonsOf = (r) => { try { return JSON.parse(r.reasons || '[]'); } catch (_) { return []; } };
    // The first line of the message is the nearest thing these have to a
    // subject — there is no subject field on a contact form.
    const subjectOf = (r) => {
      const first = String(r.message || '').split('\n').find((l) => l.trim()) || '';
      return first.trim().slice(0, 90) || '(no message)';
    };

    let turnstileKey = '';
    try {
      const row = await env.DB.prepare("SELECT value FROM site_settings WHERE key='turnstile_site_key'").first();
      turnstileKey = row?.value || '';
    } catch (_) {}

    const notice = msg === 'released' ? `<div class="alert alert-success">Sent through to ${escapeHtml(OFFICE_EMAIL)}.</div>`
      : msg === 'confirmation-sent' ? `<div class="alert alert-success">Confirmation email requested. This address joins the newsletter only after clicking the email link.</div>`
      : msg === 'confirmation-failed' ? `<div class="alert alert-error">Spam hold cleared; signup is still pending. Open the released signup and retry its confirmation email.</div>`
      : msg === 'turnstile-saved' ? `<div class="alert alert-success">Saved. The forms will start using it right away.</div>`
      : msg === 'deleted' ? `<div class="alert alert-success">Message deleted.</div>`
      : msg === 'release-failed' ? `<div class="alert alert-error">Could not send that message — check the Brevo key and try again.</div>`
      : msg === 'chms-retried' ? `<div class="alert alert-success">Connect delivery retry completed. The status below is current.</div>`
      : '';

    const listRows = rows.results.map((r) => {
      const isHeld = r.status === 'held';
      const reasons = reasonsOf(r);
      return {
        href: `/filtered/${r.id}`,
        filter: isHeld ? 'held' : 'released',
        search: `${r.name || ''} ${r.email || ''} ${r.message || ''}`.toLowerCase(),
        cells: [
          primaryCell(r.name || '(no name)', r.email || '(no email)'),
          primaryCell(subjectOf(r), kindOf(r)),
          `<span>${r.created_at ? escapeHtml(formatDate(String(r.created_at).slice(0, 10))) : ''}</span>`,
          `<span title="score ${escapeHtml(String(r.score))}">${reasons.length ? escapeHtml(reasons.join(' · ')) : 'no reason recorded'}</span>`,
        ],
        actions: `<a class="tlc-edit" href="/filtered/${r.id}">Read</a>`,
        // Held mail is invisible by design — the sender is told it went
        // through. The row says what holding actually costs if it was wrong.
        warn: isHeld && r.kind === 'prayer'
          ? 'A prayer request. Nobody has seen this but you, and the sender believes it arrived.' : '',
        warnCta: isHeld && r.kind === 'prayer' ? { label: 'Read it', href: `/filtered/${r.id}` } : null,
      };
    });

    // The drawer is read-only: this is somebody else's message, not a record to
    // edit. The one action it carries is releasing it to the inbox.
    const openId = path.startsWith('/filtered/') ? parseInt(path.slice('/filtered/'.length), 10) : 0;
    const open = openId ? rows.results.find((r) => r.id === openId) : null;
    const drawer = open ? renderDrawer({
      key: 'filtered',
      title: open.name || '(no name)',
      sub: `${kindOf(open)} · ${open.created_at ? formatDate(String(open.created_at).slice(0, 10)) : ''}`,
      action: '/filtered/release',
      cancelHref: '/filtered',
      readOnly: true,
      fields: [
        { kind: 'static', label: 'From', value: open.email || '(no email)' },
        { kind: 'static', label: 'Message',
          html: `<div style="white-space:pre-wrap;max-height:320px;overflow:auto;">${escapeHtml(open.message || '')}</div>` },
        { kind: 'static', label: 'Why it was held',
          value: `${reasonsOf(open).join(' · ') || 'no reason recorded'} (score ${open.score})` },
        ...(open.released_by ? [{ kind: 'static', label: 'Released by', value: open.released_by }] : []),
        ...(open.status === 'held' || open.kind === 'subscribe' ? [{ kind: 'html', html: `
          <input type="hidden" name="id" value="${open.id}">
          <div class="tlc-form-foot" style="margin-top:20px;">
            <button type="submit" class="tlc-drawer-delete" formaction="/filtered/delete" formnovalidate
              onclick="return confirm('Delete this message for good?')">Delete</button>
            <button type="submit" class="tlc-btn-primary"
              onclick="return confirm('${open.kind === 'subscribe' ? 'Send a confirmation email? This does not subscribe the address.' : 'Send this through to the office inbox?'}')">${open.kind === 'subscribe' ? (open.status === 'held' ? 'Release and send confirmation' : 'Retry confirmation email') : 'Release to inbox'}</button>
          </div>` }] : []),
      ],
    }) : '';

    return html(`
${sidebarShell('filtered', currentUser, '', badges)}
<div class="tlc-wrap">
  ${notice ? `<div class="tlc-section" style="padding-bottom:0;">${notice}</div>` : ''}
  <div class="tlc-section">
    <h2>Form email issues in the last 30 days</h2>
    ${incidents.results.length ? '<div class="alert alert-error">'+incidents.results.map(r=>
      '<div>'+escapeHtml(r.kind)+' · '+Number(r.n)+' '+(r.status==='failed'?'failed attempts':r.status==='sending'?'unconfirmed attempts':'without a coordinator email')+' · Last '+escapeHtml(r.recent)+' UTC</div>').join('')+'</div><p>These counts include earlier attempts that may have succeeded on retry. Check Events for saved signups. Contact and prayer senders are asked to retry on failure.</p>' : '<p>No recorded email issues.</p>'}
    <h2>Connect delivery</h2>
    <p>${Number(chmsRow.pending || 0)} pending; ${Number(chmsRow.failed || 0)} reached the retry limit.${chmsRow.last_attempt ? ` Last attempt ${escapeHtml(chmsRow.last_attempt)}.` : ''}</p>
    <form method="POST" action="/filtered/retry-chms"><button type="submit" class="btn btn-sm btn-primary">Retry pending copies now</button></form>
  </div>
  ${renderListSection({
    key: 'filtered',
    title: sectionCfg('filtered').title,
    purpose: sectionCfg('filtered').purpose,
    search: sectionCfg('filtered').search,
    filters: filtersOf('filtered'),
    columns: columnsOf('filtered'),
    rows: listRows,
    noun: 'message',
    empty: 'No messages are currently held for review.',
    note: sectionCfg('filtered').note,
  })}
  ${drawer}
  <div class="tlc-section" style="padding-top:0;">
    <div class="card">
      <div class="card-title">Extra protection (optional)</div>
      <div style="font-size:13px;color:var(--gray);line-height:1.6;margin-bottom:14px;">
        If spam still gets through, Cloudflare Turnstile adds a quiet "are you human?" check to the
        contact and prayer forms — most visitors never see anything but a tick. Create a widget at
        <a href="https://dash.cloudflare.com/?to=/:account/turnstile" target="_blank" style="color:var(--steel);">dash.cloudflare.com → Turnstile</a>
        for <strong>timothystl.org</strong>, paste the <em>site key</em> below, and give the
        <em>secret key</em> to whoever maintains the site (it is set on the worker as
        <code>TURNSTILE_SECRET_KEY</code>). Until both halves are in place nothing changes on the site.
      </div>
      <form method="POST" action="/filtered/turnstile" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <input type="text" name="site_key" value="${escapeHtml(turnstileKey)}" placeholder="0x4AAAAAAA…" style="flex:1;min-width:260px;">
        <button type="submit" class="btn btn-primary btn-sm">Save</button>
      </form>
    </div>
    <p class="tlc-note"><span class="tlc-note-mark">◆</span><span>Held messages stay here until you release or delete them. Released ones are cleared after 90 days, and the record of delivered messages after 30 — the email in your inbox is the copy that keeps. ${deliveredRow?.n || 0} contact and prayer messages accepted by the email service in the last 30 days. Inbox receipt is unconfirmed.</span></p>
  </div>
</div>`, 'Filtered Mail');
  }

  if (path === '/filtered/retry-chms' && method === 'POST') {
    await env.DB.prepare(
      "UPDATE chms_forward_outbox SET attempts=0, next_attempt_at=datetime('now'), updated_at=datetime('now') WHERE attempts>=8 OR next_attempt_at<=datetime('now')"
    ).run();
    await retryChmsForwards(env);
    return new Response('', { status: 302, headers: { Location: '/filtered?msg=chms-retried' } });
  }

  if (path === '/filtered/release' && method === 'POST') {
    const form = await request.formData();
    const id = parseInt(form.get('id') || '0');
    const row = await env.DB.prepare("SELECT * FROM form_submissions WHERE id = ? AND (status='held' OR (status='released' AND kind='subscribe'))").bind(id).first();
    if (!row) return new Response('', { status: 302, headers: { Location: '/filtered' } });

    if (row.kind === 'subscribe') {
      // Release only the spam hold. The local row is pending until Brevo's
      // confirmation link is clicked; retries must use the same opt-in path.
      await env.DB.prepare('INSERT OR IGNORE INTO newsletter_subscribers (email, name) VALUES (?, ?)')
        .bind((row.email || '').trim().toLowerCase(), row.name || null).run();
      if (row.status === 'held') {
        await env.DB.prepare("UPDATE form_submissions SET status='released', released_at=CURRENT_TIMESTAMP, released_by=? WHERE id=?")
          .bind(currentUser?.username || null, id).run();
        await logAudit(env.DB, currentUser, 'release', 'form_submission', String(id), 'Newsletter signup: confirmation required');
      }
      const result = await requestNewsletterOptin(env, {
        email: (row.email || '').trim().toLowerCase(), name: row.name || '', listId: Number(env.BREVO_LIST_ID),
      });
      return new Response('', { status: 302, headers: {
        Location: `/filtered/${id}?msg=${result.ok ? 'confirmation-sent' : 'confirmation-failed'}`,
      } });
    } else {
      const note = `<p style="font-size:13px;color:#777;">Released from the website spam filter by ${escapeHtml(currentUser?.username || 'an admin')}.</p>`;
      const result = await sendTransactionalEmail(env, {
        subject: officeSubject(row.kind, row.name, false),
        htmlContent: officeEmailHtml(row.kind, row, note),
        toEmails: [OFFICE_EMAIL],
        replyTo: row.email ? { email: row.email, name: row.name || '' } : undefined,
      });
      if (result.error) {
        return new Response('', { status: 302, headers: { Location: '/filtered?msg=release-failed' } });
      }
      // Awaited rather than fired off: forwardToChms only detaches when it has
      // a real ExecutionContext to hand the work to, and a release happening
      // outside a request context would otherwise be dropped mid-flight.
      await forwardToChms(env, ctx, row.kind, { name: row.name || '', email: row.email || '', message: row.message || '' });
    }

    await env.DB.prepare("UPDATE form_submissions SET status='released', released_at=CURRENT_TIMESTAMP, released_by=? WHERE id=?")
      .bind(currentUser?.username || null, id).run();
    await logAudit(env.DB, currentUser, 'release', 'form_submission', String(id), `${row.kind} from ${row.name || row.email || 'unknown'}`);
    return new Response('', { status: 302, headers: { Location: '/filtered?msg=released' } });
  }

  if (path === '/filtered/turnstile' && method === 'POST') {
    const form = await request.formData();
    const key = (form.get('site_key') || '').trim();
    await env.DB.prepare("INSERT OR REPLACE INTO site_settings (key, value, label, hint) VALUES ('turnstile_site_key', ?, 'Turnstile site key', 'Public half of the Cloudflare Turnstile widget used on the contact and prayer forms')")
      .bind(key).run();
    await logAudit(env.DB, currentUser, 'update', 'setting', 'turnstile_site_key', key ? 'Turnstile enabled' : 'Turnstile cleared');
    return new Response('', { status: 302, headers: { Location: '/filtered?msg=turnstile-saved' } });
  }

  if (path === '/filtered/delete' && method === 'POST') {
    const form = await request.formData();
    const id = parseInt(form.get('id') || '0');
    const row = await env.DB.prepare('SELECT kind, name, email FROM form_submissions WHERE id = ?').bind(id).first();
    await env.DB.prepare('DELETE FROM form_submissions WHERE id = ?').bind(id).run();
    if (row) await logAudit(env.DB, currentUser, 'delete', 'form_submission', String(id), `${row.kind} from ${row.name || row.email || 'unknown'}`);
    return new Response('', { status: 302, headers: { Location: '/filtered?msg=deleted' } });
  }

  return null;
}

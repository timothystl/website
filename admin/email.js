// ── EMAIL FUNCTIONS ──────────────────────────────────────────
// Extracted from website-admin-worker.js

import { formatDate } from './helpers.js';
// ⚠ Direct from blocks.js, not via helpers.js — helpers.js already imports
// blocks.js, and blocks.js imports nothing that leads back here, so this adds
// no cycle. One definition of what counts as a safe address, shared with the
// page editor rather than reinvented for email.
import { safeUrl } from './blocks.js';

// Short plain-text fields that end up in a broadcast email — a note heading, a
// subject — are typed by staff and land in six hundred inboxes. Rich bodies are
// deliberately not run through this: they come from the editor and are HTML on
// purpose, and they are allowlist-sanitized on the way into the database
// (sanitizeClassicRich, FX-04).
//
// ── FX-13 / AC-2: EVERYTHING ELSE IS ESCAPED NOW ────────────────────────────
// This helper existed and was used ONCE, on an extra note's heading. Every
// other short plain-text field — the subject, an event's name and time, a news
// title, a Bible class topic, a CTA's label — went into six hundred inboxes
// unescaped, and the two CTA URLs went in INSIDE `href="…"`, where a typed
// double quote closes the attribute.
//
// The rule for this file: a field the office types as TEXT goes through esc();
// a field the office types as MARKUP (the notes, a news body) does not, because
// it is meant to carry tags and is sanitized where it is stored. A URL goes
// through safeUrl() first and then esc(), in that order — safeUrl decides
// whether it is a URL at all, esc decides whether it can escape the attribute.
const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// ── BREVO EMAIL SEND ─────────────────────────────────────────
// Pass scheduledAt (ISO-8601 datetime) to have Brevo hold and auto-send the
// campaign at that time instead of sending immediately.
export async function sendBrevoNewsletter(env, { subject, htmlContent, listIds, scheduledAt }) {
  const apiKey = env.BREVO_API_KEY;
  if (!apiKey) return { error: 'BREVO_API_KEY secret not configured' };

  const createResp = await fetch('https://api.brevo.com/v3/emailCampaigns', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
    body: JSON.stringify({
      name: `TLC Newsletter — ${subject}`,
      subject,
      sender: { name: 'Timothy Lutheran Church', email: env.BREVO_SENDER_EMAIL || 'dinger@timothystl.org' },
      replyTo: env.BREVO_REPLY_TO || env.BREVO_SENDER_EMAIL || 'dinger@timothystl.org',
      htmlContent,
      recipients: { listIds },
      ...(scheduledAt ? { scheduledAt } : {})
    })
  });
  if (!createResp.ok) return { error: `Brevo create error: ${await createResp.text()}` };
  const { id } = await createResp.json();

  // Scheduled campaigns are already queued by Brevo at creation time — calling
  // sendNow on top of a scheduledAt campaign would send it immediately instead.
  if (scheduledAt) return { success: true, campaignId: id, scheduled: true };

  const sendResp = await fetch(`https://api.brevo.com/v3/emailCampaigns/${id}/sendNow`, {
    method: 'POST',
    headers: { 'api-key': apiKey }
  });
  if (!sendResp.ok) return { error: `Brevo send error: ${await sendResp.text()}` };
  return { success: true, campaignId: id };
}

// ── BREVO LIST SIZE ──────────────────────────────────────────
// The "Sends" column and sent_count both need "how many people does this
// actually reach", and that is the Brevo list — built up from Breeze imports
// and manual adds as well as the website's own subscribe form. The local
// newsletter_subscribers D1 table only ever holds the website-form signups,
// so counting it there undercounts the real audience by everyone who was
// added any other way. Returns null (never throws) so a Brevo outage or a
// missing key falls back to the caller's own estimate rather than breaking
// the screen.
export async function getBrevoListCount(env, listId) {
  const apiKey = env.BREVO_API_KEY;
  if (!apiKey || !listId) return null;
  try {
    const resp = await fetch(`https://api.brevo.com/v3/contacts/lists/${listId}`, {
      headers: { 'api-key': apiKey }
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return Number.isFinite(data.totalSubscribers) ? data.totalSubscribers : null;
  } catch (_) {
    return null;
  }
}

// ── BREVO CAMPAIGN CANCEL ────────────────────────────────────
// Deletes a not-yet-sent scheduled campaign so it never goes out.
export async function cancelBrevoCampaign(env, campaignId) {
  const apiKey = env.BREVO_API_KEY;
  if (!apiKey) return { error: 'BREVO_API_KEY secret not configured' };
  const resp = await fetch(`https://api.brevo.com/v3/emailCampaigns/${campaignId}`, {
    method: 'DELETE',
    headers: { 'api-key': apiKey }
  });
  if (!resp.ok && resp.status !== 404) return { error: `Brevo cancel error: ${await resp.text()}` };
  return { success: true };
}

// ── BREVO TRANSACTIONAL EMAIL ─────────────────────────────────
// attachments: [{ name, content }] — content is already base64. Brevo's
// SMTP API takes exactly that shape under `attachment`, so callers build
// the file (CSV text, PDF bytes) and base64-encode it themselves; this
// function stays a thin wrapper rather than knowing how to make a file.
export async function sendTransactionalEmail(env, { subject, htmlContent, toEmails, replyTo, attachments }) {
  const apiKey = env.BREVO_API_KEY;
  if (!apiKey) return { error: 'BREVO_API_KEY not configured' };
  const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
    body: JSON.stringify({
      sender: { name: 'Timothy Lutheran Church', email: env.BREVO_SENDER_EMAIL || 'dinger@timothystl.org' },
      replyTo: replyTo || { email: env.BREVO_REPLY_TO || env.BREVO_SENDER_EMAIL || 'dinger@timothystl.org' },
      to: toEmails.map(e => ({ email: e })),
      subject,
      htmlContent,
      ...(Array.isArray(attachments) && attachments.length ? { attachment: attachments } : {}),
    })
  });
  if (!resp.ok) return { error: `Brevo error: ${await resp.text()}` };
  return { success: true };
}

// ── REORDERABLE BODY SECTIONS ────────────────────────────────
// Below the pastor's note and events, these can be dragged into any order.
export const SECTION_ORDER_DEFAULT = ['secondary', 'news', 'ministry', 'tertiary', 'extras', 'classes'];
export const SECTION_LABELS = {
  secondary: 'Second note', news: 'News posts', ministry: 'Word of Life & LASM',
  tertiary: 'Third note & button', extras: 'More notes', classes: 'Bible classes',
};
// Accepts an array or a comma string. Unknown keys are dropped and any
// missing ones appended in default order, so a section can never vanish
// because of a stale saved order. Nothing stored → null (legacy layout).
export function normalizeSectionOrder(raw) {
  if (raw == null || raw === '') return null;
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  const seen = [];
  for (const k of list.map((x) => String(x).trim())) if (SECTION_ORDER_DEFAULT.includes(k) && !seen.includes(k)) seen.push(k);
  if (!seen.length) return null;
  for (const k of SECTION_ORDER_DEFAULT) if (!seen.includes(k)) seen.push(k);
  return seen;
}

// ── BUILD EMAIL HTML ─────────────────────────────────────────
// Layout: header · 2/3 pastor note + 1/3 events · main news · secondary news · WOL+LASM box · additional posts · footer
// ── COMBINED NEWSLETTER ITEMS ───────────────────────────────────────────────
// Posts that are really one occasion at several times — Thanksgiving Eve and
// Thanksgiving Day, an Advent Wednesday's meal and service — share a
// `newsletter_group` name. In the newsletter they read as ONE item under that
// name, with each date and time listed inside it; on the calendar they stay
// separate rows, each at its own time. A group with a single post in this
// issue is just that post. The combined item sits where its first post sat.
function fmtGroupTime(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  if (!m) return '';
  const h = Number(m[1]);
  const ampm = h >= 12 ? 'p.m.' : 'a.m.';
  const h12 = h % 12 || 12;
  return `${h12}${m[2] === '00' ? '' : ':' + m[2]} ${ampm}`;
}
export function newsWhenLabel(item) {
  if (!item || !item.event_date) return '';
  const d = new Date(item.event_date + 'T12:00:00Z');
  if (isNaN(d)) return '';
  const day = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const time = fmtGroupTime(item.event_time);
  return time ? `${day}, ${time}` : day;
}
export function groupNewsItems(items) {
  const out = [];
  const groups = new Map();
  for (const it of items || []) {
    const name = String((it && it.newsletter_group) || '').trim();
    if (!name) { out.push(it); continue; }
    const key = name.toLowerCase();
    let g = groups.get(key);
    if (!g) {
      g = { id: it.id, title: name, summary: '', body: '', image_url: '', parts: [], members: [] };
      groups.set(key, g);
      out.push(g);
    }
    g.members.push(it);
    if (!g.image_url && it.image_url) g.image_url = it.image_url;
    if (!g.summary && !g.body && (it.summary || it.body)) { g.summary = it.summary || ''; g.body = it.body || ''; }
  }
  return out.map((x) => {
    if (!x || !x.members) return x;
    if (x.members.length === 1) return x.members[0];
    const sorted = x.members.slice().sort((a, b) =>
      String(a.event_date || '9999').localeCompare(String(b.event_date || '9999'))
      || String(a.event_time || '').localeCompare(String(b.event_time || '')));
    const { members, ...rest } = x;
    return { ...rest, parts: sorted.map((m) => ({ title: m.title || '', when: newsWhenLabel(m) })) };
  });
}

export function buildEmailHtml(subject, pastorNote, events, wolContent, lasmContent, publishedAt, newsItems = [], secondaryNote = '', newsletterId = null, format = 'weekly', ctaUrl = '', ctaLabel = '', tertiaryNote = '', tertiaryCtaLabel = '', tertiaryCtaUrl = '', bibleClasses = [], extraNotes = [], pastorNoteHeading = "Pastor's Note", footerButtons = { web: true, give: true }, sectionOrder = null) {
  const dateStr = formatDate(publishedAt);
  const isQuick = format === 'quick';
  newsItems = groupNewsItems(newsItems);

  // Relative /images/... paths only resolve against the admin domain — fine in a
  // browser tab, but emails have no page origin to resolve them against.
  function fixImgSrc(url) {
    return url && url.startsWith('/images/') ? `https://admin.timothystl.org${url}` : url;
  }
  function fixBodyImgSrcs(html) {
    if (!html) return html;
    return html.replace(/src="\/images\//g, 'src="https://admin.timothystl.org/images/')
               .replace(/src='\/images\//g, "src='https://admin.timothystl.org/images/");
  }
  pastorNote = fixBodyImgSrcs(pastorNote);

  // HTML-aware truncation: cuts by visible-text length but keeps tags
  // (bold, paragraphs, line breaks) intact instead of stripping them, and
  // closes any tags left open by the cut.
  function truncateHtmlAware(html, limit) {
    const VOID_TAGS = new Set(['br', 'img', 'hr']);
    let result = '';
    let visibleCount = 0;
    let openTags = [];
    let i = 0;
    let cut = false;
    while (i < html.length && !cut) {
      if (html[i] === '<') {
        const close = html.indexOf('>', i);
        if (close === -1) break;
        const tag = html.slice(i, close + 1);
        result += tag;
        const nameMatch = tag.match(/^<\/?([a-zA-Z0-9]+)/);
        const name = nameMatch ? nameMatch[1].toLowerCase() : null;
        if (name && !VOID_TAGS.has(name) && !tag.endsWith('/>')) {
          if (tag.startsWith('</')) {
            const idx = openTags.lastIndexOf(name);
            if (idx !== -1) openTags.splice(idx, 1);
          } else {
            openTags.push(name);
          }
        }
        i = close + 1;
        continue;
      }
      if (visibleCount >= limit) { cut = true; break; }
      result += html[i];
      visibleCount++;
      i++;
    }
    if (cut) {
      result = result.replace(/\s+$/, '') + '…';
      for (let k = openTags.length - 1; k >= 0; k--) result += `</${openTags[k]}>`;
    }
    return { html: result, cut };
  }

  function truncate(text, limit) {
    if (!text) return '';
    const source = text + '';
    const stripped = source.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    // Content fits within the limit — keep the original HTML (paragraphs, line
    // breaks, bold, images) instead of flattening it to plain text.
    if (stripped.length <= limit) return source;
    // Too long to show in full — truncate but keep formatting tags intact
    // rather than flattening to plain text. Any images cut off by the
    // truncation are appended afterward so they still render.
    const { html: truncated } = truncateHtmlAware(source, limit);
    const allImgs = source.match(/<img[^>]*>/gi) || [];
    const missingImgHtml = allImgs
      .filter(tag => !truncated.includes(tag))
      .map(tag => {
        const m = tag.match(/src=["']([^"']+)["']/i);
        // ⚠ Rebuilt from a regex match over stored markup, so it is a fresh
        // attribute this file is writing rather than one it is passing through.
        return m ? `<img src="${esc(safeUrl(m[1]))}" alt="" style="max-width:100%;height:auto;border-radius:6px;display:block;margin-top:8px;">` : '';
      }).join('');
    return truncated + missingImgHtml;
  }

  // ── QUICK ANNOUNCEMENT layout (full-width, no events column) ──
  if (isQuick) {
    const ctaButtonHtml = (ctaLabel && ctaUrl)
      ? `<div style="text-align:center;margin:22px 0 0;"><a href="${esc(safeUrl(ctaUrl))}" style="display:inline-block;background:#1E2D4A;color:white;font-family:'Source Sans 3',Arial,sans-serif;font-size:14px;font-weight:700;padding:12px 28px;border-radius:6px;text-decoration:none;">${esc(ctaLabel)}</a></div>`
      : '';
    // A special edition carries funeral notices and one-off notes, where a
    // "Give online" button reads as tone-deaf. Each footer button is the
    // sender's choice — see quickFooterSettings() in admin/newsletter.js.
    const showWeb = !!(footerButtons && footerButtons.web);
    const showGive = !!(footerButtons && footerButtons.give);
    const quickFooterButtons = [
      showWeb ? `<a href="https://timothystl.org/news" style="display:inline-block;background:#1E2D4A;color:white;font-family:'Source Sans 3',Arial,sans-serif;font-size:13px;font-weight:700;padding:11px 24px;border-radius:6px;text-decoration:none;${showGive ? 'margin-right:10px;' : ''}">Read on our website</a>` : '',
      showGive ? `<a href="https://timothystl.breezechms.com/give/online" style="display:inline-block;background:#C9973A;color:#1E2D4A;font-family:'Source Sans 3',Arial,sans-serif;font-size:13px;font-weight:700;padding:11px 24px;border-radius:6px;text-decoration:none;">Give online</a>` : '',
    ].filter(Boolean).join('\n            ');
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
</head>
<body style="margin:0;padding:0;background:#FAF7F1;font-family:'Source Sans 3',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#FAF7F1;padding:24px 0;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">
      <!-- HEADER -->
      <tr><td style="background:#1E2D4A;border-bottom:3px solid #C9973A;padding:16px 28px;border-radius:14px 14px 0 0;">
        <table cellpadding="0" cellspacing="0"><tr>
          <td valign="middle" style="padding-right:14px;"><img src="https://timothystl.org/logo.png" alt="Timothy Lutheran Church" height="44" width="44" style="display:block;border-radius:50%;background:white;padding:3px;"></td>
          <td valign="middle">
            <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:14px;font-weight:800;color:white;">Timothy Lutheran Church</div>
            <div style="font-family:'Lora',Georgia,serif;font-size:11px;font-style:italic;color:#C9973A;margin-top:2px;">from our Neighborhood to the Nations</div>
          </td>
        </tr></table>
      </td></tr>
      <!-- DATE + SUBJECT + FULL-WIDTH BODY -->
      <tr><td style="background:white;padding:24px 28px 28px;border-left:1px solid #E7DFD1;border-right:1px solid #E7DFD1;">
        <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:10px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#C9973A;margin-bottom:6px;">${esc(dateStr)}</div>
        <div style="font-family:'Lora',Georgia,serif;font-size:22px;color:#1E2D4A;margin-bottom:18px;padding-bottom:16px;border-bottom:2px solid #C9973A;">${esc(subject)}</div>
        <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:15px;color:#1A1A2A;line-height:1.85;">${pastorNote || ''}</div>
        ${ctaButtonHtml}
        <!-- FOOTER -->
        <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:28px;">
          ${quickFooterButtons ? `<tr><td style="border-top:1px solid #E7DFD1;padding:20px 0;text-align:center;">
            ${quickFooterButtons}
          </td></tr>` : `<tr><td style="border-top:1px solid #E7DFD1;padding:10px 0 0;"></td></tr>`}
          <tr><td style="text-align:center;font-family:'Source Sans 3',Arial,sans-serif;font-size:11px;color:#6A6858;line-height:1.8;padding-bottom:20px;">
            6704 Fyler Ave · St. Louis, MO 63139<br>
            Sunday worship · 8:00 &amp; 10:45 am<br>
            <a href="mailto:dinger@timothystl.org" style="color:#6A6858;text-decoration:none;">dinger@timothystl.org</a> · <a href="tel:+13147818673" style="color:#6A6858;text-decoration:none;">(314) 781-8673</a>
          </td></tr>
        </table>
      </td></tr>
      <tr><td style="background:white;border:1px solid #E7DFD1;border-top:none;border-radius:0 0 14px 14px;height:10px;"></td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
  }

  // ── WEEKLY NEWSLETTER layout ──

  // Events sidebar rows
  const eventsRowsHtml = (events && events.length) ? events.map(e => `
<tr><td style="padding:9px 0;border-bottom:1px solid #E0D8CC;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr>
    <td width="42" valign="top">
      <div style="background:#1E2D4A;color:white;border-radius:5px;padding:5px 6px;text-align:center;width:34px;">
        <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:8px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;opacity:.7;">${e.event_date ? new Date(e.event_date+'T12:00:00').toLocaleDateString('en-US',{month:'short'}) : ''}</div>
        <div style="font-family:'Lora',Georgia,serif;font-size:16px;line-height:1.1;color:white;">${e.event_date ? new Date(e.event_date+'T12:00:00').getDate() : ''}</div>
      </div>
    </td>
    <td style="padding-left:9px;vertical-align:top;">
      <div style="font-family:'Lora',Georgia,serif;font-size:13px;color:#1E2D4A;">${esc(e.event_name || '')}</div>
      <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:11px;color:#6A6858;">${esc(e.event_time || '')}${e.event_desc ? ' · ' + esc(e.event_desc) : ''}</div>
    </td>
  </tr></table>
</td></tr>`).join('') : '';

  // Per-issue switches — see quickFooterSettings() in admin/newsletter.js.
  // A funeral notice sent as a weekly issue should not end with a giving
  // button or point at the calendar.
  const showCalendar = !(footerButtons && footerButtons.calendar === false);
  // "Read the full letter" only when the note was actually cut short — the
  // same 500-visible-character test truncate() uses. A short note (a funeral
  // notice, say) is already all there, and the link just points at itself.
  const pastorNoteCut = String(pastorNote || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length > 500;
  const showWebW = !(footerButtons && footerButtons.web === false);
  const showGiveW = !(footerButtons && footerButtons.give === false);
  const weeklyFooterButtons = [
    showWebW ? `<a href="https://timothystl.org/news" style="display:inline-block;background:#1E2D4A;color:white;font-family:'Source Sans 3',Arial,sans-serif;font-size:13px;font-weight:700;padding:11px 24px;border-radius:6px;text-decoration:none;${showGiveW ? 'margin-right:10px;' : ''}">Read on our website</a>` : '',
    showGiveW ? `<a href="https://timothystl.breezechms.com/give/online" style="display:inline-block;background:#C9973A;color:#1E2D4A;font-family:'Source Sans 3',Arial,sans-serif;font-size:13px;font-weight:700;padding:11px 24px;border-radius:6px;text-decoration:none;">Give online</a>` : '',
  ].filter(Boolean).join('\n            ');
  const calendarLink = `<a href="https://timothystl.org/calendar" style="font-family:'Source Sans 3',Arial,sans-serif;font-size:11px;font-weight:700;color:#C9973A;text-decoration:none;">View full calendar</a>`;
  const eventsSidebar = eventsRowsHtml ? `
<div style="background:#F7F3EC;border-radius:8px;padding:14px;">
  <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#C9973A;margin-bottom:10px;">Upcoming</div>
  <table width="100%" cellpadding="0" cellspacing="0">${eventsRowsHtml}</table>
  ${showCalendar ? `<div style="margin-top:12px;text-align:center;">${calendarLink}</div>` : ''}
</div>` : (showCalendar ? `<div style="background:#F7F3EC;border-radius:8px;padding:14px 14px 12px;text-align:center;">${calendarLink}</div>` : '');

  // A combined item lists each of its dates and times under its one heading.
  const partsHtml = (item, size) => (item && item.parts && item.parts.length) ? `<table cellpadding="0" cellspacing="0" style="margin:0 0 8px;">${item.parts.map((p) => `<tr><td style="font-family:'Source Sans 3',Arial,sans-serif;font-size:${size}px;color:#1A1A2A;line-height:1.6;padding:1px 0;">${p.when ? `<strong style="color:#1E2D4A;">${esc(p.when)}</strong> &middot; ` : ''}${esc(p.title)}</td></tr>`).join('')}</table>` : '';

  // Main news (first item — featured)
  const mainNews = newsItems[0] || null;
  const secondaryNews = newsItems[1] || null;
  const additionalNews = newsItems.slice(2);

  const mainNewsImg = mainNews && mainNews.image_url ? `<img src="${esc(safeUrl(fixImgSrc(mainNews.image_url)))}" alt="" style="width:100%;max-height:220px;object-fit:contain;background:#F7F3EC;border-radius:8px;display:block;margin-bottom:10px;">` : '';
  const mainNewsHtml = mainNews ? `
<tr><td style="padding:22px 0 0;border-top:2px solid #C9973A;">
  <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:10px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#C9973A;margin-bottom:8px;">Featured</div>
  <div style="font-family:'Lora',Georgia,serif;font-size:20px;color:#1E2D4A;margin-bottom:8px;">${esc(mainNews.title)}</div>
  ${mainNewsImg}
  ${partsHtml(mainNews, 14)}
  ${(mainNews.summary || mainNews.body) ? `<div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:14px;color:#1A1A2A;line-height:1.75;margin-bottom:10px;">${truncate(mainNews.summary || fixBodyImgSrcs(mainNews.body), 280)}</div>` : ''}
  <a href="https://timothystl.org/news" style="font-family:'Source Sans 3',Arial,sans-serif;font-size:12px;font-weight:700;color:#C9973A;text-decoration:none;">Read more</a>
</td></tr>` : '';

  const secondaryNewsImg = secondaryNews && secondaryNews.image_url ? `<img src="${esc(safeUrl(fixImgSrc(secondaryNews.image_url)))}" alt="" style="width:100%;max-height:200px;object-fit:contain;background:#F7F3EC;border-radius:8px;display:block;margin-bottom:8px;">` : '';
  const secondaryNewsHtml = secondaryNews ? `
<tr><td style="padding:18px 0 0;border-top:1px solid #E7DFD1;">
  <div style="font-family:'Lora',Georgia,serif;font-size:17px;color:#1E2D4A;margin-bottom:6px;">${esc(secondaryNews.title)}</div>
  ${secondaryNewsImg}
  ${partsHtml(secondaryNews, 13)}
  ${(secondaryNews.summary || secondaryNews.body) ? `<div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:13px;color:#1A1A2A;line-height:1.7;margin-bottom:8px;">${truncate(secondaryNews.summary || fixBodyImgSrcs(secondaryNews.body), 200)}</div>` : ''}
  <a href="https://timothystl.org/news" style="font-family:'Source Sans 3',Arial,sans-serif;font-size:12px;font-weight:700;color:#C9973A;text-decoration:none;">Read more</a>
</td></tr>` : '';

  // ── WORD OF LIFE / LASM: HEADLINES WHEN IT RUNS LONG ──
  // These come in as several items, each a <p> opening with a bold headline.
  // Past a length a ministry shows just its first few headlines and a link to
  // the full issue on the website, where every item is printed in full. The
  // cap keeps a busy week from becoming a long scroll on a phone.
  const MINISTRY_FULL_LIMIT = 600;
  const MINISTRY_HEADLINE_LIMIT = 3;
  const fullIssueUrl = `https://timothystl.org/${newsletterId ? 'news/' + newsletterId : 'news'}`;
  function ministryDigest(html) {
    const text = String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    if (text.length <= MINISTRY_FULL_LIMIT) return html;
    const heads = [];
    const re = /<p[^>]*>\s*<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let m;
    while ((m = re.exec(html))) {
      const h = m[2].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
      if (h) heads.push(h);
    }
    const moreLink = (label) => `<div style="margin-top:6px;"><a href="${esc(fullIssueUrl)}" style="font-size:12px;font-weight:700;color:#6B8F71;text-decoration:none;">${label}</a></div>`;
    if (heads.length < 2) return truncate(html, MINISTRY_FULL_LIMIT) + moreLink('Read all on our website');
    // Headline text was stripped of tags above, so it is re-escaped here
    // (entities like &amp; are decoded first so they are not doubled).
    const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, '’').replace(/&mdash;/g, '—');
    const shown = heads.slice(0, MINISTRY_HEADLINE_LIMIT);
    const hidden = heads.length - shown.length;
    return `<ul style="margin:0;padding-left:18px;">${shown.map((h) => `<li style="margin:0 0 5px;">${esc(decode(h))}</li>`).join('')}</ul>`
      + moreLink(hidden > 0 ? `+ ${hidden} more · Read all on our website` : 'Read all on our website');
  }
  wolContent = ministryDigest(wolContent);
  lasmContent = ministryDigest(lasmContent);

  // WOL + LASM in one box, one ministry after the other. Two side-by-side
  // boxes stacked on a phone, doubling the padding and headers; one box reads
  // the same on every screen.
  const ministryPart = (label, content, first) => `<div style="${first ? '' : 'margin-top:12px;padding-top:12px;border-top:1px solid #D3E3D6;'}">
      <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#6B8F71;margin-bottom:6px;">${label}</div><div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:13px;color:#1A1A2A;line-height:1.7;">${content}</div>
    </div>`;
  const ministryParts = [];
  if (wolContent) ministryParts.push(ministryPart('Word of Life', wolContent, true));
  if (lasmContent) ministryParts.push(ministryPart('LASM', lasmContent, !wolContent));
  const ministryRowHtml = ministryParts.length ? `
<tr><td style="padding-top:22px;border-top:1px solid #E7DFD1;">
  <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#6B8F71;margin-bottom:12px;">From our Ministry Partners</div>
  <div class="min-box" style="background:#EEF5EF;border-left:3px solid #6B8F71;border-radius:0 6px 6px 0;padding:13px;">
    ${ministryParts.join('')}
  </div>
</td></tr>` : '';

  // Tertiary note / CTA block
  const tertiaryCta = (tertiaryCtaLabel && tertiaryCtaUrl)
    ? `<div style="text-align:center;margin-top:14px;"><a href="${esc(safeUrl(tertiaryCtaUrl))}" style="display:inline-block;background:#C9973A;color:#1E2D4A;font-family:'Source Sans 3',Arial,sans-serif;font-size:13px;font-weight:700;padding:10px 24px;border-radius:6px;text-decoration:none;">${esc(tertiaryCtaLabel)}</a></div>`
    : '';
  const tertiaryNoteHtml = tertiaryNote ? `
<tr><td style="padding-top:20px;border-top:1px solid #E7DFD1;">
  <div style="background:#F4EFE8;border-left:3px solid #C9973A;border-radius:0 8px 8px 0;padding:16px 18px;">
    <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:13px;color:#1A1A2A;line-height:1.8;">${tertiaryNote}</div>
    ${tertiaryCta}
  </div>
</td></tr>` : '';

  // Extra notes — the fourth block onward. Each is optional and each is its own
  // block rather than one long one, so a thank-you and a correction in the same
  // week read as two things. A heading is optional; without one the note simply
  // starts. Titles are escaped because they are typed, and land in an email
  // that goes to six hundred people.
  const extraNotesHtml = (extraNotes || []).map((n) => `
<tr><td style="padding-top:20px;border-top:1px solid #E7DFD1;">
  ${n.title ? `<div style="font-family:Georgia,'Times New Roman',serif;font-size:17px;color:#1E2D4A;margin-bottom:8px;">${esc(n.title)}</div>` : ''}
  <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:14px;color:#1A1A2A;line-height:1.8;">${n.body}</div>
</td></tr>`).join('');

  // Additional posts (3rd item onward — compact)
  const additionalNewsHtml = additionalNews.length ? `
<tr><td style="padding-top:20px;border-top:1px solid #E7DFD1;">
  <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#C9973A;margin-bottom:12px;">More from Timothy</div>
  <table width="100%" cellpadding="0" cellspacing="0">
    ${additionalNews.map(item => `
    <tr><td style="padding:11px 0;border-bottom:1px solid #F0E8DC;">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
      ${item.image_url ? `<td width="96" valign="top" style="padding-right:12px;"><img src="${esc(safeUrl(fixImgSrc(item.image_url)))}" alt="" width="96" style="width:96px;height:72px;object-fit:cover;border-radius:6px;display:block;background:#F7F3EC;"></td>` : ''}
      <td valign="top">
      <div style="font-family:'Lora',Georgia,serif;font-size:15px;color:#1E2D4A;margin-bottom:4px;">${esc(item.title)}</div>
      ${partsHtml(item, 12)}
      ${(item.summary || item.body) ? `<div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:12px;color:#1A1A2A;line-height:1.65;margin-bottom:6px;">${truncate(item.summary || fixBodyImgSrcs(item.body), 150)}</div>` : ''}
      <a href="https://timothystl.org/news" style="font-family:'Source Sans 3',Arial,sans-serif;font-size:11px;font-weight:700;color:#C9973A;text-decoration:none;">Read more</a>
      </td></tr></table>
    </td></tr>`).join('')}
  </table>
</td></tr>` : '';

  // ── SECTION ORDER ──
  // The sections below the pastor's note can be dragged into any order in the
  // editor. An issue saved before that existed (no order stored) keeps the
  // exact legacy layout, below.
  const classesHtml = bibleClasses && bibleClasses.length ? `
<tr><td style="padding-top:22px;border-top:1px solid #E7DFD1;">
  <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#1E2D4A;margin-bottom:12px;">Bible Classes</div>
  <table width="100%" cellpadding="0" cellspacing="0">
    ${bibleClasses.map(c => `<tr><td style="padding:9px 0;border-bottom:1px solid #F0E8DC;">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        ${c.date ? `<td width="42" valign="top"><div style="background:#1E2D4A;color:white;border-radius:5px;padding:5px 6px;text-align:center;width:34px;"><div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:8px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;opacity:.7;">${new Date(c.date+'T12:00:00').toLocaleDateString('en-US',{month:'short'})}</div><div style="font-family:'Lora',Georgia,serif;font-size:16px;line-height:1.1;color:white;">${new Date(c.date+'T12:00:00').getDate()}</div></div></td>` : ''}
        <td style="padding-left:${c.date?'9':'0'}px;vertical-align:top;">
          <div style="font-family:'Lora',Georgia,serif;font-size:13px;color:#1E2D4A;">${esc(c.topic)}</div>
          <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:11px;color:#6A6858;">${esc([c.leader,c.location].filter(Boolean).join(' · '))}</div>
        </td>
      </tr></table>
    </td></tr>`).join('')}
  </table>
  ${showCalendar ? `<div style="margin-top:10px;"><a href="https://timothystl.org/news" style="font-family:'Source Sans 3',Arial,sans-serif;font-size:11px;font-weight:700;color:#C9973A;text-decoration:none;">View full calendar</a></div>` : ''}
</td></tr>` : '';
  const secondaryNoteHtml = secondaryNote ? `<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:0;"><tr><td style="padding:18px 0 0;border-top:1px solid #E7DFD1;"><div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:14px;color:#1A1A2A;line-height:1.8;">${secondaryNote}</div></td></tr></table>` : '';
  const wrapRows = (rowsHtml) => rowsHtml ? `<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:4px;">${rowsHtml}</table>` : '';
  const order = normalizeSectionOrder(sectionOrder);
  const bodySectionsHtml = order
    ? order.map((k) => ({
        secondary: secondaryNoteHtml,
        news: wrapRows(mainNewsHtml + secondaryNewsHtml + additionalNewsHtml),
        ministry: wrapRows(ministryRowHtml),
        tertiary: wrapRows(tertiaryNoteHtml),
        extras: wrapRows(extraNotesHtml),
        classes: wrapRows(classesHtml),
      }[k] || '')).join('\n')
    : `${secondaryNoteHtml}
        <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:4px;">
          ${mainNewsHtml}
          ${secondaryNewsHtml}
          ${ministryRowHtml}
          ${tertiaryNoteHtml}
          ${extraNotesHtml}
          ${additionalNewsHtml}
          ${classesHtml}
        </table>`;

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
/* Responsive email — works in Gmail/iOS/Android/Apple Mail; Outlook desktop ignores and shows readable fixed layout */
@media (max-width:600px){
  .pastor-col{display:block !important;width:100% !important;padding-right:0 !important;border-right:none !important;}
  .spacer-col{display:none !important;}
  .events-col{display:block !important;width:100% !important;margin-top:16px !important;}
}
img{max-width:100% !important;height:auto !important;}
</style>
</head>
<body style="margin:0;padding:0;background:#FAF7F1;font-family:'Source Sans 3',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#FAF7F1;padding:24px 0;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">
      <!-- HEADER -->
      <tr><td style="background:#1E2D4A;border-bottom:3px solid #C9973A;padding:16px 28px;border-radius:14px 14px 0 0;">
        <table cellpadding="0" cellspacing="0"><tr>
          <td valign="middle" style="padding-right:14px;"><img src="https://timothystl.org/logo.png" alt="Timothy Lutheran Church" height="44" width="44" style="display:block;border-radius:50%;background:white;padding:3px;"></td>
          <td valign="middle">
            <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:14px;font-weight:800;color:white;">Timothy Lutheran Church</div>
            <div style="font-family:'Lora',Georgia,serif;font-size:11px;font-style:italic;color:#C9973A;margin-top:2px;">from our Neighborhood to the Nations</div>
          </td>
        </tr></table>
      </td></tr>
      <!-- DATE + SUBJECT -->
      <tr><td style="background:white;padding:24px 28px 0;border-left:1px solid #E7DFD1;border-right:1px solid #E7DFD1;">
        <div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:10px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#C9973A;margin-bottom:6px;">${esc(dateStr)}</div>
        <div style="font-family:'Lora',Georgia,serif;font-size:22px;color:#1E2D4A;margin-bottom:18px;">${esc(subject)}</div>
        <!-- 2/3 pastor note + 1/3 events -->
        <table width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td class="pastor-col" width="${eventsSidebar ? '390' : '100%'}" valign="top" style="${eventsSidebar ? 'padding-right:18px;border-right:1px solid #E7DFD1;' : ''}">
              ${pastorNote ? `<div style="font-family:Georgia,'Times New Roman',serif;font-size:13px;font-weight:700;color:#1E2D4A;margin-bottom:8px;">${esc(pastorNoteHeading)}</div><div style="font-family:'Source Sans 3',Arial,sans-serif;font-size:15px;color:#1A1A2A;line-height:1.85;">${truncate(pastorNote, 500)}</div>${pastorNoteCut ? `<div style="margin-top:10px;"><a href="https://timothystl.org/${newsletterId ? 'news/' + newsletterId : 'news'}" style="font-family:'Source Sans 3',Arial,sans-serif;font-size:12px;font-weight:700;color:#C9973A;text-decoration:none;">Read the full letter</a></div>` : ''}` : ''}
            </td>
            ${eventsSidebar ? `<td class="spacer-col" width="16"></td>
            <td class="events-col" width="165" valign="top">${eventsSidebar}</td>` : ''}
          </tr>
        </table>
        <!-- body sections, in the issue's chosen order -->
${bodySectionsHtml}
        <!-- FOOTER -->
        <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:28px;">
          ${weeklyFooterButtons ? `<tr><td style="border-top:1px solid #E7DFD1;padding:20px 0;text-align:center;">
            ${weeklyFooterButtons}
          </td></tr>` : `<tr><td style="border-top:1px solid #E7DFD1;padding:10px 0 0;"></td></tr>`}
          <tr><td style="text-align:center;font-family:'Source Sans 3',Arial,sans-serif;font-size:11px;color:#6A6858;line-height:1.8;padding-bottom:20px;">
            6704 Fyler Ave · St. Louis, MO 63139<br>
            Sunday worship · 8:00 &amp; 10:45 am<br>
            <a href="mailto:dinger@timothystl.org" style="color:#6A6858;text-decoration:none;">dinger@timothystl.org</a> · <a href="tel:+13147818673" style="color:#6A6858;text-decoration:none;">(314) 781-8673</a>
          </td></tr>
        </table>
      </td></tr>
      <tr><td style="background:white;border:1px solid #E7DFD1;border-top:none;border-radius:0 0 14px 14px;height:10px;"></td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

// ── BUILD WEB HTML (for archive) ─────────────────────────────
export function buildWebHtml(subject, pastorNote, events, ministryContent, ministryType, publishedAt) {
  return JSON.stringify({ subject, pastorNote, events, ministryContent, ministryType, publishedAt });
}

// ── NEWSLETTER DOUBLE OPT-IN ─────────────────────────────────
// A website signup is no longer put straight on the list. Brevo emails the
// address a confirmation link, and only a click adds them. It is the one guard
// a script cannot get past: in October 2026 bots fed ~770 strangers'
// addresses through the signup, and even a bot that loads the form properly
// cannot click a link in someone else's inbox.
//
// The confirmation email is a Brevo transactional template tagged "optin"
// (Brevo's requirement) whose link is the {{ doubleoptin }} placeholder.
// Self-provisioning, like the form-token key: created through the API on first
// use and its id kept in site_settings, so there is nothing for staff to set
// up. The office can reword it afterwards in Brevo under Templates — the id
// stays the same, so edits there are what goes out.
export const OPTIN_TEMPLATE_SETTING = 'brevo_optin_template_id';
export const OPTIN_REDIRECT_URL = 'https://admin.timothystl.org/api/subscribe/confirmed';

export function optinTemplateHtml() {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f4f1ea;font-family:Georgia,serif;color:#1f2a44;">
<div style="max-width:520px;margin:0 auto;padding:36px 24px;">
  <div style="background:#ffffff;border-radius:12px;padding:32px 28px;">
    <h1 style="font-size:24px;font-weight:normal;margin:0 0 16px;">One click and you're in</h1>
    <p style="font-size:16px;line-height:1.6;margin:0 0 14px;">Thank you for signing up for the Timothy Lutheran Church newsletter. Please confirm that this is your email address, and we'll start sending you news, events, and encouragement from our church family.</p>
    <p style="margin:26px 0;"><a href="{{ doubleoptin }}" style="display:inline-block;background:#1f2a44;color:#ffffff;text-decoration:none;padding:13px 26px;border-radius:8px;font-family:Arial,sans-serif;font-size:15px;font-weight:bold;">Yes, subscribe me</a></p>
    <p style="font-size:14px;line-height:1.6;color:#5b6475;margin:0;">If you didn't sign up, you can ignore this email. You won't be added, and we won't write again.</p>
  </div>
  <p style="font-size:12px;color:#8a8898;text-align:center;margin:18px 0 0;font-family:Arial,sans-serif;">Timothy Lutheran Church · 6704 Fyler Ave · St. Louis, MO 63139</p>
</div></body></html>`;
}

export async function ensureOptinTemplate(env) {
  try {
    const row = await env.DB.prepare('SELECT value FROM site_settings WHERE key = ?').bind(OPTIN_TEMPLATE_SETTING).first();
    const stored = parseInt(row?.value || '0', 10);
    if (stored) return stored;
  } catch (_) {}
  if (!env.BREVO_API_KEY) return null;
  try {
    const resp = await fetch('https://api.brevo.com/v3/smtp/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
      body: JSON.stringify({
        templateName: 'Newsletter signup — please confirm (website)',
        subject: 'Please confirm your Timothy Lutheran newsletter signup',
        sender: { name: 'Timothy Lutheran Church', email: env.BREVO_SENDER_EMAIL || 'dinger@timothystl.org' },
        replyTo: env.BREVO_REPLY_TO || env.BREVO_SENDER_EMAIL || 'dinger@timothystl.org',
        htmlContent: optinTemplateHtml(),
        tag: 'optin',
        isActive: true,
      }),
    });
    if (!resp.ok) { console.error('Brevo opt-in template create failed:', resp.status, await resp.text().catch(() => '')); return null; }
    const { id } = await resp.json();
    if (!id) return null;
    await env.DB.prepare('INSERT OR REPLACE INTO site_settings (key, value) VALUES (?, ?)').bind(OPTIN_TEMPLATE_SETTING, String(id)).run();
    return id;
  } catch (e) {
    console.error('Brevo opt-in template create failed:', e?.message);
    return null;
  }
}

// Asks Brevo to send the confirmation email. Returns { ok: true } when Brevo
// accepted it, or { error } so the caller keeps the signup pending for retry.
// A failed confirmation must never become a direct subscription.
export async function requestNewsletterOptin(env, { email, name, listId }) {
  if (!env.BREVO_API_KEY || !Number.isSafeInteger(listId) || listId <= 0) {
    return { error: 'newsletter confirmation is not configured' };
  }
  const templateId = await ensureOptinTemplate(env);
  if (!templateId) return { error: 'no opt-in template' };
  try {
    const resp = await fetch('https://api.brevo.com/v3/contacts/doubleOptinConfirmation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
      body: JSON.stringify({
        email,
        attributes: name ? { FIRSTNAME: name } : {},
        includeListIds: [listId],
        templateId,
        redirectionUrl: OPTIN_REDIRECT_URL,
      }),
    });
    if (resp.ok) return { ok: true };
    return { error: `Brevo opt-in error ${resp.status}: ${await resp.text().catch(() => '')}` };
  } catch (e) {
    return { error: e?.message || 'Brevo opt-in failed' };
  }
}

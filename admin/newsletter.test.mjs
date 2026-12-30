// Node test harness for admin/newsletter.js — run with: node admin/newsletter.test.mjs
//
// The weekly email reaches ~600 people and cannot be recalled, so the rules
// that matter here are the ones that stop something going out wrong, or going
// out twice: what counts as sent, what a sent issue may still allow, and what
// happens to an issue written before any of these fields existed.
import { DatabaseSync } from 'node:sqlite';
import {
  BLOCKS, BLOCK_KEYS, parseBlocks, serializeBlocks, blockOn,
  AUDIENCES, normalizeAudience, subjectAdvice, preheaderAdvice,
  SUBJECT_LIMIT, PREHEADER_LIMIT, isSent, canEdit, approvalState,
  issueStatus, issueDate, sortIssues, sendSummary, parseSubscriberCsv,
  parseExtras, extrasFromForm, serializeExtras, MAX_EXTRA_NOTES,
  prettyClock, eventRowFromPost, orderEventRows, defaultUpcomingEventIds,
  NEWSLETTER_PUBLIC_WHERE_SQL, supersededIds, hasConflict,
  DEFAULT_PASTOR_NOTE_HEADING, PASTOR_NOTE_HEADING_LIMIT, normalizePastorNoteHeading,
  quickFooterSettings, footerSwitchesFromForm,
} from './newsletter.js';
import { buildEmailHtml, normalizeSectionOrder, SECTION_ORDER_DEFAULT } from './email.js';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('  ✗ ' + msg); } };
const eq = (a, b, msg) => ok(a === b, `${msg} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const group = (n) => console.log('\n' + n);

// ── blocks ───────────────────────────────────────────────────────────────────
group('what goes in an issue');
{
  ok(BLOCKS.length >= 10, 'there is a switch per block');
  eq(BLOCKS.filter((b) => b.locked).length, 1, 'exactly one block is locked on');
  eq(BLOCKS.find((b) => b.locked).key, 'pastor', 'and it is the pastor’s note — an issue without it is not a newsletter');

  // THE migration case: an issue written before blocks existed has none stored.
  // Absent must mean everything ON. Defaulting to off would silently empty an
  // issue somebody had already written and was about to send.
  const legacy = parseBlocks(null);
  eq(Object.values(legacy).every(Boolean), true, 'an issue with no stored blocks has everything on');
  eq(parseBlocks('')['news'], true, 'an empty string is treated the same way');
  eq(parseBlocks('not json')['news'], true, 'and so is unparseable rubbish, rather than throwing');

  const some = parseBlocks(JSON.stringify({ news: false, wol: false }));
  eq(some.news, false, 'a stored off switch is respected');
  eq(some.wol, false, 'for each block named');
  eq(some.events, true, 'a block not mentioned stays on');
  eq(some.pastor, true, 'and the locked block is on whatever is stored');

  // A stale tab must not be able to switch off the locked block.
  eq(parseBlocks(JSON.stringify({ pastor: false })).pastor, true, 'the pastor’s note cannot be switched off, even by a direct write');
  eq(JSON.parse(serializeBlocks({ pastor: false, news: false })).pastor, true, 'nor on the way back in');
  eq(JSON.parse(serializeBlocks({ news: false })).news, false, 'while a real off switch round-trips');

  eq(blockOn(null, 'events'), true, 'blockOn reads the same defaults');
  eq(blockOn(JSON.stringify({ events: false }), 'events'), false, 'and the same stored values');

  // Serializing then parsing must be stable, or a save flips switches.
  const round = parseBlocks(serializeBlocks(parseBlocks(JSON.stringify({ news: false }))));
  eq(round.news, false, 'round-tripping does not flip a switch');
  eq(round.events, true, 'or turn one on');
}

// ── pastor's note heading ────────────────────────────────────────────────────
group('the pastor\'s note heading — sometimes it\'s from the staff instead');
{
  eq(DEFAULT_PASTOR_NOTE_HEADING, "Pastor's Note", 'the traditional wording is the fallback');
  eq(normalizePastorNoteHeading(null), DEFAULT_PASTOR_NOTE_HEADING, 'nothing stored falls back to it');
  eq(normalizePastorNoteHeading(''), DEFAULT_PASTOR_NOTE_HEADING, 'an empty string falls back to it too');
  eq(normalizePastorNoteHeading('   '), DEFAULT_PASTOR_NOTE_HEADING, 'and whitespace-only input');
  eq(normalizePastorNoteHeading('  From the Staff  '), 'From the Staff', 'real text is trimmed, not replaced');
  eq(normalizePastorNoteHeading('A'.repeat(200)).length, PASTOR_NOTE_HEADING_LIMIT, 'an overlong heading is capped, not rejected');
}

// ── audience ─────────────────────────────────────────────────────────────────
group('who gets it');
{
  eq(AUDIENCES.length, 3, 'three audiences');
  eq(normalizeAudience('church'), 'church', 'a real audience passes through');
  eq(normalizeAudience('everybody-i-know'), 'everyone', 'anything else falls back to everyone');
  eq(normalizeAudience(null), 'everyone', 'including nothing at all');
}

// ── subject and preheader ────────────────────────────────────────────────────
group('subject and preheader guidance');
{
  eq(subjectAdvice('').tone, 'plain', 'an empty subject is prompted, not scolded');
  eq(subjectAdvice('Sunday at Timothy').tone, 'good', 'a short subject is fine');
  eq(subjectAdvice('x'.repeat(SUBJECT_LIMIT)).tone, 'good', 'exactly at the limit is still fine');
  eq(subjectAdvice('x'.repeat(SUBJECT_LIMIT + 1)).tone, 'warn', 'one over warns');
  ok(subjectAdvice('x'.repeat(80)).text.includes('cut this off'), 'and says what will happen');

  eq(preheaderAdvice('').tone, 'plain', 'an empty preheader explains what it is for');
  eq(preheaderAdvice('x'.repeat(PREHEADER_LIMIT + 1)).tone, 'warn', 'a long preheader warns');
  eq(preheaderAdvice('Come and see').n, 12, 'the count is the character count');
}

// ── the lock ─────────────────────────────────────────────────────────────────
group('a sent issue is read-only');
{
  eq(isSent(null), false, 'nothing is not sent');
  eq(isSent({ status: 'draft' }), false, 'a draft is not sent');
  eq(isSent({ status: 'sent' }), true, 'status sent counts');
  eq(isSent({ sent_at: '2026-07-24T10:00:00Z' }), true, 'a recorded send counts');
  eq(isSent({ beehiiv_id: 'abc' }), true, 'a provider id counts');
  eq(isSent({ brevo_campaign_id: '42' }), true, 'from either provider');

  // Generosity is deliberate: a newsletter that reached anybody at all is
  // locked, whichever field happened to record it.
  eq(isSent({ status: 'draft', brevo_campaign_id: '42' }), true,
    'a draft that nonetheless went out through Brevo is still locked');

  eq(canEdit({ status: 'draft' }).ok, true, 'a draft can be edited');
  eq(canEdit({ status: 'sent' }).ok, false, 'a sent issue cannot');
  ok(canEdit({ status: 'sent' }).reason.includes('Duplicate'), 'and is told what to do instead');
  eq(canEdit(null).ok, false, 'a missing issue cannot be edited');
  ok(canEdit(null).reason.length > 0, 'and says so rather than failing silently');
}

// ── approval ─────────────────────────────────────────────────────────────────
group('two-person approval');
{
  const writer = { username: 'office', permissions: ['newsletter_edit'] };
  const approver = { username: 'dinger', permissions: ['newsletter_approve'] };

  const draft = approvalState({ approval_status: 'none' }, writer, true);
  eq(draft.state, 'draft', 'a fresh issue is a draft');
  eq(draft.canSubmit, true, 'and can be submitted');
  eq(draft.canApprove, false, 'but not approved from that state');

  const pending = approvalState({ approval_status: 'pending', submitted_by: 'office' }, approver, true);
  eq(pending.state, 'pending', 'a submitted issue is pending');
  eq(pending.canApprove, true, 'and an approver may approve it');
  eq(pending.canSubmit, false, 'and cannot be resubmitted');

  const writerLooking = approvalState({ approval_status: 'pending', submitted_by: 'office' }, writer, true);
  eq(writerLooking.canApprove, false, 'someone without the permission cannot approve');

  // The honest cases. An approval step one person completes alone is a
  // formality; saying so is more useful than implying a control that is not there.
  const selfApprove = approvalState({ approval_status: 'pending', submitted_by: 'dinger' }, approver, true);
  ok(selfApprove.note.includes('second pair of eyes'), 'approving your own submission is flagged as weaker');

  const alone = approvalState({ approval_status: 'pending', submitted_by: 'office' }, approver, false);
  ok(alone.note.includes('formality'), 'with only one approver, the step is described as a formality');

  const sent = approvalState({ status: 'sent' }, approver, true);
  eq(sent.state, 'sent', 'a sent issue is past approval');
  eq(sent.canApprove, false, 'and cannot be approved again');
  eq(sent.canSubmit, false, 'or resubmitted');
}

// ── the list ─────────────────────────────────────────────────────────────────
group('the issue list');
{
  eq(issueStatus({ status: 'draft' }).label, 'Draft', 'a draft reads as Draft');
  eq(issueStatus({ approval_status: 'pending' }).label, 'Awaiting approval', 'a submitted issue says so');
  eq(issueStatus({ status: 'sent' }).label, 'Sent', 'a sent issue says so');
  eq(issueStatus({ status: 'sent' }).tone, 'plain', 'and is gray — done, not needing attention');
  eq(issueStatus({ approval_status: 'pending' }).tone, 'warn', 'while awaiting approval is amber');

  const future = new Date(Date.now() + 864e5).toISOString();
  eq(issueStatus({ status: 'draft', scheduled_send_at: future }).label, 'Scheduled', 'a future send reads as Scheduled');
  const past = new Date(Date.now() - 864e5).toISOString();
  eq(issueStatus({ status: 'draft', scheduled_send_at: past }).label, 'Draft',
    'a schedule in the past is not still "scheduled" — it already fired or lapsed');

  eq(sendSummary({ status: 'draft' }), 'Not sent', 'an unsent issue says so plainly');
  ok(sendSummary({ status: 'sent', sent_at: '2026-07-24T10:00:00Z', sent_count: 609 }).includes('609 subscribers'),
    'a sent issue keeps its real send record');
  ok(sendSummary({ status: 'sent', sent_count: 1 }).includes('1 subscriber'), 'pluralised properly');
  eq(sendSummary({ status: 'sent' }), 'Sent', 'a sent issue with no record still reads sensibly');
}


group('the issue list runs newest first');
{
  eq(issueDate({ sent_at: '2026-12-11T03:00:00Z', published_at: '2026-12-01' }), '2026-12-10',
    'a sent issue is dated by its real send, in church time');
  eq(issueDate({ beehiiv_id: 'x', published_at: '2026-03-01' }), '2026-03-01', 'an old send falls back to its publish date');
  const order = sortIssues([
    { id: 1, status: 'draft', brevo_campaign_id: 'c', published_at: '2026-11-24' },
    { id: 2, status: 'published', sent_at: '2026-12-17T15:00:00Z', published_at: '2026-12-01' },
    { id: 3, status: 'published', published_at: '2026-12-10' },
    { id: 4, status: 'draft', published_at: '2026-12-01' },
    { id: 5, status: 'published', sent_at: '2026-12-01T15:00:00Z', published_at: '2026-12-01' },
  ]).map((r) => r.id).join(',');
  eq(order, '4,2,3,5,1', 'unsent first, then newest send; a sent issue still marked draft is not pinned');
}

group('the subscriber CSV import');
{
  // A real Brevo export: header row, quoted fields, first and last apart.
  const brevo = parseSubscriberCsv(
    'EMAIL,FIRSTNAME,LASTNAME,SMS\n' +
    '"jane@example.com","Jane","Smith",\n' +
    '"bob@example.com","Bob","",\n');
  eq(brevo.rows.length, 2, 'both people are read');
  eq(brevo.rows[0].email, 'jane@example.com', 'the address comes from the EMAIL column');
  eq(brevo.rows[0].name, 'Jane Smith', 'and the name is assembled from first and last');
  eq(brevo.rows[1].name, 'Bob', 'an empty last name does not leave a trailing space');

  // A spreadsheet somebody keeps by hand: one "Name" column, different order.
  const byHand = parseSubscriberCsv('Name,Email\nAnn Brown,ann@example.com\n');
  eq(byHand.rows[0].email, 'ann@example.com', 'column order does not matter');
  eq(byHand.rows[0].name, 'Ann Brown', 'a single Name column is used as-is');

  // No header at all. The first line is data, and a cell that looks like an
  // address is treated as one — a file that arrives without a header is the
  // common case, not an error.
  const bare = parseSubscriberCsv('ann@example.com\nbob@example.com\n');
  eq(bare.rows.length, 2, 'a headerless file still imports');
  eq(bare.rows[0].name, '', 'with no name invented');

  // Semicolons and tabs separate too — Excel exports both depending on locale.
  eq(parseSubscriberCsv('a@b.com;Ann').rows[0].name, 'Ann', 'semicolons separate');
  eq(parseSubscriberCsv('a@b.com\tAnn').rows[0].name, 'Ann', 'so do tabs');

  // Nothing is rejected silently. A line with no address is counted, because
  // somebody pasting 200 lines and getting 180 back needs to know about the 20.
  const messy = parseSubscriberCsv('Email,Name\nann@example.com,Ann\n,Nobody\njust some text\n');
  eq(messy.rows.length, 1, 'only the usable row is imported');
  eq(messy.skipped, 2, 'and the rest are counted, not dropped quietly');

  // The same address twice in one file is one person.
  const dup = parseSubscriberCsv('Email\nann@example.com\nANN@example.com\n');
  eq(dup.rows.length, 1, 'a repeated address is imported once, case-insensitively');

  eq(parseSubscriberCsv('').rows.length, 0, 'an empty paste imports nothing');
  eq(parseSubscriberCsv(null).rows.length, 0, 'and so does nothing at all');
}


// ── extra notes ──────────────────────────────────────────────────────────────
// The pastor's note, a secondary and a tertiary were the three free-form blocks
// an issue could carry. Some weeks need a fourth or a fifth.
group('extra notes');
{
  eq(parseExtras('[]').length, 0, 'an issue with none has none');
  eq(parseExtras(null).length, 0, 'and neither does one written before the column existed');
  eq(parseExtras('not json').length, 0, 'a corrupt value is empty rather than a crash');
  eq(parseExtras({ title: 'x' }).length, 0, 'and so is something that is not a list');

  const two = parseExtras([{ title: 'Thank you', body: '<p>To everyone who helped.</p>' }, { title: '', body: '<p>A correction.</p>' }]);
  eq(two.length, 2, 'two notes come back as two');
  eq(two[0].title, 'Thank you', 'with their headings');
  eq(two[1].title, '', 'a heading is optional — the note simply starts');

  // A note with no body is not a note. Dropped here rather than at render time,
  // so a slot somebody opened and thought better of never reaches the email.
  eq(parseExtras([{ title: 'Heading only', body: '' }]).length, 0, 'a heading with no body is not a note');
  eq(parseExtras([{ title: '', body: '   ' }]).length, 0, 'nor is whitespace');

  // Blank slots collapse, so filling the third box without the second does not
  // leave a hole in the email.
  const form = new Map([
    ['extra_title_0', ''], ['extra_note_0', ''],
    ['extra_title_1', ''], ['extra_note_1', ''],
    ['extra_title_2', 'Late addition'], ['extra_note_2', '<p>One more thing.</p>'],
  ]);
  const fromForm = extrasFromForm({ get: (k) => form.get(k) });
  eq(fromForm.length, 1, 'only the filled slot is kept');
  eq(fromForm[0].title, 'Late addition', 'and it keeps its heading');

  // Bounded, so a crafted POST cannot make an issue of arbitrary length.
  const many = parseExtras(Array.from({ length: 20 }, (_, i) => ({ title: 't' + i, body: '<p>x</p>' })));
  eq(many.length, MAX_EXTRA_NOTES, 'no more than the form can offer is ever stored');

  eq(JSON.parse(serializeExtras([{ title: 'A', body: '<p>b</p>' }])).length, 1, 'serializing round-trips');
  eq(serializeExtras([]), '[]', 'and empty is an empty list, not null');
}


// ── upcoming events, picked rather than retyped ──────────────────────────────
group('an issue\'s event rows are built from posts, not typed');
{
  eq(prettyClock('19:00'), '7:00 pm', 'evening reads as a person would say it');
  eq(prettyClock('09:05'), '9:05 am', 'and the morning keeps its minutes');
  eq(prettyClock('12:00'), '12:00 pm', 'noon is 12 pm, not 0 pm');
  eq(prettyClock('00:30'), '12:30 am', 'and half past midnight is 12:30 am, not 0:30');
  // ⚠ A HALF-TYPED VALUE MUST NOT BE ECHOED. This string is printed as-is
  // into ~600 inboxes; `19:` reaching one of them is worse than no time.
  for (const bad of ['', null, undefined, '25:00', '7pm', 'noon', '19']) {
    eq(prettyClock(bad), '', `${JSON.stringify(bad)} prints nothing at all`);
  }

  const row = eventRowFromPost({ id: 12, title: ' Council meeting ', summary: 'Fellowship Hall.', event_date: '2026-09-01', event_time: '19:00' });
  eq(row.news_item_id, 12, 'the row remembers which post it came from');
  eq(row.event_name, 'Council meeting');
  eq(row.event_time, '7:00 pm');
  eq(row.event_desc, 'Fellowship Hall.', "the post's own summary is the one-line description");

  // ⚠ ORDER IS BY DATE, NOT BY TICK ORDER. A checkbox list posts in document
  // order, which is already by date — but a hand-kept legacy row has no place
  // in that sequence, and appending it would print February under March.
  const ordered = orderEventRows([
    { event_name: 'Later', event_date: '2026-09-20' },
    { event_name: 'Typed', event_date: '2026-09-02' },
    { event_name: 'Sooner', event_date: '2026-09-01' },
  ]);
  eq(ordered.map((r) => r.event_name).join(','), 'Sooner,Typed,Later', 'everything sorts on the date it falls on');
  eq(ordered.map((r) => r.sort_order).join(','), '0,1,2', 'and sort_order is renumbered from scratch');

  // A dateless row sits at the END rather than at the top pretending to be
  // the next thing happening.
  const withBlank = orderEventRows([
    { event_name: 'Undated' },
    { event_name: 'Dated', event_date: '2026-09-01' },
  ]);
  eq(withBlank[0].event_name, 'Dated');
  eq(withBlank[1].event_name, 'Undated', 'a dateless row goes last, not first');

  // Two on one day keep the order they arrived in, so the office can decide it.
  const sameDay = orderEventRows([
    { event_name: 'Second', event_date: '2026-09-01' },
    { event_name: 'First', event_date: '2026-09-01' },
  ]);
  eq(sameDay.map((r) => r.event_name).join(','), 'Second,First', 'a tie keeps the order it was given');
}

// ── a new issue starts with the nearby events already ticked ────────────────
group('a new issue does not start with an empty sidebar');
{
  const posts = [
    { id: 1, event_date: '2026-09-01' },  // within the window
    { id: 2, event_date: '2026-09-14' },  // exactly on the cutoff — still included
    { id: 3, event_date: '2026-09-15' },  // one day past the cutoff — not yet
    { id: 4, event_date: null },          // no date at all
  ];
  const picked = defaultUpcomingEventIds(posts, '2026-09-14');
  eq(picked.join(','), '1,2', 'events on or before the cutoff are pre-ticked, later ones are not');
  ok(picked.every((id) => typeof id === 'string'), 'ids come back as strings, matching what a checkbox posts');

  eq(defaultUpcomingEventIds([], '2026-09-14').length, 0, 'no posts means nothing to tick');
  eq(defaultUpcomingEventIds(posts, '').length, 0, 'no cutoff — refuse rather than guess a window');
  eq(defaultUpcomingEventIds(posts, null).length, 0, 'and a missing cutoff is the same as an empty one');
}

// ── a corrected, re-sent issue supersedes the one it replaces ───────────────
group('a corrected, re-sent issue supersedes the one it replaces');
{
  // Run against a real database, not a string comparison — this is a raw SQL
  // fragment shared by four different queries, and what matters is what it
  // actually filters, not what it looks like.
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE newsletters (id INTEGER PRIMARY KEY, subject TEXT, status TEXT, supersedes_id INTEGER, hidden_from_site INTEGER DEFAULT 0)');
  db.prepare("INSERT INTO newsletters (id, subject, status, supersedes_id) VALUES (1, 'Original', 'published', NULL)").run();
  db.prepare("INSERT INTO newsletters (id, subject, status, supersedes_id) VALUES (2, 'Corrected copy', 'draft', 1)").run();
  const visible = () => db.prepare(`SELECT id FROM newsletters WHERE ${NEWSLETTER_PUBLIC_WHERE_SQL} ORDER BY id`).all().map((r) => r.id).join(',');

  eq(visible(), '1', 'the original stays visible while its correction is still only a draft');
  db.prepare("UPDATE newsletters SET status='published' WHERE id=2").run();
  eq(visible(), '2', 'and drops out of the public archive the moment the correction is actually sent');

  // A third, unrelated sent issue is never touched by any of this.
  db.prepare("INSERT INTO newsletters (id, subject, status, supersedes_id) VALUES (3, 'Unrelated', 'published', NULL)").run();
  eq(visible(), '2,3', 'an issue nothing supersedes is unaffected');

  // The admin list's pure half agrees with the SQL, for rows already in hand.
  eq([...supersededIds([
    { id: 1, status: 'published' },
    { id: 2, status: 'published', supersedes_id: 1 },
  ])].join(','), '1', 'the ORIGINAL is what gets marked superseded, not the correction');
  eq(supersededIds([
    { id: 1, status: 'published' },
    { id: 2, status: 'draft', supersedes_id: 1 },
  ]).size, 0, 'not yet — the copy replacing it has not been sent');
  eq(supersededIds([{ id: 1, status: 'published' }]).size, 0, 'an issue with nothing pointing at it stays unmarked');
}

// ── a sent issue can be removed from the website without being unsent ───────
group('hidden_from_site takes a SENT issue off the archive, without touching status');
{
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE newsletters (id INTEGER PRIMARY KEY, subject TEXT, status TEXT, supersedes_id INTEGER, hidden_from_site INTEGER DEFAULT 0, sent_at TEXT)');
  db.prepare("INSERT INTO newsletters (id, subject, status, sent_at) VALUES (1, 'A sent issue', 'published', '2026-08-01')").run();
  const visible = () => db.prepare(`SELECT id FROM newsletters WHERE ${NEWSLETTER_PUBLIC_WHERE_SQL} ORDER BY id`).all().map((r) => r.id).join(',');

  eq(visible(), '1', 'an ordinary sent, published issue is visible');
  db.prepare('UPDATE newsletters SET hidden_from_site = 1 WHERE id = 1').run();
  eq(visible(), '', 'hidden takes it off the archive — status and sent_at are untouched');
  const row = db.prepare('SELECT status, sent_at FROM newsletters WHERE id = 1').get();
  eq(row.status, 'published', 'status is still published — this never unsends anything');
  eq(row.sent_at, '2026-08-01', 'and sent_at is exactly what it always was');
  db.prepare('UPDATE newsletters SET hidden_from_site = 0 WHERE id = 1').run();
  eq(visible(), '1', 'unhiding puts it right back');

  // issueStatus() names it, so the list and the edit screen say the same
  // thing without either one guessing at the other's rule.
  eq(issueStatus({ status: 'published', sent_at: '2026-08-01', hidden_from_site: 1 }).label, 'Sent · off the website',
    'the pill says both facts — it went out, and it is not on the site');
  eq(issueStatus({ status: 'published', sent_at: '2026-08-01', hidden_from_site: 0 }).label, 'Sent',
    'unhidden reads exactly as it always did');
}

// ── a stale form must not silently overwrite a newer save ───────────────────
group('hasConflict — a real report: type a note, save, and it is gone');
{
  // Nothing to compare against yet — a legacy row saved before updated_at
  // existed, or a brand-new issue with no editId at all. Neither is a
  // conflict; refusing every single save the day this ships would be worse
  // than the bug it fixes.
  eq(hasConflict(null, ''), false, 'no row at all — nothing to compare');
  eq(hasConflict({ updated_at: null }, ''), false, 'a legacy row with nothing recorded yet');
  eq(hasConflict({ updated_at: '2026-08-20T10:00:00.000Z' }, ''), false, 'a form with no expected value (a brand-new issue)');
  eq(hasConflict({ updated_at: null }, '2026-08-20T10:00:00.000Z'), false, 'or the other way around');

  // The real case: the form was loaded against one version, and the row has
  // since moved on — somebody else saved in between.
  eq(hasConflict({ updated_at: '2026-08-20T10:05:00.000Z' }, '2026-08-20T10:00:00.000Z'), true,
    'the row changed after this form was loaded');

  // And the case that must NOT fire: this form's own save just landed, and
  // its own subsequent reload compares cleanly against what it just wrote.
  eq(hasConflict({ updated_at: '2026-08-20T10:00:00.000Z' }, '2026-08-20T10:00:00.000Z'), false,
    'the same version — no conflict, this is the ordinary case on every save');
}


// ── special edition footer buttons ──────────────────────────────────────────
group('special edition footer buttons');
{
  // Special editions carry funeral notices; a Give button there is out of place.
  const legacy = quickFooterSettings({ format: 'quick' });
  eq(legacy.give, false, 'a special edition with nothing stored has no Give button');
  eq(legacy.web, false, 'nor a Read-on-website button');
  const on = quickFooterSettings({ format: 'quick', show_give_button: 1, show_website_button: 1 });
  eq(on.give && on.web, true, 'either can be switched on');
  const weeklyLegacy = quickFooterSettings({ format: 'weekly' });
  eq(weeklyLegacy.give && weeklyLegacy.web && weeklyLegacy.calendar, true, 'a weekly issue with nothing stored keeps everything on');
  const weeklyOff = quickFooterSettings({ format: 'weekly', show_give_button: 0, show_website_button: 0, show_calendar_link: 0 });
  eq(weeklyOff.give || weeklyOff.web || weeklyOff.calendar, false, 'a weekly issue can switch all three off');
  const fd = new FormData(); fd.set('wk_show_website_button', '1'); fd.set('show_give_button', '1');
  const wkStored = footerSwitchesFromForm(fd, 'weekly');
  eq(wkStored.show_website_button, 1, 'weekly reads its own wk_ copy of a switch');
  eq(wkStored.show_give_button, 0, 'and ignores the special edition copy');
  eq(wkStored.show_calendar_link, 0, 'an unticked calendar switch is stored off');
  eq(footerSwitchesFromForm(fd, 'quick').show_calendar_link, null, 'a special edition has no calendar link to store');

  const render = (fb) => buildEmailHtml('Funeral notice', '<p>Service details</p>', [], '', '', '2026-11-16', [], '', null, 'quick', '', '', '', '', '', [], [], '', fb);
  const none = render({ web: false, give: false });
  ok(!none.includes('Give online'), 'off: the email has no Give button');
  ok(!none.includes('Read on our website'), 'off: the email has no Read-on-website button');
  const giveOnly = render({ web: false, give: true });
  ok(giveOnly.includes('Give online') && !giveOnly.includes('Read on our website'), 'each switch is independent');
  const both = render({ web: true, give: true });
  ok(both.includes('Give online') && both.includes('Read on our website'), 'on: both buttons appear');
  const wk = buildEmailHtml('Weekly', '<p>Note</p>', [], '', '', '2026-11-16');
  ok(wk.includes('Give online') && wk.includes('Read on our website') && wk.includes('View full calendar'), 'the weekly email is unchanged by default');
  const wkOff = buildEmailHtml('Funeral', '<p>Note</p>', [], '', '', '2026-11-16', [], '', null, 'weekly', '', '', '', '', '', [{ topic: 'Class' }], [], "Pastor's Note", { web: false, give: false, calendar: false });
  ok(!wkOff.includes('Give online') && !wkOff.includes('Read on our website'), 'weekly: footer buttons can be switched off');
  ok(!wkOff.includes('View full calendar'), 'weekly: every calendar link can be switched off');
  ok(!wkOff.includes('Read the full letter'), 'weekly: a short note has no "Read the full letter" link');
  const long = buildEmailHtml('Weekly', '<p>' + 'word '.repeat(150) + '</p>', [], '', '', '2026-11-16');
  ok(long.includes('Read the full letter'), 'weekly: a note that is cut short still links to the full letter');
  ok(!wkOff.includes('class="events-col"'), 'weekly: with nothing in the sidebar, the note runs full width');
}

// ── section order and Word of Life / LASM headlines ─────────────────────────
group('section order and ministry headlines');
{
  eq(normalizeSectionOrder(null), null, 'nothing stored keeps the legacy layout');
  eq(normalizeSectionOrder('classes,news').join(','), 'classes,news,secondary,ministry,tertiary,extras', 'a partial order keeps every section, missing ones appended');
  eq(normalizeSectionOrder('bogus,news,news').join(','), ['news', ...SECTION_ORDER_DEFAULT.filter((k) => k !== 'news')].join(','), 'unknown and repeated keys are dropped');

  const args = (order, wol = '') => ['Weekly', '<p>Note</p>', [], wol, '', '2026-11-16', [], 'SECOND-NOTE', 7, 'weekly', '', '', 'THIRD-NOTE', '', '', [{ topic: 'CLASS-ROW' }], [], "Pastor's Note", undefined, order];
  const html = buildEmailHtml(...args(['classes', 'tertiary', 'secondary']));
  ok(html.indexOf('CLASS-ROW') < html.indexOf('THIRD-NOTE') && html.indexOf('THIRD-NOTE') < html.indexOf('SECOND-NOTE'), 'the email follows the dragged order');
  const legacy = buildEmailHtml(...args(null));
  ok(legacy.indexOf('SECOND-NOTE') < legacy.indexOf('THIRD-NOTE') && legacy.indexOf('THIRD-NOTE') < legacy.indexOf('CLASS-ROW'), 'no stored order keeps the old sequence');

  const item = (h) => `<p><strong>${h}</strong><br>${'Details about this item. '.repeat(12)}</p>`;
  const longWol = item('Fall Portraits') + item('Kindergarten Night') + item('Restaurant Fundraiser &amp; More');
  const digest = buildEmailHtml(...args(null, longWol));
  ok(digest.includes('<li style="margin:0 0 5px;">Fall Portraits</li>'), 'long Word of Life content shows headlines');
  ok(!digest.includes('Details about this item.'), 'and not the full text');
  ok(digest.includes('Restaurant Fundraiser &amp; More</li>'), 'headline entities are not double-escaped');
  ok(digest.includes('https://timothystl.org/news/7') && digest.includes('Read all on our website'), 'with a link to the full issue');
  const sixWol = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'].map((h) => item('Item ' + h)).join('');
  const capped = buildEmailHtml(...args(null, sixWol));
  ok(capped.includes('Item Three</li>') && !capped.includes('Item Four'), 'a busy week shows only the first three headlines');
  ok(capped.includes('+ 3 more · Read all on our website'), 'and says how many more are on the website');
  ok(!digest.includes('more · Read all'), 'three headlines need no "more" count');
  const both = buildEmailHtml('Weekly', '<p>Note</p>', [], '<p>WOL-ITEM</p>', '<p>LASM-ITEM</p>', '2026-11-16');
  ok((both.match(/class="min-box"/g) || []).length === 1 && both.indexOf('WOL-ITEM') < both.indexOf('LASM-ITEM'), 'Word of Life and LASM share one box, one after the other');
  ok(!both.includes('min-col'), 'no side-by-side columns to stack on a phone');
  const short = buildEmailHtml(...args(null, item('Just One').slice(0, 120) + '</p>'));
  ok(short.includes('Just One</strong>'), 'short content prints in full');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

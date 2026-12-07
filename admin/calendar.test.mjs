// The merged church calendar feed. Run: node admin/calendar.test.mjs
//
// What is worth pinning here is not "does it render" — it is the handful of
// rules that are silently wrong rather than visibly broken when they break:
//
//   · an all-day event landing on one day too many, because Google's DTEND is
//     exclusive and every other calendar's is not;
//   · a wall-clock time being turned into an instant somewhere, which would
//     tell a reader outside Central the wrong time for a service;
//   · the de-dupe collapsing the wrong way and losing the start time of an
//     event that is in both Google and News & Events;
//   · an event whose color nobody set being DROPPED rather than shown as
//     uncategorized — a church event missing from the church calendar is the
//     worst failure this feature has.

import assert from 'node:assert/strict';
import {
  CATEGORIES, NEUTRAL_CATEGORY, categoryFor, categoryRecord, categoryForNews,
  addDays, shiftMonth, monthRange, wallClock, plainText, mergedCategories,
  normalizeGoogleEvent, normalizeNewsItem, dedupeEvents, sortEvents,
  buildIcs, foldIcsLine, parseCalendarIds, DEFAULT_CALENDAR_IDS,
  fetchGoogleEvents, buildCalendarFeed, readNewsEvents,
  normalizeClock, clockOnDay, newsEnd, icsEnd, parseFilterList, filterEvents, feedName,
  normalizeGymBooking, BUILDING_IN_USE, BUILDING_ROOM,
  readLocalIntakeEvents, normalizeLocalIntakeEvent, readGoogleRentals,
  CALENDAR_PALETTE,
} from './calendar.js';

let pass = 0;
const test = (name, fn) => {
  try { const r = fn(); if (r && r.then) return r.then(() => { pass++; }, (e) => {
      console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; });
    pass++;
  } catch (e) {
    console.error(`FAIL  ${name}\n      ${e.message}`);
    process.exitCode = 1;
  }
};
const queue = [];
const atest = (name, fn) => queue.push(() => test(name, fn));

// ── the category table ──────────────────────────────────────
test('every Google color the office can pick maps to exactly one category', () => {
  const ids = CATEGORIES.filter((c) => c.colorId).map((c) => c.colorId);
  assert.equal(new Set(ids).size, ids.length, 'two categories claim one Google color');
  // Google offers eleven event colors. Ten are mapped by name in the handoff;
  // Flamingo (4) deliberately is not, and has to land on the neutral category
  // rather than anywhere in particular.
  assert.equal(categoryFor('4'), NEUTRAL_CATEGORY, 'Flamingo falls through to neutral');
  for (const c of CATEGORIES) if (c.colorId) assert.equal(categoryFor(c.colorId), c.key, c.google);
});

test('an event with no color uses a recognizable title, never dropped', () => {
  assert.equal(categoryFor(undefined), NEUTRAL_CATEGORY);
  assert.equal(categoryFor(null), NEUTRAL_CATEGORY);
  assert.equal(categoryFor(''), NEUTRAL_CATEGORY);
  // The overwhelmingly common case: nobody touched the color picker, so the
  // event carries the calendar's default and Google sends no colorId at all.
  const ev = normalizeGoogleEvent({ id: 'x', summary: 'Trustees', start: { dateTime: '2026-08-10T19:00:00-05:00' }, end: { dateTime: '2026-08-10T20:00:00-05:00' } });
  assert.ok(ev, 'a colorless event still becomes an event');
  assert.equal(ev.category, 'meetings');
});

test('every category has a color and a tint, and the neutral one is reachable', () => {
  for (const c of CATEGORIES) {
    assert.match(c.color, /^#[0-9A-F]{6}$/i, `${c.key} color`);
    assert.match(c.tint, /^#[0-9A-F]{6}$/i, `${c.key} tint`);
  }
  assert.equal(categoryRecord('nonsense').key, NEUTRAL_CATEGORY, 'an unknown key resolves rather than throwing');
});

test('a News record can be told outright what it is on the calendar', () => {
  // ⚠ THE GAP THIS CLOSES. The value tag only ever reached three of the
  // calendar's categories, so a post could never be marked as a meeting or a
  // rehearsal — it silently became Special events, whatever it actually was.
  assert.equal(categoryForNews({ calendar_category: 'meetings' }), 'meetings');
  assert.equal(categoryForNews({ calendar_category: 'music', value: 'worship' }), 'music',
    'and what the office said beats what the value tag implies');
  // Blank is the ordinary state — every post written before the field existed
  // has one — and still falls through to the guess.
  assert.equal(categoryForNews({ calendar_category: '', value: 'worship' }), 'worship');
  assert.equal(categoryForNews({ calendar_category: null, value: 'outreach' }), 'ministry');
  // ⚠ A category that no longer exists, or has been retired, must not come
  // back through this door either.
  assert.equal(categoryForNews({ calendar_category: 'nonsense' }), 'special',
    'an unknown category falls through to the guess rather than being honored');
  const retired = mergedCategories([{ key: 'music', active: 0 }]);
  assert.equal(categoryForNews({ calendar_category: 'music' }, retired), 'special',
    'and so does a retired one');
});

test('a News record takes its category from the value it was tagged with', () => {
  assert.equal(categoryForNews({ value: 'worship' }), 'worship');
  assert.equal(categoryForNews({ value: 'education' }), 'learn');
  assert.equal(categoryForNews({ theme: 'Christian Education' }), 'learn');
  assert.equal(categoryForNews({ value: 'outreach' }), 'ministry');
  // Untagged is the ordinary case, and an announced happening with a photo and
  // a sign-up is exactly what Special events means.
  assert.equal(categoryForNews({}), 'special');
  assert.equal(categoryForNews({ value: '' }), 'special');
});

// ── dates ───────────────────────────────────────────────────
test('date arithmetic crosses months, years and a leap day', () => {
  assert.equal(addDays('2026-08-31', 1), '2026-09-01');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
});

test('a month range knows how long the month is', () => {
  assert.deepEqual(monthRange(2026, 2), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(monthRange(2024, 2), { from: '2024-02-01', to: '2024-02-29' });
  assert.deepEqual(monthRange(2026, 12), { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(shiftMonth(2026, 1, -1), [2025, 12]);
  assert.deepEqual(shiftMonth(2026, 12, 1), [2027, 1]);
  assert.deepEqual(shiftMonth(2026, 8, 12), [2027, 8]);
});

// ── the wall clock ──────────────────────────────────────────
test('a time keeps the digits Google sent and loses only the offset', () => {
  // ⚠ THE ASSERTION THAT MATTERS: 08:00 in, 08:00 out. We ask Google for
  // Chicago times, so the digits in front of the offset already ARE the
  // church's wall clock. Anything that "helpfully" converted here would move
  // every service by the reader's own offset.
  assert.equal(wallClock('2026-08-16T08:00:00-05:00'), '2026-08-16T08:00:00');
  assert.equal(wallClock('2026-01-11T10:45:00-06:00'), '2026-01-11T10:45:00', 'and again on the winter side of DST');
  assert.equal(wallClock('2026-08-16T08:00:00Z'), '2026-08-16T08:00:00');
  assert.equal(wallClock(''), null);
  assert.equal(wallClock(undefined), null);
});

test('nothing in a normalized event carries a timezone', () => {
  const ev = normalizeGoogleEvent({
    id: 'a', summary: 'Divine Service', colorId: '9',
    start: { dateTime: '2026-08-16T08:00:00-05:00' }, end: { dateTime: '2026-08-16T09:15:00-05:00' },
  });
  assert.equal(ev.start, '2026-08-16T08:00:00');
  assert.equal(ev.end, '2026-08-16T09:15:00');
  assert.doesNotMatch(ev.start, /Z|[+-]\d\d:\d\d$/, 'no offset survived into the payload');
  assert.equal(ev.category, 'worship');
  assert.equal(ev.allDay, false);
});

// ── the exclusive-end trap ──────────────────────────────────
test("an all-day event's end is made inclusive, because Google's is not", () => {
  // Google reports a ONE-day all-day event as 08-16 → 08-17. Carried through
  // as-is, every all-day event on the site would sit on one day too many —
  // and a "Vacation Bible School, Mon–Fri" would run into Saturday.
  const one = normalizeGoogleEvent({ id: 'a', summary: 'Rally Day', start: { date: '2026-08-16' }, end: { date: '2026-08-17' } });
  assert.equal(one.start, '2026-08-16');
  assert.equal(one.end, '2026-08-16', 'a one-day event ends on the day it starts');
  assert.equal(one.allDay, true);

  const week = normalizeGoogleEvent({ id: 'b', summary: 'VBS', start: { date: '2026-06-08' }, end: { date: '2026-06-13' } });
  assert.equal(week.end, '2026-06-12', 'Mon-Fri stays Mon-Fri');

  // Google occasionally omits the end on an all-day event. A missing end must
  // mean the same one day, not an event with no end at all.
  const noEnd = normalizeGoogleEvent({ id: 'c', summary: 'Holiday', start: { date: '2026-07-04' } });
  assert.equal(noEnd.end, '2026-07-04');
});

test('a cancelled or unusable event produces nothing rather than a blank chip', () => {
  assert.equal(normalizeGoogleEvent({ id: 'a', summary: 'Gone', status: 'cancelled', start: { date: '2026-08-16' } }), null);
  assert.equal(normalizeGoogleEvent(null), null);
  assert.equal(normalizeGoogleEvent({ id: 'a', summary: 'No when' }), null, 'an event with no start is not an event');
  // A summary is optional in Google and routinely missing on a private
  // booking. The slot is real, so it is shown rather than dropped.
  const untitled = normalizeGoogleEvent({ id: 'a', start: { date: '2026-08-16' }, end: { date: '2026-08-17' } });
  assert.equal(untitled.title, 'Untitled event');
});

test('a News record becomes an all-day entry, and one without a date is not an event', () => {
  const ev = normalizeNewsItem({ id: 7, title: 'Trunk or Treat', summary: 'Costumes welcome.', event_date: '2026-10-31', value: 'outreach' });
  assert.equal(ev.start, '2026-10-31');
  assert.equal(ev.end, '2026-10-31');
  assert.equal(ev.allDay, true, 'a News record has no time column, and inventing one would be a lie');
  assert.equal(ev.source, 'news');
  assert.equal(ev.category, 'ministry');
  assert.equal(normalizeNewsItem({ id: 8, title: 'A sermon series', publish_date: '2026-10-01' }), null);
  assert.equal(normalizeNewsItem({ id: 9, title: '', event_date: '2026-10-31' }), null);
});

test('a News body arrives as text, never as markup', () => {
  const ev = normalizeNewsItem({ id: 1, title: 'X', event_date: '2026-08-16',
    summary: '<p>Bring a <b>dish</b> &amp; a friend.</p><p>6pm</p>' });
  assert.equal(ev.description, 'Bring a dish & a friend.\n6pm');
  assert.doesNotMatch(ev.description, /[<>]/, 'no tags survive into the feed');
  assert.equal(plainText('<script>alert(1)</script>Hi'), 'alert(1)Hi', 'a tag is stripped, its text kept');
});

// ── the de-dupe ─────────────────────────────────────────────
const g = (t, start, extra = {}) => ({ id: 'g:' + t + start, title: t, start, end: start, allDay: !start.includes('T'), location: '', description: '', category: 'worship', source: 'gcal', ...extra });
const n = (t, date, extra = {}) => ({ id: 'n:' + t, title: t, start: date, end: date, allDay: true, location: '', description: '', category: 'special', source: 'news', ...extra });

test('the same happening in both places collapses to one entry', () => {
  const out = dedupeEvents([
    g('Rally Day', '2026-08-16T09:30:00'),
    n('Rally  DAY!', '2026-08-16', { description: 'Breakfast at 9.' }),
  ]);
  assert.equal(out.length, 1, 'shown twice it reads as two events');
  // ⚠ THE NEWS RECORD WINS THE WORDS — it has the description, the photo and
  // the sign-up — BUT GOOGLE WINS THE CLOCK. A News record has no time of day,
  // so collapsing to it alone would turn a 9:30 service into a shapeless
  // all-day chip.
  assert.equal(out[0].description, 'Breakfast at 9.', 'the richer copy survives');
  assert.equal(out[0].start, '2026-08-16T09:30:00', 'and so does the time only Google had');
  assert.equal(out[0].allDay, false);
  assert.equal(out[0].source, 'both', 'the chip says it is in both, rather than picking a winner');
});

test('two genuinely different events on one day are both kept', () => {
  const out = dedupeEvents([g('Divine Service', '2026-08-16T08:00:00'), g('Bible Class', '2026-08-16T09:30:00')]);
  assert.equal(out.length, 2);
  // The same title far apart in the day is two services, not one duplicate.
  const two = dedupeEvents([g('Divine Service', '2026-08-16T08:00:00'), n('Divine Service', '2026-08-16')]);
  assert.equal(two.length, 1, 'an all-day News record beside a timed one is the same happening');
  const apart = dedupeEvents([
    g('Divine Service', '2026-08-16T08:00:00'),
    { ...g('Divine Service', '2026-08-16T10:45:00'), source: 'news' },
  ]);
  assert.equal(apart.length, 2, '8:00 and 10:45 are two services, and 2h45m is well past the 30-minute window');
});

test('two entries from the same source are never merged into each other', () => {
  // Google itself legitimately holds the same title twice — a room booked back
  // to back. Collapsing those would delete a real booking.
  const out = dedupeEvents([g('Gym Rental', '2026-08-16T18:00:00'), g('Gym Rental', '2026-08-16T18:20:00')]);
  assert.equal(out.length, 2);
});

test('events sort by start, with the all-day entry leading its day', () => {
  const out = sortEvents([
    g('Evening', '2026-08-16T18:00:00'), n('All day thing', '2026-08-16'), g('Morning', '2026-08-16T08:00:00'),
  ]);
  assert.deepEqual(out.map((e) => e.title), ['All day thing', 'Morning', 'Evening']);
});

// ── the .ics feed ───────────────────────────────────────────
test('the subscribe feed is a calendar a reader would accept', () => {
  const ics = buildIcs([
    { id: 'a', start: '2026-08-16T08:00:00', end: '2026-08-16T09:15:00', allDay: false, title: 'Divine Service', location: 'Sanctuary', description: '', category: 'worship' },
    { id: 'b', start: '2026-06-08', end: '2026-06-12', allDay: true, title: 'VBS', location: '', description: '', category: 'youth' },
  ]);
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /\r\nEND:VCALENDAR\r\n$/);
  assert.match(ics, /VERSION:2\.0/);
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 2);
  assert.equal(ics.split('\n').every((l) => l === '' || l.endsWith('\r')), true, 'every line is CRLF-terminated');
  // A timed event carries the church's zone by name, so a subscriber in another
  // timezone sees 8:00 Central rather than 8:00 their own.
  assert.match(ics, /DTSTART;TZID=America\/Chicago:20260816T080000/);
  assert.match(ics, /DTEND;TZID=America\/Chicago:20260816T091500/);
  // ⚠ AND THE EXCLUSIVE END COMES BACK for an all-day event, because that is
  // what DTEND means in the format. Mon-Fri is DTEND Saturday.
  assert.match(ics, /DTSTART;VALUE=DATE:20260608/);
  assert.match(ics, /DTEND;VALUE=DATE:20260613/);
  assert.match(ics, /DTSTAMP:\d{8}T\d{6}Z/, 'a feed with no DTSTAMP is one some readers refuse');
});

test('a comma, a semicolon and a newline in a title cannot break the feed', () => {
  const ics = buildIcs([{ id: 'a', start: '2026-08-16', end: '2026-08-16', allDay: true, title: 'Bread, wine; and a note', description: 'Line one\nLine two', category: 'other' }]);
  assert.match(ics, /SUMMARY:Bread\\, wine\; and a note/);
  assert.match(ics, /Line one\\nLine two/);
  assert.doesNotMatch(ics, /DESCRIPTION:Line one\r\nLine two/, 'a raw newline would end the property');
});

test('a long line is folded on octets, not characters', () => {
  const long = 'DESCRIPTION:' + 'x'.repeat(300);
  const folded = foldIcsLine(long);
  for (const seg of folded.split('\r\n')) {
    assert.ok(new TextEncoder().encode(seg).length <= 75, 'RFC 5545 caps a line at 75 octets');
  }
  assert.equal(folded.split('\r\n').slice(1).every((s) => s.startsWith(' ')), true, 'a continuation begins with a space');
  assert.equal(folded.replace(/\r\n /g, ''), long, 'unfolding gives back exactly what went in');
  // ⚠ The case a character-counting folder gets wrong: a multi-byte character
  // split down the middle is a corrupt file, not a long line.
  const wide = 'SUMMARY:' + '\u00e9'.repeat(80);
  const wf = foldIcsLine(wide);
  assert.equal(wf.replace(/\r\n /g, ''), wide, 'accented text round-trips through the fold');
  for (const seg of wf.split('\r\n')) assert.ok(new TextEncoder().encode(seg).length <= 75);
});

// ── which calendars ─────────────────────────────────────────
test('an unset calendar list falls back to the two the old embed used', () => {
  assert.deepEqual(parseCalendarIds(''), DEFAULT_CALENDAR_IDS);
  assert.deepEqual(parseCalendarIds(null), DEFAULT_CALENDAR_IDS);
  assert.deepEqual(parseCalendarIds('  '), DEFAULT_CALENDAR_IDS);
  assert.deepEqual(parseCalendarIds('a@b.com, c@d.com'), ['a@b.com', 'c@d.com']);
  assert.deepEqual(parseCalendarIds('a@b.com\nc@d.com'), ['a@b.com', 'c@d.com']);
});

// ── reading Google ──────────────────────────────────────────
const fakeDb = (rows) => ({
  prepare: () => ({ bind: () => ({ all: async () => ({ results: rows }) }) }),
});

atest('with no credentials at all the feed still carries the News records', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('should not be called'); };
  try {
    const out = await fetchGoogleEvents({}, { ids: ['a@b'], from: '2026-08-01', to: '2026-08-31' });
    assert.deepEqual(out.events, []);
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'unconfigured', 'the page needs to know WHY, so it can say so');
  } finally { globalThis.fetch = realFetch; }
});

atest('singleEvents is asked for, or every Sunday but the first disappears', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (u) => { seen.push(String(u)); return { ok: true, json: async () => ({ items: [] }) }; };
  try {
    await fetchGoogleEvents({ GCAL_API_KEY: 'k' }, { ids: ['a@b'], from: '2026-08-01', to: '2026-08-31' });
    assert.equal(seen.length, 1);
    // ⚠ Without this, a weekly service comes back as ONE event carrying an
    // RRULE and the grid shows it once a month.
    assert.match(seen[0], /singleEvents=true/);
    assert.match(seen[0], /timeZone=America%2FChicago/, 'so the digits we keep are church time');
    assert.match(seen[0], /key=k/);
    // The window is padded so a multi-day event that began before the month
    // still reaches the grid's leading days.
    assert.match(seen[0], /timeMin=2026-07-31/);
    assert.match(seen[0], /timeMax=2026-09-02/);
  } finally { globalThis.fetch = realFetch; }
});

atest('the service account is preferred, and a plain API key still works alone', async () => {
  const realFetch = globalThis.fetch;
  let auth = null, url = '';
  globalThis.fetch = async (u, init) => {
    url = String(u); auth = init && init.headers && init.headers.Authorization;
    return { ok: true, json: async () => ({ items: [] }) };
  };
  try {
    await fetchGoogleEvents({ GCAL_API_KEY: 'k' }, { ids: ['a@b'], from: '2026-08-01', to: '2026-08-31',
      getToken: async () => 'TOKEN' });
    assert.equal(auth, 'Bearer TOKEN');
    assert.doesNotMatch(url, /key=k/, 'a bearer token and a key in the query is a request Google refuses');
  } finally { globalThis.fetch = realFetch; }
});

atest('one calendar failing never discards the one that answered', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => String(u).includes('good')
    ? { ok: true, json: async () => ({ items: [{ id: '1', summary: 'Service', colorId: '9', start: { dateTime: '2026-08-16T08:00:00-05:00' }, end: { dateTime: '2026-08-16T09:00:00-05:00' } }] }) }
    : { ok: false, status: 404 };
  try {
    const out = await fetchGoogleEvents({ GCAL_API_KEY: 'k' }, { ids: ['good@b', 'bad@b'], from: '2026-08-01', to: '2026-08-31' });
    assert.equal(out.events.length, 1, 'what did answer is kept');
    assert.equal(out.ok, false, 'and the page is still told a calendar is missing');
  } finally { globalThis.fetch = realFetch; }
});

atest('the feed merges both sources and trims to the month', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items: [
    { id: '1', summary: 'Divine Service', colorId: '9', start: { dateTime: '2026-08-16T08:00:00-05:00' }, end: { dateTime: '2026-08-16T09:00:00-05:00' } },
    { id: '2', summary: 'Last month', start: { date: '2026-07-30' }, end: { date: '2026-07-31' } },
  ] }) });
  try {
    const feed = await buildCalendarFeed({ DB: fakeDb([
      { id: 5, title: 'Trunk or Treat', summary: 'Costumes.', event_date: '2026-08-20', value: 'outreach' },
    ]) }, { from: '2026-08-01', to: '2026-08-31', calendarIds: ['a@b'], getToken: async () => 'T' });
    assert.deepEqual(feed.events.map((e) => e.title), ['Divine Service', 'Trunk or Treat']);
    assert.equal(feed.sources.google, true);
    assert.equal(feed.sources.news, true);
    assert.ok(feed.categories.length, 'the palette rides along, so the page never hardcodes it');
    // The July event was inside the padded fetch window and outside the month.
    assert.equal(feed.events.some((e) => e.title === 'Last month'), false);
  } finally { globalThis.fetch = realFetch; }
});

atest('a database that will not answer costs the News half, not the whole feed', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items: [
    { id: '1', summary: 'Divine Service', colorId: '9', start: { dateTime: '2026-08-16T08:00:00-05:00' }, end: { dateTime: '2026-08-16T09:00:00-05:00' } },
  ] }) });
  const brokenDb = { prepare: () => { throw new Error('no table'); } };
  try {
    assert.deepEqual(await readNewsEvents({ DB: brokenDb }, '2026-08-01', '2026-08-31'), []);
    assert.deepEqual(await readLocalIntakeEvents({ DB: brokenDb }, '2026-08-01', '2026-08-31'), []);
    const feed = await buildCalendarFeed({ DB: brokenDb }, { from: '2026-08-01', to: '2026-08-31', calendarIds: ['a@b'], getToken: async () => 'T' });
    assert.equal(feed.events.length, 1, 'the Google half still renders');
  } finally { globalThis.fetch = realFetch; }
});


atest('a rental typed into the Google Rentals calendar reaches the feed, without the renter', async () => {
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(decodeURIComponent(String(url)));
    const rentals = String(url).includes('rentals%40g');
    return { ok: true, json: async () => ({ items: rentals ? [
      { id: 'r1', summary: 'Jaxxon', description: 'call 555-0100', start: { dateTime: '2026-12-06T18:00:00-06:00' }, end: { dateTime: '2026-12-06T20:00:00-06:00' } },
      { id: 'r2', summary: 'Gym Rental — Lions', start: { dateTime: '2026-12-08T17:00:00-06:00' }, end: { dateTime: '2026-12-08T19:00:00-06:00' } },
    ] : [] }) };
  };
  const db = { prepare: (sql) => ({
    first: async () => (/gcal_calendar_id/.test(sql) ? { value: 'rentals@g' } : null),
    bind: () => ({ all: async () => ({ results: [] }) }),
    all: async () => ({ results: [] }),
  }) };
  try {
    const feed = await buildCalendarFeed({ DB: db }, { from: '2026-12-01', to: '2026-12-31', calendarIds: ['a@b'], getToken: async () => 'T' });
    assert.ok(asked.some((u) => u.includes('rentals@g')), 'the rentals calendar is read');
    const rented = feed.events.filter((e) => e.category === 'facility');
    assert.equal(rented.length, 1, 'the pushed booking is still left to the booking table');
    assert.equal(rented[0].title, BUILDING_IN_USE);
    assert.equal(rented[0].start, '2026-12-06T18:00:00');
    assert.equal(rented[0].end, '2026-12-06T20:00:00');
    assert.equal(JSON.stringify(feed).includes('Jaxxon'), false, 'the renter is never named');
    assert.equal(JSON.stringify(feed).includes('555'), false);
    assert.equal(feed.sources.google, true, 'the rentals calendar does not count against the public ones');
    // Already a public calendar: not read twice.
    asked.length = 0;
    assert.deepEqual(await readGoogleRentals({ DB: db }, { from: '2026-12-01', to: '2026-12-31', getToken: async () => 'T', calendarIds: ['rentals@g'] }), []);
    assert.equal(asked.length, 0);
  } finally { globalThis.fetch = realFetch; }
});

// ── A NEWS POST WITH A TIME ─────────────────────────────────────────────────
// The column that ended the retyping. Before it, a News & Events record could
// say WHICH DAY and nothing more — so a 7:00 pm meeting had to be typed into
// the newsletter by hand and into Google by hand.
//
// Everything here is a case that is silently wrong rather than visibly broken:
// a blank time read as midnight, a derived end pushing an event onto tomorrow,
// or a stored time the month refuses to show.

test('a time makes a news post a timed event, as a bare wall clock', () => {
  const cats = mergedCategories([]);
  const ev = normalizeNewsItem({ id: 7, title: 'Council', event_date: '2026-09-01', event_time: '19:00' }, cats);
  assert.equal(ev.allDay, false);
  assert.equal(ev.start, '2026-09-01T19:00:00');
  // The property the whole file is built around: no Z, no offset, ever.
  assert.ok(!/[Zz]|[+-]\d{2}:\d{2}$/.test(ev.start), 'a start must carry no timezone');
});

test('a BLANK time is all day, not midnight', () => {
  const cats = mergedCategories([]);
  for (const t of [undefined, null, '', '   ']) {
    const ev = normalizeNewsItem({ id: 1, title: 'Fair', event_date: '2026-09-01', event_time: t }, cats);
    assert.equal(ev.allDay, true, `blank time ${JSON.stringify(t)} must stay all day`);
    assert.equal(ev.start, '2026-09-01');
  }
});

test('a time that is not a time is no time, never a guess', () => {
  const cats = mergedCategories([]);
  for (const t of ['25:00', '7pm', '19:60', 'noon', '1900']) {
    const ev = normalizeNewsItem({ id: 1, title: 'X', event_date: '2026-09-01', event_time: t }, cats);
    assert.equal(ev.allDay, true, `${t} must not become a start time`);
  }
});

test('an unstated end stays unstated on the event, and is derived only for .ics', () => {
  const cats = mergedCategories([]);
  const stated = normalizeNewsItem({ id: 1, title: 'X', event_date: '2026-09-01', event_time: '09:00', event_end_time: '11:30' }, cats);
  assert.equal(stated.end, '2026-09-01T11:30:00');

  // ⚠ THE PAGE PRINTS A TIME RANGE WHEREVER IT HAS ROOM, so an end nobody
  // typed must not look like one they did: "7:00 – 8:00 pm" on a meeting whose
  // length nobody knows is a claim the record does not make.
  const derived = normalizeNewsItem({ id: 2, title: 'Y', event_date: '2026-09-01', event_time: '09:00' }, cats);
  assert.equal(derived.end, derived.start, 'an unstated end equals the start');

  // An end BEFORE the start is a typo, not an overnight event.
  const backwards = normalizeNewsItem({ id: 3, title: 'Z', event_date: '2026-09-01', event_time: '09:00', event_end_time: '08:00' }, cats);
  assert.equal(backwards.end, backwards.start);

  // ⚠ AND .ics STILL GETS A NUMBER, because DTEND equal to DTSTART is a
  // zero-length event a calendar app draws as a hairline.
  assert.equal(icsEnd(derived), '2026-09-01T10:00:00');
  assert.equal(icsEnd(stated), '2026-09-01T11:30:00', 'a stated end is not overwritten');
});

test('a derived end never spills onto the next day', () => {
  const cats = mergedCategories([]);
  // ⚠ The one that would be invisible: tlcCalDates() walks start date → end
  // date inclusive, so a naive +1 hour here draws an 11:30 pm event on
  // tomorrow's grid as well, finished before anybody woke up.
  //
  // ⚠ ASSERTING THE DATE ALONE IS VACUOUS AND THE FIRST VERSION OF THIS DID
  // EXACTLY THAT. Removing the clamp produces `2026-09-01T24:30:00` — the same
  // DATE, an hour that does not exist, and lexically still >= the start. So
  // the clock itself is what has to be read: 24:30 reaches the .ics as
  // `20260901T243000`, which is a malformed instant a calendar app either
  // drops or silently shifts.
  for (const t of ['23:00', '23:30', '23:59']) {
    const ev = normalizeNewsItem({ id: 1, title: 'Late', event_date: '2026-09-01', event_time: t }, cats);
    const end = icsEnd(ev);
    assert.equal(end.slice(0, 10), '2026-09-01', `${t} must end on its own day`);
    assert.match(end, /T([01]\d|2[0-3]):[0-5]\d:00$/, `${t} produced an impossible end: ${end}`);
    assert.ok(end >= ev.start, `${t} must not end before it starts`);
  }
});

test('a location rides through, and a missing one is empty rather than absent', () => {
  const cats = mergedCategories([]);
  assert.equal(normalizeNewsItem({ id: 1, title: 'X', event_date: '2026-09-01', event_location: ' Fellowship Hall ' }, cats).location, 'Fellowship Hall');
  assert.equal(normalizeNewsItem({ id: 2, title: 'Y', event_date: '2026-09-01' }, cats).location, '');
});

test('normalizeClock is the one answer the save path and the renderer share', () => {
  assert.equal(normalizeClock('19:00'), '19:00');
  assert.equal(normalizeClock('09:05'), '09:05');
  assert.equal(normalizeClock('19:00:00'), '19:00');  // a seconds-carrying value still reads
  assert.equal(normalizeClock('24:00'), null);
  assert.equal(normalizeClock(''), null);
  assert.equal(normalizeClock(null), null);
  // If these two disagreed, a time could be STORED that the month then refuses
  // to show — the form would come back looking saved and the calendar would
  // say all day.
  assert.equal(clockOnDay('2026-09-01', '19:00'), '2026-09-01T19:00:00');
  assert.equal(clockOnDay('2026-09-01', '24:00'), null);
});

test('a timed news record now wins the clock in the de-dupe, not just the words', () => {
  const cats = mergedCategories([]);
  const news = normalizeNewsItem({ id: 5, title: 'Rally Day', event_date: '2026-09-13', event_time: '08:00', summary: 'Bring a dish' }, cats);
  const g = normalizeGoogleEvent({ id: 'g1', summary: 'Rally Day', start: { dateTime: '2026-09-13T08:00:00-05:00' }, end: { dateTime: '2026-09-13T09:00:00-05:00' } }, cats);
  const [ev] = dedupeEvents([g, news]);
  assert.equal(ev.description, 'Bring a dish', 'the News record still wins the words');
  assert.equal(ev.allDay, false);
  assert.equal(ev.start.slice(11, 16), '08:00');
  assert.equal(ev.source, 'both');
});

test('a timed news event writes a real DTSTART, not a DATE', () => {
  const cats = mergedCategories([]);
  const ics = buildIcs([normalizeNewsItem({ id: 1, title: 'Council', event_date: '2026-09-01', event_time: '19:00' }, cats)], { cats });
  assert.ok(ics.includes('DTSTART;TZID=America/Chicago:20260901T190000'), ics);
  assert.ok(ics.includes('DTEND;TZID=America/Chicago:20260901T200000'), ics);
  assert.ok(!ics.includes('DTSTART;VALUE=DATE'), 'a timed event must not be written as an all-day one');
});


test('a run of days is one entry spanning them, not one per day', () => {
  const cats = mergedCategories([]);
  const ev = normalizeNewsItem({ id: 1, title: 'Spring break', event_date: '2027-03-15', event_end_date: '2027-03-19' }, cats);
  assert.equal(ev.allDay, true);
  assert.equal(ev.start, '2027-03-15');
  assert.equal(ev.end, '2027-03-19');
});

test('an end date before the start is ignored, never honored', () => {
  const cats = mergedCategories([]);
  // ⚠ Drawing it would take the event off the month entirely — a church event
  // silently missing from the church calendar is the worst failure this has.
  for (const bad of ['2027-03-01', 'soon', '', null]) {
    const ev = normalizeNewsItem({ id: 1, title: 'X', event_date: '2027-03-15', event_end_date: bad }, cats);
    assert.equal(ev.end, '2027-03-15', `${JSON.stringify(bad)} must not move the end`);
  }
});

test('a run of days with a start time finishes at the end of its LAST day', () => {
  const cats = mergedCategories([]);
  const ev = normalizeNewsItem({ id: 1, title: 'Camp', event_date: '2026-10-07', event_end_date: '2026-10-09', event_time: '09:00' }, cats);
  assert.equal(ev.start, '2026-10-07T09:00:00');
  // Not an hour after it began on the first day, which is what the same-day
  // rule would have produced.
  assert.equal(ev.end, '2026-10-09T23:59:00');
});

test('a multi-day all-day entry writes an exclusive DTEND, as the format means', () => {
  const cats = mergedCategories([]);
  const ics = buildIcs([normalizeNewsItem({ id: 1, title: 'Spring break', event_date: '2027-03-15', event_end_date: '2027-03-19' }, cats)], { cats });
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20270315'), ics);
  assert.ok(ics.includes('DTEND;VALUE=DATE:20270320'), 'DTEND is the day AFTER the last day');
});


// ── SUBSCRIBING TO PART OF IT ───────────────────────────────────────────────
// A subscription is not a page: somebody is deciding what appears in their own
// calendar every day for years, and a hundred school dates crowding it out is
// what stops people subscribing at all.

test('an absent filter means everything, and an empty one does too', () => {
  const evs = [{ category: 'worship', source: 'gcal' }, { category: 'wol', source: 'news' }];
  assert.equal(filterEvents(evs, {}).length, 2);
  assert.equal(filterEvents(evs, { cats: [], sources: [] }).length, 2);
  assert.equal(filterEvents(evs).length, 2);
});

test('a category filter keeps only that category', () => {
  const evs = [{ category: 'worship', source: 'gcal' }, { category: 'wol', source: 'news' }, { category: 'facility', source: 'building' }];
  assert.deepEqual(filterEvents(evs, { cats: ['worship', 'facility'] }).map((e) => e.category), ['worship', 'facility']);
});

test('`both` answers to either source it came from, never falling out of each', () => {
  // The same rule the page's own source pills follow. An event in Google AND
  // in News & Events is one happening, not a third source.
  const evs = [{ category: 'x', source: 'both' }];
  assert.equal(filterEvents(evs, { sources: ['news'] }).length, 1);
  assert.equal(filterEvents(evs, { sources: ['gcal'] }).length, 1);
  assert.equal(filterEvents(evs, { sources: ['building'] }).length, 0);
});

test('an unrecognized category is dropped, not treated as one nothing matches', () => {
  // ⚠ Otherwise a renamed category silently empties somebody's subscription,
  // with nothing to see from inside a calendar app.
  const evs = [{ category: 'worship', source: 'gcal' }];
  assert.equal(filterEvents(evs, { cats: ['worship', 'a-category-that-went-away'] }).length, 1);
});

test('the filter list reads a comma or a space, and ignores the rest', () => {
  assert.deepEqual(parseFilterList('worship,music'), ['worship', 'music']);
  assert.deepEqual(parseFilterList(' Worship , MUSIC '), ['worship', 'music']);
  assert.deepEqual(parseFilterList(''), []);
  assert.deepEqual(parseFilterList(null), []);
});

test('a filtered feed says what is in it, so two of them are told apart', () => {
  const cats = mergedCategories([]);
  assert.equal(feedName([], cats), 'Timothy Lutheran Church');
  assert.equal(feedName(['worship'], cats), 'Timothy Lutheran Church — Worship');
  assert.ok(feedName(['worship', 'music', 'meetings', 'youth'], cats).endsWith('+1'),
    'a long list is trimmed rather than filling the sidebar');
});


test('a gym rental names the room and its block of time, and never the renter', () => {
  const ev = normalizeGymBooking({ id: 9, booking_date: '2026-09-01', start_time: '13:00', end_time: '15:00' });
  assert.equal(ev.title, 'Gym rented');
  assert.equal(ev.location, 'Gym');
  assert.equal(ev.start, '2026-09-01T13:00:00');
  assert.equal(ev.end, '2026-09-01T15:00:00', 'the whole block, so "is the gym free at two" can be answered');
  // ⚠ The privacy rule has not moved: gym_groups is not joined and notes are
  // not read, so there is nothing in the row a renter typed.
  assert.equal(ev.description, '');
  const text = JSON.stringify(ev).toLowerCase();
  for (const leak of ['group', 'contact', 'note', 'email', 'phone']) {
    assert.ok(!text.includes(leak), `a booking must carry no ${leak}`);
  }
});


// ── A LOCAL INTAKE EVENT REACHES THE CALENDAR TOO ───────────────────────────
// Same shape and same rules as normalizeNewsItem — a run of days as one entry,
// a blank time genuinely all day, an unstated end left equal to the start.

test('a local intake event reaches the calendar with the room as its location', () => {
  const cats = mergedCategories([]);
  const ev = normalizeLocalIntakeEvent({ id: 4, event_type: 'rental', local_title: 'Wedding — Bauer / Klein',
    local_event_date: '2026-09-05', local_event_time: '14:00', room: 'Sanctuary' }, cats);
  assert.equal(ev.title, 'Wedding — Bauer / Klein');
  assert.equal(ev.location, 'Sanctuary');
  assert.equal(ev.allDay, false);
  assert.equal(ev.start, '2026-09-05T14:00:00');
  assert.equal(ev.source, 'local');
});

test('a local event with no time is genuinely all day, not midnight', () => {
  const cats = mergedCategories([]);
  const ev = normalizeLocalIntakeEvent({ id: 5, event_type: 'rental', local_title: 'Rummage sale', local_event_date: '2026-09-06' }, cats);
  assert.equal(ev.allDay, true);
  assert.equal(ev.start, '2026-09-06');
});

test('a local event with no title is dropped, the same as a News post with no title', () => {
  const cats = mergedCategories([]);
  assert.equal(normalizeLocalIntakeEvent({ id: 6, local_event_date: '2026-09-06', local_title: '' }, cats), null);
  assert.equal(normalizeLocalIntakeEvent(null, cats), null);
});

test('an intake TYPE maps onto a calendar category, one way, never stored', () => {
  const cats = mergedCategories([]);
  const worship = normalizeLocalIntakeEvent({ id: 1, event_type: 'worship', local_title: 'X', local_event_date: '2026-09-01' }, cats);
  const education = normalizeLocalIntakeEvent({ id: 2, event_type: 'education', local_title: 'X', local_event_date: '2026-09-01' }, cats);
  const rental = normalizeLocalIntakeEvent({ id: 3, event_type: 'rental', local_title: 'X', local_event_date: '2026-09-01' }, cats);
  const news = normalizeLocalIntakeEvent({ id: 4, event_type: 'news', local_title: 'X', local_event_date: '2026-09-01' }, cats);
  assert.equal(worship.category, 'worship');
  assert.equal(education.category, 'learn');
  assert.equal(rental.category, 'facility');
  assert.equal(news.category, 'special');
  // An unclassified local event (nobody has picked a type in Intake yet)
  // still renders — falling to a real category rather than crashing on an
  // undefined lookup, the same "never dropped for having no color" rule
  // every other uncategorized event on this calendar already follows.
  const unclassified = normalizeLocalIntakeEvent({ id: 5, event_type: null, local_title: 'X', local_event_date: '2026-09-01' }, cats);
  assert.ok(typeof unclassified.category === 'string' && unclassified.category.length > 0);
});

test('a local event joins the merged feed and files under its own source', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items: [] }) });
  const db = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [
    { id: 9, event_type: 'rental', local_title: 'Wedding — Bauer / Klein', local_event_date: '2026-09-05', local_event_time: '14:00', room: 'Sanctuary' },
  ] }) }) }) };
  try {
    const feed = await buildCalendarFeed({ DB: db }, { from: '2026-09-01', to: '2026-09-30', calendarIds: ['a@b'], getToken: async () => null });
    const ev = feed.events.find((e) => e.title === 'Wedding — Bauer / Klein');
    assert.ok(ev, 'the local event is in the merged feed');
    assert.equal(ev.source, 'local');
  } finally { globalThis.fetch = realFetch; }
});

// ── COLOR MATHS ──────────────────────────────────────────────────────────
// The comment above CALENDAR_PALETTE in calendar.js has claimed since it was
// written that "admin/calendar.test.mjs measures the contrast of every one
// of them" — and until 2026-08-20 that was not true. Nothing here ever
// imported CALENDAR_PALETTE at all, so seven of the twelve pairs shipped
// below WCAG AA's 4.5:1 with nothing to catch it. This group is what makes
// the comment true. Same shape as admin/values.test.mjs's own color-relationship
// tests, for the same reason: a palette is a promise about every pair in it,
// and the only place that promise can be checked is a test that reads the
// whole array, not the file that defines one entry at a time.
const chan = (hex, i) => parseInt(hex.slice(i, i + 2), 16);
const rgb = (hex) => [1, 3, 5].map((i) => chan(hex, i));
const luminance = (hex) =>
  rgb(hex)
    .map((c) => c / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((acc, c, i) => acc + [0.2126, 0.7152, 0.0722][i] * c, 0);
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('every calendar palette pair clears 4.5:1 against its own tint', () => {
  for (const p of CALENDAR_PALETTE) {
    const r = contrast(p.color, p.tint);
    assert.ok(r >= 4.5, `${p.name} (${p.color} on ${p.tint}) is only ${r.toFixed(2)}:1`);
  }
});

test('and against white, which is what the printed sheet and a plain page use', () => {
  for (const p of CALENDAR_PALETTE) {
    const r = contrast(p.color, '#FFFFFF');
    assert.ok(r >= 4.5, `${p.name} (${p.color} on white) is only ${r.toFixed(2)}:1`);
  }
});

// ⚠ DEFAULT_CATEGORIES IS A SEPARATE COPY OF THESE SAME COLORS, not derived
// from CALENDAR_PALETTE — it is what a fresh install seeds and what the site
// falls back to if calendar_categories cannot be read at all (see the note
// above it). A fix landing in the palette and not here would still ship the
// old, failing color on day one or during an outage.
test('DEFAULT_CATEGORIES carries the same fix, not just CALENDAR_PALETTE', () => {
  for (const c of CATEGORIES) {
    const r = contrast(c.color, c.tint);
    assert.ok(r >= 4.5, `${c.name} (${c.color} on ${c.tint}) is only ${r.toFixed(2)}:1`);
  }
});

// The three that collapsed into one indistinguishable dark gold-brown when
// simply darkened in place (see the note above CALENDAR_PALETTE) have to
// still read as three different hues once they are dark enough to pass —
// clearing the contrast bar by converging on each other would trade one
// legibility bug for a "which one was this again" bug.
test('amber, sand and gold stay visually distinct once darkened for contrast', () => {
  const hue = (hex) => {
    const [r, g, b] = rgb(hex).map((c) => c / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (d === 0) return 0;
    let h;
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    return h < 0 ? h + 360 : h;
  };
  const amber = hue(CALENDAR_PALETTE.find((p) => p.key === 'amber').color);
  const sand = hue(CALENDAR_PALETTE.find((p) => p.key === 'sand').color);
  const gold = hue(CALENDAR_PALETTE.find((p) => p.key === 'gold').color);
  const gap = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  assert.ok(gap(amber, sand) >= 10, `amber and sand are only ${gap(amber, sand).toFixed(0)}° apart`);
  assert.ok(gap(sand, gold) >= 10, `sand and gold are only ${gap(sand, gold).toFixed(0)}° apart`);
  assert.ok(gap(amber, gold) >= 10, `amber and gold are only ${gap(amber, gold).toFixed(0)}° apart`);
});

// The other collapse: 'stone' (facility) and 'gray' (other, the neutral
// fallback) were both a near-identical warm taupe. 'gray' is a true neutral
// now (zero saturation) specifically so it cannot converge on 'stone' again
// however dark either one is pushed for contrast.
test('gray (the neutral fallback) has no hue at all, so it cannot converge on stone again', () => {
  const gray = CALENDAR_PALETTE.find((p) => p.key === 'gray').color;
  const [r, g, b] = rgb(gray);
  assert.equal(r, g, 'gray must be a true neutral — R, G and B equal');
  assert.equal(g, b, 'gray must be a true neutral — R, G and B equal');
});

await queue.reduce((p, f) => p.then(f), Promise.resolve());
console.log(`calendar.test.mjs: ${pass} passed`);

 test('legacy event categories recognize common church events and respect explicit choices', () => {
  const cases = [['Worship','worship'],['Christian Education','learn'],['Bible Class','learn'],["Children’s Choir",'music'],['Handbells','music'],['Sing a long','music'],['Council Meeting','meetings'],['Food Pantry','ministry'],['LWML','ministry'],['No school — LESA teacher in-service','wol'],['MDO no school','mdo'],['Something unfamiliar','other']];
  for(const [title,key] of cases){
   const event={summary:title,start:{date:'2026-09-24'},end:{date:'2026-09-25'}};
   assert.equal(normalizeGoogleEvent(event).category,key,title);
   assert.equal(normalizeGoogleEvent({...event,colorId:'9'}).category,'worship','explicit color wins');
  }
  assert.equal(categoryForNews({title:'No school'}),'wol');
  assert.equal(categoryForNews({title:'No school',calendar_category:'mdo'}),'mdo');
  const retired=mergedCategories([{key:'music',active:0}]);
  assert.equal(normalizeGoogleEvent({summary:'Choir',start:{date:'2026-09-24'}},'gcal',retired).category,'other');
 });

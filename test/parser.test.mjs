import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ZONE, MINUTE, HOUR,
  decodeEntities, htmlToText, parseRssFeed, parseApiList, mergeItems,
  parseClocks, parseRelativeDay, parseScheduleTiming, parseDuration,
  classifyTweet, analyzeTweets, summarize, inheritDayClock,
} from '../lib/parser.mjs';

const fixture = readFileSync(fileURLToPath(new URL('./fixtures/feed_sample.xml', import.meta.url)), 'utf8');
const NOW = Date.parse('2026-12-28T07:45:00Z');
const byId = items => new Map(items.map(item => [item.id, item]));

const clean = { hasPending: false, hasActive: false };
const withPending = { hasPending: true, hasActive: false };
const withActive = { hasPending: false, hasActive: true };

test('entities and HTML become plain text without quoted tweets', () => {
  assert.equal(decodeEntities('A &amp; B &#8212; &#x1F642; &lt;ok&gt;'), 'A & B — 🙂 <ok>');
  assert.equal(htmlToText('<p>First &amp; second</p><p>Third<br/>fourth</p><p><a href="https://pic.x.com/x">Media</a></p>'), 'First & second\nThird\nfourth');
  const html = '<p>Happy reset day. Reset landed.</p><blockquote><p>Reset lands by 8pm PST today.</p><a href="https://x.com/other/status/1">Other</a></blockquote>';
  const text = htmlToText(html);
  assert.equal(text, 'Happy reset day. Reset landed.');
  assert.doesNotMatch(text, /8pm PST/);
});

test('RSS parsing keeps only @thsottiaux statuses and uses description body', () => {
  const items = parseRssFeed(fixture);
  assert.equal(items.length, 20);
  assert.ok(items.every(item => item.source === 'rss' && item.url.startsWith('https://x.com/thsottiaux/status/')));
  assert.equal(items.some(item => item.id === '9900000000000000001'), false);
  const map = byId(items);
  assert.equal(map.get('2131602423676641488').text, 'Happy GPT-6.3 Astra day. Reset landed.');
  assert.match(map.get('2136995950824673692').text, /^Plus reset got a bit stuck, but done now\. Tomorrow there is another one/);
  const quoted = map.get('2136995950824673692');
  assert.match(quoted.rss.rawXml, /<description><!\[CDATA\[<p>Plus reset got/);
  assert.match(quoted.rss.rawXml, /<blockquote><a href="https:\/\/x\.com\/thsottiaux\/status\/2136950463580999714">It is time<\/a><\/blockquote>/);
  assert.match(quoted.rss.descriptionHtml, /<blockquote>/);
  assert.equal(quoted.rss.link, quoted.url);
  assert.equal(quoted.rss.guid, quoted.url);
  assert.equal(quoted.rss.pubDate, 'Sun, 27 Dec 2026 01:21:52 GMT');
  const video = map.get('2131602423676641488');
  assert.match(video.rss.rawXml, /<enclosure url="https:\/\/video\.twimg\.com\//);
  assert.match(video.rss.rawXml, /<media:thumbnail url=/);
  assert.equal(video.text.includes('video.twimg.com'), false, 'media is retained in metadata without polluting post text');
  assert.equal(map.get('2131602423676641488').createdAt, '2026-12-12T04:09:55.000Z');
  assert.equal(parseRssFeed('<rss><channel></channel></rss>').length, 0);
});

test('API parsing filters authors, accepts seconds or milliseconds, and converts HTML', () => {
  const payload = {
    results: [
      { id: '9001', text: '<p>Reset landed &amp; done.</p>', author: { screen_name: 'thsottiaux' }, created_timestamp: 1797048595 },
      { id: '9002', text: 'Reset lands by 4pm PST.', author: { screen_name: 'thsottiaux' }, created_timestamp: 1797048595000 },
      { id: '9003', text: 'Reset lands by 1pm PST.', author: { screen_name: 'OpenAI' }, created_timestamp: 1797048595000 },
      { id: 'bad', text: 'Reset landed.', author: { screen_name: 'thsottiaux' }, created_timestamp: 1797048595000 },
    ],
  };
  const items = parseApiList(payload);
  assert.equal(items.length, 2);
  assert.equal(items[0].text, 'Reset landed & done.');
  assert.equal(items[0].createdMs, 1797048595000);
  assert.equal(items[0].source, 'api');
  assert.deepEqual(items[0].api, payload.results[0], 'the complete raw API row is retained');
  assert.deepEqual(parseApiList(JSON.stringify(payload)).map(item => item.id), ['9001', '9002']);
  assert.deepEqual(parseApiList('not json'), []);
  assert.deepEqual(parseApiList(null), []);
});

test('mergeItems de-duplicates by id, prefers RSS over API, and caps the list', () => {
  const at = '2026-12-12T04:09:55.000Z';
  const merged = mergeItems(
    [{ id: '1', text: 'short', createdAt: at, source: 'api' }],
    [{ id: '1', text: 'RSS body wins even when shorter', createdAt: at, source: 'rss' },
     { id: '2', text: 'api', createdAt: at, source: 'api' }],
    [{ id: '2', text: 'api with more detail', createdAt: at, source: 'api' },
     { id: '3', text: 'rss first', createdAt: at, source: 'rss' }],
    [{ id: '3', text: 'rss second with extra words', createdAt: at, source: 'rss' }],
  );
  const map = byId(merged);
  assert.equal(map.get('1').text, 'RSS body wins even when shorter');
  assert.equal(map.get('2').text, 'api with more detail');
  assert.equal(map.get('3').text, 'rss second with extra words');
  assert.equal(merged.length, 3);
  const richRss = { title: 'new RSS metadata', descriptionHtml: '<p>new rss</p><blockquote>quote context</blockquote>', rawXml: '<item>new RSS</item>' };
  const richApi = { raw_text: 'The full API raw text', metrics: { likes: 77 }, author: { screen_name: 'thsottiaux', bio: 'profile context' } };
  const rich = mergeItems(
    [{ id: '9', text: 'old rss', createdAt: at, source: 'rss', rss: { title: 'old RSS metadata' } }],
    [{ id: '9', text: 'longer rss body', createdAt: at, source: 'rss', rss: richRss }],
    [{ id: '9', text: 'api body', createdAt: at, source: 'api', api: richApi }],
  );
  const combined = byId(rich).get('9');
  assert.equal(combined.source, 'rss');
  assert.equal(combined.text, 'longer rss body');
  assert.deepEqual(combined.rss, richRss, 'RSS keeps its own snapshot');
  assert.deepEqual(combined.api, richApi, 'API details are preserved alongside the preferred RSS record');
  const freshRss = mergeItems(rich, [{ id: '9', text: 'fresh rss body, latest poll', createdAt: at, source: 'rss', rss: { ...richRss, title: 'polled again' } }]);
  assert.deepEqual(freshRss[0].rss, { ...richRss, title: 'polled again' });
  assert.deepEqual(freshRss[0].api, richApi, 'a newer RSS snapshot must not drop existing API details');
  const freshApi = mergeItems(freshRss, [{ id: '9', text: 'updated api body', createdAt: at, source: 'api', api: { ...richApi, metrics: { likes: 99 } } }]);
  assert.equal(freshApi[0].source, 'rss', 'RSS remains canonical when the API source is refreshed');
  assert.equal(freshApi[0].text, 'fresh rss body, latest poll');
  assert.deepEqual(freshApi[0].rss, freshRss[0].rss);
  assert.deepEqual(freshApi[0].api.metrics, { likes: 99 }, 'refreshing the API source updates its full snapshot');
  const many = Array.from({ length: 300 }, (_, i) => ({ id: String(i), text: 'Reset landed.', createdAt: new Date(NOW + i * 1000).toISOString(), source: 'rss' }));
  const capped = mergeItems(many);
  assert.equal(capped.length, 240);
  assert.equal(capped[0].id, '299');
});

test('Pacific clocks and relative days are parsed, other zones ignored', () => {
  assert.equal(ZONE, 'America/Los_Angeles');
  const clocks = parseClocks('Reset lands before 1pm PST today, or around 4:30pm PT, not 6pm ET.');
  assert.deepEqual(clocks.map(c => [c.hour, c.minute, c.relation]), [[13, 0, 'before'], [16, 30, 'around']]);
  assert.equal(parseRelativeDay('Day after tomorrow').offset, 2);
  assert.equal(parseRelativeDay('tmrw').offset, 1);
  assert.equal(parseRelativeDay('tonight').offset, 0);
  assert.equal(parseRelativeDay('some day'), null);
});

test('schedule timings resolve in Pacific time, including DST', () => {
  const t = (text, iso) => parseScheduleTiming(text, Date.parse(iso));
  assert.deepEqual(
    pick(t('Reset lands before 1pm PST today.', '2026-12-25T19:39:35Z')),
    { at: '2026-12-25T21:00:00.000Z', precision: 'exact', relation: 'before', relativeDay: 'today' },
  );
  assert.deepEqual(
    pick(t('Global reset tomorrow around 4pm PST.', '2026-12-01T06:13:50Z')),
    { at: '2026-12-02T00:00:00.000Z', precision: 'exact', relation: 'around', relativeDay: 'tomorrow' },
  );
  assert.deepEqual(
    pick(t('Reset lands by 8pm PST.', '2026-12-11T21:00:18Z')),
    { at: '2026-12-12T04:00:00.000Z', precision: 'exact', relation: 'by', relativeDay: null },
  );
  // 4pm was already 25 minutes ago and no day was named: next Pacific day.
  assert.equal(t('Reset lands at 4pm PST.', '2026-12-27T00:25:00Z').at, Date.parse('2026-12-28T00:00:00Z'));
  // A few minutes of clock skew still means the same afternoon.
  assert.equal(t('At 4pm PST today, something was pressed.', '2026-12-28T00:04:56Z').at, Date.parse('2026-12-28T00:00:00Z'));
  assert.deepEqual(
    pick(t('Tomorrow, we reset again by EOD.', '2026-12-02T04:44:12Z')),
    { at: '2026-12-03T07:59:59.999Z', precision: 'eod', relation: 'by', relativeDay: 'tomorrow' },
  );
  assert.deepEqual(
    pick(t('Global reset tomorrow.', '2026-12-01T06:13:50Z')),
    { at: '2026-12-02T07:59:59.999Z', precision: 'day', relation: 'unknown', relativeDay: 'tomorrow' },
  );
  assert.deepEqual(
    pick(t('Reset in 30 minutes.', '2026-12-01T06:13:50Z')),
    { at: '2026-12-01T06:43:50.000Z', precision: 'relative', relation: 'around', relativeDay: null },
  );
  // Only a non-Pacific clock and a day word: fall back to end of that day, not 4pm ET.
  assert.equal(t('Reset lands at 4pm ET today.', '2026-12-25T19:00:00Z').precision, 'day');
  assert.equal(t('Reset soon.', '2026-12-25T19:00:00Z').precision, 'unknown');
  assert.equal(t('Reset soon.', '2026-12-25T19:00:00Z').at, null);
  // March 2027: PST on the 13th, PDT on the 14th.
  assert.equal(t('Reset tomorrow at 4pm.', '2027-03-13T20:00:00Z').at, Date.parse('2027-03-14T23:00:00Z'));
  assert.equal(t('Reset today at 4pm.', '2027-03-13T20:00:00Z').at, Date.parse('2027-03-14T00:00:00Z'));
});

test('duration extraction handles ranges, single values, and rejects nonsense', () => {
  assert.deepEqual(parseDuration('It takes 10-15 minutes for the world to notice.'), { minMinutes: 10, maxMinutes: 15, raw: 'takes 10-15 minutes' });
  assert.deepEqual(parseDuration('Give it 15 mins, should be all set'), { minMinutes: 15, maxMinutes: 15, raw: 'Give it 15 mins' });
  assert.deepEqual(parseDuration('Should be done within about 20 to 30 minutes.'), { minMinutes: 20, maxMinutes: 30, raw: 'within about 20 to 30 minutes' });
  assert.equal(parseDuration('Megacooked a christmas dinner'), null);
  assert.equal(parseDuration('Give it 0 mins'), null);
  assert.equal(parseDuration('Takes 999 minutes'), null);
});

test('classifier separates schedules, starts, progress, completion, and noise', () => {
  const schedule = text => classifyTweet(text, withPending);
  assert.equal(schedule('Reset landing tomorrow by 4pm PST.').schedule, true);
  assert.equal(schedule('Plus reset got a bit stuck, but done now. Tomorrow there is another one to celebrate the holidays. Lands by 4pm PST.').schedule, true);
  // Without the word reset, "another one" alone is too ambiguous to schedule.
  assert.equal(schedule('Tomorrow there is another one. Lands by 4pm PST.').schedule, false);
  assert.equal(schedule('We reset again tomorrow around 4pm PST.').schedule, true);
  assert.equal(schedule('Reset in 20 minutes.').schedule, true);
  assert.equal(schedule('Reset got a bit stuck, but done now.').schedule, false);
  assert.equal(classifyTweet('Speeds are back within target. Go wild.').schedule, false);
  assert.equal(classifyTweet('The holidays is putting our GPU fleet to the test.').done, false);
  assert.equal(classifyTweet('Banked reset is online').schedule, false);
  assert.equal(classifyTweet('We have a banked reset and fast mode at no extra charge').schedule, false);
  assert.equal(classifyTweet('Sound on. You can now generate sound... (generating one for my reset button right now)').schedule, false);

  assert.equal(classifyTweet('It is time', clean).start, null);
  assert.equal(classifyTweet('It is time', withPending).start.kind, 'bare');
  assert.equal(classifyTweet('Hey, it is time to ship the reset button').start, null);
  const pressed = classifyTweet('At 4pm PST today, something was pressed. It takes 10-15 minutes for the world to notice.', clean);
  assert.equal(pressed.start.kind, 'pressed');
  assert.equal(pressed.start.explicitTiming, true);
  assert.deepEqual(pressed.duration, { minMinutes: 10, maxMinutes: 15, raw: 'takes 10-15 minutes' });
  assert.equal(classifyTweet('Reset is starting now.', clean).start.kind, 'pressed');
  assert.deepEqual(classifyTweet('Give it 15 mins, should be all set', withActive).duration, { minMinutes: 15, maxMinutes: 15, raw: 'Give it 15 mins' });
  assert.equal(classifyTweet('Give it 15 mins, should be all set', clean).duration, null);

  assert.equal(classifyTweet('Reset landed.', clean).done, true);
  assert.equal(classifyTweet('My dot just confirmed that the reset is done', clean).done, true);
  assert.equal(classifyTweet('Back to 100%. What will you do this weekend?', withActive).done, true);
  assert.equal(classifyTweet('Back to 100%. What will you do this weekend?', clean).done, false);
  assert.equal(classifyTweet('Plus reset got a bit stuck, but done now.', withActive).done, true);
  assert.equal(classifyTweet('Took a while longer to propagate, but all done.', withActive).done, true);
  assert.equal(classifyTweet('Mostly propagated. Second reset landing tomorrow by 4pm PST.', withPending).mostly, true);
  assert.equal(classifyTweet('Mostly propagated.', withPending).done, false);
  assert.equal(classifyTweet('Mostly propagated.', clean).mostly, false);
});

const items = parseRssFeed(fixture);

test('sample feed reconstructs the seven historical resets', () => {
  assert.equal(items.length, 20);
  const analysis = analyzeTweets(items, NOW);
  assert.equal(analysis.zone, ZONE);
  assert.equal(analysis.cycles.length, 7);
  const [c1, c2, c3, c4, c5, c6, c7] = analysis.cycles;
  const check = (cycle, scheduleAt, precision, relation, doneAt, doneKind) => {
    assert.equal(cycle.scheduledAt, Date.parse(scheduleAt));
    assert.equal(cycle.scheduledPrecision, precision);
    assert.equal(cycle.scheduledRelation, relation);
    assert.equal(cycle.doneAt, doneAt == null ? null : Date.parse(doneAt));
    assert.equal(cycle.doneKind, doneKind);
  };
  check(c1, '2026-12-02T00:00:00Z', 'exact', 'around', '2026-12-02T04:44:12Z', 'explicit');
  assert.equal(c1.scheduleTweetId, '2127647342405054646');
  check(c2, '2026-12-03T07:59:59.999Z', 'eod', 'by', '2026-12-03T07:47:17Z', 'explicit');
  check(c3, '2026-12-12T04:00:00Z', 'exact', 'by', '2026-12-12T04:09:55Z', 'explicit');
  check(c4, '2026-12-20T00:00:00Z', 'exact', 'by', '2026-12-19T22:21:11Z', 'explicit');
  check(c5, '2026-12-25T21:00:00Z', 'exact', 'before', '2026-12-25T22:49:48Z', 'mostly');
  check(c6, '2026-12-27T00:00:00Z', 'exact', 'by', '2026-12-27T01:21:52Z', 'explicit');
  assert.equal(c6.startAt, Date.parse('2026-12-26T22:21:07Z'));
  assert.equal(c6.startKind, 'bare');
  assert.deepEqual(c6.durationMinutes, [15, 15]);
  assert.deepEqual(c6.expectedDoneRange, [Date.parse('2026-12-26T22:36:07Z'), Date.parse('2026-12-26T22:36:07Z')]);
  check(c7, '2026-12-28T00:00:00Z', 'exact', 'by', null, null);
  assert.equal(c7.startAt, Date.parse('2026-12-28T00:00:00Z'));
  assert.equal(c7.startKind, 'pressed');
  assert.deepEqual(c7.durationMinutes, [10, 15]);
  assert.deepEqual(c7.expectedDoneRange, [Date.parse('2026-12-28T00:10:00Z'), Date.parse('2026-12-28T00:15:00Z')]);
  assert.equal(c7.expectedDoneAt, Date.parse('2026-12-28T00:15:00Z'));
  assert.equal(c7.doneAt, null);
  // Noise and quoted-tweet text never create cycles or timeline events.
  assert.equal(analysis.events.length, 13);
  assert.equal(analysis.cycles.some(c => c.scheduleText?.includes('8pm PST') && c.scheduleTweetId === '2131602423676641488'), false);
});

test('summarize never infers completion without an explicit tweet', () => {
  const analysis = analyzeTweets(items, NOW);
  const at = summary => summarize(analysis, Date.parse(summary));
  const beforeGrace = at('2026-12-28T03:14:59Z');
  assert.equal(beforeGrace.latest?.cycle.scheduleTweetId, '2136595292728484104');
  assert.equal(beforeGrace.latest.doneKind, 'explicit');
  assert.equal(beforeGrace.latest.doneAt, Date.parse('2026-12-27T01:21:52Z'));
  assert.equal(beforeGrace.active?.scheduleTweetId, '2136995950824673692');
  assert.equal(beforeGrace.upcoming, null);
  const afterGrace = at('2026-12-28T03:15:00Z');
  assert.equal(afterGrace.latest.doneKind, 'explicit');
  assert.equal(afterGrace.latest.doneAt, Date.parse('2026-12-27T01:21:52Z'));
  assert.equal(afterGrace.latest.cycle.scheduleTweetId, '2136595292728484104');
  assert.equal(afterGrace.active?.scheduleTweetId, '2136995950824673692');
  assert.equal(afterGrace.upcoming, null);
  const final = summarize(analysis, NOW);
  assert.equal(final.latest.doneKind, 'explicit');
  assert.equal(final.latest.cycle.scheduleTweetId, '2136595292728484104');
  assert.equal(final.upcoming, null);
  assert.equal(final.active?.scheduleTweetId, '2136995950824673692');
});

test('history is reconstructed as of the supplied instant', () => {
  const analysis = analyzeTweets(items, Date.parse('2026-12-26T22:40:00Z'));
  const state = summarize(analysis, Date.parse('2026-12-26T22:40:00Z'));
  assert.equal(state.active?.startTweetId, '2136950463580999714');
  assert.equal(state.active?.doneAt, null);
  // "Second reset" was only announced the next morning.
  assert.equal(state.upcoming, null);
  assert.equal(state.latest?.cycle.scheduleTweetId, '2136547424890200433');
  assert.equal(state.latest?.doneKind, 'mostly');
});

test('an active reset and a newly announced next reset are both visible', () => {
  const synth = [
    { id: '1', text: 'Reset landing today at 4pm PST.', createdAt: '2026-12-01T06:00:00Z' },
    { id: '2', text: 'It is time', createdAt: '2026-12-01T22:00:00Z' },
    { id: '3', text: 'Give it 15 mins, should be all set', createdAt: '2026-12-01T22:05:00Z' },
    { id: '4', text: 'Another reset lands tomorrow by 4pm PST.', createdAt: '2026-12-01T22:10:00Z' },
  ];
  const now = Date.parse('2026-12-01T22:15:00Z');
  const analysis = analyzeTweets(synth, now);
  const state = summarize(analysis, now);
  assert.equal(analysis.cycles.length, 2);
  assert.equal(state.active?.scheduleTweetId, '1');
  assert.equal(state.active?.startTweetId, '2');
  assert.equal(state.active?.doneAt, null);
  assert.equal(state.upcoming?.scheduleTweetId, '4');
  assert.equal(state.upcoming?.scheduledAt, Date.parse('2026-12-03T00:00:00Z'));
  assert.equal(state.latest, null);
});

test('a delayed reset stays active until a completion tweet arrives', () => {
  const synth = [
    { id: '1', text: 'Reset landing tomorrow by 4pm PST.', createdAt: '2026-12-01T06:00:00Z' },
    { id: '2', text: 'It is time', createdAt: '2026-12-02T00:05:00Z' },
    { id: '3', text: 'Give it 15 mins, should be all set', createdAt: '2026-12-02T00:05:30Z' },
  ];
  const analysis = analyzeTweets(synth, Date.parse('2026-12-02T01:00:00Z'));
  assert.equal(analysis.cycles.length, 1);
  const cycle = analysis.cycles[0];
  assert.equal(cycle.scheduledAt, Date.parse('2026-12-02T00:00:00Z'));
  assert.equal(cycle.startAt, Date.parse('2026-12-02T00:05:00Z'));
  assert.deepEqual(cycle.durationMinutes, [15, 15]);
  assert.equal(cycle.expectedDoneAt, Date.parse('2026-12-02T00:20:00Z'));
  const early = summarize(analysis, Date.parse('2026-12-02T01:00:00Z'));
  assert.equal(early.active, cycle);
  assert.equal(early.latest, null);
  // Far past the estimate, still no explicit completion tweet: the reset remains active.
  const pastEstimate = summarize(analysis, Date.parse('2026-12-02T12:00:00Z'));
  assert.equal(pastEstimate.active, cycle);
  assert.equal(pastEstimate.latest, null);
  // A late completion tweet closes the active cycle explicitly.
  const completed = analyzeTweets([...synth, { id: '4', text: 'Reset landed!', createdAt: '2026-12-02T04:00:00Z' }], Date.parse('2026-12-02T04:00:00Z'));
  assert.equal(completed.cycles.length, 1);
  assert.equal(completed.cycles[0].doneKind, 'explicit');
  assert.equal(completed.cycles[0].doneAt, Date.parse('2026-12-02T04:00:00Z'));
});

test('"ship a reset" schedules a reset, and a day-only follow-up inherits 4pm PST', () => {
  assert.equal(classifyTweet("We thought about shipping some spyware, but instead we're going to stick to the script and ship a reset by 4pm PST. Enjoy.", withPending).schedule, true);
  assert.equal(classifyTweet('Hey, it is time to ship the reset button', withPending).schedule, false);

  const prior = Date.parse('2026-12-29T00:00:00.000Z'); // Dec 28, 4pm PST
  // End of Dec 29 in Pacific time is 2026-12-30T07:59:59.999Z.
  const inherited = inheritDayClock(Date.parse('2026-12-30T07:59:59.999Z'), prior);
  assert.equal(inherited.at, Date.parse('2026-12-30T00:00:00.000Z'));
  assert.deepEqual(inherited.clock, { hour: 16, minute: 0, second: 0 });
  assert.deepEqual(inherited.date, { year: 2026, month: 12, day: 29 });
  // More than one calendar day ahead must not inherit.
  assert.equal(inheritDayClock(Date.parse('2026-12-31T07:59:59.999Z'), prior), null);

  const spyId = '2137685978311720999';
  const followUpId = '2137714741552595054';
  const spy = {
    id: spyId,
    text: "We thought about shipping some spyware, but instead we're going to stick to the script and ship a reset by 4pm PST. Enjoy.",
    createdAt: '2026-12-28T23:03:48.000Z',
    createdMs: Date.parse('2026-12-28T23:03:48.000Z'),
    source: 'rss',
  };
  const followUp = {
    id: followUpId,
    text: '@mgeorgi We will reset again tomorrow',
    createdAt: '2026-12-29T00:58:05.000Z',
    createdMs: Date.parse('2026-12-29T00:58:05.000Z'),
    source: 'rss',
  };
  const now = Date.parse('2026-12-29T02:23:00.000Z');
  const analysis = analyzeTweets([...items, spy, followUp], now);
  assert.equal(analysis.cycles.length, 8);
  const combined = analysis.cycles.find(cycle => cycle.scheduleTweetId === followUpId);
  assert.equal(combined.scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
  assert.equal(combined.scheduledPrecision, 'exact');
  assert.equal(combined.scheduledRelation, 'by');
  assert.equal(combined.scheduleInheritedClock, true);
  assert.equal(combined.scheduleTweetId, followUpId);

  // The "tomorrow" follow-up inherits the same 4pm PST target and updates the
  // original announcement instead of creating a duplicate reset cycle.
  const state = summarize(analysis, now);
  assert.equal(state.upcoming?.scheduleTweetId, followUpId);
  assert.equal(state.upcoming?.scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
  // Beijing is UTC+8 year-round, with no DST.
  assert.equal(new Date(state.upcoming.scheduledAt + 8 * HOUR).toISOString(), '2026-12-30T08:00:00.000Z');

  // The bare "ship a reset by 4pm PST" announcement posted at 15:03 PST is
  // directly the next Pacific day's 16:00 deadline (Beijing Dec 30 08:00).
  const spyTiming = parseScheduleTiming(spy.text, spy.createdMs);
  assert.equal(spyTiming.at, Date.parse('2026-12-30T00:00:00.000Z'));
  assert.equal(spyTiming.inferredNextDay, true);
  // An in-progress "propagated by 6pm PST" posted at 17:37 PST keeps that
  // same-day clock; it must not be rolled to the following day.
  const inProgress = parseScheduleTiming("OK. We're going, will be propagated by 6pm PST.", Date.parse('2026-12-30T01:37:03.000Z'));
  assert.equal(inProgress.at, Date.parse('2026-12-30T02:00:00.000Z'));
  assert.equal(inProgress.inferredNextDay, false);

  // Without a follow-up tweet, the first tweet still resolves to the next day.
  const onlyTodayNow = Date.parse('2026-12-29T01:00:00.000Z');
  const rulesOnlyToday = analyzeTweets([...items, spy], onlyTodayNow);
  const onlyTodayState = summarize(rulesOnlyToday, onlyTodayNow);
  assert.equal(onlyTodayState.upcoming?.scheduleTweetId, spyId);
  assert.equal(onlyTodayState.upcoming?.scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
  assert.equal(rulesOnlyToday.cycles.length, 8);
});

test('summarize picks a future schedule over an earlier same-day past schedule', () => {
  const synth = [
    { id: '10', text: 'Reset lands by 4pm PST today.', createdAt: '2026-12-29T20:00:00Z', createdMs: Date.parse('2026-12-29T20:00:00Z') },
    { id: '11', text: 'We reset again tomorrow.', createdAt: '2026-12-29T20:05:00Z', createdMs: Date.parse('2026-12-29T20:05:00Z') },
  ];
  const analysis = analyzeTweets(synth, Date.parse('2026-12-30T01:00:00Z'));
  assert.equal(analysis.cycles.length, 2);
  assert.equal(analysis.cycles[0].scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
  const state = summarize(analysis, Date.parse('2026-12-30T01:00:00Z'));
  assert.equal(state.upcoming?.scheduleTweetId, '11');
  assert.equal(state.upcoming?.scheduledAt, Date.parse('2026-12-31T00:00:00.000Z'));
  // If every pending schedule is past, fall back to the most recent one.
  const onlyPast = summarize(analysis, Date.parse('2027-01-03T00:00:00Z'));
  assert.equal(onlyPast.upcoming?.scheduleTweetId, '11');
});

function pick(timing) {
  return { at: new Date(timing.at).toISOString(), precision: timing.precision, relation: timing.relation, relativeDay: timing.relativeDay };
}

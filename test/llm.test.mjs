import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import http from 'node:http';
import { parseRssFeed, analyzeTweets, summarize, ZONE, endOfLocalDay, HOUR } from '../lib/parser.mjs';
import {
  LLM_PROMPT_VERSION,
  LLM_LATEST_COUNT,
  llmConfigFromOptions,
  isLlmConfigured,
  chatEndpointFor,
  llmConfigFingerprint,
  llmOptionsFingerprint,
  selectLlmItems,
  LLM_SYSTEM_PROMPT,
  buildLlmMessages,
  extractJsonObject,
  parseChatCompletion,
  validateLlmResult,
  mergeLlmResult,
  analyzeWithLlm,
} from '../lib/llm.mjs';
import { _internal } from '../index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse('2026-12-28T08:00:00.000Z');
const items = parseRssFeed(readFileSync(join(here, 'fixtures', 'feed_sample.xml'), 'utf8'));
const ruleAnalysis = analyzeTweets(items, NOW);

const SPY_ID = '2137685978311720999';
const FOLLOW_UP_ID = '2137714741552595054';
const spywareReset = {
  id: SPY_ID,
  text: "We thought about shipping some spyware, but instead we're going to stick to the script and ship a reset by 4pm PST. Enjoy.",
  createdAt: '2026-12-28T23:03:48.000Z',
  createdMs: Date.parse('2026-12-28T23:03:48.000Z'),
  source: 'rss',
};
const followUpReset = {
  id: FOLLOW_UP_ID,
  text: '@mgeorgi We will reset again tomorrow',
  createdAt: '2026-12-29T00:58:05.000Z',
  createdMs: Date.parse('2026-12-29T00:58:05.000Z'),
  source: 'rss',
};
const followItems = [...items, spywareReset, followUpReset];
const FOLLOW_NOW = Date.parse('2026-12-29T02:23:00.000Z');
const followPayload = {
  cycles: [
    { schedule: { tweetId: SPY_ID, date: '2026-12-28', time: '16:00', precision: 'exact', relation: 'by' }, confidence: 0.9 },
    { schedule: { tweetId: FOLLOW_UP_ID, date: '2026-12-29', time: null, precision: 'day', relation: 'unknown' }, confidence: 0.85 },
  ],
};

// One accurate reset on 2026-12-26/27, using only real tweet ids from the feed:
//   2136595292728484104  Dec 25 22:49 UTC  'Second reset landing tomorrow by 4pm PST'
//   2136950463580999714  Dec 26 22:21 UTC  'It is time'
//   2136950577896870018  Dec 26 22:21 UTC  'Give it 15 mins, should be all set'
//   2136995950824673692  Dec 27 01:21 UTC  '... done now.'
const validPayload = {
  cycles: [{
    schedule: { tweetId: '2136595292728484104', date: '2026-12-26', time: '16:00', precision: 'exact', relation: 'by' },
    start: { tweetId: '2136950463580999714', date: null, time: null },
    duration: { tweetId: '2136950577896870018', minMinutes: 15, maxMinutes: 15 },
    done: { tweetId: '2136995950824673692', kind: 'explicit' },
    confidence: 0.95,
  }],
};

const completion = (payload, extra = {}) => ({
  model: 'mock-model',
  usage: { total_tokens: 42 },
  choices: [{ message: { content: JSON.stringify(payload) } }],
  ...extra,
});

test('LLM config: normalizes options, default endpoint and configured check', () => {
  const config = llmConfigFromOptions({
    llmEnabled: true,
    llmProvider: '  codex  ',
    llmBaseUrl: '  https://example.test/v1/  ',
    llmModel: '  gpt-test  ',
    llmApiKey: '  sk-test  ',
  });
  assert.deepEqual(config, { enabled: true, provider: 'codex', baseUrl: 'https://example.test/v1', model: 'gpt-test', apiKey: 'sk-test' });
  assert.equal(isLlmConfigured(config), true);
  assert.equal(isLlmConfigured({ ...config, model: '' }), false);
  assert.equal(isLlmConfigured({ ...config, enabled: false }), false);
  assert.equal(isLlmConfigured({ ...config, baseUrl: '' }), false);
  assert.equal(isLlmConfigured(llmConfigFromOptions()), false);
  assert.equal(chatEndpointFor('https://example.test/v1'), 'https://example.test/v1/chat/completions');
  assert.equal(chatEndpointFor('http://localhost:11434/v1/'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(chatEndpointFor('https://example.test/v1/chat/completions'), 'https://example.test/v1/chat/completions');
  assert.equal(chatEndpointFor(''), '');
});

test('LLM fingerprint: stable for equivalent URLs, changes when provider/model/key/enabled change', () => {
  const base = { llmEnabled: true, llmProvider: 'codex', llmBaseUrl: 'https://a.test/v1', llmModel: 'm1', llmApiKey: 'k1' };
  const fp = llmConfigFingerprint(base);
  assert.match(fp, /^[0-9a-f]{24}$/);
  assert.equal(llmConfigFingerprint({ ...base, llmBaseUrl: 'https://a.test/v1/' }), fp);
  assert.notEqual(llmConfigFingerprint({ ...base, llmProvider: 'other' }), fp);
  assert.notEqual(llmConfigFingerprint({ ...base, llmModel: 'm2' }), fp);
  assert.notEqual(llmConfigFingerprint({ ...base, llmApiKey: 'k2' }), fp);
  assert.notEqual(llmConfigFingerprint({ ...base, llmEnabled: false }), fp);
  assert.notEqual(llmConfigFingerprint({ ...base, llmBaseUrl: 'https://b.test/v1' }), fp);
  const optionsBase = { llmEnabled: true, llmProvider: '', llmModel: '' };
  const optionsFp = llmOptionsFingerprint(optionsBase);
  assert.match(optionsFp, /^[0-9a-f]{24}$/);
  assert.equal(llmOptionsFingerprint({ ...optionsBase, llmBaseUrl: 'https://ignored.test/v1', llmApiKey: 'ignored' }), optionsFp);
  assert.notEqual(llmOptionsFingerprint({ ...optionsBase, llmProvider: 'codex' }), optionsFp);
  assert.notEqual(llmOptionsFingerprint({ ...optionsBase, llmModel: 'codex/gpt-6-luna' }), optionsFp);
  assert.notEqual(llmOptionsFingerprint({ ...optionsBase, llmEnabled: false }), optionsFp);
  assert.equal(LLM_PROMPT_VERSION, 5);
});

test('selectLlmItems: latest 20 posts, ascending, valid fields only', () => {
  const selected = selectLlmItems(items, NOW);
  assert.equal(LLM_LATEST_COUNT, 20);
  assert.equal(selected.length, 20);
  assert.equal(selected[0].id, '2125299248782778588'); // oldest of the latest 20 posts in the fixture
  assert.equal(selected.at(-1).id, '2137338978378641753');
  assert.ok(selected.every(item => item.createdMs <= NOW));
  for (let i = 1; i < selected.length; i++) assert.ok(selected[i - 1].createdMs <= selected[i].createdMs);
  assert.ok(selected.every(item => item.text && item.id));
  const many = [];
  for (let i = 0; i < 200; i++) many.push({ id: String(1000 + i), text: 'tweet ' + i, createdMs: NOW - i * 60_000 });
  many.push({ id: 'bad', text: '', createdMs: NOW });
  const capped = selectLlmItems(many, NOW);
  assert.equal(capped.length, 20);
  assert.equal(capped[0].id, '1019');
  assert.equal(capped.at(-1).id, '1000');
  assert.ok(capped.every((item, i) => i === 0 || capped[i - 1].createdMs <= item.createdMs));
});

test('buildLlmMessages: system prompt plus JSON payload with UTC and Pacific times', () => {
  const selected = selectLlmItems(items, NOW).slice(-2);
  const messages = buildLlmMessages(selected, NOW);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, LLM_SYSTEM_PROMPT);
  assert.match(LLM_SYSTEM_PROMPT, /America\/Los_Angeles/);
  assert.match(LLM_SYSTEM_PROMPT, /Return only a JSON object/);
  assert.match(LLM_SYSTEM_PROMPT, /inherit that previous day's clock time/);
  assert.equal(messages[1].role, 'user');
  const payload = JSON.parse(messages[1].content);
  assert.equal(payload.nowUtc, new Date(NOW).toISOString());
  assert.match(payload.nowPacific, /^2026-12-28 00:00 PST$/);
  assert.equal(payload.tweets.length, 2);
  assert.equal(payload.tweets[1].id, '2137338978378641753');
  assert.equal(payload.tweets[1].utc, '2026-12-28T00:04:56.000Z');
  assert.equal(payload.tweets[1].pacific, '2026-12-27 16:04 PST');
  assert.match(payload.tweets[1].text, /something was pressed/);

  // The model gets only the announcement content and publication time.
  const allMessages = buildLlmMessages(selectLlmItems(items, NOW), NOW);
  const allSent = JSON.parse(allMessages[1].content).tweets;
  const rich = selectLlmItems(items, NOW).find(item => item.id === '2136995950824673692');
  const sentRich = allSent.find(item => item.id === rich.id);
  assert.deepEqual(sentRich, {
    id: rich.id,
    text: rich.text,
    utc: '2026-12-27T01:21:52.000Z',
    pacific: '2026-12-26 17:21 PST',
  });
  assert.deepEqual(Object.keys(sentRich).sort(), ['id', 'pacific', 'text', 'utc']);
  assert.equal(sentRich.rss, undefined);
  assert.equal(sentRich.api, undefined);
  assert.equal(JSON.stringify(sentRich).includes('It is time'), false, 'quoted context is not sent to the model');
  assert.match(sentRich.text, /Plus reset got a bit stuck/);
  assert.ok(!sentRich.text.includes('It is time'), 'quoted text is excluded from the post body');
  assert.match(LLM_SYSTEM_PROMPT, /top-level post text/);
  assert.match(LLM_SYSTEM_PROMPT, /Interaction counts, reposts, media, quoted\/reply metadata/);
  assert.match(LLM_SYSTEM_PROMPT, /deliberately excluded/);
});

test('extractJsonObject: handles plain JSON, fenced JSON and surrounding prose; rejects bad output', () => {
  assert.deepEqual(extractJsonObject('{"cycles":[]}'), { cycles: [] });
  assert.deepEqual(extractJsonObject('```json\n{"cycles":[]}\n```'), { cycles: [] });
  assert.deepEqual(extractJsonObject('Sure, here it is: {"cycles":[1,2]} thanks'), { cycles: [1, 2] });
  assert.throws(() => extractJsonObject(''), /empty response/);
  assert.throws(() => extractJsonObject('no json here'), /did not contain a JSON object/);
  assert.throws(() => extractJsonObject('{bad json}'), /invalid JSON/);
});

test('parseChatCompletion: accepts string or array content and rejects empty choices', () => {
  const direct = parseChatCompletion({ choices: [{ message: { content: '{"cycles":[]}' } }], model: 'm' });
  assert.deepEqual(direct.parsed, { cycles: [] });
  assert.equal(direct.model, 'm');
  const array = parseChatCompletion({ choices: [{ message: { content: [{ type: 'text', text: '{"cycles":' }, { text: '[]}' }] } }] });
  assert.deepEqual(array.parsed, { cycles: [] });
  assert.equal(array.model, null);
  const asText = parseChatCompletion(JSON.stringify(completion({ cycles: [] })));
  assert.deepEqual(asText.parsed, { cycles: [] });
  assert.deepEqual(asText.usage, { total_tokens: 42 });
  assert.throws(() => parseChatCompletion('not json'), /invalid JSON/);
  assert.throws(() => parseChatCompletion({ choices: [] }), /no message content/);
  assert.throws(() => parseChatCompletion(null), /empty response/);
});

test('validateLlmResult: builds a real cycle timeline from validated tweet ids', () => {
  const result = validateLlmResult(validPayload, items, NOW);
  assert.equal(result.cycles.length, 1);
  const cycle = result.cycles[0];
  assert.equal(cycle.id, 'llm-cycle-1-2136595292728484104');
  assert.equal(cycle.parsedBy, 'llm');
  assert.equal(cycle.confidence, 0.95);
  assert.equal(cycle.scheduleTweetId, '2136595292728484104');
  assert.equal(cycle.scheduledAt, Date.parse('2026-12-27T00:00:00.000Z'));
  assert.equal(cycle.scheduledPrecision, 'exact');
  assert.equal(cycle.scheduledRelation, 'by');
  assert.equal(cycle.startTweetId, '2136950463580999714');
  assert.equal(cycle.startAt, Date.parse('2026-12-26T22:21:07.000Z'));
  assert.deepEqual(cycle.durationMinutes, [15, 15]);
  assert.deepEqual(cycle.expectedDoneRange, [Date.parse('2026-12-26T22:36:07.000Z'), Date.parse('2026-12-26T22:36:07.000Z')]);
  assert.equal(cycle.expectedDoneAt, Date.parse('2026-12-26T22:36:07.000Z'));
  assert.equal(cycle.doneTweetId, '2136995950824673692');
  assert.equal(cycle.doneAt, Date.parse('2026-12-27T01:21:52.000Z'));
  assert.equal(cycle.doneKind, 'explicit');
  assert.equal(result.events.length, 4);
  assert.deepEqual(result.events.map(event => event.kinds[0]).sort(), ['done', 'duration', 'schedule', 'start']);
  assert.ok(result.events.every(event => event.parsedBy === 'llm' && event.url.startsWith('https://x.com/thsottiaux/status/')));
});

test('validateLlmResult: eod and relative schedules, mostly kind, and skipped invalid cycles', () => {
  const eodPayload = { cycles: [{ schedule: { tweetId: '2134162240869916889', date: '2026-12-20', time: null, precision: 'eod', relation: 'by' } }] };
  const eod = validateLlmResult(eodPayload, items, NOW).cycles[0];
  assert.equal(eod.scheduledAt, endOfLocalDay(2026, 12, 20, ZONE));
  assert.equal(eod.scheduledPrecision, 'eod');
  const relativePayload = { cycles: [{ schedule: { tweetId: '2137338978378641753', date: null, time: null, precision: 'relative', relativeMinutes: 60 } }] };
  const relative = validateLlmResult(relativePayload, items, NOW).cycles[0];
  assert.equal(relative.scheduledAt, Date.parse('2026-12-28T01:04:56.000Z'));
  assert.equal(relative.scheduledPrecision, 'relative');
  assert.equal(relative.scheduledRelation, 'around');
  const mostly = { cycles: [{ ...validPayload.cycles[0], done: { tweetId: '2136595292728484104', kind: 'mostly' } }] };
  const mostlyResult = validateLlmResult(mostly, items, NOW).cycles[0];
  assert.equal(mostlyResult.doneKind, 'mostly');
  assert.equal(mostlyResult.mostlyTweetId, '2136595292728484104');
  // A valid cycle plus an invented tweet id: the invented one is dropped.
  const mixed = { cycles: [...validPayload.cycles, { schedule: { tweetId: '9999999999999999999', date: '2026-12-28', time: '16:00', precision: 'exact' } }] };
  const mixedResult = validateLlmResult(mixed, items, NOW);
  assert.equal(mixedResult.cycles.length, 1);
  assert.ok(mixedResult.events.every(event => event.id !== '9999999999999999999'));
  assert.throws(() => validateLlmResult({ cycles: [{ schedule: { tweetId: '9999999999999999999' } }] }, items, NOW), /no valid reset cycles/);
  assert.throws(() => validateLlmResult({ notCycles: [] }, items, NOW), /does not contain a cycles array/);
  // Duplicate evidence is de-duplicated; low confidence cycles are dropped.
  assert.equal(validateLlmResult({ cycles: [validPayload.cycles[0], validPayload.cycles[0]] }, items, NOW).cycles.length, 1);
  assert.throws(() => validateLlmResult({ cycles: [{ ...validPayload.cycles[0], confidence: 0.05 }] }, items, NOW), /no valid reset cycles/);
});

test('validateLlmResult: day-only follow-up inherits the prior announcement clock, not arbitrary days', () => {
  const result = validateLlmResult(followPayload, followItems, FOLLOW_NOW);
  assert.equal(result.cycles.length, 2);
  const today = result.cycles.find(cycle => cycle.scheduleTweetId === SPY_ID);
  const tomorrow = result.cycles.find(cycle => cycle.scheduleTweetId === FOLLOW_UP_ID);
  assert.equal(today.scheduledAt, Date.parse('2026-12-29T00:00:00.000Z'));
  assert.equal(today.scheduledPrecision, 'exact');
  assert.equal(today.scheduledRelation, 'by');
  assert.equal(today.scheduleInheritedClock, undefined);
  assert.equal(tomorrow.scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
  assert.equal(tomorrow.scheduledPrecision, 'exact');
  assert.equal(tomorrow.scheduledRelation, 'by');
  assert.equal(tomorrow.schedule.at, tomorrow.scheduledAt);
  assert.equal(tomorrow.schedule.precision, 'exact');
  assert.equal(tomorrow.schedule.relation, 'by');
  assert.equal(tomorrow.scheduleInheritedClock, true);
  assert.equal(tomorrow.schedule.inheritedFrom, SPY_ID);
  assert.equal(new Date(tomorrow.scheduledAt + 8 * HOUR).toISOString(), '2026-12-30T08:00:00.000Z');

  // A day-only target two Pacific dates after the clock source must not inherit.
  const crossDay = {
    cycles: [
      followPayload.cycles[0],
      { schedule: { tweetId: FOLLOW_UP_ID, date: '2026-12-30', time: null, precision: 'day', relation: 'unknown' }, confidence: 0.8 },
    ],
  };
  const crossResult = validateLlmResult(crossDay, followItems, FOLLOW_NOW);
  const crossFollow = crossResult.cycles.find(cycle => cycle.scheduleTweetId === FOLLOW_UP_ID);
  assert.equal(crossFollow.scheduledAt, endOfLocalDay(2026, 12, 30, ZONE));
  assert.equal(crossFollow.scheduledPrecision, 'day');
  assert.equal(crossFollow.scheduleInheritedClock, undefined);

  // If the model only mentions the follow-up, a prior deterministic clock
  // source passed as priorCycles can still normalize the schedule.
  const onlyFollowPayload = { cycles: [followPayload.cycles[1]] };
  const withoutPrior = validateLlmResult(onlyFollowPayload, followItems, FOLLOW_NOW).cycles[0];
  assert.equal(withoutPrior.scheduledAt, endOfLocalDay(2026, 12, 29, ZONE));
  assert.equal(withoutPrior.scheduledPrecision, 'day');
  const priorCycles = [{
    id: 'cycle-prior',
    scheduledPrecision: 'exact',
    scheduledAt: Date.parse('2026-12-29T00:00:00.000Z'),
    scheduleTweetAt: spywareReset.createdMs,
    scheduleTweetId: SPY_ID,
    scheduledRelation: 'by',
  }];
  const withPrior = validateLlmResult(onlyFollowPayload, followItems, FOLLOW_NOW, priorCycles).cycles[0];
  assert.equal(withPrior.scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
  assert.equal(withPrior.scheduledPrecision, 'exact');
  assert.equal(withPrior.scheduledRelation, 'by');
  assert.equal(withPrior.scheduleInheritedClock, true);
  assert.equal(withPrior.schedule.inheritedFrom, SPY_ID);
  // A clock source published after the day-only tweet cannot be used.
  const futureSource = [{ ...priorCycles[0], scheduleTweetAt: followUpReset.createdMs + 1000 }];
  const afterSource = validateLlmResult(onlyFollowPayload, followItems, FOLLOW_NOW, futureSource).cycles[0];
  assert.equal(afterSource.scheduledPrecision, 'day');
  assert.equal(afterSource.scheduledAt, endOfLocalDay(2026, 12, 29, ZONE));
});

test('mergeLlmResult: LLM owns selected posts, deterministic rules keep older history', () => {
  const selected = selectLlmItems(items, NOW, 8);
  const llmResult = validateLlmResult({ cycles: [validPayload.cycles[0], { start: { tweetId: '2137338978378641753', date: '2026-12-27', time: '16:00' }, duration: { tweetId: '2137338978378641753', minMinutes: 10, maxMinutes: 15 } }] }, selected, NOW);
  const merged = mergeLlmResult(llmResult, ruleAnalysis, selected, NOW);
  assert.equal(merged.cycles.length, 6);
  assert.equal(merged.cycles.filter(cycle => cycle.parsedBy === 'llm').length, 2);
  const ruleIds = merged.cycles.filter(cycle => cycle.parsedBy !== 'llm').map(cycle => cycle.scheduleTweetId || cycle.doneTweetId);
  assert.deepEqual(ruleIds.sort(), ['2127647342405054646', '2127987172976529572', '2131494304573215049', '2134162240869916889'].sort());
  // Selected rule cycles (Dec 25 and 26/27) are replaced by the LLM's cycles.
  assert.ok(!merged.cycles.some(cycle => cycle.parsedBy !== 'llm' && (cycle.scheduleTweetId === '2136547424890200433' || cycle.scheduleTweetId === '2136595292728484104')));
  for (let i = 1; i < merged.cycles.length; i++) {
    const anchor = c => c.scheduleTweetAt ?? c.startTweetAt ?? c.doneTweetAt ?? 0;
    assert.ok(anchor(merged.cycles[i - 1]) <= anchor(merged.cycles[i]));
  }
  const llmEvents = merged.events.filter(event => event.parsedBy === 'llm');
  assert.equal(llmEvents.length, llmResult.events.length);
  const cutoff = Math.min(...selected.map(item => item.createdMs));
  const oldEvents = merged.events.filter(event => event.parsedBy !== 'llm');
  assert.ok(oldEvents.length > 0);
  assert.ok(oldEvents.every(event => event.createdMs < cutoff));
  for (let i = 1; i < merged.events.length; i++) assert.ok(merged.events[i - 1].createdMs >= merged.events[i].createdMs);
});

test('analyzeWithLlm: disabled, not configured and no input fall back without calling the model', async () => {
  let calls = 0;
  const callModel = async () => { calls += 1; return completion(validPayload); };
  const disabled = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions: { llmEnabled: false }, callModel });
  assert.equal(disabled.analysis.parser, 'rules');
  assert.equal(disabled.meta.status, 'disabled');
  assert.equal(disabled.meta.enabled, false);
  assert.equal(disabled.analysis.cycles.length, 7);
  assert.equal(calls, 0);

  const notConfigured = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions: { llmEnabled: true, llmBaseUrl: 'https://example.test/v1', llmModel: '' }, callModel });
  assert.equal(notConfigured.meta.status, 'not_configured');
  assert.equal(notConfigured.meta.error, 'No model is available from the Magpie gateway');
  assert.equal(notConfigured.analysis.parser, 'rules');
  assert.equal(calls, 0);

  const empty = await analyzeWithLlm({ items: [], now: NOW, ruleAnalysis, llmOptions: { llmEnabled: true, llmBaseUrl: 'https://example.test/v1', llmModel: 'm' }, callModel });
  assert.equal(empty.meta.status, 'no_input');
  assert.equal(empty.analysis.parser, 'rules');
  assert.equal(calls, 0);
});

test('analyzeWithLlm: success merges cycles, caches by input/config, and refreshes on config change', async () => {
  let calls = 0;
  const seen = [];
  const callModel = async (messages, config) => {
    calls += 1;
    seen.push({ messages, config });
    return completion(validPayload);
  };
  const llmOptions = { llmEnabled: true, llmBaseUrl: 'https://example.test/v1', llmModel: 'mock-model', llmApiKey: 'sk-one' };
  const first = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions, callModel });
  assert.equal(first.meta.status, 'ok');
  assert.equal(first.meta.cached, false);
  assert.equal(first.meta.model, 'mock-model');
  assert.equal(first.analysis.parser, 'llm');
  assert.equal(first.analysis.cycles.length, 1); // all 20 fixture posts are sent, so only the LLM cycle remains
  assert.equal(first.analysis.cycles.filter(cycle => cycle.parsedBy === 'llm').length, 1);
  assert.equal(calls, 1);
  assert.equal(seen[0].messages.length, 2);
  assert.equal(seen[0].config.apiKey, 'sk-one');
  assert.match(first.cache.key, /^[0-9a-f]{32}$/);
  assert.equal(first.cache.model, 'mock-model');
  assert.deepEqual(first.cache.usage, { total_tokens: 42 });

  const second = await analyzeWithLlm({ items, now: NOW + 60_000, ruleAnalysis, llmOptions, previousCache: first.cache, callModel });
  assert.equal(second.meta.status, 'ok');
  assert.equal(second.meta.cached, true);
  assert.equal(second.meta.updatedAt, NOW);
  assert.equal(second.analysis.parser, 'llm');
  assert.equal(second.analysis.cycles.length, 1);
  assert.equal(second.cache, first.cache);
  assert.equal(calls, 1, 'cache hit must not call the model again');

  const rotated = await analyzeWithLlm({ items, now: NOW + 120_000, ruleAnalysis, llmOptions: { ...llmOptions, llmApiKey: 'sk-two' }, previousCache: first.cache, callModel });
  assert.equal(rotated.meta.status, 'ok');
  assert.equal(rotated.meta.cached, false);
  assert.notEqual(rotated.cache.key, first.cache.key);
  assert.equal(calls, 2, 'changing the API key must invalidate the cache');

  const added = [...items, { id: '2139999999999999999', text: 'At 4pm PST tomorrow, reset lands.', createdMs: Date.parse('2026-12-28T07:59:00.000Z'), createdAt: '2026-12-28T07:59:00.000Z', source: 'rss' }];
  const changedInput = await analyzeWithLlm({ items: added, now: Date.parse('2026-12-28T08:10:00.000Z'), ruleAnalysis, llmOptions, previousCache: first.cache, callModel });
  assert.equal(changedInput.meta.cached, false);
  assert.notEqual(changedInput.cache.key, first.cache.key);
  assert.equal(calls, 3, 'a new tweet must invalidate the cache');

  const metadataChanged = items.map(item => item.id === '2137338978378641753'
    ? {
        ...item,
        rss: {
          ...item.rss,
          title: 'changed RSS metadata only',
          descriptionHtml: item.rss.descriptionHtml + '<p>changed quoted context</p>',
          rawXml: item.rss.rawXml + ' ',
        },
        api: {
          metrics: { likes: 9999, replies: 888, reposts: 777 },
          media: [{ type: 'photo', url: 'https://example.test/changed-media.jpg' }],
          quote: { id: '9999999999999999999', text: 'changed quote' },
          replying_to: 'somebody',
        },
        embed: { changed: true },
      }
    : item);
  const withMetadata = await analyzeWithLlm({ items: metadataChanged, now: Date.parse('2026-12-28T08:20:00.000Z'), ruleAnalysis, llmOptions, previousCache: first.cache, callModel });
  assert.equal(withMetadata.meta.status, 'ok');
  assert.equal(withMetadata.meta.cached, true);
  assert.equal(withMetadata.cache.key, first.cache.key);
  assert.equal(calls, 3, 'likes, replies, media, quote and RSS metadata changes must not call the model again');

  const editedText = items.map(item => item.id === '2137338978378641753'
    ? { ...item, text: item.text + ' Additional words.' }
    : item);
  const withEditedText = await analyzeWithLlm({ items: editedText, now: Date.parse('2026-12-28T08:30:00.000Z'), ruleAnalysis, llmOptions, previousCache: first.cache, callModel });
  assert.equal(withEditedText.meta.status, 'ok');
  assert.equal(withEditedText.meta.cached, false);
  assert.notEqual(withEditedText.cache.key, first.cache.key);
  assert.equal(calls, 4, 'a changed post text must invalidate the cache');

  const editedTime = items.map(item => item.id === '2137338978378641753'
    ? { ...item, createdMs: item.createdMs - 60_000, createdAt: new Date(item.createdMs - 60_000).toISOString() }
    : item);
  const withEditedTime = await analyzeWithLlm({ items: editedTime, now: Date.parse('2026-12-28T08:40:00.000Z'), ruleAnalysis, llmOptions, previousCache: first.cache, callModel });
  assert.equal(withEditedTime.meta.status, 'ok');
  assert.equal(withEditedTime.meta.cached, false);
  assert.notEqual(withEditedTime.cache.key, first.cache.key);
  assert.equal(calls, 5, 'a changed publication time must invalidate the cache');
});

test('analyzeWithLlm: spyware/follow-up tweets resolve to 2026-12-30 00:00 UTC (Asia/Shanghai 08:00) and reuse cache', async () => {
  let calls = 0;
  const callModel = async () => { calls += 1; return completion(followPayload); };
  const resetRules = analyzeTweets(followItems, FOLLOW_NOW);
  const llmOptions = { llmEnabled: true, llmBaseUrl: 'https://example.test/v1', llmModel: 'mock-model' };
  const first = await analyzeWithLlm({ items: followItems, now: FOLLOW_NOW, ruleAnalysis: resetRules, llmOptions, callModel });
  assert.equal(first.meta.status, 'ok');
  assert.equal(first.meta.cached, false);
  assert.equal(first.meta.model, 'mock-model');
  assert.equal(first.analysis.parser, 'llm');
  assert.equal(calls, 1);
  const next = first.analysis.cycles.find(cycle => cycle.scheduleTweetId === FOLLOW_UP_ID);
  assert.ok(next);
  assert.equal(next.scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
  assert.equal(next.scheduledPrecision, 'exact');
  assert.equal(next.scheduleInheritedClock, true);
  assert.equal(next.schedule.inheritedFrom, SPY_ID);
  const state = summarize(first.analysis, FOLLOW_NOW);
  assert.equal(state.upcoming?.scheduleTweetId, FOLLOW_UP_ID);
  assert.equal(state.upcoming?.scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
  assert.equal(new Date(state.upcoming.scheduledAt + 8 * HOUR).toISOString(), '2026-12-30T08:00:00.000Z');

  const second = await analyzeWithLlm({ items: followItems, now: FOLLOW_NOW + 60_000, ruleAnalysis: resetRules, llmOptions, previousCache: first.cache, callModel });
  assert.equal(second.meta.status, 'ok');
  assert.equal(second.meta.cached, true);
  assert.equal(second.meta.updatedAt, FOLLOW_NOW);
  assert.equal(calls, 1);
  assert.equal(second.analysis.cycles.find(cycle => cycle.scheduleTweetId === FOLLOW_UP_ID)?.scheduledAt, Date.parse('2026-12-30T00:00:00.000Z'));
});

test('analyzeWithLlm: model/network/invalid JSON failures fall back to deterministic rules', async () => {
  const llmOptions = { llmEnabled: true, llmBaseUrl: 'https://example.test/v1', llmModel: 'mock-model' };
  const thrown = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions, callModel: async () => { throw new Error('boom'); } });
  assert.equal(thrown.meta.status, 'error');
  assert.equal(thrown.meta.error, 'boom');
  assert.equal(thrown.analysis.parser, 'rules');
  assert.equal(thrown.analysis.cycles.length, 7);
  assert.equal(thrown.cache, null);

  const invalidJson = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions, callModel: async () => ({ choices: [{ message: { content: 'sorry, no json' } }] }) });
  assert.equal(invalidJson.meta.status, 'error');
  assert.match(invalidJson.meta.error, /JSON/);
  assert.equal(invalidJson.analysis.parser, 'rules');
  assert.equal(invalidJson.analysis.cycles.length, 7);

  const missingCall = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions, callModel: null });
  assert.equal(missingCall.meta.status, 'error');
  assert.equal(missingCall.meta.error, 'LLM call is not available');
  assert.equal(missingCall.analysis.parser, 'rules');
});

test('Magpie gateway catalog: lists providers/models and resolves gateway selection', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [
        { id: 'commandcode/deepseek/deepseek-v4.1-flash', owned_by: 'commandcode', name: 'DeepSeek V4.1 Flash', magpie_label: 'DeepSeek V4.1 Flash (latest) · CC Api' },
        { id: 'codex/gpt-6-luna', owned_by: 'codex', name: 'gpt-6-luna' },
        { id: 'codex/gpt-5.6-luna', owned_by: 'codex', name: 'gpt-5.6-luna' },
        { id: 'commandcode/deepseek/deepseek-v4.1-flash', owned_by: 'commandcode', magpie_label: 'duplicate' },
      ] }));
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const savedAddr = process.env.MAGPIE_ADDR;
  const savedKey = process.env.MAGPIE_LOCAL_KEY;
  const savedHostKey = process.env.MAGPIE_KEY;
  t.after(() => {
    if (savedAddr === undefined) delete process.env.MAGPIE_ADDR; else process.env.MAGPIE_ADDR = savedAddr;
    if (savedKey === undefined) delete process.env.MAGPIE_LOCAL_KEY; else process.env.MAGPIE_LOCAL_KEY = savedKey;
    if (savedHostKey === undefined) delete process.env.MAGPIE_KEY; else process.env.MAGPIE_KEY = savedHostKey;
  });
  process.env.MAGPIE_ADDR = `127.0.0.1:${port}/`;
  process.env.MAGPIE_LOCAL_KEY = 'local-test-key';
  delete process.env.MAGPIE_KEY;
  const catalog = await _internal.fetchGatewayCatalog();
  assert.equal(catalog.available, true);
  assert.equal(catalog.error, null);
  assert.equal(catalog.baseUrl, `http://127.0.0.1:${port}`);
  assert.equal(catalog.models.length, 3);
  assert.deepEqual(catalog.models[0], {
    id: 'commandcode/deepseek/deepseek-v4.1-flash',
    provider: 'commandcode',
    providerName: 'CC Api',
    label: 'DeepSeek V4.1 Flash (latest) · CC Api',
    name: 'DeepSeek V4.1 Flash',
  });
  assert.equal(catalog.models[1].providerName, 'codex');
  assert.equal(requests[0].url, '/v1/models');
  assert.equal(requests[0].headers.authorization, 'Bearer local-test-key');

  const base = { enabled: true, provider: '', baseUrl: '', model: '', apiKey: '' };
  const auto = _internal.withGatewayConfig(base, catalog);
  assert.equal(auto.baseUrl, `http://127.0.0.1:${port}/v1`);
  assert.equal(auto.apiKey, 'local-test-key');
  assert.equal(auto.model, 'commandcode/deepseek/deepseek-v4.1-flash');
  const byProvider = _internal.withGatewayConfig({ ...base, provider: 'codex' }, catalog);
  assert.equal(byProvider.model, 'codex/gpt-6-luna');
  assert.equal(byProvider.provider, 'codex');
  const explicit = _internal.withGatewayConfig({ ...base, model: 'codex/gpt-5.6-luna' }, catalog);
  assert.equal(explicit.model, 'codex/gpt-5.6-luna');
  const missingProvider = _internal.withGatewayConfig({ ...base, provider: 'nope' }, catalog);
  assert.equal(missingProvider.model, '');

  const kept = _internal.keepGatewayCatalog({ available: false, error: 'down', fetchedAt: 1, baseUrl: 'http://x', models: [] }, catalog);
  assert.equal(kept.available, false);
  assert.match(kept.error, /down/);
  assert.deepEqual(kept.models, catalog.models);

  process.env.MAGPIE_ADDR = 'http://127.0.0.1:1';
  const failed = await _internal.fetchGatewayCatalog();
  assert.equal(failed.available, false);
  assert.equal(failed.models.length, 0);
  assert.ok(failed.error && failed.error.length > 0);
  assert.equal(_internal.gatewayBaseUrl(), 'http://127.0.0.1:1');
  process.env.MAGPIE_ADDR = `http://127.0.0.1:${port}/`;
  assert.equal(_internal.gatewayBaseUrl(), `http://127.0.0.1:${port}`);
  assert.equal(_internal.gatewayKey(), 'local-test-key');
  delete process.env.MAGPIE_LOCAL_KEY;
  process.env.MAGPIE_KEY = 'host-key';
  assert.equal(_internal.gatewayKey(), 'host-key');
});

test('callLlm: posts an OpenAI-compatible request with Authorization and analyzeWithLlm consumes the reply', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url, method: req.method, headers: req.headers, body });
      if (req.url === '/v1/chat/completions' || req.url === '/bad/v1/chat/completions') {
        if (req.url === '/bad/v1/chat/completions') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(completion(validPayload)));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/v1`;
  const llmOptions = { llmEnabled: true, llmBaseUrl: base, llmModel: 'mock-model', llmApiKey: 'sk-test-secret' };
  const callModel = (messages, config) => _internal.callLlm(messages, config);

  const ok = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions, callModel });
  assert.equal(ok.meta.status, 'ok');
  assert.equal(ok.analysis.parser, 'llm');
  assert.equal(ok.meta.model, 'mock-model');
  assert.equal(ok.cache.model, 'mock-model');
  assert.equal(ok.analysis.cycles.filter(cycle => cycle.parsedBy === 'llm').length, 1);
  assert.equal(requests.length, 1);
  const req = requests[0];
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer sk-test-secret');
  assert.match(String(req.headers['content-type']), /^application\/json/i);
  const sent = JSON.parse(req.body);
  assert.equal(sent.model, 'mock-model');
  assert.equal(sent.messages.length, 2);
  assert.equal(sent.messages[0].role, 'system');
  assert.equal(sent.messages[1].role, 'user');
  assert.equal(JSON.parse(sent.messages[1].content).tweets.at(-1).id, '2137338978378641753');

  // Without an API key, no Authorization header is sent (local Ollama style).
  const noKey = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions: { ...llmOptions, llmApiKey: '' }, callModel });
  assert.equal(noKey.meta.status, 'ok');
  assert.equal(requests.at(-1).headers.authorization, undefined);

  // Non-2xx HTTP response becomes a useful error and deterministic fallback.
  const bad = await analyzeWithLlm({ items, now: NOW, ruleAnalysis, llmOptions: { ...llmOptions, llmBaseUrl: `http://127.0.0.1:${port}/bad/v1` }, callModel });
  assert.equal(bad.meta.status, 'error');
  assert.match(bad.meta.error, /HTTP 401/);
  assert.match(bad.meta.error, /invalid api key/);
  assert.equal(bad.analysis.parser, 'rules');
  assert.equal(bad.analysis.cycles.length, 7);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LLM_PROMPT_VERSION, LLM_LATEST_COUNT, LLM_SYSTEM_PROMPT,
  selectLlmItems, isOriginalPost, buildLlmMessages, beijingStamp,
  parseChatCompletion, parseLlmTimeAnswer, parseLlmBatchAnswer,
  analyzeWithLlm, llmConfigFromOptions, llmConfigFingerprint,
} from '../lib/llm.mjs';
import { analyzeTweets, HOUR } from '../lib/parser.mjs';

const NOW = Date.parse('2027-01-02T02:00:00Z');
const CFG = {
  llmEnabled: true,
  llmProvider: 'codex',
  'llmModel': 'test/model',
  llmBaseUrl: 'http://127.0.0.1:3425/v1',
  llmApiKey: 'magpie',
};

function post(id, text, iso, extra = {}) {
  return { id, text, createdAt: iso, createdMs: Date.parse(iso), source: 'rss', ...extra };
}

// The five original posts that were actually the latest five in the live
// snapshot used to test this release. Six newer @replies were excluded.
const LATEST_FIVE = [
  {
    id: '2138488687654748540', text: 'I want to say that we’re sorry.\nThe amount of stuff we shipped in December is something we should have been way more transparent about.',
    createdAt: '2026-12-31T04:13:28.000Z', createdMs: Date.parse('2026-12-31T04:13:28.000Z'), source: 'rss',
  },
  {
    id: '2138705110570336332', text: 'On https://github.com/openai/codex/issues/71902\nFirst, if you are reading this, thank you for caring.',
    createdAt: '2026-12-31T18:33:28.000Z', createdMs: Date.parse('2026-12-31T18:33:28.000Z'), source: 'rss',
  },
  {
    id: '2138708920264990785', text: 'Great questions. Let me go through them one by one',
    createdAt: '2026-12-31T18:48:36.000Z', createdMs: Date.parse('2026-12-31T18:48:36.000Z'), source: 'rss',
  },
  {
    id: '2138759663550452084', text: '5pm PST',
    createdAt: '2026-12-31T22:10:14.000Z', createdMs: Date.parse('2026-12-31T22:10:14.000Z'), source: 'rss',
  },
  {
    id: '2138805081932001443', text: 'Happy new year to everyone in Europe and Asia. Enjoy a full usage reset to start the year in style.',
    createdAt: '2027-01-01T01:10:43.000Z', createdMs: Date.parse('2027-01-01T01:10:43.000Z'), source: 'rss',
  },
];
const LATEST_ANSWER = '1：没有\n2：没有\n3：没有\n4：2027-01-02 09:00\n5：没有';

async function analyze(items, answer, options = CFG, previousCache = null, now = NOW) {
  const calls = [];
  const rules = analyzeTweets(items, now);
  const result = await analyzeWithLlm({
    items, now, ruleAnalysis: rules, llmOptions: options, previousCache,
    callModel: async (messages, config) => {
      calls.push({ messages, config });
      const content = typeof answer === 'function' ? answer(calls.length) : answer;
      if (content instanceof Error) throw content;
      return { choices: [{ message: { content } }], model: 'gateway-test-model' };
    },
  });
  return { ...result, rules, calls };
}

test('prompt version and selection use exactly the latest five original posts', () => {
  assert.equal(LLM_PROMPT_VERSION, 8);
  assert.equal(LLM_LATEST_COUNT, 5);
  assert.equal(selectLlmItems(LATEST_FIVE, NOW).length, 5);

  const originals = [];
  for (let i = 1; i <= 7; i++) {
    originals.push(post('p' + i, 'original ' + i, new Date(NOW - (10 - i) * HOUR).toISOString()));
  }
  const newer = [
    post('reply-text', '@someone reply', '2027-01-02T01:59:00Z'),
    post('retweet', 'RT @someone: hello', '2027-01-02T01:58:00Z'),
    post('reply-meta', 'reply with metadata', '2027-01-02T01:57:00Z', { replying_to: 'someone' }),
    post('future', 'scheduled post', '2027-01-02T03:00:00Z'),
    ...originals,
  ];
  assert.equal(selectLlmItems(newer, NOW).map(item => item.id).join(','), 'p3,p4,p5,p6,p7');
  assert.equal(isOriginalPost(newer.find(item => item.id === 'reply-text')), false);
  assert.equal(isOriginalPost(newer.find(item => item.id === 'retweet')), false);
  assert.equal(isOriginalPost(newer.find(item => item.id === 'reply-meta')), false);
  assert.deepEqual(Object.keys(selectLlmItems(LATEST_FIVE, NOW)[0]).sort(), ['createdMs', 'id', 'text']);
});

test('batch request sends Beijing post times and top-level text only', () => {
  const decorated = LATEST_FIVE.map(item => ({
    ...item,
    likes: 999, replying_to: null, quoted: { text: 'QUOTED PRIVATE MARKER' },
    rss: { rawXml: '<item>RSS-ONLY-MARKER</item>', descriptionHtml: '<p>HTML-ONLY-MARKER</p>' },
  }));
  const messages = buildLlmMessages(selectLlmItems(decorated, NOW), CFG);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, LLM_SYSTEM_PROMPT);
  const user = messages[1].content;
  assert.match(user, /请逐条判断以下 5 条推文/);
  assert.match(user, /\[1\]\n发布时间：2026-12-31 12:13（北京时间，UTC\+8）\n正文：\nI want to say/);
  assert.match(user, /\[4\]\n发布时间：2027-01-01 06:10（北京时间，UTC\+8）\n正文：\n5pm PST/);
  assert.match(user, /\[5\]\n发布时间：2027-01-01 09:10（北京时间，UTC\+8）/);
  for (let i = 1; i <= 5; i++) assert.match(user, new RegExp(i + '：YYYY-MM-DD HH:mm 或 没有'));
  for (const forbidden of ['2138759663550452084', '999', 'QUOTED', 'RSS-ONLY', 'HTML-ONLY']) {
    assert.equal(user.includes(forbidden), false, 'must not send ' + forbidden);
  }
  assert.equal(beijingStamp(Date.parse('2026-12-31T22:10:14Z')), '2027-01-01 06:10');
  assert.equal(LLM_SYSTEM_PROMPT.includes('例如北京时间 2027-01-01 06:10'), true);
  assert.equal(LLM_SYSTEM_PROMPT.includes('下一次该钟点') || LLM_SYSTEM_PROMPT.includes('次日该钟点'), true);
});

test('Chinese and strict answers parse as Beijing wall time', () => {
  assert.deepEqual(parseLlmTimeAnswer('2027-01-02 09:00'), {
    kind: 'time', raw: '2027-01-02 09:00', time: '2027-01-02 09:00', at: Date.parse('2027-01-02T01:00:00Z'),
  });
  assert.equal(parseLlmTimeAnswer('北京时间：2027年1月2日 09:00前').at, Date.parse('2027-01-02T01:00:00Z'));
  assert.equal(parseLlmTimeAnswer('“2027-01-02 09:00（北京时间）”').time, '2027-01-02 09:00');
  assert.equal(parseLlmTimeAnswer('没有').kind, 'none');
  assert.equal(parseLlmTimeAnswer('None').kind, 'none');
  for (const bad of ['', 'tomorrow 5pm', '2027-02-30 09:00', '2027-01-02 25:00', '2027-01-02']) {
    assert.throws(() => parseLlmTimeAnswer(bad), /LLM returned/);
  }
});

test('batch parser accepts numbered lines and rejects missing or invalid lines with raw text', () => {
  const parsed = parseLlmBatchAnswer('```text\n1：没有\n2：2027-01-02 09:00\n3：北京时间：2027年1月3日 08:30前\n```', 3);
  assert.equal(parsed.results.length, 3);
  assert.equal(parsed.results[0].kind, 'none');
  assert.equal(parsed.results[1].time, '2027-01-02 09:00');
  assert.equal(parsed.results[2].at, Date.parse('2027-01-03T00:30:00Z'));
  const byPosition = parseLlmBatchAnswer('2027-01-02 09:00\n没有', 2);
  assert.equal(byPosition.results[0].kind, 'time');
  assert.equal(byPosition.results[1].kind, 'none');
  assert.throws(() => parseLlmBatchAnswer('1：没有\n3：2027-01-02 09:00', 2), error => {
    assert.match(error.message, /incomplete/);
    assert.equal(error.rawResponse, '1：没有\n3：2027-01-02 09:00');
    return true;
  });
  assert.throws(() => parseLlmBatchAnswer('1：没有\n2：明天下午', 2), error => {
    assert.match(error.message, /invalid reset time/);
    assert.match(error.rawResponse, /明天下午/);
    return true;
  });
});

test('Chat Completions parser supports string and content-array messages', () => {
  assert.equal(parseChatCompletion({ choices: [{ message: { content: ' 1：没有 ' } }] }).content, '1：没有');
  assert.equal(parseChatCompletion({ choices: [{ message: { content: [{ type: 'text', text: '1：没有' }] } }] }).content, '1：没有');
  assert.throws(() => parseChatCompletion('{}'), /no message content/);
  assert.throws(() => parseChatCompletion({ choices: [] }), /no message content/);
});

test('5pm PST becomes a new reset at 2027-01-02 09:00 Beijing and is exposed for display', async () => {
  const result = await analyze(LATEST_FIVE, LATEST_ANSWER);
  assert.equal(result.calls.length, 1);
  assert.equal(result.meta.enabled, true);
  assert.equal(result.meta.status, 'ok');
  assert.equal(result.meta.cached, false);
  assert.equal(result.meta.model, 'gateway-test-model');
  assert.equal(result.meta.rawResponse, LATEST_ANSWER);
  assert.equal(result.analysis.parser, 'llm');
  assert.deepEqual(result.meta.results.map(item => item.index), [1, 2, 3, 4, 5]);
  assert.deepEqual(result.meta.results.map(item => item.id), LATEST_FIVE.map(item => item.id));
  assert.deepEqual(result.meta.results.map(item => item.kind), ['none', 'none', 'none', 'time', 'none']);
  assert.equal(result.meta.results[3].time, '2027-01-02 09:00');
  assert.equal(result.meta.results[3].at, Date.parse('2027-01-02T01:00:00Z'));
  assert.equal(result.meta.results[3].raw, '2027-01-02 09:00');
  assert.equal(result.meta.results[3].text, '5pm PST');
  assert.equal(result.meta.results[3].createdMs, Date.parse('2026-12-31T22:10:14Z'));

  const cycle = result.analysis.cycles.find(item => item.scheduleTweetId === '2138759663550452084');
  assert.ok(cycle, 'model answer should create the missing reset cycle');
  assert.equal(cycle.scheduledAt, Date.parse('2027-01-02T01:00:00Z'));
  assert.equal(cycle.scheduleLlmCreated, true);
  assert.equal(cycle.scheduleLlmNormalized, true);
  assert.equal(cycle.scheduledRelation, 'at');
  assert.equal(cycle.startAt, null);
  assert.equal(cycle.doneAt, null);
  const event = result.analysis.events.find(item => item.id === '2138759663550452084');
  assert.deepEqual(event.kinds, ['schedule']);
  assert.equal(event.scheduledAt, cycle.scheduledAt);
});

test('rules-only and disabled configurations never call the model', async () => {
  const disabled = await analyze(LATEST_FIVE, LATEST_ANSWER, { ...CFG, llmEnabled: false });
  assert.equal(disabled.calls.length, 0);
  assert.equal(disabled.meta.status, 'disabled');
  assert.equal(disabled.analysis.parser, 'rules');
  assert.equal(disabled.meta.rawResponse, null);
  assert.deepEqual(disabled.meta.results, []);
  assert.equal(disabled.analysis.cycles.some(item => item.scheduleTweetId === '2138759663550452084'), false);

  const unconfigured = await analyze(LATEST_FIVE, LATEST_ANSWER, { ...CFG, 'llmModel': '' });
  assert.equal(unconfigured.calls.length, 0);
  assert.equal(unconfigured.meta.status, 'not_configured');

  const repliesOnly = await analyze([post('r1', '@x hello', '2027-01-01T10:00:00Z')], LATEST_ANSWER);
  assert.equal(repliesOnly.calls.length, 0);
  assert.equal(repliesOnly.meta.status, 'no_input');
  assert.equal(repliesOnly.analysis.parser, 'rules');
});

test('rule schedule evidence uses later model times but not an earlier normalized guess', async () => {
  const spyware = post(
    '2137685978311720999',
    "We thought about shipping some spyware, but instead we're going to stick to the script and ship a reset by 4pm PST. Enjoy.",
    '2026-12-28T23:03:48.000Z',
  );
  const items = [...LATEST_FIVE.slice(1), spyware].sort((a, b) => b.createdMs - a.createdMs);
  const now = Date.parse('2026-12-29T02:23:00Z');
  const canonical = Date.parse('2026-12-30T00:00:00Z');
  const spyIndex = selectLlmItems(items, now).findIndex(item => item.id === spyware.id);
  assert.ok(spyIndex >= 0);

  const earlier = await analyze(items, n => {
    assert.equal(n, 1);
    return selectLlmItems(items, now).map((item, index) => (index === spyIndex ? '2026-12-29 08:00' : '没有')).join('\n');
  }, CFG, null, now);
  assert.equal(earlier.meta.status, 'ok');
  const earlierCycle = earlier.analysis.cycles.find(item => item.scheduleTweetId === spyware.id);
  assert.equal(earlierCycle.scheduledAt, canonical);
  assert.equal(earlier.rules.cycles.find(item => item.scheduleTweetId === spyware.id).scheduledAt, canonical);

  const later = await analyze(items, selectLlmItems(items, now).map((item, index) => (index === spyIndex ? '2026-12-30 09:30' : '没有')).join('\n'), CFG, null, now);
  const laterCycle = later.analysis.cycles.find(item => item.scheduleTweetId === spyware.id);
  assert.equal(laterCycle.scheduledAt, Date.parse('2026-12-30T01:30:00Z'));
  assert.equal(laterCycle.scheduleLlmNormalized, true);
  assert.equal(laterCycle.scheduleLlmSourceTweetId, spyware.id);
  const event = later.analysis.events.find(item => item.id === spyware.id);
  assert.equal(event.scheduledAt, Date.parse('2026-12-30T01:30:00Z'));
});

test('model answers never turn a rule-detected start into a new schedule', async () => {
  const items = [
    post('2136547424890200433', 'Reset lands before 1pm PST today. Hope you have a fabulous day.', '2026-12-25T19:39:35Z'),
    post('2136595292728484104', 'Mostly propagated. Second reset landing tomorrow by 4pm PST. Enjoy the holidays.', '2026-12-25T22:49:48Z'),
    post('2136950463580999714', 'It is time', '2026-12-26T22:21:07Z'),
    post('2136950577896870018', 'Give it 15 mins, should be all set', '2026-12-26T22:21:35Z'),
  ];
  const now = Date.parse('2026-12-26T23:00:00Z');
  const selected = selectLlmItems(items, now);
  const startIndex = selected.findIndex(item => item.id === '2136950463580999714');
  assert.ok(startIndex >= 0);
  const timeForStart = selected.map((item, index) => (index === startIndex ? '2026-12-27 08:00' : '没有')).join('\n');
  const result = await analyze(items, timeForStart, CFG, null, now);
  assert.equal(result.meta.status, 'ok');
  assert.equal(result.meta.results[startIndex].id, '2136950463580999714');
  assert.equal(result.meta.results[startIndex].kind, 'time');
  assert.ok(result.rules.cycles.some(item => item.startTweetId === '2136950463580999714'));
  assert.equal(result.analysis.cycles.length, result.rules.cycles.length);
  assert.equal(result.analysis.cycles.some(item => item.scheduleTweetId === '2136950463580999714'), false);
  const event = result.analysis.events.find(item => item.id === '2136950463580999714');
  assert.ok(event.kinds.includes('start'));
  assert.equal(event.scheduledAt, undefined);
});

test('batch cache reuses answers when metadata changes and invalidates on post or model changes', async () => {
  let count = 0;
  const answer = () => { count++; return count === 1 ? LATEST_ANSWER : '1：没有\n2：没有\n3：没有\n4：2027-01-03 09:00\n5：没有'; };
  const first = await analyze(LATEST_FIVE, answer, CFG, null, NOW);
  assert.equal(first.calls.length, 1);
  assert.equal(first.meta.cached, false);
  assert.equal(first.meta.updatedAt, NOW);
  const initialUpdatedAt = first.meta.updatedAt;

  const changedMetrics = LATEST_FIVE.map(item => ({ ...item, likes: item.likes === 123 ? 124 : 123, replies: 42, media: [{ x: 1 }], rss: { rawXml: 'changed' } }));
  const second = await analyze(changedMetrics, answer, CFG, first.cache, NOW + 5 * 60 * 1000);
  assert.equal(second.calls.length, 0);
  assert.equal(second.meta.cached, true);
  assert.equal(second.meta.updatedAt, initialUpdatedAt);
  assert.equal(second.meta.rawResponse, LATEST_ANSWER);
  assert.equal(second.meta.results.length, 5);
  assert.equal(second.meta.results[3].time, '2027-01-02 09:00');
  assert.equal(second.analysis.cycles.some(item => item.scheduleTweetId === '2138759663550452084'), true);

  const changedText = changedMetrics.map(item => item.id === '2138759663550452084' ? { ...item, text: '6pm PST' } : item);
  const third = await analyze(changedText, answer, CFG, second.cache, NOW + 10 * 60 * 1000);
  assert.equal(third.calls.length, 1);
  assert.equal(third.meta.cached, false);
  assert.equal(third.meta.updatedAt, NOW + 10 * 60 * 1000);
  assert.equal(third.meta.results[3].time, '2027-01-03 09:00');

  const changedModel = { ...CFG, 'llmModel': 'other/model' };
  const fourth = await analyze(changedText, answer, changedModel, third.cache, NOW + 5 * 60 * 1000);
  assert.equal(fourth.calls.length, 1);
  assert.equal(fourth.meta.cached, false);
  assert.notEqual(fourth.cache.key, third.cache.key);
  assert.equal(llmConfigFingerprint(CFG) === llmConfigFingerprint(changedModel), false);
});

test('invalid model output falls back to rules while retaining the raw response', async () => {
  const incomplete = await analyze(LATEST_FIVE, '1：没有\n4：2027-01-02 09:00');
  assert.equal(incomplete.meta.status, 'error');
  assert.match(incomplete.meta.error, /incomplete/);
  assert.equal(incomplete.meta.rawResponse, '1：没有\n4：2027-01-02 09:00');
  assert.deepEqual(incomplete.meta.results, []);
  assert.equal(incomplete.analysis.parser, 'rules');
  assert.equal(incomplete.analysis.cycles.some(item => item.scheduleTweetId === '2138759663550452084'), false);

  const tooFar = await analyze(LATEST_FIVE, '1：没有\n2：没有\n3：没有\n4：2030-01-01 09:00\n5：没有');
  assert.equal(tooFar.meta.status, 'error');
  assert.match(tooFar.meta.error, /too far/);
  assert.equal(tooFar.meta.rawResponse, '1：没有\n2：没有\n3：没有\n4：2030-01-01 09:00\n5：没有');
  assert.equal(tooFar.analysis.parser, 'rules');

  const network = await analyze(LATEST_FIVE, new Error('gateway timeout'));
  assert.equal(network.meta.status, 'error');
  assert.equal(network.meta.error, 'gateway timeout');
  assert.equal(network.meta.rawResponse, null);
  assert.equal(network.analysis.parser, 'rules');
});

test('configuration reads the Magpie gateway fields and ignores legacy manual keys', () => {
  assert.deepEqual(llmConfigFromOptions({ ...CFG, baseUrl: 'https://wrong.example', model: 'wrong/model', apiKey: 'wrong' }), {
    enabled: true, provider: 'codex', baseUrl: 'http://127.0.0.1:3425/v1', model: 'test/model', apiKey: 'magpie',
  });
  assert.equal(llmConfigFromOptions({ 'llmModel': 'source/model' }).model, 'source/model');
  assert.equal(llmConfigFromOptions({ model: 'plain/model' }).model, 'plain/model');
});

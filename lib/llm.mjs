// Optional LLM-assisted timing for ChatGPT reset announcements.
// The host sends the publication time and top-level text of the latest five
// original posts to the model. The model returns one Beijing time (or none)
// for each post. Its answer is shown in the panel and can add a missing reset
// schedule; deterministic rules still identify starts, progress and completions.
import { createHash } from 'node:crypto';
import { HOUR, ZONE, parseScheduleTiming } from './parser.mjs';

export const LLM_PROMPT_VERSION = 8;
export const LLM_LATEST_COUNT = 5;
export const LLM_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const DAY = 24 * HOUR;
const BEIJING_OFFSET_MS = 8 * HOUR;
const MIN_TARGET_MS = -14 * DAY;
const MAX_TARGET_MS = 90 * DAY;
const MAX_RAW_RESPONSE = 4000;

function sha256(value, length = 32) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, length);
}

export function llmConfigFromOptions(options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  const baseUrl = String(source.llmBaseUrl ?? source.baseUrl ?? '').trim().replace(/\/+$/, '');
  return {
    enabled: source.llmEnabled === true || source.llmEnabled === 'true' || source.enabled === true,
    provider: String(source.llmProvider ?? source.provider ?? '').trim(),
    baseUrl,
    model: String(source.llmModel ?? source.model ?? '').trim(),
    apiKey: String(source.llmApiKey ?? source.apiKey ?? '').trim(),
  };
}

export function isLlmConfigured(config) {
  return Boolean(config && config.enabled && config.baseUrl && config.model);
}

export function chatEndpointFor(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/chat\/completions$/i.test(base)) return base;
  return base + '/chat/completions';
}

export function llmConfigFingerprint(options = {}) {
  const config = llmConfigFromOptions(options);
  return sha256(JSON.stringify({
    prompt: LLM_PROMPT_VERSION,
    enabled: config.enabled,
    provider: config.provider,
    baseUrl: config.baseUrl,
    endpoint: chatEndpointFor(config.baseUrl),
    model: config.model,
    apiKey: config.apiKey,
  }), 24);
}

export function llmOptionsFingerprint(options = {}) {
  const config = llmConfigFromOptions(options);
  return sha256(JSON.stringify({
    prompt: LLM_PROMPT_VERSION,
    enabled: config.enabled,
    provider: config.provider,
    model: config.model,
  }), 24);
}

export function llmTweetFacts(item) {
  const createdMs = Number.isFinite(item?.createdMs) ? item.createdMs : Date.parse(item?.createdAt);
  return {
    id: String(item?.id ?? ''),
    text: String(item?.text ?? '').trim(),
    createdMs,
  };
}

// Only original top-level posts are sent: @replies and retweets are skipped.
// FxTwitter RSS does not expose reply metadata, but reply text always starts
// with the addressed @handle in the merged feed used by this plugin.
export function isOriginalPost(item) {
  const text = String(item?.text ?? '').trim();
  if (/^@[A-Za-z0-9_]+/.test(text)) return false;
  if (/^RT\s+@/i.test(text)) return false;
  if (item?.replying_to || item?.replyingTo || item?.reply_to) return false;
  return true;
}

export function selectLlmItems(items, now = Date.now(), limit = LLM_LATEST_COUNT) {
  const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : LLM_LATEST_COUNT;
  return [...(items || [])]
    .filter(item => isOriginalPost(item))
    .map(llmTweetFacts)
    .filter(item => item.id && item.text && Number.isFinite(item.createdMs))
    .filter(item => item.createdMs <= now)
    .sort((a, b) => b.createdMs - a.createdMs || b.id.localeCompare(a.id))
    .slice(0, count)
    .sort((a, b) => a.createdMs - b.createdMs || a.id.localeCompare(b.id));
}

export const LLM_SYSTEM_PROMPT = [
  '你在从 @thsottiaux 的公开推文里提取 ChatGPT 重置时间。',
  '用户会按发布时间从早到晚给出最近 5 条原创推文，每条带有编号、北京时间（UTC+8）发布时间和正文。请逐条判断该推文是否宣布了一次 ChatGPT 重置的时间或最晚完成时间。',
  '@thsottiaux 单独发一个太平洋钟点（例如“5pm PST”）通常就是重置时间；提到 usage reset 或 reset 的公告也按它给出的时间判断。闲聊、产品更新、banked reset，以及事后说重置已经完成的总结，不算新的重置时间，返回“没有”。',
  '正文有 today/tonight/tomorrow 或具体日期时，按推文发布时间、正文和同一批上下文理解，再换算成北京时间（UTC+8）。',
  '如果正文没有日期词，只给出带 PST/PDT/PT/Pacific 的钟点（例如“5pm PST”或“ship a reset by 4pm PST”），按发布时刻所在太平洋日期的次日该钟点理解，即使发布当天该钟点还没到；不要按发布当天。然后换算成北京时间（UTC+8）。例如北京时间 2027-01-01 06:10（太平洋时间 2026-12-31 14:10）的“5pm PST”指太平洋时间 2027-01-01 17:00，即北京时间 2027-01-02 09:00。',
  '正文没有给出重置时间或截止时间时，不要推测发布时间、引用内容或完成时间。',
  '每一条输入都必须返回一行，序号与输入一致，只写 YYYY-MM-DD HH:mm 或 没有。格式示例：',
  '1：YYYY-MM-DD HH:mm',
  '2：没有',
  '不要解释、前缀、后缀、标点或 Markdown 代码围栏。',
].join('\n');

const BEIJING_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function pad2(value) {
  return String(value).padStart(2, '0');
}

export function beijingStamp(ms) {
  const parts = BEIJING_FORMAT.formatToParts(new Date(ms));
  const pick = type => parts.find(part => part.type === type)?.value || '';
  return pick('year') + '-' + pick('month') + '-' + pick('day') + ' ' + pick('hour') + ':' + pick('minute');
}

// The model receives only an index, publication time (Beijing, UTC+8) and
// top-level text for each post. No tweet id, feed metadata, metrics, quoted
// content or RSS/API fields are sent.
export function buildLlmMessages(items) {
  const list = Array.isArray(items) ? items : [items];
  const facts = list.map(llmTweetFacts);
  const posts = facts.map((item, index) =>
    '[' + (index + 1) + ']\n发布时间：' + beijingStamp(item.createdMs) + '（北京时间，UTC+8）\n正文：\n' + item.text
  ).join('\n\n');
  const format = facts.map((_, index) => (index + 1) + '：YYYY-MM-DD HH:mm 或 没有').join('\n');
  const user = '请逐条判断以下 ' + facts.length + ' 条推文：\n\n' + posts + '\n\n按编号逐行返回：\n' + format;
  return [
    { role: 'system', content: LLM_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ];
}

export function parseChatCompletion(payload) {
  let data = payload;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { throw new Error('LLM endpoint returned invalid JSON'); }
  }
  if (!data || typeof data !== 'object') throw new Error('LLM endpoint returned an empty response');
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  let content = choice?.message?.content ?? choice?.text ?? '';
  if (Array.isArray(content)) {
    content = content.map(part => typeof part === 'string' ? part : (part?.text || '')).join('');
  }
  if (typeof content !== 'string' || !content.trim()) throw new Error('LLM response has no message content');
  return {
    content: content.trim(),
    model: data.model ? String(data.model) : null,
    usage: data.usage && typeof data.usage === 'object' ? data.usage : null,
  };
}

// Accepts the strict answer or common harmless variants such as Chinese date
// punctuation and a trailing "前". The value is interpreted as Beijing wall
// time (UTC+8); no timezone conversion is guessed from the model's answer.
export function parseLlmTimeAnswer(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('LLM returned an empty response');
  let source = raw.replace(/^\s*```[a-z]*\s*\n?/i, '').replace(/\s*\n?\s*```\s*$/, '').trim();
  if ((source.startsWith('"') && source.endsWith('"')) || (source.startsWith('“') && source.endsWith('”'))) {
    source = source.slice(1, -1).trim();
  }
  const quiet = source.replace(/[。.!！]+$/g, '').trim();
  if (/^(?:没有|无|none|n\/a)$/i.test(quiet)) {
    return { kind: 'none', raw, time: null, at: null };
  }
  let normalized = source.replace(/^北京时间\s*[:：]?\s*/g, '');
  normalized = normalized.replace(/\s*[（(]\s*北京时间\s*[)）]\s*$/g, '');
  normalized = normalized.replace(/\s*北京时间\s*$/g, '');
  normalized = normalized.replace(/\s*(?:之前|以前|前|左右|约)$/g, '').trim();
  const match = /^(\d{4})\s*(?:[-/.]|年)\s*(\d{1,2})\s*(?:[-/.]|月)\s*(\d{1,2})\s*日?\s*(?:[T\s]+)?\s*(\d{1,2})\s*[:：时点]\s*(\d{1,2})\s*分?(?:\s*:\s*\d{1,2})?$/.exec(normalized);
  if (!match) throw new Error('LLM returned an invalid reset time');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
    || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error('LLM returned an invalid reset time');
  }
  const at = Date.UTC(year, month - 1, day, hour, minute) - BEIJING_OFFSET_MS;
  const canonical = year + '-' + pad2(month) + '-' + pad2(day) + ' ' + pad2(hour) + ':' + pad2(minute);
  return { kind: 'time', raw, time: canonical, at };
}

function rawError(message, raw) {
  const error = new Error(message);
  if (raw) error.rawResponse = String(raw).slice(0, MAX_RAW_RESPONSE);
  return error;
}

// Parse the numbered, one-answer-per-line response required by the prompt.
export function parseLlmBatchAnswer(text, count) {
  const raw = String(text ?? '').trim();
  if (!raw) throw rawError('LLM returned an empty response', raw);
  let source = raw.replace(/^\s*```[a-z]*\s*\n?/i, '').replace(/\s*\n?\s*```\s*$/, '').trim();
  source = source.replace(/^"|"$/g, '').replace(/^“|”$/g, '').trim();
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const results = new Array(count).fill(null);
  const loose = [];
  for (const line of lines) {
    const match = /^(?:[-*•]\s*)?(?:推文\s*)?(?:#|\[)?(\d{1,3})(?:\])?\s*(?:[:：、.．)）]|[-–—]\s+|\s+)\s*(.+)$/u.exec(line);
    const index = match ? Number(match[1]) : 0;
    if (match && index >= 1 && index <= count && results[index - 1] == null) {
      try {
        results[index - 1] = parseLlmTimeAnswer(match[2]);
      } catch (error) {
        throw rawError(error.message, raw);
      }
    } else {
      loose.push(line);
    }
  }
  if (results.some(result => result == null) && loose.length === count && results.every(result => result == null)) {
    try {
      loose.forEach((line, index) => { results[index] = parseLlmTimeAnswer(line); });
    } catch (error) {
      throw rawError(error.message, raw);
    }
  }
  if (results.some(result => result == null)) {
    throw rawError('LLM returned incomplete results', raw);
  }
  return { kind: 'batch', raw, results: results.map(result => ({
    kind: result.kind, time: result.time, at: result.at, raw: result.raw.slice(0, 160),
  })) };
}

function validResult(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.kind === 'none') return true;
  return result.kind === 'time' && Number.isFinite(result.at) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(String(result.time || ''));
}

function validBatchEntry(entry, key, facts) {
  if (!entry || entry.key !== key || !Array.isArray(entry.results) || entry.results.length !== facts.length) return false;
  return entry.results.every((result, index) => result && result.id === facts[index].id && validResult(result.result));
}

function batchCacheKey(facts, configHash) {
  return sha256(JSON.stringify({
    configHash,
    prompt: LLM_PROMPT_VERSION,
    system: LLM_SYSTEM_PROMPT,
    posts: facts.map(item => ({ text: item.text, publishedAt: item.createdMs })),
  }), 32);
}

function cloneRules(ruleAnalysis, now) {
  return {
    zone: ruleAnalysis?.zone || ZONE,
    generatedAt: now,
    parser: 'rules',
    cycles: structuredClone(ruleAnalysis?.cycles || []),
    events: structuredClone(ruleAnalysis?.events || []),
  };
}

function cycleScheduleTweetIds(cycle) {
  const ids = [];
  const push = id => { if (id && !ids.includes(String(id))) ids.push(String(id)); };
  push(cycle.scheduleTweetId);
  push(cycle.schedule?.tweetId);
  for (const update of [...(cycle.scheduleUpdates || [])].sort((a, b) => (b.tweetAt ?? 0) - (a.tweetAt ?? 0))) push(update.tweetId);
  return ids;
}

function relationForBareText(text) {
  return /\b(?:by|before)\b/i.test(String(text || '')) ? 'by' : 'at';
}

function modelCycle(facts, result, nextIndex, now) {
  const relation = relationForBareText(facts.text);
  return {
    id: 'cycle-' + nextIndex + '-' + facts.id,
    schedule: {
      at: result.at, precision: 'exact', relation,
      relativeDay: null, timeZone: ZONE,
      tweetId: facts.id, tweetAt: facts.createdMs, text: facts.text,
    },
    scheduledAt: result.at,
    scheduledPrecision: 'exact',
    scheduledRelation: relation,
    scheduleRelativeDay: null,
    scheduleTweetId: facts.id,
    scheduleTweetAt: facts.createdMs,
    scheduleText: facts.text,
    scheduleLlmNormalized: true,
    scheduleLlmCreated: true,
    scheduleLlmSourceTweetId: facts.id,
    startAt: null, startTweetId: null, startTweetAt: null, startText: null, startKind: null,
    durationMinutes: null, durationTweetId: null, expectedDoneRange: null, expectedDoneAt: null,
    doneAt: null, doneKind: null, doneTweetId: null, doneTweetAt: null, doneText: null,
    mostlyAt: null, mostlyTweetId: null,
    updatedAt: Math.max(now || 0, facts.createdMs),
  };
}

// Use model answers for schedule evidence already found by the rules, and let
// a valid answer create a missing schedule when the rules recognized nothing
// (for example a standalone "5pm PST" post). Never override a rule-detected
// start/done lifecycle event with a new schedule.
function applyLlmResults(ruleAnalysis, entries, factsById, now) {
  const analysis = cloneRules(ruleAnalysis, now);
  const eventsById = new Map(analysis.events.map(event => [String(event.id), event]));
  for (const cycle of analysis.cycles) {
    if (!cycle.schedule) continue;
    const ordered = cycleScheduleTweetIds(cycle);
    let chosen = null;
    let chosenId = null;
    for (const id of ordered) {
      const result = entries.get(id)?.result;
      if (!result || result.kind !== 'time' || !Number.isFinite(result.at)) continue;
      const facts = factsById.get(id);
      const canonical = facts ? parseScheduleTiming(facts.text, facts.createdMs) : null;
      if (canonical?.inferredNextDay && canonical.at != null && result.at < canonical.at) continue;
      chosen = result;
      chosenId = id;
      break;
    }
    if (!chosen) continue;
    const relation = ['by', 'before', 'around', 'at'].includes(cycle.scheduledRelation) ? cycle.scheduledRelation : 'by';
    cycle.scheduledAt = chosen.at;
    cycle.scheduledPrecision = 'exact';
    cycle.scheduledRelation = relation;
    cycle.schedule.at = chosen.at;
    cycle.schedule.precision = 'exact';
    cycle.schedule.relation = relation;
    cycle.schedule.timeZone = ZONE;
    cycle.scheduleLlmNormalized = true;
    cycle.scheduleLlmSourceTweetId = chosenId;
    const update = (cycle.scheduleUpdates || []).find(item => String(item.tweetId) === chosenId);
    if (update) {
      update.at = chosen.at;
      update.precision = 'exact';
      update.relation = relation;
    }
    const event = eventsById.get(chosenId);
    if (event) {
      event.scheduledAt = chosen.at;
      event.schedulePrecision = 'exact';
      event.scheduleRelation = relation;
      event.scheduleLlmNormalized = true;
    }
  }

  const scheduledIds = new Set();
  for (const cycle of analysis.cycles) {
    for (const id of cycleScheduleTweetIds(cycle)) scheduledIds.add(id);
  }
  for (const [id, entry] of entries) {
    const result = entry?.result;
    if (!result || result.kind !== 'time' || !Number.isFinite(result.at)) continue;
    const facts = factsById.get(id);
    if (!facts || scheduledIds.has(id)) continue;
    const existingEvent = eventsById.get(id);
    if (existingEvent && (existingEvent.kinds || []).some(kind => kind !== 'schedule')) continue;
    if (existingEvent && (existingEvent.kinds || []).includes('schedule')) continue;
    const nextIndex = analysis.cycles.length + 1;
    const cycle = modelCycle(facts, result, nextIndex, now);
    analysis.cycles.push(cycle);
    const relation = cycle.scheduledRelation;
    const event = existingEvent || {
      id: facts.id,
      url: 'https://x.com/thsottiaux/status/' + facts.id,
      createdAt: new Date(facts.createdMs).toISOString(),
      createdMs: facts.createdMs,
      text: facts.text,
      kinds: [],
    };
    if (!event.kinds.includes('schedule')) event.kinds.push('schedule');
    event.scheduledAt = result.at;
    event.schedulePrecision = 'exact';
    event.scheduleRelation = relation;
    event.scheduleRelativeDay = null;
    event.scheduleLlmNormalized = true;
    event.scheduleLlmCreated = true;
    if (!existingEvent) analysis.events.push(event);
    scheduledIds.add(id);
  }
  const anchor = cycle => cycle.scheduleTweetAt ?? cycle.startTweetAt ?? cycle.doneTweetAt ?? 0;
  analysis.cycles.sort((a, b) => anchor(a) - anchor(b) || a.id.localeCompare(b.id));
  analysis.events.sort((a, b) => (b.createdMs ?? 0) - (a.createdMs ?? 0) || String(a.id).localeCompare(String(b.id)));
  return { zone: analysis.zone, generatedAt: now, parser: 'llm', cycles: analysis.cycles, events: analysis.events };
}

function metaResults(facts, results) {
  return facts.map((item, index) => ({
    index: index + 1,
    id: item.id,
    text: item.text,
    createdMs: item.createdMs,
    kind: results[index].kind,
    time: results[index].time,
    at: results[index].at,
    raw: results[index].raw,
  }));
}

// Analyze posts with optional LLM assistance. callModel(messages, config) is
// supplied by the host and returns a parsed Chat Completions response.
export async function analyzeWithLlm({
  items,
  now = Date.now(),
  ruleAnalysis,
  llmOptions,
  optionsHash = null,
  previousCache = null,
  callModel,
}) {
  const rules = ruleAnalysis || { zone: ZONE, generatedAt: now, parser: 'rules', cycles: [], events: [] };
  const config = llmConfigFromOptions(llmOptions);
  const configHash = llmConfigFingerprint(llmOptions);
  const prior = previousCache && previousCache.version === 3 && previousCache.entry ? previousCache : null;
  const baseMeta = {
    enabled: config.enabled,
    provider: config.provider || null,
    status: 'disabled',
    cached: false,
    model: config.model || null,
    error: null,
    updatedAt: now,
    configHash,
    optionsHash: optionsHash || llmOptionsFingerprint(llmOptions),
    rawResponse: null,
    results: [],
  };
  const rulesOnly = (meta = baseMeta, cache = prior) => ({
    analysis: { zone: rules.zone || ZONE, generatedAt: now, parser: 'rules', cycles: rules.cycles || [], events: rules.events || [] },
    meta,
    cache,
  });

  if (!config.enabled) return rulesOnly({ ...baseMeta, enabled: false, status: 'disabled' }, prior);
  if (!isLlmConfigured(config)) {
    return rulesOnly({
      ...baseMeta,
      status: 'not_configured',
      error: !config.baseUrl ? 'Magpie gateway address is required' : 'No model is available from the Magpie gateway',
    }, prior);
  }

  const selected = selectLlmItems(items, now, LLM_LATEST_COUNT);
  if (!selected.length) {
    return {
      analysis: { ...cloneRules(rules, now), parser: 'rules' },
      meta: { ...baseMeta, status: 'no_input' },
      cache: prior,
    };
  }

  const key = batchCacheKey(selected, configHash);
  const factsById = new Map(selected.map(item => [item.id, item]));
  let entry = null;
  let modelName = prior?.model || config.model || null;
  const cached = validBatchEntry(prior?.entry, key, selected);
  if (cached) {
    entry = prior.entry;
    if (entry.model) modelName = entry.model;
  } else {
    if (typeof callModel !== 'function') {
      return rulesOnly({ ...baseMeta, status: 'error', error: 'LLM call is not available' }, prior);
    }
    let completion = null;
    try {
      const messages = buildLlmMessages(selected);
      const response = await callModel(messages, config);
      completion = parseChatCompletion(response);
      const parsed = parseLlmBatchAnswer(completion.content, selected.length);
      parsed.results.forEach((result, index) => {
        if (!validResult(result)) throw rawError('LLM returned an invalid reset time', completion.content);
        const facts = selected[index];
        if (result.kind === 'time' && (result.at < facts.createdMs + MIN_TARGET_MS || result.at > facts.createdMs + MAX_TARGET_MS)) {
          throw rawError('LLM returned a reset time too far from the post', completion.content);
        }
      });
      if (completion.model) modelName = completion.model;
      entry = {
        key,
        model: completion.model || config.model || null,
        rawResponse: completion.content.slice(0, MAX_RAW_RESPONSE),
        results: selected.map((facts, index) => ({ id: facts.id, result: parsed.results[index] })),
      };
    } catch (error) {
      return rulesOnly({
        ...baseMeta,
        status: 'error',
        error: String(error?.message || error || 'LLM request failed').slice(0, 400),
        rawResponse: error?.rawResponse || null,
      }, prior);
    }
  }

  const results = entry.results.map(item => item.result);
  const entries = new Map(entry.results.map((item, index) => [item.id, { facts: selected[index], result: item.result }]));
  const cache = {
    version: 3, configHash,
    model: entry.model || modelName || config.model || null,
    updatedAt: cached ? (prior?.updatedAt || now) : now,
    key, entry,
  };
  return {
    analysis: applyLlmResults(rules, entries, factsById, now),
    meta: {
      ...baseMeta,
      status: 'ok',
      cached,
      model: entry.model || modelName || config.model || null,
      updatedAt: cached ? (prior?.updatedAt || now) : now,
      rawResponse: entry.rawResponse,
      results: metaResults(selected, results),
    },
    cache,
  };
}

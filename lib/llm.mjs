// Optional LLM-backed reset parsing for @thsottiaux tweets.
// The host makes the HTTP request; this module owns the prompt, response
// validation and the merge with the deterministic parser. Pure enough for
// node:test outside Magpie.
import { createHash } from 'node:crypto';
import {
  ZONE,
  MINUTE,
  HOUR,
  localDateKey,
  zonedToUtc,
  endOfLocalDay,
  inheritDayClock,
} from './parser.mjs';

export const LLM_PROMPT_VERSION = 5;
// Only the newest tweets are sent to the model. Older history is still parsed
// by the deterministic rules so the panel keeps its timeline.
export const LLM_LATEST_COUNT = 20;
export const LLM_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const DAY = 24 * HOUR;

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

// Accept either an origin with /v1 or a full /chat/completions endpoint.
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

// Fingerprint of the user-facing selection only. The host uses this to notice
// settings changes without knowing which model the gateway will auto-pick.
export function llmOptionsFingerprint(options = {}) {
  const config = llmConfigFromOptions(options);
  return sha256(JSON.stringify({
    prompt: LLM_PROMPT_VERSION,
    enabled: config.enabled,
    provider: config.provider,
    model: config.model,
  }), 24);
}

export function selectLlmItems(items, now = Date.now(), limit = LLM_LATEST_COUNT) {
  const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : LLM_LATEST_COUNT;
  return [...(items || [])]
    .map(raw => {
      const createdMs = Number.isFinite(raw?.createdMs) ? raw.createdMs : Date.parse(raw?.createdAt);
      const text = String(raw?.text ?? '').trim();
      if (!raw?.id || !text || !Number.isFinite(createdMs)) return null;
      // Pass the complete record to the model: keep every RSS/API field and
      // any extra metadata, only normalising the fields used for ordering.
      return {
        ...raw,
        id: String(raw.id),
        text,
        createdMs,
        createdAt: new Date(createdMs).toISOString(),
      };
    })
    .filter(Boolean)
    .filter(item => item.createdMs <= now)
    .sort((a, b) => b.createdMs - a.createdMs || b.id.localeCompare(a.id))
    .slice(0, count)
    .sort((a, b) => a.createdMs - b.createdMs || a.id.localeCompare(b.id));
}

function pacificStamp(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(new Date(ms));
  const pick = type => parts.find(part => part.type === type)?.value || '';
  return pick('year') + '-' + pick('month') + '-' + pick('day') + ' ' + pick('hour') + ':' + pick('minute') + ' ' + pick('timeZoneName');
}

export const LLM_SYSTEM_PROMPT = [
  'You extract ChatGPT usage reset events from public posts by @thsottiaux.',
  'Return only a JSON object, with no Markdown fences or commentary.',
  'Timezone rule: all schedule/start date and time fields are Pacific local time (America/Los_Angeles), not UTC. Each tweet includes its id, top-level post text, and publication time in UTC and Pacific.',
  'Each tweet contains only @thsottiaux\'s own top-level post text and its publication time. Interaction counts, reposts, media, quoted/reply metadata, profile details and other RSS/API bookkeeping are deliberately excluded because they do not define whether or when a reset happens.',
  'Only use the supplied @thsottiaux post text (including the supplied top-level posts that are his own replies) as reset commitments or evidence. Quoted content from other accounts is not included; never invent or infer an announcement, promise, start, or completion from another account.',
  'Extract actual ChatGPT reset cycles, not general product news, speed updates, ChatGPT Business banked resets, or quoted tweets by other people.',
  'Schema:',
  '{"cycles":[{"schedule":{"tweetId":"<id>","date":"YYYY-MM-DD"|null,"time":"HH:MM"|null,"precision":"exact"|"eod"|"day"|"relative"|"unknown","relation":"by"|"before"|"around"|"at"|"exact","relativeMinutes":null|number}|null,"start":{"tweetId":"<id>","date":"YYYY-MM-DD"|null,"time":"HH:MM"|null}|null,"duration":{"tweetId":"<id>","minMinutes":number,"maxMinutes":number}|null,"done":{"tweetId":"<id>","kind":"explicit"|"mostly"}|null,"confidence":0..1}]}',
  'Rules:',
  '- One cycle = one reset event. If there are two resets, emit two cycles; a tweet can be evidence for a done in one cycle and a schedule in the next cycle.',
  '- Use the latest announcement tweet for a cycle as schedule.tweetId (for example an earlier "tomorrow" later narrowed to "by 4pm PST"). Its schedule date/time must describe the target reset time.',
  '- When a later tweet says only "we reset again tomorrow" immediately after a previous announcement such as "reset by 4pm PST", inherit that previous day\'s clock time for tomorrow: set schedule.date to tomorrow, schedule.time to that clock time ("16:00"), and precision "exact". A schedule that is already in the past is historical; the next upcoming reset must be after now.',
  '- A reset can be announced for an explicit future date such as "January 1" or "on Jan 3"; set schedule.date to that date. Do not restrict announcements to today/tomorrow, and do not copy a previous reset\'s duration onto a newly announced reset.',
  '- schedule.precision: exact for a clock time (e.g. 4pm PST => time "16:00"), eod for "by EOD", day for a date without a time, relative for "in N minutes/hours" (relativeMinutes=N), unknown for a reset mention with no time.',
  '- schedule.relation: by ("lands by 4pm"), before ("before 1pm"), around ("around 4pm"), at ("at 4pm"), or exact; use by/eod defaults when unclear.',
  '- start marks an actual reset beginning ("It is time", "something was pressed", "reset started"), not a planned future start. If the text states the start wall-clock time (e.g. "At 4pm PST today, something was pressed"), fill start.date/time; otherwise set them null so the tweet publication time is used.',
  '- duration comes from an announced duration in minutes attached to that start ("takes 10-15 minutes" => minMinutes 10, maxMinutes 15; "Give it 15 mins" => 15/15).',
  '- done only when the tweet says the reset actually landed/completed/hit 100%. kind="explicit" for landed/done/back to 100%, kind="mostly" for mostly propagated/partially propagated. Never set done from a future promise.',
  '- Every tweetId must be copied exactly from the input tweet ids. Do not invent ids, times, or dates. Omit cycles with no real reset evidence. If there are no reset cycles, return {"cycles":[]}.',
].join('\n');

// Single canonical projection for both the model payload and its cache key.
// Keeping these in sync means a time-only edit cannot silently reuse a cached
// result, while updates to any omitted metadata cannot force a new request.
export function llmTweetFacts(item) {
  const createdMs = Number.isFinite(item.createdMs) ? item.createdMs : Date.parse(item.createdAt);
  return {
    id: String(item.id),
    text: String(item.text ?? '').trim(),
    createdMs,
  };
}

export function buildLlmMessages(selectedItems, now = Date.now()) {
  const tweets = (selectedItems || []).map(item => {
    const facts = llmTweetFacts(item);
    // Reset announcements depend on the post text and its publication time.
    // Keep metrics, media, quote/reply metadata and feed bookkeeping out of the
    // model input so noisy updates cannot alter the parsing or its cache key.
    return {
      id: facts.id,
      text: facts.text,
      utc: new Date(facts.createdMs).toISOString(),
      pacific: pacificStamp(facts.createdMs),
    };
  });
  const payload = {
    nowUtc: new Date(now).toISOString(),
    nowPacific: pacificStamp(now),
    tweets,
  };
  return [
    { role: 'system', content: LLM_SYSTEM_PROMPT },
    { role: 'user', content: JSON.stringify(payload) },
  ];
}

export function extractJsonObject(text) {
  let source = String(text ?? '').trim();
  if (!source) throw new Error('LLM returned an empty response');
  // Some OpenAI-compatible providers still wrap JSON in a code fence.
  if (source.startsWith(String.fromCharCode(96).repeat(3)) && source.endsWith(String.fromCharCode(96).repeat(3))) {
    source = source.slice(3, -3).trim();
    if (/^json\b/i.test(source)) source = source.slice(4).trim();
  }
  const first = source.indexOf('{');
  const last = source.lastIndexOf('}');
  if (first < 0 || last <= first) throw new Error('LLM response did not contain a JSON object');
  try {
    return JSON.parse(source.slice(first, last + 1));
  } catch {
    throw new Error('LLM returned invalid JSON');
  }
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
  const parsed = extractJsonObject(content);
  return {
    parsed,
    content,
    model: data.model ? String(data.model) : null,
    usage: data.usage && typeof data.usage === 'object' ? data.usage : null,
  };
}

function parseDateParts(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return { year, month, day };
}

function parseClockParts(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  let match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (match) {
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 ? { hour, minute } : null;
  }
  match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(text);
  if (!match) return null;
  const hour12 = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  if (hour12 < 1 || hour12 > 12 || minute < 0 || minute > 59) return null;
  let hour = hour12 % 12;
  if (/pm/i.test(match[3])) hour += 12;
  return { hour, minute };
}

function localDateTimeMs(dateValue, timeValue) {
  const date = parseDateParts(dateValue);
  const clock = parseClockParts(timeValue);
  if (!date || !clock) return null;
  const ms = zonedToUtc(date.year, date.month, date.day, clock.hour, clock.minute, 0, ZONE);
  const expected = date.year + '-' + String(date.month).padStart(2, '0') + '-' + String(date.day).padStart(2, '0');
  return localDateKey(ms, ZONE) === expected ? ms : null;
}

function normalizeRelation(value, fallback = 'at') {
  const relation = String(value || '').trim().toLowerCase();
  if (relation === 'exact') return fallback;
  if (relation === 'by' || relation === 'before' || relation === 'around' || relation === 'at') return relation;
  return fallback;
}

function parseSchedulePhase(raw, byId, tweetMs) {
  if (!raw || typeof raw !== 'object') return null;
  const tweetId = String(raw.tweetId ?? '');
  const tweet = byId.get(tweetId);
  if (!tweet) throw new Error('schedule references unknown tweet id ' + (tweetId || '(missing)'));
  let precision = String(raw.precision || 'unknown').trim().toLowerCase();
  if (!['exact', 'eod', 'day', 'relative', 'unknown'].includes(precision)) precision = 'unknown';
  let relation = normalizeRelation(raw.relation, precision === 'exact' ? 'at' : 'by');
  let at = null;
  if (precision === 'exact') {
    at = localDateTimeMs(raw.date, raw.time);
    if (at == null) throw new Error('invalid schedule date/time for tweet ' + tweetId);
    if (at < tweetMs - 14 * DAY || at > tweetMs + 90 * DAY) throw new Error('schedule time is too far from tweet ' + tweetId);
    relation = normalizeRelation(raw.relation, 'at');
  } else if (precision === 'eod' || precision === 'day') {
    const date = parseDateParts(raw.date);
    if (!date) throw new Error('invalid schedule date for tweet ' + tweetId);
    at = endOfLocalDay(date.year, date.month, date.day, ZONE);
    if (at < tweetMs - 14 * DAY || at > tweetMs + 90 * DAY) throw new Error('schedule date is too far from tweet ' + tweetId);
    relation = precision === 'day' ? 'unknown' : normalizeRelation(raw.relation, 'by');
  } else if (precision === 'relative') {
    const minutes = Number(raw.relativeMinutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 10_080) throw new Error('invalid relativeMinutes for tweet ' + tweetId);
    at = tweet.createdMs + Math.round(minutes * MINUTE);
    if (at > tweet.createdMs + 14 * DAY) throw new Error('relative schedule time is too far from tweet ' + tweetId);
    precision = 'relative';
    relation = 'around';
  } else {
    precision = 'unknown';
    relation = 'unknown';
    at = null;
  }
  return {
    at,
    precision,
    relation,
    relativeDay: null,
    timeZone: ZONE,
    tweetId,
    tweetAt: tweet.createdMs,
    text: tweet.text,
  };
}

function parseStartPhase(raw, byId, now) {
  if (!raw || typeof raw !== 'object') return null;
  const tweetId = String(raw.tweetId ?? '');
  const tweet = byId.get(tweetId);
  if (!tweet) throw new Error('start references unknown tweet id ' + (tweetId || '(missing)'));
  let at = tweet.createdMs;
  if (raw.date != null && raw.time != null) {
    const stated = localDateTimeMs(raw.date, raw.time);
    if (stated != null && stated <= now + 5 * MINUTE && Math.abs(stated - tweet.createdMs) <= 12 * HOUR) {
      at = stated;
    }
  }
  return { at, tweetId, tweetAt: tweet.createdMs, text: tweet.text, startKind: 'llm' };
}

function parseDurationPhase(raw, byId) {
  if (!raw || typeof raw !== 'object') return null;
  const tweetId = String(raw.tweetId ?? '');
  const tweet = byId.get(tweetId);
  if (!tweet) throw new Error('duration references unknown tweet id ' + (tweetId || '(missing)'));
  let minMinutes = Math.round(Number(raw.minMinutes));
  let maxMinutes = Math.round(Number(raw.maxMinutes ?? raw.minMinutes));
  if (!Number.isFinite(minMinutes) || !Number.isFinite(maxMinutes)) return null;
  if (minMinutes > maxMinutes) [minMinutes, maxMinutes] = [maxMinutes, minMinutes];
  if (minMinutes < 1 || maxMinutes > 600) return null;
  return { minMinutes, maxMinutes, tweetId, tweetAt: tweet.createdMs };
}

function parseDonePhase(raw, byId) {
  if (!raw || typeof raw !== 'object') return null;
  const tweetId = String(raw.tweetId ?? '');
  const tweet = byId.get(tweetId);
  if (!tweet) throw new Error('done references unknown tweet id ' + (tweetId || '(missing)'));
  const rawKind = String(raw.kind || 'explicit').trim().toLowerCase();
  const kind = rawKind.includes('mostly') || rawKind.includes('partial') ? 'mostly' : 'explicit';
  return { at: tweet.createdMs, kind, tweetId, tweetAt: tweet.createdMs, text: tweet.text };
}

function createLlmCycle(index, anchorId, phases, confidence) {
  const { schedule, start, duration, done } = phases;
  const tweet = schedule ? { id: schedule.tweetId } : start ? { id: start.tweetId } : { id: done.tweetId };
  const cycle = {
    id: 'llm-cycle-' + index + '-' + (anchorId || tweet.id),
    parsedBy: 'llm',
    confidence: confidence == null ? null : confidence,
    schedule: schedule ? {
      at: schedule.at,
      precision: schedule.precision,
      relation: schedule.relation,
      relativeDay: null,
      timeZone: ZONE,
      tweetId: schedule.tweetId,
      tweetAt: schedule.tweetAt,
      text: schedule.text,
    } : null,
    scheduledAt: schedule?.at ?? null,
    scheduledPrecision: schedule?.precision ?? null,
    scheduledRelation: schedule?.relation ?? null,
    scheduleRelativeDay: null,
    scheduleTweetId: schedule?.tweetId ?? null,
    scheduleTweetAt: schedule?.tweetAt ?? null,
    scheduleText: schedule?.text ?? null,
    startAt: start?.at ?? null,
    startTweetId: start?.tweetId ?? null,
    startTweetAt: start?.tweetAt ?? null,
    startText: start?.text ?? null,
    startKind: start?.startKind ?? null,
    durationMinutes: null,
    durationTweetId: null,
    expectedDoneRange: null,
    expectedDoneAt: null,
    doneAt: done?.at ?? null,
    doneKind: done?.kind ?? null,
    doneTweetId: done?.tweetId ?? null,
    doneTweetAt: done?.tweetAt ?? null,
    doneText: done?.text ?? null,
    mostlyAt: done?.kind === 'mostly' ? done.at : null,
    mostlyTweetId: done?.kind === 'mostly' ? done.tweetId : null,
    updatedAt: Math.max(schedule?.tweetAt ?? 0, start?.tweetAt ?? 0, duration?.tweetAt ?? 0, done?.tweetAt ?? 0),
  };
  if (start && duration) {
    const minMs = duration.minMinutes * MINUTE;
    const maxMs = duration.maxMinutes * MINUTE;
    // A later "give it 15 mins" starts its clock when posted; a duration in the
    // start announcement itself starts at the planned press. Mirrors parser.
    const base = duration.tweetAt - start.at > 5 * MINUTE ? duration.tweetAt : start.at;
    cycle.durationMinutes = [duration.minMinutes, duration.maxMinutes];
    cycle.durationTweetId = duration.tweetId;
    cycle.expectedDoneRange = [base + minMs, base + maxMs];
    cycle.expectedDoneAt = base + maxMs;
  }
  return cycle;
}

// A model may emit a day-only schedule for "we reset again tomorrow" even when
// the preceding day's reset was announced "by 4pm PST". Inherit that clock so
// the panel shows an exact target instead of end-of-day. Only a schedule for
// the immediately next Pacific date can inherit, and only from a clock source
// published before the day-only announcement.
function inheritDayScheduleClocks(cycles, priorCycles = []) {
  const sources = [...(priorCycles || []), ...cycles]
    .filter(source => source?.scheduledPrecision === 'exact' && source.scheduledAt != null && source.scheduleTweetAt != null)
    .sort((a, b) => b.scheduledAt - a.scheduledAt);
  for (const cycle of cycles) {
    if (cycle.scheduledPrecision !== 'day' || cycle.scheduledAt == null || !cycle.schedule || cycle.scheduleTweetAt == null) continue;
    const candidates = sources.filter(source => source !== cycle && source.id !== cycle.id && source.scheduleTweetAt < cycle.scheduleTweetAt);
    for (const source of candidates) {
      const inherited = inheritDayClock(cycle.scheduledAt, source.scheduledAt);
      if (!inherited) continue;
      const relation = source.scheduledRelation || 'by';
      cycle.scheduledAt = inherited.at;
      cycle.scheduledPrecision = 'exact';
      cycle.scheduledRelation = relation;
      cycle.schedule.at = inherited.at;
      cycle.schedule.precision = 'exact';
      cycle.schedule.relation = relation;
      cycle.scheduleInheritedClock = true;
      cycle.schedule.inheritedFrom = source.scheduleTweetId || null;
      break;
    }
  }
}

// Validate the model's JSON against the actual input tweets, then build the
// same cycle shape the panel and deterministic parser already understand.
export function validateLlmResult(payload, selectedItems, now = Date.now(), priorCycles = []) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.cycles)) {
    throw new Error('LLM result does not contain a cycles array');
  }
  const byId = new Map((selectedItems || []).map(item => [String(item.id), {
    id: String(item.id),
    text: String(item.text || ''),
    createdMs: Number.isFinite(item.createdMs) ? item.createdMs : Date.parse(item.createdAt),
  }]));
  for (const tweet of byId.values()) {
    if (!Number.isFinite(tweet.createdMs)) throw new Error('invalid input tweet timestamp');
  }
  const cycles = [];
  const seen = new Set();
  let skipped = 0;
  for (const raw of payload.cycles.slice(0, 80)) {
    if (!raw || typeof raw !== 'object') { skipped += 1; continue; }
    try {
      const schedule = parseSchedulePhase(raw.schedule, byId, now);
      let start = parseStartPhase(raw.start, byId, now);
      let duration = parseDurationPhase(raw.duration, byId);
      let done = parseDonePhase(raw.done, byId);

      // A later tweet can carry the next cycle's schedule; never let that stick
      // to a cycle that already finished/started earlier in the timeline.
      if (schedule && start && schedule.tweetAt > start.tweetAt + MINUTE) schedule = null;
      if (schedule && done && schedule.tweetAt > done.tweetAt + MINUTE) schedule = null;
      if (start && done && start.tweetAt > done.tweetAt + MINUTE) start = null;
      if (done && start && done.tweetAt < start.at - 5 * MINUTE) done = null;
      if (duration && done && duration.tweetAt > done.tweetAt + 5 * MINUTE) duration = null;
      if (duration && !start) duration = null;
      if (!schedule && !start && !done) { skipped += 1; continue; }

      const signature = [schedule?.tweetId || '', start?.tweetId || '', duration?.tweetId || '', done?.tweetId || '', schedule?.at ?? '', done?.kind || ''].join('|');
      if (seen.has(signature)) { skipped += 1; continue; }
      seen.add(signature);

      const anchorId = schedule?.tweetId || start?.tweetId || done?.tweetId;
      const anchorMs = schedule?.tweetAt ?? start?.tweetAt ?? done?.tweetAt ?? 0;
      let confidence = raw.confidence == null ? null : Number(raw.confidence);
      if (!Number.isFinite(confidence)) confidence = null;
      else confidence = Math.max(0, Math.min(1, confidence));
      if (confidence != null && confidence < 0.15) { skipped += 1; continue; }
      cycles.push(createLlmCycle(cycles.length + 1, anchorId, { schedule, start, duration, done }, confidence));
    } catch (error) {
      skipped += 1;
      // An invalid cycle is dropped rather than allowed to invent a timestamp
      // or tweet id.
    }
  }
  if (!cycles.length && payload.cycles.length > 0 && skipped === payload.cycles.length) {
    // Surface a useful reason instead of silently treating a malformed model
    // response as "there are no resets".
    throw new Error('LLM returned no valid reset cycles');
  }

  cycles.sort((a, b) => (a.scheduleTweetAt ?? a.startTweetAt ?? a.doneTweetAt ?? 0) - (b.scheduleTweetAt ?? b.startTweetAt ?? b.doneTweetAt ?? 0) || a.id.localeCompare(b.id));
  inheritDayScheduleClocks(cycles, priorCycles);
  const events = buildEvents(cycles, byId);
  return { cycles, events };
}

function buildEvents(cycles, byId) {
  const byEvent = new Map();
  const touch = (tweetId, kind, extra = {}) => {
    if (!tweetId) return;
    const tweet = byId.get(String(tweetId));
    if (!tweet) return;
    let event = byEvent.get(tweet.id);
    if (!event) {
      event = {
        id: tweet.id,
        url: 'https://x.com/thsottiaux/status/' + tweet.id,
        createdAt: new Date(tweet.createdMs).toISOString(),
        createdMs: tweet.createdMs,
        text: tweet.text,
        kinds: [],
        parsedBy: 'llm',
      };
      byEvent.set(tweet.id, event);
    }
    if (!event.kinds.includes(kind)) event.kinds.push(kind);
    Object.assign(event, extra);
  };
  for (const cycle of cycles) {
    if (cycle.scheduleTweetId) touch(cycle.scheduleTweetId, 'schedule', { scheduledAt: cycle.scheduledAt, schedulePrecision: cycle.scheduledPrecision, scheduleRelation: cycle.scheduledRelation });
    if (cycle.startTweetId) touch(cycle.startTweetId, 'start', { startAt: cycle.startAt, startKind: cycle.startKind });
    if (cycle.durationTweetId) touch(cycle.durationTweetId, 'duration', { durationMinutes: cycle.durationMinutes });
    if (cycle.doneTweetId) touch(cycle.doneTweetId, cycle.doneKind === 'mostly' ? 'mostly' : 'done', { doneKind: cycle.doneKind });
  }
  return [...byEvent.values()].sort((a, b) => b.createdMs - a.createdMs || a.id.localeCompare(b.id));
}

// Keep deterministic cycles for older history (outside the LLM's input window)
// and use the LLM's validated cycles for the recent window it actually saw.
export function mergeLlmResult(llmResult, ruleAnalysis, selectedItems, now = Date.now()) {
  const inputIds = new Set((selectedItems || []).map(item => String(item.id)));
  const cutoffMs = selectedItems && selectedItems.length
    ? Math.min(...selectedItems.map(item => item.createdMs))
    : now;
  const ruleCycles = Array.isArray(ruleAnalysis?.cycles) ? ruleAnalysis.cycles : [];
  const olderCycles = ruleCycles.filter(cycle => {
    const evidence = [cycle.scheduleTweetId, cycle.startTweetId, cycle.doneTweetId, cycle.durationTweetId].filter(Boolean);
    if (evidence.some(id => inputIds.has(String(id)))) return false;
    const anchor = cycle.scheduleTweetAt ?? cycle.startTweetAt ?? cycle.doneTweetAt ?? 0;
    return anchor < cutoffMs;
  });
  const cycles = [...olderCycles, ...(llmResult.cycles || [])].sort((a, b) => {
    const anchorA = a.scheduleTweetAt ?? a.startTweetAt ?? a.doneTweetAt ?? 0;
    const anchorB = b.scheduleTweetAt ?? b.startTweetAt ?? b.doneTweetAt ?? 0;
    return anchorA - anchorB || String(a.id).localeCompare(String(b.id));
  });
  const llmIds = new Set((llmResult.events || []).map(event => String(event.id)));
  const olderEvents = (ruleAnalysis?.events || []).filter(event => event.createdMs < cutoffMs && !llmIds.has(String(event.id)));
  const events = [...(llmResult.events || []), ...olderEvents].sort((a, b) => b.createdMs - a.createdMs || String(a.id).localeCompare(String(b.id)));
  return { cycles, events };
}

// Analyze items with optional LLM assistance. callModel(messages, config) is
// injected by the host and should return the parsed Chat Completions response.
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
  };
  const rulesResult = (meta = baseMeta, cache = previousCache ?? null) => ({
    analysis: { zone: ZONE, generatedAt: now, parser: 'rules', cycles: rules.cycles || [], events: rules.events || [] },
    meta,
    cache,
  });

  if (!config.enabled) {
    return rulesResult({ ...baseMeta, enabled: false, status: 'disabled' }, previousCache ?? null);
  }
  if (!isLlmConfigured(config)) {
    return rulesResult({
      ...baseMeta,
      status: 'not_configured',
      error: !config.baseUrl ? 'Magpie gateway address is required' : 'No model is available from the Magpie gateway',
    }, previousCache ?? null);
  }

  const selected = selectLlmItems(items, now);
  if (!selected.length) {
    return rulesResult({ ...baseMeta, status: 'no_input' }, previousCache ?? null);
  }
  const messages = buildLlmMessages(selected, now);
  const sentPayload = JSON.parse(messages[1].content);
  // Only the facts that define a reset announcement belong in the cache key:
  // status id, top-level post text and publication time. Interaction counts,
  // media, quote/reply metadata and other RSS/API bookkeeping can change on
  // every poll without changing what was announced. Those fields are neither
  // sent to the model nor included in this key; only the canonical facts are.
  const inputHash = sha256(JSON.stringify({
    configHash,
    prompt: LLM_PROMPT_VERSION,
    system: messages[0].content,
    tweets: selected.map(llmTweetFacts),
  }), 32);
  const cacheKey = inputHash;
  const cached = previousCache && previousCache.key === cacheKey && previousCache.result
    && Array.isArray(previousCache.result.cycles) && Array.isArray(previousCache.result.events)
    ? previousCache
    : null;
  if (cached) {
    const merged = mergeLlmResult(cached.result, rules, selected, now);
    return {
      analysis: { zone: ZONE, generatedAt: now, parser: 'llm', cycles: merged.cycles, events: merged.events },
      meta: {
        ...baseMeta,
        status: 'ok',
        cached: true,
        model: cached.model || config.model,
        updatedAt: cached.updatedAt || now,
      },
      cache: cached,
    };
  }

  if (typeof callModel !== 'function') {
    return rulesResult({ ...baseMeta, status: 'error', error: 'LLM call is not available' }, previousCache ?? null);
  }
  try {
    const response = await callModel(messages, config);
    const completion = parseChatCompletion(response);
    const result = validateLlmResult(completion.parsed, selected, now, rules.cycles || []);
    const merged = mergeLlmResult(result, rules, selected, now);
    const cache = {
      key: cacheKey,
      configHash,
      inputHash,
      model: completion.model || config.model,
      updatedAt: now,
      usage: completion.usage || null,
      result: { cycles: result.cycles, events: result.events },
    };
    return {
      analysis: { zone: ZONE, generatedAt: now, parser: 'llm', cycles: merged.cycles, events: merged.events },
      meta: {
        ...baseMeta,
        status: 'ok',
        cached: false,
        model: completion.model || config.model,
        updatedAt: now,
      },
      cache,
    };
  } catch (error) {
    const message = String(error?.message || error || 'LLM request failed').slice(0, 400);
    return rulesResult({ ...baseMeta, status: 'error', error: message }, previousCache ?? null);
  }
}

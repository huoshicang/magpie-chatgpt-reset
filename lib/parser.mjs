// Parser and reset analyser for @thsottiaux tweets.
// Pure functions only so the host and tests can run without Magpie.

export const ZONE = 'America/Los_Angeles';
export const MINUTE = 60_000;
export const HOUR = 3_600_000;

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–',
  rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•',
};

export function decodeEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

function stripCdata(value) {
  return String(value ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function xmlTag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'));
  return m ? stripCdata(m[1]) : '';
}

// RSS descriptions are HTML wrapped in XML entities. Drop the quoted tweet
// (blockquote), attachment links, and formatting, but keep paragraph breaks.
export function htmlToText(html) {
  let value = String(html ?? '');
  value = value.replace(/<blockquote\b[\s\S]*$/i, '');
  value = value.replace(/<br\s*\/?>/gi, '\n');
  value = value.replace(/<\/p>\s*<p(?:\s[^>]*)?>/gi, '\n');
  value = value.replace(/<\/?p(?:\s[^>]*)?>/gi, '\n');
  value = value.replace(/<a\b[^>]*>\s*(?:media|image|video|gif|photo|图片|媒体)\s*<\/a>/gi, '');
  value = value.replace(/<[^>]+>/g, '');
  value = decodeEntities(value);
  value = value.replace(/\u00a0/g, ' ');
  value = value.replace(/[ \t]+/g, ' ');
  value = value.replace(/ *\n */g, '\n');
  value = value.replace(/\n{2,}/g, '\n');
  return value.trim();
}

function isOwnStatusLink(link) {
  return /^https?:\/\/(?:www\.)?(?:x|twitter|fxtwitter|fixupx)\.com\/thsottiaux\/status\/(\d+)/i.exec(link || '');
}

export function parseRssFeed(xml) {
  const items = [];
  const blocks = String(xml ?? '').match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of blocks) {
    const rawLink = decodeEntities(xmlTag(block, 'link')).trim();
    const rawGuid = decodeEntities(xmlTag(block, 'guid')).trim();
    const link = rawLink || rawGuid;
    const own = isOwnStatusLink(link);
    if (!own) continue;
    const id = own[1];
    const pubDate = decodeEntities(xmlTag(block, 'pubDate')).trim();
    const createdMs = Date.parse(pubDate);
    if (!Number.isFinite(createdMs)) continue;
    const descriptionXml = xmlTag(block, 'description');
    const descriptionHtml = decodeEntities(descriptionXml);
    const descriptionText = htmlToText(descriptionHtml);
    const titleText = htmlToText(decodeEntities(xmlTag(block, 'title')));
    const text = descriptionText || titleText;
    if (!text) continue;
    items.push({
      id,
      text,
      createdAt: new Date(createdMs).toISOString(),
      createdMs,
      url: `https://x.com/thsottiaux/status/${id}`,
      source: 'rss',
      // Keep the complete feed record, including fields the panel/rule parser
      // never needs (quote context, media, enclosure, namespaced RSS tags).
      // rawXml is the untouched item so no source detail is lost when the XML
      // schema grows; the decoded fields make the common parts easy to read.
      rss: {
        rawXml: block,
        title: decodeEntities(xmlTag(block, 'title')).trim(),
        link: rawLink,
        guid: rawGuid,
        pubDate,
        descriptionHtml,
      },
    });
  }
  return items;
}

export function parseApiList(payload) {
  let data = payload;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return []; }
  }
  const results = Array.isArray(data) ? data : Array.isArray(data?.results) ? data.results : [];
  const items = [];
  for (const row of results) {
    if (!row || String(row.author?.screen_name || '').toLowerCase() !== 'thsottiaux') continue;
    const id = String(row.id ?? '').trim();
    if (!/^\d+$/.test(id)) continue;
    let createdMs = row.created_timestamp != null ? Number(row.created_timestamp) : NaN;
    if (Number.isFinite(createdMs) && createdMs < 1e12) createdMs *= 1000;
    if (!Number.isFinite(createdMs) && row.created_at) createdMs = Date.parse(row.created_at);
    if (!Number.isFinite(createdMs)) continue;
    const text = htmlToText(String(row.text ?? row.raw_text ?? ''));
    if (!text) continue;
    items.push({
      id,
      text,
      createdAt: new Date(createdMs).toISOString(),
      createdMs,
      url: `https://x.com/thsottiaux/status/${id}`,
      source: 'api',
      // The full FxTwitter row: author profile, metrics, quote/reply context,
      // media, raw_text, facets and any fields added by the API in future.
      api: row,
    });
  }
  return items;
}

export function mergeItems(...groups) {
  const byId = new Map();
  const rankOf = item => item.source === 'rss' ? 2 : item.source === 'api' ? 1 : 0;
  for (const group of groups) {
    for (const raw of group || []) {
      if (!raw?.id || !raw?.text) continue;
      const createdMs = Number.isFinite(raw.createdMs) ? raw.createdMs : Date.parse(raw.createdAt);
      if (!Number.isFinite(createdMs)) continue;
      const item = {
        ...raw,
        id: String(raw.id),
        text: String(raw.text).trim(),
        createdAt: new Date(createdMs).toISOString(),
        createdMs,
        url: `https://x.com/thsottiaux/status/${raw.id}`,
        source: raw.source || 'unknown',
      };
      const current = byId.get(item.id);
      if (!current) { byId.set(item.id, item); continue; }
      const currentRank = rankOf(current);
      const nextRank = rankOf(item);
      // Same rank and same length means a later poll of the same feed: prefer
      // the fresh record. A different source must not erase the richer one.
      const takeIncoming = nextRank > currentRank || (nextRank === currentRank && item.text.length >= current.text.length);
      const winner = takeIncoming ? item : current;
      const merged = { ...winner };
      for (const key of ['rss', 'api']) {
        const fromCurrent = current[key];
        const fromIncoming = item[key];
        if (!fromIncoming) {
          if (fromCurrent) merged[key] = fromCurrent;
          continue;
        }
        if (!fromCurrent) { merged[key] = fromIncoming; continue; }
        if (item.source === key && current.source === key) {
          merged[key] = takeIncoming ? fromIncoming : fromCurrent;
        } else if (item.source === key) {
          // A fresh snapshot from this source, while the canonical text/source
          // may still be the other provider's record.
          merged[key] = fromIncoming;
        } else if (current.source === key) {
          merged[key] = fromCurrent;
        } else {
          merged[key] = fromIncoming;
        }
      }
      byId.set(item.id, merged);
    }
  }
  return [...byId.values()].sort((a, b) => b.createdMs - a.createdMs || b.id.localeCompare(a.id)).slice(0, 240);
}

// ---------- Pacific wall-clock helpers ----------

const formatters = new Map();
function partsFormatter(zone) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

export function localParts(ms, zone = ZONE) {
  const parts = {};
  for (const part of partsFormatter(zone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

export function addDays(year, month, day, offset) {
  const date = new Date(Date.UTC(year, month - 1, day + offset));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// Convert a Pacific wall-clock time to an epoch timestamp. Iterating fixes DST.
export function zonedToUtc(year, month, day, hour, minute, second = 0, zone = ZONE) {
  const targetWall = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetWall;
  for (let i = 0; i < 4; i++) {
    const p = localParts(guess, zone);
    const actualWall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = targetWall - actualWall;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function endOfLocalDay(year, month, day, zone = ZONE) {
  return zonedToUtc(year, month, day, 23, 59, 59, zone) + 999;
}

export function localDateKey(ms, zone = ZONE) {
  const p = localParts(ms, zone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

// A day-only "we reset again tomorrow" often inherits the clock time of the
// immediately preceding announced reset (for example "by 4pm PST"). It can
// either point at that same already-announced reset, or at the following
// Pacific calendar day (the original "reset again tomorrow" cadence). Return
// the timestamp only for those two dates; otherwise null.
export function inheritDayClock(targetAt, priorScheduledAt, zone = ZONE) {
  if (!Number.isFinite(targetAt) || !Number.isFinite(priorScheduledAt)) return null;
  const target = localParts(targetAt, zone);
  const prior = localParts(priorScheduledAt, zone);
  const next = addDays(prior.year, prior.month, prior.day, 1);
  const sameDay = target.year === prior.year && target.month === prior.month && target.day === prior.day;
  const followingDay = target.year === next.year && target.month === next.month && target.day === next.day;
  if (!sameDay && !followingDay) return null;
  const at = zonedToUtc(target.year, target.month, target.day, prior.hour, prior.minute, prior.second, zone);
  return { at, clock: { hour: prior.hour, minute: prior.minute, second: prior.second }, date: { year: target.year, month: target.month, day: target.day } };
}

// ---------- Time phrases in a tweet ----------

// "by/before/around/at 4pm PST", "4:30 pm", "~4pm". Other time zones are
// ignored rather than mistaken for Pacific Time.
export function parseClocks(text) {
  const clocks = [];
  const source = String(text ?? '');
  const re = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*(PST|PDT|PT|Pacific(?:\s+Time)?))?/gi;
  for (const match of source.matchAll(re)) {
    const hour12 = Number(match[1]);
    const minute = match[2] ? Number(match[2]) : 0;
    if (hour12 < 1 || hour12 > 12 || minute > 59) continue;
    const tail = source.slice((match.index ?? 0) + match[0].length);
    if (!match[4] && /^\s*(?:ET|EST|EDT|CT|CST|CDT|MT|MST|MDT|UTC|GMT|BST|CET|CEST)\b/i.test(tail)) continue;
    let hour = hour12 % 12;
    if (match[3].toLowerCase() === 'pm') hour += 12;
    const prefix = source.slice(Math.max(0, (match.index ?? 0) - 16), match.index ?? 0).toLowerCase();
    const rel = /(?:\b(by|before|around|about|at)\s+|~\s*)$/.exec(prefix);
    let relation = 'at';
    if (rel?.[1] === 'by') relation = 'by';
    else if (rel?.[1] === 'before') relation = 'before';
    else if (rel?.[1] === 'around' || rel?.[1] === 'about' || (!rel?.[1] && prefix.trim().endsWith('~'))) relation = 'around';
    clocks.push({ hour, minute, relation, raw: match[0].trim(), index: match.index ?? 0, explicitZone: match[4] || null });
  }
  return clocks;
}

export function parseRelativeDay(text) {
  const lower = String(text ?? '').toLowerCase();
  if (/\bday after tomorrow\b/.test(lower)) return { offset: 2, word: 'day after tomorrow' };
  if (/\btomorrow\b|\btmrw\b|\btmr\b/.test(lower)) return { offset: 1, word: 'tomorrow' };
  if (/\btoday\b|\btonight\b/.test(lower)) return { offset: 0, word: 'today' };
  return null;
}

// A reset announcement's target time. precision: exact | eod | day | relative | unknown.
export function parseScheduleTiming(text, tweetMs, zone = ZONE) {
  const source = String(text ?? '');
  const lower = source.toLowerCase();
  const clocks = parseClocks(source);
  const clock = clocks.find(c => c.relation === 'by' || c.relation === 'before' || c.relation === 'around') || clocks[0] || null;
  const day = parseRelativeDay(source);
  const tweetParts = localParts(tweetMs, zone);
  // "Ship a reset by 4pm PST" is an announcement of a future delivery. When it
  // has no explicit day/date and that clock is less than two hours away (for
  // example 15:03 PST for a 16:00 PST deadline), the announcement means the
  // next Pacific day, not a reset 57 minutes later. This deliberately applies
  // only to ship/release/deliver wording for a reset, not to an in-progress
  // update such as "we're going, will be propagated by 6pm PST".
  const deliveryReset = /\b(?:ship|shipping|release|releasing|deliver|delivering|send|sending|roll\s+out)\s+(?:a\s+|the\s+)?resets?\b(?!\s+button\b)/i.test(source);
  const eodMatch = /\b(by|before)\s+(?:eod|end of (?:the )?day|the end of (?:the )?day)\b/i.exec(source) || /\b(?:eod|end of (?:the )?day|the end of (?:the )?day)\b/i.exec(source);
  const eod = Boolean(eodMatch);
  if (clock) {
    const offset = day?.offset ?? 0;
    let date = addDays(tweetParts.year, tweetParts.month, tweetParts.day, offset);
    let at = zonedToUtc(date.year, date.month, date.day, clock.hour, clock.minute, 0, zone);
    const rolledAfterClock = !day && at < tweetMs - 5 * MINUTE;
    const rolledDeliveryDeadline = !day && deliveryReset
      && (clock.relation === 'by' || clock.relation === 'before' || clock.relation === 'around')
      && at >= tweetMs - 5 * MINUTE && at - tweetMs <= 2 * HOUR;
    // "Reset at 4pm PST" posted after 4pm unambiguously means the next day.
    if (rolledAfterClock || rolledDeliveryDeadline) {
      date = addDays(date.year, date.month, date.day, 1);
      at = zonedToUtc(date.year, date.month, date.day, clock.hour, clock.minute, 0, zone);
    }
    return {
      at,
      precision: 'exact',
      relation: clock.relation,
      relativeDay: day?.word ?? null,
      timeZone: zone,
      clock,
      eod: false,
      inferredNextDay: rolledAfterClock || rolledDeliveryDeadline,
    };
  }
  if (eod) {
    const offset = day?.offset ?? 0;
    const date = addDays(tweetParts.year, tweetParts.month, tweetParts.day, offset);
    const at = endOfLocalDay(date.year, date.month, date.day, zone);
    return { at, precision: 'eod', relation: eodMatch?.[1]?.toLowerCase() === 'before' ? 'before' : 'by', relativeDay: day?.word ?? null, timeZone: zone, clock: null, eod: true };
  }
  if (day) {
    const date = addDays(tweetParts.year, tweetParts.month, tweetParts.day, day.offset);
    return { at: endOfLocalDay(date.year, date.month, date.day, zone), precision: 'day', relation: 'unknown', relativeDay: day.word, timeZone: zone, clock: null, eod: false };
  }
  const relative = /\bin\s+(\d{1,3})\s*(min(?:ute)?s?|hours?|hrs?)\b/i.exec(source);
  if (relative) {
    const amount = Number(relative[1]);
    const unitMs = /^min/i.test(relative[2]) ? MINUTE : HOUR;
    return { at: tweetMs + amount * unitMs, precision: 'relative', relation: 'around', relativeDay: null, timeZone: zone, clock: null, eod: false };
  }
  return { at: null, precision: 'unknown', relation: 'unknown', relativeDay: null, timeZone: zone, clock: null, eod: false };
}

export function parseDuration(text) {
  const match = /\b(?:takes?|taking|needs?|give it|within|in)\s+(?:about\s+|around\s+|roughly\s+)?(\d{1,3})(?:\s*(?:-|–|—|to)\s*(\d{1,3}))?\s*(?:min(?:ute)?s?|mins?)\b/i.exec(String(text ?? ''));
  if (!match) return null;
  let minMinutes = Number(match[1]);
  let maxMinutes = match[2] ? Number(match[2]) : minMinutes;
  if (minMinutes > maxMinutes) [minMinutes, maxMinutes] = [maxMinutes, minMinutes];
  if (minMinutes < 1 || maxMinutes > 600) return null;
  return { minMinutes, maxMinutes, raw: match[0] };
}

// ---------- Tweet classification ----------

export function classifyTweet(text, context = {}) {
  const source = String(text ?? '');
  const lower = source.toLowerCase();
  const resetWord = /\breset(?:s|ting)?\b/i.test(lower);
  const hasCycle = Boolean(context.hasPending || context.hasActive);
  if (/\bbanked\s+resets?\b/i.test(lower)) {
    return { resetWord, start: null, duration: null, done: false, mostly: false, schedule: false };
  }
  let start = null;
  const pressed = /\bsomething\b[^.!?\n]{0,30}\b(?:was|got|has been|is)\s+pressed\b/i.test(lower)
    || /\b(?:reset\s+)?button\b[^.!?\n]{0,20}\b(?:was|got|has been|is)\s+pressed\b/i.test(lower)
    || /\bresets?\s+(?:is\s+|are\s+)?(?:starting|underway|going live|starts now|started now|has started|have started|just started)\b/i.test(lower)
    || /\bstarting\s+(?:the\s+)?reset\b/i.test(lower);
  if (pressed) start = { kind: 'pressed', explicitTiming: true };
  const bare = /^(?:it(?:'s| is) time|here we go|let'?s go|and we'?re off)[!.…\s]*$/i.test(source.trim());
  if (!start && bare && hasCycle) start = { kind: 'bare', explicitTiming: false };

  let done = /\bresets?\b[^.!?\n]{0,90}\b(?:landed|done|completed?|finished|went through|went live|is live|was live|back to 100%)/i.test(lower)
    || /\b(?:landed|done|completed?|finished)\b[^.!?\n]{0,30}\bresets?\b/i.test(lower);
  if (!done && hasCycle === false && resetWord && /\bresets?\s+(?:landed|done|complete[d]?|finished|went live|is live|back to 100%)/i.test(lower)) done = true;
  if (!done && (resetWord || hasCycle) && /\bback to 100%/i.test(lower)) done = true;
  if (!done && (resetWord || hasCycle) && /\ball done\b/i.test(lower)) done = true;
  if (!done && (resetWord || hasCycle) && /\bdone now\b/i.test(lower)) done = true;

  let mostly = false;
  if (!done && (resetWord || hasCycle) && /\bpropagat(?:ed|ing|es?)\b/i.test(lower)) {
    mostly = /\b(?:mostly|largely|partially|still|currently|now)\b/i.test(lower) || /\bpropagated\b/i.test(lower);
  }

  let schedule = false;
  if (resetWord) {
    schedule = /\bresets?\s+(?:is\s+|are\s+)?(?:landing|lands?|arriving|arrives?|rolling|dropping|scheduled|expected|targeted|due)\b/i.test(lower)
      || /\bresets?\s+(?:will|going to|gonna|should)\s+(?:land|arrive|come|drop|roll)\b/i.test(lower)
      || /\bresets?\s+(?:is\s+|are\s+)?(?:coming|incoming|on the way|soon)\b/i.test(lower)
      || /\b(?:global|usage|big|new|next|another|second|third)\s+resets?\s+(?:is\s+|are\s+)?(?:tomorrow|today|tonight|landing|lands?|coming|arriving|scheduled|expected|due)\b/i.test(lower)
      || /\bresets?\s+(?:again\s+)?(?:tomorrow|today|tonight)\b/i.test(lower)
      || /\b(?:tomorrow|today|tonight)\b[^.!?\n]{0,12}\bwe\s+reset\b/i.test(lower)
      || (/\bwe(?:'ll| will| are going to|'re going to)\s+reset(?:\s+again)?\b/i.test(lower) && /\b(?:tomorrow|today|tonight|by\s+|before\s+|around\s+|at\s+|in\s+\d|eod)\b/i.test(lower))
      || (/\b(?:another\s+(?:one|reset)|there(?:'s| is)\s+another\s+(?:one|reset))\b/i.test(lower) && /\b(?:lands?|landing|arrives?|coming|by\s+|before\s+|around\s+|at\s+|eod)\b/i.test(lower))
      || /\bresets?\s+in\s+\d{1,3}\s*(?:min(?:ute)?s?|hours?)\b/i.test(lower)
      || /\b(?:ship|shipping|release|releasing|deliver|delivering|send|sending|roll\s+out)\s+(?:a\s+|the\s+)?resets?\b(?!\s+button\b)/i.test(lower);
  }

  const duration = (start || context.hasActive) ? parseDuration(source) : null;
  return { resetWord, start, duration, done, mostly, schedule };
}

// ---------- Cycle reconstruction ----------

function createCycle(tweet, index) {
  return {
    id: `cycle-${index}-${tweet.id}`,
    schedule: null,
    scheduledAt: null,
    scheduledPrecision: null,
    scheduledRelation: null,
    scheduleRelativeDay: null,
    scheduleTweetId: null,
    scheduleTweetAt: null,
    scheduleText: null,
    startAt: null,
    startTweetId: null,
    startTweetAt: null,
    startText: null,
    startKind: null,
    durationMinutes: null,
    durationTweetId: null,
    expectedDoneRange: null,
    expectedDoneAt: null,
    doneAt: null,
    doneKind: null,
    doneTweetId: null,
    doneTweetAt: null,
    doneText: null,
    mostlyAt: null,
    mostlyTweetId: null,
    updatedAt: tweet.createdMs,
  };
}

// Only an explicit completion tweet (landed/done/mostly propagated) closes a
// cycle. Announced durations are an estimate and must never be reported as a
// confirmed completion.
export function cycleDone(cycle) {
  if (cycle?.doneAt != null) return { at: cycle.doneAt, kind: cycle.doneKind || 'explicit' };
  return null;
}

function applyDuration(cycle, duration, tweet, fromStartTweet) {
  const minMs = duration.minMinutes * MINUTE;
  const maxMs = duration.maxMinutes * MINUTE;
  // A second tweet ("give it 15 mins") starts its clock when posted; a
  // duration inside the start announcement itself starts at the planned press.
  const base = !fromStartTweet && cycle.startAt != null && tweet.createdMs - cycle.startAt > 5 * MINUTE
    ? tweet.createdMs
    : (cycle.startAt ?? tweet.createdMs);
  cycle.durationMinutes = [duration.minMinutes, duration.maxMinutes];
  cycle.expectedDoneRange = [base + minMs, base + maxMs];
  cycle.expectedDoneAt = base + maxMs;
  cycle.durationTweetId = tweet.id;
  cycle.updatedAt = Math.max(cycle.updatedAt || 0, tweet.createdMs);
}

export function analyzeTweets(items, now = Date.now()) {
  const sorted = [...(items || [])]
    .map(raw => {
      const createdMs = Number.isFinite(raw?.createdMs) ? raw.createdMs : Date.parse(raw?.createdAt);
      return raw?.id && raw?.text && Number.isFinite(createdMs) ? { ...raw, id: String(raw.id), createdMs } : null;
    })
    .filter(Boolean)
    // Reconstruct the world as it looked at `now`: future posts (relative to
    // that instant) must not leak upcoming resets or active cycles into it.
    .filter(tweet => tweet.createdMs <= now)
    .sort((a, b) => a.createdMs - b.createdMs || a.id.localeCompare(b.id));

  const cycles = [];
  const timeline = [];
  const pendingCycles = () => cycles.filter(c => c.startAt == null && c.doneAt == null && c.schedule != null);
  const activeCycles = () => cycles.filter(c => c.startAt != null && c.doneAt == null).sort((a, b) => b.startAt - a.startAt);

  const touch = (tweet, kind, extra = {}) => {
    let event = timeline.find(e => e.id === tweet.id);
    if (!event) {
      event = { id: tweet.id, url: `https://x.com/thsottiaux/status/${tweet.id}`, createdAt: new Date(tweet.createdMs).toISOString(), createdMs: tweet.createdMs, text: tweet.text, kinds: [] };
      timeline.push(event);
    }
    if (!event.kinds.includes(kind)) event.kinds.push(kind);
    Object.assign(event, extra);
  };

  for (const tweet of sorted) {
    const context = { hasPending: pendingCycles().length > 0, hasActive: activeCycles().length > 0 };
    const classified = classifyTweet(tweet.text, context);
    if (!classified.start && !classified.duration && !classified.done && !classified.mostly && !classified.schedule) continue;
    const at = tweet.createdMs;

    // 1. A reset becoming active.
    if (classified.start) {
      let startAt = at;
      if (classified.start.explicitTiming) {
        const startTiming = parseScheduleTiming(tweet.text, at);
        if (startTiming.at != null) startAt = startTiming.at;
      }
      const active = activeCycles()[0] || null;
      let cycle = null;
      if (active && Math.abs(startAt - active.startAt) <= 2 * MINUTE) {
        cycle = active;
      }
      if (!cycle) {
        const pending = pendingCycles().slice().sort((a, b) => Math.abs((a.scheduledAt ?? startAt) - startAt) - Math.abs((b.scheduledAt ?? startAt) - startAt));
        cycle = pending[0] || createCycle(tweet, cycles.length + 1);
        if (!cycles.includes(cycle)) cycles.push(cycle);
      }
      const isFirstStart = cycle.startAt == null;
      if (isFirstStart) {
        cycle.startAt = startAt;
        cycle.startTweetId = tweet.id;
        cycle.startTweetAt = at;
        cycle.startText = tweet.text;
        cycle.startKind = classified.start.kind;
      } else if (classified.start.explicitTiming && startAt !== cycle.startAt) {
        cycle.startAt = Math.min(cycle.startAt, startAt);
      }
      cycle.updatedAt = Math.max(cycle.updatedAt || 0, at);
      touch(tweet, 'start', { startAt: cycle.startAt, startKind: cycle.startKind });
      // A start announcement can carry its own duration ("takes 10-15 mins").
      if (classified.start.explicitTiming && classified.duration) {
        applyDuration(cycle, classified.duration, tweet, true);
        touch(tweet, 'duration', { durationMinutes: cycle.durationMinutes });
      }
    }

    // 2. A duration update while a reset is active.
    if (classified.duration && !(classified.start && classified.start.explicitTiming)) {
      const active = activeCycles()[0] || null;
      if (active) {
        applyDuration(active, classified.duration, tweet, Boolean(classified.start));
        touch(tweet, 'duration', { durationMinutes: active.durationMinutes });
      }
    }

    // 3. Landing / mostly propagated.
    if (classified.done || classified.mostly) {
      const kind = classified.done ? 'explicit' : 'mostly';
      let cycle = activeCycles()[0] || null;
      if (!cycle) {
        const pending = pendingCycles().filter(pc => {
          if (pc.scheduleTweetAt != null && at < pc.scheduleTweetAt - 5 * MINUTE) return false;
          if (pc.scheduledAt != null && at > pc.scheduledAt + 48 * HOUR) return false;
          return true;
        }).sort((a, b) => Math.abs((a.scheduledAt ?? at) - at) - Math.abs((b.scheduledAt ?? at) - at));
        cycle = pending[0] || null;
      }
      if (!cycle && classified.done && classified.resetWord) {
        cycle = createCycle(tweet, cycles.length + 1);
        cycle.doneAt = at;
        cycle.doneKind = 'explicit';
        cycles.push(cycle);
      }
      if (cycle) {
        cycle.doneAt = at;
        cycle.doneKind = kind;
        cycle.doneTweetId = tweet.id;
        cycle.doneTweetAt = at;
        cycle.doneText = tweet.text;
        if (kind === 'mostly') { cycle.mostlyAt = at; cycle.mostlyTweetId = tweet.id; }
        cycle.updatedAt = Math.max(cycle.updatedAt || 0, at);
        touch(tweet, kind === 'mostly' ? 'mostly' : 'done', { doneKind: kind });
      }
    }

    // 4. A newly announced target.
    if (classified.schedule) {
      const parsedTiming = parseScheduleTiming(tweet.text, at);
      let timing = parsedTiming;
      if (parsedTiming.precision === 'day' && parsedTiming.at != null) {
        // A day-only announcement inherits the wall-clock time of the reset
        // announced for the immediately preceding day, as long as that clock
        // source was already published before this tweet.
        const sources = cycles
          .filter(c => c.scheduledPrecision === 'exact' && c.scheduledAt != null && c.scheduleTweetAt != null && c.scheduleTweetAt < at)
          .sort((a, b) => b.scheduledAt - a.scheduledAt);
        for (const source of sources) {
          const inherited = inheritDayClock(parsedTiming.at, source.scheduledAt);
          if (inherited) {
            timing = { ...parsedTiming, at: inherited.at, precision: 'exact', relation: source.scheduledRelation || 'by' };
            break;
          }
        }
      }
      let cycle = null;
      const pending = pendingCycles().slice().sort((a, b) => (a.scheduledAt ?? Infinity) - (b.scheduledAt ?? Infinity));
      if (pending.length) {
        const first = pending[0];
        const sameTarget = timing.at == null || first.scheduledAt == null
          || localDateKey(timing.at) === localDateKey(first.scheduledAt)
          || Math.abs(timing.at - first.scheduledAt) <= 12 * HOUR
          || timing.at < first.scheduledAt;
        if (sameTarget) cycle = first;
      }
      if (!cycle) {
        cycle = createCycle(tweet, cycles.length + 1);
        cycles.push(cycle);
      }
      // Keep earlier notices for the same reset as evidence when a later
      // follow-up replaces the headline target. The follow-up stays primary;
      // the model (and the panel's timeline) can still reference the earlier
      // explicit announcement.
      if (cycle.schedule && cycle.schedule.tweetId !== tweet.id) {
        cycle.scheduleUpdates = [...(cycle.scheduleUpdates || []), {
          tweetId: cycle.schedule.tweetId,
          tweetAt: cycle.schedule.tweetAt,
          text: cycle.schedule.text,
          at: cycle.schedule.at,
          precision: cycle.schedule.precision,
          relation: cycle.schedule.relation,
          inheritedFrom: cycle.schedule.inheritedFrom || null,
          inheritedClock: Boolean(cycle.scheduleInheritedClock),
        }];
      }
      cycle.schedule = {
        at: timing.at,
        precision: timing.precision,
        relation: timing.relation,
        relativeDay: timing.relativeDay,
        timeZone: timing.timeZone,
        tweetId: tweet.id,
        tweetAt: at,
        text: tweet.text,
      };
      cycle.scheduledAt = timing.at;
      cycle.scheduledPrecision = timing.precision;
      cycle.scheduledRelation = timing.relation;
      cycle.scheduleRelativeDay = timing.relativeDay;
      cycle.scheduleTweetId = tweet.id;
      cycle.scheduleTweetAt = at;
      cycle.scheduleText = tweet.text;
      cycle.updatedAt = Math.max(cycle.updatedAt || 0, at);
      touch(tweet, 'schedule', { scheduledAt: timing.at, schedulePrecision: timing.precision, scheduleRelation: timing.relation, scheduleRelativeDay: timing.relativeDay });
      if (timing !== parsedTiming) {
        cycle.scheduleInheritedClock = true;
        touch(tweet, 'schedule', { scheduleInheritedClock: true });
      }
    }
  }

  const anchor = cycle => cycle.scheduleTweetAt ?? cycle.startTweetAt ?? cycle.doneTweetAt ?? 0;
  cycles.sort((a, b) => anchor(a) - anchor(b) || a.id.localeCompare(b.id));
  timeline.sort((a, b) => b.createdMs - a.createdMs || b.id.localeCompare(a.id));
  return { zone: ZONE, generatedAt: now, cycles, events: timeline };
}

// A compact view of the analysis at `now`, used by the panel and tests.
export function summarize(analysis, now = Date.now()) {
  const cycles = analysis?.cycles || [];
  const withDone = cycles
    .map(cycle => ({ cycle, done: cycleDone(cycle, now) }))
    .filter(entry => entry.done != null)
    .sort((a, b) => b.done.at - a.done.at);
  const latest = withDone[0] ? { cycle: withDone[0].cycle, doneAt: withDone[0].done.at, doneKind: withDone[0].done.kind } : null;
  const active = cycles.filter(cycle => cycle.startAt != null && cycleDone(cycle, now) == null).sort((a, b) => b.startAt - a.startAt)[0] || null;
  const pending = cycles
    .filter(cycle => cycle.startAt == null && cycle.doneAt == null && cycle.schedule != null)
    .sort((a, b) => (a.scheduledAt ?? Infinity) - (b.scheduledAt ?? Infinity) || (a.scheduleTweetAt ?? 0) - (b.scheduleTweetAt ?? 0));
  // Prefer the next future target (or a TBA announcement), then fall back to
  // the most recently announced overdue target.
  const upcoming = pending.find(cycle => cycle.scheduledAt == null || cycle.scheduledAt > now)
    || pending.slice().sort((a, b) => (b.scheduledAt ?? 0) - (a.scheduledAt ?? 0) || (b.scheduleTweetAt ?? 0) - (a.scheduleTweetAt ?? 0))[0]
    || null;
  return { upcoming, active, latest };
}

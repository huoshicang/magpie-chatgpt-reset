// Magpie host half of the ChatGPT reset plugin page.
// It fetches @thsottiaux's public timeline, analyses it, and writes a JSON
// snapshot next to the page. The sandboxed page has no network, so it
// reads page/data.js and asks for a refresh through magpie.options.set.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import https from 'node:https';
import http from 'node:http';
import { analyzeTweets, mergeItems, parseApiList, parseRssFeed } from './lib/parser.mjs';
import {
  analyzeWithLlm,
  chatEndpointFor,
  llmConfigFromOptions,
  llmOptionsFingerprint,
} from './lib/llm.mjs';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const PAGE_DIR = join(PLUGIN_DIR, 'page');
const DATA_FILE = join(PAGE_DIR, 'data.js');
const STALE_MS = 5 * 60_000;
const TICK_GAP_MS = 5 * 60_000;
const RETRY_GAP_MS = 60_000;
const FETCH_TIMEOUT_MS = 20_000;
const LLM_TIMEOUT_MS = 60_000;

const SOURCES = [
  { name: 'fxtwitter-rss', url: 'https://fxtwitter.com/thsottiaux/feed.xml?count=100', type: 'rss', accept: 'application/rss+xml, application/xml, text/xml, */*' },
  { name: 'fxtwitter-rss-replies', url: 'https://fxtwitter.com/thsottiaux/feed.xml?count=100&with_replies=1', type: 'rss', accept: 'application/rss+xml, application/xml, text/xml, */*' },
  { name: 'fixupx-rss', url: 'https://fixupx.com/thsottiaux/feed.xml?count=100', type: 'rss', accept: 'application/rss+xml, application/xml, text/xml, */*' },
  { name: 'fixupx-rss-replies', url: 'https://fixupx.com/thsottiaux/feed.xml?count=100&with_replies=1', type: 'rss', accept: 'application/rss+xml, application/xml, text/xml, */*' },
  { name: 'fxtwitter-api', url: 'https://api.fxtwitter.com/2/profile/thsottiaux/statuses?count=100', type: 'api', accept: 'application/json' },
];

let inflight = null;
let desiredRefreshAt = 0;
let currentLlmOptions = llmConfigFromOptions({});
let pendingConfigRefresh = false;

function emptyAnalysis(now) {
  return { zone: 'America/Los_Angeles', generatedAt: now, parser: 'rules', cycles: [], events: [] };
}

function readSnapshot() {
  try {
    const raw = readFileSync(DATA_FILE, 'utf8');
    const match = /globalThis\.CHATGPT_RESET\s*=\s*(\{[\s\S]*\});?\s*$/.exec(raw);
    if (!match) return null;
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeSnapshot(view) {
  mkdirSync(PAGE_DIR, { recursive: true });
  const json = JSON.stringify(view).replace(/<\//g, '<\\/').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const body = `globalThis.CHATGPT_RESET = ${json};\n`;
  const temp = `${DATA_FILE}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temp, body, 'utf8');
  renameSync(temp, DATA_FILE);
}

// The Bun host's global `fetch` intermittently gets HTTP 500 from FxTwitter
// while curl succeeds against the same routes (and curl also honours the
// user's HTTPS proxy). Prefer curl, with node:https as a fallback when curl
// is not installed. Both follow redirects and bound the whole request.
const REQUEST_HEADERS = {
  Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, application/json;q=0.8, */*;q=0.5',
  'User-Agent': 'magpie-chatgpt-reset/0.1 (+https://github.com/yetone/magpie)',
};
const MAX_BODY_BYTES = 5_000_000;

function curlText(url, headers) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//i.test(url)) { reject(new Error('not https')); return; }
    const args = [
      '--silent', '--show-error', '--fail', '--location', '--max-redirs', '3',
      '--compressed', '--proto', '=https', '--max-time', String(Math.ceil(FETCH_TIMEOUT_MS / 1000)),
      '--max-filesize', String(MAX_BODY_BYTES),
    ];
    for (const [name, value] of Object.entries(headers)) args.push('-H', `${name}: ${value}`);
    args.push(url);
    let child;
    try {
      child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) { reject(error); return; }
    let settled = false;
    let body = '';
    let stderr = '';
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(reject, Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    }, FETCH_TIMEOUT_MS + 500);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        child.kill('SIGTERM');
        finish(reject, new Error('response too large'));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { if (stderr.length < 400) stderr += chunk; });
    child.on('error', error => finish(reject, error));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 0) { finish(resolve, body); return; }
      if (code === 28) { finish(reject, Object.assign(new Error('timeout'), { name: 'TimeoutError' })); return; }
      const message = stderr.trim();
      const status = message.match(/returned error:\s*(\d+)/i);
      finish(reject, new Error(status ? `HTTP ${status[1]}` : (message.replace(/^curl:\s*\(\d+\)\s*/i, '') || `curl exited ${code ?? signal}`)));
    });
  });
}

function httpsText(url, headers, redirects = 0) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch { reject(new Error('bad url')); return; }
    if (target.protocol !== 'https:') { reject(new Error('not https')); return; }
    const request = https.get(target, { headers }, response => {
      const status = response.statusCode || 0;
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location && redirects < 3) {
        response.resume();
        httpsText(new URL(location, target).href, headers, redirects + 1).then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`HTTP ${status}`));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) request.destroy(new Error('response too large'));
      });
      response.on('end', () => resolve(body));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(FETCH_TIMEOUT_MS, () => request.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
  });
}

async function fetchSource(source) {
  const headers = { ...REQUEST_HEADERS, Accept: source.accept };
  let body;
  try {
    body = await curlText(source.url, headers);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    body = await httpsText(source.url, headers);
  }
  const items = source.type === 'api' ? parseApiList(body) : parseRssFeed(body);
  if (!items.length) throw new Error('empty');
  return items;
}

async function fetchItems() {
  const settled = await Promise.allSettled(SOURCES.map(source => fetchSource(source)));
  const groups = [];
  const errors = [];
  settled.forEach((result, index) => {
    const name = SOURCES[index].name;
    if (result.status === 'fulfilled') {
      groups.push(result.value);
    } else {
      const reason = result.reason;
      const timedOut = reason?.name === 'AbortError' || reason?.name === 'TimeoutError';
      errors.push(`${name}: ${timedOut ? 'timeout' : (reason?.message || String(reason))}`);
    }
  });
  if (!groups.length) {
    throw new Error(errors.join('; ') || 'all sources failed');
  }
  const items = mergeItems(...groups);
  if (!items.length) throw new Error('sources returned no @thsottiaux posts');
  return items;
}

// Magpie exposes its local AI gateway to plugins through MAGPIE_ADDR and
// MAGPIE_LOCAL_KEY/MAGPIE_KEY. The same gateway fronts every configured
// provider, so the panel only has to pick a provider/model from /v1/models.
function gatewayBaseUrl() {
  let value = String(process.env.MAGPIE_ADDR || '127.0.0.1:3425').trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'http://' + value;
  return value.replace(/\/+$/, '');
}

function gatewayKey() {
  return String(process.env.MAGPIE_LOCAL_KEY || process.env.MAGPIE_KEY || 'magpie');
}

function gatewayGet(url, headers, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch { reject(new Error('bad gateway URL')); return; }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') { reject(new Error('gateway URL must start with http:// or https://')); return; }
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.get(target, { headers }, response => {
      const status = response.statusCode || 0;
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) request.destroy(new Error('gateway response too large'));
      });
      response.on('end', () => {
        if (status >= 200 && status < 300) { resolve(body); return; }
        const detail = body.replace(/\s+/g, ' ').trim().slice(0, 200);
        reject(new Error('HTTP ' + status + (detail ? ': ' + detail : '')));
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error('gateway timeout'), { name: 'TimeoutError' })));
  });
}

async function fetchGatewayCatalog() {
  const baseUrl = gatewayBaseUrl();
  const fetchedAt = Date.now();
  try {
    const body = await gatewayGet(baseUrl + '/v1/models', {
      Accept: 'application/json',
      Authorization: 'Bearer ' + gatewayKey(),
      'User-Agent': REQUEST_HEADERS['User-Agent'],
    });
    let parsed;
    try { parsed = JSON.parse(body); } catch { throw new Error('Magpie gateway returned invalid JSON'); }
    const entries = Array.isArray(parsed?.data) ? parsed.data : [];
    const byId = new Map();
    for (const entry of entries) {
      const id = String(entry?.id || '').trim();
      if (!id || byId.has(id)) continue;
      const provider = String(entry?.owned_by || id.split('/')[0] || '').trim();
      const label = String(entry?.magpie_label || entry?.name || id).trim();
      const parts = label.split(' · ');
      const providerName = parts.length > 1 ? parts[parts.length - 1].trim() : '';
      byId.set(id, {
        id,
        provider,
        providerName: providerName || provider,
        label,
        name: String(entry?.name || id).trim(),
      });
    }
    return { available: true, error: null, fetchedAt, baseUrl, models: [...byId.values()] };
  } catch (error) {
    return {
      available: false,
      error: String(error?.message || error || 'gateway unavailable').slice(0, 300),
      fetchedAt,
      baseUrl,
      models: [],
    };
  }
}

function keepGatewayCatalog(next, previous) {
  const previousModels = Array.isArray(previous?.models) ? previous.models : [];
  const models = Array.isArray(next?.models) && next.models.length ? next.models : previousModels;
  return {
    available: Boolean(next?.available),
    error: next?.error ?? null,
    fetchedAt: next?.fetchedAt ?? Date.now(),
    baseUrl: next?.baseUrl || gatewayBaseUrl(),
    models,
  };
}

function withGatewayConfig(llmOptions, catalog) {
  const config = { ...llmOptions };
  if (!config.baseUrl) config.baseUrl = String((catalog && catalog.baseUrl) || gatewayBaseUrl()).replace(/\/+$/, '') + '/v1';
  if (!config.apiKey) config.apiKey = gatewayKey();
  if (!config.model) {
    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    const pool = config.provider
      ? models.filter(model => model.provider === config.provider || String(model.id).startsWith(config.provider + '/'))
      : models;
    if (pool.length) config.model = pool[0].id;
  }
  return config;
}

// POST JSON to an OpenAI-compatible Chat Completions endpoint. curl is
// preferred so it follows the user's HTTPS proxy; node:http(s) is the fallback
// when curl is absent. Errors carry only a short provider message, never the
// Authorization header.
function curlJsonRequest(url, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch { reject(new Error('bad LLM URL')); return; }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') { reject(new Error('LLM URL must use http or https')); return; }
    const marker = '\n__MAGPIE_HTTP_STATUS__';
    const args = [
      '--silent', '--show-error', '--compressed', '--location', '--max-redirs', '3',
      '--proto', '=https,http', '--max-time', String(Math.ceil(timeoutMs / 1000)),
      '--max-filesize', String(MAX_BODY_BYTES), '--request', 'POST',
      '--data-binary', '@-', '--write-out', marker + '%{http_code}',
    ];
    for (const [name, value] of Object.entries(headers)) args.push('-H', `${name}: ${value}`);
    args.push(target.href);
    let child;
    try {
      child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) { reject(error); return; }
    let settled = false;
    let response = '';
    let stderr = '';
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(reject, Object.assign(new Error('LLM timeout'), { name: 'TimeoutError' }));
    }, timeoutMs + 500);
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      response += chunk;
      if (response.length > MAX_BODY_BYTES + 1000) {
        child.kill('SIGTERM');
        finish(reject, new Error('LLM response too large'));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { if (stderr.length < 400) stderr += chunk; });
    child.on('error', error => finish(reject, error));
    child.on('close', (code, signal) => {
      if (settled) return;
      const at = response.lastIndexOf(marker);
      const content = at >= 0 ? response.slice(0, at) : response;
      const status = at >= 0 ? Number(response.slice(at + marker.length).trim()) : 0;
      if (status >= 200 && status < 300) { finish(resolve, content); return; }
      if (code === 28) { finish(reject, Object.assign(new Error('LLM timeout'), { name: 'TimeoutError' })); return; }
      if (status) {
        const detail = content.replace(/\s+/g, ' ').trim().slice(0, 260);
        finish(reject, new Error('HTTP ' + status + (detail ? ': ' + detail : '')));
        return;
      }
      const message = stderr.trim();
      finish(reject, new Error(message.replace(/^curl:\s*\(\d+\)\s*/i, '') || ('curl exited ' + (code ?? signal))));
    });
    try { child.stdin.end(body); } catch (error) { finish(reject, error); }
  });
}

function nodeJsonRequest(url, headers, body, timeoutMs, redirects = 0) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch { reject(new Error('bad LLM URL')); return; }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') { reject(new Error('LLM URL must use http or https')); return; }
    const transport = target.protocol === 'https:' ? https : http;
    const payload = Buffer.from(body, 'utf8');
    const request = transport.request(target, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': payload.length },
    }, response => {
      const status = response.statusCode || 0;
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location && redirects < 3) {
        response.resume();
        nodeJsonRequest(new URL(location, target).href, headers, body, timeoutMs, redirects + 1).then(resolve, reject);
        return;
      }
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        text += chunk;
        if (text.length > MAX_BODY_BYTES) request.destroy(new Error('LLM response too large'));
      });
      response.on('end', () => {
        if (status >= 200 && status < 300) { resolve(text); return; }
        const detail = text.replace(/\s+/g, ' ').trim().slice(0, 260);
        reject(new Error('HTTP ' + status + (detail ? ': ' + detail : '')));
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error('LLM timeout'), { name: 'TimeoutError' })));
    request.end(payload);
  });
}

async function callLlm(messages, config) {
  const url = chatEndpointFor(config.baseUrl);
  if (!url || !/^https?:\/\//i.test(url)) throw new Error('LLM Base URL must start with http:// or https://');
  const body = JSON.stringify({ model: config.model, messages });
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': REQUEST_HEADERS['User-Agent'],
  };
  if (config.apiKey) headers.Authorization = 'Bearer ' + config.apiKey;
  let text;
  try {
    text = await curlJsonRequest(url, headers, body, LLM_TIMEOUT_MS);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    text = await nodeJsonRequest(url, headers, body, LLM_TIMEOUT_MS);
  }
  try { return JSON.parse(text); } catch { throw new Error('LLM endpoint returned invalid JSON'); }
}

function refreshNow() {
  if (inflight) return inflight;
  const now = Date.now();
  const previous = readSnapshot();
  const llmOptions = currentLlmOptions;
  const refreshingView = {
    version: 1,
    fetchedAt: previous?.fetchedAt ?? 0,
    lastAttemptAt: now,
    refreshing: true,
    refreshStartedAt: now,
    refreshRequestAt: desiredRefreshAt,
    error: null,
    items: Array.isArray(previous?.items) ? previous.items : [],
    analysis: previous?.analysis ?? emptyAnalysis(now),
    llm: previous?.llm ?? null,
    llmCache: previous?.llmCache ?? null,
    llmCatalog: previous?.llmCatalog ?? null,
  };
  try {
    writeSnapshot(refreshingView);
  } catch (error) {
    console.error('[chatgpt-reset] could not write refreshing snapshot', error);
  }

  const run = (async () => {
    let view;
    let gatewayCatalog = keepGatewayCatalog(previous?.llmCatalog ?? null, previous?.llmCatalog ?? null);
    try {
      const [freshResult, catalogResult] = await Promise.allSettled([fetchItems(), fetchGatewayCatalog()]);
      if (catalogResult.status === 'fulfilled') {
        gatewayCatalog = keepGatewayCatalog(catalogResult.value, previous?.llmCatalog ?? null);
      } else {
        gatewayCatalog = keepGatewayCatalog({
          available: false,
          error: 'gateway catalog unavailable',
          fetchedAt: Date.now(),
          baseUrl: gatewayBaseUrl(),
          models: [],
        }, previous?.llmCatalog ?? null);
      }
      if (freshResult.status === 'rejected') throw freshResult.reason;
      const fresh = freshResult.value;
      const finishedAt = Date.now();
      const items = mergeItems(Array.isArray(previous?.items) ? previous.items : [], fresh);
      const ruleAnalysis = analyzeTweets(items, finishedAt);
      const optionsHash = llmOptionsFingerprint(llmOptions);
      const resolvedLlmOptions = withGatewayConfig(llmOptions, gatewayCatalog);
      const llmResult = await analyzeWithLlm({
        items,
        now: finishedAt,
        ruleAnalysis,
        llmOptions: resolvedLlmOptions,
        optionsHash,
        previousCache: previous?.llmCache ?? null,
        callModel: callLlm,
      });
      view = {
        version: 1,
        fetchedAt: finishedAt,
        lastAttemptAt: finishedAt,
        refreshing: false,
        refreshStartedAt: null,
        refreshRequestAt: desiredRefreshAt,
        error: null,
        items,
        analysis: llmResult.analysis,
        llm: llmResult.meta,
        llmCache: llmResult.cache ?? null,
        llmCatalog: gatewayCatalog,
      };
    } catch (error) {
      const failedAt = Date.now();
      const items = Array.isArray(previous?.items) ? previous.items : [];
      const message = String(error?.message || error || 'fetch failed').slice(0, 400);
      console.error('[chatgpt-reset] refresh failed:', message);
      view = {
        version: 1,
        fetchedAt: previous?.fetchedAt ?? 0,
        lastAttemptAt: failedAt,
        refreshing: false,
        refreshStartedAt: null,
        refreshRequestAt: desiredRefreshAt,
        error: message,
        items,
        analysis: previous?.analysis && items.length ? previous.analysis : (items.length ? analyzeTweets(items, failedAt) : emptyAnalysis(failedAt)),
        llm: previous?.llm ?? null,
        llmCache: previous?.llmCache ?? null,
        llmCatalog: gatewayCatalog,
      };
    }
    try {
      writeSnapshot(view);
    } catch (error) {
      console.error('[chatgpt-reset] could not write final snapshot', error);
    }
    return view;
  })();

  inflight = run;
  run.finally(() => {
    if (inflight === run) inflight = null;
    if (pendingConfigRefresh) {
      pendingConfigRefresh = false;
      try { refreshNow(); } catch (error) { console.error('[chatgpt-reset] queued config refresh could not start', error); }
    }
  }).catch(() => {});
  return run;
}

export const ChatGPTReset = async (input, options) => {
  currentLlmOptions = llmConfigFromOptions(options);
  const snapshot = readSnapshot();
  const requestAt = Number(options?.refreshAt) || 0;
  const previousRequestAt = Number(snapshot?.refreshRequestAt) || 0;
  desiredRefreshAt = Math.max(desiredRefreshAt, requestAt, previousRequestAt);
  const now = Date.now();
  const fresh = Number(snapshot?.fetchedAt) > 0 && now - snapshot.fetchedAt < STALE_MS;
  const manual = requestAt > 0 && requestAt > previousRequestAt;
  const recentlyFailed = snapshot?.error && Number(snapshot?.lastAttemptAt) > 0 && now - snapshot.lastAttemptAt < RETRY_GAP_MS;
  const currentOptionsHash = llmOptionsFingerprint(options);
  const configChanged = Boolean(snapshot) && snapshot.llm?.optionsHash !== currentOptionsHash;
  // Magpie may restart the plugin host while a background refresh is still
  // running. The restarted module has no in-memory `inflight` promise, and the
  // snapshot is still marked `refreshing`; restart it instead of leaving the
  // snapshot stuck (even when fetchedAt is not stale yet, as on a manual click
  // within five minutes of the last success).
  const orphanedRefresh = Boolean(snapshot?.refreshing) && !inflight;
  if (manual || configChanged || orphanedRefresh || (!fresh && !recentlyFailed)) {
    try {
      if (inflight && configChanged) pendingConfigRefresh = true;
      else refreshNow();
    } catch (error) { console.error('[chatgpt-reset] refresh could not start', error); }
  }

  return {
    'chat.headers': async (request) => {
      const provider = String(request?.model?.providerID || '').toLowerCase();
      if (provider === 'codex' || provider === 'chatgpt-api') {
        const current = readSnapshot();
        const last = Number(current?.lastAttemptAt) || 0;
        if (!inflight && Date.now() - last >= TICK_GAP_MS) {
          try { refreshNow(); } catch (error) { console.error('[chatgpt-reset] hook refresh could not start', error); }
        }
      }
      return {};
    },
  };
};

// Not a plugin export: plain object (no .server function), so Magpie's
// servers() scan ignores it. Handy for local tests and diagnostics.
export const _internal = {
  refreshNow,
  fetchItems,
  fetchGatewayCatalog,
  withGatewayConfig,
  keepGatewayCatalog,
  gatewayBaseUrl,
  gatewayKey,
  callLlm,
  readSnapshot,
  writeSnapshot,
  emptyAnalysis,
  DATA_FILE,
  SOURCES,
  STALE_MS,
  TICK_GAP_MS,
};

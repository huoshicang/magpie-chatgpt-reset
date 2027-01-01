// ChatGPT reset plugin page. Runs in Magpie's sandboxed iframe: no network, no
// inline script. It reads the snapshot global written by page/data.js and
// refreshes by bumping magpie.options.refreshAt so the host rebuilds it.
(function () {
  'use strict';

  var DISPLAY_ZONE = 'Asia/Shanghai';
  var STALE_MS = 5 * 60 * 1000;
  var RETRY_GAP_MS = 60 * 1000;
  var REFRESH_WAIT_MS = 120000;
  var PICKUP_WAIT_MS = 70000;
  var POLL_INTERVAL_MS = 1200;
  var SNAPSHOT_SYNC_MS = 3000;
  var HOUR = 60 * 60 * 1000;

  var state = {
    ready: false,
    lang: 'zh',
    theme: null,
    visible: true,
    requesting: false,
    requestError: null,
    requestTimedOut: false,
    bootError: false,
    pollTimer: null,
    snapshotTimer: null,
    snapshotPromise: null,
    scriptSeq: 0,
    awaitingRequestAt: 0,
    awaitingStartedAt: 0,
    paintedSnapshotKey: '',
    tickTimer: null,
    watchTimer: null,
    historyOpen: false,
    llmOpen: true,
    settingsOpen: false,
    settingsSaving: false,
    settingsError: null,
    llm: { enabled: false, provider: '', model: '' },
    primary: null,
    sig: '',
    autoChecked: false
  };

  function isZh() {
    return String(state.lang || 'zh').toLowerCase().indexOf('zh') === 0;
  }

  function L(zhText, enText) {
    return isZh() ? zhText : enText;
  }

  // ---------- tiny DOM builder (text only, no innerHTML) ----------

  function h(tag, props) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        var value = props[key];
        if (value == null || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'disabled') node.disabled = Boolean(value);
        else if (key === 'open') node.open = Boolean(value);
        else if (key.indexOf('on') === 0 && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else node.setAttribute(key, value === true ? '' : String(value));
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      appendChild(node, arguments[i]);
    }
    return node;
  }

  function appendChild(node, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) {
      for (var i = 0; i < child.length; i++) appendChild(node, child[i]);
      return;
    }
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // ---------- locale formatting ----------

  function fmtTime(ms, mode) {
    if (ms == null || !isFinite(Number(ms))) return '—';
    var zh = isZh();
    var options = mode === 'date'
      ? { timeZone: DISPLAY_ZONE, month: zh ? 'numeric' : 'short', day: 'numeric' }
      : { timeZone: DISPLAY_ZONE, month: zh ? 'numeric' : 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
    return new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', options).format(new Date(Number(ms)));
  }

  function fmtCountdown(ms) {
    var total = Math.max(0, Math.ceil(ms / 1000));
    var days = Math.floor(total / 86400);
    var hours = Math.floor((total % 86400) / 3600);
    var minutes = Math.floor((total % 3600) / 60);
    var seconds = total % 60;
    function p(n) { return n < 10 ? '0' + n : String(n); }
    if (isZh()) {
      if (days > 0) return days + ' 天 ' + hours + ' 小时 ' + p(minutes) + ' 分';
      if (hours > 0) return hours + ' 小时 ' + p(minutes) + ' 分 ' + p(seconds) + ' 秒';
      if (minutes > 0) return minutes + ' 分 ' + p(seconds) + ' 秒';
      return seconds + ' 秒';
    }
    if (days > 0) return days + 'd ' + hours + 'h ' + p(minutes) + 'm';
    if (hours > 0) return hours + 'h ' + p(minutes) + 'm ' + p(seconds) + 's';
    if (minutes > 0) return minutes + 'm ' + p(seconds) + 's';
    return seconds + 's';
  }

  function durationText(range) {
    if (!range || range.length < 2) return '';
    var a = range[0];
    var b = range[1];
    if (a === b) return L(a + ' 分钟', a + ' min');
    return L(a + '–' + b + ' 分钟', a + '–' + b + ' min');
  }

  // ---------- analysis helpers (mirror lib/parser.mjs cycleDone) ----------

  function cycleDone(cycle) {
    if (cycle.doneAt != null && cycle.doneKind !== 'inferred') {
      return { at: cycle.doneAt, kind: cycle.doneKind || 'explicit' };
    }
    return null;
  }

  function byNumber(a, b, fallback) {
    var an = a == null ? Number.POSITIVE_INFINITY : Number(a);
    var bn = b == null ? Number.POSITIVE_INFINITY : Number(b);
    if (an !== bn) return an - bn;
    return fallback || 0;
  }

  function derivePrimary(data, now) {
    var cycles = (data && data.analysis && data.analysis.cycles) ? data.analysis.cycles : [];
    var active = cycles.filter(function (cycle) {
      return cycle.startAt != null && !cycleDone(cycle);
    }).sort(function (a, b) { return b.startAt - a.startAt; })[0] || null;

    var pending = cycles.filter(function (cycle) {
      return cycle.startAt == null && cycle.doneAt == null && cycle.schedule != null;
    }).sort(function (a, b) {
      return byNumber(a.scheduledAt, b.scheduledAt, (a.scheduleTweetAt || 0) - (b.scheduleTweetAt || 0));
    });
    // An upcoming target must still be ahead of us (or TBA). A past
    // announcement from earlier today must not mask a newer future reset.
    var upcoming = pending.filter(function (cycle) {
      return cycle.scheduledAt == null || cycle.scheduledAt > now;
    })[0] || pending.slice().sort(function (a, b) {
      return (b.scheduledAt || 0) - (a.scheduledAt || 0);
    })[0] || null;

    var latest = cycles.map(function (cycle) {
      return { cycle: cycle, done: cycleDone(cycle) };
    }).filter(function (entry) { return entry.done != null; }).sort(function (a, b) {
      return b.done.at - a.done.at;
    })[0] || null;

    // Once a started reset has passed its expected finish (or never had one),
    // a newly announced reset takes over the hero instead of a stale "in progress" state.
    var currentActive = active;
    if (currentActive && upcoming && (currentActive.expectedDoneAt == null || now >= currentActive.expectedDoneAt)) {
      currentActive = null;
    }
    var kind = currentActive ? 'active' : upcoming ? 'upcoming' : latest ? 'latest' : 'empty';
    return {
      kind: kind,
      active: currentActive,
      upcoming: upcoming,
      latest: latest ? latest.cycle : null,
      done: latest ? latest.done : null
    };
  }

  function signatureOf(primary, now) {
    var lang = isZh() ? 'zh' : 'en';
    if (!primary) return 'none|' + lang;
    if (primary.kind === 'upcoming') {
      var cycle = primary.upcoming;
      var at = cycle.scheduledAt;
      var phase = at == null ? 'tba' : (now >= at ? 'past' : 'future');
      return 'upcoming|' + cycle.id + '|' + phase + '|' + (cycle.scheduledPrecision || 'exact') + '|' + lang;
    }
    if (primary.kind === 'active') {
      var current = primary.active;
      var etaPhase = current.expectedDoneAt == null ? 'noeta' : (now >= current.expectedDoneAt ? 'past' : 'eta');
      return 'active|' + current.id + '|' + etaPhase + '|' + (primary.upcoming ? primary.upcoming.id : '') + '|' + lang;
    }
    if (primary.kind === 'latest') {
      return 'latest|' + primary.latest.id + '|' + (primary.done ? primary.done.kind : '') + '|' + lang;
    }
    return 'empty|' + lang;
  }

  function expiryOf(primary, now) {
    if (!primary) return null;
    if (primary.kind === 'upcoming') {
      var at = primary.upcoming.scheduledAt;
      return at == null ? null : { at: at, expired: now >= at };
    }
    if (primary.kind === 'active') {
      var eta = primary.active.expectedDoneAt;
      return eta == null ? null : { at: eta, expired: now >= eta };
    }
    return null;
  }

  function countdownText(primary, now) {
    if (!primary) return null;
    if (primary.kind === 'upcoming') {
      var cycle = primary.upcoming;
      var at = cycle.scheduledAt;
      var precision = cycle.scheduledPrecision || 'exact';
      if (at == null) return null;
      var diff = at - now;
      if (precision === 'exact' || precision === 'relative') {
        return diff > 0
          ? (L('倒计时 ', 'in ') + fmtCountdown(diff))
          : (L('已超过预告时间 ', 'past announced by ') + fmtCountdown(-diff));
      }
      if (precision === 'eod' || precision === 'day') {
        return diff > 0 ? (L('距截止 ', 'ends in ') + fmtCountdown(diff)) : null;
      }
      return null;
    }
    if (primary.kind === 'active') {
      var current = primary.active;
      if (current.expectedDoneAt != null) {
        var left = current.expectedDoneAt - now;
        if (left > 0) return L('预计还需 ', 'about ') + fmtCountdown(left) + L('', ' left');
      }
    }
    return null;
  }

  function updateCountdown(now) {
    if (!state.primary) return;
    var expiry = expiryOf(state.primary, now);
    var expiryEl = document.getElementById('expiry');
    if (expiryEl && expiry) {
      expiryEl.className = 'countdown ' + (expiry.expired ? 'tone-warn' : 'tone-ok');
      expiryEl.textContent = expiry.expired ? L('已过期', 'Expired') : L('未过期', 'Not expired');
    }
    var el = document.getElementById('countdown');
    if (!el) return;
    var text = countdownText(state.primary, now);
    if (text !== null) {
      el.hidden = false;
      el.textContent = text;
    } else {
      el.hidden = true;
    }
  }

  // ---------- content model ----------

  function quoteFrom(data, id, fallbackText, fallbackAt) {
    if (!id) return null;
    var item = null;
    var items = (data && data.items) ? data.items : [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].id === id) { item = items[i]; break; }
    }
    var text = (item && item.text) || fallbackText || '';
    if (!text) return null;
    return {
      id: id,
      text: text,
      createdMs: (item && item.createdMs) || fallbackAt || null,
      url: 'https://x.com/thsottiaux/status/' + id
    };
  }

  function findItem(data, id) {
    if (!id) return null;
    var items = (data && data.items) ? data.items : [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].id === id) return items[i];
    }
    return null;
  }

  function buildUpcomingModel(primary, data, now) {
    var cycle = primary.upcoming;
    var precision = cycle.scheduledPrecision || (cycle.schedule && cycle.schedule.precision) || 'exact';
    var at = cycle.scheduledAt;
    var model = {
      tone: 'accent',
      pulse: false,
      badge: L('下一次重置', 'Next reset'),
      label: L('下一次重置（北京时间）', 'Next reset (Beijing time)'),
      value: '—',
      expired: null,
      countdown: null,
      countdownTone: 'accent',
      quote: quoteFrom(data, cycle.scheduleTweetId, cycle.scheduleText, cycle.scheduleTweetAt)
    };
    if (at == null) {
      model.value = L('待公布', 'TBA');
      return model;
    }
    var overdue = now >= at;
    model.expired = overdue;
    model.tone = overdue ? 'warn' : 'accent';
    if (overdue) {
      model.badge = L('已过预告时间', 'Past announced time');
      model.label = L('原预告时间（北京时间）', 'Announced time (Beijing time)');
    }
    model.countdownTone = overdue ? 'warn' : 'accent';
    if (precision === 'exact' || precision === 'relative') {
      model.value = fmtTime(at, 'datetime');
    } else {
      model.value = fmtTime(at, 'date');
    }
    model.countdown = countdownText(primary, now);
    return model;
  }

  function buildActiveModel(primary, data, now) {
    var cycle = primary.active;
    var expected = cycle.expectedDoneAt;
    var model = {
      tone: 'active',
      pulse: true,
      badge: L('重置进行中', 'Reset in progress'),
      label: L('开始时间（北京时间）', 'Started at (Beijing time)'),
      value: fmtTime(cycle.startAt, 'datetime'),
      expired: null,
      countdown: null,
      countdownTone: 'active',
      quote: null
    };
    if (expected != null) {
      var pastEstimate = now >= expected;
      model.label = pastEstimate ? L('原预计完成时间（北京时间）', 'Original estimate (Beijing time)') : L('预计完成时间（北京时间）', 'Expected finish (Beijing time)');
      model.value = fmtTime(expected, 'datetime');
      model.tone = pastEstimate ? 'warn' : 'active';
      model.pulse = !pastEstimate;
      model.badge = pastEstimate ? L('等待完成公告', 'Awaiting completion') : L('重置进行中', 'Reset in progress');
      model.expired = pastEstimate;
      model.countdownTone = pastEstimate ? 'warn' : 'active';
      model.countdown = countdownText(primary, now);
    }
    var quoteId = cycle.startTweetId;
    var quoteText = cycle.startText;
    var quoteAt = cycle.startTweetAt;
    if (cycle.durationTweetId) {
      var durationItem = findItem(data, cycle.durationTweetId);
      if (durationItem) {
        quoteId = cycle.durationTweetId;
        quoteText = durationItem.text;
        quoteAt = durationItem.createdMs;
      }
    }
    model.quote = quoteFrom(data, quoteId, quoteText, quoteAt);
    return model;
  }

  function buildLatestModel(primary, data) {
    var cycle = primary.latest;
    var done = primary.done || { at: cycle.doneAt, kind: cycle.doneKind || 'explicit' };
    var kind = done.kind || cycle.doneKind || 'explicit';
    var model = {
      tone: 'ok',
      pulse: false,
      badge: kind === 'mostly' ? L('基本完成', 'Mostly complete') : L('已完成', 'Completed'),
      label: L('完成时间（北京时间）', 'Completed at (Beijing time)'),
      value: fmtTime(done.at, 'datetime'),
      expired: null,
      countdown: null,
      countdownTone: 'muted',
      quote: null
    };
    model.quote = quoteFrom(data, cycle.doneTweetId, cycle.doneText, cycle.doneTweetAt);
    return model;
  }

  function buildEmptyModel(data) {
    return {
      tone: 'muted',
      pulse: false,
      badge: L('暂无重置公告', 'No reset announcement yet'),
      label: L('重置时间（北京时间）', 'Reset time (Beijing time)'),
      value: '—',
      expired: null,
      countdown: null,
      countdownTone: 'muted',
      quote: null
    };
  }

  function buildModel(primary, data, now) {
    if (primary.kind === 'upcoming') return buildUpcomingModel(primary, data, now);
    if (primary.kind === 'active') return buildActiveModel(primary, data, now);
    if (primary.kind === 'latest') return buildLatestModel(primary, data);
    return buildEmptyModel(data);
  }

  // ---------- pieces ----------

  function makeBadge() {
    var dot = h('span', { class: 'dot' });
    var text = h('span');
    var badge = h('span', { class: 'badge' }, dot, text);
    return {
      node: badge,
      set: function (tone, label, pulse) {
        badge.className = 'badge tone-' + (tone || 'muted');
        dot.className = 'dot' + (pulse ? ' pulse' : '');
        text.textContent = label;
      }
    };
  }

  function buildQuote(quote) {
    var block = h('blockquote', { class: 'quote' });
    block.appendChild(h('p', { class: 'quote-text' }, quote.text));
    var meta = h('div', { class: 'quote-meta' });
    if (quote.createdMs) {
      meta.appendChild(h('span', { class: 'quote-time' }, fmtTime(quote.createdMs, 'datetime')));
    }
    if (quote.url) {
      meta.appendChild(h('a', {
        class: 'quote-link',
        href: quote.url,
        target: '_blank',
        rel: 'noopener'
      }, L('在 X 查看原文 ↗', 'View on X ↗')));
    }
    block.appendChild(meta);
    return block;
  }

  function kindLabel(kind) {
    if (kind === 'schedule') return L('预告', 'Announced');
    if (kind === 'start') return L('开始', 'Started');
    if (kind === 'duration') return L('时长', 'ETA');
    if (kind === 'mostly') return L('基本完成', 'Mostly done');
    if (kind === 'done') return L('完成', 'Landed');
    return String(kind || 'update');
  }

  function buildHistory(data) {
    var events = (data && data.analysis && data.analysis.events) ? data.analysis.events : [];
    if (!events.length) return null;
    var details = h('details', { class: 'history' });
    details.open = Boolean(state.historyOpen);
    details.addEventListener('toggle', function () {
      state.historyOpen = Boolean(details.open);
    });
    var summary = h('summary', { class: 'history-summary' },
      h('span', { class: 'history-title' }, L('最近动态', 'Recent updates')),
      h('span', { class: 'history-count' }, String(events.length)),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, '▾')
    );
    details.appendChild(summary);
    var list = h('div', { class: 'history-list' });
    for (var i = 0; i < events.length; i++) {
      var event = events[i];
      var time = h('div', { class: 'event-time' },
        h('div', { class: 'local' }, fmtTime(event.createdMs, 'datetime'))
      );
      var tags = h('div', { class: 'event-tags' });
      var kinds = event.kinds || [];
      for (var k = 0; k < kinds.length; k++) {
        tags.appendChild(h('span', { class: 'tag tag-' + kinds[k] }, kindLabel(kinds[k])));
      }
      var link = h('a', {
        class: 'event-text',
        href: event.url || ('https://x.com/thsottiaux/status/' + event.id),
        target: '_blank',
        rel: 'noopener',
        title: L('在 X 查看', 'View on X')
      }, event.text, ' ', h('span', { class: 'out', 'aria-hidden': 'true' }, '↗'));
      var body = h('div', { class: 'event-body' }, tags, link);
      list.appendChild(h('div', { class: 'event' }, time, body));
    }
    details.appendChild(list);
    return details;
  }

  function buildLlmResults(data) {
    var llm = data && data.llm ? data.llm : null;
    if (!llm || !llm.enabled) return null;
    var results = Array.isArray(llm.results) ? llm.results : [];
    var raw = llm.rawResponse ? String(llm.rawResponse) : '';
    if (!results.length && !raw) return null;

    var details = h('details', { class: 'history llm-results' });
    details.open = Boolean(state.llmOpen);
    details.addEventListener('toggle', function () {
      state.llmOpen = Boolean(details.open);
    });
    var modelLabel = String(llm.model || L('大模型', 'LLM'));
    if (llm.cached) modelLabel += ' · ' + L('使用缓存', 'cached');
    var summary = h('summary', { class: 'history-summary' },
      h('span', { class: 'history-title' }, L('大模型返回', 'Model output')),
      h('span', { class: 'settings-mode llm-model' }, modelLabel),
      h('span', { class: 'history-count' }, results.length ? String(results.length) : '!'),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, '▾')
    );
    details.appendChild(summary);

    var body = h('div', { class: 'llm-body' });
    if (llm.status === 'error') {
      body.appendChild(h('p', { class: 'warning' }, L(
        '大模型返回无效，已回退到本地规则：' + String(llm.error || 'invalid response'),
        'Invalid model output; using local rules: ' + String(llm.error || 'invalid response')
      )));
    }
    if (raw) {
      body.appendChild(h('div', { class: 'llm-subhead' }, L('原始返回', 'Raw response')));
      body.appendChild(h('pre', { class: 'llm-raw' }, raw));
    }
    if (results.length) {
      body.appendChild(h('div', { class: 'llm-subhead' }, L('逐条结果', 'Per-post results')));
      var list = h('div', { class: 'llm-list' });
      for (var i = 0; i < results.length; i++) {
        var result = results[i] || {};
        var answer = result.kind === 'time' && result.time
          ? String(result.time)
          : (result.kind === 'none' ? L('没有', 'None') : String(result.raw || '—'));
        var head = h('div', { class: 'llm-item-head' },
          h('span', { class: 'llm-index' }, String(result.index || (i + 1))),
          h('a', {
            class: 'llm-post-time',
            href: 'https://x.com/thsottiaux/status/' + String(result.id || ''),
            target: '_blank', rel: 'noopener',
            title: L('在 X 查看原文', 'View on X')
          }, fmtTime(result.createdMs, 'datetime') + ' ↗'),
          h('span', { class: 'llm-answer ' + (result.kind === 'time' ? 'is-time' : 'is-none') }, answer)
        );
        var text = String(result.text || '');
        var item = h('div', { class: 'llm-item' }, head,
          h('p', { class: 'llm-item-text', title: text }, text)
        );
        list.appendChild(item);
      }
      body.appendChild(list);
    }
    details.appendChild(body);
    return details;
  }

  function applyLlmOptions(options) {
    var source = options || {};
    state.llm = {
      enabled: source.llmEnabled === true || source.llmEnabled === 'true',
      provider: String(source.llmProvider || ''),
      model: String(source.llmModel || '')
    };
  }

  // ---------- Magpie gateway catalog helpers ----------

  function llmCatalogModels(data) {
    var catalog = data && data.llmCatalog ? data.llmCatalog : null;
    return catalog && Array.isArray(catalog.models) ? catalog.models : [];
  }

  function llmProvidersFrom(models) {
    var byId = {};
    var list = [];
    (models || []).forEach(function (model) {
      var id = String(model.provider || '');
      if (!id) return;
      if (!byId[id]) {
        byId[id] = { id: id, name: String(model.providerName || id), count: 0 };
        list.push(byId[id]);
      }
      byId[id].count += 1;
    });
    return list;
  }

  function modelsForProvider(models, provider) {
    if (!provider) return models || [];
    return (models || []).filter(function (model) {
      return String(model.provider || '') === provider || String(model.id || '').indexOf(provider + '/') === 0;
    });
  }

  function modelDisplayName(model) {
    var label = String(model.label || model.name || model.id || '');
    var parts = label.split(' · ');
    return parts[0].trim() || String(model.id || '');
  }

  function parsingLine(data) {
    var llm = data && data.llm ? data.llm : null;
    var parser = data && data.analysis ? data.analysis.parser : null;
    if (parser === 'llm') {
      var modelName = (llm && llm.model) ? String(llm.model) : L('大模型', 'LLM');
      if (llm && llm.cached) {
        return L('当前解析：大模型（' + modelName + '，使用缓存）', 'Parsing: LLM (' + modelName + ', cached)');
      }
      return L('当前解析：大模型（' + modelName + '）', 'Parsing: LLM (' + modelName + ')');
    }
    if (llm && llm.enabled) {
      if (llm.status === 'error') return L('当前解析：本地规则（大模型失败，已回退）', 'Parsing: local rules (LLM failed, fallback)');
      if (llm.status === 'not_configured') return L('当前解析：本地规则（大模型配置不完整）', 'Parsing: local rules (LLM not configured)');
      if (llm.status === 'no_input') return L('当前解析：本地规则（大模型无推文可分析）', 'Parsing: local rules (no posts for LLM)');
      return L('当前解析：本地规则（大模型未生效）', 'Parsing: local rules (LLM not active)');
    }
    return L('当前解析：本地规则', 'Parsing: local rules');
  }

  function buildFooter(data) {
    return h('div', { class: 'footnote' },
      h('div', {}, L('来源：@thsottiaux 的公开推文（经 FxTwitter）', 'Source: public posts from @thsottiaux (via FxTwitter)')),
      h('div', {}, parsingLine(data)),
      h('div', {}, L(
        '时间均为北京时间（Asia/Shanghai）。页面打开时约每 5 分钟检查一次。',
        'All times are Beijing time (Asia/Shanghai). Checks about every 5 minutes while open.'
      ))
    );
  }

  function llmModeText() {
    if (!state.llm.enabled) return L('本地规则', 'Local rules');
    var models = llmCatalogModels(globalThis.CHATGPT_RESET);
    var provider = String(state.llm.provider || '');
    var model = String(state.llm.model || '').trim();
    if (model) {
      var foundModel = null;
      models.forEach(function (item) { if (String(item.id) === model) foundModel = item; });
      return 'AI · ' + (foundModel ? modelDisplayName(foundModel) : model);
    }
    if (provider) {
      var foundProvider = null;
      llmProvidersFrom(models).forEach(function (item) { if (item.id === provider) foundProvider = item; });
      return 'AI · ' + (foundProvider ? foundProvider.name : provider);
    }
    return 'AI · ' + L('Magpie 网关', 'Magpie gateway');
  }

  function buildSettings(data) {
    var details = h('details', { class: 'settings' });
    details.open = Boolean(state.settingsOpen);
    details.addEventListener('toggle', function () {
      state.settingsOpen = Boolean(details.open);
    });
    var mode = h('span', { class: 'settings-mode' }, llmModeText());
    var summary = h('summary', { class: 'history-summary' },
      h('span', { class: 'history-title' }, L('解析设置', 'Parsing settings')),
      mode,
      h('span', { class: 'chev', 'aria-hidden': 'true' }, '▾')
    );
    details.appendChild(summary);

    var body = h('div', { class: 'settings-body' });
    var toggle = h('input', { id: 'llm-enabled', type: 'checkbox' });
    toggle.checked = Boolean(state.llm.enabled);
    toggle.addEventListener('change', function () {
      state.llm.enabled = Boolean(toggle.checked);
      state.settingsError = null;
      mode.textContent = llmModeText();
    });
    body.appendChild(h('label', { class: 'setting-toggle', for: 'llm-enabled' },
      toggle,
      h('span', { class: 'setting-toggle-text' },
        h('span', { class: 'setting-toggle-title' }, L('使用大模型辅助解析', 'Use an LLM for parsing')),
        h('span', { class: 'setting-toggle-desc' }, L(
          '可选。开启后，宿主通过 Magpie 网关调用你在 Magpie 中配置的模型供应商，每次把最新 5 篇 @thsottiaux 原创推文（跳过回复和转发）的北京时间发布时间和正文交给大模型；大模型逐条返回重置时间（北京时间）或“没有”，原始返回和逐条结果会直接展示在本页。模型补出的时间也可以成为新的重置预告；重置的开始、进行中和完成仍由本地规则识别。请求失败或输出无效时自动回退到本地规则。无需在插件里填写 API Key。',
          'Optional. On each request, the host sends the Beijing publication time and text of the latest 5 original @thsottiaux posts (skipping replies and reposts) to your Magpie-configured provider through the Magpie gateway. The model returns a reset time (Beijing time) or none for each post; both its raw response and per-post results are shown on this page. A time supplied by the model can also create a new reset announcement. Local rules still identify reset starts, progress and completion. Falls back to local rules if the request or output is invalid. No API key needed in this plugin.'
        ))
      )
    ));

    var models = llmCatalogModels(data);
    var providers = llmProvidersFrom(models);
    var grid = h('div', { class: 'settings-grid' });
    var providerSelect = h('select', { id: 'llm-provider', class: 'input' });
    providerSelect.appendChild(h('option', { value: '' }, L('Magpie 网关（自动选择模型）', 'Magpie gateway (auto-select model)')));
    providers.forEach(function (provider) {
      providerSelect.appendChild(h('option', { value: provider.id }, provider.name + (provider.count > 1 ? ' (' + provider.count + ')' : '')));
    });
    if (state.llm.provider && !providers.some(function (provider) { return provider.id === state.llm.provider; })) {
      providerSelect.appendChild(h('option', { value: state.llm.provider }, state.llm.provider + L('（当前不可用）', ' (unavailable)')));
    }
    providerSelect.value = state.llm.provider || '';

    var modelSelect = h('select', { id: 'llm-model', class: 'input' });
    function fillModelSelect() {
      clearNode(modelSelect);
      var provider = String(providerSelect.value || '');
      var pool = modelsForProvider(models, provider);
      var auto = pool[0] || null;
      modelSelect.appendChild(h('option', { value: '' }, auto
        ? L('自动（当前：' + modelDisplayName(auto) + '）', 'Automatic (currently ' + modelDisplayName(auto) + ')')
        : L('自动', 'Automatic')));
      pool.forEach(function (model) {
        var label = modelDisplayName(model);
        if (!provider) label += ' · ' + String(model.providerName || model.provider || '');
        modelSelect.appendChild(h('option', { value: model.id }, label));
      });
      var chosen = String(state.llm.model || '');
      if (chosen && !pool.some(function (model) { return String(model.id) === chosen; })) {
        modelSelect.appendChild(h('option', { value: chosen }, chosen + L('（当前不可用）', ' (unavailable)')));
      }
      modelSelect.value = chosen;
    }
    fillModelSelect();
    providerSelect.addEventListener('change', function () {
      state.llm.provider = providerSelect.value;
      state.llm.model = '';
      state.settingsError = null;
      fillModelSelect();
      mode.textContent = llmModeText();
    });
    modelSelect.addEventListener('change', function () {
      state.llm.model = modelSelect.value;
      state.settingsError = null;
      mode.textContent = llmModeText();
    });
    grid.appendChild(h('div', { class: 'field' },
      h('label', { class: 'field-label', for: 'llm-provider' }, L('供应商', 'Provider')),
      providerSelect
    ));
    grid.appendChild(h('div', { class: 'field' },
      h('label', { class: 'field-label', for: 'llm-model' }, L('模型', 'Model')),
      modelSelect
    ));
    body.appendChild(grid);
    body.appendChild(h('p', { class: 'settings-hint' }, L(
      '请求经由本机 Magpie 网关发往你在 Magpie 中配置的供应商，使用网关凭据，无需在此填写 Base URL 或 API Key。供应商选“Magpie 网关”时自动使用网关列出的第一个模型；也可以只选供应商或进一步指定模型。每次发送最新 5 篇原创推文的时间与正文；这 5 篇的内容、提示词与配置未变时复用缓存，不重复调用大模型。',
      'Requests go through the local Magpie gateway to the provider configured in Magpie, using the gateway credentials; no Base URL or API key is needed here. With “Magpie gateway” selected, the first model listed by the gateway is used; you can also pick a provider or a specific model. Only the time and text of the latest 5 original posts are sent. When those posts, the prompts and the settings are unchanged, the cached model result is reused without another call.'
    )));
    if (data && data.llmCatalog && !data.llmCatalog.available) {
      body.appendChild(h('p', { class: 'warning' }, L(
        '无法读取 Magpie 网关模型列表：' + String(data.llmCatalog.error || 'unknown error') + '。' + (models.length ? '正在显示上次缓存的列表。' : '请确认 Magpie 网关正在运行，然后刷新。'),
        'Could not read the Magpie gateway model list: ' + String(data.llmCatalog.error || 'unknown error') + '. ' + (models.length ? 'Showing the last cached list.' : 'Make sure the gateway is running, then refresh.')
      )));
    }
    if (models.length) {
      body.appendChild(h('p', { class: 'settings-hint' }, L(
        'Magpie 网关当前列出 ' + providers.length + ' 个供应商、' + models.length + ' 个模型。',
        'Magpie gateway currently lists ' + providers.length + ' providers and ' + models.length + ' models.'
      )));
    } else if (data && data.llmCatalog && data.llmCatalog.available) {
      body.appendChild(h('p', { class: 'warning' }, L(
        'Magpie 网关没有列出任何可用模型。请先在 Magpie 中配置模型供应商，然后刷新。',
        'The Magpie gateway lists no models. Configure a model provider in Magpie, then refresh.'
      )));
    }
    if (state.settingsError) {
      body.appendChild(h('p', { class: 'warning' }, state.settingsError));
    }
    var save = h('button', {
      id: 'save-llm', class: 'primary', type: 'button',
      onclick: function () { saveSettings(data); }
    }, state.settingsSaving ? L('保存中…', 'Saving…') : L('保存并重新解析', 'Save & re-parse'));
    save.disabled = Boolean(state.settingsSaving);
    body.appendChild(h('div', { class: 'settings-actions' }, save));
    details.appendChild(body);
    return details;
  }

  // ---------- paint / refresh ----------

  function snapshotKey(data) {
    if (!data) return 'missing';
    var analysis = data.analysis || {};
    var llm = data.llm || {};
    var catalog = data.llmCatalog || {};
    return [
      data.fetchedAt || 0,
      data.lastAttemptAt || 0,
      data.refreshing ? 1 : 0,
      data.refreshRequestAt || 0,
      data.refreshStartedAt || 0,
      data.error || '',
      analysis.parser || '',
      analysis.generatedAt || 0,
      (data.items || []).length,
      (analysis.cycles || []).length,
      (analysis.events || []).length,
      llm.status || '',
      llm.enabled ? 1 : 0,
      llm.model || '',
      llm.cached ? 1 : 0,
      llm.optionsHash || '',
      llm.updatedAt || 0,
      llm.rawResponse || '',
      (llm.results || []).map(function (result) {
        return [result.id || '', result.kind || '', result.time || '', result.raw || ''].join(':');
      }).join(','),
      (catalog.models || []).length,
      catalog.available ? 1 : 0
    ].join('|');
  }

  function refreshButton(data, busy) {
    var button = h('button', {
      id: 'refresh',
      class: 'refresh',
      type: 'button',
      title: L('刷新重置信息', 'Refresh reset information'),
      'aria-label': L('刷新重置信息', 'Refresh reset information'),
      onclick: function () { requestRefresh(); }
      },
      h('span', { class: 'refresh-icon', 'aria-hidden': 'true' }, '↻'),
      h('span', {}, busy ? L('更新中…', 'Updating…') : L('刷新', 'Refresh'))
    );
    button.disabled = Boolean(busy);
    return button;
  }

  function paintBoot(app) {
    var root = h('div', { class: 'panel' },
      h('section', { class: 'hero boot' },
        h('span', { class: 'spinner', 'aria-hidden': 'true' }),
        h('span', {}, L('正在加载 ChatGPT 重置…', 'Loading ChatGPT reset…'))
      )
    );
    app.appendChild(root);
  }

  function paint() {
    var app = document.getElementById('app');
    if (!app) return;
    clearNode(app);
    if (!state.ready) {
      paintBoot(app);
      return;
    }
    var data = globalThis.CHATGPT_RESET;
    state.paintedSnapshotKey = snapshotKey(data);
    var now = Date.now();
    var busy = state.requesting || (Boolean(data && data.refreshing) && !state.requestTimedOut);
    var button = refreshButton(data, busy);
    var badge = makeBadge();
    var root = h('div', { class: 'panel' });

    if (!data) {
      state.primary = null;
      state.sig = 'missing|' + (state.bootError || state.requestTimedOut ? 'failed' : 'loading') + '|' + (isZh() ? 'zh' : 'en');
      var failed = state.bootError || state.requestTimedOut;
      badge.set(failed ? 'warn' : 'active', failed ? L('无法加载', 'Could not load') : L('正在获取数据', 'Fetching data'), !failed && !state.requesting);
      var top = h('div', { class: 'hero-top' }, badge.node, button);
      var hero = h('section', { class: 'hero' }, top,
        h('h2', { class: 'hero-label' }, L('ChatGPT 重置', 'ChatGPT reset')),
        h('div', { class: 'value' }, failed ? '—' : '…'),
        h('p', { class: 'sub' }, failed
          ? L('请确认 Magpie 已加载本插件，然后重试。', 'Make sure Magpie loaded this plugin, then try again.')
          : L('正在从 @thsottiaux 的公开推文获取重置信息…', 'Fetching reset information from @thsottiaux’s public posts…'))
      );
      if (state.requestError) {
        hero.appendChild(h('p', { class: 'warning' }, L('无法请求更新：' + state.requestError, 'Could not request a refresh: ' + state.requestError)));
      } else if (failed) {
        hero.appendChild(h('p', { class: 'warning' }, L('未能获取数据，请稍后点击“刷新”重试。', 'Data could not be fetched. Try “Refresh” again in a moment.')));
      }
      root.appendChild(hero);
      app.appendChild(root);
      return;
    }

    var primary = derivePrimary(data, now);
    state.primary = primary;
    state.sig = signatureOf(primary, now);
    var model = buildModel(primary, data, now);
    badge.set(model.tone, model.badge, model.pulse);

    var heroTop = h('div', { class: 'hero-top' }, badge.node, button);
    var heroNode = h('section', { class: 'hero' }, heroTop);
    heroNode.appendChild(h('h2', { class: 'hero-label' }, model.label));
    heroNode.appendChild(h('div', { class: 'value' }, model.value));
    if (model.expired !== null || model.countdown) {
      var chips = h('div', { class: 'chips' });
      if (model.expired !== null) {
        chips.appendChild(h('span', {
          id: 'expiry',
          class: 'countdown ' + (model.expired ? 'tone-warn' : 'tone-ok')
        }, model.expired ? L('已过期', 'Expired') : L('未过期', 'Not expired')));
      }
      if (model.countdown) {
        chips.appendChild(h('span', {
          class: 'countdown tone-' + (model.countdownTone || 'accent'),
          id: 'countdown'
        }, model.countdown));
      }
      heroNode.appendChild(chips);
    }

    if (state.requestError) {
      heroNode.appendChild(h('p', { class: 'warning' }, L('无法请求更新：' + state.requestError, 'Could not request a refresh: ' + state.requestError)));
    }
    if (data.error) {
      heroNode.appendChild(h('p', { class: 'warning' }, L('上次更新失败：' + data.error + '。当前显示缓存数据。', 'Last update failed: ' + data.error + '. Showing cached data.')));
    }
    if (!data.refreshing && data.llm) {
      if (data.llm.enabled && data.llm.status === 'not_configured') {
        heroNode.appendChild(h('p', { class: 'warning' }, L('已开启大模型解析，但未能从 Magpie 网关解析到可用模型；当前使用本地规则。请在下方“解析设置”选择供应商，或检查 Magpie 的模型配置。', 'LLM parsing is on, but no usable model could be resolved from the Magpie gateway. Using local rules; pick a provider in “Parsing settings” below or check Magpie’s model configuration.')));
      } else if (data.llm.status === 'error') {
        heroNode.appendChild(h('p', { class: 'warning' }, L('大模型解析失败，已回退到本地规则：' + data.llm.error, 'LLM parsing failed; using local rules instead: ' + data.llm.error)));
      }
    }
    if ((state.requesting || data.refreshing) && !state.requestTimedOut) {
      heroNode.appendChild(h('p', { class: 'warning info' }, data.fetchedAt
        ? L('正在后台更新，显示的是上次数据。', 'Updating in the background; showing the previous snapshot.')
        : L('正在获取重置数据…', 'Fetching reset data…')));
    }
    if (state.requestTimedOut && !state.requestError) {
      heroNode.appendChild(h('p', { class: 'warning' }, L('更新超时，当前显示缓存数据。请点击“刷新”重试。', 'Refresh timed out; showing cached data. Try “Refresh” again.')));
    }
    if (model.quote) heroNode.appendChild(buildQuote(model.quote));
    root.appendChild(heroNode);

    var history = buildHistory(data);
    var llmResults = buildLlmResults(data);
    if (llmResults) root.appendChild(llmResults);
    if (history) root.appendChild(history);
    root.appendChild(buildSettings(data));
    root.appendChild(buildFooter(data));
    app.appendChild(root);
    updateCountdown(now);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function loadSnapshotScript() {
    return new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      var settled = false;
      function finish(ok) {
        if (settled) return;
        settled = true;
        script.onload = null;
        script.onerror = null;
        if (script.parentNode) script.parentNode.removeChild(script);
        if (ok) resolve(globalThis.CHATGPT_RESET);
        else reject(new Error('snapshot unavailable'));
      }
      script.src = 'data.js?t=' + Date.now() + '-' + (++state.scriptSeq);
      script.onload = function () { finish(true); };
      script.onerror = function () { finish(false); };
      (document.head || document.documentElement).appendChild(script);
    });
  }

  function refreshSnapshotFromDisk() {
    if (state.snapshotPromise) return state.snapshotPromise;
    state.snapshotPromise = loadSnapshotScript().then(function (data) {
      state.snapshotPromise = null;
      return data;
    }, function (error) {
      state.snapshotPromise = null;
      throw error;
    });
    return state.snapshotPromise;
  }

  function failAwaiting(message) {
    stopPolling();
    state.requesting = false;
    state.awaitingRequestAt = 0;
    state.awaitingStartedAt = 0;
    state.requestTimedOut = true;
    state.requestError = message;
    paint();
  }

  function handlePollResult(data) {
    if (!state.requesting) return;
    var now = Date.now();
    var requestedAt = Number(state.awaitingRequestAt || 0);
    var pickedUp = requestedAt <= 0 || (Boolean(data) && Number(data.refreshRequestAt || 0) >= requestedAt);
    var complete = Boolean(data) && pickedUp && !data.refreshing;
    if (complete) {
      stopPolling();
      state.requesting = false;
      state.awaitingRequestAt = 0;
      state.awaitingStartedAt = 0;
      state.requestTimedOut = false;
      if (data === globalThis.CHATGPT_RESET) {
        state.paintedSnapshotKey = '';
        paint();
      } else {
        globalThis.CHATGPT_RESET = data;
        state.paintedSnapshotKey = '';
        paint();
      }
      return;
    }
    var waited = state.awaitingStartedAt > 0 ? now - state.awaitingStartedAt : 0;
    if (data && data.refreshing && pickedUp) {
      var started = Number(data.refreshStartedAt || data.lastAttemptAt || 0);
      if ((started > 0 && now - started > REFRESH_WAIT_MS) || waited > REFRESH_WAIT_MS + 30000) {
        failAwaiting(L('刷新超时，请重试。', 'Refresh timed out — please try again.'));
        return;
      }
    } else if (requestedAt > 0 && waited > PICKUP_WAIT_MS) {
      failAwaiting(L('刷新请求未生效，请重试。', 'Refresh request was not picked up — please try again.'));
      return;
    } else if (!data && waited > PICKUP_WAIT_MS) {
      failAwaiting(L('刷新请求未生效，请重试。', 'Refresh request was not picked up — please try again.'));
      return;
    }
    state.pollTimer = setTimeout(runPollStep, POLL_INTERVAL_MS);
  }

  function runPollStep() {
    state.pollTimer = null;
    if (!state.requesting) return;
    refreshSnapshotFromDisk().then(function (data) {
      handlePollResult(data);
    }, function () {
      handlePollResult(globalThis.CHATGPT_RESET);
    });
  }

  function pollForSnapshot() {
    stopPolling();
    if (!state.requesting) return;
    state.pollTimer = setTimeout(runPollStep, POLL_INTERVAL_MS);
  }

  function requestRefresh() {
    if (state.requesting) return;
    state.requesting = true;
    state.requestError = null;
    state.requestTimedOut = false;
    state.awaitingRequestAt = 0;
    state.awaitingStartedAt = Date.now();
    paint();
    Promise.resolve().then(function () {
      return magpie.options.get();
    }).then(function (current) {
      var next = {};
      var source = current || {};
      Object.keys(source).forEach(function (key) { next[key] = source[key]; });
      var requestedAt = Date.now();
      next.refreshAt = requestedAt;
      return magpie.options.set(next).then(function () { return requestedAt; });
    }).then(function (requestedAt) {
      if (!state.requesting) return;
      state.awaitingRequestAt = requestedAt;
      state.awaitingStartedAt = Date.now();
      pollForSnapshot();
    }).catch(function (error) {
      stopPolling();
      state.requesting = false;
      state.requestError = String((error && error.message) || error || 'refresh failed');
      paint();
    });
  }

  function saveSettings(data) {
    if (state.settingsSaving) return;
    var llm = state.llm;
    var provider = String(llm.provider || '').trim();
    var model = String(llm.model || '').trim();
    if (llm.enabled) {
      var models = llmCatalogModels(data || globalThis.CHATGPT_RESET);
      var pool = modelsForProvider(models, provider);
      if (provider && models.length && !pool.length) {
        state.settingsOpen = true;
        state.settingsError = L('所选供应商在 Magpie 网关中没有可用模型，请重新选择。', 'The selected provider has no available models on the Magpie gateway. Pick another one.');
        paint();
        return;
      }
      if (model) {
        if (models.length && !pool.some(function (item) { return String(item.id) === model; })) {
          state.settingsOpen = true;
          state.settingsError = L('所选模型不属于当前供应商，或已不在 Magpie 网关的模型列表中，请重新选择。', 'The selected model does not belong to the current provider or is no longer listed by the Magpie gateway. Pick another one.');
          paint();
          return;
        }
      } else if (!pool.length) {
        state.settingsOpen = true;
        state.settingsError = L('Magpie 网关当前没有列出可用模型。请确认 Magpie 网关正在运行并在 Magpie 中配置了模型供应商。', 'The Magpie gateway currently lists no available models. Make sure the gateway is running and a model provider is configured in Magpie.');
        paint();
        return;
      }
    }
    state.settingsError = null;
    state.settingsSaving = true;
    state.settingsOpen = true;
    paint();
    Promise.resolve().then(function () {
      return magpie.options.get();
    }).then(function (current) {
      var next = {};
      var source = current || {};
      Object.keys(source).forEach(function (key) { next[key] = source[key]; });
      next.llmEnabled = Boolean(llm.enabled);
      next.llmProvider = provider;
      next.llmModel = model;
      // Remove the old manual endpoint/API-key options so no secret lingers.
      delete next.llmBaseUrl;
      delete next.llmApiKey;
      var requestedAt = Date.now();
      next.refreshAt = requestedAt;
      return magpie.options.set(next).then(function () { return requestedAt; });
    }).then(function (requestedAt) {
      state.settingsSaving = false;
      state.requesting = true;
      state.requestError = null;
      state.requestTimedOut = false;
      state.awaitingRequestAt = requestedAt;
      state.awaitingStartedAt = Date.now();
      paint();
      pollForSnapshot();
    }).catch(function (error) {
      state.settingsSaving = false;
      state.settingsError = L('保存失败：', 'Save failed: ') + String((error && error.message) || error || 'unknown error');
      paint();
    });
  }

  function startTimers() {
    if (state.tickTimer) return;
    state.tickTimer = setInterval(function () {
      if (!state.ready) return;
      var data = globalThis.CHATGPT_RESET;
      if (!data) return;
      var now = Date.now();
      var primary = derivePrimary(data, now);
      if (signatureOf(primary, now) !== state.sig) {
        paint();
      } else {
        updateCountdown(now);
      }
    }, 1000);
    state.watchTimer = setInterval(function () {
      if (!state.ready || !state.visible || state.requesting || state.requestTimedOut) return;
      var data = globalThis.CHATGPT_RESET;
      if (!data || data.refreshing) return;
      var now = Date.now();
      var age = now - (data.fetchedAt || 0);
      var sinceAttempt = now - (data.lastAttemptAt || 0);
      if ((!data.fetchedAt || age > STALE_MS) && sinceAttempt > RETRY_GAP_MS) requestRefresh();
    }, 30 * 1000);
    state.snapshotTimer = setInterval(function () {
      if (!state.ready || !state.visible || state.requesting || state.snapshotPromise) return;
      refreshSnapshotFromDisk().then(function (data) {
        if (!state.requesting && data && snapshotKey(data) !== state.paintedSnapshotKey) paint();
      }, function () {});
    }, SNAPSHOT_SYNC_MS);
  }

  function maybeAutoLoad() {
    if (state.autoChecked) return;
    state.autoChecked = true;
    var data = globalThis.CHATGPT_RESET;
    var now = Date.now();
    if (state.requestTimedOut) { paint(); return; }
    if (!data) {
      requestRefresh();
      return;
    }
    if (data.refreshing) {
      var started = Number(data.refreshStartedAt || data.lastAttemptAt || now);
      if (started > 0 && now - started > REFRESH_WAIT_MS) {
        state.requestTimedOut = true;
        state.requestError = L('刷新超时，请重试。', 'Refresh timed out — please try again.');
        paint();
        return;
      }
      state.requesting = true;
      state.awaitingRequestAt = 0;
      state.awaitingStartedAt = started > 0 ? started : now;
      paint();
      pollForSnapshot();
      return;
    }
    var age = now - (data.fetchedAt || 0);
    var sinceAttempt = now - (data.lastAttemptAt || 0);
    if ((!data.fetchedAt || age > STALE_MS) && sinceAttempt > RETRY_GAP_MS) {
      requestRefresh();
    }
  }



  function init() {
    paint();
    Promise.resolve().then(function () {
      return magpie.ready;
    }).then(function (theme) {
      state.theme = theme || null;
      var lang = (theme && theme.lang) || (function () {
        try { return navigator.language; } catch (_) { return 'zh'; }
      })();
      state.lang = String(lang || 'zh');
      return Promise.resolve().then(function () {
        return magpie.options.get();
      }).catch(function () { return null; });
    }).then(function (options) {
      applyLlmOptions(options);
      state.ready = true;
      try {
        if (typeof magpie.visible === 'boolean') state.visible = magpie.visible;
      } catch (_) {}
      if (typeof magpie.onTheme === 'function') {
        magpie.onTheme(function (next) {
          if (next && next.lang) state.lang = String(next.lang);
          paint();
        });
      }
      if (typeof magpie.onVisibility === 'function') {
        magpie.onVisibility(function (visible) {
          state.visible = Boolean(visible);
          if (state.visible) paint();
        });
      }
      paint();
      startTimers();
      maybeAutoLoad();
    }).catch(function (error) {
      state.ready = true;
      state.bootError = true;
      state.requestError = String((error && error.message) || error || 'bridge unavailable');
      paint();
    });
  }

  init();
})();

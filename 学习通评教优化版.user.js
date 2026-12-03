// ==UserScript==
// @name         学习通评教
// @namespace    https://local.tools/chaoxing-eval
// @version      3.4.0
// @description  学习通评教：每份评价前自动清理临时状态，减少页面切换与提交过程中的误报。
// @author       local
// @match        *://*.chaoxing.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ---------------- 配置（按本校实际情况改这里） ---------------- */
  const CFG = {
    score: 20,                 // 固定分模式下填的分
    scoreMode: 'fixed',        // 'fixed' 固定分 | 'max' 按 maxscore 满分 | 'jitter' 微扰
    jitter: [0, -1, -2, 0, -1],// 有些学校禁止所有指标同分，见文末说明
    comment: '老师授课认真负责，教学内容清晰，课堂互动良好，收获很大。',
    fillComment: true,         // 超星多数问卷「评语/主观建议」是必填项
    autoFilter: true,          // 自动点「只看未评」/选中「未评」筛选项
    cacheBust: true,           // 返回列表时加随机参数，避免状态缓存
    dryRunDefault: false,
    debug: false,
    waitAfterFill: 120,
    domLoadTimeout: 18000,
    submitTimeout: 35000,
    clickNavTimeout: 15000,
    nextPageTimeout: 18000,
    stallTimeout: 120000,
    idleRescan: 1200,          // 空闲时主动重扫，解决异步渲染/晚加载的行
    emptyConfirmScans: 2,      // 刷新复核后，再连续 N 次空扫描才判定完成
    poll: 100,
    dialogPoll: 80,
    domSettleDelay: 120,
    filterSettleDelay: 250,
    navSettleDelay: 100,
  };

  // 真实页面选择器（第三方的公开脚本与高校手册核对过），后面是兜底
  const SEL = {
    row: '.el-table__row, .el-table__body tbody tr, .el-table__body tr, table tbody tr, [class*="list-item"]',
    statusTag: '.d_submit_tag, [class*="submit_tag"], .el-tag, .el-tag--success, .el-tag--info, [class*="status-tag"]',
    action: 'a.d_button_text, .d_table_btns a, .el-link, .el-button--text, a, button, [role="button"], input[type="button"], span',
    score: 'input.dafen, input.blueInp.dafen, input[maxscore], input[max], input.blueInp',
    submit: 'a[onclick*="save(2)"], #submitButton, button#submitButton',
    confirm: '.layui-layer-btn0, .el-message-box__btns .el-button--primary, [role="dialog"] .ant-btn-primary',
    back: 'a.d_back',
    pagination: '.el-pagination, .el-pagination__rightwrapper, .layui-laypage, .ant-pagination, .ivu-page, .pagination, [class*="pagination"], [class*="pager"]',
  };

  const EVAL_LABELS = [
    '待评价', '评价', '去评价', '开始评价', '进入评价', '立即评价',
    '评教', '去评教', '开始评教', '评课', '未评', '评价问卷', '开始评价',
  ];
  const LIST_LABELS = [
    '查看详情', '查看', '详情', '待评价', '评价问卷', '开始评价', '去评价', '评价', '未评', '评教',
  ];
  const SUBMIT_LABELS = ['提交问卷', '保存并提交', '确认提交', '匿名提交', '提交评价', '提交'];
  const SUBMIT_EXCLUDE = ['暂时保存', '保存草稿', '取消', '关闭', '返回', '重置', '导出', '下载'];

  const TAG = '[评教助手v3.4]';
  const STORE_KEY = 'cq_eval_state_v3';
  const LOCK_KEY = 'cq_eval_leader_v3';
  const FRAME_ID = Math.random().toString(36).slice(2) + ':' + Date.now();
  const PANEL_ID = 'cq-eval-panel-v3';
  const STATUS_ID = 'cq-eval-status-v3';
  const COUNT_ID = 'cq-eval-count-v3';
  const DRY_ID = 'cq-eval-dry-v3';
  const DEBUG_ID = 'cq-eval-debug-v3';
  const GO_ID = 'cq-eval-go-v3';
  const STOP_ID = 'cq-eval-stop-v3';
  const SCAN_ID = 'cq-eval-scan-v3';
  const RESET_ID = 'cq-eval-reset-v3';

  const DEFAULT_STATE = {
    active: false, runId: 0, status: 'idle', message: '待启动', phase: 'idle',
    dryRun: false, completed: 0, completedKeys: [], doneRows: [], unconfirmed: [],
    currentKey: '', pendingKey: '', pendingRowKey: '', qKey: '',
    returnUrl: '', mainListUrl: '', mainListPage: 1, pageCursor: 1,
    walkCtx: '', walkPages: [], filterApplied: [],
    emptyScans: 0, verifyReloaded: false, unknownCount: 0,
    startedAt: 0, lastProgressAt: 0, lastRouteAt: 0,
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nowMs = () => Date.now();
  const log = (...a) => console.log(TAG, ...a);
  let debugOn = CFG.debug;
  const dlog = (...a) => { if (debugOn) console.log(TAG, '[debug]', ...a); };
  const arr = (v) => (Array.isArray(v) ? v : []);

  let state = loadState();
  let busy = false;
  let pendingRoute = false;
  let routeTimer = null;
  let dialogTimer = null;
  let originalConfirm = null;
  let originalAlert = null;
  let lastDialogError = '';
  let lastSeenUrl = location.href;
  let booted = false;
  let leader = false;
  let domObserverTimer = null;

  /* ==================== 状态 / 单点驱动 ==================== */
  function loadState() {
    let saved = {};
    try { saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || '{}'); } catch (e) {}
    const s = Object.assign({}, DEFAULT_STATE, saved);
    ['completedKeys', 'doneRows', 'unconfirmed', 'walkPages', 'filterApplied'].forEach((k) => {
      s[k] = arr(saved[k]).slice(-3000);
    });
    return s;
  }
  function saveState() {
    try { sessionStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { log('保存状态失败', e); }
  }
  function syncState() {
    if (leader) return;
    try {
      const raw = sessionStorage.getItem(STORE_KEY);
      if (raw) state = loadState();
    } catch (e) {}
  }
  function readLock() {
    try { return JSON.parse(sessionStorage.getItem(LOCK_KEY) || '{}'); } catch (e) { return {}; }
  }
  function forceLead() {
    try { sessionStorage.setItem(LOCK_KEY, JSON.stringify({ owner: FRAME_ID, until: nowMs() + 6000 })); } catch (e) {}
    leader = true;
  }
  function refreshLeadership() {
    const lock = readLock();
    const now = nowMs();
    if (leader) {
      if (lock.owner && lock.owner !== FRAME_ID && (lock.until || 0) > now) { leader = false; return; }
      try { sessionStorage.setItem(LOCK_KEY, JSON.stringify({ owner: FRAME_ID, until: now + 6000 })); } catch (e) {}
    } else if (!lock.owner || (lock.until || 0) <= now || lock.owner === FRAME_ID) {
      forceLead();
    }
  }
  function isLive(runId) {
    return state.active && (runId == null || state.runId === runId) && leader;
  }

  function markProgress(message, phase) {
    if (message) state.message = message;
    if (phase) state.phase = phase;
    if (state.active && state.status === 'warning') state.status = 'running';
    state.lastProgressAt = nowMs();
    saveState(); render();
  }
  function noteAction() {           // 每次真正做了动作，就作废之前的"空扫描/复核"结论
    state.emptyScans = 0;
    state.verifyReloaded = false;
    state.lastProgressAt = nowMs();
    saveState();
  }
  function startRun(dryRun) {
    const prev = loadState();
    disarmDialogAutoConfirm();
    clearTimeout(routeTimer);
    clearTimeout(domObserverTimer);
    busy = false;
    pendingRoute = false;
    lastDialogError = '';
    forceLead();
    state = Object.assign({}, DEFAULT_STATE, {
      runId: (prev.runId || 0) + 1,
      active: true, status: 'running',
      message: dryRun ? '已自动初始化，试运行：只填写、不提交' : '已自动初始化，正在查找未评项',
      phase: 'idle', dryRun: !!dryRun,
      startedAt: nowMs(), lastProgressAt: nowMs(), lastRouteAt: nowMs(),
    });
    saveState(); render();
    log('任务开始', state.runId, 'dryRun=', state.dryRun);
    routeSoon(80);
  }
  function disarmDialogAutoConfirm() {
    if (dialogTimer) { clearInterval(dialogTimer); dialogTimer = null; }
    for (const d of docs()) {
      const win = pageWin(d);
      try { if (originalConfirm) win.confirm = originalConfirm; } catch (e) {}
      try { if (originalAlert) win.alert = originalAlert; } catch (e) {}
    }
    originalConfirm = null; originalAlert = null;
  }
  function stopRun(message) {
    disarmDialogAutoConfirm();
    state.active = false;
    state.runId = state.runId + 1;
    state.status = 'stopped';
    state.message = message || '已手动停止';
    state.phase = 'stopped';
    state.pendingKey = ''; state.pendingRowKey = '';
    pendingRoute = false; clearTimeout(routeTimer);
    saveState(); render();
    log('任务停止', state.message);
  }
  function finishRun(message) {
    disarmDialogAutoConfirm();
    state.active = false; state.status = 'complete'; state.phase = 'complete';
    state.message = message; state.pendingKey = ''; state.pendingRowKey = '';
    saveState(); render(); log('任务完成', message);
  }
  function failRun(message) {
    disarmDialogAutoConfirm();
    state.active = false; state.status = 'error'; state.phase = 'error';
    state.message = message; state.pendingKey = ''; state.pendingRowKey = '';
    saveState(); render(); console.error(TAG, message);
  }
  function warnRun(message, phase) {
    if (!state.active) return;
    state.status = 'warning';
    state.message = message;
    state.phase = phase || 'recovering';
    state.lastProgressAt = nowMs();
    saveState(); render();
    console.warn(TAG, message);
  }
  function resetTransientBeforeEntry() {
    disarmDialogAutoConfirm();
    lastDialogError = '';
    state.currentKey = '';
    state.pendingKey = '';
    state.pendingRowKey = '';
    state.unknownCount = 0;
    state.status = 'running';
    state.message = '已清理上一份评价的临时状态，准备进入下一份';
    state.lastProgressAt = nowMs();
  }
  function finishDryRun(filled) {
    disarmDialogAutoConfirm();
    state.active = false; state.status = 'dry'; state.phase = 'dry';
    state.message = `试运行完成：已填 ${filled} 道打分题，未提交`;
    saveState(); render();
  }
  function recordCompleted(key) {
    if (!key) return;
    if (!state.completedKeys.includes(key)) state.completedKeys.push(key);
    state.unconfirmed = state.unconfirmed.filter((item) => item !== key);
    state.completed = state.completedKeys.length;
    state.completedKeys = state.completedKeys.slice(-3000);
  }
  function recordUnconfirmed(key) {
    if (!key) return;
    if (!state.unconfirmed.includes(key)) state.unconfirmed.push(key);
  }
  function rememberRow(key) {
    if (!key) return;
    if (!state.doneRows.includes(key)) state.doneRows.push(key);
    state.doneRows = state.doneRows.slice(-3000);
  }

  /* ==================== DOM 基础 ==================== */
  function pageWin(doc) { return (doc && doc.defaultView) || window; }
  function docs() {
    const out = [], seen = new Set();
    (function walk(win, depth) {
      if (!win || depth > 3) return;
      let doc;
      try { doc = win.document; } catch (e) { return; }
      if (doc && doc.body && !seen.has(doc)) { seen.add(doc); out.push(doc); }
      let n = 0;
      try { n = win.frames.length; } catch (e) { return; }
      for (let i = 0; i < n; i++) {
        try { walk(win.frames[i], depth + 1); } catch (e) {}
      }
    })(window, 0);
    return out.length ? out : [document];
  }
  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    let node = el;
    for (let i = 0; node && node.nodeType === 1 && i < 8; i++, node = node.parentElement) {
      const s = getComputedStyle(node);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    }
    return true;
  }
  function text(el) {
    if (!el) return '';
    const t = (typeof el.innerText === 'string' && el.innerText) || el.textContent || '';
    return t.replace(/\s+/g, ' ').trim();
  }
  function bodyText(doc) { return text((doc || document).body); }
  function elementLabel(el) {
    if (el instanceof HTMLInputElement && /^(button|submit|reset)$/i.test(el.type || '')) {
      return String(el.value || '').replace(/\s+/g, ' ').trim();
    }
    return text(el);
  }
  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return true;
    const clsOf = (n) => {
      const c = n.className;
      return String(c && c.baseVal !== undefined ? c.baseVal : c || '');
    };
    const bad = /(^|\s)(disabled|layui-disabled|is-disabled|ant-pagination-disabled|el-pagination__btn--disabled)(\s|$)/;
    if (bad.test(clsOf(el))) return true;
    const p = el.parentElement;
    if (p && (p.disabled || p.getAttribute('aria-disabled') === 'true' || bad.test(clsOf(p)))) return true;
    return false;
  }
  function looksBlue(el) {
    if (!el) return false;
    try {
      const m = (getComputedStyle(el).color || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      if (m) {
        const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
        if (b >= 120 && b > r + 20 && b >= g - 5) return true;
      }
    } catch (e) {}
    return /(^|\s)(blue|link|primary|d_button_text)/i.test(String(el.className || ''));
  }
  function setValue(el, value) {
    const win = pageWin(el.ownerDocument);
    const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
    ['keydown', 'input', 'change', 'keyup', 'blur'].forEach((type) => {
      el.dispatchEvent(new win.Event(type, { bubbles: true }));
    });
    try { el.dispatchEvent(new win.Event('propertychange', { bubbles: true })); } catch (e) {}
    if (win.jQuery) {
      try { win.jQuery(el).trigger('input').trigger('change').trigger('blur'); } catch (e) {}
    }
  }
  function realClick(el) {
    if (!el) return false;
    const win = pageWin(el.ownerDocument);
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
    ['mousedown', 'mouseup'].forEach((type) => {
      el.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, view: win }));
    });
    el.click();
    return true;
  }
  // 关键：把 target=_blank / window.open 统一改成当前标签导航
  function clickSameTab(el) {
    const win = pageWin(el.ownerDocument);
    const href = el.getAttribute && el.getAttribute('href');
    const onclick = (el.getAttribute && el.getAttribute('onclick')) || el.onclick;
    if (el.tagName === 'A') { try { el.removeAttribute('target'); } catch (e) {} }
    const origOpen = win.open;
    try {
      win.open = function (url) { if (url) win.location.assign(String(url)); return null; };
    } catch (e) {}
    if (href && !/^\s*(javascript:|#|void\s*\()/i.test(href) && !onclick) {
      win.location.assign(new win.URL(href, el.ownerDocument.URL).href);
    } else {
      realClick(el);
    }
    setTimeout(() => { try { win.open = origOpen; } catch (e) {} }, 4000);
  }
  function normUrl(u) {
    try {
      const x = new URL(u, location.href);
      ['_', '_cq', 't', 'timestamp', 'rnd', 'random'].forEach((k) => x.searchParams.delete(k));
      x.hash = '';
      return x.origin + x.pathname + x.search;
    } catch (e) { return String(u || '').split('#')[0]; }
  }
  function isSameUrl(a, b) { return !!a && !!b && normUrl(a) === normUrl(b); }
  function withCacheBust(url, page) {
    try {
      const u = new URL(url, location.href);
      if (CFG.cacheBust) u.searchParams.set('_cq', String(Date.now()));
      if (page && page > 1) {
        const keys = ['page', 'pageNum', 'pageNo', 'current', 'currentPage', 'p'];
        const existing = keys.find((k) => u.searchParams.has(k));
        u.searchParams.set(existing || 'pageNum', String(page));
      }
      return u.href;
    } catch (e) { return url; }
  }
  async function waitFor(predicate, timeout) {
    const start = nowMs();
    while (nowMs() - start < timeout) {
      try { if (predicate()) return true; } catch (e) {}
      await sleep(CFG.poll);
    }
    return false;
  }
  async function waitForValue(predicate, timeout) {
    const start = nowMs();
    while (nowMs() - start < timeout) {
      try { const v = predicate(); if (v) return v; } catch (e) {}
      await sleep(CFG.poll);
    }
    return null;
  }

  /* ==================== 页面识别 ==================== */
  function detectPage() {
    const list = docs();
    for (const doc of list) {
      const url = doc.URL || '';
      if (/newesReception\/questionnaireInfo|questionnaireInfo/i.test(url)) return { type: 'form', doc, url };
      if (/whatIEvaluatedDetails/i.test(url)) return { type: 'detail', doc, url };
      if (/evaluateList\/whatIEvaluated|whatIEvaluated|evaluateList/i.test(url)) return { type: 'list', doc, url };
    }
    for (const doc of list) {
      if (doc.querySelector('input.dafen, input[maxscore], a[onclick*="save(2)"]')) return { type: 'form', doc, url: doc.URL };
      const t = bodyText(doc);
      if (doc.querySelector('.d_table_btns') || (/教师姓名/.test(t) && /评价状态|操作/.test(t))) return { type: 'detail', doc, url: doc.URL };
      if (doc.querySelector('.d_submit_tag, .el-table__row')) return { type: 'list', doc, url: doc.URL };
      if ((/评价详情|评教列表|评价列表/.test(t) && /未评|已评/.test(t) && /评价|查看/.test(t)) ||
          (dataRows(doc).length > 0 && /未评|已评/.test(t))) {
        return { type: 'list', doc, url: doc.URL };
      }
    }
    return { type: 'other', doc: document, url: location.href };
  }
  function getFormKey(doc) {
    const url = doc.URL || location.href;
    try {
      const u = new URL(url);
      const parts = ['alreadyId', 'grantId', 'questionnaireId', 'teacherId', 'courseId', 'id']
        .map((k) => u.searchParams.get(k)).filter(Boolean);
      if (parts.length) return 'f:' + parts.join(':');
    } catch (e) {}
    const hidden = [...doc.querySelectorAll('input[type="hidden"]')]
      .map((i) => `${i.name}=${i.value}`)
      .filter((s) => /alreadyId|grantId|questionnaireId/i.test(s)).sort();
    if (hidden.length) return 'f:' + hidden.join('&');
    return 'f:' + normUrl(url);   // 已去掉 hash 与时间戳，重载后仍一致
  }
  function rowKey(row) {
    const raw = [
      row.getAttribute('data-id') || '',
      ...[...row.querySelectorAll('a[href],a[onclick],button[onclick],[data-id]')]
        .map((el) => [el.getAttribute('href'), el.getAttribute('onclick'), el.getAttribute('data-id')]
          .filter(Boolean).join(' ')),
    ].join(' ');
    const nums = [...new Set(raw.match(/\d{5,}/g) || [])].sort();
    if (nums.length) return 'r:' + nums.join(':');
    const cells = row.cells ? [...row.cells].slice(0, 3).map(text).join('|') : text(row).slice(0, 100);
    return 'r:' + (row.getAttribute('data-id') || cells.replace(/\s+/g, ''));
  }
  function inferRowsFromActions(doc) {
    const rows = [];
    const actionLabels = /^(评价|去评价|开始评价|立即评价|评教|查看|查看详情|撤销)$/;
    const actions = [...doc.querySelectorAll('a,button,[role="button"],span,.el-link,.el-button--text')]
      .filter((el) => visible(el) && !el.closest(`#${PANEL_ID}`) && actionLabels.test(elementLabel(el)));
    for (const action of actions) {
      let node = action.parentElement;
      for (let depth = 0; node && node !== doc.body && depth < 10; depth++, node = node.parentElement) {
        const t = text(node);
        if (t.length > 1200) break;
        const rowContent = t.replace(/未评|已评|评价|查看详情|查看|撤销/g, '').replace(/\s+/g, '');
        if (rowContent.length >= 4 && /未评|已评/.test(t) && /评价|查看|撤销/.test(t)) {
          rows.push(node);
          break;
        }
      }
    }
    return rows;
  }
  function dataRows(doc) {
    const all = [...doc.querySelectorAll(SEL.row), ...inferRowsFromActions(doc)].filter(
      (el) => visible(el) && !el.closest(`#${PANEL_ID}`)
    );
    const outer = all.filter((r) => {
      if (r.querySelector('th')) return false;
      const t = text(r);
      if (!t) return false;
      if (/教师姓名/.test(t) && /操作/.test(t)) return false;
      if (/问卷(名称|标题)/.test(t) && /操作/.test(t)) return false;
      return !all.some((o) => o !== r && r.contains(o));
    });
    const seen = new Set(), out = [];
    for (const r of outer) {                    // Element UI 固定列会克隆行，按 key 去重
      const k = rowKey(r);
      if (seen.has(k)) continue;
      seen.add(k); out.push(r);
    }
    return out;
  }
  function rowStatus(row) {
    // 真实页面：.d_submit_tag 带 green = 已完成；其余（未提交/草稿/未评价/进行中）都算待评
    const tag = row.querySelector(SEL.statusTag);
    if (tag) {
      const cls = String(tag.className && tag.className.baseVal !== undefined ? tag.className.baseVal : tag.className || '');
      const t = text(tag);
      if (/\bgreen\b|\bsuccess\b|\bdone\b|\bcomplete\b/i.test(cls)) return 'done';
      if (/^(已评|已评价|已完成|已提交|已评教)/.test(t)) return 'done';
      return 'pending';
    }
    const actions = [...row.querySelectorAll('a,button')].map(text).join(' ');
    const t = text(row);
    if (/未评|待评|未完成|进行中|未提交|待评价/.test(t) && !/已评价|已完成|已提交/.test(t)) return 'pending';
    if (/已评价|已完成|已提交/.test(t) && !/未评|待评|未提交/.test(t)) return 'done';
    return /查看详情|评价|评教|待评价/.test(actions) ? 'pending' : 'unknown';
  }
  function findRowAction(row, labels) {
    const scope = row.querySelector('.d_table_btns') || row;
    const wanted = labels.map((s) => s.replace(/\s+/g, ' ').trim());
    const exact = [], fuzzy = [];
    for (const el of scope.querySelectorAll(SEL.action)) {
      if (!visible(el) || el.closest(`#${PANEL_ID}`) || isDisabled(el)) continue;
      const lb = elementLabel(el);
      if (!lb) continue;
      // 「已评价」「暂时保存」等不是入口
      if (/^(已评|已评价|已完成|已提交|已评教|取消|关闭|返回|暂时保存|导出|下载)/.test(lb)) continue;
      if (wanted.includes(lb)) exact.push(el);
      else if (lb.length <= 14 && wanted.some((w) => lb.includes(w))) fuzzy.push(el);
    }
    const pool = exact.length ? exact : fuzzy;
    if (!pool.length) return null;
    const rank = (el) =>
      (el.matches('a.d_button_text') ? 4 : 0) +
      (el.tagName === 'A' ? 2 : 0) +
      (looksBlue(el) ? 1 : 0) +
      (el.getAttribute('href') && !/^javascript|^#/.test(el.getAttribute('href')) ? 1 : 0);
    pool.sort((a, b) => rank(b) - rank(a));
    return pool[0];
  }
  function candidateRows(doc, labels) {
    return dataRows(doc).filter((r) => {
      const k = rowKey(r);
      if (state.doneRows.includes(k)) return false;
      const st = rowStatus(r);
      if (st === 'done') return false;
      return st === 'pending' || !!findRowAction(r, labels);
    });
  }
  function findByText(doc, labels, exclude) {
    const wanted = labels.map((s) => s.replace(/\s+/g, ' ').trim());
    const ex = new RegExp((exclude || []).join('|'));
    const exact = [], fuzzy = [];
    const selector = 'a,button,input[type="button"],input[type="submit"],[role="button"],label,li,' +
      '.layui-layer-btn,.el-button,.ant-btn,[class*="button"],[class*="btn"]';
    for (const el of doc.querySelectorAll(selector)) {
      if (!visible(el) || el.closest(`#${PANEL_ID}`) || isDisabled(el)) continue;
      const lb = elementLabel(el);
      if (!lb || (exclude && exclude.length && ex.test(lb))) continue;
      if (wanted.includes(lb)) exact.push(el);
      else if (lb.length <= 14 && wanted.some((w) => lb.includes(w))) fuzzy.push(el);
    }
    return (exact.length ? exact : fuzzy)[0] || null;
  }
  function rowsReady(doc) {
    if (dataRows(doc).length) return true;
    const t = bodyText(doc);
    return /暂无数据|没有数据|无数据|暂无记录/.test(t) && !/加载中|loading/i.test(t);
  }
  function rowSignature(doc) {
    return dataRows(doc).slice(0, 6).map((r) => text(r).slice(0, 120)).join('||');
  }
  async function waitRows(doc, runId) {
    const ok = await waitFor(() => rowsReady(doc), CFG.domLoadTimeout);
    if (!ok) {
      if (isLive(runId)) {
        warnRun('表格仍在加载或页面正在切换，稍后自动重试', 'waiting-table');
        routeSoon(CFG.idleRescan);
      }
      return false;
    }
    await sleep(CFG.domSettleDelay);   // 等 Vue/layui 把行渲染稳定
    return isLive(runId);
  }
  function dumpRows(doc, rows) {
    console.groupCollapsed(TAG + ' 调试：候选行结构（适配时看这里）');
    rows.slice(0, 5).forEach((r, i) => {
      log(i, text(r).slice(0, 200));
      log(i, [...r.querySelectorAll('a,button')].map((a) =>
        `${a.tagName}.${a.className}:"${text(a)}" onclick=${(a.getAttribute('onclick') || '').slice(0, 90)}`).join(' | '));
      console.log(r.outerHTML.slice(0, 1200));
    });
    console.groupEnd();
  }

  /* ==================== 筛选 / 分页 ==================== */
  async function ensurePendingFilter(doc, ctx, runId) {
    if (!CFG.autoFilter || !isLive(runId)) return false;
    const tag = ctx + '|' + normUrl(doc.URL);
    if (state.filterApplied.includes(tag)) return false;
    state.filterApplied.push(tag);
    state.filterApplied = state.filterApplied.slice(-60);
    saveState();

    const ctrl = [...doc.querySelectorAll('a,button,label,input[type="checkbox"],.el-tabs__item,[class*="tab"]')]
      .find((el) => visible(el) && !el.closest('tr,tbody,.el-table') &&
        el.getBoundingClientRect().top < 320 &&
        /^(只看未评|仅看未评|未评|待评|未完成|待评价)$/.test(text(el).replace(/\s/g, '')));
    if (ctrl) {
      log('切换到「未评」筛选：', text(ctrl));
      realClick(ctrl);
      await sleep(CFG.filterSettleDelay);
      if (isLive(runId)) routeSoon(100);
      return true;
    }
    const sel = [...doc.querySelectorAll('select')].find(
      (s) => visible(s) && [...s.options].some((o) => /未评|未完成|待评|待评价/.test(o.text)));
    if (sel) {
      const opt = [...sel.options].find((o) => /未评|未完成|待评|待评价/.test(o.text));
      sel.value = opt.value;
      sel.dispatchEvent(new pageWin(doc).Event('change', { bubbles: true }));
      log('状态下拉切换到', opt.text);
      await sleep(CFG.filterSettleDelay);
      if (isLive(runId)) routeSoon(100);
      return true;
    }
    return false;
  }
  function isNextLike(el) {
    const label = elementLabel(el);
    if (/^(下一页|下页|›|»|》|>)$/.test(label)) return true;
    const sig = [el.getAttribute('aria-label'), el.getAttribute('title'), el.className, el.id]
      .filter(Boolean).join(' ');
    return /(btn-next|laypage-next|pagination-next|ant-pagination-next|page-next|\bnext\b|下一页|下页|chevron-right|arrow-right|›|»|》)/i.test(sig);
  }
  function pageInfo(doc) {
    const roots = [...doc.querySelectorAll(SEL.pagination)].filter(visible);
    let page = 1, total = 0, next = null;
    for (const root of roots) {
      const cur = root.querySelector('.is-active,.active,.current,.layui-laypage-curr,[aria-current="page"]');
      const m = cur && text(cur).match(/\d+/);
      if (m) page = Number(m[0]);
      const nums = [...root.querySelectorAll('a,button,li')]
        .map((el) => (text(el).match(/^\d+$/) || [])[0]).filter(Boolean).map(Number);
      if (nums.length) total = Math.max(total, ...nums);
      const tm = text(root).match(/共\s*(\d+)\s*页/) || text(root).match(/\/\s*(\d+)/);
      if (tm) total = Math.max(total, Number(tm[1]));
      if (!next) {
        next = [...root.querySelectorAll('a,button,li,[role="button"]')]
          .find((el) => visible(el) && !isDisabled(el) && isNextLike(el)) || null;
      }
    }
    if (page === 1) {
      try {
        const u = new URL(doc.URL);
        const p = ['page', 'pageNum', 'pageNo', 'current', 'currentPage', 'p']
          .map((k) => Number(u.searchParams.get(k))).find((v) => v > 0);
        if (p) page = p;
      } catch (e) {}
    }
    if (!next) next = findByText(doc, ['下一页', '下页'], ['上一页', '上页']);
    const hasNext = !!next && (total ? page < total : true);
    return { page, total, hasNext, next };
  }
  async function goNextPage(doc, ctx, runId) {
    if (state.walkCtx !== ctx) { state.walkCtx = ctx; state.walkPages = []; }
    const info = pageInfo(doc);
    const key = ctx + '|' + info.page;
    if (!state.walkPages.includes(key)) state.walkPages.push(key);
    state.walkPages = state.walkPages.slice(-100);
    state.pageCursor = info.page;
    saveState();
    if (!info.hasNext) {
      dlog('没有可用的下一页', ctx, 'page=', info.page, 'total=', info.total);
      return false;
    }
    const beforeSig = rowSignature(doc);
    const beforeUrl = doc.URL;
    markProgress(`本页无待评，翻到第 ${info.page + 1} 页（累计 ${state.completed} 条）`, 'opening-next-page');
    realClick(info.next);
    await sleep(CFG.navSettleDelay);
    const changed = await waitFor(() => {
      const p = detectPage();
      return normUrl(p.url) !== normUrl(beforeUrl) ||
        (rowsReady(p.doc) && rowSignature(p.doc) !== beforeSig);
    }, CFG.nextPageTimeout);
    if (!changed) {
      if (isLive(runId)) {
        warnRun('下一页暂未响应，正在重新扫描当前页', 'waiting-next-page');
        routeSoon(CFG.idleRescan);
      }
      return true;
    }
    noteAction();
    routeSoon(120);
    return true;
  }

  /* ==================== 表单 ==================== */
  function maxFor(el) {
    for (const a of ['maxscore', 'max', 'data-max', 'data-maxscore']) {
      const v = parseFloat(el.getAttribute(a));
      if (Number.isFinite(v) && v > 0) return v;
    }
    let node = el;
    for (let i = 0; node && i < 10; i++, node = node.parentElement) {
      const m = text(node).match(/(?:打分区间|分值范围|满分)[:：]?\s*([\d.]+)\s*[-~—－至]\s*([\d.]+)/);
      if (m) return parseFloat(m[2]);
    }
    return CFG.score;
  }
  function isScoreInput(el) {
    if (el.tagName !== 'INPUT' || el.disabled || el.readOnly || !visible(el)) return false;
    if (!['text', 'number', 'tel'].includes((el.getAttribute('type') || 'text').toLowerCase())) return false;
    const hint = `${el.placeholder || ''} ${el.className || ''}`;
    if (/搜索|search|keyword/i.test(hint)) return false;
    return true;
  }
  function collectScoreInputs(doc) {
    const set = new Set();
    doc.querySelectorAll(SEL.score).forEach((el) => { if (isScoreInput(el)) set.add(el); });
    if (!set.size) {
      doc.querySelectorAll('input').forEach((el) => {
        if (!isScoreInput(el)) return;
        let node = el;
        for (let i = 0; node && i < 10; i++, node = node.parentElement) {
          if (/打分区间|打分题|评分/.test(text(node))) { set.add(el); break; }
        }
      });
    }
    return [...set];
  }
  function scoreFor(el, i) {
    const max = maxFor(el);
    let v = CFG.scoreMode === 'max' ? max : Math.min(CFG.score, max);
    if (CFG.scoreMode === 'jitter') v = v + CFG.jitter[i % CFG.jitter.length];
    return Math.max(0, Math.min(v, max));
  }
  function fillScores(doc) {
    const inputs = collectScoreInputs(doc);
    let filled = 0;
    inputs.forEach((el, i) => {
      const v = scoreFor(el, i);
      setValue(el, String(v));
      if (String(el.value) === String(v)) filled++;
      dlog('填分', v, 'maxscore=', el.getAttribute('maxscore'), el.id || el.name || '');
    });
    const win = pageWin(doc);
    if (typeof win.allScore === 'function') {         // 页面自带的总分校验函数
      try { win.allScore(); log('已调用 allScore() 重新计分'); } catch (e) { log('allScore 调用失败', e); }
    }
    return { inputs, filled };
  }
  function fillComments(doc) {
    if (!CFG.fillComment) return 0;
    const boxes = [...doc.querySelectorAll('textarea')].filter(
      (el) => visible(el) && !el.disabled && !el.readOnly &&
        !/搜索|search/i.test(`${el.placeholder || ''} ${el.className || ''}`));
    boxes.forEach((el) => setValue(el, CFG.comment));
    return boxes.length;
  }
  function isSuccessText(doc) {
    const roots = [...doc.querySelectorAll(
      '.layui-layer-msg,.layui-layer-content,.el-message,.el-message-box__message,' +
      '[class*="toast"],[class*="success-tip"],[class*="alert-success"]'
    )].filter(visible);
    return roots.some((r) => /提交成功|评教成功|评价成功|操作成功|保存成功/.test(text(r)));
  }
  function isSubmitConfirmationText(message) {
    const t = String(message || '').replace(/\s+/g, '');
    if (!t) return false;
    const isConfirmation = /提交后.*(?:不能|无法|不可).*(?:更改|修改)|是否(?:依然|仍然|继续|确认)?提交|确认提交|确定提交/.test(t);
    const isValidationFailure = /不能提交|无法提交|提交失败|系统错误|网络异常|评分未完成|评价未完成|请完成|请填写|请评分|请评价|必填|不能为空|请选择|请输入|至少填写|分值超出/.test(t);
    return isConfirmation && !isValidationFailure;
  }
  function blockingDialogError(message) {
    const t = String(message || '').replace(/\s+/g, ' ').trim();
    if (!t || isSubmitConfirmationText(t)) return '';
    return /不能提交|无法提交|提交失败|失败|错误|未完成|请完成|请填写|请评分|请评价|必须|必填|不能为空|请选择|请输入|至少|超出|不可用/.test(t)
      ? t.slice(0, 160)
      : '';
  }
  function collectFormErrors(doc) {
    return [...doc.querySelectorAll(
      '.layui-layer-content,.layui-layer-msg,[class*="error"],[class*="err-tip"],[class*="warning"],[class*="tip"]'
    )].filter(visible).map(text).filter((t) => t && t.length < 160)
      .map(blockingDialogError).filter(Boolean)
      .slice(0, 3).join('；');
  }
  function armDialogAutoConfirm(doc) {
    if (dialogTimer) return;
    const win = pageWin(doc);
    try { originalConfirm = win.confirm; win.confirm = () => true; } catch (e) {}
    try { originalAlert = win.alert; win.alert = () => {}; } catch (e) {}   // 防止原生 alert 阻塞看门狗
    dialogTimer = setInterval(() => {
      for (const d of docs()) {
        const roots = [...d.querySelectorAll('.layui-layer,.el-message-box,.el-dialog,[role="dialog"],.ant-modal')].filter(visible);
        for (const root of roots) {
          const content = text(root);
          const error = blockingDialogError(content);
          if (error) lastDialogError = error;
          const btn = root.querySelector(SEL.confirm) ||
            [...root.querySelectorAll('a,button')].find((b) => visible(b) && !isDisabled(b) &&
              /^(确定|确认|是|提交|继续|知道了)$/.test(text(b)) && !/取消|关闭|返回/.test(text(b)));
          if (btn) {
            log(isSubmitConfirmationText(content) ? '确认提交弹窗：' : '关闭页面提示：', text(btn));
            realClick(btn);
            return;
          }
        }
      }
    }, CFG.dialogPoll);
  }
  function findSubmitButton(doc) {
    const direct = doc.querySelector(SEL.submit);
    return direct && visible(direct) && !isDisabled(direct)
      ? direct
      : findByText(doc, SUBMIT_LABELS, SUBMIT_EXCLUDE);
  }
  function backOrNavigate(target, page) {
    const ref = document.referrer;
    if (history.length > 1 && ref && target && isSameUrl(ref, target)) {
      history.back();
      return;
    }
    if (target && !isSameUrl(target, location.href)) {
      location.assign(withCacheBust(target, page));
      return;
    }
    if (history.length > 1) history.back();
    else location.reload();
  }
  function goBack(runId) {
    if (!isLive(runId)) return;
    const ref = document.referrer;
    const target = state.returnUrl ||
      (ref && normUrl(ref).indexOf(location.host) >= 0 ? ref : state.mainListUrl);
    state.walkPages = [];               // 重新从当前页走一遍，靠 doneRows 跳过已评
    state.phase = 'leaving';
    markProgress(`提交成功，累计 ${state.completed} 条，正在返回详情页`, 'leaving');
    saveState();
    backOrNavigate(target, state.pageCursor);
  }
  function afterSubmitSuccess(key, runId) {
    recordCompleted(key);
    if (state.pendingRowKey) rememberRow(state.pendingRowKey);
    state.pendingKey = ''; state.pendingRowKey = '';
    state.emptyScans = 0; state.verifyReloaded = false;
    state.lastProgressAt = nowMs();
    saveState();
    disarmDialogAutoConfirm();
    goBack(runId);
  }
  function recoverSubmitAfterNavigation(pageType) {
    if (!state.pendingKey || state.phase !== 'submitting') return false;
    const key = state.pendingKey;
    recordCompleted(key);
    if (state.pendingRowKey) rememberRow(state.pendingRowKey);
    state.pendingKey = '';
    state.pendingRowKey = '';
    state.phase = pageType;
    state.emptyScans = 0;
    state.verifyReloaded = false;
    state.lastProgressAt = nowMs();
    saveState();
    disarmDialogAutoConfirm();
    log('提交后页面已离开表单，按成功恢复：', key);
    return true;
  }
  async function handleForm(doc, runId) {
    const key = getFormKey(doc);

    // 已确认成功的问卷不重复提交；未确认项由列表上的“已评/未评”状态复核
    if (state.completedKeys.includes(key)) {
      markProgress('该问卷已处理过，跳过避免重复提交', 'leaving');
      goBack(runId);
      return;
    }
    if (state.pendingKey && state.pendingKey === key && state.phase === 'submitting') {
      const outcome = await waitForValue(() => {
        if (lastDialogError) return 'error';
        if (detectPage().type !== 'form' || isSuccessText(doc)) return 'ok';
        return null;
      }, 12000);
      if (outcome === 'ok') { await afterSubmitSuccess(key, runId); return; }
      recordUnconfirmed(key);
      state.pendingKey = '';
      state.pendingRowKey = '';
      warnRun('上一次提交结果暂未确认，返回列表复核并继续处理', 'recovering-submit');
      disarmDialogAutoConfirm();
      backOrNavigate(state.returnUrl || state.mainListUrl || document.referrer, state.pageCursor);
      return;
    }
    if (isSuccessText(doc)) { await afterSubmitSuccess(key, runId); return; }

    const loaded = await waitFor(
      () => collectScoreInputs(doc).length > 0 || findSubmitButton(doc),
      CFG.domLoadTimeout);
    if (!loaded) { failRun('表单加载超时：没找到打分框或提交按钮'); return; }

    const { inputs, filled } = fillScores(doc);
    const comments = fillComments(doc);
    if (!inputs.length || filled < inputs.length) {
      dumpRows(doc, [...doc.querySelectorAll('input,textarea')].slice(0, 5));
      failRun(`打分题 ${inputs.length} 道，只成功填了 ${filled} 道（可能页面结构已更新）`);
      return;
    }
    markProgress(`填写 ${filled} 道打分题${comments ? ` + ${comments} 个评语` : ''}`, 'form');
    await sleep(CFG.waitAfterFill);

    if (state.dryRun) { finishDryRun(filled); return; }

    const submit = findSubmitButton(doc);
    if (!submit) { failRun('找不到提交按钮（检查 SEL.submit / SUBMIT_LABELS）'); return; }

    state.phase = 'submitting';
    state.currentKey = key;
    state.pendingKey = key;
    state.lastProgressAt = nowMs();
    saveState(); render();

    lastDialogError = '';
    armDialogAutoConfirm(doc);
    log('点击提交', key, text(submit).slice(0, 30));
    realClick(submit);
    markProgress('已点击提交，等待页面结果', 'submitting');

    const outcome = await waitForValue(() => {
      if (lastDialogError) return 'error';
      const p = detectPage();
      if (p.type !== 'form') return 'left';
      if (isSuccessText(p.doc)) return 'success';
      return null;
    }, CFG.submitTimeout);

    if (outcome === 'error') {
      failRun(`提交被页面校验拦截：${lastDialogError}`);
      return;
    }
    if (!outcome) {
      const err = collectFormErrors(doc);
      recordUnconfirmed(key);
      state.pendingKey = '';
      state.pendingRowKey = '';
      warnRun(err
        ? `提交结果待复核：${err}`
        : '提交响应较慢，返回列表按“已评/未评”状态复核并继续', 'recovering-submit');
      disarmDialogAutoConfirm();
      backOrNavigate(state.returnUrl || state.mainListUrl || document.referrer, state.pageCursor);
      return;
    }
    await afterSubmitSuccess(key, runId);
  }

  /* ==================== 列表 / 详情流程 ==================== */
  async function openNextUnrated(doc, runId) {
    const rows = candidateRows(doc, EVAL_LABELS);
    if (!rows.length) return false;

    for (const row of rows) {
      const btn = findRowAction(row, EVAL_LABELS);
      if (!btn) continue;
      const page = pageInfo(doc).page;
      resetTransientBeforeEntry();
      state.pendingRowKey = rowKey(row);
      state.returnUrl = doc.URL;
      state.pageCursor = page;
      state.phase = 'opening-form';
      state.lastProgressAt = nowMs();
      saveState(); render();
      noteAction();
      log('打开未评项：', text(row).slice(0, 90), '按钮=', elementLabel(btn));
      const before = doc.URL;
      clickSameTab(btn);
      const ok = await waitFor(() => {
        const p = detectPage();
        return p.type === 'form' || normUrl(p.url) !== normUrl(before);
      }, CFG.clickNavTimeout);
      if (!ok) {
        if (isLive(runId)) {
          warnRun('评价页面暂未打开，正在重新扫描并重试', 'waiting-form');
          routeSoon(CFG.idleRescan);
        }
        return false;
      }
      return true;
    }
    dumpRows(doc, rows);
    failRun(`检测到 ${rows.length} 个待评行，但行内找不到可点入口。已把行结构打印到控制台，请按提示改 SEL.action / EVAL_LABELS`);
    return false;
  }
  function returnToList(runId) {
    if (!isLive(runId)) return;
    if (state.qKey) rememberRow(state.qKey);      // 本份问卷已耗尽，列表里跳过它
    state.walkCtx = ''; state.walkPages = [];
    state.emptyScans = 0; state.verifyReloaded = false;
    state.phase = 'leaving';
    markProgress(`本份问卷已处理完，返回问卷列表继续检查（累计 ${state.completed} 条）`, 'leaving');
    saveState();
    const target = state.mainListUrl || document.referrer;
    backOrNavigate(target, state.mainListPage);
  }
  async function handleDetail(doc, runId) {
    recoverSubmitAfterNavigation('detail');
    if (!await waitRows(doc, runId)) return;
    if (!isLive(runId)) return;
    if (await ensurePendingFilter(doc, 'detail', runId)) return;

    const rows = candidateRows(doc, EVAL_LABELS);
    if (rows.length) {
      markProgress(`当前页发现 ${rows.length} 个待评项`, 'detail');
      await sleep(CFG.navSettleDelay);
      await openNextUnrated(doc, runId);
      return;
    }

    const ctx = 'detail:' + (state.qKey || normUrl(doc.URL));
    if (await goNextPage(doc, ctx, runId)) return;

    // 关键修复：详情页翻到头 ≠ 全部完成，必须回主列表找下一份问卷
    if (state.mainListUrl) { returnToList(runId); return; }
    await verifyThenFinish(doc, runId);
  }
  async function openNextQuestionnaire(doc, runId) {
    const rows = candidateRows(doc, LIST_LABELS);
    for (const row of rows) {
      const btn = findRowAction(row, LIST_LABELS);
      if (!btn) continue;
      resetTransientBeforeEntry();
      state.qKey = rowKey(row);
      state.mainListUrl = doc.URL;
      state.mainListPage = pageInfo(doc).page;
      state.returnUrl = doc.URL;
      state.walkCtx = ''; state.walkPages = [];
      state.emptyScans = 0; state.verifyReloaded = false;
      state.phase = 'opening-detail';
      state.lastProgressAt = nowMs();
      saveState(); render();
      noteAction();
      log('打开未完成问卷：', text(row).slice(0, 100));
      const before = doc.URL;
      clickSameTab(btn);
      const ok = await waitFor(() => {
        const p = detectPage();
        return p.type === 'detail' || normUrl(p.url) !== normUrl(before);
      }, CFG.clickNavTimeout);
      if (!ok) {
        if (isLive(runId)) {
          warnRun('详情页面暂未打开，正在重新扫描并重试', 'waiting-detail');
          routeSoon(CFG.idleRescan);
        }
        return true;
      }
      return true;
    }
    if (rows.length) {
      dumpRows(doc, rows);
      failRun(`列表里有 ${rows.length} 个待处理行，但找不到入口按钮。请看控制台行结构，改 LIST_LABELS`);
      return false;
    }
    return false;
  }
  async function handleList(doc, runId) {
    recoverSubmitAfterNavigation('list');
    if (!await waitRows(doc, runId)) return;
    if (!isLive(runId)) return;
    if (await ensurePendingFilter(doc, 'list', runId)) return;

    const opened = await openNextQuestionnaire(doc, runId);
    if (opened || !isLive(runId)) return;

    if (await goNextPage(doc, 'list', runId)) return;
    await verifyThenFinish(doc, runId);
  }
  async function verifyThenFinish(doc, runId) {
    if (!isLive(runId)) return;
    if (!state.verifyReloaded) {
      state.verifyReloaded = true;
      state.walkCtx = '';
      state.walkPages = [];
      state.pageCursor = 1;
      state.emptyScans = 0;
      markProgress('未发现待评项，强制刷新列表复核一次（防状态缓存）', 'verify');
      saveState();
      location.assign(withCacheBust(state.mainListUrl || doc.URL, 1));
      return;
    }
    state.emptyScans = (state.emptyScans || 0) + 1;
    if (state.emptyScans < CFG.emptyConfirmScans) {
      markProgress(`复核中：第 ${state.emptyScans}/${CFG.emptyConfirmScans} 次空扫描`, 'verify');
      saveState();
      routeSoon(CFG.idleRescan);
      return;
    }
    state.unconfirmed = [];
    saveState();
    finishRun(`全部页面复核完成，未发现待评项；本轮确认提交 ${state.completed} 条`);
  }
  async function handleUnknown(doc, runId) {
    if (state.phase === 'submitting' && state.pendingKey) {
      recordUnconfirmed(state.pendingKey);
      state.pendingKey = '';
      state.pendingRowKey = '';
      warnRun('提交后页面正在切换，返回列表复核并继续', 'recovering-submit');
      disarmDialogAutoConfirm();
      backOrNavigate(state.returnUrl || state.mainListUrl || document.referrer, state.pageCursor);
      return;
    }
    const target = state.returnUrl || state.mainListUrl;
    state.unknownCount = (state.unknownCount || 0) + 1;
    if (state.unknownCount <= 2 && target && !isSameUrl(target, location.href)) {
      markProgress('页面类型未识别，返回评教列表', 'leaving');
      saveState();
      location.assign(withCacheBust(target, 1));
      return;
    }
    warnRun('页面正在切换或内容暂未加载，脚本会继续等待并自动重试', 'waiting-page');
    await sleep(CFG.idleRescan);
    if (isLive(runId)) routeSoon(0);
  }

  /* ==================== 调度 ==================== */
  function routeSoon(delay) {
    clearTimeout(routeTimer);
    if (busy) { pendingRoute = true; return; }
    routeTimer = setTimeout(() => route(), delay || 0);
  }
  async function route() {
    if (!isLive()) { render(); return; }
    if (busy) { pendingRoute = true; return; }
    busy = true; pendingRoute = false;
    state.lastRouteAt = nowMs();
    const runId = state.runId;
    const p = detectPage();
    log('处理页面', p.type, p.url, 'runId=', runId);
    try {
      state.unknownCount = p.type === 'other' ? state.unknownCount : 0;
      if (p.type === 'form') await handleForm(p.doc, runId);
      else if (p.type === 'detail') await handleDetail(p.doc, runId);
      else if (p.type === 'list') await handleList(p.doc, runId);
      else await handleUnknown(p.doc, runId);
    } catch (e) {
      failRun(`脚本异常：${e && e.message ? e.message : e}`);
      console.error(TAG, e);
    } finally {
      busy = false;
      render();
      if (pendingRoute && isLive()) { pendingRoute = false; routeSoon(80); }
    }
  }
  function patchHistory() {
    const fire = () => { if (state.active && leader) routeSoon(100); };
    ['pushState', 'replaceState'].forEach((k) => {
      const orig = history[k];
      if (!orig) return;
      history[k] = function () { const r = orig.apply(this, arguments); fire(); return r; };
    });
    window.addEventListener('popstate', fire);
    window.addEventListener('hashchange', fire);
    window.addEventListener('storage', (e) => {
      if (e.key === STORE_KEY && e.newValue) { syncState(); render(); }
    });
    window.addEventListener('pagehide', () => {
      clearTimeout(routeTimer);
      clearTimeout(domObserverTimer);
      busy = false;
      pendingRoute = false;
    });
    window.addEventListener('pageshow', () => resumeAfterRestore('pageshow'));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !busy) resumeAfterRestore('visible');
    });
  }
  function resumeAfterRestore(reason) {
    clearTimeout(routeTimer);
    clearTimeout(domObserverTimer);
    busy = false;
    pendingRoute = false;
    state = loadState();
    forceLead();
    lastSeenUrl = location.href;
    render();
    if (state.active) {
      log('页面恢复，继续任务：', reason, state.phase);
      routeSoon(50);
    }
  }
  function startWatchdog() {
    if (booted) return;
    booted = true;
    const observer = new MutationObserver((mutations) => {
      if (!isLive() || busy || state.phase === 'submitting') return;
      const relevant = mutations.some((m) => {
        const el = m.target && (m.target.nodeType === 1 ? m.target : m.target.parentElement);
        return !el || !el.closest || !el.closest(`#${PANEL_ID}`);
      });
      if (!relevant) return;
      clearTimeout(domObserverTimer);
      domObserverTimer = setTimeout(() => routeSoon(0), 80);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setInterval(() => {
      const wasLeader = leader;
      refreshLeadership();
      if (!wasLeader && leader) {
        state = loadState();
        if (state.active) routeSoon(0);
      }
      syncState();
      render();
      if (location.href !== lastSeenUrl) {
        lastSeenUrl = location.href;
        if (isLive()) routeSoon(100);
      }
      if (!isLive()) return;
      if (!busy && nowMs() - (state.lastRouteAt || 0) > CFG.idleRescan) {
        routeSoon(0);                       // 主动重扫，抓晚渲染/异步换表
      }
      const idle = nowMs() - (state.lastProgressAt || state.startedAt || nowMs());
      if (idle > CFG.stallTimeout) {
        warnRun(`页面较长时间没有变化，已自动清理临时状态并继续扫描`, 'recovering-stall');
        lastDialogError = '';
        state.pendingKey = '';
        state.pendingRowKey = '';
        state.walkCtx = '';
        state.walkPages = [];
        saveState();
        routeSoon(CFG.idleRescan);
      }
    }, 500);
    patchHistory();
  }

  /* ==================== 面板 ==================== */
  function render() {
    const panel = document.getElementById(PANEL_ID);
    if (panel) {
      const pageType = detectPage().type;
      panel.style.display = pageType === 'other' && !state.active ? 'none' : 'block';
    }
    const s = document.getElementById(STATUS_ID);
    if (!s) return;
    let color = '#57606a', label = state.message || '待启动';
    if (state.status === 'running') color = '#0969da';
    else if (state.status === 'warning') color = '#9a6700';
    else if (state.status === 'complete') color = '#1a7f37';
    else if (state.status === 'dry') color = '#9a6700';
    else if (state.status === 'error') { color = '#cf222e'; label = `已停止：${state.message}`; }
    s.textContent = label;
    s.style.color = color;
    const c = document.getElementById(COUNT_ID);
    if (c) c.textContent = `已提交 ${state.completed || 0} 条 · 已处理 ${arr(state.doneRows).length} 行 · ` +
      `第 ${state.pageCursor || 1} 页 · ${state.phase || 'idle'}${leader ? '' : ' · 镜像'}`;
    const go = document.getElementById(GO_ID), stop = document.getElementById(STOP_ID);
    if (go) go.disabled = state.active;
    if (stop) stop.disabled = !state.active;
    const dry = document.getElementById(DRY_ID);
    if (dry && document.activeElement !== dry) dry.checked = !!state.dryRun;
  }
  function buildUI() {
    if (document.getElementById(PANEL_ID)) return;
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;background:#fff;' +
      'border:1px solid #d0d7de;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.16);' +
      'padding:10px 12px;font:13px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
      'color:#24292f;min-width:230px;max-width:300px';
    panel.innerHTML =
      '<div style="font-weight:600;margin-bottom:6px">评教助手 v3.4</div>' +
      `<div id="${STATUS_ID}" style="margin-bottom:4px;word-break:break-word">待启动</div>` +
      `<div id="${COUNT_ID}" style="color:#57606a;margin-bottom:8px">已提交 0 条</div>` +
      '<label style="display:block;margin-bottom:4px;color:#57606a">' +
      `<input type="checkbox" id="${DRY_ID}" style="vertical-align:-2px"> 试运行（只填，不提交）</label>` +
      '<label style="display:block;margin-bottom:8px;color:#57606a">' +
      `<input type="checkbox" id="${DEBUG_ID}" style="vertical-align:-2px"> 调试日志</label>` +
      `<button id="${GO_ID}" style="background:#1f883d;color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer">一键评教</button> ` +
      `<button id="${STOP_ID}" style="background:#f6f8fa;border:1px solid #d0d7de;border-radius:6px;padding:6px 10px;cursor:pointer">停止</button> ` +
      `<button id="${SCAN_ID}" style="background:#f6f8fa;border:1px solid #d0d7de;border-radius:6px;padding:6px 10px;cursor:pointer;margin-top:6px">重新扫描</button> ` +
      `<button id="${RESET_ID}" style="background:#f6f8fa;border:1px solid #d0d7de;border-radius:6px;padding:6px 10px;cursor:pointer;margin-top:6px">清理状态</button>`;
    document.body.appendChild(panel);
    panel.querySelector(`#${DRY_ID}`).checked = CFG.dryRunDefault;
    panel.querySelector(`#${DEBUG_ID}`).checked = CFG.debug;
    panel.querySelector(`#${DEBUG_ID}`).addEventListener('change', (e) => { debugOn = e.target.checked; });
    panel.querySelector(`#${GO_ID}`).addEventListener('click', () => {
      startRun(panel.querySelector(`#${DRY_ID}`).checked);
    });
    panel.querySelector(`#${STOP_ID}`).addEventListener('click', () => stopRun('已手动停止'));
    panel.querySelector(`#${SCAN_ID}`).addEventListener('click', () => {
      forceLead();
      if (!state.active) {
        state.status = 'running'; state.active = true; state.phase = 'idle';
        state.runId = state.runId + 1; state.lastProgressAt = nowMs();
        saveState();
      }
      state.walkPages = []; state.walkCtx = ''; state.emptyScans = 0; state.verifyReloaded = false;
      saveState(); routeSoon(0);
    });
    panel.querySelector(`#${RESET_ID}`).addEventListener('click', () => {
      disarmDialogAutoConfirm();
      clearTimeout(routeTimer);
      clearTimeout(domObserverTimer);
      busy = false;
      pendingRoute = false;
      lastDialogError = '';
      if (state.active) {
        resetTransientBeforeEntry();
        state.walkCtx = '';
        state.walkPages = [];
        state.emptyScans = 0;
        state.verifyReloaded = false;
        state.message = '临时状态已清理，本轮任务继续运行';
        saveState(); render(); routeSoon(50);
      } else {
        const nextRunId = (state.runId || 0) + 1;
        state = Object.assign({}, DEFAULT_STATE, { runId: nextRunId, message: '状态已清理，可开始新任务' });
        try { sessionStorage.setItem(STORE_KEY, JSON.stringify(state)); sessionStorage.removeItem(LOCK_KEY); } catch (e) {}
        forceLead(); saveState(); render();
      }
      log('临时状态已清理');
    });
    render();
  }
  function boot() {
    if (!document.body) return;
    buildUI();
    forceLead();
    startWatchdog();
    lastSeenUrl = location.href;
    if (state.active && leader) { log('恢复未完成任务', state.runId); routeSoon(120); }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();

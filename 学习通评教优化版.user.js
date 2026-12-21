// ==UserScript==
// @name         学习通评教
// @namespace    https://local.tools/chaoxing-eval
// @version      3.6.0
// @description  学习通评教：识别评价通道关闭及超期提示，逐条跳过，分开统计提交、跳过和待复核。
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
    '评教', '去评教', '开始评教', '评课', '评价问卷',
  ];
  const LIST_LABELS = [
    '查看详情', '查看', '详情', '待评价', '评价问卷', '开始评价', '去评价', '评价', '评教',
  ];
  const SUBMIT_LABELS = ['提交问卷', '保存并提交', '确认提交', '匿名提交', '提交评价', '提交'];
  const SUBMIT_EXCLUDE = ['暂时保存', '保存草稿', '取消', '关闭', '返回', '重置', '导出', '下载'];

  const TAG = '[评教助手v3.6]';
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
    dryRun: false, completed: 0, completedKeys: [], doneRows: [], skippedRows: [], unconfirmed: [],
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

  function freshState(overrides = {}) {
    // 每轮创建独立数组，避免清理或再次启动时复用上一轮的记录。
    const s = { ...DEFAULT_STATE, ...overrides };
    for (const key of Object.keys(DEFAULT_STATE)) {
      if (Array.isArray(DEFAULT_STATE[key])) s[key] = arr(overrides[key]).slice(-3000);
    }
    return s;
  }

  let state = loadState();
  let cancelEntry = null;
  let previousNotices = new Set();
  let submitAlertSuccess = false;
  let busy = false;
  let pendingRoute = false;
  let routeTimer = null;
  let dialogTimer = null;
  let restoreDialogs = null;
  let lastDialogError = '';
  let lastSeenUrl = location.href;
  let booted = false;
  let leader = false;
  let domObserverTimer = null;

  /* ==================== 状态 / 单点驱动 ==================== */
  function loadState() {
    let saved = {};
    try { saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || '{}'); } catch (e) {}
    return freshState(saved || {});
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
    cancelEntry?.();
    const prev = loadState();
    disarmDialogAutoConfirm();
    clearTimeout(routeTimer);
    clearTimeout(domObserverTimer);
    busy = false;
    pendingRoute = false;
    lastDialogError = '';
    forceLead();
    state = freshState({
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
    restoreDialogs?.();
    restoreDialogs = null;
    submitAlertSuccess = false;
  }
  function stopRun(message) {
    cancelEntry?.();
    disarmDialogAutoConfirm();
    state.active = false;
    state.runId = state.runId + 1;
    busy = false;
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
  // 保留站点绑定的点击校验，退出本次尝试时恢复窗口和链接属性。
  function clickSameTab(el) {
    const win = pageWin(el.ownerDocument);
    const link = el.closest('a');
    const target = link?.getAttribute('target');
    const original = win.open;
    const openHere = url => { if (url) win.location.assign(String(url)); return null; };
    if (target) link.setAttribute('target', '_self');
    try { win.open = openHere; } catch (e) { dlog(e); }
    const restore = () => {
      if (target) link.setAttribute('target', target);
      if (win.open === openHere) win.open = original;
    };
    try { realClick(el); } catch (e) { restore(); throw e; }
    return restore;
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
      if (page) {
        const keys = ['page', 'pageNum', 'pageNo', 'current', 'currentPage', 'p'];
        const existing = keys.find((k) => u.searchParams.has(k));
        if (existing || page > 1) u.searchParams.set(existing || 'pageNum', String(page));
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
    // 教师、课程和问卷 ID 可能相同。保留教学班、上课及发放时间，忽略评分和操作变化。
    const cells = row.cells ? [...row.cells] : [];
    const identity = cells.length >= 11 ? cells.slice(0, 7) : cells.slice(0, -1);
    const label = identity.length ? identity.map(text).join('|') : text(row);
    const ids = [row, ...row.querySelectorAll('a[href], [onclick], [data-id], [data-key]')]
      .flatMap(el => [el.getAttribute('data-id'), el.getAttribute('data-key'),
        el.getAttribute('onclick'), el.getAttribute('href')])
      .filter(v => v && !/^(#|javascript:;?|javascript:void\(0\);?)$/i.test(v));
    return JSON.stringify([label.replace(/\s+/g, ''), ...new Set(ids)]);
  }
  function entryKey(row, kind) {
    const scope = kind === 'list' ? 'list' : 'detail:' + (state.qKey || row.ownerDocument.location.pathname);
    return scope + '|' + rowKey(row);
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
    if (/已评|已完成|已提交/.test(t) && !/未评|待评|未提交/.test(t)) return 'done';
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
      if (el.matches(SEL.statusTag) || /^(未评|未评价|待评)$/.test(lb)) continue;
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
  function nextEntry(doc, kind) {
    const labels = kind === 'list' ? LIST_LABELS : EVAL_LABELS;
    const excluded = new Set([...state.doneRows, ...state.skippedRows, ...state.unconfirmed]);
    for (const row of dataRows(doc)) {
      const key = entryKey(row, kind);
      if (excluded.has(key) || rowStatus(row) === 'done') continue;
      if (isClosedText(text(row)) || /^(已过期|已截止|已结束|已关闭|已超期)$/.test(text(row.querySelector(SEL.statusTag)))) {
        state.skippedRows.push(key);
        continue;
      }
      const button = findRowAction(row, labels);
      if (button) return { key, button };
      if (rowStatus(row) === 'pending') recordUnconfirmed(key);
    }
    return null;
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
      sel.dispatchEvent(new (pageWin(doc).Event)('change', { bubbles: true }));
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
    if (!isLive(runId)) return true;
    // 翻页不会产生新的待评项，复核期间必须保留 verifyReloaded。
    state.emptyScans = 0;
    state.lastProgressAt = nowMs();
    saveState();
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
    const {confirm, alert} = win;
    win.confirm = message => isSubmitConfirmationText(message) || confirm.call(win, message);
    win.alert = message => {
      if (isClosedText(message) || blockingDialogError(message)) lastDialogError = String(message);
      else if (/提交成功|评教成功|评价成功|操作成功|保存成功/.test(message)) submitAlertSuccess = true;
      else alert.call(win, message);
    };
    restoreDialogs = () => { win.confirm = confirm; win.alert = alert; };
    dialogTimer = setInterval(() => {
      for (const d of docs()) {
        const roots = [...d.querySelectorAll('.layui-layer,.el-message-box,.el-dialog,[role="dialog"],.ant-modal')].filter(visible);
        for (const root of roots) {
          const content = text(root);
          if (isClosedText(content)) { lastDialogError = content; dismissClosedNotice(root); return; }
          const error = blockingDialogError(content);
          if (error) lastDialogError = error;
          if (!isSubmitConfirmationText(content)) continue;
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
  function goBack(runId, message) {
    if (!isLive(runId)) return;
    const ref = document.referrer;
    const target = state.returnUrl ||
      (ref && normUrl(ref).indexOf(location.host) >= 0 ? ref : state.mainListUrl);
    state.walkPages = [];               // 重新从当前页走一遍，靠 doneRows 跳过已评
    state.phase = 'leaving';
    markProgress(message || `提交成功，累计 ${state.completed} 条，正在返回列表`, 'leaving');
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
  function leaveUnresolvedForm(key, runId, closed) {
    disarmDialogAutoConfirm();
    const row = state.pendingRowKey || key;
    if (closed) state.skippedRows.push(row);
    else recordUnconfirmed(row);
    state.pendingKey = '';
    state.pendingRowKey = '';
    const message = closed ? '评价通道已关闭，已跳过本条' : '未确认提交结果，本条待复核';
    if (!state.returnUrl && !state.mainListUrl) { stopRun(message); return; }
    goBack(runId, message + '，正在返回列表');
  }
  function recoverSubmitAfterNavigation(doc, kind) {
    if (!state.pendingKey || state.phase !== 'submitting') return;
    const row = state.pendingRowKey;
    const confirmed = isSuccessText(doc) || dataRows(doc).some(el =>
      rowStatus(el) === 'done' && entryKey(el, kind) === row);
    if (closedNotices().size) state.skippedRows.push(row || state.pendingKey);
    else if (confirmed) {
      recordCompleted(state.pendingKey);
      rememberRow(row);
    } else recordUnconfirmed(row || state.pendingKey);
    state.pendingKey = '';
    state.pendingRowKey = '';
    state.phase = kind;
    saveState();
    disarmDialogAutoConfirm();
  }
  async function checkSubmission(doc, key, runId, timeout) {
    const outcome = await waitForValue(() => {
      if (!isLive(runId)) return 'cancelled';
      if (isClosedText(lastDialogError) || closedNotices().size) return 'closed';
      if (lastDialogError) return 'error';
      const page = detectPage();
      if (page.type !== 'form') return 'left';
      return submitAlertSuccess || isSuccessText(page.doc) ? 'success' : null;
    }, timeout);
    if (!isLive(runId)) return;
    disarmDialogAutoConfirm();
    if (outcome === 'closed') return leaveUnresolvedForm(key, runId, true);
    if (outcome === 'left') { routeSoon(CFG.navSettleDelay); return; }
    if (outcome === 'success') return afterSubmitSuccess(key, runId);
    const error = lastDialogError || collectFormErrors(doc);
    if (error) { failRun(`提交被页面校验拦截：${error}`); return; }
    leaveUnresolvedForm(key, runId, false);
  }
  async function handleForm(doc, runId) {
    // 同一问卷模板可用于多次发放，优先用进入表单前的行标识。
    const key = state.pendingRowKey || getFormKey(doc);
    if (state.completedKeys.includes(key)) {
      rememberRow(state.pendingRowKey);
      state.pendingRowKey = '';
      goBack(runId, '该问卷已处理，返回列表');
      return;
    }
    if (state.pendingKey && state.phase === 'submitting') {
      return checkSubmission(doc, state.pendingKey, runId, 12000);
    }
    const loaded = await waitForValue(() => {
      if (!isLive(runId)) return 'cancelled';
      if (closedNotices().size) return 'closed';
      if (collectScoreInputs(doc).length) return 'ready';
      // 兼容只有一段提示文字、没有消息组件的过期页，排除面板和上一条提示。
      if ([...doc.body.children].some(el => el.id !== PANEL_ID &&
          ![...previousNotices].some(old => el.contains(old)) &&
          visible(el) && text(el).length < 200 && isClosedText(text(el)))) return 'closed';
      return null;
    }, CFG.domLoadTimeout);
    if (!isLive(runId)) return;
    if (loaded === 'closed') return leaveUnresolvedForm(key, runId, true);
    if (!loaded) { failRun('表单加载超时，没找到打分框'); return; }

    const { inputs, filled } = fillScores(doc);
    const comments = fillComments(doc);
    if (!inputs.length || filled < inputs.length) {
      dumpRows(doc, [...doc.querySelectorAll('input,textarea')].slice(0, 5));
      failRun(`打分题 ${inputs.length} 道，只成功填了 ${filled} 道（可能页面结构已更新）`);
      return;
    }
    markProgress(`填写 ${filled} 道打分题${comments ? ` + ${comments} 个评语` : ''}`, 'form');
    await sleep(CFG.waitAfterFill);
    if (!isLive(runId)) return;
    if (closedNotices().size) return leaveUnresolvedForm(key, runId, true);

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
    return checkSubmission(doc, key, runId, CFG.submitTimeout);
  }

  /* ==================== 列表 / 详情流程 ==================== */
  function isClosedText(message) {
    const t = String(message || '').replace(/\s+/g, '');
    return /(?:评价|评教|评课|测评|问卷)(?:通道|入口|活动|时间|期限|时段|周期|任务|截止时间)?(?:现已|已经|已)?(?:关闭|过期|截止|结束|超期|逾期|到期)(?!时间|日期|日|后|前)/.test(t) ||
      /(?:已过|超过|超出|错过|不在|已超出)(?:了)?(?:本次|规定的?)?(?:评价|评教|评课|问卷)(?:截止)?(?:时间|期限|时段|期)/.test(t) ||
      /(?:已过期|已超期|已逾期|超过截止时间|已过截止时间)[，,。]?(?:无法|不能|不可|不允许)(?:再|进行)?(?:评价|评教|提交)/.test(t);
  }

  const NOTICE = '.el-message,.el-notification,.el-message-box,.el-dialog,.layui-layer,' +
    '.layui-layer-content,.ant-message-notice,.ant-modal,[role="alert"],[role="dialog"],' +
    '[role="status"],[class*="toast"],[class*="warning"],[class*="notice"],[class*="tip"]';
  function isClosedNotice(el) {
    if (!el || el.closest('#' + PANEL_ID + ',tr,script,style,template') || !visible(el)) return false;
    const message = text(el);
    return message.length < 300 && isClosedText(message);
  }
  function closedNotices(includePrevious = false) {
    const found = new Set();
    for (const doc of docs()) {
      for (const el of doc.querySelectorAll(NOTICE)) {
        if ((includePrevious || !previousNotices.has(el)) && isClosedNotice(el)) found.add(el);
      }
    }
    return found;
  }
  function watchNotices(doc, onClosed) {
    // 仅在等待入口响应时观察新增文本，也能捕获没有组件类名的短暂通知。
    const observer = new MutationObserver(records => {
      for (const record of records) {
        const nodes = record.type === 'characterData' ? [record.target] : record.addedNodes;
        for (const node of nodes) {
          const el = node.nodeType === 1 ? node : node.parentElement;
          if (!el || !isClosedText(el.textContent)) continue;
          const notice = el.closest(NOTICE) || el;
          if (isClosedNotice(notice)) {
            previousNotices.delete(notice);
            onClosed(notice);
            return;
          }
        }
      }
    });
    observer.observe(doc.body, {childList: true, subtree: true, characterData: true});
    return () => observer.disconnect();
  }
  function dismissClosedNotice(el) {
    const root = el?.closest('.el-message-box,.el-dialog,.layui-layer,.ant-modal,[role="dialog"]');
    if (!root) return;
    const ok = [...root.querySelectorAll('button,a,[role="button"]')].find(btn =>
      visible(btn) && !isDisabled(btn) && /^(确定|知道了|我知道了|关闭|好的)$/.test(text(btn)));
    if (ok) realClick(ok);
  }

  async function tryEntry(button, kind, runId) {
    // 只接收本次点击的新提示。上一条的动画可能和下一条的导航重叠。
    previousNotices = closedNotices(true);
    let newNotice = null;
    const restore = [];
    let closed = false;
    let cancelled = false;
    const cleanup = () => {
      cancelled = true;
      while (restore.length) restore.pop()();
      if (cancelEntry === cleanup) cancelEntry = null;
    };
    cancelEntry = cleanup;
    try {
      for (const doc of docs()) {
        const win = pageWin(doc);
        restore.push(watchNotices(doc, el => { newNotice = el; }));
        const original = win.alert;
        const alert = function (message) {
          if (isClosedText(message)) { closed = true; return; }
          return original.call(win, message);
        };
        try { win.alert = alert; } catch (e) { continue; }
        restore.push(() => { if (win.alert === alert) win.alert = original; });
      }
      restore.push(clickSameTab(button));
      return await waitForValue(() => {
        if (cancelled || !isLive(runId)) return 'cancelled';
        const page = detectPage();
        if (page.type === 'form' || (kind === 'list' && page.type === 'detail')) return 'opened';
        if (closed) return 'closed';
        for (const old of previousNotices) {
          if (!isClosedNotice(old)) previousNotices.delete(old);
        }
        const notice = newNotice || closedNotices().values().next().value;
        if (notice) {
          dismissClosedNotice(notice);
          return 'closed';
        }
        return null;
      }, CFG.clickNavTimeout);
    } finally {
      cleanup();
    }
  }

  async function openNextEntry(doc, kind, runId) {
    if (!isLive(runId)) return true;
    const entry = nextEntry(doc, kind);
    if (!entry) return false;
    const {key, button} = entry;
    const fromList = kind === 'list';
    resetTransientBeforeEntry();
    state.returnUrl = doc.URL;
    state.pageCursor = pageInfo(doc).page;
    state.pendingRowKey = key;
    if (fromList) {
      state.qKey = key;
      state.mainListUrl = doc.URL;
      state.mainListPage = state.pageCursor;
      state.walkCtx = '';
      state.walkPages = [];
    }
    noteAction();
    markProgress(fromList ? '正在打开问卷' : '正在打开评价', fromList ? 'opening-detail' : 'opening-form');
    const result = await tryEntry(button, kind, runId);
    if (!isLive(runId) || result === 'cancelled') return true;
    if (result === 'opened') {
      routeSoon(CFG.navSettleDelay);
      return true;
    }
    state.pendingRowKey = '';
    if (fromList) state.qKey = '';
    if (result === 'closed') {
      state.skippedRows.push(key);
      markProgress('评价通道已关闭，已跳过本条，继续检查下一条', kind);
    } else {
      recordUnconfirmed(key);
      warnRun('入口未响应，本条已列为待复核，继续检查下一条', kind);
    }
    routeSoon(CFG.navSettleDelay);
    return true;
  }
  function returnToList(runId) {
    if (!isLive(runId)) return;
    if (state.qKey) rememberRow(state.qKey);
    state.qKey = ''; state.pendingRowKey = '';
    state.walkCtx = ''; state.walkPages = [];
    state.emptyScans = 0; state.verifyReloaded = false;
    state.phase = 'leaving';
    markProgress(`本份问卷已处理完，返回问卷列表继续检查（累计 ${state.completed} 条）`, 'leaving');
    saveState();
    const target = state.mainListUrl || document.referrer;
    backOrNavigate(target, state.mainListPage);
  }
  async function handleDetail(doc, runId) {
    if (!await waitRows(doc, runId)) return;
    recoverSubmitAfterNavigation(doc, 'detail');
    if (!isLive(runId)) return;
    if (await ensurePendingFilter(doc, 'detail', runId)) return;

    if (await openNextEntry(doc, 'detail', runId)) return;

    const ctx = 'detail:' + (state.qKey || normUrl(doc.URL));
    if (await goNextPage(doc, ctx, runId)) return;

    // 关键修复：详情页翻到头 ≠ 全部完成，必须回主列表找下一份问卷
    if (state.mainListUrl) { returnToList(runId); return; }
    await verifyThenFinish(doc, runId);
  }
  async function handleList(doc, runId) {
    if (!await waitRows(doc, runId)) return;
    recoverSubmitAfterNavigation(doc, 'list');
    if (!isLive(runId)) return;
    if (await ensurePendingFilter(doc, 'list', runId)) return;

    const opened = await openNextEntry(doc, 'list', runId);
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
    finishRun(`本轮扫描结束，已提交 ${state.completed} 条，跳过关闭或过期 ${state.skippedRows.length} 条，待复核 ${state.unconfirmed.length} 条`);
  }
  async function handleUnknown(doc, runId) {
    if (state.phase === 'submitting' && state.pendingKey) {
      recordUnconfirmed(state.pendingRowKey || state.pendingKey);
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
      if (!isLive(runId)) return;
      failRun(`脚本异常：${e && e.message ? e.message : e}`);
      console.error(TAG, e);
    } finally {
      if (runId === state.runId) {
        busy = false;
        render();
        if (pendingRoute && isLive()) { pendingRoute = false; routeSoon(80); }
      }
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
      cancelEntry?.();
      cancelEntry?.();
      cancelEntry?.();
      disarmDialogAutoConfirm();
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
  const PHASE_LABELS = {
    'opening-detail': '打开问卷', 'opening-form': '打开评价', form: '填写中',
    submitting: '提交中', 'opening-next-page': '翻页中', leaving: '返回中',
    verify: '复核中', 'waiting-table': '加载中', 'waiting-page': '加载中',
    'waiting-next-page': '等待翻页', 'recovering-stall': '重新扫描',
  };
  const STATUS_LABELS = {
    idle: '就绪', complete: '已完成', dry: '已试填', stopped: '已停止', error: '出错',
  };

  function render() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    panel.hidden = !state.active && detectPage().type === 'other';
    if (panel.hidden) return;
    const status = document.getElementById(STATUS_ID);
    const counts = document.getElementById(COUNT_ID);
    const dry = document.getElementById(DRY_ID);
    const go = document.getElementById(GO_ID);
    const stop = document.getElementById(STOP_ID);
    const error = panel.querySelector('.cq-error');
    const pending = state.unconfirmed.length;
    const label = STATUS_LABELS[state.status] || PHASE_LABELS[state.phase] || '扫描中';
    const summary = [`提交 ${state.completed}`, `跳过 ${state.skippedRows.length}`];
    if (pending) summary.push(`待复核 ${pending}`);
    const info = state.status === 'idle' ? (dry.checked ? '试运行' : '自动提交') : summary.join(' · ');
    if (status.textContent !== label) status.textContent = label;
    status.dataset.status = state.status;
    status.title = state.message;
    if (counts.textContent !== info) counts.textContent = info;
    error.hidden = state.status !== 'error';
    if (!error.hidden && error.textContent !== state.message) error.textContent = state.message;
    dry.disabled = state.active;
    if (state.active) dry.checked = state.dryRun;
    go.hidden = go.disabled = state.active;
    stop.hidden = stop.disabled = !state.active;
    const action = dry.checked ? '只填不提交' : '开始评教';
    if (go.textContent !== action) go.textContent = action;
    go.title = dry.checked ? '试填第一份可用问卷' : '自动填写并提交评价';
    const stopLabel = state.dryRun ? '停止试填' : '停止';
    if (stop.textContent !== stopLabel) stop.textContent = stopLabel;
  }

  function buildUI() {
    if (document.getElementById(PANEL_ID)) return;
    const panel = document.createElement('aside');
    panel.id = PANEL_ID;
    panel.setAttribute('aria-label', '评教助手');
    const root = '#' + PANEL_ID;
    panel.innerHTML = `
      <style>
        ${root} {
          position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
          width: max-content; min-width: min(222px, 90vw); max-width: calc(100vw - 32px);
          padding: 10px 12px; color: #1c293a; background: white; text-align: left;
          border: 1px solid #dfe5ec; border-radius: 13px; box-shadow: 0 4px 20px #1834561a;
          font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
        }
        ${root}, ${root} * { box-sizing: border-box }
        ${root}[hidden], ${root} [hidden] { display: none !important }
        ${root} .cq-row, ${root} label { display: flex; align-items: center; gap: 8px; margin: 0 }
        ${root} .cq-row + .cq-row { margin-top: 7px; gap: 14px }
        ${root} strong { font-size: 14px; font-weight: 600 }
        ${root} button, ${root} summary {
          font: inherit; color: inherit; border: 0; background: none; padding: 0;
          cursor: pointer; border-radius: 7px; white-space: nowrap;
        }
        ${root} details { position: relative; margin-left: auto }
        ${root} summary {
          display: grid; place-items: center; width: 28px; height: 24px;
          list-style: none; color: #596979; font: bold 16px/1 sans-serif; letter-spacing: 1px;
        }
        ${root} summary::-webkit-details-marker { display: none }
        ${root} summary:hover, ${root} details[open] summary, ${root} .cq-menu > *:hover { background: #f1f5f9 }
        ${root} .cq-menu {
          position: absolute; bottom: 30px; right: -6px; width: 164px; padding: 5px;
          background: #fff; border-radius: 11px; border: 1px solid #dfe5ec;
          box-shadow: 0 5px 18px #1834561f;
        }
        ${root} .cq-menu > * { display: flex; width: 100%; padding: 7px 8px; border-radius: 6px; cursor: pointer }
        ${root} input { margin: 0; width: 14px; height: 14px; accent-color: #167757 }
        ${root} .cq-row > button { margin-left: auto; background: #117857; color: white; font-weight: 500; padding: 5px 11px }
        ${root} .cq-row > button:hover { filter: brightness(.92) }
        ${root} #${STOP_ID} { background: #fff0ef; color: #b32c29 }
        #${STATUS_ID} { font-size: 12px; color: #536982 }
        #${STATUS_ID}[data-status="complete"] { color: #117857 }
        #${STATUS_ID}[data-status="running"] { color: #175eb8 }
        #${STATUS_ID}[data-status="warning"] { color: #9b5707 }
        #${STATUS_ID}[data-status="error"], ${root} .cq-error { color: #b32c29 }
        #${COUNT_ID} { color: #526174; font-variant-numeric: tabular-nums }
        ${root} .cq-error { max-width: 240px; margin-top: 6px; overflow-wrap: anywhere }
      </style>
      <div class="cq-row">
        <strong>评教助手</strong>
        <span id="${STATUS_ID}" role="status"></span>
        <details>
          <summary title="更多" aria-label="更多">···</summary>
          <div class="cq-menu">
            <label><input type="checkbox" id="${DRY_ID}">试运行（不提交）</label>
            <label><input type="checkbox" id="${DEBUG_ID}">调试日志</label>
            <button type="button" id="${SCAN_ID}">重新扫描</button>
            <button type="button" id="${RESET_ID}">清理状态</button>
          </div>
        </details>
      </div>
      <div class="cq-row">
        <span id="${COUNT_ID}"></span>
        <button type="button" id="${GO_ID}"></button>
        <button type="button" id="${STOP_ID}" hidden>停止</button>
      </div>
      <div class="cq-error" role="alert" hidden></div>`;
    const menu = panel.querySelector('details');
    document.addEventListener('click', event => {
      if (menu.open && (!menu.contains(event.target) || event.target.closest('button'))) menu.open = false;
    }, true);
    panel.addEventListener('keydown', event => {
      if (menu.open && event.key === 'Escape') {
        menu.open = false;
        menu.querySelector('summary').focus();
      }
    });
    panel.querySelector(`#${DRY_ID}`).addEventListener('change', render);
    document.body.appendChild(panel);
    panel.querySelector(`#${DRY_ID}`).checked = state.runId ? state.dryRun : CFG.dryRunDefault;
    panel.querySelector(`#${DEBUG_ID}`).checked = CFG.debug;
    panel.querySelector(`#${DEBUG_ID}`).addEventListener('change', (e) => { debugOn = e.target.checked; });
    panel.querySelector(`#${GO_ID}`).addEventListener('click', () => {
      startRun(panel.querySelector(`#${DRY_ID}`).checked);
    });
    panel.querySelector(`#${STOP_ID}`).addEventListener('click', () => stopRun('已手动停止'));
    panel.querySelector(`#${SCAN_ID}`).addEventListener('click', () => {
      forceLead();
      if (!state.active) {
        state.dryRun = panel.querySelector(`#${DRY_ID}`).checked;
        state.status = 'running'; state.active = true; state.phase = 'idle';
        state.runId = state.runId + 1; state.lastProgressAt = nowMs();
        saveState();
      }
      state.walkPages = []; state.walkCtx = ''; state.emptyScans = 0; state.verifyReloaded = false;
      saveState(); routeSoon(0);
    });
    panel.querySelector(`#${RESET_ID}`).addEventListener('click', () => {
      cancelEntry?.();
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
        state = freshState({ runId: nextRunId, message: '状态已清理，可开始新任务' });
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

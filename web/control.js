'use strict';

// The control service keeps running while the image service is offline.
window.TileFlowControl = (() => {
  const key = 'tileflow-control-session-v1';
  const labels = { benchmark: '调度对比', crash: '主服务强杀与恢复', backup: '整盘备份', restore: '整盘恢复', delete_backup: '删除备份' };
  const statuses = { queued: '等待执行', running: '正在执行', succeeded: '已完成', failed: '失败' };
  const busy = op => op && ['queued', 'running'].includes(op.status);
  const needsRestart = action => ['crash', 'backup', 'restore'].includes(action);
  let token = '', expiresAt = 0, username = '', pendingId = '', lastOperation = null;
  let restoredToken = false;
  let administrator = false, mainUnavailable = false, explicitLogout = false;
  let authorizing = null, pulling = null, timer = null, epoch = 0, retryAfter = 0;
  let sending = false, errorMessage = '', uncertainSince = 0, uncertainAction = '';
  let ready = false, loading = false, bannerDismissed = false;
  let data = { active_operation: null, recent_operations: [], snapshots: [], capabilities: {}, service: {}, snapshot_limit: 8 };
  const panels = new Set();
  const replayModels = new Map();
  const benchmarkDetails = new Map();
  const detailRequests = new Map();
  const detailErrors = new Map();
  let main = null;
  const recoverySettings = { mode: 'crash' };
  let panelGeneration = 0;
  const benchmarkSettings = { repeats: 1, policies: ['priority', 'fifo', 'sjf', 'srtf', 'rr', 'mlfq'] };

  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function button(text, action, cls = 'lab-button') {
    const node = el('button', text, cls);
    node.type = 'button'; node.addEventListener('click', action); return node;
  }
  function note(text) { return el('p', text, 'lab-note'); }
  function date(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toLocaleString('zh-CN', { hour12: false }) : '—';
  }
  function size(value) { return Number.isFinite(Number(value)) ? (Number(value) / 1048576).toFixed(1) + ' MiB' : '—'; }
  function save() {
    try {
      if (token || pendingId) sessionStorage.setItem(key, JSON.stringify({ token, expires_at: expiresAt, username, pending_id: pendingId }));
      else sessionStorage.removeItem(key);
    } catch { /* The page remains usable when session storage is unavailable. */ }
  }
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (saved && typeof saved.token === 'string' && saved.token.length <= 512 &&
        typeof saved.username === 'string' && typeof saved.pending_id === 'string') {
      username = saved.username; pendingId = saved.pending_id.slice(0, 128);
      if (Number(saved.expires_at) > Date.now()) { token = saved.token; expiresAt = Number(saved.expires_at); restoredToken = Boolean(token); }
    }
  } catch { /* Ignore an expired or malformed local session. */ }

  async function json(path, options = {}, bearer = '', timeoutMs = 8000) {
    const controller = new AbortController();
    const externalSignal = options.signal;
    const aborted = () => controller.abort();
    if (externalSignal?.aborted) controller.abort();
    else externalSignal?.addEventListener('abort', aborted, { once: true });
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await window.TileFlowSession.fetch(path, {
        cache: 'no-store', ...options, signal: controller.signal,
        headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}), ...options.headers },
      });
      if (response.status === 204) return {};
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload === null) {
        const error = new Error(payload?.error || `控制服务返回异常（HTTP ${response.status}）`);
        error.status = response.status; throw error;
      }
      return payload;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('控制服务响应超时，请稍候查看操作状态。');
      if (error instanceof TypeError) throw new Error('暂时无法连接控制服务，正在等待连接恢复。');
      throw error;
    } finally { clearTimeout(timeout); externalSignal?.removeEventListener('abort', aborted); }
  }
  function revoked(oldToken) {
    if (oldToken) return json('/api/control/session/revoke', { method: 'POST' }, oldToken).catch(() => {});
    return Promise.resolve();
  }
  async function session(force = false) {
    if (!administrator || explicitLogout) throw new Error('请先使用管理员账户登录。');
    if (!force && token && !restoredToken && expiresAt > Date.now() + 5000) return token;
    if (authorizing) return authorizing;
    const generation = epoch;
    // A restored token may have been copied from another tab. Obtain our own
    // grant before administrator actions, without revoking that tab's grant.
    const previous = restoredToken ? '' : token;
    loading = true; notify();
    const request = json('/api/control-session', { method: 'POST', body: '{}' }).then(result => {
      if (epoch !== generation || !administrator || explicitLogout) {
        if (typeof result.token === 'string' && result.token) void revoked(result.token);
        throw new Error('登录状态已改变，请重新登录。');
      }
      if (typeof result.token !== 'string' || !result.token || !Number.isFinite(Number(result.expires_at))) {
        throw new Error('控制服务会话不完整，请重新连接。');
      }
      token = result.token; expiresAt = Number(result.expires_at); restoredToken = false;
      if (result.capabilities) data.capabilities = result.capabilities;
      errorMessage = ''; save();
      if (previous && previous !== token) void revoked(previous);
      return token;
    }).finally(() => {
      if (epoch === generation) { authorizing = null; loading = false; notify(); }
    });
    authorizing = request;
    return request;
  }
  function pendingWork() { return Boolean(busy(data.active_operation) || pendingId || uncertainSince || sending); }
  function shouldPoll() {
    return !explicitLogout && ((administrator && panels.size > 0) || (pendingWork() && token));
  }
  function schedule(delay = pendingWork() ? (data.active_operation?.action === 'crash' ? 300 : 900) : 4000) {
    clearTimeout(timer);
    timer = null;
    if (shouldPoll()) timer = setTimeout(refresh, delay);
  }
  function displayOperation(operation) {
    if (!operation) return null;
    const full = benchmarkDetails.get(operation.id);
    return full ? { ...operation, ...full, ...(full.progress || operation.progress ? { progress: full.progress || operation.progress } : {}) } : operation;
  }
  function cancelDetailRequests() {
    panelGeneration += 1;
    for (const entry of detailRequests.values()) entry.controller.abort();
    detailRequests.clear();
  }
  function ensureBenchmarkDetails(operation) {
    if (!operation || operation.status !== 'succeeded' || operation.action !== 'benchmark' ||
        operation.details_available !== true || benchmarkDetails.has(operation.id) || detailErrors.has(operation.id) ||
        !administrator || mainUnavailable || explicitLogout || !token || expiresAt <= Date.now() ||
        ![...panels].some(panel => panel.kind === 'scheduling')) return;
    const existing = detailRequests.get(operation.id);
    if (existing && existing.epoch === epoch && existing.token === token && existing.generation === panelGeneration) return;
    if (existing) { existing.controller.abort(); detailRequests.delete(operation.id); }
    const entry = { controller: new AbortController(), epoch, token, generation: panelGeneration };
    const currentScope = () => entry.epoch === epoch && entry.token === token && entry.generation === panelGeneration &&
      administrator && !mainUnavailable && !explicitLogout && [...panels].some(panel => panel.kind === 'scheduling');
    detailRequests.set(operation.id, entry);
    void json('/api/control/operations/' + encodeURIComponent(operation.id), { signal: entry.controller.signal }, entry.token).then(answer => {
      if (!currentScope() || detailRequests.get(operation.id) !== entry) return;
      const full = answer?.operation;
      if (full?.id !== operation.id || full.action !== 'benchmark' || full.status !== 'succeeded' ||
          !full.result?.scheduling || typeof full.result.scheduling !== 'object') throw new Error('回放详情不完整，请重试。');
      benchmarkDetails.set(operation.id, full); detailErrors.delete(operation.id);
      while (benchmarkDetails.size > 2) benchmarkDetails.delete(benchmarkDetails.keys().next().value);
    }).catch(error => {
      if (currentScope() && detailRequests.get(operation.id) === entry) detailErrors.set(operation.id, error.message);
    }).finally(() => {
      if (detailRequests.get(operation.id) === entry) detailRequests.delete(operation.id);
      if (currentScope()) notify();
    });
  }
  async function refresh() {
    if (pulling) return pulling;
    if (!shouldPoll()) return;
    const generation = epoch;
    const request = (async () => {
      let requestedToken = '';
      try {
        if (!token || expiresAt <= Date.now()) await session();
        requestedToken = token;
        const next = await json('/api/control/state', { headers: { 'X-TileFlow-Control-Summary': '1' } }, requestedToken);
        if (epoch !== generation || requestedToken !== token) return;
        const previous = new Map([data.active_operation, ...data.recent_operations, lastOperation].filter(Boolean).map(operation => [operation.id, operation]));
        const preserveProgress = operation => operation ? { ...operation,
          ...(operation.progress ? {} : previous.get(operation.id)?.progress ? { progress: previous.get(operation.id).progress } : {}) } : null;
        data = { ...data, ...next,
          active_operation: preserveProgress(next.active_operation),
          recent_operations: [...(next.recent_operations || [])].map(preserveProgress).sort((a, b) => b.created_at - a.created_at),
          snapshots: [...(next.snapshots || [])].sort((a, b) => b.created_at - a.created_at) };
        if (uncertainSince) {
          const accepted = [data.active_operation, ...data.recent_operations].find(op => op &&
            op.action === uncertainAction && Number(op.created_at) >= uncertainSince - 1000);
          if (accepted) { pendingId = accepted.id; lastOperation = accepted; uncertainSince = 0; save(); }
          else if (Date.now() - uncertainSince > 15000) {
            uncertainSince = 0;
            errorMessage = '控制服务未找到刚才提交的操作。请检查下方记录后再决定是否重试。';
          }
        }
        if (pendingId) {
          let operation = [data.active_operation, ...data.recent_operations].find(op => op?.id === pendingId);
          if (!operation) operation = (await json('/api/control/operations/' + encodeURIComponent(pendingId), {}, requestedToken)).operation;
          if (epoch !== generation || requestedToken !== token) return;
          if (operation) {
            lastOperation = operation;
            if (['succeeded', 'failed'].includes(operation.status)) { pendingId = ''; save(); }
          }
        } else if (data.active_operation) {
          lastOperation = data.active_operation;
          pendingId = ['succeeded', 'failed'].includes(lastOperation.status) ? '' : lastOperation.id;
          bannerDismissed = false; save();
        }
        ready = true;
        if (!uncertainSince && !errorMessage.startsWith('控制服务未找到')) errorMessage = '';
        notify();
      } catch (error) {
        if (epoch !== generation || (requestedToken && requestedToken !== token)) return;
        ready = false; errorMessage = error.message;
        if (error.status === 401) { token = ''; expiresAt = 0; restoredToken = false; save(); }
        retryAfter = Date.now() + 4000;
        notify();
      } finally {
        if (epoch === generation) { pulling = null; schedule(); }
      }
    })();
    pulling = request;
    return request;
  }
  function unavailable(action) {
    return !administrator || explicitLogout || !ready || sending || Boolean(uncertainSince) ||
      busy(data.active_operation) || data.capabilities?.[action] !== true;
  }

  const banner = el('aside', undefined, 'control-banner');
  banner.id = 'control-operation-banner'; banner.hidden = true;
  banner.setAttribute('aria-label', '现场操作状态');
  const bannerHead = el('div', undefined, 'control-banner-head');
  const bannerTitle = el('strong');
  const bannerClose = button('关闭', () => {
    bannerDismissed = true;
    if (!busy(lastOperation)) { pendingId = ''; save(); }
    renderBanner();
  }, 'control-close');
  bannerHead.append(bannerTitle, bannerClose);
  const bannerMessage = el('p'); bannerMessage.setAttribute('role', 'status');
  const bannerLogin = note('');
  const bannerSteps = el('div', undefined, 'rv-steps');
  const bannerDetails = el('details'); bannerDetails.append(el('summary', '查看操作日志'));
  const bannerLogs = el('ol', undefined, 'control-log'); bannerDetails.append(bannerLogs);
  banner.append(bannerHead, bannerMessage, bannerSteps, bannerLogin, bannerDetails);
  document.body.append(banner);
  let logSignature = '';
  function fillLog(list, operation) {
    const rows = (operation?.log || []).slice(-60).map(row => {
      const item = el('li');
      item.append(el('time', date(row.time)), el('span', row.message || ''));
      return item;
    });
    list.replaceChildren(...rows);
  }
  function renderBanner() {
    const operation = lastOperation || data.active_operation;
    const shownInline = operation?.action === 'benchmark' && administrator && !mainUnavailable &&
      [...panels].some(panel => panel.kind === 'scheduling');
    const completedNotice = lastOperation && ['succeeded', 'failed'].includes(lastOperation.status);
    const inlineRecovery = completedNotice && administrator && !mainUnavailable &&
      operation?.action !== 'benchmark' && [...panels].some(panel => panel.kind === 'recovery');
    if (inlineRecovery && (operation.action === 'delete_backup' || lastOperation?.result?.after_pid === main?.disk?.main_pid)) bannerDismissed = true;
    const visible = !inlineRecovery && !explicitLogout && !bannerDismissed && !shownInline && Boolean(pendingId || uncertainSince || completedNotice);
    banner.hidden = !visible;
    if (!visible) return;
    banner.dataset.status = operation?.status || 'running';
    bannerTitle.textContent = uncertainSince ? '正在确认操作是否已提交' :
      `${labels[operation?.action] || '现场操作'} · ${statuses[operation?.status] || '查询中'}`;
    bannerMessage.textContent = errorMessage || operation?.error || operation?.message || '正在读取操作进度…';
    bannerClose.hidden = Boolean(uncertainSince || busy(operation));
    bannerLogin.hidden = !needsRestart(operation?.action);
    bannerLogin.textContent = busy(operation)
      ? '图像服务可能暂时断开；此处会继续显示控制服务的进度。'
      : mainUnavailable ? '操作已结束。请选择管理员账户重新进入，查看恢复后的任务与图块。'
        : operation?.status === 'succeeded' ? '操作已完成。如登录状态失效，请重新登录后查看任务。'
          : '请查看错误及回退信息，确认图像服务状态后再继续。';
    bannerSteps.hidden = operation?.action !== 'crash';
    if (!bannerSteps.hidden) window.TileFlowRecovery.steps(bannerSteps, operation);
    const signature = JSON.stringify(operation?.log || []);
    if (signature !== logSignature) { logSignature = signature; fillLog(bannerLogs, operation); }
  }

  const dialog = el('dialog', undefined, 'control-confirm');
  dialog.id = 'control-confirm-dialog';
  const form = el('form'); form.method = 'dialog';
  const heading = el('h2'); heading.id = 'control-confirm-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  const description = el('div', undefined, 'control-confirm-description');
  const acknowledgement = el('label', undefined, 'control-acknowledgement');
  const checkbox = el('input'); checkbox.type = 'checkbox';
  const acknowledgementText = el('span');
  acknowledgement.append(checkbox, acknowledgementText);
  const dialogError = el('p', '', 'control-error'); dialogError.setAttribute('role', 'alert');
  const dialogButtons = el('div', undefined, 'control-dialog-actions');
  const cancel = button('取消', () => dialog.close());
  const confirm = el('button', '确认操作', 'button danger'); confirm.type = 'submit';
  dialogButtons.append(cancel, confirm);
  form.append(heading, description, acknowledgement, dialogError, dialogButtons); dialog.append(form);
  document.body.append(dialog);
  let confirmation = null;
  checkbox.addEventListener('change', () => { confirm.disabled = !checkbox.checked; });
  dialog.addEventListener('close', () => { confirmation = null; description.replaceChildren(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!confirmation || (!acknowledgement.hidden && !checkbox.checked)) return;
    const { action, options, name, compare } = confirmation;
    if (name?.value.trim()) options.name = name.value.trim();
    if (compare && !compare.current(main)) {
      dialogError.textContent = '当前任务已变化，请取消并重新对比。';
      confirm.disabled = true;
      return;
    }
    dialog.close(); void start(action, options);
  });
  function confirmAction(action, snapshot = null, preview = null) {
    const deleting = action === 'delete_backup';
    const previewOnly = action === 'restore' && data.snapshots.length >= data.snapshot_limit;
    if (unavailable(action) && !previewOnly) return;
    const texts = {
      crash: ['强杀主服务并恢复', '这会对当前图像主服务发送 SIGKILL，网页会短暂断开。服务将自动重新启动，并从磁盘镜像恢复未完成任务。',
        '已提交图块应保留；正在执行的图块会记录中断并重新派发。服务恢复后需要重新登录。'],
      backup: ['创建整盘备份', '图像服务将暂时停止，保存当前完整磁盘镜像后重新启动。',
        '操作期间暂停提交任务；完成后需要重新登录。备份包含当前图片、图块和任务记录。'],
      delete_backup: ['删除备份', '仅删除这份备份并释放一个快照名额。当前任务、图片和其他备份不受影响。',
        '删除后无法再用这份备份恢复数据。'],
      restore: ['恢复此备份', `将当前图片、图块与任务整体回滚到 ${date(snapshot?.created_at)} 的备份。`,
        '备份之后提交的任务将不在恢复后的镜像中。系统会先自动备份当前状态，供后续回退。',
        '图像服务将暂时停止，完成后需要重新登录。'],
    }[action];
    if (previewOnly) texts.splice(0, texts.length, '查看快照差异', '快照已满。目前仅可对比，无法创建恢复前的回退点。');
    heading.textContent = texts[0];
    description.replaceChildren(...texts.slice(1).map(text => el('p', text)));
    dialog.classList.toggle('rv-restore', action === 'restore');
    let name, compare;
    if (action === 'backup') {
      const label = el('label', '快照名称（选填）', 'rv-label');
      name = el('input'); name.maxLength = 32; name.placeholder = '例如 答辩前的任务';
      label.append(name); description.append(label);
    }
    if (deleting) {
      const info = el('strong', [snapshot.name, snapshot.label, date(snapshot.created_at), size(snapshot.bytes)].filter(Boolean).join(' · '));
      description.prepend(info);
      if (data.snapshots.length === 1) description.append(el('p', '这是最后一份备份。删除后将没有可恢复的快照。', 'control-error'));
    } else if (snapshot) {
      if (!preview || !main) return;
      compare = window.TileFlowRecovery.compare(main, snapshot, preview);
      description.prepend(compare.element);
    }
    if (snapshot) description.append(el('p', '备份编号：' + snapshot.id, 'control-backup-id'));
    acknowledgementText.textContent = deleting ? '我已核对备份，知道删除后无法撤销。' : '我已确认备份时间、编号及恢复影响。';
    acknowledgement.hidden = !snapshot || previewOnly; checkbox.checked = false;
    confirm.hidden = previewOnly;
    cancel.textContent = previewOnly ? '关闭' : '取消';
    confirm.disabled = Boolean(snapshot);
    confirm.textContent = { crash: '确认强杀并恢复', backup: '确认创建备份', restore: '确认恢复此备份', delete_backup: '确认删除备份' }[action];
    dialogError.textContent = '';
    confirmation = previewOnly ? null : { action, name, compare, options: snapshot ? { backup_id: snapshot.id, confirm: (deleting ? 'DELETE ' : 'RESTORE ') + snapshot.id } : {} };
    dialog.showModal(); dialog.scrollTop = 0;
  }
  async function start(action, options = {}) {
    if (unavailable(action)) {
      errorMessage = '现场操作暂不可用，请先连接控制服务或等待当前操作结束。';
      notify(); return;
    }
    const generation = epoch;
    sending = true; errorMessage = ''; pendingId = ''; lastOperation = null;
    bannerDismissed = true; save(); notify();
    try {
      await session(true);
      if (generation !== epoch) return;
      const submitted = Date.now();
      let response;
      try {
        response = await json('/api/control/operations', { method: 'POST', body: JSON.stringify({ action, ...options }) }, token);
      } catch (error) {
        if (!error.status) {
          uncertainSince = submitted; uncertainAction = action; bannerDismissed = false;
          errorMessage = '提交状态暂时未知，正在查询控制服务；请勿重复点击。';
        }
        throw error;
      }
      if (generation !== epoch) return;
      if (!response.operation?.id) {
        uncertainSince = submitted; uncertainAction = action; bannerDismissed = false;
        throw new Error('控制服务没有返回操作编号，正在查询操作记录；请勿重复点击。');
      }
      lastOperation = response.operation; pendingId = lastOperation.id;
      data.active_operation = lastOperation; bannerDismissed = false;
      logSignature = ''; save();
    } catch (error) {
      if (generation !== epoch) return;
      if (!uncertainSince) errorMessage = error.message;
    } finally {
      if (generation === epoch) { sending = false; notify(); schedule(100); }
    }
  }
  function resultDetails(operation) {
    const result = operation?.result;
    if (!result) return [];
    const rows = [];
    if (result.before_pid !== undefined) rows.push(`强杀前主进程 PID：${result.before_pid}`);
    if (result.after_pid !== undefined) rows.push(`恢复后主进程 PID：${result.after_pid}`);
    if (result.backup_id) rows.push('备份编号：' + result.backup_id);
    if (result.rollback_backup_id) rows.push('恢复前自动备份：' + result.rollback_backup_id);
    if (result.bytes !== undefined) rows.push('镜像大小：' + size(result.bytes));
    if (result.verified === true) rows.push('核验：通过');
    if (result.rolled_back === true) rows.push('操作失败后已回退到操作前的镜像。');
    if (result.sha256) rows.push('镜像 SHA-256：' + result.sha256);
    return rows.map(text => el('p', text, 'control-result-line'));
  }
  function operationView(operation) {
    const section = el('section', undefined, 'control-operation');
    if (!operation) { section.append(note('尚无现场操作记录。')); return section; }
    section.dataset.status = operation.status;
    section.append(el('h4', `${labels[operation.action] || operation.action} · ${statuses[operation.status] || operation.status}`),
      note(`${date(operation.created_at)} · 操作 ${operation.id}`),
      el('p', operation.error || operation.message || '', operation.status === 'failed' ? 'control-error' : 'control-message'));
    section.append(...resultDetails(operation));
    if (operation.log?.length) {
      const details = el('details'); details.append(el('summary', '操作日志'));
      const list = el('ol', undefined, 'control-log'); fillLog(list, operation); details.append(list); section.append(details);
    }
    return section;
  }
  function statusText() {
    if (loading) return '正在连接现场控制服务…';
    if (errorMessage) return errorMessage;
    if (sending) return '正在提交操作，请稍候…';
    if (busy(data.active_operation)) return `${labels[data.active_operation.action] || '现场操作'}正在执行，完成后可开始下一项操作。`;
    if (!ready) return '现场控制服务尚未连接。';
    return `现场控制服务已连接 · 图像服务${data.service?.active ? '运行中' : '暂未运行'}${data.service?.pid ? ' · PID ' + data.service.pid : ''}`;
  }
  function mount(kind, renderScheduling) {
    if (kind === 'recovery') {
      const panel = window.TileFlowRecovery.mount({
        settings: recoverySettings, confirmAction, operationView, date, unavailable,
        read: (id, signal) => json('/api/control/snapshots/' + encodeURIComponent(id), { signal }, token, 15000),
        reconnect: () => { retryAfter = 0; void session(true).then(refresh).catch(error => { errorMessage = error.message; notify(); }); },
      });
      const render = () => panel.render(data, main, ready, errorMessage, loading);
      panels.add({ kind, render, dispose: panel.dispose });
      render(); renderBanner(); schedule(0);
      return panel.view;
    }
    return mountScheduling(renderScheduling);
  }
  function mountScheduling(renderScheduling) {
    const kind = 'scheduling';
    const view = el('div', undefined, 'control-live-view control-scheduling');
    const top = el('section', undefined, 'lab-section control-live-head');
    top.append(el('h3', '① 开始一次对比'));
    top.append(note('让不同策略处理同样的 3 个任务，看看谁先完成。'));
    const status = el('p', '', 'control-status'); status.setAttribute('role', 'status');
    const actions = el('div', undefined, 'lab-controls control-actions');
    const retry = button('重新连接', () => { retryAfter = 0; void session(true).then(refresh).catch(error => { errorMessage = error.message; notify(); }); });
    const operation = el('div', undefined, 'control-operation-slot');
    const output = el('div', undefined, 'control-result-grid');
    const live = window.TileFlowProcessVisuals?.liveScheduling();
    const operationError = el('p', '', 'control-error'); operationError.setAttribute('role', 'alert'); operationError.hidden = true;
    let replay = null;
    const policyChecks = [];
    const policyPresets = [];
    let selectionHint = null;
    let select, settings, benchmarkSignature = '', operationSignature = '';
    settings = el('details', undefined, 'control-schedule-options'); settings.append(el('summary', '调整策略和轮数'));
    const label = el('label', '每种策略跑几轮 '); select = el('select'); select.setAttribute('aria-label', '每种策略轮数');
    for (const count of [1, 2, 3]) { const option = el('option', count === 1 ? '1 轮（快速演示）' : count + ' 轮'); option.value = String(count); select.append(option); }
    select.value = String(benchmarkSettings.repeats);
    select.addEventListener('change', () => { benchmarkSettings.repeats = Number(select.value); notify(); });
    label.append(select);
    const group = el('fieldset', undefined, 'control-policy-options'); group.append(el('legend', '参与对比的策略 · 至少选择两种'));
    const policyLabels = window.TileFlowProcessVisuals?.policies || { priority: '优先级', fifo: 'FIFO' };
    for (const [policy, title] of Object.entries(policyLabels)) {
      const item = el('label'); const input = el('input'); input.type = 'checkbox'; input.value = policy;
      input.checked = benchmarkSettings.policies.includes(policy);
      input.addEventListener('change', () => {
        benchmarkSettings.policies = policyChecks.filter(node => node.checked).map(node => node.value); notify();
      });
      item.append(input, el('span', title)); group.append(item); policyChecks.push(input);
    }
    const choose = policies => { benchmarkSettings.policies = policies; for (const input of policyChecks) input.checked = policies.includes(input.value); notify(); };
    const presets = el('div', undefined, 'lab-controls');
    policyPresets.push(button('全部六种', () => choose(Object.keys(policyLabels))), button('仅优先级与 FIFO', () => choose(['priority', 'fifo'])));
    presets.append(...policyPresets);
    selectionHint = note(''); selectionHint.className += ' control-schedule-selection';
    const rounds = el('div', undefined, 'control-schedule-rounds'); rounds.append(label);
    settings.append(group, presets, rounds);
    const guide = window.TileFlowProcessVisuals?.policyGuide(); if (guide) settings.append(guide);
    settings.append(note('每组使用独立测试服务。这里的选择用于对比实验。'));
    const run = button('开始对比', () => { void start('benchmark', { repeats: Number(select.value), policies: [...benchmarkSettings.policies] }); });
    run.className += ' control-start-benchmark';
    actions.append(run);
    actions.append(retry); top.append(actions);
    if (settings) top.append(selectionHint, settings);
    top.append(status);
    if (live) top.append(live.element);
    const record = el('details', undefined, 'control-schedule-record'); record.append(el('summary', '查看运行记录'), operation);
    top.append(operationError, record);
    view.append(top, output);
    const panel = { kind, view, dispose() { live?.dispose(); replay?.dispose(); }, render() {
      status.textContent = statusText(); status.classList.toggle('control-error', Boolean(errorMessage));
      status.hidden = ready && !errorMessage && !loading && !sending && !uncertainSince &&
        data.service?.active !== false && (!busy(data.active_operation) || data.active_operation.action === 'benchmark');
      retry.hidden = ready && !errorMessage; retry.disabled = loading || sending;

      if (select) select.disabled = unavailable('benchmark');
      if (policyChecks.length) {
        for (const input of policyChecks) input.disabled = unavailable('benchmark');
        for (const preset of policyPresets) preset.disabled = unavailable('benchmark');
        const enough = benchmarkSettings.policies.length >= 2;
        run.disabled = unavailable('benchmark') || !enough;
        selectionHint.textContent = enough ? `比较 ${benchmarkSettings.policies.length} 种策略 · 每种 ${benchmarkSettings.repeats} 轮`
          : '请至少选择两种策略，再开始对比。';
      }
      const relevant = displayOperation([data.active_operation, ...data.recent_operations, lastOperation].find(op => op?.action === 'benchmark'));
      const { progress: ignoredProgress, result: operationResult, ...details } = relevant || {};
      const { scheduling: ignoredScheduling, ...resultDetails } = operationResult || {};
      const signature = JSON.stringify({ ...details, ...(operationResult ? { result: resultDetails } : {}) });
      if (signature !== operationSignature) { operationSignature = signature; operation.replaceChildren(operationView(relevant)); }
      operationError.hidden = relevant?.status !== 'failed';
      operationError.textContent = relevant?.status === 'failed' ? '本次对比未完成：' + (relevant.error || relevant.message || '请展开运行记录查看原因。') : '';
      live?.update(relevant?.progress, relevant);
      const summary = data.recent_operations.find(op => op.action === 'benchmark' && op.status === 'succeeded' && op.result?.scheduling);
      ensureBenchmarkDetails(summary);
      const completed = displayOperation(summary);
      const detailState = !summary ? '' : benchmarkDetails.has(summary.id) ? 'full' : summary.details_available !== true ? 'inline'
        : detailErrors.has(summary.id) ? 'error' : 'loading';
      const resultSignature = completed ? completed.id + ':' + detailState : '';
      if (resultSignature !== benchmarkSignature) {
        benchmarkSignature = resultSignature; replay?.dispose(); replay = null; output.replaceChildren();
        if (completed) {
          const metadata = el('details', undefined, 'control-benchmark-meta');
          metadata.append(el('summary', '查看最近一次完成实验的信息'),
            note(`${date(completed.result.recorded_at || completed.finished_at)} · 运行编号 ${completed.result.run_id || completed.id}`));
          if (!replayModels.has(completed.id)) {
            replayModels.set(completed.id, {});
            if (replayModels.size > 16) replayModels.delete(replayModels.keys().next().value);
          }
          output.append(metadata);
          if (detailState === 'full' || detailState === 'inline') {
            replay = window.TileFlowProcessVisuals?.scheduling(completed.result.scheduling, replayModels.get(completed.id));
            if (replay) output.append(replay.element);
          } else {
            const loading = el('section', undefined, 'lab-section control-replay-loading');
            loading.append(el('h3', '② 回看调度过程'), note(detailState === 'error'
              ? '暂时无法读取回放详情。下方仍可查看这次实验的实测结果。' : '正在读取这次实验的完整回放；下方实测结果已经可以查看。'));
            if (detailState === 'error') loading.append(button('重试加载回放', () => {
              detailErrors.delete(completed.id); ensureBenchmarkDetails(summary); benchmarkSignature = ''; notify();
            }));
            output.append(loading);
          }
          output.append(...renderScheduling(completed.result.scheduling));
        }
      }
    } };
    panels.add(panel); panel.render(); schedule(0);
    return view;
  }
  function notify() { renderBanner(); for (const panel of panels) panel.render(); }
  function update(mainState) {
    if (mainState.user?.role !== 'admin') { if (token || pendingId || administrator) void logout(); return; }
    if (explicitLogout) return;
    if (username && username !== mainState.user.username) { void logout(); return; }
    main = mainState;
    username = mainState.user.username; administrator = true; mainUnavailable = false;
    for (const panel of panels) if (panel.kind === 'recovery') panel.render();
    if ((!token || restoredToken) && !authorizing && Date.now() >= retryAfter) {
      retryAfter = Date.now() + 5000;
      void session().then(refresh).catch(error => { errorMessage = error.message; notify(); schedule(); });
    } else if (!timer && !pulling) schedule(0);
    renderBanner();
  }
  function authenticationLost() {
    main = null;
    administrator = false; mainUnavailable = true;
    if (dialog.open) dialog.close();
    renderBanner();
  }
  async function logout() {
    const previous = restoredToken ? '' : token;
    main = null; recoverySettings.mode = 'crash';
    epoch += 1; clearTimeout(timer); timer = null;
    cancelDetailRequests(); benchmarkDetails.clear(); detailErrors.clear();
    for (const panel of panels) panel.dispose();
    panels.clear(); replayModels.clear();
    token = ''; expiresAt = 0; restoredToken = false; username = ''; pendingId = ''; lastOperation = null;
    administrator = false; explicitLogout = true; ready = false; loading = false; sending = false;
    authorizing = null; pulling = null; uncertainSince = 0; errorMessage = '';
    data = { active_operation: null, recent_operations: [], snapshots: [], capabilities: {}, service: {}, snapshot_limit: 8 };
    if (dialog.open) dialog.close();
    save(); notify(); await revoked(previous);
  }
  function login() { explicitLogout = false; retryAfter = 0; }
  if (pendingId && token) schedule(0);
  return { update, authenticationLost, logout, login, mount,
    releasePanels() { for (const panel of panels) panel.dispose(); panels.clear(); cancelDetailRequests(); schedule(); },
    closeDialog() { if (dialog.open) dialog.close(); },
  };
})();

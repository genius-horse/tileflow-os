'use strict';

const byId = (id) => document.getElementById(id);
const all = (selector) => [...document.querySelectorAll(selector)];
const write = (id, value) => { byId(id).textContent = value; };
const show = (id, value) => { byId(id).hidden = !value; };
const operationLabels = { grayscale: '灰度', invert: '反色', blur: '模糊' };
const statusLabels = { queued: '就绪', running: '运行中', done: '已完成', failed: '失败' };
const attemptLabels = { running: '运行中', done: '已提交', failed: '失败', killed: '已终止', requeued: '已重新入队' };
const eventLabels = {
  submit: '任务提交', submitted: '任务提交', job_submitted: '任务提交',
  dequeue: '出队', dispatch: '分配图块', dispatched: '分配图块', tile_dispatch: '分配图块',
  committed: '图块已提交', commit: '图块已提交', tile_done: '图块已提交',
  job_recovered: '任务从镜像恢复', done: '任务完成', job_done: '任务完成', job_failed: '任务失败', tile_failed: '图块处理失败',
  retry: '重新入队', requeue: '重新入队', requeued: '重新入队',
  worker_exit: '工作进程退出', worker_spawn: '工作进程启动', worker_start: '工作进程启动',
  worker_stop: '终止工作进程', worker_killed: '工作进程已终止',
  jobs_deleted: '任务删除', policy_changed: '调度策略已切换',
};
const integerFormat = new Intl.NumberFormat('zh-CN');
const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
});

let state = null;
let selectedJob = null;
let inspectingDuring = null;
let suspendedPreview = null;
let selectedTile = null;
let selectedAttempt = null;
let pendingJob = null;
let mode = 'tiles';
let selectedFile = null;
let stopPid = null;
let watchedStop = null;
let demoInFlight = null;
let generation = 0;
let pollTimer = null;
let syncError = false;
let newestSeq = 0;
let toastTimer = null;
let paintedJob = null;
let uploadRevision = 0;
let canvasSignature = null;
let assetRevision = 0;
let assetGeneration = 0;
let sourceAsset = null;
let downloadRequest = null;
const assetRequests = new Set();
const assetUrls = new Set();
let canvasFrame = null;
let canvasTimer = null;
let nextTileRetry = Infinity;
let timeline = null;
let policyDraft = null;
let applyingPolicy = false;
const history = new Map();
const verifications = new Map();
const tiles = new Map();
const renderKeys = new Map();

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(className, text, onClick) {
  const element = node('button', className, text);
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}

function syncMarkup(key, value, render) {
  const signature = JSON.stringify(value);
  if (renderKeys.get(key) === signature) return;
  renderKeys.set(key, signature);
  render();
}

function prettyTime(value, formatter = clockFormat) {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? formatter.format(time) : '—';
}

function prettyDuration(value) {
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`;
}

function setStatus(id, status, labels = statusLabels) {
  const element = byId(id);
  element.hidden = !status;
  element.dataset.status = status || '';
  element.textContent = status ? labels[status] || status : '';
}

function showError(id, message) {
  write(id, message || '');
  show(id, Boolean(message));
}

function notify(message) {
  clearTimeout(toastTimer);
  write('toast', message);
  show('toast', true);
  toastTimer = setTimeout(() => show('toast', false), 3800);
}

// Only this random grouping key is shared. Authentication stays per tab.
function browserKey() {
  const name = 'tileflow-browser-v1';
  const fresh = [...crypto.getRandomValues(new Uint8Array(16))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  try {
    const saved = localStorage.getItem(name);
    if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved;
    localStorage.setItem(name, fresh);
  } catch { /* With storage blocked, show this page as its own browser. */ }
  return fresh;
}

const browserId = browserKey();
const presenceButton = byId('connection');
const presencePanel = byId('presence-panel');

function togglePresence(open) {
  presencePanel.hidden = !open;
  presenceButton.setAttribute('aria-expanded', String(open));
}

presenceButton.addEventListener('click', () => togglePresence(presencePanel.hidden));
document.addEventListener('click', event => {
  if (!presencePanel.hidden && !event.target.closest('.presence')) togglePresence(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !presencePanel.hidden) {
    togglePresence(false);
    presenceButton.focus();
  }
});

function connection(kind, text, online = []) {
  syncMarkup('presence', [kind, text, online], () => {
    presenceButton.dataset.connection = kind;
    presenceButton.disabled = !online.length;
    write('connection-label', online.length ? '在线 ' + online.length : text);
    presenceButton.title = online.length ? '查看在线设备和登录角色' : text;
    const list = byId('presence-list');
    list.replaceChildren();
    if (!online.length) {
      togglePresence(false);
      write('presence-total', '');
      return;
    }
    const mine = online.find(tab => tab.current)?.device;
    const devices = new Map();
    for (const tab of online) {
      if (!devices.has(tab.device)) devices.set(tab.device, []);
      devices.get(tab.device).push(tab);
    }
    write('presence-total', devices.size + ' 台设备 · ' + online.length + ' 个标签页');
    for (const [id, tabs] of [...devices].sort(([a], [b]) => a - b)) {
      const group = node('div', 'presence-device');
      const heading = node('div', 'presence-heading');
      heading.append(node('strong', '', '设备 ' + id + (mine === id ? ' · 本机' : '')),
        node('span', '', tabs[0].label));
      group.append(heading);
      for (const tab of tabs.sort((a, b) => a.username.localeCompare(b.username))) {
        const row = node('div', 'presence-user');
        const name = { alice: 'Alice', bob: 'Bob', admin: 'admin' }[tab.username] || tab.username;
        row.append(node('span', 'account-avatar', name[0].toUpperCase()), node('strong', '', name),
          node('span', '', tab.role === 'admin' ? '管理员' : '普通用户'));
        if (tab.current) row.append(node('span', 'presence-current', '当前页'));
        group.append(row);
      }
      list.append(group);
    }
  });
}

async function api(path, options) {
  const session = generation;
  const stateEpoch = state?.state_epoch;
  let response;
  try {
    response = await window.TileFlowSession.fetch(path, { cache: 'no-store', ...options });
  } catch (error) {
    if (error.status) throw error;
    throw new Error('无法连接到服务，请检查服务是否运行。');
  }
  if (response.status === 204) return {};
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload === null) {
    const error = new Error(payload?.error || `服务返回异常（HTTP ${response.status}）。`);
    error.status = response.status;
    error.payload = payload;
    if (response.status === 401 && session === generation && stateEpoch === state?.state_epoch && !/^\/api\/(?:login(?:-options)?|quick-login(?:\/forget)?|logout)(?:\?|$)/.test(path)) endSession(Boolean(state));
    throw error;
  }
  return payload;
}

function scheduleSync(delay) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => sync(generation), delay);
}

function stateRequestPath() {
  const query = new URLSearchParams({ delta: '1', since: String(newestSeq) });
  if (!state || state.user.role === 'admin') query.set('resources', '1');
  if (state?.state_epoch) query.set('epoch', state.state_epoch);
  return '/api/state?' + query;
}

function isActive(job) {
  return job.status === 'running' || job.status === 'queued';
}

function hasRunningTile(job) {
  return job.tiles.some(tile => tile.status === 'running');
}

function nextSyncDelay(elapsed) {
  if (document.hidden) return 2500;
  if (syncError) return 1700;
  const busy = state?.jobs?.some(isActive) || state?.schedule_notices?.high.some(isActive);
  return busy ? Math.max(150, 400 - elapsed) : 1500;
}

function mergeState(previous, incoming) {
  const jobs = new Map();
  if (incoming.jobs_delta === true) for (const job of previous?.jobs || []) jobs.set(String(job.id), job);
  for (const job of incoming.jobs || []) jobs.set(String(job.id), job);
  return { ...incoming, jobs: [...jobs.values()].sort((a, b) => Number(b.id) - Number(a.id)) };
}

function clearStateCaches() {
  clearImageAssets();
  selectedJob = null; inspectingDuring = null; suspendedPreview = null;
  history.clear(); verifications.clear(); renderKeys.clear(); timeline = null;
  paintedJob = null; selectedTile = null; selectedAttempt = null; pendingJob = null; watchedStop = null;
  newestSeq = 0; nextTileRetry = Infinity;
  for (const id of ['tile-preview', 'grid-preview']) byId(id).width = 1;
}

let activeSync = null;

async function sync(token) {
  if (activeSync === token) return;
  const started = performance.now();
  activeSync = token;
  try {
    const data = await api(stateRequestPath(), { headers: { 'X-TileFlow-Browser': browserId } });
    if (token !== generation) return;
    if (state && (state.user.username !== data.user.username || state.user.role !== data.user.role)) {
      endSession(false);
      scheduleSync(0);
      return;
    }
    const changedEpoch = Boolean(state && data.state_epoch !== state.state_epoch);
    const regressedSequence = Boolean(state && Number(data.last_seq) < newestSeq);
    if (changedEpoch || regressedSequence) clearStateCaches();
    if (state && data.jobs_delta === false) {
      history.clear(); newestSeq = 0;
      const remaining = new Set(data.jobs.map(job => job.id));
      for (const id of verifications.keys()) if (!remaining.has(id)) verifications.delete(id);
      if (suspendedPreview && !remaining.has(Number(suspendedPreview.id))) suspendedPreview = null;
    }
    if (data.jobs_delta === true && (!state || changedEpoch || regressedSequence)) {
      state = null;
      throw new Error('任务状态版本已改变，正在重新读取完整数据。');
    }
    syncError = false;
    connection('live', '已连接', data.online);
    const previousTime = changedEpoch || regressedSequence ? null : state?.server_time;
    state = mergeState(state, data);
    // A short task may start and finish between polls. Never auto-open old
    // results on login, refresh, or replacement of the server snapshot.
    if (previousTime && !state.jobs.some(isActive)) {
      const finished = data.jobs.reduce((latest, job) =>
        job.finished > (latest?.finished ?? previousTime) ? job : latest, null);
      if (finished && finished.id !== selectedJob) {
        selectedJob = finished.id;
        selectedTile = null;
        selectedAttempt = null;
      }
    }
    for (const event of data.events || []) history.set(event.seq, event);
    newestSeq = Math.max(newestSeq, Number(data.last_seq) || 0);
    if (history.size > 4096) {
      const sorted = [...history.keys()].sort((a, b) => a - b);
      for (const seq of sorted.slice(0, history.size - 4096)) history.delete(seq);
    }
    show('login', false);
    show('workspace', true);
    renderWorkspace();
    renderScheduleNotices();
    window.TileFlowControl?.update(state);
    window.TileFlowLive.update(state, demoMode, chooseAccount);
    window.TileFlowLab?.update(state);
  } catch (error) {
    if (token !== generation) return;
    if (error.status === 401) {
      endSession(Boolean(state));
      return;
    }
    syncError = true;
    show('schedule-notices', false);
    connection('error', '连接中断 · 重试中');
    window.TileFlowLive.disconnected();
    if (!state) showError('login-error', error.message);
  } finally {
    if (activeSync === token) activeSync = null;
    if (token === generation) scheduleSync(nextSyncDelay(performance.now() - started));
  }
}

function endSession(expired) {
  connection('pending', '正在连接');
  window.TileFlowControl?.authenticationLost();
  window.TileFlowLive.leave(expired);
  generation += 1;
  window.TileFlowSession.clear();
  clearImageAssets();
  clearTimeout(pollTimer);
  clearTimeout(toastTimer);
  state = null;
  policyDraft = null; applyingPolicy = false;
  show('scheduler-policy-feedback', false);
  selectedJob = null;
  inspectingDuring = null;
  suspendedPreview = null;
  selectedTile = null;
  selectedAttempt = null;
  pendingJob = null;
  watchedStop = null;
  paintedJob = null;
  canvasSignature = null;
  nextTileRetry = Infinity;
  newestSeq = 0;
  timeline = null;
  verifications.clear();
  byId('trace-window').value = 'overlap';
  byId('trace-arrival').replaceChildren();
  byId('trace-decision-events').replaceChildren();
  for (const id of ['trace-range', 'trace-policy', 'verify-status', 'job-recovery', 'queue-decision', 'retry-summary', 'job-name']) write(id, '');
  window.TileFlowLab?.reset(expired);
  window.TileFlowSeams.select(null);
  history.clear();
  renderKeys.clear();
  markedJobs.clear();
  byId('manage-list').replaceChildren();
  byId('delete-targets').replaceChildren();
  for (const id of ['delete-dialog', 'jobs-dialog', 'upload-dialog', 'stop-dialog']) byId(id).close();
  for (const id of ['job-list', 'attempt-list', 'timeline-content', 'events-feed', 'queue-high', 'queue-normal', 'worker-list', 'disk-list']) {
    byId(id).replaceChildren();
  }
  byId('source-preview').removeAttribute('src');
  byId('download-result').removeAttribute('href');
  for (const id of ['tile-preview', 'grid-preview']) byId(id).width = 1;
  show('toast', false);
  show('schedule-notices', false);
  byId('schedule-notices').replaceChildren();
  show('workspace', false);
  show('login', true);
  showError('login-error', expired ? '登录状态已失效，请重新选择账户。' : '');
  byId('login-form').elements.password.value = '';
  if (byId('login-dialog').open) byId('login-dialog').close();
  void refreshLoginOptions();
  if (document.activeElement === document.body) all('[data-login-account]')[0]?.focus();
}

function jobForSelection() {
  return state?.jobs?.find((job) => String(job.id) === String(selectedJob));
}

function tileForSelection(job) {
  return job?.tiles?.find((tile) => String(tile.id) === String(selectedTile));
}

// A job can stay "running" while all workers have moved to another job.
// Users without the admin worker list can still see their own running tiles.
function livePreviewJob(snapshot) {
  const active = snapshot.jobs.filter(isActive);
  const assigned = new Set((snapshot.workers || []).map(worker => worker.job));
  const working = active.filter(job => assigned.has(job.id) ||
    job.tiles?.some(tile => tile.status === 'running'));
  // Use a stable order when multiple jobs run together, even across tabs.
  const running = active.filter(job => job.status === 'running');
  const candidates = working.length ? working : running.length ? running : active;
  return candidates.sort((a, b) =>
    Number(b.priority === 'high') - Number(a.priority === 'high') ||
    a.submitted - b.submitted || Number(a.id) - Number(b.id))[0];
}

function selectJob(jobId, tileId = null, attemptId = null) {
  const live = livePreviewJob(state);
  inspectingDuring = live && String(live.id) !== String(jobId) ? live.id : null;
  if (String(selectedJob) !== String(jobId) || tileId !== null) selectedTile = tileId;
  selectedJob = jobId;
  selectedAttempt = attemptId;
  renderWorkspace();
}

function selectTile(tileId) {
  selectedTile = tileId;
  selectedAttempt = null;
  renderSelectedTile(jobForSelection());
  renderCanvases(jobForSelection());
  updateTimelineSelection();
}

function renderWorkspace() {
  if (!state) return;
  const admin = state.user.role === 'admin';
  write('account-name', state.user.username);
  write('account-role', admin ? '管理员' : '普通用户');
  write('account-avatar', state.user.username.slice(0, 1).toUpperCase());
  show('system', admin);
  show('experiment-lab', admin);
  const jobs = [...(state.jobs || [])].sort((a, b) => b.submitted - a.submitted || Number(b.id) - Number(a.id));
  const live = livePreviewJob(state);
  if (inspectingDuring !== live?.id || !jobForSelection()) inspectingDuring = null;
  if (pendingJob) {
    const pending = pendingJob.id !== undefined
      ? jobs.find((job) => String(job.id) === String(pendingJob.id))
      : jobs.find((job) => job.name === pendingJob.name && !pendingJob.previous.has(String(job.id)));
    if (pending) {
      pendingJob = null;
      inspectingDuring = null;
      selectedJob = live?.id ?? pending.id;
      selectedTile = null;
      selectedAttempt = null;
    }
  }
  if (live && inspectingDuring === null && selectedJob !== live.id) {
    selectedJob = live.id;
    selectedTile = null;
    selectedAttempt = null;
  }
  if (watchedStop) {
    const exit = [...history.values()].find((event) => event.type === 'worker_exit' &&
      Number(event.pid) === watchedStop.pid && Number(event.seq) > watchedStop.after);
    if (exit && jobs.some((job) => job.id === exit.job)) {
      inspectingDuring = live && live.id !== exit.job ? live.id : null;
      selectedJob = exit.job;
      selectedTile = exit.tile;
      selectedAttempt = null;
      watchedStop = null;
      setMode('tiles');
      if (matchMedia('(max-width: 760px)').matches) {
        requestAnimationFrame(() => byId('retry-summary').closest('section').scrollIntoView({ block: 'nearest' }));
      }
    } else if (exit || Date.now() > watchedStop.until) {
      watchedStop = null;
    }
  }
  if (!jobForSelection()) {
    // No selection is the idle sample, even if this account has history.
    selectedJob = null;
    selectedTile = null;
    selectedAttempt = null;
  }
  show('follow-job', inspectingDuring !== null);
  const job = jobForSelection();
  if (!tileForSelection(job)) selectedTile = job?.tiles?.[0]?.id ?? null;
  refreshStorage();
  renderJobList(jobs, admin);
  renderJob(job);
  renderTimeline(job);
  refreshDemoButtons();
  if (admin) renderSystem();
  renderEvents();
}

function renderJobList(jobs, admin) {
  syncMarkup('job-list', [admin, jobs.map(({ id, name, owner, priority, status }) => [id, name, owner, priority, status])], () => {
    const list = byId('job-list');
    const rows = jobs.map((job) => {
      const item = button('job-list-button', undefined, () => selectJob(job.id));
      item.dataset.job = job.id;
      item.dataset.priority = job.priority;
      item.title = `#${job.id} · ${job.name}${admin ? ` · ${job.owner}` : ''}`;
      const dot = node('i');
      dot.dataset.status = job.status;
      dot.setAttribute('aria-hidden', 'true');
      const meta = node('span');
      const sample = ['湖山样例.jpg', '高优样例.jpg'].includes(job.name);
      meta.append(node('strong', '', `#${job.id} ${sample ? (job.priority === 'high' ? '高优样例' : '普通样例') : job.name}`));
      item.append(dot, meta);
      return item;
    });
    list.replaceChildren(...(rows.length ? rows : [node('p', '', '暂无任务')]));
  });
  for (const item of byId('job-list').querySelectorAll('button')) {
    item.setAttribute('aria-current', String(item.dataset.job === String(selectedJob)));
  }
}

function renderJob(job) {
  window.TileFlowSeams.select(job);
  show('empty-view', !job);
  show('job-view', Boolean(job));
  if (!job) {
    if (paintedJob !== null) { clearImageAssets(); paintedJob = null; }
    renderSelectedTile(null);
    return;
  }
  const id = encodeURIComponent(job.id);
  const download = byId('download-result');
  const complete = job.status === 'done';
  renderVerification(job);
  write('job-name', `#${job.id} · ${job.name}`);
  byId('job-name').title = job.name;
  write('job-operation', operationLabels[job.op] || job.op);
  write('job-priority', job.priority === 'high' ? '高' : '普通');
  write('job-progress-label', `${job.done} / ${job.total}`);
  // The scheduler keeps the job active between tile assignments.
  if (isActive(job) && !hasRunningTile(job)) {
    setStatus('job-status', 'queued', { queued: '等待派发' });
  } else setStatus('job-status', job.status);
  show('job-recovery', Boolean(job.recovery));
  if (job.recovery) {
    const recovery = job.recovery;
    write('job-recovery', `${prettyTime(recovery.time)} 从镜像恢复 · 保留 ${recovery.retained_tiles} 块 · 待补算 ${recovery.missing_tiles} 块 · 中断 ${recovery.interrupted_attempts} 次尝试`);
  }
  showError('job-error', job.error);
  const progress = byId('job-progress');
  progress.max = job.total || 1;
  progress.value = job.done || 0;
  write('image-size', `${job.width} × ${job.height} px`);
  download.hidden = !complete;
  if (complete) {
    download.href = '#';
    download.download = `${job.name.replace(/\.[^/.]+$/, '')}-${job.op}.png`;
  } else {
    download.removeAttribute('href');
  }
  if (suspendedPreview && !state.jobs.some(item =>
    String(item.id) === suspendedPreview.id && item.status === 'running')) suspendedPreview = null;
  if (paintedJob !== id) {
    // Keep at most one interrupted preview so returning doesn't re-fetch
    // every completed tile. Cache only decoded images, never request handles.
    const previous = state.jobs.find(item => String(item.id) === paintedJob);
    const resume = suspendedPreview?.id === id ? suspendedPreview : null;
    if (resume) suspendedPreview = null;
    if (previous?.status === 'running' && previous.width * previous.height <= 4096 * 1024) {
      const images = new Map();
      for (const [key, entry] of tiles) if (entry.image) images.set(key, entry.image);
      suspendedPreview = { id: paintedJob, images };
    }
    clearImageAssets();
    if (resume) for (const [key, image] of resume.images) tiles.set(key, { image });
    paintedJob = id;
    nextTileRetry = Infinity;
    show('source-error', false);
    if (!complete) void loadSourceImage(job, true);
    const shrink = Math.min(1, 2048 / Math.max(job.width, job.height));
    for (const canvas of [byId('tile-preview'), byId('grid-preview')]) {
      canvas.width = Math.max(1, Math.round(job.width * shrink));
      canvas.height = Math.max(1, Math.round(job.height * shrink));
    }
    const frame = byId('image-frame');
    frame.style.aspectRatio = `${job.width} / ${job.height}`;
    frame.style.setProperty('--image-ratio', job.width / job.height);
    setMode('tiles');
  }
  syncMarkup('tile-picker', [id, job.tiles?.map((tile) => tile.id)], () => {
    const options = (job.tiles || []).map((tile) => {
      const option = node('option', '', `#${tile.id}`);
      option.value = tile.id;
      return option;
    });
    byId('tile-select').replaceChildren(...options);
  });
  renderSelectedTile(job);
  renderCanvases(job);
}

function renderSelectedTile(job) {
  const tile = tileForSelection(job);
  const attempts = tile?.attempts || [];
  write('tile-job-label', job ? `任务 #${job.id} · 图块` : '图块');
  if (tile) byId('tile-select').value = tile.id;
  setStatus('tile-status', tile?.status, { ...statusLabels, done: '已提交' });
  write('tile-location', tile ? `${tile.w} × ${tile.h} px` : '');
  byId('tile-select').disabled = !tile;
  show('attempt-empty', attempts.length === 0);
  if (!attempts.length) write('attempt-empty', tile ? '图块等待派发。' : '运行任务后可查看图块记录');
  const latest = attempts.at(-1);
  const lastFailure = attempts.slice(0, -1).reverse().find((attempt) => attempt.status === 'failed');
  let summary = '';
  if (lastFailure && latest) {
    summary = latest.status === 'done' ? `重试成功 · PID ${latest.pid}`
      : latest.status === 'running' ? `重试中 · PID ${latest.pid}` : '重试失败';
  } else if (tile?.status === 'queued' && latest?.status === 'failed') {
    summary = '已重新入队，等待接手';
  }
  const retry = byId('retry-summary');
  retry.textContent = summary;
  retry.hidden = !summary;
  retry.dataset.status = tile?.status || '';
  const events = tile ? [...history.values()].filter((event) => event.job === job.id && event.tile === tile.id && event.attempt > 0) : [];
  syncMarkup('attempts', [job?.id, tile?.id, selectedAttempt, attempts, events], () => {
    const rows = attempts.map((entry, index) => {
      const row = node('div', 'attempt');
      row.dataset.selected = String(entry.attempt === selectedAttempt);
      const top = node('div', 'attempt-top');
      const label = node('strong', 'mono', `尝试 #${entry.attempt} · PID ${entry.pid}`);
      const elapsed = entry.end > 0 ? ` · ${entry.end_observed_on_restart ? '≤ ' : ''}${prettyDuration(entry.end - entry.start)}` : '';
      const status = node('span', 'status-pill', (attemptLabels[entry.status] || entry.status) + elapsed);
      status.dataset.status = attemptVisualStatus(entry);
      top.append(label, status);
      row.append(top);
      const end = entry.end ? prettyTime(entry.end) : '进行中';
      row.append(node('p', 'attempt-window mono', `尝试区间 ${prettyTime(entry.start)} → ${end}${entry.end_observed_on_restart ? '（上限）' : ''}`));
      const steps = events.filter((event) => event.attempt === entry.attempt);
      if (!steps.some((step) => step.type === 'dispatch')) {
        row.append(attemptStep(entry.start, index ? '再次派发' : '派发图块', 'dispatch'));
      }
      for (const step of steps) {
        const label = step.type === 'dispatch' ? (index ? '再次派发' : '派发图块') : eventLabels[step.type] || step.type;
        row.append(attemptStep(step.time, label, step.type));
      }
      if (entry.end && !steps.some((step) => ['worker_exit', 'commit', 'tile_failed', 'attempt_interrupted'].includes(step.type))) {
        row.append(attemptStep(entry.end, entry.end_observed_on_restart ? '重启后确认状态' : '尝试结束', 'end'));
      }
      if (entry.error) row.append(node('p', '', entry.error));
      return row;
    });
    byId('attempt-list').replaceChildren(...rows);
  });
}

function attemptStep(time, label, type) {
  const line = node('div', 'attempt-step');
  line.dataset.type = type;
  line.append(node('time', 'mono', prettyTime(time)), node('span', '', label));
  return line;
}

function renderVerification(job) {
  const complete = job?.status === 'done';
  show('verify-row', complete);
  if (!complete) return;
  const current = verifications.get(job.id);
  const control = byId('verify-result');
  control.disabled = current?.status === 'loading';
  control.textContent = control.disabled ? '校验中…' : current ? '重新校验' : '校验结果';
  byId('verify-status').dataset.status = current?.status || '';
  write('verify-status', current?.message || '与整图 OpenCV 参考结果逐像素比较');
}

async function verifyResult() {
  const job = jobForSelection();
  if (job?.status !== 'done' || verifications.get(job.id)?.status === 'loading') return;
  const session = generation;
  const stateEpoch = state?.state_epoch;
  verifications.set(job.id, { status: 'loading', message: '正在读取最终图像并逐像素比较…' });
  renderVerification(job);
  try {
    const result = await api(`/api/jobs/${encodeURIComponent(job.id)}/verify`);
    if (session !== generation || stateEpoch !== state?.state_epoch) return;
    let message;
    if (result.dimensions_match === false) {
      message = `尺寸不一致 · 参考 ${result.width} × ${result.height} px，结果 ${result.result_width} × ${result.result_height} px`;
    } else {
      const total = result.total_pixels ?? result.pixels;
      if (![total, result.different_pixels, result.max_delta].every(Number.isFinite)) throw new Error('校验返回的数据不完整。');
      message = `${result.different_pixels === 0 ? '像素一致' : '存在像素差异'} · 差异 ${integerFormat.format(result.different_pixels)} / ${integerFormat.format(total)} 像素 · 最大通道差 ${result.max_delta}`;
    }
    verifications.set(job.id, { status: result.dimensions_match !== false && result.different_pixels === 0 ? 'done' : 'failed', message });
  } catch (error) {
    if (session !== generation || stateEpoch !== state?.state_epoch) return;
    if (error.status === 401) return endSession(true);
    verifications.set(job.id, { status: 'failed', message: error.message });
  }
  if (jobForSelection()?.id === job.id) renderVerification(job);
}

function setMode(value) {
  mode = value;
  byId('image-stage').dataset.mode = mode;
  const compare = mode === 'compare';
  show('source-preview', mode !== 'tiles');
  const split = Number(byId('compare-position').value);
  show('compare-divider', compare && split > 0 && split < 100);
  show('compare-controls', compare);
  show('tile-legend', mode === 'tiles');
  byId('grid-preview').tabIndex = mode === 'tiles' ? 0 : -1;
  const original = byId('source-preview');
  show('source-error', mode !== 'tiles' && Boolean(sourceAsset?.failed));
  for (const item of all('[data-mode][aria-pressed]')) item.setAttribute('aria-pressed', String(item.dataset.mode === mode));
  const job = jobForSelection();
  if (job && mode !== 'tiles' && (!sourceAsset || sourceAsset.preview)) void loadSourceImage(job);
  if (job) renderCanvases(job);
}

function releaseAssetUrl(url) {
  if (!url) return;
  URL.revokeObjectURL(url); assetUrls.delete(url);
}

function assetUrl(blob) {
  const url = URL.createObjectURL(blob); assetUrls.add(url); return url;
}

function clearImageAssets() {
  assetGeneration += 1; assetRevision += 1; canvasSignature = null;
  for (const request of assetRequests) request.abort();
  assetRequests.clear();
  for (const url of assetUrls) URL.revokeObjectURL(url);
  assetUrls.clear(); sourceAsset = null; downloadRequest = null;
  for (const entry of tiles.values()) {
    if (entry.pendingImage && !entry.image) {
      entry.pendingImage.onload = null;
      entry.pendingImage.onerror = null;
      entry.pendingImage.removeAttribute('src');
    }
  }
  tiles.clear();
  if (canvasTimer !== null) { clearTimeout(canvasTimer); canvasTimer = null; }
  if (canvasFrame !== null) { cancelAnimationFrame(canvasFrame); canvasFrame = null; }
  byId('source-preview').removeAttribute('src');
  byId('download-result').removeAttribute('aria-busy');
}

function queueCanvasRender() {
  if (canvasTimer !== null || canvasFrame !== null) return;
  const session = generation; const epoch = assetGeneration;
  const scheduledTimer = setTimeout(() => {
    if (canvasTimer !== scheduledTimer) return;
    canvasTimer = null;
    if (session !== generation || epoch !== assetGeneration) return;
    const scheduledFrame = requestAnimationFrame(() => {
      if (canvasFrame !== scheduledFrame) return;
      canvasFrame = null;
      if (session === generation && epoch === assetGeneration) renderCanvases(jobForSelection());
    });
    canvasFrame = scheduledFrame;
  }, 24);
  canvasTimer = scheduledTimer;
}

async function authenticatedBlob(path, controller) {
  const response = await window.TileFlowSession.fetch(path, { cache: 'no-store', signal: controller.signal });
  if (!response.ok) {
    const error = new Error(response.status === 401 ? '此标签页的登录已失效，请重新选择账户。' : `图像读取失败（HTTP ${response.status}）。`);
    error.status = response.status; throw error;
  }
  return response.blob();
}

async function loadSourceImage(job, preview = false) {
  const session = generation; const epoch = assetGeneration; const jobId = String(job.id);
  const controller = new AbortController(); assetRequests.add(controller);
  const asset = { session, epoch, jobId, url: null, failed: false, preview }; sourceAsset = asset;
  const current = () => session === generation && epoch === assetGeneration && paintedJob === jobId && sourceAsset === asset;
  try {
    const blob = await authenticatedBlob(`/api/jobs/${encodeURIComponent(jobId)}/source${preview ? '?preview=1' : ''}`, controller);
    if (!current()) return;
    asset.url = assetUrl(blob);
    byId('source-preview').src = asset.url;
  } catch (error) {
    if (!current() || error.name === 'AbortError') return;
    if (error.status === 401) { endSession(true); return; }
    asset.failed = true; show('source-error', mode !== 'tiles');
  } finally { assetRequests.delete(controller); }
}

async function downloadResult(event) {
  event.preventDefault();
  const job = jobForSelection();
  if (job?.status !== 'done' || downloadRequest) return;
  const request = { session: generation, epoch: assetGeneration, jobId: String(job.id), controller: new AbortController() };
  const current = () => request.session === generation && request.epoch === assetGeneration && paintedJob === request.jobId && downloadRequest === request;
  downloadRequest = request; assetRequests.add(request.controller);
  byId('download-result').setAttribute('aria-busy', 'true');
  try {
    const blob = await authenticatedBlob(`/api/jobs/${encodeURIComponent(request.jobId)}/result`, request.controller);
    if (!current()) return;
    const url = assetUrl(blob); const link = node('a'); link.href = url;
    link.download = `${job.name.replace(/\.[^/.]+$/, '')}-${job.op}.png`;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => releaseAssetUrl(url), 1000);
  } catch (error) {
    if (!current() || error.name === 'AbortError') return;
    if (error.status === 401) endSession(true);
    else notify(error.message);
  } finally {
    assetRequests.delete(request.controller);
    if (downloadRequest === request) { downloadRequest = null; byId('download-result').removeAttribute('aria-busy'); }
  }
}

function imageForTile(job, tile) {
  const key = tile ? String(tile.id) : 'result';
  const existing = tiles.get(key);
  if (existing && (!existing.retryAfter || existing.retryAfter > Date.now())) return existing.image;
  if (existing?.url) releaseAssetUrl(existing.url);
  const jobId = String(job.id);
  const session = generation; const epoch = assetGeneration;
  const entry = { image: null, retryAfter: 0, url: null, pendingImage: null };
  const current = () => session === generation && epoch === assetGeneration && paintedJob === jobId && tiles.get(key) === entry;
  const image = new Image();
  entry.pendingImage = image;
  image.onload = () => {
    if (!current()) return;
    image.onload = image.onerror = null;
    entry.image = image;
    assetRevision += 1;
    queueCanvasRender();
  };
  image.onerror = () => {
    if (!current()) return;
    entry.retryAfter = Date.now() + 2500;
    if (entry.url) { releaseAssetUrl(entry.url); entry.url = null; }
    nextTileRetry = Math.min(nextTileRetry, entry.retryAfter);
  };
  tiles.set(key, entry);
  const controller = new AbortController(); assetRequests.add(controller);
  const path = tile ? 'tiles/' + encodeURIComponent(tile.id) : 'result';
  void authenticatedBlob(`/api/jobs/${encodeURIComponent(jobId)}/${path}?preview=1`, controller).then(blob => {
    if (!current()) return;
    entry.url = assetUrl(blob); image.src = entry.url;
  }).catch(error => {
    if (!current() || error.name === 'AbortError') return;
    if (error.status === 401) { endSession(true); return; }
    image.onerror();
  }).finally(() => assetRequests.delete(controller));
  return null;
}

const placeholder = { queued: '#151528b8', running: '#c68b38a8', failed: '#af4557a6', done: '#151528b8' };

function renderCanvases(job) {
  if (!job?.tiles?.length) return;
  const signature = JSON.stringify([job.id, mode, selectedTile, assetRevision,
    job.tiles.map((tile) => [tile.status, tile.attempts?.length])]);
  if (signature === canvasSignature && Date.now() < nextTileRetry) return;
  canvasSignature = signature;
  nextTileRetry = Infinity;
  const committed = byId('tile-preview');
  const grid = byId('grid-preview');
  const surface = committed.getContext('2d');
  const lines = grid.getContext('2d');
  const scaleX = committed.width / job.width;
  const scaleY = committed.height / job.height;
  lines.clearRect(0, 0, grid.width, grid.height);
  lines.lineWidth = Math.max(1, grid.width / 675);
  lines.strokeStyle = '#e2dbff38';
  const original = byId('source-preview');
  const hasOriginal = original.complete && original.naturalWidth > 0;
  // Open completed jobs with one preview. A live job keeps its already
  // painted tiles, including when its last few responses are still in flight.
  const whole = job.status === 'done' && (!tiles.size || tiles.has('result'));
  if (whole) {
    const image = imageForTile(job, null);
    if (image) surface.drawImage(image, 0, 0, committed.width, committed.height);
  }
  for (const tile of job.tiles) {
    const x = Math.round(tile.x * scaleX);
    const y = Math.round(tile.y * scaleY);
    const w = Math.round((tile.x + tile.w) * scaleX) - x;
    const h = Math.round((tile.y + tile.h) * scaleY) - y;
    if (mode === 'tiles') lines.strokeRect(x, y, w, h);
    if (whole) continue;
    const entry = tiles.get(String(tile.id));
    if (tile.status === 'done' && entry?.painted) continue;
    const image = tile.status === 'done' ? imageForTile(job, tile) : null;
    if (image) {
      surface.drawImage(image, x, y, w, h);
      entry.painted = true;
    } else {
      surface.clearRect(x, y, w, h);
      if (mode === 'tiles' && hasOriginal) {
        const sx = original.naturalWidth / job.width, sy = original.naturalHeight / job.height;
        surface.drawImage(original, tile.x * sx, tile.y * sy, tile.w * sx, tile.h * sy, x, y, w, h);
      }
      surface.fillStyle = mode === 'tiles' ? placeholder[tile.status] || placeholder.queued : '#161629';
      surface.fillRect(x, y, w, h);
    }
  }
  for (const { retryAfter } of tiles.values()) {
    if (retryAfter) nextTileRetry = Math.min(nextTileRetry, retryAfter);
  }
  if (mode === 'tiles') {
    for (const tile of job.tiles) {
      if (!tile.attempts?.some((attempt) => attempt.status === 'failed') || tile.w < 8 || tile.h < 8) continue;
      lines.save();
      lines.strokeStyle = '#c4afff';
      lines.lineWidth = Math.max(2, grid.width / 400);
      lines.setLineDash([6, 4]);
      lines.strokeRect(tile.x * scaleX + 3, tile.y * scaleY + 3, tile.w * scaleX - 6, tile.h * scaleY - 6);
      lines.restore();
    }
  }
  const tile = tileForSelection(job);
  if (!tile || mode !== 'tiles') return;
  const stroke = Math.max(2, grid.width / 300);
  const x = tile.x * scaleX + stroke / 2;
  const y = tile.y * scaleY + stroke / 2;
  const w = Math.max(0, tile.w * scaleX - stroke);
  const h = Math.max(0, tile.h * scaleY - stroke);
  lines.lineWidth = stroke + 2;
  lines.strokeStyle = '#19172c';
  lines.strokeRect(x, y, w, h);
  lines.lineWidth = stroke;
  lines.strokeStyle = '#e3d8ff';
  lines.strokeRect(x, y, w, h);
}

function attemptVisualStatus(attempt) {
  if (attempt.status === 'done' || attempt.status === 'committed') return 'done';
  return attempt.status === 'running' ? 'running' : 'failed';
}

function renderSystem() {
  const workers = state.workers || [];
  const { high = [], normal = [] } = state.queues || {};
  const visuals = window.TileFlowProcessVisuals;
  write('queue-policy', policyDraft && policyDraft !== state.policy
    ? '当前按「' + visuals.policies[state.policy] + '」派发。点击「应用」后，新策略从下一次派发生效。'
    : visuals.decisionText(state.policy));
  if (policyDraft === state.policy) policyDraft = null;
  if (!policyDraft) byId('scheduler-policy-select').value = state.policy;
  byId('scheduler-policy-select').disabled = applyingPolicy;
  byId('scheduler-policy-apply').disabled = applyingPolicy || !policyDraft || policyDraft === state.policy;
  write('scheduler-policy-apply', applyingPolicy ? '应用中…' : '应用');
  const highIds = new Set((state.jobs || []).filter((job) => job.priority === 'high').map((job) => job.id));
  const records = [...history.values()];
  const highArrival = records.findLast((event) => event.type === 'submitted' && highIds.has(event.job));
  const nextDispatch = highArrival && records.find((event) => event.seq > highArrival.seq && event.type === 'dispatch');
  const decision = byId('queue-decision');
  decision.textContent = nextDispatch
    ? `高优到达后首次派发：${highIds.has(nextDispatch.job) ? '高优' : '普通'} #${nextDispatch.job} · PID ${nextDispatch.pid}`
    : highArrival ? '高优已就绪，等待空闲进程' : '';
  decision.hidden = !decision.textContent;
  decision.dataset.priority = nextDispatch && highIds.has(nextDispatch.job) ? 'high' : '';
  for (const [priority, queue] of Object.entries({ high, normal })) {
    write(`queue-${priority}-count`, queue.length);
    syncMarkup(`queue-${priority}`, queue, () => {
      const items = queue.slice(0, 4).map((entry) => {
        const item = button('mono', `#${entry.job}/${entry.tile}`, () => {
          selectJob(entry.job, entry.tile);
          byId('overview').scrollIntoView();
        });
        item.title = `任务 #${entry.job} · 图块 #${entry.tile}`;
        return item;
      });
      if (queue.length > items.length) items.push(node('span', 'mono queue-more', `+${queue.length - items.length}`));
      byId(`queue-${priority}`).replaceChildren(...items);
    });
  }
  write('worker-count', `${workers.filter((worker) => worker.job > 0).length} / ${workers.length} 运行`);
  syncMarkup('workers', workers, () => {
    const rows = workers.map((worker) => {
      const row = node('div', 'worker-row');
      const info = node('div');
      const pid = Number(worker.pid);
      const occupied = worker.job !== null && worker.job !== undefined && Number(worker.job) > 0;
      row.dataset.status = occupied ? 'running' : pid > 0 ? 'idle' : 'starting';
      info.append(node('strong', 'mono', pid > 0 ? `PID ${pid}` : `槽位 ${worker.slot}`));
      info.append(node('small', '', occupied ? `任务 #${worker.job} / 块 ${worker.tile}` : pid > 0 ? '空闲' : '等待启动'));
      row.append(info);
      if (pid > 0 && occupied) {
        const action = button('worker-stop', '终止', () => openStop(worker));
        action.setAttribute('aria-label', `终止工作进程 PID ${pid}`);
        row.append(action);
      }
      return row;
    });
    byId('worker-list').replaceChildren(...(rows.length ? rows : [node('p', 'muted', '暂无工作进程')]));
  });
  syncMarkup('disk', state.disk, () => {
    const disk = state.disk;
    if (!disk) {
      byId('disk-list').replaceChildren(node('p', 'muted', '磁盘数据暂不可用。'));
      return;
    }
    const rows = [['数据块', disk.free_blocks, disk.total_blocks], ['索引节点', disk.free_inodes, disk.total_inodes]];
    byId('disk-list').replaceChildren(...rows.map(([label, free, total]) => {
      const row = node('div', 'disk-stat');
      const facts = node('div');
      facts.append(node('strong', '', label), node('span', 'mono', `可用 ${integerFormat.format(free)} / ${integerFormat.format(total)}`));
      const meter = node('progress');
      meter.max = total || 1;
      meter.value = total - free;
      meter.setAttribute('aria-label', `已用${label}`);
      row.append(facts, meter);
      return row;
    }));
  });
}

// The server includes these summaries even when a user's private job delta is empty.
function renderScheduleNotices() {
  const { high = [], stops = [] } = state.schedule_notices || {};
  const admin = state.user.role === 'admin';
  const lines = [];
  const current = high.filter(isActive);
  const highJob = current[0] || high[0];
  if (highJob) {
    const { status, time, job } = highJob;
    const label = (highJob.admin ? '管理员插入的高优任务' : '高优任务') + (job ? ' #' + job + ' ' : '');
    const phase = { queued: '等待派发', running: '正在执行', done: '已完成', failed: '执行失败' }[status];
    const policy = window.TileFlowProcessVisuals.policies[state.policy] || state.policy;
    let detail = label + phase + '。';
    if (current.length > 1) {
      const running = current.filter(n => n.status === 'running').length;
      detail = '共有 ' + current.length + ' 个高优任务，' + running + ' 个执行中，' +
        (current.length - running) + ' 个等待派发。';
    }
    const normal = state.jobs.filter(j => j.priority === 'normal' && isActive(j));
    if (normal.length) {
      const working = normal.filter(hasRunningTile).length;
      const subject = admin ? '普通任务' : '你的普通任务';
      if (working && working < normal.length)
        detail += subject + '中有 ' + working + ' 个正在处理，其余等待派发。';
      else detail += subject + (working ? '正在处理。' : '正在等待派发，已完成的图块会保留。');
    } else if (isActive(highJob)) {
      detail += '当前策略为' + policy + '。';
    }
    const tone = isActive(highJob) ? 'priority' : status;
    lines.push([tone, isActive(highJob) ? '高优调度' : '高优任务结束', detail, time]);
  }
  if (stops.length) {
    // Prefer an affected user's own interrupted tile over unrelated incidents.
    const own = stops.filter(n => n.job);
    const candidates = own.length ? own : stops;
    const stop = candidates.find(n => isActive(n) || n.status === 'stopping') || candidates[0];
    const { status, time, job, tile, pid } = stop;
    const worker = pid ? '工作进程 PID ' + pid : '一个工作进程';
    const target = job ? '任务 #' + job + ' 的图块 ' + tile + ' ' : '受影响的图块';
    const labels = {
      stopping: ['正在终止', '正在确认提交状态。'],
      queued: ['图块重新排队', '已重新入队，等待自动重试。'],
      running: ['图块重试中', '已由其他进程接手。'],
      recovered: ['重试成功', '已重新计算并提交。'],
      committed: ['图块已提交', '已在进程退出前提交，无需重试。'],
      failed: ['任务失败', '未能完成。'],
    };
    const [title, result] = labels[status];
    const action = status === 'stopping' ? '管理员请求终止' : '管理员终止了';
    const tone = status === 'failed' ? 'failed' : ['recovered', 'committed'].includes(status) ? 'done' : 'stop';
    const count = stops.length > 1 ? '（近期共 ' + stops.length + ' 次）' : '';
    lines.push([tone, title, action + worker + '。' + target + result + count, time]);
  }
  show('schedule-notices', lines.length > 0);
  syncMarkup('schedule-notices', lines, () => {
    const rows = lines.map(([tone, title, detail, time]) => {
      const row = node('div', 'schedule-notice');
      row.dataset.tone = tone;
      const stamp = node('time', '', prettyTime(time).slice(0, 8));
      stamp.dateTime = new Date(time).toISOString();
      stamp.title = '操作时间';
      row.append(node('strong', '', title), node('span', '', detail), stamp);
      return row;
    });
    byId('schedule-notices').replaceChildren(...rows);
  });
}

function renderEvents() {
  if (!byId('events-feed').closest('details').open) return;
  const events = [...history.values()].sort((a, b) => b.seq - a.seq).slice(0, 180);
  write('event-count', `最近 ${events.length} 条`);
  syncMarkup('events', events, () => {
    const rows = events.map((event) => {
      const row = node('div', 'event-row');
      const time = node('time', 'mono', prettyTime(event.time));
      const place = [];
      if (Number(event.job) > 0) place.push(`#${event.job}${event.attempt > 0 && event.tile != null ? `/${event.tile}` : ''}`);
      if (Number(event.pid) > 0) place.push(`PID ${event.pid}`);
      const detail = node('div');
      detail.append(node('strong', '', eventLabels[event.type] || event.type));
      if (event.message) detail.append(node('small', '', event.message));
      row.append(time, node('span', 'event-place mono', place.length ? place.join(' · ') : '—'), detail);
      return row;
    });
    byId('events-feed').replaceChildren(...(rows.length ? rows : [node('p', 'muted', '暂无调度事件。')]));
  });
}

function openUpload() {
  if (!state) return;
  uploadRevision += 1;
  byId('upload-form').reset();
  setFile(null);
  byId('upload-dialog').showModal();
}

function setFile(file) {
  const valid = !file || ['image/jpeg', 'image/png'].includes(file.type) || /\.(jpe?g|png)$/i.test(file.name);
  selectedFile = valid ? file : null;
  write('file-label', selectedFile?.name || '拖放 JPEG 或 PNG 图像');
  showError('upload-error', valid ? '' : '请选择 JPEG 或 PNG 图像。');
}

async function sampleFile(priority) {
  const high = priority === 'high';
  const response = await window.TileFlowSession.fetch('/demo-workbench.jpg');
  if (!response.ok) throw new Error('样例加载失败');
  // At the classroom server's 128 px tile size: 12×9 normal, 6×5 high.
  const canvas = document.createElement('canvas');
  canvas.width = high ? 768 : 1536;
  canvas.height = high ? 576 : 1152;
  const original = await createImageBitmap(await response.blob());
  try {
    canvas.getContext('2d').drawImage(original, 0, 0, canvas.width, canvas.height);
  } finally { original.close(); }
  const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  if (!jpeg) throw new Error('生成样例失败，请重试。');
  return new File([jpeg], high ? '高优样例.jpg' : '湖山样例.jpg', { type: 'image/jpeg' });
}

async function submitJob(fields, file, session) {
  const stateEpoch = state?.state_epoch;
  const previous = new Set((state?.jobs || []).map(({ id }) => String(id)));
  fields.set('image', file);
  const created = await api('/api/jobs', { method: 'POST', body: fields });
  if (session !== generation || stateEpoch !== state?.state_epoch) return false;
  pendingJob = { id: created.id ?? created.job_id ?? created.job?.id, name: file.name, previous };
  scheduleSync(0);
  return true;
}

function refreshDemoButtons() {
  const full = state?.capacity?.level === 'critical';
  byId('demo-normal').disabled = full || Boolean(demoInFlight);
  const high = byId('demo-high');
  high.disabled = full || Boolean(demoInFlight) || !(state?.queues?.normal?.length > 0);
  high.title = full ? '请先释放磁盘空间' : high.disabled && !demoInFlight ? '普通队列中有等待图块时可插入高优样例' : '';
}

async function runSample(priority) {
  if (!state || demoInFlight) return;
  const session = generation;
  const request = {};
  demoInFlight = request;
  refreshDemoButtons();
  try {
    const file = await sampleFile(priority);
    if (session !== generation) return;
    const fields = new FormData();
    fields.set('priority', priority);
    fields.set('op', priority === 'high' ? 'invert' : 'grayscale');
    if (await submitJob(fields, file, session)) notify(priority === 'high' ? '高优样例已入队' : '普通样例已入队');
  } catch (error) {
    if (session === generation) notify(error.message);
  } finally {
    if (demoInFlight === request) demoInFlight = null;
    refreshDemoButtons();
  }
}

function openStop(worker) {
  if (state?.user?.role !== 'admin') return;
  stopPid = Number(worker.pid);
  write('stop-description', `PID ${stopPid} 退出后，未提交的图块会重新入队。`);
  showError('stop-error', '');
  byId('stop-dialog').showModal();
}

function bindDialog(dialog) {
  for (const close of dialog.querySelectorAll('[data-close-dialog]')) {
    close.addEventListener('click', () => {
      if (!dialog.dataset.busy) dialog.close();
    });
  }
  dialog.addEventListener('cancel', (event) => {
    if (dialog.dataset.busy) event.preventDefault();
  });
}

const manager = byId('jobs-dialog');
const deletion = byId('delete-dialog');
const markedJobs = new Set();
let deleteBatch = null;
bindDialog(manager);
bindDialog(deletion);

function storageSize(blocks) {
  const kib = blocks * (state.capacity.block_size / 1024);
  return kib < 1024 ? kib + ' KiB' : (kib / 1024).toFixed(2) + ' MiB';
}

function refreshStorage() {
  const cap = state.capacity;
  if (!cap) return;
  const full = cap.level === 'critical';
  const text = full ? '已暂停新任务，请在任务管理中释放空间。' : '建议在任务管理中清理历史任务。';
  const alert = byId('space-alert');
  alert.dataset.level = cap.level;
  showError('space-alert', cap.level === 'normal' ? '' : '数据块已用 ' + cap.percent + '%，' + text);
  for (const open of all('[data-open-upload]')) open.disabled = full;
  if (!byId('upload-dialog').dataset.busy) byId('submit-job').disabled = full;
  if (full && byId('upload-dialog').open) showError('upload-error', text);
  if (!manager.open) return;
  const admin = state.user.role === 'admin';
  write('manager-scope', (admin ? '全部用户' : '我的任务') + ' · ' + state.jobs.length + ' 个任务');
  byId('space-summary').dataset.level = cap.level;
  write('space-used', '数据块已用 ' + cap.percent + '%');
  write('space-free', '可用 ' + storageSize(cap.free_blocks) + ' / ' + storageSize(cap.data_blocks));
  byId('space-progress').max = cap.data_blocks;
  byId('space-progress').value = cap.data_blocks - cap.free_blocks;
  write('space-rule', full ? '已暂停新任务，释放空间后自动恢复。'
    : '使用率达到 80% 时提醒，达到 95% 时暂停提交新任务。');
  const valid = new Set(state.jobs.filter(job => job.deletable).map(job => job.id));
  for (const id of markedJobs) if (!valid.has(id)) markedJobs.delete(id);
  syncMarkup('manage-list', state.jobs.map(job => [job.id, job.status, job.deletable]), () => {
    const rows = state.jobs.map(job => {
      const row = node('label', 'manage-row');
      const box = node('input');
      box.type = 'checkbox';
      box.value = String(job.id);
      box.checked = markedJobs.has(job.id);
      box.disabled = !job.deletable;
      const info = node('div');
      const heading = node('strong', '', '#' + job.id + ' · ' + job.name);
      heading.title = heading.textContent;
      const details = [admin && job.owner, statusLabels[job.status], operationLabels[job.op],
        new Date(job.submitted).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric',
          hour: '2-digit', minute: '2-digit' })].filter(Boolean);
      info.append(heading, node('small', '', details.join(' · ')));
      const size = node('span', 'manage-size');
      size.dataset.id = String(job.id);
      row.append(box, info, size);
      return row;
    });
    byId('manage-list').replaceChildren(...(rows.length ? rows : [node('p', 'muted', '暂无任务')]));
  });
  const sizes = new Map(state.jobs.map(job => [job.id, job.allocated_blocks]));
  for (const size of all('.manage-size')) {
    const blocks = sizes.get(Number(size.dataset.id));
    if (size.dataset.blocks === String(blocks)) continue;
    size.textContent = storageSize(blocks);
    size.title = blocks + ' 个数据块（含目录与索引块）';
    size.dataset.blocks = String(blocks);
  }
  updateMarked();
}

function updateMarked() {
  const count = state.jobs.filter(job => job.deletable).length;
  const allBox = byId('select-finished');
  allBox.disabled = !count;
  allBox.checked = count > 0 && count === markedJobs.size;
  allBox.indeterminate = markedJobs.size > 0 && markedJobs.size < count;
  byId('delete-selected').disabled = !markedJobs.size;
  byId('clear-finished').disabled = !state.jobs.some(job => job.status === 'done' && job.deletable);
  const blocks = state.jobs.reduce((sum, job) => sum + (markedJobs.has(job.id) ? job.allocated_blocks : 0), 0);
  write('manage-total', markedJobs.size ? '已选 ' + markedJobs.size + ' 项 · 约 ' + storageSize(blocks) : '运行中和排队中的任务受保护');
}

byId('manage-jobs').addEventListener('click', () => {
  markedJobs.clear();
  renderKeys.delete('manage-list');
  show('manage-result', false);
  manager.showModal();
  refreshStorage();
  byId('manage-list').scrollTop = 0;
});
byId('manage-list').addEventListener('change', event => {
  const id = Number(event.target.value);
  if (event.target.checked) markedJobs.add(id);
  else markedJobs.delete(id);
  show('manage-result', false);
  updateMarked();
});
byId('select-finished').addEventListener('change', event => {
  markedJobs.clear();
  for (const box of all('#manage-list input:enabled')) {
    box.checked = event.target.checked;
    if (box.checked) markedJobs.add(Number(box.value));
  }
  show('manage-result', false);
  updateMarked();
});

function confirmBatch(completedOnly) {
  // Freeze explicit IDs. A task completing while this dialog is open stays safe.
  const jobs = state.jobs.filter(job => job.deletable &&
    (completedOnly ? job.status === 'done' : markedJobs.has(job.id)));
  if (!jobs.length) return;
  deleteBatch = { epoch: state.state_epoch, ids: jobs.map(job => job.id) };
  const size = storageSize(jobs.reduce((sum, job) => sum + job.allocated_blocks, 0));
  write('delete-title', completedOnly ? '清理全部已完成任务？' : '确认删除所选任务？');
  write('delete-description', '将删除 ' + jobs.length + ' 个任务，预计释放 ' + size + '。');
  byId('delete-targets').replaceChildren(...jobs.map(job =>
    node('p', '', '#' + job.id + ' · ' + job.owner + ' · ' + job.name)));
  showError('delete-error', '');
  deletion.showModal();
}
byId('clear-finished').addEventListener('click', () => confirmBatch(true));
byId('delete-selected').addEventListener('click', () => confirmBatch(false));
byId('confirm-delete').addEventListener('click', async () => {
  if (!deleteBatch || deletion.dataset.busy) return;
  const session = generation;
  deletion.dataset.busy = 'true';
  byId('confirm-delete').disabled = true;
  try {
    const result = await api('/api/jobs/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(deleteBatch),
    });
    if (session !== generation) return;
    deletion.close();
    markedJobs.clear();
    renderKeys.delete('manage-list');
    write('manage-result', '已删除 ' + result.deleted + ' 项，释放 ' + storageSize(result.freed_blocks) +
      '（' + result.freed_blocks + ' 个数据块、' + result.freed_inodes + ' 个 inode）。');
    show('manage-result', true);
    scheduleSync(0);
  } catch (error) {
    if (session === generation) showError('delete-error', error.message);
  } finally {
    delete deletion.dataset.busy;
    byId('confirm-delete').disabled = false;
  }
});
deletion.addEventListener('close', () => { deleteBatch = null; });

const loginForm = byId('login-form');
const loginDialog = byId('login-dialog');
const loginAccounts = { alice: '用户 Alice', bob: '用户 Bob', admin: '管理员' };
let selectedLoginAccount = null;
let loginBusy = false;
let loginOptionsRevision = 0;
let quickAccounts = new Set();
let demoMode = null;
let loginOptionsRequest = null;

function setLoginBusy(value) {
  loginBusy = value;
  for (const card of all('[data-login-account]')) {
    card.disabled = value;
    card.setAttribute('aria-busy', String(value && card.dataset.loginAccount === selectedLoginAccount));
  }
  byId('forget-quick-login').disabled = value;
  for (const control of loginForm.querySelectorAll('button')) control.disabled = value;
  loginForm.elements.password.readOnly = value;
  if (value) loginDialog.dataset.busy = 'true';
  else delete loginDialog.dataset.busy;
}

function refreshLoginOptions() {
  if (loginOptionsRequest) return loginOptionsRequest;
  const revision = ++loginOptionsRevision;
  const request = (async () => {
    try {
      const options = await api('/api/login-options');
      if (revision !== loginOptionsRevision) return false;
      demoMode = options.demo_mode === true;
      quickAccounts = new Set((demoMode ? Object.keys(loginAccounts)
        : Array.isArray(options.quick_accounts) ? options.quick_accounts : [])
        .filter(username => Object.hasOwn(loginAccounts, username)));
      for (const card of all('[data-login-account]')) {
        const direct = quickAccounts.has(card.dataset.loginAccount);
        card.dataset.quick = String(direct);
        card.querySelector('[data-login-status]').textContent = direct ? '直接进入' : '输入密码';
      }
      write('login-picker-intro', demoMode ? '课程演示模式，选择账户即可进入。'
        : '选择账户并输入密码，登录当前标签页。');
      byId('forget-quick-login').textContent = '退出此标签页';
      write('login-picker-note', demoMode ? '每个标签页独立登录，可分别选择 Alice、Bob 或管理员，也支持不同设备同时访问。'
        : '各标签页独立登录，切换或退出当前标签页不会影响其他标签页。');
      if (demoMode && loginDialog.open) loginDialog.close();
      return true;
    } catch {
      if (revision !== loginOptionsRevision) return false;
      demoMode = null; quickAccounts = new Set();
      if (loginDialog.open) loginDialog.close();
      for (const card of all('[data-login-account]')) {
        card.dataset.quick = 'false';
        card.querySelector('[data-login-status]').textContent = '重试连接';
      }
      write('login-picker-intro', '暂时无法连接图像服务。');
      write('login-picker-note', '请稍后点击账户重试连接。');
      return false;
    } finally {
      if (loginOptionsRequest === request) loginOptionsRequest = null;
    }
  })();
  loginOptionsRequest = request;
  return request;
}

function openAccountVerification(username, shortcutUnavailable) {
  if (demoMode !== false) return;
  selectedLoginAccount = username;
  loginForm.elements.username.value = username;
  loginForm.elements.password.value = '';
  write('login-dialog-title', '验证' + loginAccounts[username]);
  write('login-account-label', loginAccounts[username] + ' · ' + username);
  write('login-verification-note', shortcutUnavailable
    ? '账户服务暂不可用，可尝试输入密码登录当前标签页。'
    : '密码仅用于登录当前标签页，其他标签页的账户保持独立。');
  showError('password-error', '');
  loginDialog.showModal();
  loginForm.elements.password.focus();
}

async function finishAccountLogin(payload) {
  loginOptionsRevision += 1;
  if (state) endSession(false);
  else clearImageAssets();
  window.TileFlowSession.set(payload?.session);
  generation += 1;
  window.TileFlowControl?.login();
  clearTimeout(pollTimer);
  loginForm.elements.password.value = '';
  loginDialog.close();
  await sync(generation);
  void refreshLoginOptions();
}

async function chooseAccount(username) {
  if (loginBusy || !Object.hasOwn(loginAccounts, username)) return;
  selectedLoginAccount = username;
  setLoginBusy(true);
  showError('login-error', '');
  try {
    if (!await refreshLoginOptions()) {
      showError('login-error', '暂时无法连接服务，请稍后点击账户重试。');
      return;
    }
    const payload = await api('/api/quick-login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username }),
    });
    await finishAccountLogin(payload);
  } catch (error) {
    if (demoMode === false && (error.status === 401 || error.status === 503)) openAccountVerification(username, error.status === 503);
    else showError('login-error', error.message);
  } finally { setLoginBusy(false); }
}

for (const card of all('[data-login-account]')) {
  card.addEventListener('click', () => { void chooseAccount(card.dataset.loginAccount); });
}
bindDialog(loginDialog);
loginDialog.addEventListener('close', () => {
  loginForm.elements.password.value = '';
  showError('password-error', '');
});

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (loginBusy || demoMode !== false || !Object.hasOwn(loginAccounts, selectedLoginAccount)) return;
  const credentials = { username: selectedLoginAccount, password: loginForm.elements.password.value };
  setLoginBusy(true);
  showError('password-error', '');
  try {
    const payload = await api('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
    });
    await finishAccountLogin(payload);
  } catch (error) {
    showError('password-error', error.message);
    loginForm.elements.password.value = '';
    loginForm.elements.password.focus();
  } finally {
    setLoginBusy(false);
  }
});

async function leaveCurrentAccount() {
  if (loginBusy) return;
  setLoginBusy(true);
  const logout = byId('logout'); logout.disabled = true;
  let failure = null;
  try {
    await api('/api/logout', { method: 'POST' });
  } catch (error) {
    if (error.status !== 401) failure = error;
  } finally {
    try { await window.TileFlowControl?.logout(); } catch { /* The main credential is still cleared locally. */ }
    endSession(false);
    setLoginBusy(false); logout.disabled = false;
    if (failure) showError('login-error', '已退出此标签页。暂时无法向服务器确认退出，其他标签页不受影响。');
    else write('login-picker-note', '已退出此标签页。选择账户即可再次进入。');
  }
}
byId('forget-quick-login').addEventListener('click', () => { void leaveCurrentAccount(); });
byId('logout').addEventListener('click', () => { void leaveCurrentAccount(); });

byId('scheduler-policy-select').addEventListener('change', event => {
  policyDraft = event.target.value;
  show('scheduler-policy-feedback', false);
  if (state?.user?.role === 'admin') renderSystem();
});
byId('scheduler-policy-apply').addEventListener('click', async () => {
  if (applyingPolicy || !policyDraft || state?.user?.role !== 'admin') return;
  const session = generation; const desired = policyDraft;
  applyingPolicy = true; renderSystem();
  try {
    const result = await api('/api/scheduler/policy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ policy: desired }),
    });
    if (session !== generation) return;
    policyDraft = null;
    write('scheduler-policy-feedback', `已应用 ${window.TileFlowProcessVisuals?.policies[result.policy] || result.policy}。正在计算的图块继续完成，后续派发使用新策略。`);
    show('scheduler-policy-feedback', true);
    scheduleSync(0);
  } catch (error) {
    if (session === generation) { write('scheduler-policy-feedback', error.message); show('scheduler-policy-feedback', true); }
  } finally {
    if (session === generation) { applyingPolicy = false; if (state) renderSystem(); }
  }
});

const originalPreview = byId('source-preview');
originalPreview.addEventListener('load', () => {
  if (!sourceAsset || sourceAsset.session !== generation || sourceAsset.epoch !== assetGeneration || sourceAsset.url !== originalPreview.src) return;
  sourceAsset.failed = false;
  show('source-error', false);
  assetRevision += 1;
  queueCanvasRender();
});
originalPreview.addEventListener('error', () => {
  if (!sourceAsset || sourceAsset.session !== generation || sourceAsset.epoch !== assetGeneration || sourceAsset.url !== originalPreview.src) return;
  sourceAsset.failed = true; show('source-error', mode !== 'tiles');
});
byId('download-result').addEventListener('click', downloadResult);
byId('events-feed').closest('details').addEventListener('toggle', renderEvents);
for (const control of all('[data-mode][aria-pressed]')) control.addEventListener('click', () => setMode(control.dataset.mode));
byId('compare-position').addEventListener('input', (event) => {
  byId('image-frame').style.setProperty('--split', `${event.target.value}%`);
  show('compare-divider', Number(event.target.value) > 0 && Number(event.target.value) < 100);
});
byId('tile-select').addEventListener('change', (event) => selectTile(event.target.value));
const grid = byId('grid-preview');
grid.addEventListener('click', (event) => {
  const job = jobForSelection();
  if (!job || mode !== 'tiles') return;
  const bounds = grid.getBoundingClientRect();
  const x = (event.clientX - bounds.left) * job.width / bounds.width;
  const y = (event.clientY - bounds.top) * job.height / bounds.height;
  const tile = job.tiles.find((entry) => x >= entry.x && y >= entry.y && x < entry.x + entry.w && y < entry.y + entry.h);
  if (tile) selectTile(tile.id);
});
grid.addEventListener('keydown', (event) => {
  const arrows = { ArrowLeft: ['x', 'y', -1], ArrowRight: ['x', 'y', 1], ArrowUp: ['y', 'x', -1], ArrowDown: ['y', 'x', 1] };
  const direction = arrows[event.key];
  const job = jobForSelection();
  const current = tileForSelection(job);
  if (!current || !direction || mode !== 'tiles') return;
  event.preventDefault();
  const [axis, row, sign] = direction;
  const adjacent = job.tiles.filter((tile) => tile[row] === current[row] && sign * (tile[axis] - current[axis]) > 0)
    .sort((a, b) => sign * (a[axis] - b[axis]))[0];
  if (adjacent) selectTile(adjacent.id);
});

const uploadDialog = byId('upload-dialog');
const stopDialog = byId('stop-dialog');
for (const dialog of [uploadDialog, stopDialog]) bindDialog(dialog);
for (const control of all('[data-open-upload]')) control.addEventListener('click', openUpload);
byId('demo-normal').addEventListener('click', () => runSample('normal'));
byId('follow-job').addEventListener('click', () => {
  inspectingDuring = null;
  renderWorkspace();
});
byId('verify-result').addEventListener('click', verifyResult);
byId('trace-window').addEventListener('change', () => renderTimeline(jobForSelection()));
byId('trace-arrival').addEventListener('change', () => renderTimeline(jobForSelection()));
byId('trace-export').addEventListener('click', exportTrace);
byId('demo-high').addEventListener('click', () => runSample('high'));
byId('upload-file').addEventListener('change', (event) => setFile(event.target.files[0] || null));
const dropArea = byId('drop-area');
dropArea.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (!uploadDialog.dataset.busy) dropArea.dataset.hover = 'true';
});
dropArea.addEventListener('dragleave', () => { delete dropArea.dataset.hover; });
dropArea.addEventListener('drop', (event) => {
  event.preventDefault();
  delete dropArea.dataset.hover;
  if (uploadDialog.dataset.busy) return;
  setFile(event.dataTransfer.files[0] || null);
});
byId('load-demo').addEventListener('click', async () => {
  const demo = byId('load-demo');
  const revision = uploadRevision;
  demo.disabled = true;
  try {
    const file = await sampleFile('normal');
    if (uploadDialog.open && revision === uploadRevision) setFile(file);
  } catch {
    if (uploadDialog.open && revision === uploadRevision) showError('upload-error', '样例加载失败，请选择本地图像。');
  } finally {
    demo.disabled = false;
  }
});

byId('upload-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!selectedFile) {
    showError('upload-error', '请先选择图像。');
    return;
  }
  const form = event.currentTarget;
  const submit = byId('submit-job');
  const file = selectedFile;
  const session = generation;
  submit.disabled = true;
  uploadDialog.dataset.busy = 'true';
  showError('upload-error', '');
  try {
    const fields = new FormData(form);
    if (!await submitJob(fields, file, session)) return;
    uploadDialog.close();
    notify('任务已提交');
  } catch (error) {
    if (session === generation) showError('upload-error', error.message);
  } finally {
    delete uploadDialog.dataset.busy;
    submit.disabled = state?.capacity?.level === 'critical';
  }
});

byId('stop-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!stopPid) return;
  const submit = event.currentTarget.querySelector('button[type=submit]');
  const pid = stopPid;
  const session = generation;
  const after = newestSeq;
  submit.disabled = true;
  stopDialog.dataset.busy = 'true';
  showError('stop-error', '');
  try {
    await api(`/api/workers/${pid}/stop`, { method: 'POST' });
    if (session !== generation) return;
    watchedStop = { pid, after, until: Date.now() + 15000 };
    stopDialog.close();
    notify(`已请求终止 PID ${pid}。`);
    scheduleSync(0);
  } catch (error) {
    if (session === generation) showError('stop-error', error.message);
  } finally {
    delete stopDialog.dataset.busy;
    submit.disabled = false;
  }
});

void refreshLoginOptions();
sync(generation);
document.addEventListener('visibilitychange', () => {
  if (state || window.TileFlowSession.current()) scheduleSync(document.hidden ? 2500 : 0);
});

// A refresh can fork a fresh bearer. Retire only this document's presence,
// keeping its grant usable for session restore and duplicated tabs.
window.addEventListener('pagehide', () => {
  if (!state?.online || !window.TileFlowSession.current()) return;
  void window.TileFlowSession.fetch('/api/session/leave', { method: 'POST', keepalive: true }).catch(() => {});
});
window.addEventListener('pageshow', event => {
  if (event.persisted && state) scheduleSync(0);
});

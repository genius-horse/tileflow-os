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
  policy_changed: '调度策略已切换',
};
const integerFormat = new Intl.NumberFormat('zh-CN');
const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
});

let state = null;
let selectedJob = null;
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

function connection(kind, text) {
  byId('connection').dataset.connection = kind;
  write('connection-label', text);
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
  if (state?.state_epoch) query.set('epoch', state.state_epoch);
  return '/api/state?' + query;
}

function nextSyncDelay() {
  if (document.hidden) return 2500;
  if (syncError) return 1700;
  return state?.jobs?.some(job => job.status === 'running' || job.status === 'queued') ? 650 : 1500;
}

function mergeState(previous, incoming) {
  const jobs = new Map();
  if (incoming.jobs_delta === true) for (const job of previous?.jobs || []) jobs.set(String(job.id), job);
  for (const job of incoming.jobs || []) jobs.set(String(job.id), job);
  return { ...incoming, jobs: [...jobs.values()].sort((a, b) => Number(b.id) - Number(a.id)) };
}

function clearStateCaches() {
  clearImageAssets();
  history.clear(); verifications.clear(); renderKeys.clear(); timeline = null;
  paintedJob = null; selectedTile = null; selectedAttempt = null; pendingJob = null; watchedStop = null;
  newestSeq = 0; nextTileRetry = Infinity;
  for (const id of ['tile-preview', 'grid-preview']) byId(id).width = 1;
}

let activeSync = null;

async function sync(token) {
  if (activeSync === token) return;
  activeSync = token;
  try {
    const data = await api(stateRequestPath());
    if (token !== generation) return;
    if (state && (state.user.username !== data.user.username || state.user.role !== data.user.role)) {
      endSession(false);
      scheduleSync(0);
      return;
    }
    const changedEpoch = Boolean(state && data.state_epoch !== state.state_epoch);
    const regressedSequence = Boolean(state && Number(data.last_seq) < newestSeq);
    if (changedEpoch || regressedSequence) clearStateCaches();
    if (state && data.jobs_delta === false) { history.clear(); newestSeq = 0; }
    if (data.jobs_delta === true && (!state || changedEpoch || regressedSequence)) {
      state = null;
      throw new Error('任务状态版本已改变，正在重新读取完整数据。');
    }
    syncError = false;
    connection('live', '已连接');
    state = mergeState(state, data);
    for (const event of data.events || []) history.set(event.seq, event);
    newestSeq = Math.max(newestSeq, Number(data.last_seq) || 0);
    if (history.size > 4096) {
      const sorted = [...history.keys()].sort((a, b) => a - b);
      for (const seq of sorted.slice(0, history.size - 4096)) history.delete(seq);
    }
    show('login', false);
    show('workspace', true);
    renderWorkspace();
    window.TileFlowControl?.update(state);
    window.TileFlowLab?.update(state);
  } catch (error) {
    if (token !== generation) return;
    if (error.status === 401) {
      endSession(Boolean(state));
      return;
    }
    syncError = true;
    connection('error', '连接中断 · 重试中');
    if (!state) showError('login-error', error.message);
  } finally {
    if (activeSync === token) activeSync = null;
    if (token === generation) scheduleSync(nextSyncDelay());
  }
}

function endSession(expired) {
  window.TileFlowControl?.authenticationLost();
  generation += 1;
  window.TileFlowSession.clear();
  clearImageAssets();
  clearTimeout(pollTimer);
  clearTimeout(toastTimer);
  state = null;
  policyDraft = null; applyingPolicy = false;
  show('scheduler-policy-feedback', false);
  selectedJob = null;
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
  byId('experiment-lab').open = false;
  window.TileFlowLab?.reset();
  window.TileFlowSeams.select(null);
  history.clear();
  renderKeys.clear();
  for (const id of ['upload-dialog', 'stop-dialog']) byId(id).close();
  for (const id of ['job-list', 'attempt-list', 'timeline-content', 'events-feed', 'queue-high', 'queue-normal', 'worker-list', 'disk-list']) {
    byId(id).replaceChildren();
  }
  byId('source-preview').removeAttribute('src');
  byId('download-result').removeAttribute('href');
  for (const id of ['tile-preview', 'grid-preview']) byId(id).width = 1;
  show('toast', false);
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

function selectJob(jobId, tileId = null, attemptId = null) {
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
  if (pendingJob) {
    const pending = pendingJob.id !== undefined
      ? jobs.find((job) => String(job.id) === String(pendingJob.id))
      : jobs.find((job) => job.name === pendingJob.name && !pendingJob.previous.has(String(job.id)));
    if (pending) {
      pendingJob = null;
      selectedJob = pending.id;
      selectedTile = null;
      selectedAttempt = null;
    }
  }
  if (watchedStop) {
    const exit = [...history.values()].find((event) => event.type === 'worker_exit' &&
      Number(event.pid) === watchedStop.pid && Number(event.seq) > watchedStop.after);
    if (exit && jobs.some((job) => job.id === exit.job)) {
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
    selectedJob = jobs[0]?.id ?? null;
    selectedTile = null;
  }
  const job = jobForSelection();
  if (!tileForSelection(job)) selectedTile = job?.tiles?.[0]?.id ?? null;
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
  write('job-name', job.name);
  byId('job-name').title = job.name;
  write('job-operation', operationLabels[job.op] || job.op);
  write('job-priority', job.priority === 'high' ? '高' : '普通');
  write('job-progress-label', `${job.done} / ${job.total}`);
  setStatus('job-status', job.status);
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
  if (paintedJob !== id) {
    clearImageAssets();
    paintedJob = id;
    nextTileRetry = Infinity;
    show('source-error', false);
    void loadSourceImage(job);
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
    if (entry.pendingImage) { entry.pendingImage.onload = null; entry.pendingImage.onerror = null; entry.pendingImage.removeAttribute('src'); }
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
  }, 50);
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

async function loadSourceImage(job) {
  const session = generation; const epoch = assetGeneration; const jobId = String(job.id);
  const controller = new AbortController(); assetRequests.add(controller);
  const asset = { session, epoch, jobId, url: null, failed: false }; sourceAsset = asset;
  const current = () => session === generation && epoch === assetGeneration && paintedJob === jobId && sourceAsset === asset;
  try {
    const blob = await authenticatedBlob(`/api/jobs/${encodeURIComponent(jobId)}/source`, controller);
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
  const key = String(tile.id);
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
  void authenticatedBlob(`/api/jobs/${encodeURIComponent(jobId)}/tiles/${encodeURIComponent(tile.id)}`, controller).then(blob => {
    if (!current()) return;
    entry.url = assetUrl(blob); image.src = entry.url;
  }).catch(error => {
    if (!current() || error.name === 'AbortError') return;
    if (error.status === 401) { endSession(true); return; }
    image.onerror();
  }).finally(() => assetRequests.delete(controller));
  return null;
}

const placeholder = { queued: '#151528b8', running: '#c68b38a8', failed: '#af4557a6', done: '#2a6c57' };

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
  surface.clearRect(0, 0, committed.width, committed.height);
  lines.clearRect(0, 0, grid.width, grid.height);
  lines.lineWidth = Math.max(1, grid.width / 675);
  lines.strokeStyle = '#e2dbff38';
  const original = byId('source-preview');
  const hasOriginal = original.complete && original.naturalWidth > 0;
  if (mode === 'tiles' && hasOriginal) surface.drawImage(original, 0, 0, committed.width, committed.height);
  for (const tile of job.tiles) {
    const x = Math.round(tile.x * scaleX);
    const y = Math.round(tile.y * scaleY);
    const w = Math.round((tile.x + tile.w) * scaleX) - x;
    const h = Math.round((tile.y + tile.h) * scaleY) - y;
    const image = tile.status === 'done' ? imageForTile(job, tile) : null;
    if (image) {
      surface.drawImage(image, x, y, w, h);
    } else {
      surface.fillStyle = mode === 'tiles' ? placeholder[tile.status] || placeholder.queued : '#161629';
      surface.fillRect(x, y, w, h);
    }
    if (mode === 'tiles') lines.strokeRect(x, y, w, h);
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
  const policyNames = window.TileFlowProcessVisuals?.policies || {};
  write('queue-policy', policyNames[state.policy] || state.policy);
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

function renderEvents() {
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
  const response = await window.TileFlowSession.fetch(high ? '/demo-priority.jpg' : '/demo-workbench.jpg');
  if (!response.ok) throw new Error('样例加载失败');
  return new File([await response.blob()], high ? '高优样例.jpg' : '湖山样例.jpg', { type: 'image/jpeg' });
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
  byId('demo-normal').disabled = Boolean(demoInFlight);
  const high = byId('demo-high');
  high.disabled = Boolean(demoInFlight) || !(state?.queues?.normal?.length > 0);
  high.title = high.disabled && !demoInFlight ? '普通队列中有等待图块时可插入高优样例' : '';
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
    submit.disabled = false;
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

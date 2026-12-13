'use strict';

window.TileFlowLive = (() => {
  const resources = document.getElementById('server-resources');
  const history = resources.querySelector('.resource-history');
  const gauges = resources.querySelector('.resource-gauges');
  const rows = resources.querySelector('tbody');
  const columns = Array.from(resources.querySelectorAll('th'), th => th.textContent);
  const count = new Intl.NumberFormat('zh-CN');
  function element(tag, text) {
    const item = document.createElement(tag);
    if (text != null) item.textContent = text;
    return item;
  }
  const percent = value => Number.isFinite(value) ? value.toFixed(1) + '%' : '—';
  const bytes = value => value == null ? '—' : value >= 2 ** 30
    ? (value / 2 ** 30).toFixed(2) + ' GiB' : (value / 2 ** 20).toFixed(1) + ' MiB';
  const meters = ['CPU', '内存', '主机磁盘'].map(label => {
    const gauge = element('span'), value = element('b'), progress = element('progress');
    progress.max = 100; progress.setAttribute('aria-label', label);
    gauge.append(element('span', label), value, progress);
    gauges.append(gauge);
    const line = element('div'), detail = element('small'), chart = element('div');
    line.append(element('span', label), detail, chart);
    history.append(line);
    return { value, progress, detail, chart };
  });
  const status = element('small');
  history.append(status);
  let sampleId, tableKey;
  function resetMeters() {
    resources.hidden = true; resources.open = false;
    sampleId = tableKey = undefined;
    for (const m of meters) m.chart.replaceChildren();
    rows.replaceChildren();
  }
  function monitor(state) {
    const sample = state.resources;
    if (!sample || state.user.role !== 'admin') { resetMeters(); return; }
    resources.hidden = false;
    resources.classList.remove('stale');
    if (sampleId !== sample.sample_ms) {
      sampleId = sample.sample_ms;
      const data = [sample.cpu, sample.memory, sample.disk];
      for (const [i, m] of meters.entries()) {
        const d = data[i], ratio = i === 0 ? d : d?.total ? 100 * d.used / d.total : null;
        m.progress.value = ratio ?? 0;
        m.value.textContent = percent(ratio);
        m.detail.textContent = i === 0 ? (sample.cores > 0 ? sample.cores + ' 核 · ' : '') + (ratio == null ? '采样中' : percent(ratio))
          : d ? bytes(d.used) + ' / ' + bytes(d.total) : '暂不可用';
        const bar = element('i');
        bar.title = percent(ratio); bar.style.height = (ratio ?? 0) + '%';
        if (ratio == null) bar.style.visibility = 'hidden';
        m.chart.append(bar);
        if (m.chart.childElementCount > 30) m.chart.firstChild.remove();
      }
      status.textContent = '最近 ' + meters[0].chart.childElementCount + ' 次采样 · ' + new Date(state.server_time).toLocaleTimeString('zh-CN', {hour12:false}) + ' 更新';
    }
    const key = JSON.stringify([sampleId, state.workers]);
    if (key === tableKey) return;
    tableKey = key;
    const processes = [{ pid: state.disk.main_pid }, ...state.workers];
    rows.replaceChildren(...processes.map(p => {
      const info = sample.processes.find(row => row.pid === p.pid);
      const row = element('tr');
      const action = !p.slot ? '任务调度' : p.pid <= 0 ? '等待重建' : p.job == null ? '空闲' : '#' + p.job + ' / 块 ' + p.tile;
      const faults = info?.minflt == null || info.majflt == null ? '—'
        : count.format(info.minflt) + ' / ' + count.format(info.majflt);
      const values = [p.slot ? '工作 ' + p.slot : '主进程', p.pid > 0 ? p.pid : '—',
        percent(info?.cpu), bytes(info?.rss), faults, action];
      values.forEach((value, index) => {
        const cell = element('td', value);
        cell.dataset.label = columns[index];
        row.append(cell);
      });
      return row;
    }));
  }

  // This independent watch uses a read-only grant, even on an admin tab.
  // The original admin's operation banner continues to provide detailed logs.
  const banner = document.getElementById('recovery-notice');
  const [resume, close] = banner.querySelectorAll('button');
  const labels = {crash:'主服务故障恢复', backup:'整盘备份', restore:'整盘恢复'};
  const phases = {queued:'操作已排队', crash:'正在终止图像主进程', restarting:'等待新进程启动并通过健康检查',
    recovered:'图像服务已就绪', stopping:'正在暂停图像服务', backup:'正在保存完整磁盘镜像',
    restore:'正在校验并切换镜像', starting:'正在重新启动图像服务', rollback:'正在回退到恢复前的镜像'};
  let watch = null;
  const busy = n => n && (n.status === 'queued' || n.status === 'running');
  function stop() {
    if (watch) { clearTimeout(watch.timer); watch.controller?.abort(); }
    watch = null; banner.hidden = true; resume.onclick = null;
  }
  close.onclick = () => {
    if (watch) watch.dismissed = watch.notice?.created_at;
    banner.hidden = true;
  };
  function show(w) {
    const n = w.notice;
    const detailed = w.admin && document.querySelector('.control-banner:not([hidden])');
    if (!n || w.dismissed === n.created_at || (detailed && busy(n))) {
      banner.hidden = true; return;
    }
    const waiting = busy(n), failed = n.status === 'failed';
    const title = labels[n.action] + (waiting ? '进行中' : failed ? '未完成' : '已完成');
    let detail = waiting ? (phases[n.phase] || '请等待服务恢复') + '，暂时无法提交图片。'
      : failed ? '请联系管理员查看操作记录。' : '图像服务已恢复。';
    if (w.expired && !waiting) detail += '请重新进入原账户查看任务。';
    if (!w.expired && !waiting && !failed) {
      const jobs = w.jobs.filter(j => j.recovery?.time >= n.created_at && j.recovery.time <= n.finished_at);
      const sum = field => jobs.reduce((total, j) => total + j.recovery[field], 0);
      if (jobs.length) detail += '保留 ' + sum('retained_tiles') + ' 块，需续算 ' + sum('missing_tiles') +
        ' 块（含中断 ' + sum('interrupted_attempts') + ' 块）。';
    }
    if (w.offline && waiting) detail = '通知连接中断，正在重试…';
    const heading = banner.querySelector('strong'), body = banner.querySelector('p');
    if (heading.textContent !== title) heading.textContent = title;
    if (body.textContent !== detail) body.textContent = detail;
    banner.dataset.status = n.status;
    resume.hidden = !w.expired || waiting || !w.demo;
    resume.textContent = '重新进入 ' + (w.name === 'admin' ? '管理员' : w.name === 'bob' ? 'Bob' : 'Alice');
    resume.onclick = () => w.login(w.name);
    close.hidden = waiting && !w.offline;
    banner.hidden = false;
  }
  function schedule(w, ms) {
    if (watch !== w) return;
    clearTimeout(w.timer);
    w.timer = setTimeout(() => poll(w), ms);
  }
  async function poll(w) {
    if (watch !== w || w.controller) return;
    const controller = w.controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let delay = document.hidden ? 3000 : 1400;
    try {
      const call = (url, options) => window.TileFlowSession.fetch(url, {cache:'no-store', signal:controller.signal, ...options});
      if (!w.expired && (!w.grant || w.renew < Date.now())) {
        const response = await call('/api/recovery-watch', {method:'POST'});
        if (!response.ok) { delay = 30000; return; }
        w.grant = await response.json();
        w.renew = Date.now() + 20 * 60 * 1000;
      }
      if (watch !== w || !w.grant) return;
      const response = await call('/api/control/notice', {headers:{Authorization:'Bearer ' + w.grant.token}});
      if (watch !== w) return;
      if (response.status === 401) { w.grant = null; w.notice = null; show(w); delay = 1000; return; }
      if (!response.ok) throw Error();
      const {notice} = await response.json();
      if (watch !== w) return;
      w.offline = false;
      if (notice && (busy(notice) || notice.finished_at >= w.since || notice.created_at === w.notice?.created_at))
        w.notice = notice;
      else w.notice = null;
      if (busy(w.notice)) delay = 450;
      if (w.notice && !busy(w.notice) && !w.expired &&
          w.time - Math.max(w.since, w.notice.finished_at) > 14000) w.notice = null;
      show(w);
    } catch {
      w.offline = true; delay = 3000;
      if (watch === w) show(w);
    } finally {
      clearTimeout(timeout); w.controller = null;
      if (watch === w && (!w.expired || Date.now() < w.until || (busy(w.notice) && !w.offline))) schedule(w, delay);
      else if (watch === w) stop();
    }
  }
  return {
    update(state, demo, login) {
      monitor(state);
      if (!watch || watch.name !== state.user.username || watch.expired) {
        const previous = watch?.name === state.user.username ? watch.notice : null;
        stop();
        watch = {name:state.user.username, admin:state.user.role === 'admin', since:state.server_time,
          notice:previous, login};
        schedule(watch, 0);
      }
      Object.assign(watch, {demo, jobs:state.jobs, time:state.server_time});
      if (watch.notice) show(watch);
    },
    disconnected() {
      if (!resources.hidden) {
        resources.classList.add('stale'); status.textContent = '连接中断 · 暂停采样';
      }
      if (watch && !watch.controller) schedule(watch, 0);
    },
    leave(expired) {
      resetMeters();
      if (!expired || !watch) { stop(); return; }
      watch.expired = true; watch.jobs = []; watch.until = Date.now() + 90000;
      show(watch); schedule(watch, 0);
    },
  };
})();

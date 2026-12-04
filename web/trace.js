'use strict';

function concurrentJobs(jobs, selected, now) {
  const ordered = [...jobs].sort((a, b) => a.submitted - b.submitted);
  let group = [];
  let end = 0;
  for (const job of ordered) {
    if (job.submitted > end) {
      if (group.some((member) => member.id === selected.id)) break;
      group = [];
      end = 0;
    }
    group.push(job);
    end = Math.max(end, job.finished || now);
  }
  return group;
}

function buildTrace(job, now) {
  const admin = state.user.role === 'admin';
  const jobs = admin ? (byId('trace-window').value === 'all' ? state.jobs : concurrentJobs(state.jobs, job, now)) : [job];
  const ids = new Set(jobs.map((member) => member.id));
  const events = [...history.values()].filter((event) => ids.has(event.job)).sort((a, b) => a.seq - b.seq);
  const attempts = jobs.flatMap((member) => member.tiles.flatMap((tile) => tile.attempts
    .filter((attempt) => attempt.pid > 0 && attempt.start > 0)
    .map((attempt) => ({ ...attempt, job: member.id, tile: tile.id, priority: member.priority }))));
  const highs = admin ? jobs.filter((member) => member.priority === 'high').sort((a, b) => b.submitted - a.submitted || b.id - a.id) : [];
  syncMarkup('arrival-options', highs.map((member) => member.id), () => {
    const select = byId('trace-arrival');
    const previous = select.value;
    const options = [new Option('最近一次到达', ''), ...highs.map((member) => new Option('高优任务 #' + member.id, String(member.id)))];
    select.replaceChildren(...options);
    if (highs.some((member) => String(member.id) === previous)) select.value = previous;
  });
  show('trace-arrival', highs.length > 1);
  const high = highs.find((member) => String(member.id) === byId('trace-arrival').value) || highs[0];
  const arrival = high && events.find((event) => event.job === high.id && event.type === 'submitted');
  // Only the unfiltered administrator event sequence can establish the next global dispatch.
  const first = arrival && [...history.values()].find((event) => event.seq > arrival.seq && event.type === 'dispatch');
  return { jobs, events, attempts, high, arrival, first, now };
}

function renderDecision(model) {
  const { high, arrival, first } = model;
  show('trace-decision', Boolean(high));
  if (!high) return;
  syncMarkup('trace-decision', [high.id, high.status, arrival, first, state.policy], () => {
    const line = node('div', 'decision-line');
    line.append(node('span', 'decision-symbol arrival', '◆'), node('time', 'mono', prettyTime(arrival?.time || high.submitted)),
      node('strong', '', `高优任务 #${high.id} ${arrival ? '入队' : '提交'}`));
    const rows = [line];
    if (first) {
      const dispatchedJob = state.jobs.find((member) => member.id === first.job);
      const next = node('div', 'decision-line');
      const target = button('decision-target', `${dispatchedJob?.priority === 'high' ? '高优' : '普通'} #${first.job} / 图块 #${first.tile} · PID ${first.pid}`,
        () => selectJob(first.job, first.tile, first.attempt));
      next.append(node('span', 'decision-symbol dispatch', '●'), node('time', 'mono', prettyTime(first.time)), target);
      rows.push(next);
      const queue = first.queue_before;
      const counts = queue ? `派发前，高优 ${queue.high} 块、普通 ${queue.normal} 块。` : '';
      const selectedPolicy = first.policy || state.policy;
      const policy = window.TileFlowProcessVisuals?.decisionText(selectedPolicy, first.decision) || `按 ${selectedPolicy} 策略派发。`;
      write('trace-policy', `相隔 ${prettyDuration(Math.max(0, first.time - arrival.time))}。${counts}${policy}`);
    } else {
      write('trace-policy', arrival ? '等待下一条派发事件。' : '镜像保留了提交时间，当前事件记录中缺少这次入队的顺序。');
    }
    byId('trace-decision-events').replaceChildren(...rows);
  });
}

function renderTimeline(job) {
  const admin = state.user.role === 'admin';
  show('trace-window', admin && Boolean(job));
  write('timeline-heading', admin ? '全局进程时间线' : '任务进程时间线');
  if (!job) {
    timeline = null;
    byId('timeline-content').replaceChildren();
    renderKeys.delete('timeline');
    for (const id of ['timeline-scroll', 'timeline-legend', 'trace-range', 'trace-decision']) show(id, false);
    show('timeline-empty', true);
    byId('trace-export').disabled = true;
    return;
  }
  const now = state.server_time || Date.now();
  const previousScope = timeline?.scope;
  const scope = admin ? byId('trace-window').value : 'single';
  const model = buildTrace(job, now);
  const { jobs, attempts, high, arrival, first } = model;
  renderDecision(model);
  const visible = Boolean(attempts.length);
  show('timeline-empty', !visible);
  show('timeline-scroll', visible);
  show('timeline-legend', visible);
  show('trace-recovered-key', attempts.some((attempt) => attempt.end_observed_on_restart));
  show('trace-range', visible);
  byId('trace-export').disabled = !visible && !model.events.length;
  syncMarkup('timeline', [jobs.map((member) => member.id), attempts, high?.id, arrival?.seq, first?.seq], () => {
    const grouped = new Map();
    attempts.forEach((attempt) => {
      if (!grouped.has(attempt.pid)) grouped.set(attempt.pid, []);
      grouped.get(attempt.pid).push(attempt);
    });
    const axis = node('div', 'time-axis');
    const labels = Array.from({ length: 5 }, () => node('span', 'mono'));
    const labelGroup = node('div', 'time-labels');
    labelGroup.append(...labels);
    axis.append(node('b', '', '工作进程'), labelGroup);
    const positions = [];
    const rows = [...grouped.entries()].sort((a, b) => a[0] - b[0]).map(([pid, entries]) => {
      const row = node('div', 'timeline-row');
      const track = node('div', 'timeline-track');
      for (const attempt of entries) {
        const bar = button('timeline-bar', `#${attempt.job}/${attempt.tile}`, () => selectJob(attempt.job, attempt.tile, attempt.attempt));
        bar.dataset.job = attempt.job;
        bar.dataset.tile = attempt.tile;
        bar.dataset.attempt = attempt.attempt;
        bar.dataset.priority = attempt.priority;
        bar.dataset.status = attemptVisualStatus(attempt);
        if (attempt.end_observed_on_restart) bar.dataset.recovered = 'true';
        const endLabel = attempt.end_observed_on_restart ? '重启时确认 ' + prettyTime(attempt.end) : prettyTime(attempt.end);
        bar.title = `任务 #${attempt.job} · 图块 #${attempt.tile} · 尝试 #${attempt.attempt} · PID ${pid} · ${prettyTime(attempt.start)} → ${attempt.end ? endLabel : '运行中'}`;
        bar.setAttribute('aria-label', bar.title);
        track.append(bar);
        positions.push({ attempt, bar });
      }
      row.append(node('strong', 'pid-label mono', `PID ${pid}`), track);
      return row;
    });
    const plot = node('div', 'trace-plot');
    plot.append(...rows);
    const marks = node('div', 'trace-marks');
    marks.setAttribute('aria-hidden', 'true');
    const markers = [];
    if (high) markers.push({ time: arrival?.time || high.submitted, element: node('i', 'trace-marker arrival') });
    if (first) markers.push({ time: first.time, element: node('i', 'trace-marker dispatch') });
    marks.append(...markers.map((mark) => mark.element));
    plot.append(marks);
    byId('timeline-content').replaceChildren(axis, plot);
    timeline = { labels, labelGroup, positions, markers };
  });
  timeline.model = model;
  timeline.scope = scope;
  if (!visible) return;
  let start = Infinity;
  let end = 0;
  for (const member of jobs) {
    start = Math.min(start, member.submitted);
    end = Math.max(end, member.finished || now);
  }
  // An arrival timestamp can precede the first attempt, and a commit can follow its end.
  for (const { time } of timeline.markers) { start = Math.min(start, time); end = Math.max(end, time); }
  for (const attempt of attempts) { start = Math.min(start, attempt.start); end = Math.max(end, attempt.end || attempt.start); }
  const duration = Math.max(1, end - start);
  const scroll = byId('timeline-scroll');
  const content = byId('timeline-content');
  let expanded = false;
  if (scope === 'all') {
    const completed = attempts.filter(a => a.end > a.start && !a.end_observed_on_restart)
      .map(a => a.end - a.start).sort((a, b) => a - b);
    const typical = completed[Math.floor(completed.length / 2)] || state.demo_delay_ms || 50;
    const width = Math.min(16384, Math.ceil(100 + duration * 8 / typical));
    expanded = width > Math.max(410, scroll.clientWidth);
    content.style.minWidth = expanded ? width + 'px' : '';
  } else {
    content.style.minWidth = '';
  }
  if (scope !== previousScope) {
    const focusTime = attempts.find(a => a.job === job.id && String(a.tile) === String(selectedTile))?.start || job.submitted;
    scroll.scrollLeft = expanded ? (focusTime - start) / duration * (content.scrollWidth - 100) - scroll.clientWidth / 2 : 0;
  }
  const date = new Date(start).toLocaleDateString('zh-CN');
  write('trace-range', `${date} ${prettyTime(start)} 起 · ${axisDuration(duration)} · ${jobs.length} 个任务 · ${attempts.length} 次尝试${expanded ? ' · 横向滚动查看' : ''}`);
  const divisions = expanded ? Math.ceil((content.scrollWidth - 100) / Math.max(85, (scroll.clientWidth - 100) / 4)) : 4;
  if (timeline.labels.length !== divisions + 1) {
    timeline.labels = Array.from({ length: divisions + 1 }, () => node('span', 'mono'));
    timeline.labelGroup.replaceChildren(...timeline.labels);
  }
  content.style.setProperty('--trace-tick', 100 / divisions + '%');
  timeline.labels.forEach((label, index) => {
    label.textContent = '+' + axisDuration(index * duration / divisions);
    label.style.left = 100 * index / divisions + '%';
  });
  timeline.positions.forEach(({ attempt, bar }) => {
    const finish = attempt.end || (attempt.status === 'running' ? now : attempt.start);
    bar.style.left = `${100 * (attempt.start - start) / duration}%`;
    bar.style.width = finish > attempt.start ? `${100 * (finish - attempt.start) / duration}%` : '1px';
  });
  timeline.markers.forEach((mark) => { mark.element.style.left = `clamp(0px, ${100 * (mark.time - start) / duration}%, calc(100% - 1px))`; });
  updateTimelineSelection();
}

function axisDuration(milliseconds) {
  if (milliseconds >= 86400000) return (milliseconds / 86400000).toFixed(1) + ' d';
  if (milliseconds >= 3600000) return (milliseconds / 3600000).toFixed(1) + ' h';
  if (milliseconds >= 60000) return (milliseconds / 60000).toFixed(1) + ' min';
  return prettyDuration(milliseconds);
}

function updateTimelineSelection() {
  for (const { attempt, bar } of timeline?.positions || []) {
    const selected = String(attempt.job) === String(selectedJob) && String(attempt.tile) === String(selectedTile) &&
      (selectedAttempt === null || selectedAttempt === attempt.attempt);
    bar.setAttribute('aria-current', String(selected));
  }
}

function exportTrace() {
  if (!state || !timeline?.model) return;
  const { jobs, attempts, events, now } = timeline.model;
  const traceEvents = [];
  function track(pid, name) {
    traceEvents.push({ ph: 'M', name: 'process_name', pid, tid: pid, args: { name } });
    traceEvents.push({ ph: 'M', name: 'thread_name', pid, tid: pid, args: { name } });
  }
  track(0, 'TileFlow 调度器');
  for (const pid of new Set(attempts.map((attempt) => attempt.pid))) track(pid, 'Worker PID ' + pid);
  for (const attempt of attempts) {
    const finish = attempt.end || (attempt.status === 'running' ? now : attempt.start);
    traceEvents.push({
      ph: 'X', name: `任务 #${attempt.job} / 图块 #${attempt.tile}`, cat: attempt.priority, pid: attempt.pid, tid: attempt.pid,
      ts: attempt.start * 1000, dur: Math.max(0, finish - attempt.start) * 1000,
      args: { job: attempt.job, tile: attempt.tile, attempt: attempt.attempt, status: attempt.status, priority: attempt.priority,
        end_observed_on_restart: Boolean(attempt.end_observed_on_restart), end_at_snapshot: attempt.status === 'running' },
    });
  }
  for (const event of events) {
    const pid = event.pid || 0;
    traceEvents.push({ ph: 'I', s: 't', name: eventLabels[event.type] || event.type, cat: 'scheduler', pid, tid: pid,
      ts: event.time * 1000, args: { ...event } });
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify({ traceEvents, displayTimeUnit: 'ms' })], { type: 'application/json' }));
  const download = node('a');
  download.href = url;
  download.download = `tileflow-${jobs.length === 1 ? 'job-' + jobs[0].id : 'schedule'}-${now}.json`;
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

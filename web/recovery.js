'use strict';

window.TileFlowRecovery = (() => {
  const node = (tag, cls = '', text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const box = cls => node('div', cls);
  const note = text => node('p', 'rv-note', text);
  function button(label, click, cls = '') {
    const b = node('button', 'lab-button ' + cls, label);
    b.type = 'button'; b.onclick = click;
    return b;
  }
  const active = job => ['running', 'queued'].includes(job.status);
  const jobKey = j => JSON.stringify([j.id, j.submitted, j.owner, j.name, j.op]);
  const title = j => '#' + j.id + ' · ' + j.owner + ' · ' + j.name;
  const size = bytes => bytes >= 1073741824 ? +(bytes / 1073741824).toFixed(2) + ' GiB' : Math.round(bytes / 1048576) + ' MiB';
  const seconds = ms => (ms / 1000).toFixed(2) + ' 秒';
  function usage(disk, label) {
    const used = disk.total_blocks - disk.free_blocks;
    const percent = disk.total_blocks ? 100 * used / disk.total_blocks : 0;
    const row = box('rv-usage');
    const bar = node('progress');
    bar.max = disk.total_blocks; bar.value = used; bar.setAttribute('aria-label', label);
    row.append(node('span', '', label), node('strong', '', percent.toFixed(1) + '%'), bar,
      node('small', '', used.toLocaleString() + ' / ' + disk.total_blocks.toLocaleString() + ' 个数据块'));
    return row;
  }
  function stat(label, count, color = '') {
    const item = box('rv-stat ' + color);
    item.append(node('strong', '', count), node('span', '', label));
    return item;
  }
  function steps(target, op) {
    const signature = [op.id, op.phase, op.status].join('/');
    if (target.dataset.phase === signature) return;
    target.dataset.phase = signature;
    const phases = ['queued', 'crash', 'restarting', 'recovered'];
    const failed = op.status === 'failed';
    const pos = op.status === 'succeeded' ? 4 : phases.indexOf(op.phase);
    const failedAt = phases.indexOf(op.log?.filter(r => r.phase).at(-1)?.phase);
    target.replaceChildren(...['提交', '强杀', '等待重启', '服务就绪'].map((label, i) => {
      const state = failed ? (i === Math.max(0, failedAt) ? 'bad' : i < failedAt ? 'ok' : '')
        : i < pos ? 'ok' : i === pos ? 'now' : '';
      const item = node('span', state, (state === 'ok' ? '✓ ' : state === 'bad' ? '× ' : '') + label);
      const start = i ? op.log?.find(r => r.phase === phases[i])?.time : op.created_at;
      if (start) item.append(node('small', '', '+' + seconds(Math.max(0, start - op.created_at))));
      return item;
    }));
  }

  // A rollback can reuse a numeric ID. Match it with the original submission.
  function difference(jobs, saved) {
    const previous = new Map(saved.map(j => [jobKey(j), j]));
    const result = { lost: [], returned: [], reset: [], kept: [] };
    for (const j of jobs) {
      const key = jobKey(j), old = previous.get(key);
      if (!old) result.lost.push(j);
      else if (j.done !== old.done || j.total !== old.total || (j.status !== old.status && !(active(j) && active(old)))) {
        result.reset.push({ ...j, previous: old });
      } else result.kept.push(j);
      previous.delete(key);
    }
    result.returned = [...previous.values()];
    return result;
  }
  function compare(main, snapshot, preview) {
    const element = box('rv-diff');
    const fingerprint = state => JSON.stringify([state?.state_epoch, state?.jobs.map(jobKey).sort()]);
    const initial = fingerprint(main);
    const delta = difference(main.jobs, preview.jobs);
    const counts = box('rv-stats');
    const before = main.disk.image_bytes;
    const disks = box('rv-pair');
    disks.append(usage(main.disk, '当前 · ' + size(before)), usage(preview, '快照 · ' + size(snapshot.bytes)));
    element.append(node('h3', '', '恢复前后对比 · 全部账户'), disks);
    if (before !== snapshot.bytes) element.append(node('strong', 'rv-warn',
      '磁盘容量也会从 ' + size(before) + ' 变为 ' + size(snapshot.bytes)));
    element.append(counts);
    const labels = { lost: '移除', returned: '找回', reset: '进度变化', kept: '保留' };
    const describe = j => (j.status === 'failed' ? '失败 ' : j.status === 'done' ? '完成 ' : '') + j.done + '/' + j.total;
    for (const [key, label] of Object.entries(labels)) {
      const rows = delta[key];
      counts.append(stat(label, rows.length, key));
      if (!rows.length) continue;
      const group = node('details');
      group.open = key !== 'kept';
      group.append(node('summary', '', label + ' · ' + rows.length + ' 项'));
      const list = box('rv-list');
      for (const j of rows) {
        const change = j.previous ? '　' + describe(j) + ' → ' + describe(j.previous) : '';
        list.append(node('div', '', title(j) + change));
      }
      group.append(list); element.append(group);
    }
    element.append(note('对比以打开窗口时的任务为准。运行中的图块可能继续变化，恢复后未完成任务会继续计算。'));
    return { element, current: state => initial === fingerprint(state) };
  }

  function tilePanel(signal) {
    const element = box('rv-tiles');
    const toolbar = box('rv-row');
    const choose = node('select'); choose.setAttribute('aria-label', '查看任务');
    toolbar.append(node('h3', '', '图片断点恢复'), choose);
    const empty = note('');
    const stage = box('rv-stage');
    const canvas = node('canvas');
    canvas.setAttribute('role', 'img');
    const imageNotice = note('');
    const stats = box('rv-stats'), legend = box('rv-legend');
    const views = box('rv-switch');
    const message = note('');
    let frozen = false, current = null, lastImage = '', image = null, signature = '', choices = '';
    let selected = '';
    const boundary = button('中断瞬间', () => { frozen = true; paint(); });
    const live = button('恢复进度', () => { frozen = false; paint(); });
    views.append(boundary, live);
    stage.append(canvas, imageNotice, views, stats, legend, message);
    element.append(toolbar, empty, stage);
    choose.onchange = () => { selected = choose.value; frozen = false; signature = ''; };
    const swatches = {
      retained: ['已保留', '#66edb9'], interrupted: ['中断', '#ff798b'], queued: ['等待', '#adb3ca'],
      done: ['补算完成', '#69bcff'], running: ['计算中', '#ffcf65'], failed: ['失败', '#ff798b'],
    };
    function paint() {
      if (!current || signal.aborted) return;
      const j = current, r = j.recovery, map = r?.tile_map;
      const historical = Boolean(map && frozen);
      views.hidden = !map;
      boundary.setAttribute('aria-pressed', String(historical)); live.setAttribute('aria-pressed', String(!historical));
      const scale = Math.min(1200 / j.width, 700 / j.height);
      canvas.width = Math.max(1, Math.round(j.width * scale));
      canvas.height = Math.max(1, Math.round(j.height * scale));
      const ctx = canvas.getContext('2d');
      if (image) ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      ctx.scale(canvas.width / j.width, canvas.height / j.height);
      ctx.lineWidth = 2 / scale;
      const counts = {};
      let redundant = 0;
      for (const t of j.tiles) {
        const stored = map?.[t.id] === 'R';
        const interrupted = map?.[t.id] === 'I';
        if (!historical && stored && t.attempts.some(a => a.start >= r.time)) redundant++;
        const state = stored || (!map && t.status === 'done') ? 'retained'
          : historical ? (interrupted ? 'interrupted' : 'queued')
          : interrupted && t.status === 'queued' ? 'interrupted' : t.status;
        const color = swatches[state][1];
        counts[state] = (counts[state] || 0) + 1;
        ctx.fillStyle = state === 'queued' ? '#0a0e218c' : color +
          (['interrupted', 'running'].includes(state) ? 'a8' : state === 'retained' ? '59' : '42');
        ctx.strokeStyle = color;
        ctx.fillRect(t.x, t.y, t.w, t.h);
        ctx.strokeRect(t.x, t.y, t.w, t.h);
      }
      legend.replaceChildren();
      for (const [key, [label, color]] of Object.entries(swatches)) {
        if (!counts[key]) continue;
        const badge = node('span', '', (!map && key === 'retained' ? '已完成' : label) + ' ' + counts[key]);
        badge.style.setProperty('--ink', color); legend.append(badge);
      }
      canvas.setAttribute('aria-label', title(j) + ' ' + [...legend.children].map(c => c.textContent).join(' '));
      stats.hidden = !map;
      if (map) stats.replaceChildren(stat('原有保留', r.retained_tiles, 'returned'),
        stat('当时中断', countsFromMap(map, 'I'), 'lost'),
        stat('已补算 / 需补算', (counts.done || 0) + ' / ' + r.missing_tiles, 'extra'), stat('重复派发', redundant));
      message.textContent = !map ? '实时进度 · 已完成 ' + j.done + ' / ' + j.total + ' 块'
        : new Date(r.time).toLocaleString('zh-CN', { hour12: false }) + ' · 重启时有 ' + r.missing_tiles +
          ' 块未提交，包含中断的 ' + countsFromMap(map, 'I') + ' 块。' +
          (historical ? '' : j.status === 'done' ? '图片已完成。' : j.status === 'failed' ? '任务失败。' : '正在继续处理。');
    }
    function countsFromMap(map, code) { return [...map].filter(c => c === code).length; }
    let request;
    async function load(j) {
      request?.abort();
      request = new AbortController();
      const local = request;
      image = null; imageNotice.hidden = false; imageNotice.textContent = '正在读取原图…';
      let url;
      try {
        const response = await window.TileFlowSession.fetch('/api/jobs/' + j.id + '/source?preview=1', { signal: local.signal });
        if (!response.ok) throw Error();
        const img = new Image();
        url = URL.createObjectURL(await response.blob()); img.src = url;
        await img.decode();
        if (local.signal.aborted) return;
        image = img; imageNotice.hidden = true; paint();
      } catch {
        if (!local.signal.aborted) imageNotice.textContent = '原图暂不可用，仅显示图块状态。';
      } finally { if (url) URL.revokeObjectURL(url); }
    }
    signal.addEventListener('abort', () => request?.abort());
    function update(main, crash) {
      const jobs = main.jobs.filter(j => active(j) || j.recovery?.tile_map).sort((a, b) =>
        Number(active(b)) - Number(active(a)) || (b.recovery?.time || b.submitted) - (a.recovery?.time || a.submitted));
      const next = JSON.stringify(jobs.map(jobKey));
      if (choices !== next) {
        choices = next;
        choose.replaceChildren(...jobs.map(j => new Option(title(j), jobKey(j))));
      }
      const j = jobs.find(j => jobKey(j) === selected) || jobs[0];
      empty.hidden = Boolean(j); stage.hidden = !j; choose.hidden = !j;
      if (!j) {
        empty.textContent = '先运行一张样例，处理途中再强杀主服务。这里会标出保留和补算的图块。';
        empty.classList.remove('rv-earlier');
        current = null; signature = ''; return;
      }
      if (choose.value !== jobKey(j)) choose.value = jobKey(j);
      if (j.recovery?.tile_map && !active(j) && crash?.status === 'succeeded' &&
          j.recovery.time < crash.created_at) {
        empty.hidden = false;
        empty.textContent = '这是较早的恢复记录，与最近一次强杀时间不同。';
        empty.classList.add('rv-earlier');
      }
      current = j;
      const key = jobKey(j);
      if (key !== lastImage) { lastImage = key; frozen = false; void load(j); }
      const version = JSON.stringify([key, j.recovery?.time, j.status, j.tiles.map(t => t.status)]);
      if (signature !== version) { signature = version; paint(); }
    }
    return { element, update };
  }

  function snapshotPanel(api, signal) {
    const element = box('rv-snapshots');
    const top = box('rv-row');
    const count = node('h3'), create = button('创建整盘备份', () => api.confirmAction('backup'), 'rv-primary');
    top.append(count, create);
    const feedback = note('');
    feedback.setAttribute('role', 'status');
    const help = note(''), timeline = box('rv-timeline'), present = box('rv-current');
    element.append(top, help, feedback, present, timeline);
    const entries = new Map();
    let currentKey = '', loading = false, paused = false;
    function entry(snap) {
      const row = node('article', 'rv-entry');
      const header = box('rv-row');
      const name = snap.name || '快照 ' + snap.id.slice(0, 6);
      header.append(node('strong', '', name), node('span', 'rv-note', api.date(snap.created_at)));
      const meta = note(snap.label + ' · ' + size(snap.bytes));
      const content = box('rv-content');
      const actions = box('rv-row rv-actions'), more = node('details');
      more.append(node('summary', '', '查看详情'), node('small', 'control-hash', '编号 ' + snap.id),
        node('small', 'control-hash', 'SHA-256 ' + snap.sha256));
      const item = { row, snap, more, content, preview: null, error: false };
      const restore = button('对比并恢复', () => api.confirmAction('restore', snap, item.preview));
      item.restore = restore; restore.disabled = true;
      item.remove = button('删除备份', () => api.confirmAction('delete_backup', { ...snap, name }), 'control-danger');
      actions.append(item.remove, restore);
      content.append(note('等待读取快照…'));
      row.append(header, meta, content, actions, more);
      return item;
    }
    function show(item) {
      const p = item.preview, done = p.jobs.filter(j => j.status === 'done').length;
      const thumbs = box('rv-thumbs');
      for (const j of p.jobs.filter(j => j.thumbnail)) {
        const img = node('img'); img.alt = img.title = title(j);
        img.src = 'data:image/jpeg;base64,' + j.thumbnail;
        thumbs.append(img);
      }
      const list = box('rv-list');
      for (const j of p.jobs) list.append(node('div', '', title(j) + '　' + j.done + '/' + j.total +
        (j.status === 'done' ? ' 已完成' : j.status === 'failed' ? ' 失败' : ' 待续算')));
      item.more.append(list);
      const summary = box('rv-summary');
      summary.append(node('strong', '', p.jobs.length + ' 个任务'), note(done + ' 已完成 · ' + (p.jobs.length - done) + ' 未完成'));
      const strip = box('rv-row');
      strip.append(summary, thumbs);
      item.content.replaceChildren(strip, usage(p, '数据块占用'));
    }
    async function fill() {
      if (loading || paused || signal.aborted) return;
      loading = true;
      try {
        for (const item of entries.values()) {
          if (item.preview || item.error) continue;
          if (paused || signal.aborted) break;
          item.content.replaceChildren(note('正在校验并读取快照…'));
          try {
            const preview = await api.read(item.snap.id, signal);
            if (signal.aborted) return;
            if (!Array.isArray(preview.jobs) || !preview.total_blocks) throw Error('快照信息不完整');
            item.preview = preview;
            show(item);
          } catch (e) {
            if (signal.aborted) return;
            item.error = true;
            item.content.replaceChildren(note('预览不可用 · ' + e.message), button('重试读取', () => {
              item.error = false; void fill();
            }));
          }
          item.restore.disabled = !item.preview || api.unavailable('restore') || paused;
        }
      } finally { loading = false; }
    }
    let atLimit = false;
    function update(data, main, ready, visible) {
      const n = data.snapshots.length;
      atLimit = n >= data.snapshot_limit;
      paused = !visible || !ready || Boolean(data.active_operation);
      count.textContent = '整盘快照 · ' + n + ' / ' + data.snapshot_limit;
      create.disabled = atLimit || api.unavailable('backup');
      help.textContent = atLimit ? '快照已满。请先删除一份不再需要的备份，留出自动回退所需的位置。'
        : '选择快照可先查看任务变化。恢复前会自动备份当前状态，占用一个位置。';
      const key = [main.jobs.length, main.disk.free_blocks, main.disk.image_bytes].join('/');
      if (key !== currentKey) {
        currentKey = key;
        present.replaceChildren(node('strong', '', '当前系统 · ' + main.jobs.length + ' 个任务'),
          usage(main.disk, size(main.disk.image_bytes)));
      }
      if (!visible) return;
      const recent = data.active_operation || data.recent_operations[0];
      feedback.hidden = recent?.action !== 'delete_backup' ||
        (recent.status === 'succeeded' && main.server_time - recent.finished_at > 12000);
      if (!feedback.hidden) {
        feedback.classList.toggle('control-error', recent.status === 'failed');
        const text = recent.status === 'succeeded' ? '已删除备份 ' + recent.result.backup_id.slice(0, 6) + '，当前任务未改变。'
          : recent.error || '正在删除备份…';
        if (feedback.textContent !== text) feedback.textContent = text;
      }
      for (const [id, item] of entries) {
        if (!data.snapshots.some(s => s.id === id)) { item.row.remove(); entries.delete(id); }
      }
      data.snapshots.forEach((s, i) => {
        if (!entries.has(s.id)) {
          const item = entry(s);
          entries.set(s.id, item);
          timeline.insertBefore(item.row, timeline.children[i] || null);
        }
        const item = entries.get(s.id);
        item.remove.disabled = api.unavailable('delete_backup');
        item.restore.textContent = atLimit ? '查看差异' : '对比并恢复';
        item.restore.disabled = !item.preview || api.unavailable('restore');
      });
      if (n) void fill();
      else if (ready) help.textContent = '还没有快照。点击「创建整盘备份」保存当前所有账户的任务。';
    }
    return { element, update };
  }

  function mount(api) {
    const lifecycle = new AbortController();
    const view = box('control-live-view rv');
    const nav = box('rv-switch');
    const fault = button('故障恢复', () => select('crash'));
    const saves = button('系统快照', () => select('backup'));
    nav.append(fault, saves);
    const error = box('rv-row'), warning = note('');
    error.append(warning, button('重新连接', api.reconnect));
    const crash = box('rv-crash');
    const structure = box('rv-structure');
    const head = box('rv-row');
    const trigger = button('强杀主服务并恢复', () => api.confirmAction('crash'), 'control-danger');
    head.append(node('h3', '', '进程状态'), trigger);
    const tree = box('rv-tree'), history = box('rv-history'), phase = box('rv-steps'), metrics = box('rv-metrics');
    history.append(metrics, phase);
    const modes = box('rv-switch');
    let moment = 'live';
    const buttons = [['live', '实时'], ['before', '强杀前'], ['after', '重启后']].map(([key, label]) => {
      const b = button(label, () => { moment = key; render(...args); });
      b.value = key; return b;
    });
    modes.append(...buttons);
    structure.append(head, tree, modes, history);
    const tiles = tilePanel(lifecycle.signal);
    const backups = snapshotPanel(api, lifecycle.signal);
    crash.append(structure, tiles.element);
    const record = node('details', 'rv-record'), detail = box('');
    record.append(node('summary', '', '查看最近操作日志'), detail);
    view.append(nav, error, crash, backups.element, record);
    let args, rendered = '', treeKey = '', opKey = '';
    function select(mode) { api.settings.mode = mode; if (args) render(...args); }
    function render(data, main, ready, message, loading) {
      if (lifecycle.signal.aborted || !main?.disk) return;
      args = [data, main, ready, message, loading];
      const showing = api.settings.mode === 'crash';
      crash.hidden = !showing; backups.element.hidden = showing;
      fault.setAttribute('aria-pressed', String(showing)); saves.setAttribute('aria-pressed', String(!showing));
      error.hidden = ready && !message;
      warning.textContent = message || (loading ? '正在连接控制服务…' : '等待控制服务连接…');
      trigger.disabled = api.unavailable('crash') || !data.service.active;
      backups.update(data, main, ready, !showing);
      const op = [data.active_operation, ...data.recent_operations].find(op => op &&
        (showing ? op.action === 'crash' : ['backup', 'restore', 'delete_backup'].includes(op.action)));
      const key = [showing, op?.id, op?.phase, op?.status, op?.finished_at].join('/');
      if (opKey !== key) {
        opKey = key; record.hidden = !op;
        detail.replaceChildren(api.operationView(op));
        if (op?.status === 'failed') record.open = true;
      }
      if (!showing) return;
      const inflight = data.active_operation?.action === 'crash';
      const result = op?.result;
      modes.hidden = !result?.before_workers?.length || !result?.after_workers?.length;
      if (modes.hidden) moment = 'live';
      for (const b of buttons) b.setAttribute('aria-pressed', String(moment === b.value));
      const past = moment !== 'live';
      const uncertain = inflight && op.phase === 'restarting';
      const connected = !uncertain && (!ready || (data.service.active && data.service.pid === main.disk.main_pid));
      const pid = past ? result[moment + '_pid'] : main.disk.main_pid;
      const workers = past ? result[moment + '_workers'].map(pid => ({ pid })) : main.workers;
      const treeVersion = JSON.stringify([moment, pid, workers, connected, uncertain, ready, data.service.pid]);
      if (treeKey !== treeVersion) {
        treeKey = treeVersion;
        const parent = box('rv-parent');
        const caption = moment === 'before' ? '强杀前的主进程' : '重启后的主进程';
        parent.append(node('strong', '', past ? caption : uncertain ? '等待重启' : connected ? '主服务运行中' : '主服务离线'),
          node('span', '', connected ? 'PID ' + pid : '上次 PID ' + pid));
        const children = box('rv-workers');
        children.style.setProperty('--slots', Math.min(workers.length, 4));
        for (const worker of workers) {
          const on = (past || connected) && worker.pid > 0;
          const item = box('rv-worker ' + (!on ? 'off' : worker.job ? 'working' : ''));
          item.append(node('b', '', past ? '工作进程' : '进程 ' + worker.slot),
            node('span', '', on ? 'PID ' + worker.pid : '—'),
            node('small', '', past ? (moment === 'before' ? '重启前' : '重启后') : !on ? '待连接' : worker.job ? '#' + worker.job + ' · 块 ' + worker.tile : '空闲'));
          children.append(item);
        }
        tree.classList.toggle('offline', !past && !connected);
        tree.replaceChildren(parent, children);
      }
      if (rendered !== key) {
        rendered = key;
        phase.hidden = !op;
        if (op) steps(phase, op);
        metrics.replaceChildren();
        if (result?.after_pid) {
          metrics.append(node('strong', '', '上次恢复 · ' + seconds(op.finished_at - op.created_at)),
            note('主进程 PID ' + result.before_pid + ' → ' + result.after_pid + '　' + api.date(op.finished_at)));
        } else metrics.append(note(op?.error || op?.message || '强杀会中断所有用户的连接。自动重启后，请重新选择管理员。'));
      }
      tiles.update(main, op);
    }
    return { view, render, dispose() { lifecycle.abort(); } };
  }
  return { mount, compare, steps };
})();

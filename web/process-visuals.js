'use strict';

window.TileFlowProcessVisuals = (() => {
  const players = new Set();
  const policies = { priority: '优先级', fifo: '全局 FIFO', sjf: 'SJF 最短作业', srtf: 'SRTF 最短剩余', rr: 'RR 轮转', mlfq: 'MLFQ 多级反馈' };
  const policyDescriptions = {
    priority: '优先领取高优图块，同优先级按入队顺序。', fifo: '跨优先级按图块入队顺序派发。',
    sjf: '选择估算总工作量最小的就绪作业，持续派发选中作业。',
    srtf: '每个进程空闲时，重新选择估算剩余工作量最小的作业。',
    rr: '按作业轮转，每次轮到一个作业派发 1 个图块。',
    mlfq: '三级反馈队列，L0/L1/L2 的图块配额为 1/2/4；用完配额降级或同级轮转，长时间就绪等待会触发全局提升。',
  };
  function decisionText(policy, decision) {
    const rule = decision?.rule || policy;
    let value = policyDescriptions[rule] || '按服务器记录的当前规则派发。';
    if (decision && ['sjf', 'srtf'].includes(rule)) value += ` 本次记录：总工作量 ${Number(decision.total_work).toLocaleString('zh-CN')}，剩余工作量 ${Number(decision.remaining_work).toLocaleString('zh-CN')}（估算单位，非毫秒）。`;
    if (decision && rule === 'mlfq') value += ` 本次层级 L${decision.level}，层配额 ${decision.quantum} 块，提升轮次 ${decision.boost_epoch}。`;
    return value;
  }
  function policyGuide() {
    const details = el('details', undefined, 'pv-policy-guide'); details.append(el('summary', '六种策略如何决定下一块？'));
    details.append(note('这些策略在图块边界选择后续派发。已经开始的 OpenCV 运算继续完成，不会中断当前图块或替代 Linux 的 CPU 调度。'));
    for (const [id, label] of Object.entries(policies)) details.append(el('p', label + '：' + policyDescriptions[id]));
    details.append(note('SJF/SRTF 使用像素数 × 操作权重估算工作量（模糊权重 25，灰度/反色为 1），不是运行毫秒数。某个就绪作业等待满 16 次其他派发时，会触发 MLFQ 全局提升。'));
    return details;
  }
  const actions = { submitted: '任务提交', dispatch: '派发图块', commit: '图块提交',
    worker_spawn: '进程启动', worker_exit: '进程退出', requeue: '图块重新入队', job_done: '任务完成' };
  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function text(node, value) { if (node.textContent !== String(value)) node.textContent = String(value); }
  function button(label, click) { const b = el('button', label, 'lab-button'); b.type = 'button'; b.addEventListener('click', click); return b; }
  function note(value) { return el('p', value, 'lab-note'); }
  function section(title) { const node = el('section', undefined, 'lab-section pv-section'); node.append(el('h3', title)); return node; }
  function choice(label, values, selected, change) {
    const wrap = el('label', label, 'pv-select');
    const select = el('select'); select.setAttribute('aria-label', label);
    for (const [value, name] of values) { const option = el('option', name); option.value = String(value); select.append(option); }
    select.value = String(selected); select.addEventListener('change', () => change(select.value)); wrap.append(select);
    return { element: wrap, select };
  }
  function metric(label) { const wrap = el('div', undefined, 'pv-metric'); const value = el('strong', '—'); wrap.append(el('span', label), value); return { element: wrap, value }; }
  function empty(value) { return note(value); }
  function clock(value) { return Number.isFinite(Number(value)) ? new Date(Number(value)).toLocaleTimeString('zh-CN', { hour12: false }) : '—'; }

  function player(total, model, render, times = null) {
    let timer = null, disposed = false, baseWall = 0, baseTime = 0;
    model.index = Math.max(0, Math.min(total, Number(model.index) || 0));
    model.speed = [0.5, 1, 2, 4].includes(Number(model.speed)) ? Number(model.speed) : 1;
    model.playing = false;
    const root = el('div', undefined, 'pv-player');
    const controls = el('div', undefined, 'pv-player-buttons');
    const play = button('播放', toggle);
    const previous = button('上一步', () => seek(model.index - 1));
    const next = button('下一步', () => seek(model.index + 1));
    const replay = button('重播', () => { seek(0); start(); });
    const speed = choice('回放速度', [[0.5, '0.5×'], [1, '1×'], [2, '2×'], [4, '4×']], model.speed, value => {
      model.speed = Number(value);
      if (model.playing) { pause(); start(); }
    });
    controls.append(previous, play, next, replay, speed.element);
    const progress = el('input'); progress.type = 'range'; progress.min = '0'; progress.max = String(total); progress.step = '1';
    progress.setAttribute('aria-label', '回放步骤'); progress.addEventListener('input', () => seek(Number(progress.value)));
    const label = el('span', '', 'pv-player-step');
    const progressRow = el('div', undefined, 'pv-player-progress'); progressRow.append(progress, label);
    root.append(controls, progressRow);
    function draw() {
      text(play, model.playing ? '暂停' : '播放'); play.setAttribute('aria-pressed', String(model.playing));
      previous.disabled = model.index <= 0; next.disabled = model.index >= total;
      play.disabled = replay.disabled = total === 0;
      progress.value = String(model.index); text(label, `${model.index} / ${total} 步`);
      render(model.index);
    }
    function pause() { clearTimeout(timer); timer = null; model.playing = false; text(play, '播放'); play.setAttribute('aria-pressed', 'false'); }
    function seek(value) { pause(); model.index = Math.max(0, Math.min(total, value)); draw(); }
    function tick() {
      if (disposed || !model.playing) return;
      if (times) {
        const target = baseTime + (Date.now() - baseWall) * model.speed;
        let end = model.index;
        while (end < total && times[end] <= target) end += 1;
        model.index = end;
      } else model.index = Math.min(total, model.index + 1);
      if (model.index >= total) pause();
      draw();
      if (model.playing) timer = setTimeout(tick, times ? 60 : (model.interval_ms || 500) / model.speed);
    }
    function start() {
      if (disposed || !total) return;
      if (model.index >= total) model.index = 0;
      model.playing = true; baseWall = Date.now(); baseTime = model.index ? times?.[model.index - 1] || 0 : 0;
      draw(); timer = setTimeout(tick, times ? 60 : (model.interval_ms || 500) / model.speed);
    }
    function toggle() { if (model.playing) { pause(); draw(); } else start(); }
    const handle = { element: root, seek, pause, play: start, draw, dispose() { disposed = true; pause(); players.delete(handle); } };
    players.add(handle);
    root.tabIndex = 0; root.setAttribute('role', 'group'); root.setAttribute('aria-label', '过程回放控制，可用左右方向键逐步查看');
    root.addEventListener('keydown', event => {
      if (['BUTTON', 'SELECT', 'INPUT'].includes(event.target.tagName)) return;
      if (event.key === 'ArrowLeft') { event.preventDefault(); seek(model.index - 1); }
      if (event.key === 'ArrowRight') { event.preventDefault(); seek(model.index + 1); }
      if (event.key === 'Home') { event.preventDefault(); seek(0); }
      if (event.key === 'End') { event.preventDefault(); seek(total); }
      if (event.code === 'Space') { event.preventDefault(); toggle(); }
    });
    return handle;
  }

  function cache(result, model = {}, options = {}) {
    const root = section('② 看缓存怎么变');
    root.className += ' cache-replay';
    if (result.title) root.append(el('p', result.title, 'cache-scene'));
    const trials = result.trials || [];
    if (!trials.some(trial => Array.isArray(trial.steps))) {
      root.append(empty('这份旧记录仅包含汇总。重新运行容量对比后，可查看每次命中、未命中与淘汰。'));
      return { element: root, dispose() {} };
    }
    const recommended = Number(result.default_capacity ?? (result.scenario ? 8 : 2));
    model.capacity = trials.some(trial => trial.capacity === Number(model.capacity)) ? Number(model.capacity)
      : trials.some(trial => trial.capacity === recommended) ? recommended : trials[0]?.capacity || 0;
    root.append(el('p', '选择要看的缓存大小', 'cache-capacity-label'));
    const capacities = el('div', undefined, 'cache-capacity-picker');
    capacities.setAttribute('role', 'group'); capacities.setAttribute('aria-label', '回放缓存容量');
    const capacityButtons = trials.map(trial => {
      const item = button(trial.capacity ? `${trial.capacity} 格` : '不缓存', () => {
        if (model.capacity === trial.capacity) return;
        model.capacity = trial.capacity; model.index = 0; mountTrial();
        if (typeof options.onCapacityChange === 'function') options.onCapacityChange(model.capacity);
      });
      item.className += ' cache-capacity-button'; item.setAttribute('aria-label', `回放缓存容量 ${trial.capacity} 块`);
      capacities.append(item); return { item, value: trial.capacity };
    });
    root.append(capacities);
    const stage = el('div', undefined, 'cache-stage'); root.append(stage);
    let playback = null;
    function mountTrial() {
      playback?.dispose(); stage.replaceChildren();
      const trial = trials.find(item => item.capacity === model.capacity) || trials[0];
      const steps = trial.steps || [];
      capacityButtons.forEach(({ item, value }) => item.setAttribute('aria-pressed', String(value === trial.capacity)));
      const current = el('div', undefined, 'cache-current');
      const request = el('strong', '—', 'cache-request');
      const explanation = el('p', '', 'cache-explanation'); explanation.setAttribute('role', 'status');
      const currentText = el('div', undefined, 'cache-current-text'); currentText.append(el('span', '当前读取', 'cache-eyebrow'), explanation);
      current.append(request, currentText);
      const cacheHeading = el('div', undefined, 'cache-order'); cacheHeading.append(el('strong', '读取后的缓存'), el('span', '刚用过 → 最久没用'));
      const slots = el('div', undefined, 'cache-slots'); slots.setAttribute('aria-label', '读取后的缓存，按刚用过到最久没用排列');
      const slotNodes = Array.from({ length: trial.capacity }, () => {
        const slot = el('div', '空', 'cache-slot'); slots.append(slot); return slot;
      });
      if (!trial.capacity) slots.append(el('p', '不保留缓存，每次都读磁盘。', 'cache-no-storage'));
      const totals = el('div', undefined, 'cache-counts');
      function count(label, kind) {
        const item = el('div', undefined, 'cache-count'); item.dataset.kind = kind;
        const value = el('strong', '0'); item.append(value, el('span', label)); totals.append(item); return value;
      }
      const hits = count('直接从缓存找到', 'hit'); const misses = count('需要读取磁盘', 'miss');
      const progress = el('p', '', 'cache-progress');
      stage.append(current, cacheHeading, slots, totals, progress);

      const details = el('details', undefined, 'cache-details'); details.append(el('summary', '查看完整访问序列和技术细节'));
      const technical = el('div', undefined, 'cache-technical');
      const physical = el('p', '', 'cache-physical'); const before = el('p'); const after = el('p'); const statistics = el('p');
      technical.append(physical, before, after, statistics,
        el('p', 'LRU 会先替换最久没用的块。这里按刚用过到最久没用排列（MRU → LRU），从左到右、逐行阅读；命中后也会把该块移到最前面。'),
        el('p', `每块 ${result.block_bytes || 4096} 字节。每种容量都从空缓存开始，使用同一访问序列。`));
      const sequence = el('div', undefined, 'cache-full-sequence'); sequence.setAttribute('aria-label', '完整访问序列，点击定位回放');
      const chips = (result.trace || steps.map(step => step.request)).map((value, index) => {
        const chip = button(`块 ${value}`, () => playback.seek(index + 1));
        chip.title = `第 ${index + 1} 次访问块 ${value}`; sequence.append(chip); return chip;
      });
      technical.append(el('h4', '完整访问序列 · 点击定位'), sequence);
      if (Array.isArray(result.logical_blocks)) {
        const mapping = el('div', undefined, 'cache-mapping'); mapping.append(el('h4', '编号与实际存储位置'));
        for (const block of result.logical_blocks) mapping.append(el('p', `块 ${block.id} → ${block.path} · 物理数据块 ${block.physical_block}`));
        technical.append(mapping);
      }
      details.append(technical);
      playback = player(steps.length, model, index => {
        const step = index ? steps[index - 1] : null;
        chips.forEach((chip, i) => {
          chip.dataset.current = String(i === index - 1);
          chip.setAttribute('aria-pressed', String(i === index - 1));
        });
        text(request, step ? `块 ${step.request}` : '—');
        if (!step) {
          text(explanation, '缓存还是空的。点击播放，看看每次读取后会留下什么。');
          current.dataset.outcome = 'initial'; text(physical, '尚未读取。');
        } else {
          text(explanation, step.hit ? `缓存里就有块 ${step.request}，直接取用，再移到“刚用过”的一端。`
            : trial.capacity === 0 ? `容量为 0，需要从磁盘读取块 ${step.request}，读取后不保留。`
              : step.evicted !== null && step.evicted !== undefined
                ? `缓存里没有块 ${step.request}，要读磁盘；缓存已满，换掉最久没用的块 ${step.evicted}。`
                : `缓存里没有块 ${step.request}，读磁盘后放进空位。`);
          current.dataset.outcome = step.hit ? 'hit' : 'miss';
          text(physical, `第 ${step.index} 次真实读取：块 ${step.request} → 物理数据块 ${step.physical_block}`);
        }
        slotNodes.forEach((slot, position) => {
          const value = step?.after?.[position];
          text(slot, value === undefined ? '空' : `块 ${value}`);
          slot.dataset.empty = String(value === undefined); slot.dataset.requested = String(value !== undefined && value === step?.request);
          slot.setAttribute('aria-label', `位置 ${position + 1}，${value === undefined ? '空' : '块 ' + value}`);
        });
        text(hits, step?.hits || 0); text(misses, step?.misses || 0);
        text(progress, '以上次数统计到当前回放步骤');
        const describe = values => values.length ? values.map(value => `块 ${value}`).join(' → ') : '空';
        text(before, `读取前：${describe(step?.before || [])}`); text(after, `读取后：${describe(step?.after || [])}`);
        const reads = Number(step?.hits || 0) + Number(step?.misses || 0);
        const rate = reads ? (100 * Number(step.hits) / reads).toFixed(1) + '%' : '—';
        const evicted = step?.evicted === null || step?.evicted === undefined ? '无' : `块 ${step.evicted}`;
        const evictions = steps.slice(0, index).filter(item => item.evicted !== null && item.evicted !== undefined).length;
        text(statistics, `本次替换：${evicted} · 累计替换 ${evictions} 次 · 截至当前命中率 ${rate}`);
      });
      stage.append(playback.element, el('p', '这是已完成实验的真实读取记录回放，播放不会重新读取磁盘。', 'cache-replay-note'), details); playback.draw();
      if (model.autoplay) { model.autoplay = false; playback.play(); }
    }
    mountTrial();
    return { element: root, dispose() { playback?.dispose(); } };
  }

  function liveScheduling() {
    const root = section('运行进度'); root.className += ' schedule-live';
    const unavailable = el('p', '尚未开始。开始一次对比后，这里会显示任务和工作进程的实际处理情况。', 'schedule-caption');
    const stage = el('div', undefined, 'schedule-live-stage'); stage.hidden = true;
    const heading = el('div', undefined, 'schedule-live-heading');
    const headline = el('strong', '', 'schedule-policy'); const phase = el('span', '', 'schedule-phase'); heading.append(headline, phase);
    const total = el('progress'); total.max = 100; total.value = 0; total.setAttribute('aria-label', '调度对比整体进度');
    const amount = el('p', '', 'schedule-caption');
    const jobs = el('div', undefined, 'schedule-jobs');
    const jobCards = ['普通大任务', '普通小任务', '高优任务'].map((label, index) => {
      const card = el('article', undefined, 'schedule-job'); card.dataset.priority = index === 2 ? 'high' : 'normal';
      const name = el('strong', label); const ratio = el('span', '等待开始'); const bar = el('progress'); bar.max = 1; bar.value = 0;
      card.append(name, ratio, bar); jobs.append(card); return { card, name, ratio, bar, label };
    });
    const workerHeading = el('h4', '四个工作进程', 'schedule-worker-heading');
    const workers = el('div', undefined, 'schedule-workers');
    const workerCards = Array.from({ length: 4 }, (_, i) => {
      const card = el('article', undefined, 'schedule-worker'); const name = el('strong', `工作进程 ${i + 1}`);
      const assignment = el('span', '等待开始'); const tile = el('small', ''); card.append(name, assignment, tile); workers.append(card);
      return { card, assignment, tile };
    });
    const details = el('details', undefined, 'schedule-details'); const summary = el('summary', '查看队列、进程与派发记录'); details.append(summary);
    const snapshot = el('p', '', 'schedule-caption'); const updated = el('p', '', 'schedule-caption');
    const pidList = el('div', undefined, 'schedule-pid-list');
    const pidRows = workerCards.map((_, index) => { const row = el('p', `工作进程 ${index + 1}：暂无记录`); pidList.append(row); return row; });
    const queues = el('div', undefined, 'schedule-queues'); const lanes = {};
    for (const [priority, label] of [['high', '高优任务的待处理图块'], ['normal', '普通任务的待处理图块']]) {
      const row = el('div', undefined, 'schedule-queue'); row.dataset.priority = priority;
      const title = el('strong', label); const count = el('span', '—'); const items = el('div', undefined, 'schedule-queue-items');
      const queueHeading = el('div', undefined, 'schedule-queue-heading'); queueHeading.append(title, count); row.append(queueHeading, items); queues.append(row);
      lanes[priority] = { count, items, signature: '' };
    }
    const decision = el('p', '', 'schedule-decision'); const events = el('ol', undefined, 'schedule-events');
    details.append(snapshot, pidList, queues, decision, el('h4', '最近实际派发'), events, updated);
    stage.append(heading, total, amount, jobs, workerHeading, workers, details); root.append(unavailable, stage);
    let eventSignature = '';
    const countOf = job => Number(job?.total ?? job?.total_tiles) || 0;
    return { element: root, dispose() {}, update(progress, operation) {
      const status = operation?.status;
      if (!progress || ![1, 2].includes(progress.schema_version)) {
        unavailable.hidden = false; stage.hidden = true;
        text(unavailable, status === 'failed' ? '本次对比未完成，暂无过程记录。可查看操作提示后重新开始。'
          : status === 'succeeded' ? '这次对比已结束，但没有保存过程记录。可查看下方结果。'
            : ['queued', 'running'].includes(status) ? '正在准备实验，尚未收到任务处理记录。'
              : '尚未开始。开始一次对比后，这里会显示任务和工作进程的实际处理情况。');
        return;
      }
      unavailable.hidden = true; stage.hidden = false;
      const failed = status === 'failed';
      const ended = failed || status === 'succeeded' || (status !== 'queued' && progress.stage === 'finished');
      const isRunning = !ended && status !== 'queued' && progress.stage === 'running';
      const phases = { preparing: '准备中', starting: '启动中', running: '正在执行', between_runs: '切换下一次对比', finished: '已结束' };
      const runs = Number(progress.runs_total) || 0; const completed = Number(progress.completed_runs) || 0;
      const tiles = Number(progress.completed_tiles) || 0; const tilesTotal = Number(progress.total_tiles) || 0;
      const fraction = status !== 'queued' && progress.stage === 'running' && tilesTotal ? Math.min(1, tiles / tilesTotal) : 0;
      const percentage = status === 'queued' ? 0 : !failed && (status === 'succeeded' || progress.stage === 'finished') ? 100
        : runs ? Math.min(100, (completed + fraction) * 100 / runs) : 0;
      text(headline, failed ? '本次对比未完成' : ended ? '对比已完成'
        : `${policies[progress.policy] || '等待策略'}${progress.trial ? ' · 第 ' + progress.trial + '/' + progress.repeats + ' 轮' : ''}`);
      text(phase, failed ? '本次未完成' : ended ? '已结束的实际记录' : status === 'queued' ? '准备中' : phases[progress.stage] || '过程记录');
      phase.dataset.status = failed ? 'failed' : ended ? 'ended' : 'active';
      phase.hidden = ended;
      total.value = percentage;
      text(amount, ended && !failed ? '100%' : `${failed ? '停止前已记录' : '总进度'} ${percentage.toFixed(1)}% · 已完成 ${completed} / ${runs} 次对比`);
      text(summary, ended ? '查看已结束的实际记录' : '查看队列、进程与派发记录');
      jobs.hidden = workers.hidden = workerHeading.hidden = ended;
      const observedJobs = isRunning && Array.isArray(progress.jobs) ? progress.jobs : [];
      const normalJobs = observedJobs.filter(job => job.priority !== 'high').sort((a, b) => countOf(b) - countOf(a));
      const highJob = observedJobs.find(job => job.priority === 'high');
      const identified = [normalJobs[0], normalJobs[1], highJob];
      const names = new Map();
      identified.forEach((job, index) => {
        const item = jobCards[index]; const count = countOf(job);
        const done = Number(job?.done ?? job?.completed_tiles ?? job?.completed) || 0;
        const name = index === 2 ? '高优任务' : normalJobs.length === 1 ? '普通任务'
          : normalJobs.length > 1 && countOf(normalJobs[0]) === countOf(normalJobs[1]) ? `普通任务 #${job?.id}` : item.label;
        if (job) names.set(Number(job.id), name);
        text(item.name, job ? name : item.label);
        text(item.ratio, job ? `${done} / ${count} 块${count && done >= count ? ' · 已完成' : ''}` : isRunning ? '尚未收到任务记录' : '等待本次任务');
        item.bar.max = count || 1; item.bar.value = job ? done : 0;
        item.bar.setAttribute('aria-label', `${job ? name : item.label}的完成进度`);
      });
      workerCards.forEach(({ card, assignment, tile }, index) => {
        const worker = isRunning ? progress.workers?.[index] : null;
        const busy = worker?.job !== null && worker?.job !== undefined && Number(worker.job) > 0;
        const name = names.get(Number(worker?.job)) || `任务 #${worker?.job}`;
        card.dataset.priority = busy && (highJob && Number(worker.job) === Number(highJob.id)) ? 'high' : '';
        card.dataset.busy = String(Boolean(busy));
        text(assignment, busy ? `忙碌 · ${name}` : worker?.pid > 0 ? '空闲' : isRunning ? '等待进程记录' : '等待开始');
        text(tile, busy ? `正在处理图块 ${worker.tile}` : '');
      });
      const keepSnapshot = isRunning || ended;
      text(snapshot, ended ? '以下为本次结束前最后采集的实际记录，不代表进程现在仍在执行。'
        : isRunning ? '以下内容来自本次运行的实际采集记录。' : '正在准备下一次运行，尚无本次任务记录。');
      pidRows.forEach((row, index) => {
        const worker = keepSnapshot ? progress.workers?.[index] : null;
        text(row, worker?.pid > 0 ? `工作进程 ${index + 1} · PID ${worker.pid}${worker.job ? ' · 任务 #' + worker.job + ' / 图块 ' + worker.tile : ' · 采集时空闲'}`
          : `工作进程 ${index + 1}：暂无本次记录`);
      });
      for (const priority of ['high', 'normal']) {
        const queue = keepSnapshot && Array.isArray(progress.queues?.[priority]) ? progress.queues[priority] : [];
        const count = keepSnapshot ? progress.queue_counts?.[priority] : undefined;
        const lane = lanes[priority]; text(lane.count, count === undefined ? '—' : `${count} 块`);
        const signature = JSON.stringify([queue, count]);
        if (signature !== lane.signature) {
          lane.signature = signature;
          const items = queue.slice(0, 12).map(item => el('span', `任务 #${item.job} / 块 ${item.tile}`, 'schedule-queue-item'));
          if (Number(count) > queue.length) items.push(el('span', `另 ${Number(count) - queue.length} 块`, 'schedule-caption'));
          lane.items.replaceChildren(...(items.length ? items : [el('span', count === 0 ? '没有等待中的图块' : '尚无本次队列记录', 'schedule-caption')]));
        }
      }
      const dispatches = keepSnapshot ? (progress.events || []).filter(event => event.type === 'dispatch').slice(-6).reverse() : [];
      const lastDecision = keepSnapshot ? progress.decision || dispatches[0]?.decision : null;
      text(decision, dispatches.length ? '最近派发依据：' + decisionText(progress.policy, lastDecision) : '等待本次派发依据记录。');
      const signature = JSON.stringify([operation?.id, progress.run_index, progress.policy, dispatches]);
      if (signature !== eventSignature) {
        eventSignature = signature;
        events.replaceChildren(...(dispatches.length ? dispatches.map(event => {
          const item = el('li'); item.dataset.priority = event.priority;
          item.append(el('time', clock(event.time)), el('span', `#${event.seq} · 任务 #${event.job} / 图块 ${event.tile} → PID ${event.pid}`)); return item;
        }) : [el('li', '尚无本次实际派发记录。')]));
      }
      text(updated, `采集时间 ${clock(progress.updated_at)}。短间隔内的事件可能合并显示。`);
    } };
  }

  function scheduling(data, model = {}) {
    const root = section('② 回看调度过程'); root.className += ' schedule-replay';
    root.append(el('p', '已完成实验的真实记录回放，播放不会重新运行实验。', 'schedule-caption'));
    const entries = Object.entries(data.trials || {}).flatMap(([policy, runs]) => runs.map((run, index) => ({ policy, run, index, key: policy + ':' + index })))
      .filter(entry => Array.isArray(entry.run.visualization?.events) && entry.run.visualization.events.length);
    if (!entries.length) {
      root.append(empty('这份旧实验没有保存过程事件。重新运行现场对比后，可逐事件查看真实 PID、队列与高优到达。'));
      return { element: root, dispose() {} };
    }
    model.choice = entries.some(entry => entry.key === model.choice) ? model.choice : entries[0].key;
    model.positions ||= {};
    const select = choice('选择策略与轮次', entries.map(entry => [entry.key, `${policies[entry.policy] || entry.policy} · 第 ${entry.index + 1} 轮`]), model.choice, value => {
      model.choice = value; mountRun();
    });
    root.append(select.element);
    const stage = el('div', undefined, 'schedule-replay-stage'); root.append(stage);
    let playback = null;
    function mountRun() {
      playback?.dispose(); stage.replaceChildren();
      const entry = entries.find(item => item.key === model.choice) || entries[0];
      const capture = entry.run.visualization;
      const events = [...capture.events].sort((a, b) => Number(a.seq) - Number(b.seq));
      const origin = Number(capture.origin_time) || Number(events[0].time);
      const duration = Math.max(1, ...events.map(event => Number(event.time) - origin));
      const positions = model.positions[entry.key] ||= { index: events.length, speed: 1 };
      const highId = Number(capture.high_job);
      const secondNormal = (capture.normal_jobs || []).map(Number).find(id => id !== Number(capture.normal_job));
      const nameOf = id => Number(id) === highId ? '高优任务' : Number(id) === Number(capture.normal_job)
        ? secondNormal === undefined ? '普通任务' : '普通大任务' : Number(id) === secondNormal ? '普通小任务' : `任务 #${id}`;
      const highArrival = events.findIndex(event => event.type === 'submitted' && Number(event.job) === highId);
      const firstDispatch = events.findIndex((event, index) => index > highArrival && highArrival >= 0 && event.type === 'dispatch');
      const jumps = el('div', undefined, 'lab-controls schedule-jumps');
      const arrival = button('看高优任务到达', () => playback.seek(highArrival + 1)); arrival.disabled = highArrival < 0;
      const first = button('看随后谁先执行', () => playback.seek(firstDispatch + 1)); first.disabled = firstDispatch < 0;
      jumps.append(arrival, first);
      const description = el('p', '', 'schedule-event'); description.setAttribute('role', 'status');
      const scale = el('div', undefined, 'pv-gantt-scale schedule-gantt-scale');
      scale.append(el('span', '0 ms'), el('span', `${Math.round(duration / 2)} ms`), el('span', `${duration} ms`));
      const chart = el('div', undefined, 'pv-gantt schedule-gantt'); chart.setAttribute('role', 'img'); chart.setAttribute('aria-label', '按真实进程 PID 分组的执行时间线');
      const records = events.filter(event => event.type === 'dispatch');
      const pids = [...new Set([...(capture.workers || []), ...records.map(event => event.pid)].filter(pid => Number(pid) > 0))];
      const tracks = new Map();
      for (const [index, pid] of pids.entries()) {
        const row = el('div', undefined, 'pv-gantt-row schedule-gantt-row'); const track = el('div', undefined, 'pv-gantt-track');
        const name = el('strong', `工作进程 ${index + 1}`); name.title = `工作进程 ${index + 1} · 真实 PID ${pid}`; row.dataset.pid = String(pid);
        const marker = el('i', undefined, 'pv-gantt-cursor'); row.append(name, track); chart.append(row);
        tracks.set(Number(pid), { track, marker, segments: [] });
      }
      const segments = records.map(dispatch => {
        const finish = events.find(event => event.seq > dispatch.seq && ['commit', 'worker_exit', 'tile_failed'].includes(event.type) &&
          (dispatch.attempt !== undefined && event.attempt !== undefined ? event.attempt === dispatch.attempt
            : event.pid === dispatch.pid && event.job === dispatch.job && event.tile === dispatch.tile));
        const node = el('span', undefined, 'pv-gantt-segment'); node.dataset.priority = Number(dispatch.job) === highId ? 'high'
          : Number(dispatch.job) === secondNormal ? 'secondary' : 'normal';
        node.style.left = (Math.max(0, Number(dispatch.time) - origin) * 100 / duration) + '%';
        const track = tracks.get(Number(dispatch.pid)); track?.track.append(node); track?.segments.push(node);
        return { dispatch, finish, node };
      });
      for (const { track, marker } of tracks.values()) track.append(marker);
      const legendLabel = (id, label) => {
        const job = capture.jobs?.find(item => Number(item.id) === Number(id));
        const count = job?.total ?? job?.total_tiles;
        return Number.isInteger(Number(count)) && Number(count) >= 0 ? `${label} · ${count} 块` : label;
      };
      const legend = el('div', undefined, 'pv-legend schedule-legend');
      legend.append(el('span', legendLabel(capture.normal_job, secondNormal === undefined ? '普通任务' : '普通大任务'), 'pv-legend-normal'));
      if (secondNormal !== undefined) legend.append(el('span', legendLabel(secondNormal, '普通小任务'), 'pv-legend-secondary'));
      legend.append(el('span', legendLabel(highId, '高优任务'), 'pv-legend-high schedule-legend-high'), el('span', '竖线：当前回放位置'));
      const details = el('details', undefined, 'schedule-details'); details.append(el('summary', '查看这一步的派发细节'));
      const selected = el('p', '', 'schedule-event-meta'); const queue = el('p', '', 'schedule-queue-record'); const decision = el('p', '', 'schedule-decision');
      const pidMapping = el('p', pids.map((pid, index) => `工作进程 ${index + 1} → PID ${pid}`).join('；'), 'schedule-pid-map');
      const limits = el('p', '每行对应一个真实工作进程，横轴为服务器记录的毫秒。只显示当前回放位置之前能确认的执行区间；未收录结束事件时，不推断完成或空闲状态。', 'schedule-caption');
      details.append(selected, queue, decision, pidMapping, limits);
      stage.append(jumps, description, scale, chart, legend);
      playback = player(events.length, positions, index => {
        const event = index ? events[index - 1] : null;
        const until = event ? Number(event.time) : origin;
        const recentDispatch = index ? [...events.slice(0, index)].reverse().find(item => item.type === 'dispatch') : null;
        let explanation = '点击播放回看过程，或直接看高优任务到达后，接下来派给了谁。';
        if (event?.type === 'dispatch') {
          explanation = `空闲进程开始处理${nameOf(event.job)}的图块 ${event.tile}。`;
          if (entry.policy === 'priority' && Number(event.job) === highId && Number(event.queue_before?.normal) > 0) explanation += '这次先选了高优任务。';
          if (entry.policy === 'fifo' && Number(event.job) !== highId && Number(event.queue_before?.high) > 0) explanation += '此时高优任务也已在等待。';
        } else if (event?.type === 'submitted') explanation = Number(event.job) === highId
          ? '高优任务到达了。正在处理的图块继续完成，接下来看谁获得空闲进程。' : `${nameOf(event.job)}提交了，等待派发。`;
        else if (event?.type === 'commit') explanation = `${nameOf(event.job)}的图块 ${event.tile}已处理完成。`;
        else if (event?.type === 'job_done') explanation = `${nameOf(event.job)}全部完成。`;
        else if (event?.type === 'worker_spawn') explanation = '一个工作进程已启动。';
        else if (event?.type === 'worker_exit') explanation = '一个工作进程退出了，后续处理以实际记录为准。';
        else if (event?.type === 'requeue') explanation = `${nameOf(event.job)}的图块 ${event.tile}重新等待处理。`;
        else if (event?.type === 'tile_failed') explanation = `${nameOf(event.job)}的图块 ${event.tile}处理失败。`;
        else if (event) explanation = `${actions[event.type] || event.type}${event.job ? ' · ' + nameOf(event.job) : ''}。`;
        text(description, explanation); description.dataset.priority = Number(event?.job) === highId ? 'high' : 'normal';
        text(selected, event ? `事件 #${event.seq} · +${Math.max(0, Number(event.time) - origin)} ms · ${actions[event.type] || event.type}${event.job ? ' · 任务 #' + event.job : ''}${event.tile !== undefined ? ' / 图块 ' + event.tile : ''}${event.pid ? ' · PID ' + event.pid : ''}` : '尚未选择事件。');
        text(queue, recentDispatch ? `最近一次派发前：高优图块 ${recentDispatch.queue_before?.high ?? '—'} 块，普通图块 ${recentDispatch.queue_before?.normal ?? '—'} 块。来自事件 #${recentDispatch.seq} 的实际记录，未推算当前队列。` : '尚无派发前队列记录。');
        let reason = recentDispatch ? '最近一次派发依据：' + decisionText(entry.policy, recentDispatch.decision) : '尚无派发依据记录。';
        if (entry.policy === 'mlfq' && event?.type === 'dispatch' && event.decision) {
          const earlier = [...events.slice(0, index - 1)].reverse().find(item => item.type === 'dispatch');
          if (Number(event.decision.boost_epoch) > Number(earlier?.decision?.boost_epoch ?? 0)) reason += ' 此事件中，全局提升轮次已推进。';
        }
        text(decision, reason);
        for (const { dispatch, finish, node } of segments) {
          const started = event && Number(dispatch.seq) <= Number(event.seq);
          node.hidden = !started;
          if (!started) continue;
          const ended = finish && Number(finish.seq) <= Number(event.seq);
          const end = ended ? Number(finish.time) : until;
          node.style.width = (Math.max(0, end - Number(dispatch.time)) * 100 / duration) + '%';
          node.dataset.open = String(!ended);
          node.title = `PID ${dispatch.pid} · 任务 #${dispatch.job} / 图块 ${dispatch.tile} · 起始 +${Number(dispatch.time) - origin} ms · ${ended ? '结束 +' + (Number(finish.time) - origin) + ' ms' : '截至此事件尚未见结束记录'}`;
        }
        for (const { marker } of tracks.values()) marker.style.left = Math.max(0, Math.min(100, (until - origin) * 100 / duration)) + '%';
      }, events.map(event => Math.max(0, Number(event.time) - origin)));
      stage.append(playback.element, details); playback.draw();
    }
    mountRun();
    return { element: root, dispose() { playback?.dispose(); } };
  }
  function pauseAll() { for (const entry of players) entry.pause(); }
  document.addEventListener('visibilitychange', () => { if (document.hidden) pauseAll(); });
  return { cache, scheduling, liveScheduling, pauseAll, policies, policyGuide, decisionText };
})();

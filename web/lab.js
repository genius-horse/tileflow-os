'use strict';

window.TileFlowLab = (() => {
  const tabs = { disk: '磁盘与 inode', cache: 'LRU 缓存', scheduling: '调度对比', recovery: '恢复实验' };
  let state, body, selected = 'disk', path = '/jobs', offset = 0, revision = 0, initialized = false;
  let cacheResult = null, cacheBusy = false, cacheError = '', cacheGeneration = 0;
  let cacheModel = { capacity: 16, index: 0, speed: 1 };
  const cacheScenarios = {
    thrash: { label: '16 格 vs 17 格（推荐）', capacities: [16, 17], text: '常用数据反复读，再穿插其他数据，比较两种容量的效果。' },
    locality: { label: '反复访问常用数据', capacities: [4, 8, 16], text: '有些数据经常用，有些只读一次。看看哪些能留在缓存里。' },
    scan: { label: '连续读取 32 个数据块', capacities: [16, 32], text: '按顺序读完再从头读，比较装不下和全部装得下的区别。' },
    classic: { label: '入门：4 个数据块', capacities: [2, 4], text: '用 12 次访问，逐步理解找到、读入和替换。' },
  };
  let cacheConfiguration = { scenario: 'thrash', capacities: [...cacheScenarios.thrash.capacities], custom: '' };
  const visualDisposers = [];
  function clearVisuals() { for (const dispose of visualDisposers.splice(0)) dispose(); }
  const root = () => document.getElementById('experiment-lab');
  const content = () => document.getElementById('lab-content');
  function el(tag, text, cls) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (cls) item.className = cls;
    return item;
  }
  function button(text, click, cls = 'lab-button') {
    const b = el('button', text, cls);
    b.type = 'button';
    b.onclick = click;
    return b;
  }
  function note(text) { return el('p', text, 'lab-note'); }
  function controls(...items) {
    const row = el('div', undefined, 'lab-controls');
    row.append(...items);
    return row;
  }
  async function request(url, method = 'GET', payload) {
    const response = await window.TileFlowSession.fetch(url, { method, cache: 'no-store', ...(payload === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }) });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new Error(error?.error || `读取失败（${response.status}）`);
    }
    return response.json();
  }
  function navigate(next, nextOffset = 0) {
    path = next;
    offset = nextOffset;
    render();
  }
  function section(title, ...elements) {
    const block = el('section', undefined, 'lab-section');
    block.append(el('h3', title), ...elements);
    return block;
  }
  function table(columns, rows) {
    const t = el('table', undefined, 'lab-table');
    const tr = t.createTHead().insertRow();
    for (const label of columns) tr.append(el('th', label));
    const tbody = t.createTBody();
    for (const row of rows) {
      const line = tbody.insertRow();
      for (const cell of row) {
        const td = line.insertCell();
        if (cell instanceof Node) td.append(cell);
        else td.textContent = cell;
      }
    }
    return t;
  }
  function occupancy(view) {
    const map = el('div', undefined, 'lab-blockmap');
    const readout = note('选择色块查看物理块号和占用。紫框标记当前 inode 的前 32 个数据块所在区间。');
    for (const [start, count, used] of view.occupancy) {
      const label = `块 ${start}–${start + count - 1}，已用 ${used} / ${count}`;
      const b = button('', () => { readout.textContent = label; }, 'lab-bucket');
      b.title = label;
      b.setAttribute('aria-label', label);
      b.style.setProperty('--density', used ? (0.25 + 0.75 * used / count).toFixed(3) : '0');
      if (view.pointers.some(p => p >= start && p < start + count)) b.classList.add('selected-block');
      map.append(b);
    }
    return section('数据区块位图', map, readout);
  }
  function diskView(view) {
    const t = view.target;
    const parent = path.replace(/\/[^/]+\/?$/, '') || '/';
    const facts = note(`inode ${t.inode}　·　${t.directory ? '目录' : '文件'}　·　${t.bytes.toLocaleString()} 字节　·　${view.file_blocks} 个数据块`);
    const goUp = button('上一级', () => navigate(parent));
    goUp.disabled = path === '/';
    const browser = section(path, controls(goUp, button('刷新', render)), facts);
    if (view.pointers.length) {
      const p = el('code', view.pointers.join(' · ') + (view.file_blocks > view.pointers.length ? ' …' : ''), 'lab-pointers');
      browser.append(el('h4', '物理数据块号'), p);
    }
    if (t.directory) {
      const items = el('div', undefined, 'lab-entries');
      for (const child of view.children) {
        const link = button((child.directory ? '▸ ' : '') + child.name, () => navigate((path === '/' ? '' : path) + '/' + child.name));
        link.title = `inode ${child.inode} · ${child.bytes} 字节`;
        items.append(link);
      }
      const pager = controls();
      if (offset > 0) pager.append(button('上一页', () => navigate(path, Math.max(0, offset - 48))));
      if (offset + view.children.length < view.entry_count) pager.append(button('下一页', () => navigate(path, offset + 48)));
      browser.append(el('h4', `目录项 · ${view.entry_count}`), items, pager);
    }
    const ranges = [
      ['超级块', '0'], ['inode 表', `${view.inode_start}–${view.bitmap_start - 1}`],
      ['位图', `${view.bitmap_start}–${view.data_start - 1}`], ['数据区', `${view.data_start}–${view.blocks - 1}`],
    ];
    const bands = el('div', undefined, 'lab-regions');
    for (const [label, range] of ranges) {
      const part = el('div'); part.append(el('strong', label), el('small', range)); bands.append(part);
    }
    return [section(`镜像布局 · 每块 ${view.block_size / 1024} KiB`, bands), browser, occupancy(view)];
  }
  function cacheSummary(disk) {
    return `服务中的缓存容量 ${disk.cache_capacity} 块，命中 ${disk.cache_hits} 次，未命中 ${disk.cache_misses} 次。`;
  }
  function cacheView(result) {
    const run = button(cacheBusy ? '正在读取数据…' : result ? '重新运行' : '开始实验', runCache);
    run.classList.add('cache-start');
    run.disabled = cacheBusy;
    const block = section('① 选一个实验', note('缓存就像手边的小抽屉：用过的数据先留着，放满后换掉最久没用的。'));
    block.classList.add('cache-setup');
    block.setAttribute('aria-busy', String(cacheBusy));
    const sceneLabel = el('label', '实验 ', 'pv-select'); const scene = el('select'); scene.setAttribute('aria-label', 'LRU 实验场景');
    for (const [id, value] of Object.entries(cacheScenarios)) { const option = el('option', value.label); option.value = id; scene.append(option); }
    scene.value = cacheConfiguration.scenario; scene.disabled = cacheBusy; sceneLabel.append(scene);
    const sceneNote = note(cacheScenarios[cacheConfiguration.scenario].text);
    const choices = el('fieldset', undefined, 'cache-capacities'); choices.append(el('legend', '比较哪些容量（最多 8 种）'));
    const checks = [];
    const selected = note('');
    const advanced = el('details', undefined, 'cache-advanced'); advanced.append(el('summary', '调整比较容量'));
    const customDetails = el('details', undefined, 'pv-policy-guide'); customDetails.append(el('summary', '填写其他容量'));
    const custom = el('input'); custom.type = 'text'; custom.value = cacheConfiguration.custom; custom.disabled = cacheBusy;
    custom.placeholder = '例如 0,3,8,16,32'; custom.setAttribute('aria-label', '自定义缓存容量');
    customDetails.append(note('填写 0–32 的整数，以逗号分隔，最多 8 种；非空时替代勾选项。也可直接使用推荐容量。'), custom);
    const pending = note(''); pending.classList.add('cache-settings-status'); pending.setAttribute('role', 'status');
    const updateChoices = () => {
      selected.textContent = cacheConfiguration.custom.trim() ? '将使用填写的容量。'
        : `比较 ${cacheConfiguration.capacities.join('、') || '尚未选择容量'} 格缓存。`;
      const values = cacheConfiguration.custom.trim()
        ? cacheConfiguration.custom.split(/[,，\s]+/).filter(Boolean).map(Number) : cacheConfiguration.capacities;
      const measured = result?.trials.map(trial => trial.capacity) || [];
      const changed = result && (result.scenario !== cacheConfiguration.scenario ||
        JSON.stringify([...values].sort((a, b) => a - b)) !== JSON.stringify([...measured].sort((a, b) => a - b)));
      pending.hidden = !changed;
      pending.textContent = changed ? '容量设置已更改。下方仍是上次结果，点击“更新实验结果”重新比较。' : '';
      if (!cacheBusy) run.textContent = changed ? '更新实验结果' : result ? '重新运行' : '开始实验';
    };
    const useCapacities = values => {
      cacheConfiguration.capacities = [...values]; cacheConfiguration.custom = ''; custom.value = '';
      checks.forEach(input => { input.checked = values.includes(Number(input.value)); }); updateChoices();
    };
    for (const capacity of [0, 1, 2, 4, 8, 12, 16, 17, 24, 32]) {
      const label = el('label'); const input = el('input'); input.type = 'checkbox'; input.value = String(capacity);
      input.checked = cacheConfiguration.capacities.includes(capacity); input.disabled = cacheBusy;
      input.addEventListener('change', () => {
        const values = checks.filter(item => item.checked).map(item => Number(item.value));
        if (values.length > 8) { input.checked = false; selected.textContent = '最多同时比较 8 种容量。'; return; }
        cacheConfiguration.capacities = values; cacheConfiguration.custom = ''; custom.value = ''; updateChoices();
      });
      label.append(input, el('span', String(capacity))); choices.append(label); checks.push(input);
    }
    scene.addEventListener('change', () => {
      cacheConfiguration = { scenario: scene.value, capacities: [...cacheScenarios[scene.value].capacities], custom: '' };
      cacheResult = null; cacheError = '';
      cacheModel = { capacity: cacheConfiguration.capacities[0], index: 0, speed: 1 };
      void render();
    });
    custom.addEventListener('input', () => { cacheConfiguration.custom = custom.value; updateChoices(); });
    const recommended = button('恢复推荐容量', () => useCapacities(cacheScenarios[cacheConfiguration.scenario].capacities)); recommended.disabled = cacheBusy;
    advanced.append(selected, choices, controls(recommended), customDetails, note('一格放一个 4 KiB 数据块。0 格表示不使用缓存。'));
    const startRow = controls(sceneLabel, run); startRow.classList.add('cache-start-row');
    block.append(startRow, sceneNote, advanced, pending); updateChoices();
    if (cacheError) block.append(note(cacheError));
    if (!result) {
      const empty = section('② 看缓存怎么变', note(cacheBusy ? '服务器正在实际读取数据，完成后即可观看过程。' : '点击“开始实验”，观察数据如何进入缓存、又被替换出去。'));
      empty.classList.add('cache-empty');
      return [block, empty];
    }
    const visualization = window.TileFlowProcessVisuals?.cache(result, cacheModel);
    if (visualization) visualDisposers.push(() => visualization.dispose());
    const rows = result.trials.map(({ capacity, hits, misses, steps }) => {
      const rate = hits + misses ? hits / (hits + misses) : 0;
      const bar = el('div', undefined, 'lab-meter');
      const fill = el('i'); fill.style.width = (100 * rate) + '%';
      bar.append(fill, el('span', (100 * rate).toFixed(1) + '%'));
      return [capacity + ' 块', hits, misses, steps ? steps.filter(step => step.evicted !== null && step.evicted !== undefined).length : '—', bar];
    });
    const comparison = section('③ 比较最终效果', note(`同样的 ${result.trace.length} 次访问 · 下方是全部读完后的结果`));
    comparison.classList.add('cache-comparison');
    const bars = el('div', undefined, 'cache-result-bars');
    for (const trial of result.trials) {
      const rate = trial.hits + trial.misses ? 100 * trial.hits / (trial.hits + trial.misses) : 0;
      const row = el('div', undefined, 'cache-result-row');
      const meter = el('div', undefined, 'cache-result-track');
      const fill = el('i'); fill.style.width = rate + '%'; meter.append(fill);
      row.append(el('strong', `${trial.capacity} 格`), meter, el('b', `${rate.toFixed(1)}%`));
      row.title = `${trial.capacity} 格：${trial.hits} 次从缓存找到，${trial.misses} 次读取磁盘`;
      bars.append(row);
    }
    comparison.append(note('直接从缓存找到的比例（命中率）'), bars);
    const ordered = [...result.trials].sort((a, b) => a.capacity - b.capacity);
    const first = ordered[0], last = ordered[ordered.length - 1];
    if (first && last) {
      const saved = first.misses - last.misses;
      const conclusion = ordered.length === 1 ? `${first.capacity} 格缓存：${first.hits} 次直接找到，${first.misses} 次需要读取磁盘。`
        : saved > 0 ? `${last.capacity} 格比 ${first.capacity} 格少读了 ${saved} 次磁盘。`
          : '这几种容量的命中率相同，可以换个实验或增加容量再看看。';
      comparison.append(el('p', conclusion, 'cache-conclusion'));
    }
    const technical = el('details', undefined, 'cache-advanced'); technical.append(el('summary', '查看详细统计与服务状态'));
    const scroll = el('div', undefined, 'pv-table-scroll'); scroll.append(table(['容量', '命中', '未命中', '总淘汰', '命中率'], rows));
    const summary = note(cacheSummary(state.disk)); summary.id = 'lab-cache-live';
    technical.append(note(`${result.title || '本次实验'} · ${result.working_set ?? result.logical_blocks?.length ?? '—'} 个不同数据块`), scroll,
      el('h4', '网站正在使用的缓存'), summary, note('这里是正式服务的累计统计，与上方独立实验分开计算。'));
    comparison.append(technical);
    return [block, ...(visualization ? [visualization.element] : []), comparison];
  }
  async function runCache() {
    if (cacheBusy || state?.user?.role !== 'admin') return;
    const session = cacheGeneration;
    cacheBusy = true; cacheError = '';
    if (selected === 'cache' && root().open) void render();
    try {
      const capacities = cacheConfiguration.custom.trim()
        ? cacheConfiguration.custom.split(/[,，\s]+/).filter(Boolean).map(Number) : [...cacheConfiguration.capacities];
      if (!capacities.length || capacities.length > 8 || new Set(capacities).size !== capacities.length ||
          capacities.some(value => !Number.isInteger(value) || value < 0 || value > 32)) throw new Error('请选择 1–8 种不重复的整数容量，每种为 0–32 块。');
      const result = await request('/api/experiments/cache', 'POST', { scenario: cacheConfiguration.scenario, capacities });
      if (session !== cacheGeneration) return;
      cacheResult = result;
      cacheModel = { capacity: result.default_capacity ?? (!result.scenario || result.scenario === 'classic' ? 2 : 8), index: 0, speed: 1, autoplay: true };
    } catch (error) { if (session === cacheGeneration) cacheError = error.message; }
    finally {
      if (session === cacheGeneration) {
        cacheBusy = false;
        if (selected === 'cache' && root().open) void render();
      }
    }
  }
  function schedulingView(data) {
    const names = window.TileFlowProcessVisuals?.policies || {};
    const chosen = (data.policies || data.measured?.policies || Object.keys(data.medians || {})).filter(policy => data.medians?.[policy]);
    const milliseconds = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' ms' : '—';
    const plot = el('div', undefined, 'lab-comparison');
    for (const [field, label] of Object.entries({
      high_dispatch_wait_ms: '高优等待派发', high_turnaround_ms: '高优完成时间',
      normal_turnaround_ms: '普通大作业完成时间', average_turnaround_ms: '平均作业完成时间', batch_turnaround_ms: '整批耗时',
    })) {
      if (!chosen.some(policy => Number.isFinite(data.medians[policy][field]))) continue;
      const pair = el('div', undefined, 'lab-metric');
      pair.append(el('strong', label));
      const max = Math.max(1, ...chosen.map(policy => Number(data.medians[policy][field]) || 0));
      for (const policy of chosen) {
        const value = data.medians[policy][field];
        if (!Number.isFinite(value)) continue;
        const line = el('div', undefined, 'lab-barline'); line.dataset.policy = policy;
        const track = el('div', undefined, 'lab-bartrack');
        const bar = el('i'); bar.style.width = (100 * value / max) + '%';
        track.append(bar); line.append(el('span', names[policy] || policy), track, el('b', milliseconds(value))); pair.append(line);
      }
      plot.append(pair);
    }
    const scroll = el('div', undefined, 'pv-table-scroll');
    scroll.append(table(['策略 / 轮次', '高优等待', '普通大作业', '第二普通作业', '平均完成', '整批完成'], Object.entries(data.trials || {}).flatMap(([policy, runs]) =>
      runs.map(r => [`${names[policy] || policy} / ${r.trial}`, milliseconds(r.high_dispatch_wait_ms), milliseconds(r.normal_turnaround_ms),
        milliseconds(r.secondary_turnaround_ms), milliseconds(r.average_turnaround_ms), milliseconds(r.batch_turnaround_ms)]))));
    return [section(`${chosen.length} 种策略 · 实测中位数`, note(`${data.environment} · ${data.recorded_on} · ${data.workers} 个进程 · 每种策略 ${data.trials?.[chosen[0]]?.length || 0} 轮 · 演示延时 ${data.demo_delay_ms} ms`),
      note(`普通大作业 ${data.normal_dimensions?.join(' × ') || '—'}，高优作业 ${data.high_dimensions?.join(' × ') || '—'}${data.measured?.job_count ? '，共 ' + data.measured.job_count + ' 个作业' : ''}。`), plot),
      section('查看每轮', scroll)];
  }
  function recoveryView(data) {
    return [section('调度服务 SIGKILL 后重启', note(`独立测试镜像 · ${data.recorded_on} · 以下为实测记录`),
      table(['检查', '实测结果'], [
        ['重启时已提交', data.retained + ' 块'], ['重新派发', data.missing + ' 块'],
        ['重复计算已保留图块', data.recomputed_retained + ' 块'], ['参考图差异', data.different_pixels + ' 像素'],
      ])),
      section('整盘备份 → 新镜像恢复', note('在独占源镜像后复制到新路径，再从恢复镜像启动并下载同一份结果。'),
        table(['检查','实测结果'], [['恢复后的作业目录',data.restored_job_path],
          ['镜像逐字节校验',data.same_image ? '一致' : '不同'],['最终 PNG 字节',data.same_png ? '一致' : '不同']]))];
  }
  function historicalRecord(label, url, display) {
    const details = el('details', undefined, 'control-history');
    details.append(el('summary', label + ' · 历史实验记录'));
    const history = el('div', undefined, 'control-history-content');
    details.append(history);
    let loaded = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || loaded) return;
      loaded = true;
      history.replaceChildren(note('正在读取历史记录…'));
      try {
        const result = await request(url);
        history.replaceChildren(note('以下为已保存的实验记录。点击上方现场操作按钮，才会在服务器上执行新实验。'), ...display(result));
      } catch (error) { loaded = false; history.replaceChildren(note(error.message)); }
    });
    return details;
  }
  async function render() {
    const token = ++revision;
    const choice = selected;
    clearVisuals();
    window.TileFlowControl?.releasePanels();
    content().querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === choice)));
    body.replaceChildren(note('读取中…'));
    try {
      let panels;
      if (choice === 'disk') panels = diskView(await request('/api/storage/inspect?' + new URLSearchParams({ path, offset })));
      if (choice === 'cache') panels = cacheView(cacheResult);
      if (choice === 'scheduling') panels = [
        window.TileFlowControl?.mount('scheduling', schedulingView) || note('现场控制组件未加载，请刷新页面。'),
      ];
      if (choice === 'recovery') panels = [
        window.TileFlowControl?.mount('recovery') || note('现场控制组件未加载，请刷新页面。'),
        historicalRecord('恢复实验', '/experiments/recovery.json', recoveryView),
      ];
      if (token === revision && root().open) body.replaceChildren(...panels);
    } catch (error) {
      if (token === revision && root().open) body.replaceChildren(note(error.message), button('重试', () => render()));
    }
  }
  function init() {
    initialized = true;
    const nav = controls(); nav.classList.add('lab-nav');
    for (const [key, label] of Object.entries(tabs)) {
      const b = button(label, () => { selected = key; render(); });
      b.dataset.tab = key; nav.append(b);
    }
    body = el('div', undefined, 'lab-body');
    content().replaceChildren(nav, body);
    root().ontoggle = () => {
      if (root().open && state?.user?.role === 'admin') render();
      else { clearVisuals(); window.TileFlowControl?.releasePanels(); }
    };
  }
  return {
    update(data) {
      state = data;
      if (data.user.role !== 'admin') return;
      if (!initialized) init();
      const summary = document.getElementById('lab-cache-live');
      if (selected === 'cache' && root().open && summary) summary.textContent = cacheSummary(data.disk);
    },
    reset() {
      clearVisuals(); cacheGeneration++; cacheResult = null; cacheBusy = false; cacheError = '';
      cacheModel = { capacity: 16, index: 0, speed: 1 };
      cacheConfiguration = { scenario: 'thrash', capacities: [...cacheScenarios.thrash.capacities], custom: '' };
      window.TileFlowControl?.releasePanels();
      revision++; state = null; selected = 'disk'; path = '/jobs'; offset = 0;
      initialized = false; root().ontoggle = null; root().open = false; content().replaceChildren();
    },
  };
})();

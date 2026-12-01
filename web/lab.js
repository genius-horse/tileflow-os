'use strict';

window.TileFlowLab = (() => {
  const tabs = { disk: '磁盘与 inode', cache: 'LRU 缓存', scheduling: '调度对比', recovery: '恢复实验' };
  let state, body, selected = 'disk', path = '/jobs', offset = 0, revision = 0, initialized = false;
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
  async function request(url, method = 'GET') {
    const response = await fetch(url, { method, cache: 'no-store' });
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
    const summary = note(cacheSummary(state.disk));
    summary.id = 'lab-cache-live';
    const block = section('文件数据块读取缓存',
      summary,
      controls(button(result ? '再运行一次' : '运行容量对比', () => render(true))));
    if (!result) return [block];
    const trace = el('div', undefined, 'lab-sequence');
    for (const value of result.trace) trace.append(el('span', value));
    block.append(el('h4', '相同冷启动访问序列'), trace);
    const rows = result.trials.map(({ capacity, hits, misses }) => {
      const rate = hits / (hits + misses);
      const bar = el('div', undefined, 'lab-meter');
      const fill = el('i'); fill.style.width = (100 * rate) + '%';
      bar.append(fill, el('span', (100 * rate).toFixed(1) + '%'));
      return [capacity + ' 块', hits, misses, bar];
    });
    return [block, section('真实 Disk 读取结果', table(['容量', '命中', '未命中', '命中率'], rows))];
  }
  function schedulingView(data) {
    const { priority, fifo } = data.medians;
    const plot = el('div', undefined, 'lab-comparison');
    for (const [field, label] of Object.entries({
      high_dispatch_wait_ms: '高优等待派发', high_turnaround_ms: '高优完成时间',
      normal_turnaround_ms: '普通完成时间', batch_turnaround_ms: '整批耗时',
    })) {
      const pair = el('div', undefined, 'lab-metric');
      pair.append(el('strong', label));
      const max = Math.max(1, ...Object.values(data.medians).flatMap(row => Object.values(row)));
      for (const [name, value] of [['优先级', priority[field]], ['FIFO', fifo[field]]]) {
        const line = el('div', undefined, 'lab-barline');
        const track = el('div', undefined, 'lab-bartrack');
        const bar = el('i'); bar.style.width = (100 * value / max) + '%';
        track.append(bar); line.append(el('span', name), track, el('b', value + ' ms')); pair.append(line);
      }
      plot.append(pair);
    }
    return [section('两种策略 · 实测中位数', note(`${data.environment} · ${data.recorded_on} · ${data.workers} 个进程 · 每种策略 ${data.trials.priority.length} 轮 · 延时 ${data.demo_delay_ms} ms`),
      note(`普通模糊 ${data.normal_dimensions.join(' × ')}，积压后提交高优灰度 ${data.high_dimensions.join(' × ')}。`), plot),
      section('查看每轮', table(['策略 / 轮次','高优等待','普通完成','整批完成'], Object.entries(data.trials).flatMap(([policy, runs]) =>
        runs.map(r => [`${policy === 'fifo' ? 'FIFO' : '优先级'} / ${r.trial}`, r.high_dispatch_wait_ms+' ms', r.normal_turnaround_ms+' ms', r.batch_turnaround_ms+' ms']))))];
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
  async function render(runCache = false) {
    const token = ++revision;
    const choice = selected;
    content().querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === choice)));
    body.replaceChildren(note('读取中…'));
    try {
      let panels;
      if (choice === 'disk') panels = diskView(await request('/api/storage/inspect?' + new URLSearchParams({ path, offset })));
      if (choice === 'cache') panels = cacheView(runCache === true ? await request('/api/experiments/cache', 'POST') : null);
      if (choice === 'scheduling') panels = schedulingView(await request('/experiments/scheduling.json'));
      if (choice === 'recovery') panels = recoveryView(await request('/experiments/recovery.json'));
      if (token === revision && root().open) body.replaceChildren(...panels);
    } catch (error) {
      if (token === revision && root().open) body.replaceChildren(note(error.message), button('重试', () => render(runCache)));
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
    root().ontoggle = () => { if (root().open && state?.user?.role === 'admin') render(); };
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
      revision++; state = null; selected = 'disk'; path = '/jobs'; offset = 0;
      initialized = false; root().ontoggle = null; root().open = false; content().replaceChildren();
    },
  };
})();

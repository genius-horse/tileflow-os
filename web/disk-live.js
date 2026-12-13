'use strict';

// Keep a single inspector mounted so that the directory scroll position and
// selection survive an update. All block numbers below are physical.
window.TileFlowDisk = (() => {
  const fmt = n => n.toLocaleString('zh-CN');
  const bit = (bytes, id) => (bytes.charCodeAt(id >> 3) >> (id & 7)) & 1;
  function diff(before, after, start, end) {
    const allocated = new Set(), freed = new Set();
    if (before?.length === after.length) {
      for (let i = start >> 3; i < after.length; i++) {
        let changed = before.charCodeAt(i) ^ after.charCodeAt(i);
        for (let id = i * 8; changed && id < end; id++, changed >>= 1)
          if (id >= start && (changed & 1)) (bit(after, id) ? allocated : freed).add(id);
      }
    }
    return {allocated, freed};
  }

  function mount({request, button, el, controls, note}) {
    const element = el('section', undefined, 'lab-section disk-live');
    const task = el('h3'), progressLabel = el('span'), progress = el('progress');
    progress.setAttribute('aria-label', '图块写入进度');
    const select = el('select');
    select.setAttribute('aria-label', '选择磁盘任务');
    const follow = button('回到实时', () => {
      pinned = null; manual = fixed = false; directory.open = false; update(state, true);
    });
    const head = controls(task, progressLabel, follow);
    head.classList.add('dl-head');
    const relation = el('div', undefined, 'dl-tree');
    relation.setAttribute('role', 'group');
    relation.setAttribute('aria-label', '文件、inode、物理块与位图的对应关系');
    const fileName = el('strong'), fileInfo = el('span');
    const caption = el('div', undefined, 'dl-caption');
    caption.append(fileName, fileInfo);
    const inode = el('strong', '', 'dl-inode');
    inode.title = '索引节点记录文件的大小和数据块位置';
    const branches = el('div', undefined, 'dl-branches');
    const blockCount = el('span', '', 'dl-count');
    const legendBits = el('span', undefined, 'dl-bits');
    legendBits.append(el('span', '1 已占用'), el('span', '0 空闲'));
    const diagram = el('div', undefined, 'dl-diagram');
    diagram.append(el('span', '物理块号', 'dl-row-name'), branches, blockCount,
      el('span', '数据块位图', 'dl-row-name'), legendBits);
    const empty = el('span', '尚未分配数据块', 'dl-no-blocks');
    relation.append(caption, inode, diagram, empty);
    const more = el('details', undefined, 'dl-more');
    const change = el('span', '', 'dl-change');
    const toggle = el('summary');
    toggle.append(el('span', '查看文件目录和磁盘位图'), change);
    const browse = button('全部目录', () => navigate('/jobs'));
    const flow = controls();
    const toolbar = controls(select, flow, browse);
    toolbar.classList.add('dl-toolbar');
    const pathText = el('code'), amount = el('span');
    const pathLine = controls(pathText, amount);
    pathLine.classList.add('dl-path');
    const pointers = el('div', undefined, 'dl-pointers');
    const up = button('上一级', () => navigate(path.replace(/\/[^/]+$/, '') || '/'));
    const entries = el('div', undefined, 'lab-entries'), pages = controls();
    const directory = el('details', undefined, 'dl-directory');
    const summary = el('summary');
    directory.append(summary, controls(up, button('刷新', () => load(true))), entries, pages);
    const capacity = el('span');
    const stats = controls(el('h3', '数据块位图'), capacity);
    stats.classList.add('dl-stats');
    const overview = el('div', undefined, 'lab-blockmap');
    const map = el('div', undefined, 'dl-map'), range = el('span'), focus = el('span');
    const previous = button('上一段', () => zoom(start - 128));
    const next = button('下一段', () => zoom(start + 128));
    const auto = button('跟随变化', () => { fixed = false; paint(); });
    const nav = controls(range, previous, next, auto, focus);
    const legend = controls();
    for (const [kind, label] of [['used','占用'],['empty','空闲'],['new','新分配'],['free','刚释放'],['file','当前文件 / 目录']])
      legend.append(el('span', label, 'dl-key dl-' + kind));
    const layout = el('details'), bands = el('div', undefined, 'lab-regions');
    layout.append(el('summary', '查看镜像布局'), bands);
    const error = note(''), retry = button('重新读取', () => load(true));
    error.setAttribute('role','status'); retry.hidden = true;
    const panel = el('div');
    more.append(toggle, toolbar, pathLine, directory, pointers, stats, overview,
      note('每格代表一段磁盘。点击区间或块号，在下方查看每个物理块。'), nav, map, legend, layout);
    panel.append(relation, more);
    panel.hidden = true;
    element.append(head, progress, error, retry, panel);
    more.ontoggle = () => {
      if (more.open && view) { renderDetails(); paint(); }
    };

    let state, job, pinned = null, manual = false, path = '', offset = 0, disposed = false;
    let inflight, queued, key, lastRead = 0, pageKey, jobsKey, flowKey, epoch;
    let view, bytes, changed, start, fixed = false, lastBlock, lastChange = 0;
    function navigate(target, page = 0) {
      const id = Number(target.split('/')[2]);
      manual = true; pinned = id || job?.id || null;
      path = target; offset = page; fixed = false;
      directory.open = target === '/' || target === '/jobs' || /^\/jobs\/\d+(\/tiles)?$/.test(target);
      update(state, true);
    }
    function zoom(block) {
      fixed = true; start = Math.max(view.data_start, Math.min(view.blocks - 1, block)); paint();
    }
    select.onchange = () => {
      pinned = Number(select.value) || null; manual = false; fixed = false;
      directory.open = false; update(state, true);
    };
    function update(snapshot, force = false) {
      state = snapshot;
      if (epoch !== snapshot.state_epoch) {
        epoch = snapshot.state_epoch;
        bytes = view = changed = lastBlock = null; lastChange = 0; manual = fixed = false; pinned = null;
        force = true;
      }
      const jobs = state.jobs;
      const listKey = jobs.map(j => j.id).join(',');
      if (listKey !== jobsKey) {
        jobsKey = listKey;
        select.replaceChildren(new Option('自动跟随任务', ''),
          ...jobs.map(j => new Option('#' + j.id + ' · ' + j.name, j.id)));
        select.hidden = !jobs.length;
      }
      if (pinned && !jobs.some(j => j.id === pinned)) {
        pinned = null; manual = fixed = false; force = true;
      }
      const live = livePreviewJob(state);
      job = jobs.find(j => j.id === pinned) || live || jobs[0];
      select.value = pinned ? String(pinned) : '';
      const done = job?.tiles.filter(t => t.status === 'done') || [];
      const latest = done.reduce((a, t) => !a || (t.attempts.at(-1)?.end || 0) >= (a.attempts.at(-1)?.end || 0) ? t : a, null);
      const root = job ? '/jobs/' + job.id : '/jobs';
      const file = latest ? '/tiles/' + latest.id + '.png' : '/source';
      if (!manual) { path = job ? root + (job.status === 'done' ? '/final.png' : file) : root; offset = 0; }
      follow.hidden = !manual && !pinned;
      const showTask = job && (path.startsWith(root + '/') || path === root);
      progress.hidden = progressLabel.hidden = !showTask;
      if (showTask) {
        progress.max = job.total;
        progress.value = job.done;
        const status = job.status === 'failed' ? '处理失败' : job.status === 'done' ? '已完成' : '已写入';
        progressLabel.textContent = status + '　' + job.done + ' / ' + job.total + ' 个图块';
      }
      const signature = [path, root, job?.done, job?.status, file].join('|');
      if (flowKey !== signature) {
        flowKey = signature;
        task.textContent = showTask ? '#' + job.id + '　' + job.name + ' · ' + job.owner
          : jobs.length ? '文件目录' : '运行样例后，可以在这里观察图片如何写入磁盘。';
        flow.hidden = !job;
        flow.replaceChildren();
        if (job) {
          for (const [label, suffix, hint, disabled] of [
            ['原图', '/source', 'source'], ['图块目录', '/tiles', job.done + ' / ' + job.total + ' 块'],
            ['最近写入', file, latest ? latest.id + '.png' : '等待写入', !latest],
            ['最终图片', '/final.png', job.status === 'done' ? 'final.png' : job.status === 'failed' ? '生成失败' : '等待合成', job.status !== 'done']
          ]) {
            const b = button(label, () => navigate(root + suffix));
            b.title = hint; b.disabled = !!disabled;
            b.setAttribute('aria-pressed', String(!disabled && path === root + suffix));
            flow.append(b);
          }
        }
      }
      load(force);
    }
    async function load(force) {
      if (disposed || !state || (!force && document.hidden)) return;
      const version = [epoch, path, offset, state.last_seq, state.disk.free_blocks, state.disk.free_inodes].join('|');
      if (!force && (version === key || performance.now() - lastRead < 600)) return;
      if (inflight) { queued = true; return; }
      const controller = inflight = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 7000);
      const target = path, page = offset, identity = epoch;
      lastRead = performance.now();
      if (!view) { panel.hidden = true; error.hidden = false; error.textContent = '正在读取磁盘…'; }
      panel.setAttribute('aria-busy', 'true');
      try {
        const url = '/api/storage/inspect?' + new URLSearchParams({path:target, offset:page, bitmap:1});
        const data = await request(url, 'GET', undefined, controller.signal);
        if (disposed || identity !== epoch) return;
        if (target !== path || page !== offset) { queued = true; return; }
        const raw = atob(data.bitmap);
        if (raw.length !== Math.ceil(data.blocks / 8)) throw Error('位图长度不一致');
        const delta = diff(bytes, raw, data.data_start, data.blocks);
        if (!changed || delta.allocated.size || delta.freed.size) {
          changed = delta;
          lastBlock = delta.allocated.values().next().value ?? delta.freed.values().next().value;
          lastChange = Date.now();
        }
        if (!view || view.blocks !== data.blocks) {
          bands.replaceChildren();
          for (const [label, region] of [['超级块','0'],['inode 表',data.inode_start + '–' + (data.bitmap_start - 1)],
            ['位图',data.bitmap_start + '–' + (data.data_start - 1)], ['数据区',data.data_start + '–' + (data.blocks - 1)]]) {
            const part = el('div'); part.append(el('strong',label), el('small',region)); bands.append(part);
          }
        }
        bytes = raw; view = data; key = version;
        error.hidden = retry.hidden = true; panel.hidden = false;
        renderFile();
        if (more.open) { renderDetails(); paint(); }
      } catch (e) {
        if (disposed || target !== path) return;
        if (e.status === 404 && path !== '/jobs') {
          path = '/jobs'; offset = 0; manual = true; directory.open = true; queued = true; return;
        }
        error.hidden = retry.hidden = false;
        error.textContent = '磁盘数据暂停更新 · ' + (e.name === 'AbortError' ? '读取超时' : e.message);
      } finally {
        panel.setAttribute('aria-busy', 'false');
        clearTimeout(timeout); inflight = null;
        if (queued && !disposed) { queued = false; update(state, true); }
      }
    }
    function renderFile() {
      const t = view.target;
      const name = t.name.split('/').pop() || '/';
      const size = t.bytes >= 1048576 ? (t.bytes / 1048576).toFixed(2) + ' MiB'
        : t.bytes >= 1024 ? (t.bytes / 1024).toFixed(1) + ' KiB' : fmt(t.bytes) + ' 字节';
      fileName.textContent = t.directory ? (name === 'tiles' ? '图块目录' : '目录 ' + name)
        : name === 'source' ? '原图' : name === 'final.png' ? '最终图片'
        : t.name.includes('/tiles/') ? '图块 ' + name : name;
      fileName.title = t.name;
      fileInfo.textContent = (name === 'final.png' ? 'final.png · ' : '') + size;
      inode.textContent = 'inode ' + t.inode;
      // Each column is an actual pointer paired with the bit at that physical
      // address. Pointers can be non-contiguous, even within one small tile.
      const shown = view.pointers.slice(0, 4);
      diagram.hidden = !shown.length;
      empty.hidden = Boolean(shown.length);
      blockCount.textContent = '共 ' + fmt(view.file_blocks) + ' 块' +
        (view.file_blocks > shown.length ? '，显示前 ' + shown.length + ' 块' : '，每块 ' + view.block_size / 1024 + ' KiB');
      branches.style.setProperty('--count', shown.length);
      const signature = shown.map(id => [id, bit(bytes, id), changed.allocated.has(id)].join(':')).join(',');
      if (branches.dataset.blocks !== signature) {
        branches.dataset.blocks = signature;
        branches.replaceChildren(...shown.map(id => {
          const used = bit(bytes, id);
          const label = '物理块 ' + id + '，位图为 ' + used + (used ? '，已占用' : '，空闲');
          const branch = button('', () => {
            // Keep the clicked file in view even if a different tile finishes.
            navigate(t.name);
            more.open = true;
            zoom(id);
            nav.scrollIntoView({block: 'center'});
          }, 'dl-branch');
          branch.setAttribute('aria-label', label + '，查看磁盘位置');
          branch.title = label + '。点击定位到磁盘位图';
          const address = el('span', id, 'dl-address');
          if (changed.allocated.has(id)) address.classList.add('dl-recent');
          branch.append(address, el('span', used, used ? 'dl-bit dl-set' : 'dl-bit'));
          return branch;
        }));
      }
      const {allocated, freed} = changed;
      change.textContent = allocated.size || freed.size
        ? '全盘最近变化 · ' + [allocated.size && '新分配 ' + fmt(allocated.size) + ' 块',
          freed.size && '释放 ' + fmt(freed.size) + ' 块'].filter(Boolean).join('，') : '';
      change.title = lastChange ? new Date(lastChange).toLocaleTimeString('zh-CN', {hour12:false}) : '';
    }
    function renderDetails() {
      const t = view.target;
      pathText.textContent = t.name;
      amount.textContent = fmt(t.bytes) + ' 字节';
      pointers.replaceChildren(el('span', view.file_blocks > 32 ? '前 32 个物理块' : '物理块号'));
      for (const id of view.pointers) pointers.append(button(id, () => zoom(id)));
      if (!view.pointers.length) pointers.append(el('span','尚未分配'));
      up.disabled = path === '/';
      summary.textContent = t.directory ? '浏览目录 · ' + view.entry_count + ' 项' : '浏览上级目录';
      const signature = JSON.stringify([path, offset, view.entry_count, view.children]);
      if (pageKey === signature) return;
      pageKey = signature;
      const scroll = entries.dataset.path === path ? entries.scrollTop : 0;
      entries.dataset.path = path;
      entries.replaceChildren(...view.children.map(child => {
        const target = (path === '/' ? '' : path) + '/' + child.name;
        const link = button((child.directory ? '▸ ' : '') + child.name, () => navigate(target));
        link.title = 'inode ' + child.inode + ' · ' + fmt(child.bytes) + ' 字节';
        return link;
      }));
      entries.scrollTop = scroll;
      pages.replaceChildren();
      if (offset > 0) pages.append(button('上一页', () => navigate(path, Math.max(0, offset - 48))));
      if (offset + view.children.length < view.entry_count) pages.append(button('下一页', () => navigate(path, offset + 48)));
    }
    function paint() {
      if (!view) return;
      const {allocated, freed} = changed;
      const selected = new Set(view.pointers);
      if (!fixed) {
        const target = view.pointers.find(id => allocated.has(id)) ?? view.pointers[0] ?? lastBlock ?? view.data_start;
        start = Math.max(view.data_start, target - 8);
      }
      const end = Math.min(start + 128, view.blocks);
      previous.disabled = start <= view.data_start; next.disabled = end >= view.blocks;
      auto.disabled = !fixed;
      range.textContent = '物理块 ' + start + '–' + (end - 1);
      focus.textContent = '';
      const used = view.occupancy.reduce((sum, b) => sum + b[2], 0);
      capacity.textContent = fmt(used) + ' / ' + fmt(view.blocks - view.data_start) + ' 块 · 每块 ' + view.block_size / 1024 + ' KiB';
      overview.replaceChildren(...view.occupancy.map(([first,count,taken]) => {
        const b = button('', () => zoom(first), 'lab-bucket');
        b.title = '块 ' + first + '–' + (first + count - 1) + '，已用 ' + taken + ' / ' + count;
        b.setAttribute('aria-label', b.title);
        b.style.setProperty('--density', taken ? (0.25 + 0.75 * taken / count).toFixed(3) : '0');
        if (view.pointers.some(id => id >= first && id < first + count)) b.classList.add('selected-block');
        if (start >= first && start < first + count) b.classList.add('dl-zoom');
        return b;
      }));
      const cells = [];
      for (let id = start; id < end; id++) {
        const kind = allocated.has(id) ? 'new' : freed.has(id) ? 'free' : bit(bytes,id) ? 'used' : 'empty';
        const label = '块 ' + id + ' · ' + ({new:'新分配',free:'刚释放',used:'占用',empty:'空闲'})[kind] + (selected.has(id) ? ' · 当前 inode' : '');
        const b = button('', () => { focus.textContent = label; }, 'dl-cell dl-' + kind);
        if (selected.has(id)) b.classList.add('dl-file');
        b.title = label; b.setAttribute('aria-label', label); cells.push(b);
      }
      map.replaceChildren(...cells);
    }
    return {element, update, dispose() { disposed = true; inflight?.abort(); }};
  }
  return {mount};
})();

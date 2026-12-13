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
    // The file list follows logical file order. The zoom view always follows
    // physical order, so fragmented files can span several distant windows.
    const windowSize = 128, pageSize = 40;
    const blockList = el('details', undefined, 'dl-list');
    const listLabel = el('summary'), pageInfo = el('span');
    const firstPage = button('首页', () => listPage(0));
    const lastPage = button('末页', () => listPage(fileIds.length - 1));
    const prevPage = button('上一页', () => listPage(listOffset - pageSize));
    const nextPage = button('下一页', () => listPage(listOffset + pageSize));
    const pager = controls(pageInfo, firstPage, prevPage, nextPage, lastPage);
    pager.classList.add('dl-pager');
    blockList.append(listLabel, pointers, pager);
    blockList.ontoggle = () => {
      if (!blockList.open || !view) return;
      pinView();
      listPage(listOffset);
    };

    const globalPanel = el('section', undefined, 'dl-zone dl-global');
    const usage = el('strong'), capacity = el('span'), scale = el('span');
    const meter = el('progress');
    meter.setAttribute('aria-label', '虚拟磁盘数据区使用率');
    const overview = el('div', undefined, 'lab-blockmap');
    const globalTitle = controls(el('h3', '全盘概览'), usage, capacity);
    const globalNote = controls(scale, el('span', '紫框内有当前文件的块'));
    globalNote.classList.add('dl-sub');
    globalPanel.append(globalTitle, meter, globalNote, overview);

    const localPanel = el('section', undefined, 'dl-zone dl-local');
    const map = el('div', undefined, 'dl-map'), range = el('span'), focus = el('span');
    const previous = button('上一段', () => move(-1));
    const next = button('下一段', () => move(1));
    const fileOnly = el('input'); fileOnly.type = 'checkbox';
    const filter = el('label', undefined, 'dl-filter');
    filter.append(fileOnly, el('span', '只看含当前文件的区段'));
    const nav = controls(el('h3', '局部放大'), range, filter, previous, next);
    const localInfo = controls(el('span'), el('strong'));
    localInfo.classList.add('dl-sub');
    const legend = controls();
    for (const [kind, label] of [['file','当前文件'],['used','其他占用'],['empty','空闲'],['new','新分配'],['free','刚释放']])
      legend.append(el('span', label, 'dl-key dl-' + kind));
    focus.className = 'dl-focus';
    legend.append(focus);
    localPanel.append(nav, localInfo, map, legend);
    const layout = el('details'), bands = el('div', undefined, 'lab-regions');
    layout.append(el('summary', '查看镜像布局'), bands);
    const error = note(''), retry = button('重新读取', () => load(true));
    error.setAttribute('role','status'); retry.hidden = true;
    const panel = el('div');
    more.append(toggle, toolbar, pathLine, blockList, directory, globalPanel, localPanel, layout);
    panel.append(relation, more);
    panel.hidden = true;
    element.append(head, progress, error, retry, panel);
    more.ontoggle = () => {
      if (more.open && view) renderDetails();
    };

    let state, job, pinned = null, manual = false, path = '', offset = 0, disposed = false;
    let inflight, queued, key, lastRead = 0, pageKey, jobsKey, flowKey, epoch;
    let view, bytes, changed, start, fixed = false, lastBlock, lastChange = 0;
    let fileIds = [], owned = new Set(), indexes = new Set(), windows = [], listOffset = 0, marked;
    let mappedFile, mappedView;
    const windowAt = id => view.data_start + Math.floor((id - view.data_start) / windowSize) * windowSize;
    function pinView() {
      if (!manual || path !== view.target.name) navigate(view.target.name);
    }
    function navigate(target, page = 0) {
      const id = Number(target.split('/')[2]);
      manual = true; pinned = id || job?.id || null;
      path = target; offset = page; fixed = false;
      directory.open = target === '/' || target === '/jobs' || /^\/jobs\/\d+(\/tiles)?$/.test(target);
      update(state, true);
    }
    function zoom(block, highlight = false) {
      pinView();
      const id = Math.max(view.data_start, Math.min(view.blocks - 1, block));
      fixed = true; start = windowAt(id); marked = highlight ? id : undefined;
      if (!windows.includes(start)) fileOnly.checked = false;
      paint();
    }
    function locate(id) {
      pinView();
      more.open = true;
      renderDetails();
      zoom(id, true);
      localPanel.scrollIntoView({block: 'center'});
    }
    function move(direction) {
      const target = fileOnly.checked ? windows[windows.indexOf(start) + direction] : start + direction * windowSize;
      if (target != null) zoom(target);
    }
    fileOnly.onchange = () => {
      if (fileOnly.checked) pinView();
      if (fileOnly.checked && !windows.includes(start)) zoom(windows[0]);
      else paint();
    };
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
        const url = '/api/storage/inspect?' + new URLSearchParams({path:target, offset:page, bitmap:1, pointers:'all'});
        const data = await request(url, 'GET', undefined, controller.signal);
        if (disposed || identity !== epoch) return;
        if (target !== path || page !== offset) { queued = true; return; }
        if (data.pointers.length !== data.file_blocks || !Array.isArray(data.index_blocks))
          throw Error('文件块号列表不完整，请刷新页面');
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
        if (more.open) renderDetails();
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
      blockCount.textContent = '共 ' + fmt(view.file_blocks) + ' 个数据块' +
        (view.file_blocks > shown.length ? '，显示前 ' + shown.length + ' 块' : '，每块 ' + view.block_size / 1024 + ' KiB');
      branches.style.setProperty('--count', shown.length);
      const signature = shown.map(id => [id, bit(bytes, id), changed.allocated.has(id)].join(':')).join(',');
      if (branches.dataset.blocks !== signature) {
        branches.dataset.blocks = signature;
        branches.replaceChildren(...shown.map(id => {
          const used = bit(bytes, id);
          const label = '物理块 ' + id + '，位图为 ' + used + (used ? '，已占用' : '，空闲');
          const branch = button('', () => locate(id), 'dl-branch');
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
      const identity = [epoch, t.name, t.inode].join('|');
      if (identity !== mappedFile) {
        mappedFile = identity;
        fixed = false; marked = undefined; listOffset = 0;
        blockList.open = false; fileOnly.checked = false;
      }
      if (mappedView !== view) {
        mappedView = view;
        indexes = new Set(view.index_blocks);
        fileIds = view.pointers.concat(view.index_blocks);
        owned = new Set(fileIds);
        windows = [...new Set(fileIds.map(windowAt))].sort((a,b) => a-b);
        if (!owned.has(marked)) marked = undefined;
        if (fileOnly.checked && !windows.includes(start)) fixed = false;
      }
      fileOnly.disabled = !fileIds.length;
      if (!fileIds.length) fileOnly.checked = false;
      amount.textContent = fmt(t.bytes) + ' 字节 · ' + fmt(view.file_blocks) + ' 个数据块' +
        (indexes.size ? ' + ' + fmt(indexes.size) + ' 个索引块' : '');
      amount.title = '数据块存放文件内容，索引块存放数据块地址。';
      listLabel.textContent = '查看全部 ' + fmt(fileIds.length) + ' 个物理块号';
      blockList.hidden = !fileIds.length;
      if (blockList.open) listPage(listOffset);
      paint();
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
    function listPage(position) {
      listOffset = Math.floor(Math.max(0, Math.min(position, fileIds.length - 1)) / pageSize) * pageSize;
      const end = Math.min(listOffset + pageSize, fileIds.length);
      pageInfo.textContent = '第 ' + fmt(listOffset + 1) + '–' + fmt(end) + ' 个，共 ' + fmt(fileIds.length) + ' 个';
      firstPage.disabled = prevPage.disabled = !listOffset;
      nextPage.disabled = lastPage.disabled = end === fileIds.length;
      pager.hidden = fileIds.length <= pageSize;
      pointers.replaceChildren(...fileIds.slice(listOffset, end).map((id, i) => {
        const index = indexes.has(id);
        const b = button((index ? '索引 ' : '') + id, () => locate(id));
        b.title = index ? '索引块，记录数据块地址' : '第 ' + fmt(listOffset + i + 1) + ' 个数据块';
        b.dataset.block = id;
        b.setAttribute('aria-pressed', String(id === marked));
        return b;
      }));
    }
    function paint() {
      if (!view) return;
      const {allocated, freed} = changed;
      if (!fixed) start = windowAt(view.pointers.find(id => allocated.has(id)) ?? view.pointers[0] ?? lastBlock ?? view.data_start);
      const end = Math.min(start + windowSize, view.blocks);
      const position = windows.indexOf(start);
      previous.disabled = fileOnly.checked ? position <= 0 : start <= view.data_start;
      next.disabled = fileOnly.checked ? position === windows.length - 1 : end >= view.blocks;
      range.textContent = '块 ' + start + '–' + (end - 1);
      focus.textContent = '';
      if (blockList.open) for (const b of pointers.children)
        b.setAttribute('aria-pressed', String(Number(b.dataset.block) === marked));

      const used = view.occupancy.reduce((sum, b) => sum + b[2], 0);
      const total = view.blocks - view.data_start;
      meter.max = total; meter.value = used;
      usage.textContent = '已用 ' + (100 * used / total).toFixed(2) + '%';
      capacity.textContent = fmt(used) + ' / ' + fmt(total) + ' 块';
      const segment = view.occupancy[0][1];
      scale.textContent = '每格约 ' + fmt(segment) + ' 块，点击放大';
      // Count each pointer once. The last overview bucket can be shorter.
      const hits = new Map();
      for (const id of fileIds) {
        const bucket = Math.floor((id - view.data_start) / segment);
        if (!hits.has(bucket)) hits.set(bucket, {firstId:id, count:0});
        hits.get(bucket).count++;
      }
      overview.replaceChildren(...view.occupancy.map(([first,count,taken], i) => {
        const hit = hits.get(i);
        const b = button('', () => zoom(hit?.firstId ?? first), 'lab-bucket');
        b.title = '块 ' + first + '–' + (first + count - 1) + '，已用 ' + taken + ' / ' + count +
          (hit ? '，当前文件占 ' + hit.count + ' 块' : '');
        b.setAttribute('aria-label', b.title);
        b.style.setProperty('--density', taken ? (0.22 + 0.78 * taken / count).toFixed(3) : '0');
        if (hit) b.classList.add('selected-block');
        if (start < first + count && end > first) b.classList.add('dl-zoom');
        return b;
      }));
      const cells = [];
      const labels = {new:'新分配', free:'刚释放', used:'其他占用', empty:'空闲'};
      let occupied = 0, local = 0;
      for (let id = start; id < end; id++) {
        const mine = owned.has(id), busy = bit(bytes,id);
        occupied += busy;
        if (mine) local++;
        const kind = allocated.has(id) ? 'new' : freed.has(id) ? 'free' : busy ? 'used' : 'empty';
        const parts = ['块 ' + id];
        if (mine) parts.push(indexes.has(id) ? '当前文件索引块' : '当前文件数据块');
        if (!mine || kind !== 'used') parts.push(labels[kind]);
        const label = parts.join(' · ');
        const b = button('', () => { focus.textContent = label; }, 'dl-cell dl-' + kind);
        if (mine) b.classList.add('dl-file');
        if (id === marked) { b.classList.add('dl-marked'); focus.textContent = label; }
        b.title = label; b.setAttribute('aria-label', label); cells.push(b);
      }
      localInfo.firstChild.textContent = '每格 1 块（' + view.block_size / 1024 + ' KiB） · 本段已用 ' + occupied + ' / ' + (end - start) + ' 块';
      localInfo.lastChild.textContent = '当前文件在本段占 ' + local + ' 块';
      map.replaceChildren(...cells);
    }
    return {element, update, dispose() { disposed = true; inflight?.abort(); }};
  }
  return {mount};
})();

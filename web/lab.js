'use strict';

window.TileFlowLab = (() => {
  const tabs = {
    disk: '磁盘与 inode', cache: 'LRU 缓存', paging: '页面置换算法', scheduling: '调度对比',
    deadlock: '死锁检测与自动解除', recovery: '恢复实验', buffer: '生产者与消费者',
  };
  const switcher = document.querySelector('.workspace-switch');
  const workspace = document.getElementById('workspace');
  let state, body, selected = 'disk', revision = 0, initialized = false;
  let reopenRecovery = false;
  let diskPanel, deadlockPanel, bufferPanel, cachePanel, cacheSettings = {};
  let pagingPanel, pagingSettings = {};
  function clearVisuals() {
    pagingPanel?.dispose(); pagingPanel = null;
    bufferPanel?.dispose(); bufferPanel = null;
    deadlockPanel?.dispose(); deadlockPanel = null;
    diskPanel?.dispose(); diskPanel = null;
    cachePanel?.dispose();
    cachePanel = null;
  }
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
  async function request(url, method = 'GET', payload, signal) {
    const response = await window.TileFlowSession.fetch(url, { method, signal, cache: 'no-store', ...(payload === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }) });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw Object.assign(new Error(error?.error || `读取失败（${response.status}）`), {status: response.status});
    }
    return response.json();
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
      if (choice === 'disk') {
        diskPanel = window.TileFlowDisk.mount({ request, button, el, controls, note });
        diskPanel.update(state);
        panels = [diskPanel.element];
      }
      if (choice === 'deadlock') {
        deadlockPanel = window.TileFlowDeadlock.mount({ request, button, el, controls, note });
        panels = [deadlockPanel.element];
      }
      if (choice === 'buffer') {
        bufferPanel = window.TileFlowBuffer.mount({ request, button, el, controls, note });
        panels = [bufferPanel.element];
      }
      if (choice === 'cache') {
        cachePanel = window.TileFlowCacheLab.mount(cacheSettings, request);
        panels = [cachePanel.element];
      }
      if (choice === 'paging') {
        pagingPanel = window.TileFlowPaging.mount(pagingSettings, request);
        panels = [pagingPanel.element];
      }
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
  function changeView() {
    if (!initialized || state?.user?.role !== 'admin') return;
    const tab = location.hash.match(/^#lab\/([a-z]+)$/)?.[1];
    const focused = Object.hasOwn(tabs, tab);
    const wasFocused = workspace.classList.contains('lab-focused');
    workspace.classList.toggle('lab-focused', focused);
    switcher.children[0].setAttribute('aria-current', focused ? 'false' : 'page');
    switcher.children[1].setAttribute('aria-current', focused ? 'page' : 'false');
    if (focused) {
      selected = tab;
      switcher.children[1].href = '#lab/' + tab;
      if (root().open) render();
      else root().open = true;
    } else if (wasFocused && root().open) {
      root().open = false;
    }
    if (focused || location.hash === '#overview') window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', changeView);
  function init() {
    initialized = true;
    switcher.hidden = false;
    switcher.children[1].href = '#lab/paging';
    const nav = controls(); nav.classList.add('lab-nav');
    for (const [key, label] of Object.entries(tabs)) {
      const b = button(label, () => {
        if (selected === key) return;
        selected = key;
        switcher.children[1].href = '#lab/' + key;
        if (workspace.classList.contains('lab-focused')) {
          window.history.replaceState(null, '', '#lab/' + key);
        }
        render();
      });
      b.dataset.tab = key; nav.append(b);
    }
    body = el('div', undefined, 'lab-body');
    content().replaceChildren(nav, body);
    root().ontoggle = () => {
      if (root().open && state?.user?.role === 'admin') render();
      else { clearVisuals(); window.TileFlowControl?.releasePanels(); }
    };
    changeView();
  }
  return {
    update(data) {
      state = data;
      if (data.user.role !== 'admin') return;
      if (!initialized) init();
      if (reopenRecovery) {
        reopenRecovery = false; selected = 'recovery';
        root().open = true;
        requestAnimationFrame(() => root().scrollIntoView({ block: 'start' }));
      }
      diskPanel?.update(data);
    },
    reset(expired = false) {
      reopenRecovery = expired && root().open && selected === 'recovery';
      clearVisuals();
      cacheSettings = {};
      pagingSettings = {};
      switcher.hidden = true;
      workspace.classList.remove('lab-focused');
      window.TileFlowControl?.releasePanels();
      revision++; state = null; selected = 'disk';
      initialized = false; root().ontoggle = null; root().open = false; content().replaceChildren();
    },
  };
})();

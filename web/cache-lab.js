'use strict';

window.TileFlowCacheLab = (() => {
  const scenarios = {
    thrash: ['差一格就装下', [16, 17], '共 17 块。每轮反复读 0～5，再读 6～16。第二轮开始时，块 0 还在吗？'],
    focus: ['放大查看细节', [16, 24], '中心有 12 块。每次查看 10 个新块，再回到中心，哪些块还在？'],
    album: ['来回翻相册', [20, 32], '36 张缩略图，每张占一块。翻到末尾再往回翻，哪一边先要重新读盘？'],
    switching: ['两张图来回切换', [24, 32], '图 A 是 0～15，图 B 是 16～31。每张图回看最后 8 块再换图，切回来时还剩几块？'],
  };
  const el = (tag, cls, label) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (label !== undefined) n.textContent = label;
    return n;
  };
  const line = (cls, ...children) => {
    const n = el('div', cls);
    n.append(...children);
    return n;
  };
  function button(label, click, cls = '') {
    const b = el('button', 'lab-button ' + cls, label);
    b.type = 'button'; b.onclick = click;
    return b;
  }
  function select(label, values, value) {
    const menu = el('select');
    menu.setAttribute('aria-label', label);
    for (const [key, name] of values) menu.add(new Option(name, key));
    menu.value = value;
    return menu;
  }
  const note = label => el('p', 'lr-note', label);
  const rate = (hits, total) => total ? (100 * hits / total).toFixed(1) + '%' : '—';

  function mount(settings, request) {
    settings.scene ??= 'thrash';
    settings.pair ??= [...scenarios[settings.scene][1]];
    let revision = 0, playback;
    const element = el('section', 'lab-section lr-lab');
    const presets = line('lr-presets');
    const description = note('');
    const stage = line('lr-stage');
    const values = Array.from({ length: 33 }, (_, i) => [i, i ? i + ' 格' : '不缓存']);
    const menus = settings.pair.map((capacity, i) => select(i ? '右侧容量' : '左侧容量', values, capacity));
    menus.forEach((menu, i) => {
      menu.onchange = () => { settings.pair[i] = Number(menu.value); render(); };
    });
    const reset = () => { settings.pair = [...scenarios[settings.scene][1]]; render(); };
    for (const [key, [label, pair]] of Object.entries(scenarios)) {
      const preset = button(label, () => { settings.scene = key; reset(); });
      preset.dataset.scene = key;
      preset.append(el('span', '', pair.join(' vs ') + ' 格'));
      presets.append(preset);
    }
    const setup = line('lr-setup', description, line('lr-pair', menus[0], 'vs', menus[1]));
    element.append(el('h3', '', '缓存容量对比'), presets, setup, stage);

    function dispose() {
      revision++;
      playback?.dispose();
      playback = null;
    }
    async function render() {
      dispose();
      const token = revision;
      for (const preset of presets.children)
        preset.setAttribute('aria-pressed', String(preset.dataset.scene === settings.scene));
      description.textContent = scenarios[settings.scene][2];
      menus.forEach((menu, i) => {
        for (const option of menu.options) option.disabled = Number(option.value) === settings.pair[1 - i];
        menu.value = settings.pair[i];
      });
      stage.style.minHeight = stage.offsetHeight + 'px';
      stage.replaceChildren(note('服务器正在用空缓存逐块读取…'));
      try {
        const result = await request('/api/experiments/cache', 'POST',
          { scenario: settings.scene, capacities: [...settings.pair] });
        if (token !== revision) return;
        stage.replaceChildren();
        playback = replay(stage, result, render);
      } catch (error) {
        if (token === revision) stage.replaceChildren(note(error.message), button('重试', render));
      } finally {
        if (token === revision) stage.style.minHeight = '';
      }
    }
    void render();
    return { element, dispose };
  }

  function replay(stage, data, rerun) {
    const length = data.trace.length;
    const model = { index: 1, speed: 1, interval_ms: 420 };
    const track = line('lr-track');
    const current = el('strong', 'lr-request');
    const row = line('lr-row', current, track);
    const pair = line('lr-duo');
    const summary = note('');
    summary.className = 'lr-summary';
    const actions = line('lr-actions');
    stage.append(row, pair, summary);
    const cards = data.trials.map(trial => {
      const title = el('strong', '', trial.capacity ? trial.capacity + ' 格缓存' : '不使用缓存');
      const outcome = el('b', 'lr-badge');
      const cells = line('lr-cells');
      const slots = Array.from({ length: trial.capacity }, () => {
        const cell = el('span', 'lr-cell'); cells.append(cell); return cell;
      });
      if (!trial.capacity) cells.append(note('每次都要从磁盘读。'));
      cells.style.setProperty('--cols', Math.min(8, Math.max(1, trial.capacity)));
      const hint = el('p', 'lr-explain');
      const hits = el('strong'), misses = el('strong'), pct = el('strong');
      const meter = el('progress'); meter.max = 100; meter.setAttribute('aria-label', title.textContent + '命中率');
      const totals = line('lr-totals', line('', '命中 ', hits), line('', '读盘 ', misses), line('', '命中率 ', pct));
      const card = line('lr-card', line('lr-row', title, outcome));
      card.append(line('lr-order', '刚用过', el('span', '', '最久没用')), cells, hint, totals, meter);
      pair.append(card);
      return { trial, card, slots, hint, hits, misses, pct, outcome, meter };
    });
    const chips = data.trace.map((id, i) => {
      const chip = button(String(id), () => playback.seek(i + 1));
      chip.setAttribute('aria-label', '第 ' + (i + 1) + ' 步，读取 ' + String(id));
      track.append(chip);
      return chip;
    });
    const draw = index => {
      const step = index ? data.trials[0].steps[index - 1] : null;
      current.textContent = step ? '读 ' + step.request : '准备读取';
      const start = Math.max(0, Math.min(index - 4, length - 7));
      chips.forEach((chip, i) => {
        chip.hidden = i < start || i >= start + 7;
        chip.setAttribute('aria-current', String(i === index - 1));
        chip.classList.toggle('past', i < index - 1);
      });
      cards.forEach(({ trial, card, slots, hint, hits, misses, pct, outcome, meter }) => {
        const s = trial.steps[index - 1];
        const h = s?.hits || 0, m = s?.misses || 0;
        const evict = s?.evicted != null;
        card.dataset.outcome = !s ? 'idle' : s.hit ? 'hit' : 'miss';
        outcome.textContent = !s ? '空缓存' : s.hit ? '命中' : evict ? '未命中 · 淘汰 ' + s.evicted : '未命中';
        slots.forEach((cell, i) => {
          const id = s?.after[i];
          cell.textContent = id === undefined ? '·' : String(id);
          cell.dataset.active = String(id !== undefined && i === 0);
          cell.dataset.empty = String(id === undefined);
        });
        const block = s && s.request;
        hint.textContent = !s ? '从空缓存开始。' : s.hit
          ? block + ' 已在缓存里，直接取用。' : !trial.capacity ? '读完不保留。'
          : evict ? '读入 ' + block + '，换掉最久没用的 ' + s.evicted + '。' : '从磁盘读入 ' + block + '，放进空位。';
        hits.textContent = h; misses.textContent = m; pct.textContent = rate(h, index);
        meter.value = index ? 100 * h / index : 0;
      });
      const [a, b] = data.trials;
      const left = a.steps[index - 1], right = b.steps[index - 1];
      const gap = (left?.misses || 0) - (right?.misses || 0);
      const prefix = index === length ? '最终结果' : '截至第 ' + index + ' 步';
      summary.textContent = prefix + '，' + (gap
        ? (gap > 0 ? b : a).capacity + ' 格比 ' + (gap > 0 ? a : b).capacity + ' 格少读了 ' + Math.abs(gap) + ' 次磁盘。'
        : '两边读盘次数相同。');
      if (left && left.hit !== right.hit && index !== length)
        summary.textContent += '块 ' + left.request + ' 还留在' + (left.hit ? '左边' : '右边') + '。';
    };
    const playback = window.TileFlowProcessVisuals.player(length, model, draw);
    const first = data.trials[0].steps.findIndex((step, i) => step.hit !== data.trials[1].steps[i].hit);
    if (first >= 0) actions.append(button('首次命中差异 · 第 ' + (first + 1) + ' 步', () => playback.seek(first + 1)));
    actions.append(button('查看最终结果', () => playback.seek(length)));
    actions.append(button('重新实测', rerun));
    const details = el('details', 'lr-details');
    details.append(el('summary', '', '完整顺序与磁盘块号'),
      note(data.trace.join(' → ')),
      note(data.logical_blocks.map(block => block.id + ' 对应物理块 ' + block.physical_block).join('　')));
    stage.append(playback.element, actions, note('回放临时磁盘的实际读取记录。每格存 4 KiB，按从左到右、逐行排列。'), details);
    playback.draw();
    return playback;
  }

  return { mount };
})();

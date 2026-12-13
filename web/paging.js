'use strict';

window.TileFlowPaging = (() => {
  const algorithms = {
    fifo: 'FIFO · 先进先出',
    lru: 'LRU · 最近最少使用',
    clock: 'CLOCK · 时钟',
    opt: 'OPT · 最优置换',
  };
  const scenes = {
    belady: {
      title: 'Belady 异常', caption: 'FIFO · 3 帧与 4 帧',
      text: '1 2 3 4 1 2 5 1 2 3 4 5', left: ['fifo', 3], right: ['fifo', 4],
    },
    locality: {
      title: '热点页留存', caption: 'FIFO 与 LRU',
      text: '1 2 3 1 4 1 2 1 5 1 2 3 1 4 1 2', left: ['fifo', 3], right: ['lru', 3],
    },
    second: {
      title: '时钟扫描与写回', caption: 'CLOCK 与 LRU',
      text: '1W 2 3 1 4 2W 5 1 3 4W 2 5', left: ['clock', 3], right: ['lru', 3],
    },
    future: {
      title: '最优策略下界', caption: 'LRU 与 OPT',
      text: '7 0 1 2 0 3 0 4 2 3 0 3 2', left: ['lru', 3], right: ['opt', 3],
    },
  };
  const capacityOptions = Array.from({ length: 8 }, (_, i) => [i + 1, (i + 1) + ' 帧']);
  const refLabel = ref => String(ref.page) + (ref.write ? 'W' : '');

  function element(tag, cls, ...children) {
    const node = document.createElement(tag);
    node.className = cls;
    node.append(...children);
    return node;
  }
  const row = (cls, ...children) => element('div', cls, ...children);
  function button(label, click, cls = 'lab-button') {
    const node = element('button', cls, label);
    node.type = 'button';
    node.onclick = click;
    return node;
  }
  function menu(label, choices, value, changed) {
    const select = element('select', '');
    select.setAttribute('aria-label', label);
    for (const [key, text] of choices) select.add(new Option(text, key));
    select.value = value;
    select.onchange = () => changed(select.value);
    return select;
  }
  function parse(text) {
    const terms = text.trim().split(/[\s,，、]+/);
    if (!text.trim() || terms.length > 64) throw Error('请输入 1 至 64 次访问。');
    return terms.map((term, i) => {
      if (!/^\d{1,3}[rw]?$/i.test(term)) throw Error('第 ' + (i + 1) + ' 项无效，请填写 0–999 的页号，可附 R 或 W。');
      return { page: parseInt(term, 10), write: /w$/i.test(term) };
    });
  }
  function preset(id) {
    const scene = scenes[id];
    const config = ([policy, capacity]) => ({ policy, capacity });
    return { scene: id, trace: parse(scene.text), left: config(scene.left), right: config(scene.right), index: null };
  }

  function mount(settings, request) {
    if (!settings.trace) Object.assign(settings, preset('belady'));
    let playback, active;
    const root = element('section', 'pg-lab');
    const stage = row('pg-stage');
    const choices = row('pg-presets');
    const meta = element('span', 'pg-meta');
    const edit = button('编辑访问串', () => {
      editor.hidden = !editor.hidden;
      edit.setAttribute('aria-expanded', String(!editor.hidden));
      if (!editor.hidden) { playback?.pause(); input.focus(); }
    });
    edit.setAttribute('aria-expanded', 'false');
    const input = element('input', '');
    input.setAttribute('aria-label', '页面访问串');
    input.autocomplete = 'off';
    input.maxLength = 512;
    input.spellcheck = false;
    const apply = element('button', 'button primary', '应用访问串');
    const error = element('p', 'pg-error');
    error.setAttribute('role', 'alert');
    const editor = element('form', 'pg-editor', row('', input, apply),
      element('p', 'pg-meta', '输入 1–64 次访问，用空格或逗号分隔。页号 0–999，直接写页号表示读，3W 表示写第 3 页。'), error);
    editor.hidden = true;
    editor.onsubmit = event => {
      event.preventDefault();
      try {
        const trace = parse(input.value);
        Object.assign(settings, { trace, scene: null, index: 1 });
        resetEditor();
        load();
      } catch (e) {
        error.textContent = e.message;
        input.focus();
      }
    };
    function resetEditor() {
      editor.hidden = true;
      edit.setAttribute('aria-expanded', 'false');
      error.textContent = '';
      input.value = settings.trace.map(refLabel).join(' ');
    }
    resetEditor();
    for (const [id, scene] of Object.entries(scenes)) {
      const option = button(scene.title, () => {
        Object.assign(settings, preset(id));
        resetEditor();
        load();
      }, 'pg-preset');
      option.dataset.preset = id;
      option.append(element('span', '', scene.caption));
      choices.append(option);
    }
    root.append(row('pg-heading', element('h2', '', '页面置换'), meta, edit), choices, editor, stage);

    function dispose() {
      active?.abort();
      active = null;
      playback?.dispose();
      playback = null;
    }
    async function load() {
      dispose();
      const controller = new AbortController();
      active = controller;
      for (const option of choices.children)
        option.setAttribute('aria-pressed', String(settings.scene === option.dataset.preset));
      const { trace, left, right } = settings;
      meta.textContent = '虚拟内存模拟 · ' + trace.length + ' 次访问';
      stage.style.minHeight = stage.offsetHeight + 'px';
      stage.setAttribute('aria-busy', 'true');
      stage.replaceChildren(element('p', 'lab-note', '计算页框变化…'));
      try {
        const data = await request('/api/experiments/paging', 'POST', { trace, left, right }, controller.signal);
        if (controller !== active) return;
        playback = replay(stage, data, settings, load);
      } catch (e) {
        if (controller === active) stage.replaceChildren(element('p', 'pg-error', e.message), button('重新加载', load));
      } finally {
        if (controller === active) {
          stage.style.minHeight = '';
          stage.setAttribute('aria-busy', 'false');
        }
      }
    }
    load();
    return { element: root, dispose };
  }

  function explanation(result, trace, index) {
    const step = result.steps[index - 1];
    if (!step) return '所有页框为空，等待第一次访问。';
    const ref = trace[index - 1];
    const frame = '帧 ' + (step.slot + 1);
    const action = step.writeback ? '先写回脏页 ' + step.evicted + '，再装入 ' + ref.page + '。'
      : '换出 ' + step.evicted + '，装入 ' + ref.page + '。';
    if (step.hit) {
      let effect = '保留原来的装入顺序。';
      if (result.policy === 'lru') effect = '更新为最近访问的页。';
      if (result.policy === 'clock') effect = '置访问位 R 为 1，指针不动。';
      if (result.policy === 'opt') effect = '页框内容保持原样。';
      return '页 ' + ref.page + ' 已在' + frame + '，' + (ref.write ? '写入并标脏。' : '') + effect;
    }
    if (step.evicted === null) return '将页 ' + ref.page + ' 装入空闲' + frame + (ref.write ? '，写入并标脏。' : '。');
    if (result.policy === 'clock') {
      const scan = step.cleared.length ? '清除帧 ' + step.cleared.map(n => n + 1).join('、') + ' 的 R 位。' : '';
      return scan + frame + ' 的 R 为 0，' + action;
    }
    if (result.policy === 'opt') {
      const next = trace.findIndex((ref, i) => i >= index && ref.page === step.evicted);
      const reason = next === -1 ? '后续不再访问' : '下一次访问最晚（第 ' + (next + 1) + ' 步）';
      return '页 ' + step.evicted + ' ' + reason + '。' + action;
    }
    const victim = step.evicted;
    if (result.policy === 'fifo') {
      const entered = result.steps.slice(0, index - 1).findLastIndex(s => !s.hit && s.frames[s.slot] === victim);
      return '最早装入的是页 ' + victim + '（第 ' + (entered + 1) + ' 步）。' + action;
    }
    const last = trace.slice(0, index - 1).findLastIndex(ref => ref.page === victim);
    return '页 ' + victim + ' 最久未用，上次在第 ' + (last + 1) + ' 步。' + action;
  }

  function comparisonCard(side, data, settings, reload, seek) {
    const result = data[side];
    const name = side === 'left' ? '左侧' : '右侧';
    const clock = result.policy === 'clock';
    function change(field, value) {
      settings[side][field] = value;
      settings.scene = null;
      reload();
    }
    const policy = menu(name + '算法', Object.entries(algorithms), result.policy, value => change('policy', value));
    const capacity = menu(name + '页框数', capacityOptions, result.capacity, value => change('capacity', Number(value)));
    const outcome = element('strong', 'pg-outcome');
    const frames = row('pg-frames');
    frames.style.setProperty('--frames', result.capacity);
    const cells = Array.from({ length: result.capacity }, (_, i) => {
      const label = element('span', 'pg-frame-label', '帧 ' + (i + 1));
      const page = element('strong', 'pg-page');
      const flags = element('span', 'pg-flags');
      const cell = row('pg-frame', label, page, flags);
      frames.append(cell);
      return { cell, label, page, flags };
    });
    const reason = element('p', 'pg-reason');
    const totals = row('pg-totals');
    const metrics = {};
    for (const [key, label] of Object.entries({faults: '缺页', hits: '命中', replacements: '置换', writebacks: '写回', rate: '缺页率'})) {
      metrics[key] = element('strong', '');
      totals.append(row('', element('span', '', label), metrics[key]));
    }
    const strip = row('pg-strip');
    const ticks = result.steps.map((step, i) => {
      const type = step.hit ? '命中' : step.writeback ? '缺页并写回' : '缺页';
      const mark = button('', () => seek(i + 1), '');
      mark.title = '第 ' + (i + 1) + ' 步 · ' + refLabel(data.trace[i]) + ' · ' + type;
      mark.setAttribute('aria-label', mark.title);
      mark.dataset.type = step.hit ? 'hit' : step.writeback ? 'writeback' : 'fault';
      strip.append(mark);
      return mark;
    });
    const card = row('pg-card', row('pg-config', policy, capacity, outcome), frames, reason, strip, totals);
    card.dataset.side = side;
    function draw(index) {
      const step = result.steps[index - 1];
      card.dataset.outcome = !step ? 'empty' : step.hit ? 'hit' : step.writeback ? 'writeback' : 'fault';
      outcome.textContent = !step ? '空内存' : step.hit ? '命中' : step.writeback ? '缺页 · 写回' : '缺页';
      cells.forEach(({ cell, label, page, flags }, i) => {
        const value = step?.frames[i];
        const hand = clock && (step?.hand ?? 0) === i;
        const dirty = !!step?.dirty[i];
        cell.dataset.active = String(i === step?.slot);
        cell.dataset.empty = String(value == null);
        cell.dataset.hand = String(hand);
        label.textContent = (hand ? '↓ ' : '') + '帧 ' + (i + 1);
        page.textContent = value ?? '·';
        flags.textContent = [clock && value != null ? 'R' + Number(step.bits[i]) : '', dirty ? '脏' : ''].filter(Boolean).join(' ');
        flags.dataset.dirty = String(dirty);
        cell.title = [label.textContent, value == null ? '空闲' : '页 ' + value, hand && '下次扫描起点', dirty && '已修改'].filter(Boolean).join(' · ');
      });
      reason.textContent = explanation(result, data.trace, index);
      ticks.forEach((mark, i) => {
        mark.classList.toggle('visited', i < index);
        mark.classList.toggle('current', i === index - 1);
      });
      for (const key of ['hits', 'faults', 'replacements', 'writebacks']) metrics[key].textContent = step?.[key] ?? 0;
      metrics.rate.textContent = step ? (100 * step.faults / index).toFixed(1) + '%' : '—';
    }
    return { card, draw };
  }

  function frameHistory(data, seek) {
    const details = element('details', 'pg-summary', element('summary', '', '逐步页框表'));
    const table = element('table', 'pg-grid pg-history');
    const head = table.createTHead().insertRow();
    head.append(element('th', '', '访问页'));
    data.trace.forEach((ref, i) => {
      const jump = button(refLabel(ref), () => seek(i + 1), '');
      jump.setAttribute('aria-label', '跳转至第 ' + (i + 1) + ' 步');
      head.append(element('th', '', jump));
    });
    for (const run of [data.left, data.right]) {
      const body = table.createTBody();
      const header = body.insertRow();
      header.append(element('th', '', run.policy.toUpperCase() + ' · ' + run.capacity + ' 帧'));
      for (const step of run.steps) {
        const type = step.hit ? '命中' : step.writeback ? '写回' : '缺页';
        header.append(element('td', step.hit ? 'pg-resident' : step.writeback ? 'pg-written' : 'pg-loaded', type));
      }
      for (let frame = 0; frame < run.capacity; ++frame) {
        const line = body.insertRow();
        line.append(element('th', '', '帧 ' + (frame + 1)));
        for (const step of run.steps) {
          const cell = line.insertCell();
          cell.textContent = (step.frames[frame] ?? '·') + (step.dirty[frame] ? '*' : '');
          if (frame === step.slot) cell.classList.add('pg-accessed');
        }
      }
    }
    const scroll = row('pg-scroll', table);
    const guide = element('p', 'pg-meta', '每列是一次访问后的页框。描边表示本次访问，* 表示脏页。点页号可跳转。');
    details.append(guide, scroll);
    function draw(index) {
      if (!details.open) return;
      for (const line of table.rows) {
        line.querySelector('.pg-cursor')?.classList.remove('pg-cursor');
        if (index) line.cells[index].classList.add('pg-cursor');
      }
      const cursor = head.cells[index];
      scroll.scrollLeft = cursor.offsetLeft - (scroll.clientWidth - cursor.offsetWidth) / 2;
    }
    return { details, draw };
  }

  function capacitySummary(data) {
    const grid = element('table', 'pg-grid');
    grid.setAttribute('aria-label', '完整访问串在不同页框数下的缺页次数');
    const header = grid.createTHead().insertRow();
    header.append(element('th', '', '算法'));
    for (let n = 1; n <= 8; ++n) header.append(element('th', '', n + ' 帧'));
    const body = grid.createTBody();
    for (const policy of Object.keys(algorithms)) {
      const numbers = data.curves[policy];
      const line = body.insertRow();
      line.append(element('th', '', policy.toUpperCase()));
      numbers.forEach((value, i) => {
        const cell = line.insertCell();
        cell.textContent = value;
        cell.style.setProperty('--level', String(0.04 + value / data.trace.length * 0.30));
        if (i && value > numbers[i - 1]) {
          cell.className = 'pg-increase';
          cell.textContent = '↑ ' + value;
          cell.title = '增加 1 帧，多 ' + (value - numbers[i - 1]) + ' 次缺页';
        }
        if ([data.left, data.right].some(c => c.policy === policy && c.capacity === i + 1)) cell.classList.add('pg-chosen');
      });
    }
    const text = element('p', 'pg-meta', '描边对应当前两组方案。↑ 表示增加一帧后缺页次数上升。OPT 使用未来访问，给出同等页框数下的缺页下界。');
    const details = element('details', 'pg-summary', element('summary', '', '完整访问串 · 1–8 帧缺页对照'), row('pg-scroll', grid), text);
    return details;
  }

  function replay(stage, data, settings, reload) {
    const { trace, left, right } = data;
    const length = trace.length;
    const firstDifference = left.steps.findIndex((s, i) => s.hit !== right.steps[i].hit);
    const firstEviction = left.steps.findIndex((s, i) => s.evicted != null || right.steps[i].evicted != null);
    const firstWrite = left.steps.findIndex((s, i) => s.writeback || right.steps[i].writeback);
    const keyStep = settings.scene === 'second' ? firstWrite : firstDifference;
    const model = { index: settings.index ?? Math.max(1, (keyStep < 0 ? firstEviction : keyStep) + 1), speed: settings.speed ?? 1, interval_ms: 850 };
    const seek = i => playback.seek(i);
    const history = frameHistory(data, seek);
    history.details.ontoggle = () => history.draw(model.index);
    const track = row('pg-track');
    const current = element('strong', 'pg-current');
    const chips = trace.map((ref, i) => {
      const chip = button(refLabel(ref), () => seek(i + 1), '');
      chip.setAttribute('aria-label', '第 ' + (i + 1) + ' 步，' + (ref.write ? '写' : '读') + '页 ' + ref.page);
      chip.dataset.write = String(ref.write);
      track.append(chip);
      return chip;
    });
    const cards = ['left', 'right'].map(side => comparisonCard(side, data, settings, reload, seek));
    const summary = element('strong', 'pg-delta');
    const legend = row('pg-legend', element('span', 'pg-hit', '命中'), element('span', 'pg-fault', '缺页'), element('span', 'pg-writeback', '缺页并写回'));
    const actions = row('pg-actions');
    if (firstDifference >= 0) actions.append(button('首次命中差异', () => seek(firstDifference + 1)));
    if (firstWrite >= 0) actions.append(button('首次写回', () => seek(firstWrite + 1)));
    actions.append(button('查看最终结果', () => seek(length)));
    const playback = window.TileFlowProcessVisuals.player(length, model, index => {
      settings.index = index;
      settings.speed = model.speed;
      const ref = trace[index - 1];
      current.textContent = ref ? (ref.write ? '写入页 ' : '读取页 ') + ref.page : '准备访问';
      for (const [i, chip] of chips.entries()) chip.setAttribute('aria-current', String(i + 1 === index));
      const active = chips[Math.max(0, index - 1)];
      track.scrollLeft = active.offsetLeft - (track.clientWidth - active.offsetWidth) / 2;
      for (const card of cards) card.draw(index);
      history.draw(index);
      const a = left.steps[index - 1]?.faults ?? 0, b = right.steps[index - 1]?.faults ?? 0;
      const prefix = index === length ? '最终结果' : '第 ' + index + ' 步';
      if (index === length && left.policy === right.policy && (a - b) * (left.capacity - right.capacity) > 0) {
        summary.textContent = 'Belady 异常 · ' + left.policy.toUpperCase() + ' 增加 ' + Math.abs(left.capacity - right.capacity) + ' 帧，反而多缺页 ' + Math.abs(a - b) + ' 次';
      } else if (a === b) {
        summary.textContent = prefix + ' · 两组缺页次数相同';
      } else {
        const fewer = a < b ? left : right;
        summary.textContent = prefix + ' · ' + fewer.policy.toUpperCase() + '（' + fewer.capacity + ' 帧）少 ' + Math.abs(a - b) + ' 次缺页';
      }
    });
    const panels = [row('pg-sequence', current, track), row('pg-pair', ...cards.map(c => c.card)),
      row('pg-decision', summary, legend), playback.element, actions];
    if (left.policy === 'clock' || right.policy === 'clock')
      panels.push(element('p', 'pg-meta', '↓ 指向下次扫描起点。R1 会被清零并跳过，R0 可置换。写入标记为脏，换出时计一次写回。'));
    panels.push(row('pg-insights', history.details, capacitySummary(data)));
    stage.replaceChildren(...panels);
    playback.draw();
    return playback;
  }
  return { mount };
})();

'use strict';

window.TileFlowBuffer = (() => {
  const scenarios = {
    full: ['生产更快', '生产者先填满 5 格。观察它何时停下，又是谁让它继续放入产品。'],
    empty: ['消费更快', '消费者先到。队列中没有产品时，它会睡眠，直到生产者放入产品。'],
    multi: ['两组并发', '两名生产者、两名消费者共用 5 格。互斥锁让每次只有一个线程能修改队列。']
  };
  const labels = {start:'线程就绪',put:'放入产品',take:'取出产品',full:'队满 · 生产者等待',
    empty:'队空 · 消费者等待',wake:'线程唤醒'};
  const tag = n => '#' + String(n).padStart(2, '0');
  function describe(f) {
    const place = '第 ' + (f.slot + 1) + ' 格';
    switch (f.event) {
      case 'start': return '线程已就绪。产品从第 1 格开始写入，先放入的先取出。';
      case 'put': return f.actor + ' 把产品 ' + tag(f.item) + ' 放入' + place + '。';
      case 'take': return f.actor + ' 从' + place + ' 取走产品 ' + tag(f.item) + '，腾出一个空位。';
      case 'full': return '没有空位，' + f.actor + ' 释放互斥锁并等待，已有产品不会被覆盖。';
      case 'empty': return '没有产品，' + f.actor + ' 释放互斥锁并等待，直到有新产品入队。';
      case 'wake': return f.peer + (f.actor.startsWith('P') ? ' 腾出空位' : ' 放入产品') +
        '，唤醒 ' + f.actor + '。' + f.actor + ' 已重新获得锁，可以继续' + (f.actor.startsWith('P') ? '放入' : '取出') + '。';
    }
  }

  function mount({request, button, el, controls, note}) {
    const element = el('section', undefined, 'lab-section pc-lab');
    let state, shown, choice = 'full', frames = [], viewed = null, pending, timer, disposed = false;
    const start = button('开始实验', () => sync(true), 'button primary');
    const options = controls();
    const picks = Object.entries(scenarios).map(([id, [label]]) => {
      const b = button(label, () => { choice = id; viewed = null; show(); });
      options.append(b);
      return [id, b];
    });
    const toolbar = controls(options, start);
    toolbar.classList.add('pc-toolbar');
    const error = note(''); error.hidden = true; error.setAttribute('role', 'alert');
    const board = el('div', undefined, 'pc-board');
    const title = el('strong'), counts = el('span'), stamp = el('small');
    const heading = controls(title, counts, stamp);
    heading.classList.add('pc-heading');
    const message = el('p');
    message.setAttribute('role', 'status');
    const flow = el('div', undefined, 'pc-flow');
    const producers = el('div', undefined, 'pc-team pc-produce');
    const consumers = el('div', undefined, 'pc-team pc-consume');
    const ring = el('div', undefined, 'pc-ring');
    const ringTitle = el('strong'), slots = el('div', undefined, 'pc-slots');
    const wrap = el('div', '第 5 格后回到第 1 格', 'pc-wrap');
    ring.append(ringTitle, slots, wrap);
    function arrow(label, side) {
      const link = el('div', undefined, 'pc-arrow ' + side);
      link.append(el('span', label), el('i'), el('b'));
      return link;
    }
    const put = arrow('放入', 'pc-produce'), take = arrow('取出', 'pc-consume');
    flow.append(producers, put, ring, take, consumers);
    const output = el('div', undefined, 'pc-output');
    board.append(heading, flow, message, output);

    const history = el('div', undefined, 'pc-history');
    const position = el('span');
    const seek = el('input'); seek.type = 'range'; seek.min = 0; seek.step = 1;
    seek.setAttribute('aria-label', '回看实验步骤');
    function go(i) {
      viewed = i === null ? null : Math.max(0, Math.min(frames.length - 1, i));
      draw();
    }
    const current = () => viewed ?? frames.length - 1;
    const prev = button('上一步', () => go(current() - 1));
    const next = button('下一步', () => go(current() + 1));
    const back = button('返回结果', () => go(null));
    const wait = button('查看等待', () => go(frames.findIndex(f => f.event === 'full' || f.event === 'empty')));
    const wake = button('查看唤醒', () => {
      const step = frames[current()];
      const waiting = step && ['full','empty'].includes(step.event);
      const index = frames.findIndex((f, i) => f.event === 'wake' &&
        (!waiting || (i > current() && f.actor === step.actor)));
      if (index >= 0) go(index);
    });
    seek.oninput = () => go(Number(seek.value));
    const jumps = controls(position, wait, wake, back);
    jumps.classList.add('pc-jumps');
    history.append(jumps, controls(prev, seek, next));
    const hint = note('回看只改变当前页面。服务器上的独立实验线程会继续运行，其他设备可以同步观看。');
    element.append(toolbar, error, board, history, hint);

    function team(node, workers, isProducer, f) {
      const label = isProducer ? '生产者' : '消费者';
      const operation = isProducer ? '放入' : '取出';
      const list = workers.filter(w => w.name.startsWith(isProducer ? 'P' : 'C'));
      node.replaceChildren(el('strong', label), ...list.map(w => {
        const box = el('div', undefined, 'pc-worker');
        const active = f?.actor === w.name;
        const status = {waiting:isProducer ? '等空位' : '等产品', awake:'已唤醒', done:'已完成',
          ready:active ? (operation + ' ' + tag(f.item)) : '准备中'}[w.status];
        box.dataset.status = w.status;
        box.classList.toggle('pc-active', active);
        const name = el('b', w.name);
        const detail = el('small', w.tid ? 'TID ' + w.tid : '独立线程');
        box.append(controls(name, el('span', status)), el('div', '已' + operation + ' ' + w.count + ' 件'), detail);
        return box;
      }));
    }

    function show() {
      frames = state?.scenario === choice ? state.frames : [];
      start.disabled = !state || state.running || !error.hidden;
      start.textContent = state?.running ? '实验进行中…' : frames.length ? '再运行一次' : '开始实验';
      for (const [id, b] of picks) {
        b.disabled = !!state?.running;
        b.setAttribute('aria-pressed', String(choice === id));
      }
      history.hidden = !frames.length;
      wait.hidden = !frames.some(f => f.event === 'full' || f.event === 'empty');
      wake.hidden = !frames.some(f => f.event === 'wake');
      draw();
    }

    function draw() {
      const i = current(), f = frames[i], replay = viewed !== null;
      const total = f ? state.total : choice === 'multi' ? 12 : 10;
      const complete = f?.consumed === total;
      position.textContent = (replay ? '回看' : complete ? '实验记录' : '实时过程') + ' · ' + (i+1) + ' / ' + frames.length + ' 步';
      seek.max = Math.max(0, frames.length - 1);
      seek.value = Math.max(0, i);
      seek.disabled = frames.length < 2;
      prev.disabled = i <= 0;
      next.disabled = i >= frames.length - 1;
      back.hidden = !replay;
      back.textContent = state?.running ? '跟随最新' : '返回结果';

      // A different device can advance the experiment while this viewer is
      // inspecting a step. Only the seek bar should change in that case.
      wake.disabled = ['full','empty'].includes(f?.event) &&
        !frames.some((step, n) => n > i && step.event === 'wake' && step.actor === f.actor);
      const key = [state?.run, choice, i, replay].join(':');
      if (shown === key) return;
      shown = key;
      const workers = f?.workers || (choice === 'multi' ? ['P1','P2','C1','C2'] : ['P1','C1'])
        .map(name => ({name, status:'ready', count:0}));
      const cells = f?.slots || Array(5).fill(0);
      const used = (f?.produced || 0) - (f?.consumed || 0);
      const waiting = workers.filter(w => w.status === 'waiting');
      const active = f?.event === 'wake' ? frames[i-1] : f;
      const takes = frames.slice(0, i + 1).filter(frame => frame.event === 'take');
      const fifo = takes.every((frame, n) => frame.item === n + 1);
      board.dataset.stage = complete ? 'done' : waiting.length ? 'wait' : f?.event || 'preview';
      title.textContent = !f ? (state?.running ? '启动中' : '实验预览') : complete ? '全部完成' : labels[f.event];
      counts.textContent = '已生产 ' + (f?.produced || 0) + ' / ' + total + '　已消费 ' + (f?.consumed || 0) + ' / ' + total;
      stamp.textContent = f ? (replay ? '回看' : complete ? '用时' : '事件时间') + ' · ' + (f.ms / 1000).toFixed(1) + ' 秒' : '';
      team(producers, workers, true, f);
      team(consumers, workers, false, f);
      for (const [line, event, prefix] of [[put,'put','P'], [take,'take','C']]) {
        const moved = active?.event === event;
        if (moved) line.children[1].replaceWith(el('i'));
        line.classList.toggle('pc-moving', moved);
        const blocked = waiting.some(w => w.name.startsWith(prefix));
        line.classList.toggle('pc-blocked', blocked);
        line.lastChild.textContent = moved ? tag(active.item) : blocked ? '等待' : '';
      }
      ringTitle.textContent = '循环缓冲区　' + used + ' / ' + cells.length + ' 格';
      slots.replaceChildren(...cells.map((item, n) => {
        const cell = el('div', undefined, 'pc-slot');
        const read = !complete && used > 0 && n === f.read;
        const write = (f?.produced ?? 0) < total && used < cells.length && n === (f?.write ?? 0);
        cell.classList.toggle('pc-read', read);
        cell.classList.toggle('pc-write', write);
        cell.classList.toggle('pc-filled', !!item);
        if (active?.slot === n) cell.classList.add('pc-' + active.event);
        cell.append(el('small', '格 ' + (n + 1)), el('b', item ? tag(item) : '空'),
          el('span', read ? '下次取' : write ? '下次放' : ''));
        return cell;
      }));
      wrap.classList.toggle('pc-wrapped', active?.slot === cells.length - 1);
      message.textContent = complete ? (fifo ? total + ' 件产品按入队顺序全部取出，缓冲区已清空。' : '消费顺序异常，请核对下方编号。')
        : f ? describe(f) : scenarios[choice][1];
      output.replaceChildren(el('span', '取出顺序'), ...takes.map(t => el('b', tag(t.item))));
      if (!takes.length) output.append(el('small', '等待第一件产品'));
    }

    async function sync(launch = false) {
      clearTimeout(timer);
      pending?.abort();
      const controller = pending = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      if (launch) {
        start.disabled = true;
        for (const [, b] of picks) b.disabled = true;
      }
      try {
        const next = await request('/api/producer-consumer', launch ? 'POST' : 'GET',
          launch ? {scenario:choice} : undefined, controller.signal);
        if (disposed || pending !== controller) return;
        const fresh = launch || !state || state.run !== next.run || state.scenario !== next.scenario;
        const redraw = fresh || state.frames.length !== next.frames.length || state.running !== next.running || !error.hidden;
        if (fresh) { viewed = null; choice = next.scenario || 'full'; }
        state = next;
        error.hidden = true;
        if (redraw) show();
      } catch (e) {
        if (disposed || pending !== controller) return;
        error.hidden = false; start.disabled = true;
        error.textContent = e.name === 'AbortError' ? '读取超时，正在重新连接…' : e.message;
      } finally {
        clearTimeout(timeout);
        if (!disposed && pending === controller) {
          pending = null;
          timer = setTimeout(() => sync(), !error.hidden || state?.running ? 300 : 1800);
        }
      }
    }
    show();
    sync();
    return {element, dispose() { disposed = true; clearTimeout(timer); pending?.abort(); }};
  }
  return {mount};
})();

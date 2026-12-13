'use strict';

window.TileFlowDeadlock = (() => {
  const scenarios = {pair:'两线程死锁', triple:'三线程死锁', wait:'普通等待'};
  const events = {
    allocated:'分配资源', waiting:'等待', detected:'发现死锁', rollback:'解除死锁',
    acquired:'获得资源', released:'完成', retry:'重新执行', finished:'全部完成'
  };
  const resource = id => 'ABC'[id - 1];
  const thread = id => 'T' + id;
  const chain = loop => [...loop, loop[0]].map(thread).join(' → ');

  function explain(f, hit) {
    const actor = thread(f.actor), task = f.tasks[f.actor - 1];
    switch (f.event) {
      case 'allocated': return '每个线程先拿到一份独占资源。接下来观察谁在等待谁。';
      case 'waiting': return actor + ' 需要的 ' + resource(task.want) + ' 在 ' + thread(task.wait_for) + ' 手里。等待还没有形成环。';
      case 'detected': return '等待成环，所有环内线程都无法前进。系统将回退环中编号最大的 ' + thread(f.victim) + '。';
      case 'rollback': return actor + ' 已撤销请求，释放 ' + hit.tasks[f.actor - 1].held.map(resource).join('、') + '。等待环已断开，其他线程可以继续。';
      case 'acquired': return actor + ' 拿到了所需资源，正在执行。';
      case 'released': return actor + ' 已完成并释放资源，等待它的线程可以继续。';
      case 'retry': return '其余线程已完成，' + actor + ' 重新拿到所需资源并执行。';
      case 'finished': return hit
        ? '系统回退了 ' + thread(f.victim) + '，打破等待环。重试成功，所有线程都已完成，资源全部释放。'
        : '等待没有形成环，资源释放后线程依次完成，全程无需回退。';
    }
  }

  function mount({request, button, el, controls, note}) {
    const element = el('section', undefined, 'lab-section deadlab');
    const start = button('开始实验', () => sync(true), 'button primary');
    const options = controls();
    options.classList.add('dead-options');
    const picks = Object.entries(scenarios).map(([id, name]) => {
      const b = button(name, () => { choice = id; show(); });
      options.append(b);
      return [id, b];
    });
    const toolbar = controls(options, start);
    toolbar.classList.add('dead-toolbar');
    const error = note(''); error.hidden = true; error.setAttribute('role', 'alert');
    const board = el('div', undefined, 'dead-board');
    const status = el('strong'), trail = el('span'), clock = el('span');
    const headline = controls(status, trail, clock);
    headline.classList.add('dead-head');
    const message = el('p');
    message.setAttribute('role', 'status');
    const cards = el('div', undefined, 'dead-cards');
    board.append(headline, cards, message);
    const steps = el('div', undefined, 'dead-steps');
    const history = el('div', undefined, 'dead-history');
    const heading = el('strong');
    const jump = button('查看死锁瞬间', () => {
      viewed = viewed === null ? state.frames.findIndex(f => f.event === 'detected') : null;
      show();
    });
    history.append(controls(heading, jump), steps);
    const hint = note('T1 → T2 表示 T1 在等 T2。每份资源只能由一个线程持有。实验使用独立的服务器线程和资源。');
    element.append(toolbar, error, board, history, hint);

    let state, choice = 'pair', viewed = null, timer, pending, disposed = false;
    function card(t, n, loop) {
      const box = el('div', undefined, 'dead-task');
      const tag = el('span', 'T' + t.id);
      const row = controls(tag, el('strong', '线程 ' + t.id));
      if (t.tid) row.append(el('small', 'TID ' + t.tid));
      const held = el('div', undefined, 'dead-held');
      const need = t.id % n + 1;
      let detail;
      if (!t.status) {
        held.append(el('span', '先取'), el('b', resource(t.id)));
        if (choice === 'wait' && t.id === n) detail = '用完就释放，无需其他资源';
        else detail = '再申请 ' + resource(need);
      } else {
        held.append(el('span', t.held.length ? '持有' : '已释放全部资源'));
        for (const r of t.held) held.append(el('b', resource(r)));
        detail = ({
          holding: choice === 'wait' && t.id === n ? '正在使用 B，随后释放' : '准备申请 ' + resource(need),
          waiting: t.wait_for ? '等 ' + thread(t.wait_for) + ' 释放 ' + resource(t.want) : resource(t.want) + ' 已空闲，即将获得',
          rollback: '已回退，等待重试', working:'执行中', done:'已完成'
        })[t.status];
      }
      box.dataset.status = loop.includes(t.id) ? 'danger' : t.status || 'preview';
      box.append(row, held, el('p', detail));
      return box;
    }
    function show() {
      const running = !!state?.running;
      const frames = state?.scenario === choice ? state.frames : [];
      const f = frames[viewed ?? frames.length - 1];
      const hit = frames.find(frame => frame.event === 'detected');
      const replay = viewed !== null;
      start.disabled = !state || running || !error.hidden;
      start.textContent = running ? '实验进行中…' : f ? '再运行一次' : '开始实验';
      for (const [id, b] of picks) {
        b.disabled = running;
        b.setAttribute('aria-pressed', String(choice === id));
      }
      const count = choice === 'triple' ? 3 : 2;
      const tasks = f?.tasks || Array.from({length:count}, (_, i) => ({id:i + 1}));
      const loop = f?.cycle || [];
      const done = f?.event === 'finished';
      const edges = tasks.filter(t => t.wait_for).map(t => thread(t.id) + ' → ' + thread(t.wait_for));
      board.dataset.stage = loop.length ? 'danger' : done || f?.victim ? 'safe' : edges.length ? 'waiting' : 'normal';
      status.textContent = !f ? (running ? '正在分配' : '实验预览') : loop.length ? '检测到死锁'
        : done ? (hit ? '死锁已解除' : '无死锁') : f.victim ? '等待环已解除' : edges.length ? '等待中 · 无环' : '正常执行';
      trail.textContent = loop.length ? chain(loop) : done && hit ? '曾出现 ' + chain(hit.cycle)
        : edges.length ? edges.join('　') : f ? '无等待关系' : scenarios[choice];
      clock.textContent = f ? (replay ? '回看' : done ? '用时' : '事件时间') + ' · ' + (f.ms / 1000).toFixed(1) + ' 秒' : '';
      message.textContent = f ? explain(f, hit) : running ? '正在启动服务器线程…' : choice === 'wait'
        ? 'T1 等待 T2，T2 可以自行完成。观察系统是否会误判。'
        : '每个线程都需要两份资源。启动后，观察系统如何发现循环等待并自动解除。';
      cards.replaceChildren(...tasks.map(t => card(t, count, loop)));
      history.hidden = !frames.length;
      heading.textContent = running ? '实时过程' : '实验过程 · 点击任一步回看';
      jump.hidden = running || (!hit && !replay);
      jump.textContent = replay ? '返回结果' : '查看死锁瞬间';
      steps.replaceChildren(...frames.map((item, i) => {
        const label = ['waiting','released','acquired','retry'].includes(item.event) ? thread(item.actor) + ' ' : '';
        const b = button(label + events[item.event], () => { viewed = i === frames.length - 1 ? null : i; show(); });
        b.prepend(el('small', (item.ms / 1000).toFixed(1) + 's'));
        b.disabled = running;
        b.dataset.event = item.event;
        b.setAttribute('aria-pressed', String(item === f));
        return b;
      }));
    }
    // Only one request in flight. A late poll must never replace a newer run.
    async function sync(launch = false) {
      clearTimeout(timer);
      if (pending) {
        if (!launch) return;
        pending.abort();
      }
      const controller = pending = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      if (launch) {
        start.disabled = true;
        for (const [, b] of picks) b.disabled = true;
      }
      try {
        const next = await request('/api/deadlock', launch ? 'POST' : 'GET',
          launch ? {scenario:choice} : undefined, controller.signal);
        if (disposed || controller !== pending) return;
        const fresh = !state || state.run !== next.run || launch || state.scenario !== next.scenario;
        const redraw = fresh || state.frames.length !== next.frames.length || state.running !== next.running || !error.hidden;
        if (fresh) {
          viewed = null;
          choice = next.scenario || 'pair';
        }
        state = next;
        error.hidden = true;
        if (redraw) show();
      } catch (e) {
        if (disposed || controller !== pending) return;
        error.hidden = false;
        error.textContent = e.name === 'AbortError' ? '读取超时，正在重新连接…' : e.message;
        start.disabled = true;
      } finally {
        clearTimeout(timeout);
        if (!disposed && controller === pending) {
          pending = null;
          timer = setTimeout(() => sync(), !error.hidden || state?.running ? 400 : 1800);
        }
      }
    }
    show();
    sync();
    return {element, dispose() { disposed = true; clearTimeout(timer); pending?.abort(); }};
  }
  return {mount};
})();

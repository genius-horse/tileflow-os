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
      case 'rollback': {
        const prior = hit.tasks.find(t => t.id === f.actor);
        return actor + ' 撤销了对 ' + resource(prior.want) + ' 的申请，释放了 ' +
          prior.held.map(resource).join('、') + '。等待环已断开，其他线程可以继续。';
      }
      case 'acquired': return actor + ' 拿到了所需资源，正在执行。';
      case 'released': return actor + ' 已完成并释放资源，等待它的线程可以继续。';
      case 'retry': return '其余线程已完成，' + actor + ' 重新拿到所需资源并执行。';
      case 'finished': return hit
        ? '系统回退了 ' + thread(f.victim) + '，打破等待环。重试成功，所有线程都已完成，资源全部释放。'
        : '等待没有形成环，资源释放后线程依次完成，全程无需回退。';
    }
  }

  function svg(tag, attrs = {}, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Alternating the resources and threads around the perimeter keeps all three
  // scenarios crossing-free, including when a request becomes a grant.
  function drawGraph(graph, tasks, frame, hit, compact) {
    const triple = tasks.length === 3;
    const width = compact ? 332 : 600, height = compact && triple ? 412 : 296;
    const x = compact ? 64 : triple ? 70 : 110, y = 58;
    const right = width - x, bottom = height - y;
    // Node order is A, T1, B, T2, [C, T3]. Only the layout is predefined.
    const positions = !triple ? [[x,y],[right,y],[right,bottom],[x,bottom]]
      : compact ? [[x,y],[right,y],[right,height/2],[right,bottom],[x,bottom],[x,height/2]]
      : [[x,y],[width/2,y],[right,y],[right,bottom],[width/2,bottom],[x,bottom]];
    const nodes = {}, owners = new Map(), cycle = new Set(frame?.cycle);
    const edges = svg('g'), vertices = svg('g'), descriptions = [];
    graph.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    for (const t of tasks) {
      nodes[resource(t.id)] = positions[2 * t.id - 2];
      nodes[thread(t.id)] = positions[2 * t.id - 1];
      for (const r of t.held) owners.set(r, t.id);
    }

    function connect(from, to, request, inCycle, cut = false) {
      const [ax, ay] = nodes[from], [bx, by] = nodes[to];
      const horizontal = ay === by;
      const dx = Math.sign(bx - ax), dy = Math.sign(by - ay);
      const inset = name => name.startsWith('T') ? 42 : horizontal ? 52 : 35;
      const x1 = ax + dx * inset(from), y1 = ay + dy * inset(from);
      const x2 = bx - dx * inset(to), y2 = by - dy * inset(to);
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      if (cut) {
        // A cut is a historical annotation only. No arrow remains in the graph.
        const mark = svg('g', {class:'dead-cut', transform:'translate(' + mx + ' ' + my + ')'});
        mark.append(svg('circle', {r:11}), svg('path', {d:'M-4 -4L4 4M4 -4L-4 4'}),
          svg('text', {y:horizontal ? 30 : 5, x:horizontal ? 0 : (mx < width/2 ? 40 : -40)}, request ? '已撤销' : '已释放'));
        edges.append(mark);
        return;
      }
      const label = request ? '申请' : '分配';
      const description = request ? from + ' 申请 ' + to : from + ' 分配给 ' + to;
      descriptions.push(description);
      const edge = svg('g', {class:'dead-edge ' + (request ? 'request' : 'grant') + (inCycle ? ' cycle' : '')});
      edge.append(svg('title', {}, description),
        svg('line', {x1, y1, x2:x2 - dx * 9, y2:y2 - dy * 9}),
        svg('path', {d:'M0 0L-13 -6L-13 6Z', transform:'translate(' + x2 + ' ' + y2 + ') rotate(' + Math.atan2(dy,dx)*180/Math.PI + ')'}),
        svg('text', {x:mx + (horizontal ? 0 : mx < width/2 ? 25 : -25), y:my + (horizontal ? -10 : 5)}, label));
      edges.append(edge);
    }

    function vertex(name, detail, style, tid) {
      const [cx, cy] = nodes[name];
      const isThread = name.startsWith('T');
      const title = isThread ? name : '资源 ' + name;
      const group = svg('g', {class:'dead-node ' + style, transform:'translate(' + cx + ' ' + cy + ')'});
      const description = title + ' ' + detail + (tid ? ' · TID ' + tid : '');
      descriptions.push(description);
      group.append(svg('title', {}, description),
        isThread ? svg('circle', {r:39}) : svg('rect', {x:-49, y:-32, width:98, height:64, rx:11}),
        svg('text', {y:-4, class:'dead-name'}, title), svg('text', {y:17}, detail));
      vertices.append(group);
    }

    for (const t of tasks) {
      const active = cycle.has(t.id);
      for (const r of t.held) {
        const inLoop = active && tasks.some(w => cycle.has(w.id) && w.want === r);
        connect(resource(r), thread(t.id), false, inLoop);
      }
      if (t.want) connect(thread(t.id), resource(t.want), true, active);
      const holder = owners.get(t.id);
      const freed = frame?.event === 'rollback' && hit.tasks.some(w => w.id === frame.actor && w.held.includes(t.id));
      vertex(resource(t.id), holder ? thread(holder) + ' 持有' : freed ? '刚释放' : '空闲',
        holder && cycle.has(holder) ? 'danger' : holder ? 'owned' : 'free');
      const detail = t.want ? '申请 ' + resource(t.want) : ({
        holding:'已持有', rollback:'已回退', working:'执行中', done:'已完成'
      })[t.status] || t.plan;
      vertex(thread(t.id), detail, active ? 'danger' : t.status || 'preview', t.tid);
    }
    if (frame?.event === 'rollback') {
      const prior = hit.tasks.find(t => t.id === frame.actor);
      if (prior.want) connect(thread(prior.id), resource(prior.want), true, false, true);
      for (const r of prior.held) connect(resource(r), thread(prior.id), false, false, true);
    }
    graph.setAttribute('aria-label', '资源分配图。' + descriptions.join('。'));
    graph.replaceChildren(edges, vertices);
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
    const diagram = el('div', undefined, 'dead-diagram');
    const graph = svg('svg', {role:'img', class:'dead-graph'});
    const canvas = el('div', undefined, 'dead-canvas');
    canvas.append(graph);
    const panel = el('div', undefined, 'dead-info');
    const key = el('div', undefined, 'dead-key');
    for (const [kind, label] of [['grant','资源分配给线程'], ['request','线程申请资源'], ['cycle','红色闭环表示死锁']]) {
      const line = el('div', undefined, kind);
      line.append(el('i'), el('span', label));
      key.append(line);
    }
    const ids = el('small');
    const caption = el('strong');
    panel.append(key, caption, message, ids);
    diagram.append(canvas, panel);
    board.append(headline, diagram);
    const steps = el('div', undefined, 'dead-steps');
    const history = el('div', undefined, 'dead-history');
    const heading = el('strong');
    const jump = button('查看死锁瞬间', () => {
      viewed = viewed === null ? state.frames.findIndex(f => f.event === 'detected') : null;
      show();
    });
    const compare = button('查看自动解除', () => {
      viewed = state.frames.findIndex(f => f.event === 'rollback');
      show();
    });
    history.append(controls(heading, controls(compare, jump)), steps);
    element.append(toolbar, error, board, history);

    let state, choice = 'pair', viewed = null, timer, pending, disposed = false;
    let compact = false, redrawGraph;
    const resize = new ResizeObserver(([entry]) => {
      const narrow = entry.contentRect.width <= 490;
      if (narrow !== compact) { compact = narrow; redrawGraph?.(); }
    });
    resize.observe(canvas);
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
      const tasks = f?.tasks || Array.from({length:count}, (_, i) => ({
        id:i + 1, held:running ? [] : [i + 1],
        plan:running ? '启动中' : choice === 'wait' && i === 1 ? '用完释放' : '将申请 ' + resource((i + 1) % count + 1)
      }));
      const loop = f?.cycle || [];
      const done = f?.event === 'finished';
      const edges = tasks.filter(t => t.wait_for).map(t => thread(t.id) + ' → ' + thread(t.wait_for));
      board.dataset.stage = loop.length ? 'danger' : done || f?.victim ? 'safe' : edges.length ? 'waiting' : 'normal';
      status.textContent = !f ? (running ? '正在分配' : '实验预览') : loop.length ? '检测到死锁'
        : done ? (hit ? '死锁已解除' : '无死锁') : f.victim ? '等待环已解除' : edges.length ? '等待中 · 无环' : '正常执行';
      trail.textContent = loop.length ? '等待关系　' + chain(loop) : done && hit ? '曾出现 ' + chain(hit.cycle)
        : edges.length ? '等待关系　' + edges.join('　') : f ? '无等待关系' : scenarios[choice];
      clock.textContent = f ? (replay ? '回看' : done ? '用时' : '事件时间') + ' · ' + (f.ms / 1000).toFixed(1) + ' 秒' : '';
      message.textContent = f ? explain(f, hit) : running ? '正在启动服务器线程…' : choice === 'wait'
        ? 'T1 等待 T2，T2 可以自行完成。观察系统是否会误判。'
        : '每个线程都需要两份资源。启动后，观察系统如何发现循环等待并自动解除。';
      caption.textContent = !f ? '实验说明' : f.event === 'rollback' ? '断点 × · ' + thread(f.actor) + ' 回退'
        : loop.length ? '等待环闭合' : events[f.event];
      ids.hidden = !f;
      ids.replaceChildren(...(f ? tasks.map(t => el('span', thread(t.id) + ' · TID ' + t.tid)) : []));
      redrawGraph = () => drawGraph(graph, tasks, f, hit, compact);
      redrawGraph();
      compare.hidden = running || !hit || f?.event !== 'detected';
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
    return {element, dispose() { disposed = true; resize.disconnect(); clearTimeout(timer); pending?.abort(); }};
  }
  return {mount};
})();

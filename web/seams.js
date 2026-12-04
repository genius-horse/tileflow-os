'use strict';

window.TileFlowSeams = (() => {
  const get = id => document.getElementById(id);
  const panel = get('seam-panel');
  const run = get('seam-run');
  const status = get('seam-status');
  const heat = get('seam-heat');
  const result = get('seam-result');
  const number = new Intl.NumberFormat('zh-CN');
  let jobId = null;
  let request = null;

  function select(job) {
    const eligible = job?.op === 'blur' && job.status === 'done';
    const next = eligible ? job.id : null;
    if (jobId === next) return;
    jobId = next;
    request?.abort();
    request = null;
    panel.open = false;
    panel.hidden = !eligible;
    result.hidden = true;
    get('seam-actual').textContent = '';
    get('seam-naive').textContent = '';
    heat.removeAttribute('src');
    status.textContent = '';
    run.textContent = '运行边界对照';
    run.disabled = false;
  }

  run.addEventListener('click', async () => {
    if (!jobId || request) return;
    const active = new AbortController();
    request = active;
    run.disabled = true;
    result.hidden = true;
    status.textContent = '正在对照整图参考…';
    try {
      const response = await window.TileFlowSession.fetch('/api/jobs/' + encodeURIComponent(jobId) + '/seams', { signal: active.signal, cache: 'no-store' });
      const data = await response.json();
      if (request !== active) return;
      if (!response.ok) throw new Error(data.error || '边界实验未完成');
      if (!data.heatmap_png_base64 || ![data.actual_different, data.without_halo_different, data.total_pixels].every(Number.isInteger)) {
        throw new Error('实验结果不完整');
      }
      const metrics = (count, delta) => number.format(count) + ' 个差异像素 · 最大通道差 ' + delta;
      get('seam-actual').textContent = metrics(data.actual_different, data.actual_max_delta);
      get('seam-naive').textContent = metrics(data.without_halo_different, data.without_halo_max_delta);
      heat.src = 'data:image/png;base64,' + data.heatmap_png_base64;
      status.textContent = '已对照 ' + number.format(data.total_pixels) + ' 像素';
      run.textContent = '重新对照';
      result.hidden = false;
    } catch (error) {
      if (request === active) status.textContent = error.message;
    } finally {
      if (request === active) {
        request = null;
        run.disabled = false;
      }
    }
  });
  return { select };
})();

'use strict';

window.TileFlowSession = (() => {
  const storageKey = 'tileflow-tab-session-v1';
  const rawFetch = window.fetch.bind(window);
  let stored = null;
  let needsFork = false;
  let forkRequest = null;
  let revision = 0;

  function valid(value) {
    return value && typeof value.token === 'string' && /^[A-Za-z0-9._~-]{16,512}$/.test(value.token)
      && Number.isFinite(Number(value.expires_at)) && Number(value.expires_at) > Date.now();
  }
  function persist() {
    try {
      if (stored) sessionStorage.setItem(storageKey, JSON.stringify(stored));
      else sessionStorage.removeItem(storageKey);
    } catch { /* This document can still work when browser storage is unavailable. */ }
  }
  function clear() {
    revision += 1; stored = null; needsFork = false; persist();
  }
  function set(session) {
    if (!valid(session)) throw new Error('登录响应缺少有效的标签页凭证，请重新选择账户。');
    revision += 1;
    stored = { token: session.token, expires_at: Number(session.expires_at) };
    needsFork = false; persist();
    return { ...stored };
  }
  function current() {
    if (stored && !valid(stored)) clear();
    return stored && !needsFork ? { ...stored } : null;
  }
  function token() { return current()?.token || null; }

  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
    if (valid(saved)) {
      stored = { token: saved.token, expires_at: Number(saved.expires_at) };
      needsFork = true;
    } else persist();
  } catch { stored = null; persist(); }

  function ready() {
    if (stored && !valid(stored)) clear();
    if (!needsFork || !stored) return Promise.resolve(current());
    if (forkRequest) return forkRequest;
    const expectedRevision = revision;
    const parent = { ...stored };
    const request = (async () => {
      try {
        const response = await Promise.resolve().then(() => rawFetch('/api/session/fork', {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
          headers: { 'X-TileFlow-Auth': 'tab', Authorization: 'Bearer ' + parent.token },
        }));
        if (expectedRevision !== revision) return current();
        if (response.status === 401) { clear(); return null; }
        const payload = await response.json().catch(() => null);
        if (expectedRevision !== revision) return current();
        if (!response.ok) {
          const error = new Error(payload?.error || '暂时无法恢复此标签页的登录，请稍后重试。');
          error.status = response.status; throw error;
        }
        if (!valid(payload?.session) || payload.session.token === parent.token
          || Number(payload.session.expires_at) !== parent.expires_at) {
          throw new Error('标签页登录恢复响应无效，请重试。');
        }
        return set(payload.session);
      } catch (error) {
        if (expectedRevision !== revision) return current();
        throw error;
      } finally {
        if (forkRequest === request) forkRequest = null;
      }
    })();
    forkRequest = request;
    return request;
  }

  async function sessionFetch(input, options = {}) {
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, window.location.href);
    const api = target.origin === window.location.origin && target.pathname.startsWith('/api/');
    const helper = api && (target.pathname === '/api/control' || target.pathname.startsWith('/api/control/'));
    const headers = new Headers(typeof input === 'object' && input.headers ? input.headers : undefined);
    new Headers(options.headers || {}).forEach((value, key) => headers.set(key, value));
    // The helper must remain reachable while the main image service is down.
    if (api && !helper) {
      await ready();
      headers.set('X-TileFlow-Auth', 'tab');
      const bearer = token();
      if (bearer) headers.set('Authorization', 'Bearer ' + bearer);
      else headers.delete('Authorization');
    } else {
      headers.delete('X-TileFlow-Auth');
      if (!helper || (stored && headers.get('Authorization') === 'Bearer ' + stored.token)) headers.delete('Authorization');
    }
    return rawFetch(input, { ...options, credentials: 'omit', headers, ...(api ? { redirect: 'error' } : {}) });
  }

  // A refresh or copied tab receives its own server token before using protected APIs.
  // The parent token is deliberately left valid because another tab may still use it.
  void ready().catch(() => {});
  return { fetch: sessionFetch, set, clear, token, current, ready };
})();

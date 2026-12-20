'use strict';

async function searchWindow() {
  const ALLOWED_ORIGIN = 'https' + '://' + ['odysseia-forum-webpage', 'pages', 'dev'].join('.');
  const ALLOWED_PARAMS = new Set(['q', 'sort', 'order', 'tag_logic', 'type', 'channel', 'page']);
  const VALID_SORTS = new Set(['relevance', 'last_active_desc', 'created_desc', 'reply_desc', 'reaction_desc']);
  const u = new URL(location.href);
  if (u.origin !== ALLOWED_ORIGIN || u.pathname !== '/search') {
    return { status: 'wrong_page' };
  }
  if (u.hash) return { status: 'invalid_query' };

  const seenParams = new Set();
  for (const [k] of u.searchParams.entries()) {
    if (!ALLOWED_PARAMS.has(k) || seenParams.has(k)) return { status: 'invalid_query' };
    seenParams.add(k);
  }

  const sort = u.searchParams.get('sort') || null;
  if (sort !== null && !VALID_SORTS.has(sort)) return { status: 'invalid_query' };
  const order = u.searchParams.get('order') || 'desc';
  if (order !== 'asc' && order !== 'desc') return { status: 'invalid_query' };
  const tagLogic = u.searchParams.get('tag_logic') || 'and';
  if (tagLogic !== 'and' && tagLogic !== 'or') return { status: 'invalid_query' };
  const type = u.searchParams.get('type') || 'thread';
  if (type !== 'thread' && type !== 'booklist' && type !== 'tournament') return { status: 'invalid_query' };
  const channel = u.searchParams.get('channel') || null;
  if (channel !== null && !/^\d{17,20}$/.test(channel)) return { status: 'invalid_query' };
  const pageParam = u.searchParams.get('page');
  if (pageParam !== null && !/^[1-9]\d{0,4}$/.test(pageParam)) return { status: 'invalid_query' };

  const qRaw = (u.searchParams.get('q') || '').trim();
  if (qRaw.length > 800) return { status: 'invalid_query' };

  const tokens = [];
  let keyword = qRaw;
  const tokenRe = /^(-)?\$(likes:\d+\+|replies:\d+\+|tag:[^$]{1,60}|tagid:[1-9]\d{0,19}(?:\|[^$]{1,80})?|author:\d{17,20}|channel:\d{17,20}|date:(?:\d{4}-\d{2}-\d{2})?\.\.(?:\d{4}-\d{2}-\d{2})?)\$(?:\s+|$)/u;
  while (keyword.startsWith('$') || keyword.startsWith('-$')) {
    const m = keyword.match(tokenRe);
    if (!m) return { status: 'invalid_query' };
    tokens.push((m[1] ? '-' : '') + m[2]);
    keyword = keyword.slice(m[0].length);
  }
  if (keyword.includes('$')) return { status: 'invalid_query' };
  if (!keyword && !tokens.length && !channel) return { status: 'invalid_query' };

  const source = u.href;
  const key = Symbol.for('odysseia.v2.search.progress.1');
  const saved = globalThis[key];
  let seen = new Set(), reset = false, anchor = null;
  const maxSeen = 5000;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const found = new Map(), windows = [];
  let total = null, stop = 'step_budget', previous = [], lastTop = null, stationary = 0;
  const kind = 'search';

  function snapshot() {
    if (location.href !== source) return { status: 'route_changed' };
    const input = document.querySelector('input[name="odysseia-forum-search"]');
    if (!input || input.value.trim() !== keyword) return { status: 'not_ready' };
    const text = document.body.innerText;
    const hit = text.match(/找到\s*([\d,]+)\s*条结果/);
    if (!hit) return { status: 'not_ready' };
    const count = Number(hit[1].replace(/,/g, ''));
    const cards = [...document.querySelectorAll('article[data-result-page]')];
    const empty = [...document.querySelectorAll('h3')].some(e => e.getClientRects().length && e.innerText.trim() === '没有找到匹配的结果');
    if (!count && !cards.length && empty) return { status: 'empty', count };
    if (!count || !cards.length) return { status: 'not_ready' };
    const sc = cards[0].closest('main');
    if (!sc || !sc.clientWidth || !sc.clientHeight) return { status: 'layout_clipped' };
    return { status: 'ok', count, cards, sc };
  }

  for (let step = 0; step <= 3; step++) {
    let view = snapshot();
    for (let retry = 0; retry < 25 && view.status === 'not_ready'; retry++) {
      await wait(120);
      view = snapshot();
    }
    if (view.status === 'empty' && !windows.length) {
      delete globalThis[key];
      return {
        status: 'empty', kind, source, keyword, tokens,
        sort: sort || (keyword ? 'relevance' : 'last_active_desc'),
        order, tagLogic, type, channel,
        total: 0, items: [], confirmedEnd: true
      };
    }
    if (view.status !== 'ok') {
      return { status: view.status === 'empty' ? 'results_changed' : view.status, kind, source, complete: false };
    }
    if (total !== null && total !== view.count) { stop = 'results_changed'; break; }
    if (total === null) {
      if (saved?.source === source && saved.total === view.count && Array.isArray(saved.ids) && saved.ids.length <= maxSeen) {
        seen = new Set(saved.ids);
        anchor = saved.anchor;
      } else {
        reset = !!saved;
      }
    }
    total = view.count;
    const { cards, sc } = view;
    const local = new Map();
    const discordRe = new RegExp('^https:\\/\\/discord\\.com\\/channels\\/(?:1134557553011998840|1380075940285124724)\\/\\d{17,20}\\/?$');
    for (const c of cards) {
      const urls = [...new Set([...c.querySelectorAll('a[aria-label="在 Discord 网页端打开"]')]
        .map(e => e.href).filter(x => discordRe.test(x)))];
      if (urls.length !== 1) continue;
      const original = urls[0].replace(/\/$/, '');
      const id = original.split('/').pop();
      const label = sel => c.querySelector(sel)?.getAttribute('aria-label') || '';
      const title = label('button[aria-label^="预览帖子："]').replace(/^预览帖子：/, '') ||
        c.querySelector('h2,h3,[role="heading"]')?.textContent?.trim();
      if (!title) continue;
      const author = label('[aria-label^="查看作者："]').replace(/^查看作者：/, '') || null;
      const metric = name => c.querySelector('[title="' + name + '"]')?.textContent?.trim().slice(0, 20) || null;
      local.set(id, {
        id,
        title: title.slice(0, 220),
        author: author?.slice(0, 90) || null,
        original,
        page: c.getAttribute('data-result-page'),
        likes: metric('点赞数'),
        replies: metric('回复数'),
        views: metric('浏览量')
      });
    }
    const ids = [...local.keys()];
    if (!ids.length) { stop = 'unparsed_window'; break; }
    const overlap = ids.filter(id => previous.includes(id)).length;
    if (previous.length && !overlap) { stop = 'discontinuity'; break; }
    const before = found.size;
    for (const [id, item] of local) {
      if (seen.has(id)) continue;
      if (seen.size >= maxSeen) { stop = 'history_capacity'; break; }
      found.set(id, item);
      seen.add(id);
      anchor = id;
      if (found.size >= 48) { stop = 'capacity'; break; }
    }
    const top = Math.round(sc.scrollTop), added = found.size - before;
    windows.push({
      top, mounted: cards.length, parsed: ids.length, overlap, added,
      pages: [...new Set(cards.map(e => e.getAttribute('data-result-page')))].slice(0, 10)
    });
    stationary = top === lastTop && !added ? stationary + 1 : 0;
    lastTop = top; previous = ids;
    if (seen.size > total) { stop = 'results_changed'; break; }
    if (seen.size === total && ids.length === cards.length && ids.length === total && ids.every(id => seen.has(id))) {
      stop = 'all_reported_results'; break;
    }
    if (stop === 'capacity' || stop === 'history_capacity') break;
    if (stationary >= 2) { stop = 'stalled'; break; }
    if (step === 3) break;
    if ([...document.querySelectorAll('[role="dialog"]')].some(e => e.getClientRects().length)) {
      stop = 'dialog_open'; break;
    }
    const prevCards = cards.length, prevLast = ids[ids.length - 1] || null, prevHeight = sc.scrollHeight;
    sc.scrollTo({ top: sc.scrollHeight, behavior: 'instant' });
    for (let poll = 0; poll < 12; poll++) {
      await wait(100);
      if (location.href !== source) break;
      const nowCards = document.querySelectorAll('article[data-result-page]');
      const nowLast = nowCards.length
        ? nowCards[nowCards.length - 1].querySelector('a[aria-label="在 Discord 网页端打开"]')?.href?.replace(/\/$/, '').split('/').pop()
        : null;
      if (nowCards.length !== prevCards || (nowLast && nowLast !== prevLast)) break;
      if (sc.scrollHeight === prevHeight && Math.round(sc.scrollTop) === top && poll >= 5) break;
    }
  }
  const complete = stop === 'all_reported_results';
  if (stop === 'results_changed') {
    delete globalThis[key];
    return { status: 'results_changed', source, kind, complete: false };
  }
  if (windows.length) globalThis[key] = { source, total, ids: [...seen], anchor };
  return {
    status: windows.length ? 'ok' : 'not_ready',
    source, kind, keyword, tokens,
    sort: sort || (keyword ? 'relevance' : 'last_active_desc'),
    order, tagLogic, type, channel,
    total,
    cumulative: seen.size,
    reset,
    items: [...found.values()],
    unique: found.size,
    windows,
    stop,
    complete,
    confirmedEnd: complete,
    moved: windows.some(w => w.top !== windows[0].top),
    resume: { top: lastTop, anchor }
  };
}

module.exports = { searchWindow, code: 'return (' + searchWindow.toString() + ')();' };
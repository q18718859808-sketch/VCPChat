'use strict';

async function scanForum() {
  const origin = 'https://' + 'discord.com';
  const route = location.pathname.match(/^\/channels\/(1134557553011998840|1380075940285124724)\/(\d{17,20})\/?$/);
  if (location.origin !== origin || !route) return { status: 'out_of_scope' };
  const initial = location.href;
  const source = origin + '/channels/' + route[1] + '/' + route[2];
  const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const found = new Map(), windows = [];
  let previous = [], stop = 'step_budget', lastTop = null, stationary = 0;

  function inspect() {
    if (location.href !== initial) return { status: 'route_changed' };
    const heads = [...document.querySelectorAll('h1,h2,[role="heading"]')]
      .filter(e => visible(e) && !e.closest('nav,li'))
      .map(e => e.innerText.trim());
    if (heads.some(t => /有年龄限制的频道|年龄受限频道|age.restricted channel/i.test(t)))
      return { status: 'age_gate' };
    if (heads.some(t => /无权访问|没有权限查看|没有访问权限|missing access|no access/i.test(t)))
      return { status: 'access_denied' };
    if ([...document.querySelectorAll('[role="dialog"]')].some(visible))
      return { status: 'dialog_blocked' };
    const all = [...document.querySelectorAll('[role="gridcell"][data-grid-item-id^="forum-grid-view___card-"]')]
      .filter(visible);
    if (!all.length) return { status: 'not_ready' };
    let sc = all[0].parentElement;
    while (sc && !(sc.clientHeight > 100 && ['auto', 'scroll'].includes(getComputedStyle(sc).overflowY)))
      sc = sc.parentElement;
    if (!sc) return { status: 'no_scroller' };
    for (let e = sc.parentElement; e; e = e.parentElement)
      if (!e.clientWidth && ['hidden', 'clip'].includes(getComputedStyle(e).overflowX))
        return { status: 'layout_clipped' };
    const r = sc.getBoundingClientRect();
    if (r.left >= innerWidth || r.right <= 0 || r.top >= innerHeight || r.bottom <= 0)
      return { status: 'layout_clipped' };
    const cells = all.filter(e => sc.contains(e));
    if (!cells.some(e => {
      const b = e.getBoundingClientRect();
      return b.bottom > r.top && b.top < r.bottom && b.right > 0 && b.left < innerWidth;
    })) return { status: 'not_ready' };
    return { status: 'ok', sc, cells };
  }

  for (let step = 0; step <= 3; step++) {
    let view = inspect();
    for (let retry = 0; retry < 8 && view.status === 'not_ready'; retry++) {
      await wait(100);
      view = inspect();
    }
    if (view.status !== 'ok')
      return { status: view.status, source, kind: 'forum', windows, complete: false };
    const { sc, cells } = view;
    const ids = [], local = new Map();
    for (const c of cells) {
      const id = c.dataset.gridItemId.match(/-(\d{17,20})$/)?.[1];
      const li = c.closest('li');
      if (!id || !li || local.has(id)) continue;
      const label = c.getAttribute('aria-label') || '';
      const title = (li.querySelector('h3')?.innerText ||
        label.replace(/^帖子\s*/, '').replace(/[，,]\s*[\d,]+\s*(?:条消息|messages?)\s*$/i, '')
      ).trim().slice(0, 250);
      if (!title) continue;
      const author = (li.querySelector('[aria-label$="帖子作者"],[aria-label$="Post Author" i]')?.getAttribute('aria-label') || '')
        .replace(/[，,]\s*(?:帖子作者|Post Author)$/i, '').trim().slice(0, 100) || null;
      const tags = [...new Set([...li.querySelectorAll('[role="grid"][aria-label="标签"],[role="grid"][aria-label="Tags" i]')]
        .flatMap(e => e.innerText.split(/\n/).map(t => t.trim().slice(0, 60)).filter(Boolean)))].slice(0, 20);
      const count = label.match(/[，,]\s*([\d,]+)\s*(?:条消息|messages?)\s*$/i);
      ids.push(id);
      local.set(id, {
        id, title, author, tags,
        messageCount: count ? Number(count[1].replace(/,/g, '')) : null,
        url: origin + '/channels/' + route[1] + '/' + id
      });
    }
    if (!ids.length) { stop = 'unparsed_window'; break; }
    const overlap = ids.filter(id => previous.includes(id)).length;
    if (previous.length && !overlap) { stop = 'discontinuity'; break; }
    const top = Math.round(sc.scrollTop);
    const bottom = top + sc.clientHeight >= sc.scrollHeight - 2;
    const added = ids.filter(id => !found.has(id)).length;
    if (found.size + added > 40) { stop = 'capacity'; break; }
    for (const [id, item] of local) found.set(id, item);
    windows.push({ top, mounted: ids.length, overlap, added, bottom, first: ids[0], last: ids.at(-1) });
    stationary = lastTop === top && !added ? stationary + 1 : 0;
    previous = ids;
    lastTop = top;
    if (bottom && sc.scrollHeight <= sc.clientHeight + 2) { stop = 'boundary_observed'; break; }
    if (stationary >= 2 || (bottom && stationary >= 1)) {
      stop = bottom ? 'boundary_observed' : 'stalled';
      break;
    }
    if (step === 3) break;
    const prevFirst = ids[0], prevLast = ids.at(-1), prevCount = ids.length;
    sc.scrollBy({ top: Math.max(1, Math.floor(sc.clientHeight * 0.8)), behavior: 'instant' });
    for (let poll = 0; poll < 10; poll++) {
      await wait(80);
      if (location.href !== initial) break;
      const nowCells = [...document.querySelectorAll('[role="gridcell"][data-grid-item-id^="forum-grid-view___card-"]')].filter(visible);
      const nowFirst = nowCells[0]?.dataset?.gridItemId?.match(/-(\d{17,20})$/)?.[1];
      const nowLast = nowCells.at(-1)?.dataset?.gridItemId?.match(/-(\d{17,20})$/)?.[1];
      if (nowCells.length !== prevCount || nowFirst !== prevFirst || nowLast !== prevLast) break;
      if (Math.round(sc.scrollTop) === top && poll >= 3) break;
      if (poll >= 5) break;
    }
  }

  return {
    status: found.size ? 'ok' : 'not_ready',
    source, kind: 'forum',
    items: [...found.values()],
    windows,
    unique: found.size,
    moved: windows.some(w => w.top !== windows[0].top),
    stop,
    complete: false,
    confirmedEnd: false,
    resume: { top: lastTop, anchor: previous.at(-1) || null }
  };
}

module.exports = { scanForum, code: 'return (' + scanForum.toString() + ')();' };
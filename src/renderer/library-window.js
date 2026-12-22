'use strict';

// Keep the normal row layout. Reserve the measured space of offscreen
// groups so scrolling doesn't need to construct the entire library.
let disposeLibraryWindow;
function stopLibraryWindow() {
  disposeLibraryWindow?.();
  disposeLibraryWindow = null;
}

function mountLibraryWindow(list, rows, makeRow) {
  if (rows.length <= 100) return mount(list, rows.map(makeRow));
  const groupSize = 20;
  const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
  const first = makeRow(rows[0]);
  list.prepend(first);
  const height = first.getBoundingClientRect().height || 64;
  first.remove();
  const groups = [];
  function fill(group) {
    const start = Number(group.dataset.start);
    group.style.height = '';
    mount(group, rows.slice(start, start + groupSize).map(makeRow));
  }
  for (let i = 0; i < rows.length; i += groupSize) {
    const count = Math.min(groupSize, rows.length - i);
    const group = h('div', { class: 'games', 'data-start': i,
      style: 'height:' + (count * (height + gap) - gap) + 'px' });
    groups.push(group);
  }
  mount(list, groups);
  const pane = list.closest('.main');
  const active = new Set();
  function update() {
    if (!list.isConnected || list.closest('[hidden]')) return;
    const rect = pane.getBoundingClientRect();
    const top = rect.top - 1000, bottom = rect.bottom + 1000;
    // Binary search actual group positions, including variable-height rows.
    let lo = 0, hi = groups.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (groups[mid].getBoundingClientRect().bottom < top) lo = mid + 1;
      else hi = mid;
    }
    let end = lo;
    while (end < groups.length && groups[end].getBoundingClientRect().top < bottom) end++;
    const visible = new Set(groups.slice(lo, end));
    for (const group of active) {
      if (visible.has(group) || group.contains(document.activeElement)) continue;
      group.style.height = group.getBoundingClientRect().height + 'px';
      group.replaceChildren();
      active.delete(group);
    }
    for (const group of visible) {
      if (!active.has(group)) fill(group);
      active.add(group);
    }
  }
  pane.addEventListener('scroll', update, { passive: true });
  const resize = new ResizeObserver(update);
  resize.observe(pane);
  disposeLibraryWindow = () => {
    pane.removeEventListener('scroll', update);
    resize.disconnect();
  };
  update();
}

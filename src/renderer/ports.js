'use strict';
// ===== Ports (Game Library) ==================================================

let portsData = null;
let portsPage = 0;
let portsGallery = true;
let portsQuery = '';
let portsFilters = { kind: '', source: '', system: '', multi: 0 };
let portsArtOnly = false;
let portsSelected = [];
let portsOptions;
let portsLastFilter;
let portsSearchTimer;
let portsFreshRows = [];
let portsShown = [];
let portsDialogGame = null;

let portsLoading = false;
let portsLoadProgress = 0;

async function loadPortsData() {
  if (portsData || portsLoading) return;
  portsLoading = true;
  portsLoadProgress = 10;
  renderPortsLoading();
  let worker;
  try {
    const json = await rc.loadPorts();
    portsLoadProgress = 50;
    if (view === 'ports') renderPortsLoading();
    worker = new Worker('ports-worker.js');
    const data = await new Promise((resolve, reject) => {
      worker.onmessage = e => resolve(e.data);
      worker.onerror = e => reject(new Error(e.message || 'Catalog worker failed'));
      worker.onmessageerror = () => reject(new Error('Invalid catalog response'));
      worker.postMessage(json);
    });
    portsSelected = data.games;
    portsOptions = data.options;
    portsFreshRows = data.recent.map(i => [data.games[i].t, data.games[i].v]);
    portsLastFilter = null;
    portsData = data;
  } catch (err) {
    console.error(err);
    mount($('#view-ports'), h('p', {}, 'Could not load Browser Ports.'),
      h('button', { class: 'btn small', onclick: loadPortsData }, 'Retry'));
    return;
  } finally {
    worker?.terminate();
    portsLoading = false;
  }
  if (view === 'ports') renderPorts();
}

function renderPortsLoading() {
  const root = $('#view-ports');
  mount(root,
    h('div', { class: 'view-head' }, h('h1', {}, 'Ports')),
    h('div', { class: 'ports-loading' },
      h('p', {}, 'Loading game library...'),
      h('div', { class: 'ports-progress-track' },
        h('div', { class: 'ports-progress-bar', style: `width:${portsLoadProgress}%` })),
      h('span', { class: 'muted small' }, `${portsLoadProgress}%`)));
}

function portsFilteredRows() {
  const key = JSON.stringify([portsQuery, portsFilters, portsArtOnly]);
  if (portsLastFilter?.key === key) return portsLastFilter;
  const q = portsQuery.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const { kind, source, system, multi } = portsFilters;
  const rows = [];
  let links = 0;
  for (const a of portsSelected) {
    if (portsArtOnly && !portsData.art[a.t]) continue;
    if (q && !a.q.includes(q)) continue;
    const v = source === '' && !system && !kind ? a.v : a.v.filter(x =>
      (source === '' || x[5].includes(+source)) &&
      (!system || x[2].includes(system)) &&
      (!kind || kind === x[4])
    );
    if (!v.length) continue;
    if (multi === 1 && new Set(v.flatMap(x => x[5])).size < 2) continue;
    if (multi === 2 && v.length < 2) continue;
    rows.push([a.t, v]);
    links += v.length;
  }
  portsLastFilter = { key, rows, links };
  return portsLastFilter;
}

function portsHue(t) { return [...t].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7); }

function portsBadges() {
  return [h('span', { class: 'ports-label ports-c1' }, 'Browser Ports')];
}

function portsOpenGame(title, variants) {
  portsDialogGame = { title, variants };
  renderPorts();
}

function renderPorts() {
  const root = $('#view-ports');
  clearTimeout(portsSearchTimer);
  if (!portsData) {
    loadPortsData();
    return;
  }
  const { sourceOpts, systemOpts } = portsOptions;
  mount(root,
    h('div', { class: 'view-head' },
      h('h1', {}, 'Ports'),
      h('button', { class: 'btn small', title: 'Refresh game list', onclick: () => {
        portsData = portsLastFilter = portsOptions = portsDialogGame = null;
        portsSelected = portsFreshRows = portsShown = [];
        portsPage = 0;
        portsFilters = { kind: '', source: '', system: '', multi: 0 };
        renderPorts();
      } }, '↻ Refresh'),
      h('div', { class: 'view-actions' },
        h('div', { class: 'tab-bar' },
          h('button', { class: 'tab active' }, 'Browser Ports',
            h('small', { class: 'ports-tab-count' }, ' ' + portsSelected.length.toLocaleString()))))),

    portsFreshRows.length ? h('div', { class: 'ports-fresh' },
      h('h2', {}, 'Just Added'),
      h('div', { class: 'ports-rail' },
        ...portsFreshRows.slice(0, 20).map(([t, v]) => portsTileEl(t, v, true)))
    ) : null,

    h('nav', { class: 'ports-nav' },
      h('input', {
        type: 'search', class: 'input', placeholder: 'Search games, systems or projects',
        value: portsQuery,
        oninput: (e) => {
          portsQuery = e.target.value;
          portsPage = 0;
          clearTimeout(portsSearchTimer);
          portsSearchTimer = setTimeout(renderPortsResults, 100);
        },
      }),
      h('select', {
        class: 'ports-select',
        onchange: (e) => { portsFilters.source = e.target.value; portsPage = 0; renderPorts(); },
      }, h('option', { value: '' }, 'All sources'),
        ...sourceOpts.map(([j, name]) => h('option', { value: j, selected: portsFilters.source === String(j) }, name))),
      h('select', {
        class: 'ports-select',
        onchange: (e) => { portsFilters.system = e.target.value; portsPage = 0; renderPorts(); },
      }, h('option', { value: '' }, 'All systems'),
        ...systemOpts.map(s => h('option', { value: s, selected: portsFilters.system === s }, s))),
      h('select', {
        class: 'ports-select',
        onchange: (e) => { portsFilters.multi = +e.target.value; portsPage = 0; renderPorts(); },
      }, h('option', { value: 0 }, 'All games'),
        h('option', { value: 1, selected: portsFilters.multi === 1 }, 'Multiple sources'),
        h('option', { value: 2, selected: portsFilters.multi === 2 }, 'Multiple links')),
      h('button', { class: 'btn small', onclick: () => { portsQuery = ''; portsFilters = { kind: '', source: '', system: '', multi: 0 }; portsArtOnly = false; portsPage = 0; renderPorts(); } }, 'Reset'),
    ),

    h('div', { class: 'ports-bar' },
      h('div', {},
        h('button', { class: `ports-view-btn ${portsGallery ? 'active' : ''}`, onclick: () => { portsGallery = true; renderPorts(); } }, 'Gallery'),
        ' ',
        h('button', { class: `ports-view-btn ${!portsGallery ? 'active' : ''}`, onclick: () => { portsGallery = false; renderPorts(); } }, 'List')),
      h('label', { class: 'ports-art-toggle' },
        h('input', { type: 'checkbox', checked: portsArtOnly, onchange: (e) => { portsArtOnly = e.target.checked; portsPage = 0; renderPorts(); } }),
        ' With artwork')),

    h('div', { id: 'ports-results', style: 'display:contents' }));
  renderPortsResults();
}

function renderPortsResults() {
  const target = $('#ports-results');
  if (!target || !portsData) return;
  const { rows, links } = portsFilteredRows();
  const maxPage = Math.max(1, Math.ceil(rows.length / 50));
  portsPage = Math.min(portsPage, maxPage - 1);
  portsShown = rows.slice(50 * portsPage, 50 * portsPage + 50);
  mount(target,
    h('div', { class: 'ports-stats' },
      h('b', {}, rows.length.toLocaleString() + ' title' + (rows.length === 1 ? '' : 's')),
      ' ',
      h('span', { class: 'muted' }, links.toLocaleString() + ' link' + (links === 1 ? '' : 's'))),

    portsGallery
      ? h('div', { class: 'ports-tiles' }, ...portsShown.map(([t, v]) => portsTileEl(t, v, false)))
      : h('div', { class: 'ports-list' }, ...portsShown.map(([t, v]) => portsListEl(t, v))),

    h('div', { class: 'ports-footer' },
      h('button', { class: 'btn small', disabled: !portsPage, onclick: () => { portsPage--; renderPorts(); document.getElementById('view-ports').scrollIntoView(); } }, '← Previous'),
      h('span', { class: 'muted' }, `${portsPage + 1} / ${maxPage}`),
      h('button', { class: 'btn small', disabled: portsPage + 1 >= maxPage, onclick: () => { portsPage++; renderPorts(); document.getElementById('view-ports').scrollIntoView(); } }, 'Next →')),

    portsDialogGame ? portsDialogEl() : null,
  );
}

function portsTileEl(t, v, isRail) {
  const hue = portsHue(t);
  const artUrl = portsData.art[t];
  const sysList = [...new Set(v.flatMap(x => x[2]))].filter(x => x !== 'Unspecified').slice(0, 2).join(' · ') || portsData.S[v[0][5][0]];
  const btn = h('button', {
    class: `ports-tile${isRail ? ' ports-rail-tile' : ''}`,
    onclick: () => portsOpenGame(t, v),
  });
  const cover = h('span', { class: 'ports-cover', style: `--h:${hue}` });
  cover.innerHTML = '<svg viewBox="0 0 150 200" xmlns="http://www.w3.org/2000/svg"><circle cx="75" cy="124" r="42" fill="hsl(' + ((hue + 115) % 360) + ' 86% 70%)"/><path d="M0 143L35 107L53 131L70 118L99 149L122 120L150 144V200H0" fill="#101125"/></svg>';
  cover.append(h('b', {}, t.slice(0, 46)));
  if (artUrl) {
    const img = h('img', { alt: '', referrerpolicy: 'no-referrer', loading: 'lazy', src: artUrl });
    img.addEventListener('error', () => img.remove());
    cover.append(img);
  }
  if (v.length > 1) cover.append(h('i', { class: 'ports-link-count' }, v.length + ' links'));
  btn.append(cover, h('strong', {}, t), h('div', {}, ...portsBadges(v)), h('em', { class: 'muted small' }, sysList));
  return btn;
}

function portsListEl(t, v) {
  return h('details', { class: 'ports-detail' },
    h('summary', {},
      h('span', { class: 'ports-link-badge' }, v.length + ' link' + (v.length === 1 ? '' : 's')),
      t,
      h('div', {}, ...portsBadges(v))),
    ...v.map(x => portsArticleEl(x)));
}

function portsArticleEl(x) {
  const [name, url, platforms, note, status, sourceIds, releaseUrl, cats] = x;
  const isPlay = cats.includes(1) && !cats.includes(2);
  const label = isPlay ? (url.includes('ported2browser.com/') ? 'Port page' : 'Play') : 'Project';
  return h('article', { class: 'ports-article' },
    h('div', { class: 'ports-article-info' },
      h('div', {}, ...portsBadges([x])),
      h('b', {}, name),
      h('span', { class: 'muted small' }, platforms.join(' · ') + ' · ' + status),
      note ? h('small', { class: 'muted' }, note) : null,
      h('small', { class: 'muted' }, sourceIds.map(i => portsData.S[i]).join(' · '))),
    h('div', { class: 'ports-article-links' },
      h('a', { href: url, class: 'btn small ports-link-btn', onclick: (e) => { e.preventDefault(); rc.openUrl(url); } }, label + ' ↗'),
      releaseUrl ? h('a', { href: releaseUrl, class: 'btn small ports-link-btn', onclick: (e) => { e.preventDefault(); rc.openUrl(releaseUrl); } }, 'Release ↗') : null));
}

function portsDialogEl() {
  const { title, variants } = portsDialogGame;
  return h('div', { class: 'ports-dialog-backdrop', onclick: (e) => { if (e.target === e.currentTarget) { portsDialogGame = null; renderPorts(); } } },
    h('div', { class: 'ports-dialog' },
      h('div', { class: 'ports-dialog-head' },
        h('h2', {}, title),
        h('button', { class: 'btn small', onclick: () => { portsDialogGame = null; renderPorts(); } }, '✕')),
      h('div', { class: 'ports-dialog-body' },
        ...variants.map(x => portsArticleEl(x)))));
}

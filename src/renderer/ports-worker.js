'use strict';

// Browser Games also includes emulation and Flash. Exclude those and
// unrelated native builds of the same title.
function browserCatalog(json) {
  const raw = JSON.parse(json);
  const games = [], art = Object.create(null);
  const sources = new Set(), systems = new Set(), kinds = new Set();
  const byTitle = new Map();
  for (const [t, variants] of raw.G) {
    const v = variants.filter(x => x[7].includes(1) && x[4] === 'Web port');
    if (!v.length) continue;
    for (const x of v) {
      x[5].forEach(id => sources.add(id));
      x[2].forEach(system => systems.add(system));
      kinds.add(x[4]);
    }
    const search = [t, ...v.map(x => [x[0], ...x[2], x[3], x[1]].join(' '))];
    const q = search.join(' ').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (Object.hasOwn(raw.art, t)) art[t] = raw.art[t];
    byTitle.set(t, games.length);
    games.push({ t, v, q });
  }
  const recent = raw.recent[2].map(([t]) => byTitle.get(t)).filter(Number.isInteger);
  const sourceOpts = [...sources].map(id => [id, raw.S[id]]).sort((a,b) => a[1].localeCompare(b[1]));
  return { games, recent, art, S: raw.S,
    options: { sourceOpts, systemOpts: [...systems].sort(), kindOpts: [...kinds].sort() } };
}

if (typeof module !== 'undefined') module.exports = browserCatalog;
else self.onmessage = e => self.postMessage(browserCatalog(e.data));

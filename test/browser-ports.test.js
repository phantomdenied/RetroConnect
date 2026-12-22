'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const browserCatalog = require('../src/renderer/ports-worker');

test('Browser Ports indexes only matching variants, filters and recent titles', () => {
  const variant = (name, category) => [name, 'url', [name], '', name === 'web' ? 'Web port' : name, [0], '', [category]];
  const result = browserCatalog(JSON.stringify({
    S: ['Source'], G: [['Café', [variant('native', 0), variant('Retro catalog', 1), variant('Flash', 1), variant('Native project', 1), variant('web', 1)]],
      ['Other', [variant('recompiled', 2)]]],
    recent: [[], [], [['Café'], ['Other']]], art: { Other: 'hidden' }
  }));
  assert.equal(result.games.length, 1);
  assert.equal(result.games[0].v.length, 1);
  assert.match(result.games[0].q, /cafe web/);
  assert.doesNotMatch(result.games[0].q, /native/);
  assert.deepEqual(result.recent, [0]);
  assert.deepEqual(result.options.systemOpts, ['web']);
  assert.equal(Object.keys(result.art).length, 0);
});

test('Bundled browser index includes every web port and no other links', () => {
  const raw = require('../src/data/game-library.json');
  const result = browserCatalog(JSON.stringify(raw));
  const expected = raw.G.map(([t,v]) => [t,v.filter(x => x[7].includes(1) && x[4] === 'Web port')]).filter(([,v]) => v.length);
  assert.deepEqual(result.games.map(({t,v}) => [t,v]), expected);
  assert.ok(expected.length > 0);
  assert.deepEqual(raw.G, expected);
  for (const [,variants] of raw.G) for (const x of variants) {
    for (const id of x[5]) assert.ok(raw.S[id]);
  }
});

'use strict';
// Get games filters: region, language, collection, hacks/betas, one per game.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const catalog = require('../src/main/catalog');
const romtags = require('../src/main/romtags');
const config = require('../src/main/config');

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-getfilters-'));

test('file name tags: region, language, version, flags and per-game key', () => {
  const p = romtags.parseName;
  assert.deepEqual(p('Super Mario World (USA).zip'), { key: 'super mario world', regions: ['usa'], langs: ['en'], flags: 0, rev: 0, verified: false });
  assert.equal(p('Super Mario World (Europe) (Rev 1).zip').rev, 1);
  assert.deepEqual(p('Super Mario World (Japan) (En).zip').langs, ['en']);
  assert.deepEqual(p('Super Mario World (Japan).zip').langs, ['ja']);
  assert.deepEqual(p('Legend of Zelda, The (Europe) (En,Fr,De).zip').langs, ['en', 'fr', 'de']);
  assert.deepEqual(p('Pokemon - Red Version (USA, Europe) (SGB Enhanced).zip').regions, ['usa', 'europe']);
  // TOSEC: upper case = country, lower case = language; flags in [].
  const tosec = p('Game v1.1 (1990)(Pub)(EU-US)(en-de)[!].zip');
  assert.deepEqual([tosec.regions, tosec.langs, tosec.rev, tosec.verified], [['europe', 'usa'], ['en', 'de'], 1.1, true]);
  assert.equal(p('Mario (1988-11)(Nintendo)(US)[b].zip').flags & romtags.FLAG.BAD, romtags.FLAG.BAD);
  assert.equal(p('BS Mario (USA) [Hack by Someone v1].zip').flags & romtags.FLAG.BAD, romtags.FLAG.BAD);
  assert.equal(p('Dr. Mario (World) (Rev 1) [Color hack by marc_max v2.1].7z').flags & romtags.FLAG.BAD, romtags.FLAG.BAD);
  assert.equal(p('Super Mario World (USA) (SA-1 Hack).zip').flags & romtags.FLAG.BAD, romtags.FLAG.BAD);
  assert.equal(p('Hacker (USA).zip').flags & romtags.FLAG.BAD, 0);
  assert.equal(p('Sonic (World) (Beta 2).zip').flags, romtags.FLAG.PRERELEASE);
  assert.equal(p('Final Fantasy VII (USA) (Interactive Sampler CD).zip').flags, romtags.FLAG.PRERELEASE);
  assert.equal(p('Alphabet Demolition (USA).zip').flags, 0, 'a word in the title is not a tag');
  assert.equal(p('[BIOS] PlayStation (USA) (v4.1).zip').flags & romtags.FLAG.BIOS, romtags.FLAG.BIOS);
  const tr = p('Zelda (J) [T+Eng1.0].zip');
  assert.deepEqual([tr.regions, tr.langs, tr.flags], [['japan'], ['en'], romtags.FLAG.TRANSLATION]);
  // Discs stay apart, right after the title when sorted.
  assert.equal(p('Final Fantasy VII (USA) (Disc 2).chd').key, 'final fantasy vii ! disc 2');
  assert.ok(p('Final Fantasy VII (USA) (Disc 1).zip').key < p('Final Fantasy VII International (Japan) (Disc 1).zip').key);
  assert.deepEqual(p('sf2.zip'), { key: 'sf2', regions: [], langs: [], flags: 0, rev: 0, verified: false });
});

/** A Dpana-style list with several versions of the same games. */
function makeSourceDb(dbFile) {
  const db = new DatabaseSync(dbFile);
  db.exec(`CREATE TABLE elements (id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT NOT NULL, type TEXT NOT NULL,
    modified_date TEXT, size_bytes INTEGER, url TEXT)`);
  const add = db.prepare('INSERT INTO elements VALUES (?, ?, ?, ?, ?, ?, ?)');
  const folder = (id, parent, name) => add.run(id, parent, name, 'folder', null, null, null);
  let n = 100;
  const file = (parent, name) => { n++; add.run(n, parent, name, 'file', null, 1000, `https://example.test/${n}.zip`); };
  folder(1, null, 'root');
  folder(2, 1, 'No-Intro');
  folder(3, 2, 'Nintendo - Super Nintendo Entertainment System');
  folder(4, 1, 'TOSEC');
  folder(5, 4, 'Nintendo Super Nintendo Entertainment System');
  folder(6, 1, 'Redump');
  folder(7, 6, 'Sony - PlayStation');
  for (const name of [
    'Super Mario World (USA).zip',
    'Super Mario World (Europe) (Rev 1).zip',
    'Super Mario World (Japan).zip',
    'Super Mario World (USA) (Beta).zip',
    'Super Mario World (USA) [Hack by X].zip',
    'Street Fighter II (USA) (Rev 1).zip',
    'Street Fighter II (USA).zip',
    'Street Fighter II (Japan).zip',
    'Mother 2 (Japan).zip',
    'Mother 2 (Japan) [T+Eng].zip',
    'Tetris Attack (Europe) (En,Fr,De).zip',
  ]) file(3, name);
  file(5, 'Super Mario World (1990)(Nintendo)(US).zip');
  file(5, 'Super Mario World (1990)(Nintendo)(US)[b].zip');
  for (const name of ['Final Fantasy VII (USA) (Disc 1).zip', 'Final Fantasy VII (USA) (Disc 2).zip', 'Final Fantasy VII (Europe) (Disc 1).zip']) file(7, name);
  db.close();
}

async function installedCatalogs() {
  const dir = tmpdir();
  makeSourceDb(path.join(dir, 'src.db'));
  await catalog.buildIndex(path.join(dir, 'src.db'), path.join(dir, 'lolroms.games.db'));
  fs.writeFileSync(path.join(dir, 'catalogs.json'), JSON.stringify({ lolroms: { games: 16, version: catalog.INDEX_VERSION } }));
  return new catalog.Catalogs(dir);
}

const names = (r) => r.rows.map((x) => x.name);

test('region, language and collection filters (World counts for every region)', async () => {
  const c = await installedCatalogs();
  try {
    assert.deepEqual(names(c.search({ q: 'mario', region: 'japan' })), ['Super Mario World (Japan).zip']);
    assert.deepEqual(names(c.search({ q: 'mother', lang: 'en' })), ['Mother 2 (Japan) [T+Eng].zip']);
    assert.deepEqual(names(c.search({ q: 'tetris', lang: 'de' })), ['Tetris Attack (Europe) (En,Fr,De).zip']);
    assert.deepEqual(names(c.search({ q: 'mario', collection: 'TOSEC' })), ['Super Mario World (1990)(Nintendo)(US).zip', 'Super Mario World (1990)(Nintendo)(US)[b].zip']);
    assert.deepEqual(names(c.search({ q: 'mario', hideBad: true, hidePre: true, collection: 'No-Intro' })),
      ['Super Mario World (Europe) (Rev 1).zip', 'Super Mario World (Japan).zip', 'Super Mario World (USA).zip']);
    assert.deepEqual(c.collections().sort(), ['No-Intro', 'Redump', 'TOSEC']);
    // Bad values are ignored rather than put into SQL.
    assert.equal(c.search({ q: 'mario', region: "usa' OR 1=1 --", lang: 'xx' }).rows.length, 7);
  } finally { c.close(); }
});

test('one per game keeps the best version, region first, discs apart', async () => {
  const c = await installedCatalogs();
  try {
    const one = c.search({ system: 'sfc', oneEach: true });
    assert.deepEqual(names(one), [
      'Mother 2 (Japan).zip',
      'Street Fighter II (USA) (Rev 1).zip',
      'Super Mario World (USA).zip',
      'Tetris Attack (Europe) (En,Fr,De).zip',
    ]);
    assert.equal(one.rows.find((r) => r.name.startsWith('Super Mario')).versions, 7);
    assert.ok(!('gkey' in one.rows[0]) && !('score' in one.rows[0]));
    // Asking for a region makes it the first choice.
    assert.deepEqual(names(c.search({ q: 'mario', oneEach: true, region: 'europe' })), ['Super Mario World (Europe) (Rev 1).zip']);
    assert.deepEqual(names(c.search({ q: 'mother', oneEach: true, lang: 'en' })), ['Mother 2 (Japan) [T+Eng].zip']);
    // Each disc is its own entry; USA beats Europe.
    assert.deepEqual(names(c.search({ system: 'psx', oneEach: true })), ['Final Fantasy VII (USA) (Disc 1).zip', 'Final Fantasy VII (USA) (Disc 2).zip']);
    // Pages don't repeat or skip.
    const p1 = c.search({ system: 'sfc', oneEach: true, limit: 2 });
    const p2 = c.search({ system: 'sfc', oneEach: true, limit: 2, offset: 2 });
    assert.equal(p1.more, true);
    assert.deepEqual([...names(p1), ...names(p2)], names(one));
  } finally { c.close(); }
});

test('a list from 0.8.0 is updated for the filters without downloading it again', async () => {
  const dir = tmpdir();
  makeSourceDb(path.join(dir, 'src.db'));
  const file = path.join(dir, 'lolroms.games.db');
  await catalog.buildIndex(path.join(dir, 'src.db'), file);
  // Make it look like a version 1 index: no filter columns.
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE old AS SELECT id, system, name, lname, size, modified, url, dir, collection, folder FROM games;
    DROP TABLE games; ALTER TABLE old RENAME TO games; UPDATE meta SET value = '1' WHERE key = 'version'; DELETE FROM meta WHERE key = 'collections';`);
  db.close();
  fs.writeFileSync(path.join(dir, 'catalogs.json'), JSON.stringify({ lolroms: { games: 16 } }));
  const c = new catalog.Catalogs(dir);
  try {
    assert.equal(c.needsUpgrade('lolroms'), true);
    assert.deepEqual(c.searchable(), [], 'not searched until updated');
    const stages = [];
    await c.upgradeAll(() => { const j = c.jobs.get('lolroms'); if (j) stages.push(j.stage); });
    assert.ok(stages.includes('upgrade'));
    assert.equal(c.needsUpgrade('lolroms'), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'catalogs.json'), 'utf8')).lolroms.version, catalog.INDEX_VERSION);
    assert.deepEqual(names(c.search({ q: 'mario', oneEach: true })), ['Super Mario World (USA).zip']);
    assert.ok(c.collections().includes('TOSEC'));
  } finally { c.close(); }
});

test('downloads at once is 1-4, default 2', () => {
  assert.equal(config.normalize({}).getDownloadsAtOnce, 2);
  assert.equal(config.normalize({ getDownloadsAtOnce: 4 }).getDownloadsAtOnce, 4);
  assert.equal(config.normalize({ getDownloadsAtOnce: 9 }).getDownloadsAtOnce, 4);
  assert.equal(config.normalize({ getDownloadsAtOnce: 0 }).getDownloadsAtOnce, 1);
  assert.equal(config.normalize({ getDownloadsAtOnce: 'x' }).getDownloadsAtOnce, 2);
});

test("Myrient's list is deleted (the site closed) and it isn't offered any more", () => {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, 'myrient.games.db'), 'old list');
  fs.writeFileSync(path.join(dir, 'catalogs.json'), JSON.stringify({ myrient: { games: 9 }, lolroms: { games: 1 } }));
  const c = new catalog.Catalogs(dir);
  assert.deepEqual(c.retired, ['myrient']);
  assert.ok(!fs.existsSync(path.join(dir, 'myrient.games.db')));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'catalogs.json'), 'utf8'));
  assert.deepEqual(Object.keys(meta), ['lolroms']);
  assert.ok(!c.status().some((s) => s.id === 'myrient'));
  assert.deepEqual(new catalog.Catalogs(dir).retired, [], 'only once');
});

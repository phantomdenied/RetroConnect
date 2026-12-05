'use strict';
// Get games: game lists (catalogs), searching them, and the download queue.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');

const catalog = require('../src/main/catalog');
const { RomDownloads, freeName } = require('../src/main/romdownloads');
const { Controller } = require('../src/main/controller');

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-get-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  for (let i = 0; i < ms / 20; i++) { if (await fn()) return; await sleep(20); }
  assert.fail(`timed out waiting for ${what}`);
}

/** A list shaped like Dpana Hub's: a folder tree with a URL per file. */
function makeSourceDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE elements (id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT NOT NULL, type TEXT NOT NULL,
    modified_date TEXT, size_bytes INTEGER, url TEXT)`);
  const add = db.prepare('INSERT INTO elements VALUES (?, ?, ?, ?, ?, ?, ?)');
  const folder = (id, parent, name) => add.run(id, parent, name, 'folder', null, null, null);
  const file2 = (id, parent, name, size, url) => add.run(id, parent, name, 'file', '2024-01-01 00:00:00', size, url);
  folder(1, null, 'root');
  folder(2, 1, 'No-Intro');
  folder(3, 2, 'Nintendo - Super Nintendo Entertainment System');
  folder(4, 2, 'Microsoft - Xbox 360 (Digital)'); // not a RetroConnect system
  folder(5, 1, 'Redump');
  folder(6, 5, 'Sony - PlayStation');
  folder(7, 6, 'Extras'); // below a system folder: still that system
  file2(10, 3, 'Legend of Zelda, The - A Link to the Past (USA).zip', 1000, 'https://example.test/snes/zelda.zip');
  file2(11, 3, 'Super Mario World (USA).zip', 2000, 'https://example.test/snes/smw.zip');
  file2(12, 3, 'readme.txt', 10, 'https://example.test/snes/readme.txt'); // not a game
  file2(13, 3, 'Magnet Only (USA).zip', 10, 'magnet:?xt=urn:btih:abc'); // not https
  file2(14, 4, 'Halo 3 (USA).zip', 5000, 'https://example.test/x360/halo.zip');
  file2(15, 6, 'Crash Bandicoot (USA).zip', 3000, 'https://example.test/psx/crash.zip');
  file2(16, 7, 'Some Extra 100% (USA).zip', 3000, 'https://example.test/psx/extra.zip');
  db.close();
}

test('folder names map to RetroConnect systems, deepest first', () => {
  assert.deepEqual(catalog.matchFolder(['root', 'No-Intro', 'Nintendo - Super Nintendo Entertainment System']),
    { system: 'sfc', dirName: 'Nintendo - Super Nintendo Entertainment System' });
  assert.deepEqual(catalog.matchFolder(['Redump', 'Sony - PlayStation', 'Extras']), { system: 'psx', dirName: 'Sony - PlayStation' });
  assert.equal(catalog.matchFolder(['No-Intro', 'Microsoft - Xbox 360 (Digital)']), null);
  assert.equal(catalog.collectionOf(['root', 'No-Intro', 'Nintendo - Game Boy']), 'No-Intro');
  assert.equal(catalog.collectionOf(['root', 'SNES']), '');
});

test('games are filed under the highest folder naming their system', () => {
  assert.deepEqual(
    catalog.matchFolder(['Nintendo', 'Nintendo Entertainment System', 'NES 2.0 (Updated Headers)', 'Aftermarket']),
    { system: 'nes', dirName: 'Nintendo Entertainment System' });
  // A deeper folder naming another system still decides the system.
  assert.deepEqual(catalog.matchFolder(['Nintendo', 'Game Boy', 'Game Boy Color']), { system: 'gbc', dirName: 'Game Boy Color' });
});

test('names without an extension take the one in the URL', () => {
  assert.equal(catalog.fileName('Super Homebrew War (World) (Unl)', 'https://x.test/a/Super%20Homebrew%20War%20%28World%29.7z'), 'Super Homebrew War (World) (Unl).7z');
  assert.equal(catalog.fileName('Game (USA).zip', 'https://x.test/a/other.7z'), 'Game (USA).zip');
  assert.equal(catalog.fileName('Game (USA)', 'https://x.test/download?id=4'), 'Game (USA)');
  assert.equal(catalog.fileName('Game v1.1 (USA)', 'https://x.test/g.zip'), 'Game v1.1 (USA).zip');
});

test('search words are matched literally (no LIKE wildcards from the user)', () => {
  assert.deepEqual(catalog.likeTerms('  Zelda  LINK '), ['%zelda%', '%link%']);
  assert.deepEqual(catalog.likeTerms('100%_done'), ['%100\\%\\_done%']);
  assert.deepEqual(catalog.likeTerms(''), []);
});

test('indexing keeps only https game files for playable systems', async () => {
  const dir = tmpdir();
  makeSourceDb(path.join(dir, 'src.db'));
  const out = path.join(dir, 'out.db');
  const progress = [];
  const kept = await catalog.buildIndex(path.join(dir, 'src.db'), out, { onProgress: (d, t) => progress.push([d, t]) });
  assert.equal(kept, 4);
  assert.deepEqual(progress.at(-1), [7, 7]);
  const db = new DatabaseSync(out, { readOnly: true });
  const rows = db.prepare('SELECT name, system, dir, collection FROM games ORDER BY id').all().map((r) => ({ ...r }));
  db.close();
  assert.deepEqual(rows, [
    { name: 'Legend of Zelda, The - A Link to the Past (USA).zip', system: 'sfc', dir: 'Nintendo - Super Nintendo Entertainment System', collection: 'No-Intro' },
    { name: 'Super Mario World (USA).zip', system: 'sfc', dir: 'Nintendo - Super Nintendo Entertainment System', collection: 'No-Intro' },
    { name: 'Crash Bandicoot (USA).zip', system: 'psx', dir: 'Sony - PlayStation', collection: 'Redump' },
    { name: 'Some Extra 100% (USA).zip', system: 'psx', dir: 'Sony - PlayStation', collection: 'Redump' },
  ]);
  assert.ok(!fs.existsSync(`${out}.building`));
});

/** Serves `files` ({ urlPath: Buffer }) with Range support; counts requests. */
async function fileServer(files, { etag = '"v1"' } = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, range: req.headers.range || null });
    const body = files[req.url];
    if (!body) { res.writeHead(404); res.end(); return; }
    const headers = { ETag: server.etag, 'Accept-Ranges': 'bytes' };
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m) {
      const start = Number(m[1]);
      if (start >= body.length) { res.writeHead(416, headers); res.end(); return; }
      res.writeHead(206, { ...headers, 'Content-Length': body.length - start, 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` });
      res.end(req.method === 'HEAD' ? undefined : body.subarray(start));
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  server.etag = etag;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, hits, base, close: () => new Promise((r) => server.close(r)) };
}

test('a game list downloads, indexes, searches, updates and removes', async (t) => {
  const dir = tmpdir();
  const srcDb = path.join(dir, 'fixture.db');
  makeSourceDb(srcDb);
  // Stand-in for the .7z: the "archive" is the database itself, and "unpacking" copies it.
  const srv = await fileServer({ '/lolrom_data.7z': fs.readFileSync(srcDb) });
  t.after(srv.close);
  const fetchImpl = (url, opts) => fetch(url.replace(/^https:\/\/github\.com\/crtgamers\/dpanahub-rdm\/raw\/main\/resources/, srv.base), opts);
  const extract = async (archive, outDir) => fs.copyFileSync(archive, path.join(outDir, 'lolrom_data.db'));
  const cats = new catalog.Catalogs(path.join(dir, 'cats'), { fetchImpl, extract });

  assert.equal(cats.status().find((s) => s.id === 'lolroms').installed, false);
  const stages = new Set();
  const n = await cats.install('lolroms', () => { const j = cats.jobs.get('lolroms'); if (j) stages.add(j.stage); });
  assert.equal(n, 4);
  assert.deepEqual([...stages], ['download', 'unpack', 'index']);
  const st = cats.status().find((s) => s.id === 'lolroms');
  assert.equal(st.installed, true);
  assert.equal(st.games, 4);
  assert.ok(!fs.existsSync(path.join(dir, 'cats', 'lolroms.work')), 'download leftovers are removed');

  assert.deepEqual(cats.search({ q: 'zelda past' }).rows.map((r) => r.name), ['Legend of Zelda, The - A Link to the Past (USA).zip']);
  assert.deepEqual(cats.search({ system: 'psx' }).rows.map((r) => r.name), ['Crash Bandicoot (USA).zip', 'Some Extra 100% (USA).zip']);
  assert.deepEqual(cats.search({ q: '100%' }).rows.map((r) => r.name), ['Some Extra 100% (USA).zip']);
  assert.equal(cats.search({ q: 'halo' }).rows.length, 0);
  const page = cats.search({ system: 'sfc', limit: 1 });
  assert.equal(page.rows.length, 1);
  assert.equal(page.more, true);
  assert.equal(cats.search({ system: 'sfc', limit: 1, offset: 1 }).more, false);
  assert.deepEqual(cats.systemsAvailable().sort(), ['psx', 'sfc']);

  const g = cats.game('lolroms', 11);
  assert.equal(g.url, 'https://example.test/snes/smw.zip');
  assert.throws(() => cats.game('lolroms', 999), /isn't in the list/);
  assert.throws(() => cats.game('nope', 1), /Unknown game list/);

  assert.equal(await cats.checkUpdate('lolroms'), false);
  srv.server.etag = '"v2"';
  assert.equal(await cats.checkUpdate('lolroms'), true);
  assert.equal(cats.status().find((s) => s.id === 'lolroms').updateAvailable, true);

  // Survives a restart.
  cats.close();
  const again = new catalog.Catalogs(path.join(dir, 'cats'), { fetchImpl, extract });
  assert.equal(again.search({ q: 'mario' }).rows.length, 1);
  await again.remove('lolroms');
  assert.equal(again.status().find((s) => s.id === 'lolroms').installed, false);
  assert.equal(again.search({ q: 'mario' }).rows.length, 0);
});

test('a failed list download is reported and leaves nothing behind', async (t) => {
  const dir = tmpdir();
  const srv = await fileServer({});
  t.after(srv.close);
  const cats = new catalog.Catalogs(dir, { fetchImpl: (u, o) => fetch(u.replace(/^https:\/\/github\.com\/[^]*\/resources/, srv.base), o) });
  await assert.rejects(cats.install('myabandonware'), /HTTP 404/);
  const st = cats.status().find((s) => s.id === 'myabandonware');
  assert.equal(st.installed, false);
  assert.match(st.error, /HTTP 404/);
  assert.equal(st.job, null);
});

test('downloads finish, resume from a partial file, and never overwrite', async (t) => {
  const dir = tmpdir();
  const big = Buffer.alloc(300000, 7);
  const srv = await fileServer({ '/a.zip': Buffer.from('game A'), '/big.zip': big });
  t.after(srv.close);
  const dl = new RomDownloads(path.join(dir, 'q.json'));
  t.after(() => dl.stop());
  dl.start();

  // An existing file with the same name is kept: the download gets "(2)".
  fs.mkdirSync(path.join(dir, 'roms', 'SNES'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'roms', 'SNES', 'a.zip'), 'mine');
  // Half of big.zip is already here from last time.
  fs.writeFileSync(path.join(dir, 'roms', 'SNES', 'big.zip.part'), big.subarray(0, 100000));

  const finished = [];
  dl.on('finished', (it) => finished.push(it));
  assert.equal(dl.add([
    { source: 's', gameId: 1, name: 'a.zip', url: `${srv.base}/a.zip`, size: 6, system: 'sfc', dest: path.join(dir, 'roms', 'SNES', 'a.zip') },
    { source: 's', gameId: 2, name: 'big.zip', url: `${srv.base}/big.zip`, size: big.length, system: 'sfc', dest: path.join(dir, 'roms', 'SNES', 'big.zip') },
  ]), 2);
  assert.equal(dl.add([{ source: 's', gameId: 2, name: 'big.zip', url: `${srv.base}/big.zip`, size: big.length, system: 'sfc', dest: path.join(dir, 'roms', 'SNES', 'big.zip') }]), 0, 'already queued');
  await until(() => finished.length === 2, 'both downloads');

  assert.equal(fs.readFileSync(path.join(dir, 'roms', 'SNES', 'a.zip'), 'utf8'), 'mine');
  assert.equal(fs.readFileSync(path.join(dir, 'roms', 'SNES', 'a (2).zip'), 'utf8'), 'game A');
  assert.ok(fs.readFileSync(path.join(dir, 'roms', 'SNES', 'big.zip')).equals(big));
  assert.equal(srv.hits.find((x) => x.url === '/big.zip').range, 'bytes=100000-', 'carried on from the partial file');
  assert.ok(!fs.existsSync(path.join(dir, 'roms', 'SNES', 'big.zip.part')));
  assert.deepEqual(dl.list().map((x) => x.status), ['done', 'done']);

  dl.clearFinished();
  assert.equal(dl.list().length, 0);
});

test('a rounded size in the list does not fail a complete download', async (t) => {
  const dir = tmpdir();
  const srv = await fileServer({ '/hb.7z': Buffer.alloc(9759, 3) });
  t.after(srv.close);
  const dl = new RomDownloads(path.join(dir, 'q.json'));
  t.after(() => dl.stop());
  dl.start();
  // The list said "28.5 KB" (29194 bytes); the real file is 9759 bytes.
  dl.add([{ source: 's', gameId: 1, name: 'hb.7z', url: `${srv.base}/hb.7z`, size: 29194, system: 'nes', dest: path.join(dir, 'hb.7z') }]);
  await until(() => ['done', 'failed'].includes(dl.list()[0].status), 'finish');
  assert.equal(dl.list()[0].status, 'done', dl.list()[0].error);
  assert.equal(dl.list()[0].size, 9759);
  assert.equal(fs.statSync(path.join(dir, 'hb.7z')).size, 9759);
});

test('a web page sent instead of the game is refused, not saved', async (t) => {
  const dir = tmpdir();
  const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8' }); res.end('<!doctype html><title>ROMs</title>'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const dl = new RomDownloads(path.join(dir, 'q.json'));
  t.after(() => dl.stop());
  dl.start();
  dl.add([{ source: 's', gameId: 1, name: 'g.7z', url: `http://127.0.0.1:${server.address().port}/g.7z`, size: 10, system: 'nes', dest: path.join(dir, 'g.7z') }]);
  await until(() => dl.list()[0].status === 'failed', 'refusal');
  assert.match(dl.list()[0].error, /web page instead of the game/);
  assert.ok(!fs.existsSync(path.join(dir, 'g.7z')));
  assert.ok(!fs.existsSync(path.join(dir, 'g.7z.part')));
});

test('a missing file fails with a clear message and can be retried', async (t) => {
  const dir = tmpdir();
  const files = {};
  const srv = await fileServer(files);
  t.after(srv.close);
  const dl = new RomDownloads(path.join(dir, 'q.json'));
  t.after(() => dl.stop());
  dl.start();
  dl.add([{ source: 's', gameId: 1, name: 'gone.zip', url: `${srv.base}/gone.zip`, size: 3, system: 'nes', dest: path.join(dir, 'gone.zip') }]);
  await until(() => dl.list()[0].status === 'failed', 'failure');
  assert.match(dl.list()[0].error, /HTTP 404/);

  files['/gone.zip'] = Buffer.from('abc');
  assert.equal(dl.resume(dl.list()[0].id), true);
  await until(() => dl.list()[0].status === 'done', 'retry');
  assert.equal(fs.readFileSync(path.join(dir, 'gone.zip'), 'utf8'), 'abc');
});

test('pause, resume after a restart, and cancel', async (t) => {
  const dir = tmpdir();
  const big = Buffer.alloc(2_000_000, 1);
  // A slow server, so there's time to pause mid-download.
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    res.writeHead(m ? 206 : 200, { 'Content-Length': big.length - start });
    let pos = start;
    const timer = setInterval(() => {
      if (pos >= big.length) { clearInterval(timer); res.end(); return; }
      res.write(big.subarray(pos, pos + 50000));
      pos += 50000;
    }, 10);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}/big.zip`;
  const qfile = path.join(dir, 'q.json');
  const dest = path.join(dir, 'big.zip');

  const dl = new RomDownloads(qfile);
  dl.start();
  dl.add([{ source: 's', gameId: 1, name: 'big.zip', url, size: big.length, system: 'nes', dest }]);
  await until(() => dl.list()[0].done > 200000, 'some progress');
  const id = dl.list()[0].id;
  dl.pause(id);
  await until(() => dl.active.size === 0, 'stopped');
  assert.equal(dl.list()[0].status, 'paused');
  await dl.stop(); // app closes

  const again = new RomDownloads(qfile);
  t.after(() => again.stop());
  assert.equal(again.list()[0].status, 'paused');
  again.start();
  again.resume(id);
  await until(() => again.list()[0].status === 'done', 'finish after restart');
  assert.ok(fs.readFileSync(dest).equals(big));

  // Cancel removes the entry and its partial file.
  again.add([{ source: 's', gameId: 2, name: 'big2.zip', url, size: big.length, system: 'nes', dest: path.join(dir, 'big2.zip') }]);
  await until(() => (again.list().find((x) => x.gameId === 2) || {}).done > 100000, 'second download started');
  await again.cancel(again.list().find((x) => x.gameId === 2).id);
  await until(() => again.active.size === 0, 'cancelled');
  await until(() => !fs.existsSync(path.join(dir, 'big2.zip.part')), 'partial removed');
  assert.equal(again.list().length, 1);
});

test('freeName picks "name (2).ext" when the name is taken', async () => {
  const dir = tmpdir();
  assert.equal(await freeName(path.join(dir, 'x.zip')), path.join(dir, 'x.zip'));
  fs.writeFileSync(path.join(dir, 'x.zip'), '');
  fs.writeFileSync(path.join(dir, 'x (2).zip'), '');
  assert.equal(await freeName(path.join(dir, 'x.zip')), path.join(dir, 'x (3).zip'));
});

test('games go into the folder that already holds that system, else the list\'s folder name', async (t) => {
  const dir = tmpdir();
  const roms = path.join(dir, 'roms');
  fs.mkdirSync(path.join(roms, 'SNES'), { recursive: true });
  fs.writeFileSync(path.join(roms, 'SNES', 'Super Mario World (USA).zip'), 'have');
  const cats = path.join(dir, 'cats');
  makeSourceDb(path.join(dir, 'src.db'));
  fs.mkdirSync(cats, { recursive: true });
  await catalog.buildIndex(path.join(dir, 'src.db'), path.join(cats, 'lolroms.games.db'));
  fs.writeFileSync(path.join(cats, 'catalogs.json'), JSON.stringify({ lolroms: { games: 4, builtAt: Date.now(), version: catalog.INDEX_VERSION } }));

  const c = new Controller({ dataDir: path.join(dir, 'data'), catalogDir: cats, fetchImpl: async () => { throw new Error('offline'); } });
  await c.saveSettings({ romsDir: roms });
  t.after(() => c.dispose());
  c.romDownloads.stopped = true; // only queue here, don't download

  const found = await c.catalogSearch({ system: 'sfc' });
  assert.deepEqual(found.rows.map((r) => [r.name, r.have]), [
    ['Legend of Zelda, The - A Link to the Past (USA).zip', false],
    ['Super Mario World (USA).zip', true],
  ]);
  assert.equal(c.queueGames([{ source: 'lolroms', id: 10 }, { source: 'lolroms', id: 15 }]), 2);
  const dests = c.romDownloads.list().map((x) => path.relative(roms, x.dest));
  assert.deepEqual(dests, [path.join('SNES', 'Legend of Zelda, The - A Link to the Past (USA).zip'), path.join('Sony - PlayStation', 'Crash Bandicoot (USA).zip')]);
  assert.equal((await c.catalogSearch({ q: 'zelda' })).rows[0].queued, true);
  const gs = c.getGamesState();
  assert.deepEqual(gs.systems.map((s) => s.short).sort(), ['PS1', 'SNES']);
  assert.equal(gs.downloads[0].where, path.join('SNES', 'Legend of Zelda, The - A Link to the Past (USA).zip'));
  assert.throws(() => c.queueGames([{ source: 'lolroms', id: 12 }]), /isn't in the list/);
});

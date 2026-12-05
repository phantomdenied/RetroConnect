'use strict';
// Links into LoLROMs folders that have moved since the game list was made.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { fixUrl } = require('../src/main/sitefix');
const { RomDownloads } = require('../src/main/romdownloads');

test('LoLROMs links into moved folders point at the new folders', () => {
  const L = 'https://lolroms.com/';
  // The example from the bug report.
  assert.equal(fixUrl(`${L}SONY/PlayStation/007%20-%20The%20World%20Is%20Not%20Enough%20%28USA%29.7z`),
    `${L}Sony%20-%20PlayStation/007%20-%20The%20World%20Is%20Not%20Enough%20%28USA%29.7z`);
  assert.equal(fixUrl(`${L}Nintendo/Super%20Nintendo%20Entertainment%20System/Wario%27s%20Woods%20%28USA%29.7z`),
    `${L}Nintendo/Super%20Famicom/Wario%27s%20Woods%20%28USA%29.7z`);
  // A move, then a change inside the new folder.
  assert.equal(fixUrl(`${L}Nintendo/Super%20Nintendo%20Entertainment%20System/BS-X%20%28Broadcast%29/x.7z`),
    `${L}Nintendo/Super%20Famicom/Satellaview/x.7z`);
  // Region folders merged into one.
  assert.equal(fixUrl(`${L}Nintendo/64/GameCube/USA/True%20Crime%20%28USA%29.7z`), `${L}Nintendo/GameCube/True%20Crime%20%28USA%29.7z`);
  // The arcade board inside the PlayStation folder goes to its own maker, not "Sony - PlayStation".
  assert.equal(fixUrl(`${L}SONY/PlayStation/System%20573%20%28Arcade%29/Bass%20Angler%20%28Japan%29.7z`),
    `${L}Konami/System%20573/Bass%20Angler%20%28Japan%29.7z`);
  assert.equal(fixUrl(`${L}Arcade/FBNeo%20%281.0.0.03%29%20%5BMerged%5D/roms/nes/10yardfight.7z`), `${L}Arcade/FBNeo/nes/10yardfight.7z`);
  // Folders that didn't move, and other sites, are left exactly as they were.
  const same = [`${L}Nintendo/Game%20Boy/10-Pin%20Bowling%20%28USA%29%20%28Proto%29.7z`,
    'https://myrient.erista.me/files/Redump/Sony%20-%20PlayStation/x.zip', 'https://example.test/SONY/PlayStation/x.7z', null];
  for (const u of same) assert.equal(fixUrl(u), u);
  // A badly encoded link isn't touched rather than throwing.
  assert.equal(fixUrl(`${L}SONY/PlayStation/100%.7z`), `${L}SONY/PlayStation/100%.7z`);
});

test('saved downloads from before the move use the new folders for Retry and Open in browser', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-sitefix-'));
  const file = path.join(dir, 'rom-downloads.json');
  const item = (id, status) => ({ id, name: 'x.7z', url: 'https://lolroms.com/SONY/PlayStation/x.7z', dest: path.join(dir, `${id}.7z`), status });
  fs.writeFileSync(file, JSON.stringify([item('a', 'failed'), item('b', 'done')]));
  const q = new RomDownloads(file, { fetchImpl: async () => { throw new Error('no network in tests'); } });
  const [failed, done] = q.list();
  assert.equal(failed.url, 'https://lolroms.com/Sony%20-%20PlayStation/x.7z');
  assert.equal(done.url, 'https://lolroms.com/SONY/PlayStation/x.7z', 'finished downloads keep their record');
});

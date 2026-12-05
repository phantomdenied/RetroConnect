'use strict';
// Downloads started in the in-app site window, as the Get games queue sees them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { RomDownloads } = require('../src/main/romdownloads');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-browserdl-'));
  const q = new RomDownloads(path.join(dir, 'rom-downloads.json'), { fetchImpl: async () => { throw new Error('offline'); } });
  const calls = [];
  const ctl = (canResume = true) => ({
    pause: () => calls.push('pause'), resume: () => calls.push('resume'),
    canResume: () => canResume, cancel: (o) => calls.push(`cancel:${o && o.keepFile}`),
  });
  return { dir, q, calls, ctl };
}

test('a site-window download shows progress and lands in its folder without overwriting', async () => {
  const { dir, q, ctl } = setup();
  const folder = path.join(dir, 'roms', 'Sony - PlayStation');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'Game (USA).7z'), 'mine');
  const dest = path.join(folder, 'Game (USA).7z');
  const finished = [];
  q.on('finished', (it) => finished.push(it));
  const id = q.addBrowserDownload({ name: 'Game (USA).7z', url: 'https://lolroms.com/x/Game.7z', system: 'psx', dest }, ctl());
  assert.equal(q.get(id).status, 'downloading');
  q.browserProgress(id, 3, 7);
  assert.deepEqual([q.get(id).done, q.get(id).size], [3, 7]);
  fs.writeFileSync(RomDownloads.savePath(dest), 'gamedat');
  await q.browserFinished(id);
  const it = q.get(id);
  assert.equal(it.status, 'done');
  assert.equal(it.dest, path.join(folder, 'Game (USA) (2).7z'), 'never over an existing file');
  assert.equal(fs.readFileSync(it.dest, 'utf8'), 'gamedat');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'mine');
  assert.ok(!fs.existsSync(RomDownloads.savePath(dest)));
  assert.equal(finished.length, 1);
  q.saveNow();
});

test('pause, resume, cancel and a stop reach the site window', async () => {
  const { dir, q, calls, ctl } = setup();
  const dest = path.join(dir, 'a.7z');
  const id = q.addBrowserDownload({ name: 'a.7z', url: 'https://lolroms.com/a.7z', dest }, ctl());
  assert.equal(q.pause(id), true);
  assert.equal(q.get(id).status, 'paused');
  assert.equal(q.resume(id), true);
  assert.equal(q.get(id).status, 'downloading');
  assert.deepEqual(calls, ['pause', 'resume']);
  // Running site downloads don't use up the app's own download slots.
  assert.equal(q.active.size, 0);
  await q.cancel(id);
  assert.equal(q.get(id), null);
  assert.equal(calls.at(-1), 'cancel:false');
  // The window then reports the cancel; that's ignored.
  q.browserFailed(id, 'Cancelled');
  assert.equal(q.list().length, 0);

  // When the app closes, a site download is picked up by the app next time.
  const id2 = q.addBrowserDownload({ name: 'b.7z', url: 'https://lolroms.com/b.7z', dest: path.join(dir, 'b.7z') }, ctl());
  await q.stop();
  assert.equal(q.get(id2).status, 'queued');
  const again = new RomDownloads(q.file, { fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(again.list()[0].url, 'https://lolroms.com/b.7z');
});

test("a paused site download that can't resume is carried on by the app itself", () => {
  const { dir, q, calls, ctl } = setup();
  q.stopped = true; // don't actually start fetching in this test
  const id = q.addBrowserDownload({ name: 'c.7z', url: 'https://lolroms.com/c.7z', dest: path.join(dir, 'c.7z') }, ctl(false));
  q.pause(id);
  assert.equal(q.resume(id), true);
  assert.equal(q.get(id).status, 'queued');
  assert.equal(calls.at(-1), 'cancel:true');
  // The window's late "cancelled" doesn't mark the app's own attempt as failed.
  q.browserFailed(id, 'Cancelled');
  assert.equal(q.get(id).status, 'queued');
});

test('a failed site download keeps its link for Retry and Open in browser', () => {
  const { dir, q, ctl } = setup();
  const failed = [];
  q.on('failed', (it) => failed.push(it));
  const id = q.addBrowserDownload({ name: 'd.7z', url: 'https://lolroms.com/d.7z', dest: path.join(dir, 'd.7z') }, ctl());
  q.browserFailed(id, 'The download stopped.');
  assert.equal(q.get(id).status, 'failed');
  assert.equal(q.get(id).url, 'https://lolroms.com/d.7z');
  assert.equal(failed.length, 1);
});

'use strict';
// Shared videos and watching together.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const http = require('http');

const videos = require('../src/main/videos');
const { Controller } = require('../src/main/controller');

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-vid-'));
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); return file; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 250; i++) { if (fn()) return; await sleep(20); }
  assert.fail(`timed out waiting for ${what}`);
}
function get(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath, headers: { Authorization: 'Bearer s', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('video folder: playable videos listed (sub-folders too), others counted, no paths shared', async () => {
  const dir = tmpdir();
  write(path.join(dir, 'Intro.mp4'), Buffer.alloc(100, 1));
  write(path.join(dir, 'Lessons', 'Part 10.webm'), 'w');
  write(path.join(dir, 'Lessons', 'Part 2.mov'), 'm');
  write(path.join(dir, 'old.rmvb'), 'a');
  write(path.join(dir, 'notes.txt'), 'n');
  const shelf = new videos.VideoShelf(() => dir);
  const r = await shelf.list();
  assert.deepEqual(r.videos.map((v) => v.name), ['Intro.mp4', 'Lessons/Part 2.mov', 'Lessons/Part 10.webm']);
  assert.equal(r.unplayable, 1);
  assert.equal(r.videos[1].type, 'video/mp4');
  const pub = await shelf.publicList();
  assert.ok(pub.videos.every((v) => !('path' in v) && /^[0-9a-f]{24}$/.test(v.id)));
  assert.equal((await shelf.lookup(pub.videos[0].id)).path, path.join(dir, 'Intro.mp4'));
  assert.equal(await shelf.lookup('../../etc/passwd'), null);
  assert.equal(await shelf.lookup('0'.repeat(24)), null);
  assert.deepEqual(await new videos.VideoShelf(() => '').list(), { dir: '', videos: [], unplayable: 0 });
});

test('byte ranges for seeking', () => {
  assert.deepEqual(videos.parseRange('bytes=0-', 100), { start: 0, end: 99 });
  assert.deepEqual(videos.parseRange('bytes=10-19', 100), { start: 10, end: 19 });
  assert.deepEqual(videos.parseRange('bytes=90-500', 100), { start: 90, end: 99 });
  assert.deepEqual(videos.parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(videos.parseRange('bytes=100-', 100), { invalid: true });
  assert.equal(videos.parseRange('', 100), null);
  assert.equal(videos.parseRange('bytes=1-2,5-6', 100), null);
});

test('lists and watch states from the network are checked', () => {
  const ok = { id: 'a'.repeat(24), name: 'x/y.mp4', size: 5, mtime: 1 };
  assert.deepEqual(videos.cleanVideoList({ videos: [ok, { ...ok, id: 'nope' }, { ...ok, name: 'evil.exe' }, { ...ok, size: -1 }, null] }).videos, [ok]);
  assert.deepEqual(videos.cleanVideoList(null), { videos: [], unplayable: 0 });
  const w = { party: 'abcdef123456', video: { id: 'b'.repeat(24), name: 'v.mp4', on: 'publisher' }, version: 3, playing: true, position: 12.5, leader: true, by: 'alex' };
  assert.deepEqual(videos.cleanWatch(w), w);
  assert.equal(videos.cleanWatch({ ...w, party: '../x' }), null);
  assert.equal(videos.cleanWatch({ ...w, video: { ...w.video, on: 'elsewhere' } }), null);
  assert.equal(videos.cleanWatch({}), null);
  assert.equal(videos.cleanWatch({ ...w, position: -5 }).position, 0);
});

test('watch together: either side controls it, newest action wins, follower nudged back in step', async (t) => {
  const c = new Controller({ dataDir: tmpdir(), pollMs: 60000 });
  await c.init();
  t.after(() => c.dispose());
  c.startWatchPoll = () => {}; // the network part is covered below
  const applied = [];
  const synced = [];
  c.on('watchApply', (x) => applied.push(x));
  c.on('watchSync', (x) => synced.push(x));
  const vidId = 'c'.repeat(24);
  const leader = (over) => ({ party: 'feedbeef1234', video: { id: vidId, name: 'Tut.mp4', on: 'publisher' }, version: 1, playing: false, position: 0, leader: true, by: 'alex', ...over });

  // An invite shows up; joining follows the leader.
  const invites = [];
  c.on('watchInvite', (x) => invites.push(x));
  c.noteBuddyWatch(leader(), 'alex');
  c.noteBuddyWatch(leader(), 'alex');
  assert.equal(invites.length, 1, 'announced once');
  assert.equal(c.watchView().invite.video.where, 'buddy');
  const j = await c.watchJoin();
  assert.equal(j.together, true);
  assert.equal(c.watchPublic().video.on, 'peer');
  assert.equal(c.watchPublic().leader, false);

  // Leader presses play at 5 s -> we follow.
  c.noteBuddyWatch(leader({ version: 2, playing: true, position: 5 }), 'alex');
  assert.deepEqual(applied.map((a) => [a.playing, Math.round(a.position)]), [[true, 5]]);
  // We pause at 9 s: our version goes past theirs, so they'll follow us.
  c.watchUpdate({ playing: false, position: 9, action: true });
  assert.equal(c.watchPublic().version, 3);
  assert.equal(c.watchPublic().playing, false);
  c.noteBuddyWatch(leader({ version: 2, playing: true, position: 9.2 }), 'alex'); // their older state: ignored
  assert.equal(applied.length, 1);
  // They catch up with our pause (version 3), then press play: we follow.
  c.noteBuddyWatch(leader({ version: 4, playing: true, position: 9 }), 'alex');
  assert.equal(applied.length, 2);
  // While both play, the leader's position is our reference.
  c.watchUpdate({ playing: true, position: 20 });
  c.noteBuddyWatch(leader({ version: 4, playing: true, position: 24 }), 'alex');
  assert.equal(Math.round(synced.at(-1).position), 24);

  // The leader stops: it's over for us too.
  const ended = [];
  c.on('watchEnded', (x) => ended.push(x));
  c.noteBuddyWatch(null, 'alex');
  assert.equal(ended.length, 1);
  assert.equal(c.watchView().active, false);
});

test('videos over the wire: list, stream with seeking, and an invite reaching the buddy', async (t) => {
  const root = tmpdir();
  const sync = await freePort();
  const vdir = path.join(root, 'vids');
  const bytes = Buffer.from([...Array(1000).keys()].map((i) => i % 251));
  write(path.join(vdir, 'How to play.mp4'), bytes);
  const mk = async (name, extra) => {
    const dir = path.join(root, name);
    const c = new Controller({ dataDir: dir, pollMs: 40, downloadsDir: path.join(dir, 'Downloads'), launch: () => new Promise(() => {}) });
    await c.init();
    await c.saveSettings({
      nickname: name, romsDir: path.join(dir, 'roms'), coresDir: path.join(dir, 'cores'),
      retroarchCommand: ['/nonexistent/retroarch'], sharedSecret: 's', peerAddress: '127.0.0.1', syncPort: sync, netplayPort: await freePort(), ...extra,
    });
    return c;
  };
  // Alex shares a folder (that alone keeps the server on); Sam just watches.
  const alex = await mk('alex', { shareLibrary: false, videosDir: vdir });
  const sam = await mk('sam', { shareLibrary: false });
  t.after(async () => { await alex.dispose(); await sam.dispose(); });
  assert.ok(alex.server, 'sharing videos runs the server');
  await until(() => sam.buddy.status === 'online', 'sam to see alex');

  const list = await sam.buddyVideos();
  assert.deepEqual(list.videos.map((v) => v.name), ['How to play.mp4']);
  const id = list.videos[0].id;
  const part = await get(sync, `/files/video/${id}`, { Range: 'bytes=100-199' });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-type'], 'video/mp4');
  assert.equal(part.headers['content-range'], 'bytes 100-199/1000');
  assert.deepEqual(part.body, bytes.subarray(100, 200));
  assert.equal((await get(sync, `/files/video/${'d'.repeat(24)}`)).status, 404);
  assert.equal((await get(sync, `/files/video/${id}`, { Authorization: 'Bearer wrong' })).status, 401);

  // Alex starts watching together; Sam's regular poll brings the invite.
  const invites = [];
  sam.on('watchInvite', (x) => invites.push(x));
  await alex.watchStart('me', id, 'How to play.mp4');
  await until(() => invites.length === 1, 'the invite');
  assert.equal(invites[0].from, 'alex');
  const applied = [];
  sam.on('watchApply', (x) => applied.push(x));
  await sam.watchJoin();
  alex.watchUpdate({ playing: true, position: 3, action: true });
  await until(() => applied.length >= 1, 'sam to follow play');
  assert.equal(applied[0].playing, true);
  assert.equal(applied[0].video.where, 'buddy');
  alex.watchLeave();
  sam.watchLeave();
});

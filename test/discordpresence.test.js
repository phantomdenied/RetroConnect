'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const os = require('os');
const path = require('path');
const { DiscordPresence, activityFor, encode, decode } = require('../src/main/discord-presence');

test('Discord status text follows what you are doing', () => {
  const buddy = { nickname: 'Sam' };
  const rom = { path: 'Super Nintendo/Legend of Zelda, The - A Link to the Past (USA).sfc' };
  let a = activityFor({ buddy, hosting: { rom } });
  assert.equal(a.details, 'Playing The Legend of Zelda - A Link to the Past');
  assert.equal(a.state, 'Hosting netplay for Sam');
  assert.equal(a.system, 'Super Nintendo');
  a = activityFor({ buddy, playing: { rom, host: 'Sam' } });
  assert.equal(a.state, 'Netplay with Sam');
  a = activityFor({ playing: { rom, solo: true } });
  assert.equal(a.state, 'Playing solo');
  a = activityFor({ buddy, watch: { active: true, together: true, video: { name: 'Speedrun.mkv' } } });
  assert.deepEqual([a.details, a.state], ['Watching Speedrun', 'Together with Sam']);
  a = activityFor({ buddy: null });
  assert.deepEqual([a.details, a.state], ['Picking a game', null]);
});

test('Discord frames round-trip', () => {
  const buf = Buffer.concat([encode(1, { a: 1 }), encode(3, { b: 2 }), encode(1, { c: 3 }).subarray(0, 5)]);
  const [frames, rest] = decode(buf);
  assert.deepEqual(frames, [{ op: 1, data: { a: 1 } }, { op: 3, data: { b: 2 } }]);
  assert.equal(rest.length, 5);
});

test('talks to the Discord app: handshake, then the status, then clears it', async () => {
  const where = process.platform === 'win32'
    ? `\\\\?\\pipe\\rc-discord-test-${process.pid}-${Date.now()}`
    : path.join(os.tmpdir(), `rc-discord-test-${process.pid}-${Date.now()}`);
  const got = [];
  let sawFrame;
  const frameSeen = new Promise((r) => { sawFrame = r; });
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      const [frames, rest] = decode(Buffer.concat([buf, chunk]));
      buf = rest;
      for (const f of frames) {
        got.push(f);
        if (f.op === 0) sock.write(encode(1, { cmd: 'DISPATCH', evt: 'READY', data: {} }));
        sawFrame();
      }
    });
  });
  await new Promise((r) => server.listen(where, r));
  const logs = [];
  const p = new DiscordPresence({ clientId: '123', version: '9.9.9', log: (m) => logs.push(m), connect: () => net.createConnection(where) });
  try {
    p.update({ buddy: { nickname: 'Sam' }, hosting: { rom: { path: 'Game Boy/Tetris (World).gb' } } });
    p.setEnabled(true);
    const until = Date.now() + 5000;
    while (!got.some((f) => f.op === 1) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    await frameSeen;
    assert.deepEqual(got[0], { op: 0, data: { v: 1, client_id: '123' } });
    const set = got.find((f) => f.op === 1);
    assert.ok(set, 'sent SET_ACTIVITY');
    assert.equal(set.data.cmd, 'SET_ACTIVITY');
    assert.equal(set.data.args.activity.details, 'Playing Tetris');
    assert.equal(set.data.args.activity.state, 'Hosting netplay for Sam');
    assert.equal(set.data.args.activity.assets.large_text, 'Game Boy');
    assert.ok(logs.some((m) => /Discord/.test(m)));
    p.setEnabled(false); // clears the status before hanging up
    const until2 = Date.now() + 2000;
    while (got.filter((f) => f.op === 1).length < 2 && Date.now() < until2) await new Promise((r) => setTimeout(r, 25));
    const clear = got.filter((f) => f.op === 1)[1];
    assert.ok(clear, 'sent a clear');
    assert.equal(clear.data.args.activity, undefined);
  } finally {
    p.shutdown();
    server.close();
  }
});

test('no client id means it stays off', () => {
  const p = new DiscordPresence({ clientId: '', connect: () => { throw new Error('should not connect'); } });
  p.setEnabled(true);
  assert.equal(p.enabled, false);
});

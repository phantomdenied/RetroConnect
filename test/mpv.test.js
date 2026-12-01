'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { MpvPlayer, findMpv, INPUT_CONF } = require('../src/main/mpv');

/** A pretend mpv: records commands, answers them, and can send events. */
function fakeMpv() {
  const sent = [];
  let sock;
  const child = new EventEmitter();
  child.exitCode = null;
  child.kill = () => {};
  const spawnImpl = (exe, args) => { child.args = args; return child; };
  const connectImpl = () => {
    sock = new EventEmitter();
    sock.setEncoding = () => {};
    sock.destroy = () => {};
    sock.write = (line) => {
      const m = JSON.parse(line);
      sent.push(m.command);
      if (m.request_id) setImmediate(() => sock.emit('data', `${JSON.stringify({ request_id: m.request_id, error: 'success', data: null })}\n`));
    };
    setImmediate(() => sock.emit('connect'));
    return sock;
  };
  const event = (obj) => sock.emit('data', `${JSON.stringify(obj)}\n`);
  return { sent, child, spawnImpl, connectImpl, event };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-mpv-'));

test('starts mpv inside the given window, with our keys and no auth on the command line', async () => {
  const f = fakeMpv();
  const p = new MpvPlayer({ exe: 'mpv.exe', wid: '12345', tmpDir: tmp(), spawnImpl: f.spawnImpl, connectImpl: f.connectImpl });
  await p.start();
  assert.ok(f.child.args.includes('--wid=12345'));
  assert.ok(f.child.args.includes('--config=no'));
  assert.ok(f.child.args.some((a) => a.startsWith('--input-ipc-server=')));
  assert.deepEqual(f.sent.slice(0, 3).map((c) => c[2]), ['pause', 'time-pos', 'duration']);
  await p.load({ key: 'buddy:x', url: 'http://10.0.0.2:1/files/video/abc', headers: ['Authorization: Bearer s3cret'], at: 12, playing: false });
  assert.ok(!f.child.args.join(' ').includes('s3cret'));
  assert.deepEqual(f.sent.find((c) => c[1] === 'http-header-fields'), ['set_property', 'http-header-fields', 'Authorization: Bearer s3cret']);
  assert.deepEqual(f.sent.find((c) => c[1] === 'start'), ['set_property', 'start', '12']);
  assert.deepEqual(f.sent[f.sent.length - 1], ['loadfile', 'http://10.0.0.2:1/files/video/abc', 'replace']);
  assert.match(INPUT_CONF, /rc-fullscreen/);
});

test('reports what the user does, not what we do to follow the buddy', async () => {
  const f = fakeMpv();
  const p = new MpvPlayer({ exe: 'mpv.exe', wid: '1', tmpDir: tmp(), spawnImpl: f.spawnImpl, connectImpl: f.connectImpl });
  const actions = [];
  p.on('action', (a) => actions.push(a));
  await p.load({ key: 'me:a', file: 'C:/v.mp4', at: 0, playing: true });
  // The file starting (what we asked for) isn't an action.
  f.event({ event: 'property-change', name: 'pause', data: false });
  f.event({ event: 'playback-restart' });
  assert.equal(actions.length, 0);
  // We follow the buddy: pause at 30s. Not an action either.
  await p.apply({ playing: false, position: 30 });
  f.event({ event: 'property-change', name: 'time-pos', data: 30 });
  f.event({ event: 'property-change', name: 'pause', data: true });
  f.event({ event: 'playback-restart' });
  assert.equal(actions.length, 0);
  assert.ok(f.sent.some((c) => c[0] === 'seek' && c[1] === 30));
  // Now the user presses play: that is one.
  f.event({ event: 'property-change', name: 'pause', data: false });
  assert.deepEqual(actions, [{ playing: true, position: 30 }]);
  // And seeks.
  f.event({ event: 'property-change', name: 'time-pos', data: 95 });
  f.event({ event: 'playback-restart' });
  assert.deepEqual(actions[1], { playing: true, position: 95 });
});

test('full screen keys, errors and exit come through as events', async () => {
  const f = fakeMpv();
  const p = new MpvPlayer({ exe: 'mpv.exe', wid: '1', tmpDir: tmp(), spawnImpl: f.spawnImpl, connectImpl: f.connectImpl });
  await p.start();
  const got = [];
  p.on('fullscreen', (x) => got.push(['fs', x]));
  p.on('failed', (x) => got.push(['failed', x.message]));
  p.on('exit', (c) => got.push(['exit', c]));
  f.event({ event: 'client-message', args: ['rc-fullscreen'] });
  f.event({ event: 'client-message', args: ['rc-exit-fullscreen'] });
  f.event({ event: 'end-file', reason: 'error', file_error: 'loading failed' });
  f.child.emit('exit', 0);
  assert.deepEqual(got, [['fs', 'toggle'], ['fs', 'exit'], ['failed', 'loading failed'], ['exit', 0]]);
  await assert.rejects(p.command('stop'), /isn't running/);
});

test('control bar: volume, mute, subtitles, sound track and seeking; tracks reported', async () => {
  const f = fakeMpv();
  const p = new MpvPlayer({ exe: 'mpv.exe', wid: '1', tmpDir: tmp(), spawnImpl: f.spawnImpl, connectImpl: f.connectImpl });
  const props = [];
  p.on('props', (x) => props.push(x));
  await p.load({ key: 'me:a', file: 'C:/v.mkv', at: 0, playing: true });
  f.event({ event: 'property-change', name: 'track-list', data: [
    { id: 1, type: 'video' }, { id: 1, type: 'audio', lang: 'eng' }, { id: 2, type: 'audio', lang: 'jpn', title: 'Japanese' },
    { id: 1, type: 'sub', lang: 'eng' }, { id: 2, type: 'sub', title: 'Signs' },
  ] });
  const last = props[props.length - 1];
  assert.deepEqual(last.audios.map((t) => t.label), ['eng', 'Japanese · jpn']);
  assert.deepEqual(last.subs.map((t) => t.id), [1, 2]);
  await p.control('volume', 500);
  await p.control('mute', true);
  await p.control('sub', 2);
  await p.control('sub', null);
  await p.control('audio', 2);
  await p.control('seek', -5);
  const sets = f.sent.slice(-6);
  assert.deepEqual(sets, [
    ['set_property', 'volume', 130], ['set_property', 'mute', true], ['set_property', 'sid', 2],
    ['set_property', 'sid', 'no'], ['set_property', 'aid', 2], ['seek', 0, 'absolute'],
  ]);
  await assert.rejects(p.control('loadfile', 'x'), /Unknown player control/);
});

test('drawing modes: each later mode avoids the graphics card more; keys never reach the log', async () => {
  const { VIDEO_MODES, redact } = require('../src/main/mpv');
  for (const [mode, want] of [[0, '--hwdec=auto-safe'], [2, '--d3d11-warp=yes'], [3, '--vo=direct3d']]) {
    const f = fakeMpv();
    const p = new MpvPlayer({ exe: 'mpv.exe', wid: '1', tmpDir: tmp(), mode, spawnImpl: f.spawnImpl, connectImpl: f.connectImpl });
    await p.start();
    assert.ok(f.child.args.includes(want), `mode ${mode}`);
    assert.ok(!f.child.args.some((a) => a.startsWith('--log-file')));
  }
  assert.equal(VIDEO_MODES.length, 4);
  const line = redact('Set property: http-header-fields="Authorization: Bearer abc123" -> 1');
  assert.ok(!line.includes('abc123') && line.includes('[hidden]'));
  assert.equal(redact('Bearer xyz'), 'Bearer [hidden]');
});

test('reports a video whose picture never appears', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeMpv();
  const p = new MpvPlayer({ exe: 'mpv.exe', wid: '1', tmpDir: tmp(), spawnImpl: f.spawnImpl, connectImpl: f.connectImpl });
  const seen = [];
  p.on('novideo', (x) => seen.push(x));
  const started = p.start();
  t.mock.timers.tick(10);
  await started;
  await p.load({ key: 'me:a', file: 'C:/v.mkv' });
  f.event({ event: 'property-change', name: 'track-list', data: [{ id: 1, type: 'video' }] });
  f.event({ event: 'file-loaded' });
  t.mock.timers.tick(7000);
  assert.deepEqual(seen, [{ mode: 0 }]);
});

test('findMpv looks in the installed app first, then vendor/', () => {
  const res = tmp();
  const root = tmp();
  assert.equal(findMpv({ resourcesPath: res, appRoot: root }), null);
  fs.mkdirSync(path.join(root, 'vendor', 'mpv'), { recursive: true });
  fs.writeFileSync(path.join(root, 'vendor', 'mpv', 'mpv.exe'), '');
  assert.equal(findMpv({ resourcesPath: res, appRoot: root }), path.join(root, 'vendor', 'mpv', 'mpv.exe'));
  fs.mkdirSync(path.join(res, 'mpv'));
  fs.writeFileSync(path.join(res, 'mpv', 'mpv.exe'), '');
  assert.equal(findMpv({ resourcesPath: res, appRoot: root }), path.join(res, 'mpv', 'mpv.exe'));
});

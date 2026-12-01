'use strict';
// Making shared videos play: spotting AC-3/DTS sound or HEVC pictures, and converting.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const mediafix = require('../src/main/mediafix');
const { Controller } = require('../src/main/controller');

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-fix-'));
const FFMPEG = mediafix.findFfmpeg(null);
const real = { skip: FFMPEG ? false : 'ffmpeg not installed here' };

/** A short test clip made by ffmpeg itself. */
function clip(file, { vcodec = 'libx264', acodec = 'ac3', seconds = 3 } = {}) {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=duration=${seconds}:size=320x240:rate=25`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:v', vcodec, '-pix_fmt', 'yuv420p', '-c:a', acodec, '-ac', '2', '-shortest', file]);
  return file;
}

const SAMPLE = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'Double Dragon.mp4':
  Duration: 01:35:32.42, start: 0.000000, bitrate: 3520 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080, 2998 kb/s, 23.98 fps
  Stream #0:1[0x2](eng): Audio: ac3 (ac-3 / 0x332D6361), 48000 Hz, 5.1(side), fltp, 384 kb/s (default)
  Stream #0:2[0x3](eng): Data: bin_data (text / 0x74786574)
  Stream #0:3: Video: mjpeg (Baseline), yuvj420p, 600x900 (attached pic)`;

test('reads what is inside a video and decides what to fix', () => {
  const info = mediafix.parseProbe(SAMPLE);
  assert.deepEqual(info.video, ['h264']); // the cover picture doesn't count
  assert.deepEqual(info.audio, ['ac3']);
  assert.equal(Math.round(info.duration), 5732);
  const a = mediafix.assess(info);
  assert.equal(a.fix, 'audio');
  assert.match(a.why, /AC-3/);
  assert.equal(mediafix.assess({ video: ['h264'], audio: ['aac'], duration: 1 }).fix, null);
  assert.equal(mediafix.assess({ video: ['hevc'], audio: ['aac'], duration: 1 }).fix, 'all');
  assert.equal(mediafix.assess({ video: ['h264'], audio: ['dts'], duration: 1 }).fix, 'audio');
  assert.equal(mediafix.assess({ video: ['vp9'], audio: [], duration: 1 }).fix, null); // no sound at all: nothing to fix
  const args = mediafix.fixArgs('in.mkv', 'out.mp4', 'audio');
  assert.deepEqual(args.slice(args.indexOf('-c:v'), args.indexOf('-c:v') + 2), ['-c:v', 'copy']);
  assert.ok(mediafix.fixArgs('a', 'b', 'all').includes('libx264'));
});

test('finds ffmpeg in our tools folder or on PATH', () => {
  const dir = tmpdir();
  assert.equal(mediafix.findFfmpeg(dir, { PATH: '' }), null);
  const exe = path.join(dir, 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  assert.equal(mediafix.findFfmpeg(dir, { PATH: '' }), exe);
  const onPath = tmpdir();
  const exe2 = path.join(onPath, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  fs.writeFileSync(exe2, '');
  assert.equal(mediafix.findFfmpeg(null, { PATH: onPath }), exe2);
});

test('getting ffmpeg: download, unpack, keep only ffmpeg.exe', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const dir = tmpdir();
  const got = [];
  const exe = await mediafix.installFfmpeg(dir, {
    download: async (url, dest) => { got.push(url); fs.writeFileSync(dest, 'zip'); },
    extract: async (zip, dest) => {
      fs.mkdirSync(path.join(dest, 'ffmpeg-8.0-essentials_build', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(dest, 'ffmpeg-8.0-essentials_build', 'bin', 'ffmpeg.exe'), 'exe');
    },
  });
  assert.deepEqual(got, [mediafix.FFMPEG_URL]);
  assert.equal(exe, path.join(dir, 'ffmpeg', 'ffmpeg.exe'));
  assert.deepEqual(fs.readdirSync(dir), ['ffmpeg']); // the download and unpacked folder are cleaned up
});

test('real ffmpeg: AC-3 sound is fixed in place, the picture copied, the original binned', real, async () => {
  const dir = tmpdir();
  const src = clip(path.join(dir, 'Movie (1994).mp4'));
  const before = await mediafix.probe(FFMPEG, src);
  assert.equal(before.fix, 'audio');
  assert.equal(before.audio, 'ac3');
  const binned = [];
  const progress = [];
  const out = await mediafix.fix(FFMPEG, src, {
    mode: before.fix, duration: before.duration,
    onProgress: (p) => progress.push(p),
    remove: async (p) => { binned.push(p); fs.renameSync(p, path.join(os.tmpdir(), `binned-${Date.now()}.mp4`)); },
  });
  assert.equal(out, src, 'same name');
  assert.deepEqual(binned, [src]);
  const after = await mediafix.probe(FFMPEG, out);
  assert.equal(after.audio, 'aac');
  assert.equal(after.video, 'h264');
  assert.equal(after.fix, null);
  assert.ok(progress.length && progress.at(-1) > 0.5, 'progress reported');
  assert.deepEqual(fs.readdirSync(dir), ['Movie (1994).mp4'], 'no temp files left');
});

test('real ffmpeg: an .mkv becomes an .mp4; an HEVC picture is converted too', real, async () => {
  const dir = tmpdir();
  const mkv = clip(path.join(dir, 'Show S01E01.mkv'));
  const out = await mediafix.fix(FFMPEG, mkv, { mode: 'audio', remove: async (p) => fs.rmSync(p) });
  assert.equal(out, path.join(dir, 'Show S01E01.mp4'));
  assert.deepEqual(fs.readdirSync(dir), ['Show S01E01.mp4']);

  let hevc;
  try { hevc = clip(path.join(dir, 'Clip.mkv'), { vcodec: 'libx265', acodec: 'aac' }); } catch { return; } // no x265 in this build
  const a = await mediafix.probe(FFMPEG, hevc);
  assert.equal(a.fix, 'all');
  const fixed = await mediafix.fix(FFMPEG, hevc, { mode: 'all', remove: async (p) => fs.rmSync(p) });
  assert.equal((await mediafix.probe(FFMPEG, fixed)).video, 'h264');

  // A clash is refused before anything is touched.
  const again = clip(path.join(dir, 'Show S01E01.mov'));
  await assert.rejects(mediafix.fix(FFMPEG, again, { mode: 'audio', remove: async () => assert.fail('must not remove') }), /already a Show S01E01\.mp4/);
});

test('the app: checks a shared video, fixes it, and the buddy hears about it', real, async (t) => {
  const root = tmpdir();
  const vdir = path.join(root, 'vids', 'Movies');
  fs.mkdirSync(vdir, { recursive: true });
  clip(path.join(vdir, 'Double Dragon.mp4'));
  const binned = [];
  const c = new Controller({ dataDir: path.join(root, 'data'), pollMs: 60000, trash: async (p) => { binned.push(p); fs.rmSync(p); } });
  await c.init();
  t.after(() => c.dispose());
  await c.saveSettings({ videosDir: path.join(root, 'vids'), sharedSecret: 's', shareLibrary: false });
  const [v] = (await c.myVideos()).videos;
  const info = await c.videoInfo(v.id);
  assert.equal(info.fix, 'audio');
  assert.match(info.why, /AC-3/);
  const r = await c.fixVideo(v.id);
  assert.equal(r.name, 'Movies/Double Dragon.mp4');
  assert.equal(r.mode, 'audio');
  assert.equal(binned.length, 1);
  assert.equal((await c.videoInfo(r.id)).fix, null);
  assert.deepEqual(await c.fixVideo(r.id), { name: 'Movies/Double Dragon.mp4', already: true });
});

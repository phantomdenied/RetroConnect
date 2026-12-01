'use strict';
// Making shared videos play in the built-in player.
//
// The player (Chromium) shows H.264 / VP8 / VP9 / AV1 pictures with AAC, MP3,
// Opus, Vorbis or FLAC sound. Blu-ray rips often carry AC-3 or DTS sound: the
// picture plays but the volume control is greyed out. Some files are HEVC,
// MPEG-4 (XviD) or VC-1, whose picture doesn't play at all.
//
// ffmpeg reads what's inside a file and converts it: only the sound (picture
// copied untouched: quick, no quality loss) or, when the picture is the
// problem, both (slow, roughly as long as the video). The result replaces the
// original as an .mp4 with the same name; the original goes to the Recycle Bin.

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');

const OK_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const OK_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);

// The "essentials" build from gyan.dev, the same one `winget install ffmpeg` installs.
const FFMPEG_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';

const NAMES = {
  ac3: 'AC-3 (Dolby Digital)', eac3: 'E-AC-3 (Dolby Digital Plus)', dts: 'DTS', truehd: 'Dolby TrueHD',
  mlp: 'Dolby TrueHD', hevc: 'HEVC (H.265)', mpeg4: 'MPEG-4 (XviD/DivX)', vc1: 'VC-1', mpeg2video: 'MPEG-2',
  wmav2: 'WMA', wmv3: 'WMV', msmpeg4v3: 'DivX 3',
};
const niceCodec = (c) => NAMES[c] || (/^pcm_/.test(c) ? 'PCM' : String(c || '').toUpperCase());

const exeName = (n) => (process.platform === 'win32' ? `${n}.exe` : n);

/** Where ffmpeg is: our own copy, then PATH, then winget's folders. null if none. */
function findFfmpeg(toolsDir, env = process.env) {
  const tries = [];
  if (toolsDir) tries.push(path.join(toolsDir, 'ffmpeg', exeName('ffmpeg')));
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) if (dir) tries.push(path.join(dir, exeName('ffmpeg')));
  const local = env.LOCALAPPDATA;
  if (local) {
    tries.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
    const pkgs = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const p of fs.readdirSync(pkgs).filter((n) => /ffmpeg/i.test(n))) {
        for (const inner of fs.readdirSync(path.join(pkgs, p))) tries.push(path.join(pkgs, p, inner, 'bin', 'ffmpeg.exe'));
      }
    } catch { /* no winget packages */ }
  }
  return tries.find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
}

/** Codecs and length from `ffmpeg -i` output. Cover-art "video" streams are ignored. */
function parseProbe(text) {
  const video = [];
  const audio = [];
  for (const m of String(text).matchAll(/Stream #\d+:\d+[^:]*: (Video|Audio): ([a-z0-9_]+)([^\n]*)/gi)) {
    if (m[1] === 'Video' && !/attached pic/i.test(m[3])) video.push(m[2].toLowerCase());
    if (m[1] === 'Audio') audio.push(m[2].toLowerCase());
  }
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(text));
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  return { video, audio, duration };
}

/** What (if anything) needs converting so the player shows it with sound. */
function assess(info) {
  const audio = info.audio[0] || null;
  const video = info.video[0] || null;
  const audioOk = !audio || OK_AUDIO.has(audio);
  const videoOk = !video || OK_VIDEO.has(video);
  let why = null;
  if (!videoOk) why = `The picture is ${niceCodec(video)}, which the player can't show.`;
  else if (!audioOk) why = `The sound is ${niceCodec(audio)}, which the player can't play.`;
  return { audio, video, audioOk, videoOk, fix: !videoOk ? 'all' : !audioOk ? 'audio' : null, why, duration: info.duration };
}

function run(exe, args, { onLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true });
    let err = '';
    let buf = '';
    child.stdout.on('data', (c) => {
      if (!onLine) return;
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    child.stderr.on('data', (c) => { err += c; if (err.length > 200000) err = err.slice(-100000); });
    child.on('error', (e) => reject(new Error(`Couldn't run ffmpeg: ${e.message}`)));
    child.on('exit', (code) => resolve({ code, stderr: err }));
  });
}

async function probe(ffmpeg, file) {
  const { stderr } = await run(ffmpeg, ['-hide_banner', '-i', file]); // exits 1 ("no output"): that's fine
  const info = parseProbe(stderr);
  if (!info.video.length && !info.audio.length) throw new Error(`ffmpeg couldn't read ${path.basename(file)}`);
  return assess(info);
}

function fixArgs(input, output, mode) {
  const video = mode === 'all'
    ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p']
    : ['-c:v', 'copy'];
  return ['-hide_banner', '-nostats', '-y', '-i', input,
    '-map', '0:v:0', '-map', '0:a?', ...video,
    '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-sn', '-dn',
    '-movflags', '+faststart', '-progress', 'pipe:1', output];
}

/**
 * Convert `file` so it plays. Writes a hidden temp file next to it, sends the
 * original to `remove` (the Recycle Bin), then gives the result the original's
 * name with .mp4. Returns the new path.
 */
async function fix(ffmpeg, file, { mode = 'audio', duration = 0, onProgress = null, remove, runImpl = run } = {}) {
  const dir = path.dirname(file);
  const stem = path.basename(file, path.extname(file));
  const final = path.join(dir, `${stem}.mp4`);
  if (path.resolve(final).toLowerCase() !== path.resolve(file).toLowerCase() && fs.existsSync(final)) {
    throw new Error(`There's already a ${stem}.mp4 in that folder. Rename one of them first.`);
  }
  const { size } = await fsp.stat(file);
  if (fsp.statfs) {
    try {
      const s = await fsp.statfs(dir);
      const free = s.bavail * s.bsize;
      if (free < size * 1.05 + 200e6) throw Object.assign(new Error(`Not enough free space on that drive: it needs about ${Math.ceil(size / 1e9)} GB.`), { space: true });
    } catch (err) { if (err.space) throw err; }
  }
  const tmp = path.join(dir, `.rc-fix-${crypto.randomBytes(4).toString('hex')}.mp4`);
  try {
    const { code, stderr } = await runImpl(ffmpeg, fixArgs(file, tmp, mode), {
      onLine: (line) => {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m && duration && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / duration));
      },
    });
    if (code !== 0) throw new Error(`Converting failed: ${String(stderr).trim().split('\n').pop() || `ffmpeg exit code ${code}`}`);
    const st = await fsp.stat(tmp).catch(() => null);
    if (!st || !st.size) throw new Error('Converting failed: ffmpeg made an empty file');
    await remove(file);
    await fsp.rename(tmp, final);
    return final;
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/** Download ffmpeg into toolsDir/ffmpeg (Windows). Returns the exe path. */
async function installFfmpeg(toolsDir, { download, extract, onProgress = null, url = FFMPEG_URL } = {}) {
  if (process.platform !== 'win32') throw new Error('Install ffmpeg with your package manager, then try again');
  const work = path.join(toolsDir, `ffmpeg-dl-${Date.now()}`);
  await fsp.mkdir(work, { recursive: true });
  try {
    const zip = path.join(work, 'ffmpeg.zip');
    await download(url, zip, (p) => onProgress && onProgress({ label: 'Downloading ffmpeg', ...p }));
    if (onProgress) onProgress({ label: 'Unpacking ffmpeg', done: 0, total: 1 });
    await extract(zip, path.join(work, 'x'));
    const found = await findFile(path.join(work, 'x'), 'ffmpeg.exe', 3);
    if (!found) throw new Error("Couldn't find ffmpeg.exe in the download");
    const destDir = path.join(toolsDir, 'ffmpeg');
    await fsp.mkdir(destDir, { recursive: true });
    const dest = path.join(destDir, 'ffmpeg.exe');
    await fsp.copyFile(found, dest);
    return dest;
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

async function findFile(dir, name, depth) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name) return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const r = await findFile(path.join(dir, e.name), name, depth - 1);
    if (r) return r;
  }
  return null;
}

module.exports = { findFfmpeg, parseProbe, assess, probe, fixArgs, fix, installFfmpeg, niceCodec, FFMPEG_URL };

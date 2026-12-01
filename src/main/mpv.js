'use strict';
// The video player: mpv (https://mpv.io), bundled with the app. It plays
// practically any file (Dolby/DTS sound, HEVC, MKV, AVI, subtitles), which
// the built-in Chromium player can't.
//
// mpv draws into a borderless window RetroConnect keeps lined up over the
// video area of the Videos page (--wid), and is driven through its JSON IPC
// pipe: load, play/pause, seek, and property changes back (pause, time-pos).
// Play/pause/seek the user does in mpv are reported as "action" events so
// watching together can follow them; changes we make for the buddy are not.

const fs = require('fs');
const net = require('net');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

/** Where the bundled mpv is: resources/mpv in the installed app, vendor/mpv when run from source. */
function findMpv({ resourcesPath = process.resourcesPath, appRoot = path.join(__dirname, '..', '..') } = {}) {
  const tries = [];
  if (resourcesPath) tries.push(path.join(resourcesPath, 'mpv', 'mpv.exe'));
  tries.push(path.join(appRoot, 'vendor', 'mpv', 'mpv.exe'));
  return tries.find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
}

// Keys inside the player: f / double-click = full screen, Esc leaves it.
const INPUT_CONF = [
  'f script-message rc-fullscreen',
  'MBTN_LEFT cycle pause',
  'MBTN_LEFT_DBL script-message rc-fullscreen',
  'ESC script-message rc-exit-fullscreen',
  'q ignore', 'Q ignore', // quitting is the app's job (the ✕ button)
  '',
].join('\n');

// Ways of drawing the picture, tried in turn when one shows nothing on a PC
// (old graphics cards and drivers): the normal one; Direct3D 11 without
// hardware decoding; Direct3D 11 drawn in software (needs no graphics card);
// then old Direct3D 9.
const VIDEO_MODES = [
  ['--hwdec=auto-safe'],
  ['--vo=gpu', '--gpu-api=d3d11', '--hwdec=no'],
  ['--vo=gpu', '--gpu-api=d3d11', '--d3d11-warp=yes', '--hwdec=no'],
  ['--vo=direct3d', '--hwdec=no'],
];

/** Never let a key or password reach a log. */
function redact(text) {
  return text.replace(/(Bearer\s+)\S+/gi, '$1[hidden]').replace(/(Authorization:\s*)[^,\n"]+/gi, '$1[hidden]');
}

class MpvPlayer extends EventEmitter {
  /** exe: mpv.exe; wid: the window handle mpv draws into; tmpDir: for its key bindings. */
  constructor({ exe, wid = null, tmpDir, headless = false, mode = 0, logFile = null, spawnImpl = spawn, connectImpl = net.connect }) {
    super();
    this.exe = exe;
    this.wid = wid;
    this.headless = headless; // no picture or sound: only for reading a file's details
    this.mode = VIDEO_MODES[mode] ? mode : 0;
    this.logFile = logFile;
    this.voConfigured = false;
    this.noVideoTimer = null;
    this.tmpDir = tmpDir;
    this.spawnImpl = spawnImpl;
    this.connectImpl = connectImpl;
    this.pipe = process.platform === 'win32'
      ? `\\\\.\\pipe\\retroconnect-mpv-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : path.join(tmpDir, `retroconnect-mpv-${process.pid}.sock`);
    this.child = null;
    this.sock = null;
    this.reqId = 0;
    this.pending = new Map();
    this.paused = true;
    this.position = 0;
    this.duration = 0;
    this.expect = null; // { until, playing, position }: a change we're making ourselves
    this.loaded = null; // { key }
    this.lastTick = 0;
  }

  async start() {
    if (this.sock) return;
    fs.mkdirSync(this.tmpDir, { recursive: true });
    const inputConf = path.join(this.tmpDir, 'mpv-input.conf');
    fs.writeFileSync(inputConf, INPUT_CONF);
    const args = this.headless ? [
      `--input-ipc-server=${this.pipe}`, '--config=no', '--idle=yes', '--vo=null', '--ao=null',
      '--force-window=no', '--no-terminal', '--msg-level=all=no', '--load-scripts=no', '--ytdl=no',
    ] : [
      `--wid=${this.wid}`,
      `--input-ipc-server=${this.pipe}`,
      '--config=no', // the user's own mpv settings don't apply here
      `--input-conf=${inputConf}`,
      // The picture window opens with the first video (after our log is listening).
      '--idle=yes', '--force-window=no', '--keep-open=yes',
      '--osc=yes', '--osd-level=1', '--cursor-autohide=1500',
      ...VIDEO_MODES[this.mode],
      '--sub-auto=fuzzy', '--audio-channels=stereo',
      '--no-terminal', '--msg-level=all=warn', '--ytdl=no',
      '--background-color=#000000',
    ];
    this.child = this.spawnImpl(this.exe, args, { windowsHide: true, stdio: 'ignore' });
    this.child.on('exit', (code) => {
      this.child = null;
      if (this.log) { this.log.end(`mpv exited (${code})\n`); this.log = null; }
      if (this.sock) this.sock.destroy();
      this.sock = null;
      this.emit('exit', code);
    });
    this.child.on('error', (err) => this.emit('error', err));
    // The pipe appears a moment after mpv starts.
    let lastErr = null;
    for (let i = 0; i < 100 && this.child; i++) {
      try {
        this.sock = await new Promise((resolve, reject) => {
          const s = this.connectImpl(this.pipe);
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        });
        break;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (!this.sock) throw new Error(`The video player didn't start${lastErr ? ` (${lastErr.code || lastErr.message})` : ''}`);
    let buf = '';
    this.sock.setEncoding('utf8');
    this.sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this.onMessage(line);
      }
    });
    this.sock.on('error', () => {});
    if (this.logFile && !this.headless) {
      // Our own log of what the player says (info level and up). Not mpv's --log-file: that one
      // also records settings like the buddy's Authorization header.
      try {
        this.log = fs.createWriteStream(this.logFile, { flags: 'w' });
        this.log.on('error', () => { this.log = null; });
        this.log.write(`${new Date().toISOString()} mpv started (drawing mode ${this.mode + 1})\n`);
        await this.command('request_log_messages', 'v');
      } catch { this.log = null; }
    }
    await this.command('observe_property', 1, 'pause');
    await this.command('observe_property', 2, 'time-pos');
    await this.command('observe_property', 3, 'duration');
    if (!this.headless) {
      for (const [i, name] of ['volume', 'mute', 'track-list', 'sid', 'aid', 'vo-configured'].entries()) await this.command('observe_property', 4 + i, name);
    }
  }

  /** What the app's control bar shows: volume, mute, subtitle and sound tracks. */
  propsView() {
    const p = this.props || {};
    const tracks = Array.isArray(p['track-list']) ? p['track-list'] : [];
    const pick = (type) => tracks.filter((t) => t && t.type === type && Number.isInteger(t.id)).slice(0, 60).map((t) => ({
      id: t.id,
      label: [t.title, t.lang].filter((x) => typeof x === 'string' && x).map((x) => x.slice(0, 60)).join(' · ') || `Track ${t.id}`,
      external: Boolean(t.external),
    }));
    return {
      duration: this.duration,
      volume: typeof p.volume === 'number' ? p.volume : 100,
      mute: p.mute === true,
      subs: pick('sub'),
      audios: pick('audio'),
      sid: Number.isInteger(p.sid) ? p.sid : null,
      aid: Number.isInteger(p.aid) ? p.aid : null,
    };
  }

  command(...args) {
    if (!this.sock) return Promise.reject(new Error('The video player isn\'t running'));
    const id = ++this.reqId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`The video player didn't answer (${args[0]})`));
      }, 5000);
      const done = (fn) => (x) => { clearTimeout(timer); fn(x); };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.sock.write(`${JSON.stringify({ command: args, request_id: id })}\n`);
    });
  }

  onMessage(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.request_id && this.pending.has(m.request_id)) {
      const p = this.pending.get(m.request_id);
      this.pending.delete(m.request_id);
      if (m.error && m.error !== 'success') p.reject(new Error(`mpv: ${m.error}`));
      else p.resolve(m.data);
      return;
    }
    if (m.event === 'property-change') {
      if (m.name === 'pause') {
        this.paused = m.data !== false;
        this.userChange();
      } else if (m.name === 'time-pos' && typeof m.data === 'number') {
        this.position = m.data;
        if (Date.now() - this.lastTick > 450) {
          this.lastTick = Date.now();
          this.emit('tick', { playing: !this.paused, position: this.position });
        }
      } else if (m.name === 'duration') {
        this.duration = typeof m.data === 'number' ? m.data : 0;
        this.emit('props', this.propsView());
      } else if (m.name === 'vo-configured') {
        this.voConfigured = m.data === true;
      } else if (['volume', 'mute', 'track-list', 'sid', 'aid'].includes(m.name)) {
        this.props = { ...(this.props || {}), [m.name]: m.data };
        this.emit('props', this.propsView());
      }
    } else if (m.event === 'playback-restart') {
      this.userChange(); // a seek finished (or a file started)
    } else if (m.event === 'log-message') {
      // Info and up from everything; the details only from the picture output (vo).
      const keep = ['fatal', 'error', 'warn', 'info'].includes(m.level) || /^vo\b|^vo\//.test(String(m.prefix));
      if (this.log && keep) this.log.write(`[${m.prefix}] ${m.level}: ${redact(String(m.text || '')).slice(0, 2000)}${String(m.text || '').endsWith('\n') ? '' : '\n'}`);
    } else if (m.event === 'file-loaded') {
      this.emit('loaded');
      // A video whose picture never appears: this PC needs another way of drawing it.
      clearTimeout(this.noVideoTimer);
      if (!this.headless) {
        setTimeout(() => this.logPicture(), 3000);
        this.noVideoTimer = setTimeout(() => {
          if (this.loaded && this.hasVideo() && !this.voConfigured) this.emit('novideo', { mode: this.mode });
        }, 6000);
      }
    } else if (m.event === 'end-file' && m.reason === 'error') {
      this.emit('failed', { message: m.file_error || 'unknown error' });
    } else if (m.event === 'client-message' && Array.isArray(m.args)) {
      if (m.args[0] === 'rc-fullscreen') this.emit('fullscreen', 'toggle');
      if (m.args[0] === 'rc-exit-fullscreen') this.emit('fullscreen', 'exit');
    }
  }

  /** Did the user just press play/pause or seek (not us, following the buddy)? */
  userChange() {
    const e = this.expect;
    if (e && Date.now() < e.until) {
      const posOk = e.position === null || Math.abs(this.position - e.position) < 1.5;
      if ((!this.paused) === e.playing && posOk) return;
    }
    if (!this.loaded) return;
    this.expect = null;
    this.emit('action', { playing: !this.paused, position: this.position });
  }

  /** Open a file or a URL; headers go with HTTP requests (never on the command line). */
  async load({ key, file, url, headers = [], at = 0, playing = true }) {
    await this.start();
    this.loaded = null;
    this.expect = { until: Date.now() + 6000, playing, position: at };
    await this.command('set_property', 'http-header-fields', headers.join(','));
    await this.command('set_property', 'start', String(Math.max(0, at || 0)));
    await this.command('set_property', 'pause', !playing);
    await this.command('loadfile', file || url, 'replace');
    this.position = at || 0;
    this.paused = !playing;
    this.loaded = { key };
  }

  /** Into the log: is the picture output working, and how big is it? */
  async logPicture() {
    if (!this.log || !this.sock) return;
    const get = (n) => this.command('get_property', n).catch(() => null);
    const info = {
      vo: await get('current-vo'), configured: await get('vo-configured'), hwdec: await get('hwdec-current'),
      osd: [await get('osd-width'), await get('osd-height')].join('x'), video: [await get('width'), await get('height')].join('x'),
      dropped: await get('frame-drop-count'), displays: await get('display-names'),
    };
    if (this.log) this.log.write(`[rc] picture: ${JSON.stringify(info)}\n`);
  }

  /** Does the open file have a picture (not just cover art)? */
  hasVideo() {
    const tracks = this.props && Array.isArray(this.props['track-list']) ? this.props['track-list'] : [];
    return tracks.some((t) => t && t.type === 'video' && !t.albumart && !t.image);
  }

  /** The app's control bar: what the user pressed. Play/pause and seeks count as their actions. */
  async control(op, value) {
    if (!this.loaded) return;
    const int = (x) => (Number.isInteger(Number(x)) && Number(x) > 0 ? Number(x) : null);
    this.expect = null;
    if (op === 'pause') return this.command('set_property', 'pause', Boolean(value));
    if (op === 'seek') {
      const to = Number(value);
      if (!Number.isFinite(to)) throw new Error('Bad position');
      return this.command('seek', Math.max(0, to), 'absolute');
    }
    if (op === 'volume') {
      const v = Number(value);
      if (!Number.isFinite(v)) throw new Error('Bad volume');
      return this.command('set_property', 'volume', Math.min(130, Math.max(0, v)));
    }
    if (op === 'mute') return this.command('set_property', 'mute', Boolean(value));
    if (op === 'sub') return this.command('set_property', 'sid', int(value) || 'no');
    if (op === 'audio') return int(value) ? this.command('set_property', 'aid', int(value)) : undefined;
    throw new Error(`Unknown player control: ${op}`);
  }

  /** Follow the buddy: play/pause and jump to their spot. */
  async apply({ playing, position }) {
    if (!this.loaded) return;
    this.expect = { until: Date.now() + 4000, playing, position };
    if (typeof position === 'number' && Math.abs(this.position - position) > 0.5) {
      await this.command('seek', position, 'absolute').catch(() => {});
    }
    await this.command('set_property', 'pause', !playing).catch(() => {});
  }

  async stop() {
    this.loaded = null;
    if (this.sock) await this.command('stop').catch(() => {});
  }

  quit() {
    this.loaded = null;
    if (this.log) { this.log.end(); this.log = null; }
    clearTimeout(this.noVideoTimer);
    if (this.sock) this.sock.write(`${JSON.stringify({ command: ['quit'] })}\n`);
    const child = this.child;
    setTimeout(() => { if (child && child.exitCode === null) child.kill(); }, 1500);
  }
}

/**
 * A video's details, read by a hidden mpv: { duration, width, height, video, audio, channels }.
 * video/audio are codec names (h264, hevc, aac, ac3...).
 */
async function probe({ exe, tmpDir, file, timeoutMs = 10000, spawnImpl, connectImpl }) {
  const p = new MpvPlayer({ exe, tmpDir, headless: true, spawnImpl, connectImpl });
  let timer;
  try {
    await p.start();
    const loaded = new Promise((resolve, reject) => {
      p.once('loaded', resolve);
      p.once('failed', (e) => reject(new Error(`Couldn't read the video (${e.message})`)));
      p.once('exit', () => reject(new Error('The video player stopped')));
      timer = setTimeout(() => reject(new Error('Reading the video took too long')), timeoutMs);
    });
    await p.command('set_property', 'pause', true);
    await p.command('loadfile', file, 'replace');
    await loaded;
    const get = (name) => p.command('get_property', name).catch(() => null);
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    const str = (x) => (typeof x === 'string' ? x.toLowerCase().slice(0, 40) : null);
    return {
      duration: num(await get('duration')),
      width: num(await get('width')),
      height: num(await get('height')),
      video: str(await get('video-format')),
      audio: str(await get('audio-codec-name')),
      channels: num(await get('audio-params/channel-count')),
    };
  } finally {
    clearTimeout(timer);
    p.quit();
  }
}

module.exports = { MpvPlayer, findMpv, probe, redact, INPUT_CONF, VIDEO_MODES };

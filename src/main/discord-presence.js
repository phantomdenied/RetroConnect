'use strict';
// Discord "Rich Presence": shows what you're doing in RetroConnect on your
// Discord profile ("Playing Super Mario World · Hosting for Sam").
//
// Talks to the Discord desktop app over its local pipe (discord-ipc-0..9),
// the same way Discord's own SDK does. Nothing goes over the internet from
// here, and if Discord isn't running we just try again later.

const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { cleanTitle } = require('./describe');

// RetroConnect's application on the Discord developer portal. Its art asset
// "logo" is the big picture on the profile card.
const CLIENT_ID = process.env.RETROCONNECT_DISCORD_CLIENT_ID || '1578587993852219435';

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };
const RETRY_MS = 30e3; // Discord not running: look again this often
const MIN_GAP_MS = 4e3; // Discord allows about 5 updates per 20 seconds

function pipePath(i) {
  if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${i}`;
  const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || process.env.TEMP || os.tmpdir();
  return path.join(dir, `discord-ipc-${i}`);
}

function encode(op, data) {
  const json = Buffer.from(JSON.stringify(data), 'utf8');
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(json.length, 4);
  return Buffer.concat([head, json]);
}

/** Split a byte stream into Discord frames. Returns [frames, leftover]. */
function decode(buf) {
  const frames = [];
  while (buf.length >= 8) {
    const op = buf.readInt32LE(0);
    const len = buf.readInt32LE(4);
    if (buf.length < 8 + len) break;
    let data = null;
    try { data = JSON.parse(buf.subarray(8, 8 + len).toString('utf8')); } catch { /* ignore */ }
    frames.push({ op, data });
    buf = buf.subarray(8 + len);
  }
  return [frames, buf];
}

const system = (romPath) => String(romPath || '').split(/[\\/]/).slice(0, -1).pop() || '';
const clip = (s) => (s && s.length > 128 ? `${s.slice(0, 127)}…` : s);

/**
 * What to show for the app's state, or null for nothing. `key` changes only
 * when the activity really changes, so the "elapsed" timer doesn't reset.
 */
function activityFor(state) {
  if (!state) return null;
  const buddy = state.buddy && state.buddy.nickname;
  const game = (rom) => cleanTitle(rom.path) || 'a game';
  let a = null;
  if (state.hosting) {
    const r = state.hosting.rom;
    a = { key: `host:${r.path}`, details: `Playing ${game(r)}`, state: buddy ? `Hosting netplay for ${buddy}` : 'Hosting netplay', system: system(r.path) };
  } else if (state.playing) {
    const p = state.playing;
    const r = p.rom;
    a = p.solo
      ? { key: `solo:${r.path}`, details: `Playing ${game(r)}`, state: 'Playing solo', system: system(r.path) }
      : { key: `join:${r.path}`, details: `Playing ${game(r)}`, state: p.host ? `Netplay with ${p.host}` : 'Netplay', system: system(r.path) };
  } else if (state.watch && state.watch.active && state.watch.video) {
    const name = String(state.watch.video.name || '').replace(/\.[^.]+$/, '');
    a = { key: `watch:${name}`, details: `Watching ${name}`, state: state.watch.together ? `Together with ${buddy || 'a buddy'}` : 'Waiting for their buddy' };
  } else {
    a = { key: 'menu', details: 'Picking a game', state: buddy ? `Buddy: ${buddy}` : null };
  }
  a.details = clip(a.details);
  a.state = clip(a.state);
  return a;
}

class DiscordPresence {
  constructor({ clientId = CLIENT_ID, version = '', log = () => {}, connect = net.createConnection } = {}) {
    this.clientId = clientId;
    this.version = version;
    this.log = log;
    this.connect = connect;
    this.enabled = false;
    this.sock = null;
    this.ready = false;
    this.buf = Buffer.alloc(0);
    this.current = null; // { key, since, ... }
    this.sent = undefined; // JSON of what Discord has
    this.lastSend = 0;
    this.timer = null;
    this.retryTimer = null;
    this.saidHello = false;
  }

  /** Turn on or off (the Settings switch). Off clears the profile. */
  setEnabled(on) {
    on = Boolean(on && this.clientId);
    if (on === this.enabled) return;
    this.enabled = on;
    if (on) this.open();
    else this.shutdown();
  }

  /** Feed the app's state; the profile follows it. */
  update(state) {
    const a = activityFor(state);
    if (!a) this.current = null;
    else if (!this.current || this.current.key !== a.key) this.current = { ...a, since: Date.now() };
    else this.current = { ...a, since: this.current.since };
    this.schedule();
  }

  payload() {
    const c = this.current;
    if (!c) return null;
    const act = {
      details: c.details,
      timestamps: { start: Math.floor(c.since / 1000) },
      assets: { large_image: 'logo', large_text: this.version ? `RetroConnect ${this.version}` : 'RetroConnect' },
    };
    if (c.state) act.state = c.state;
    if (c.system) act.assets.large_text = c.system;
    return act;
  }

  schedule() {
    if (!this.enabled || !this.ready || this.timer) return;
    const wait = Math.max(0, this.lastSend + MIN_GAP_MS - Date.now());
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, wait);
  }

  flush() {
    if (!this.ready || !this.sock) return;
    const activity = this.payload();
    const json = JSON.stringify(activity);
    if (json === this.sent) return;
    this.write(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: activity || undefined }, nonce: crypto.randomUUID() });
    this.sent = json;
    this.lastSend = Date.now();
  }

  write(op, data) {
    try { this.sock.write(encode(op, data)); } catch { /* the close handler tidies up */ }
  }

  open(i = 0) {
    if (!this.enabled || this.sock) return;
    if (i > 9) { this.retryLater(); return; }
    const sock = this.connect(pipePath(i));
    let opened = false;
    sock.on('connect', () => {
      opened = true;
      this.sock = sock;
      this.buf = Buffer.alloc(0);
      this.write(OP.HANDSHAKE, { v: 1, client_id: this.clientId });
    });
    sock.on('data', (chunk) => this.onData(chunk));
    sock.on('error', () => { /* 'close' follows */ });
    sock.on('close', () => {
      if (!opened) { this.open(i + 1); return; } // try the next pipe number
      this.dropped();
    });
  }

  onData(chunk) {
    const [frames, rest] = decode(Buffer.concat([this.buf, chunk]));
    this.buf = rest;
    for (const f of frames) {
      if (f.op === OP.PING) this.write(OP.PONG, f.data);
      else if (f.op === OP.CLOSE) { if (this.sock) this.sock.destroy(); }
      else if (f.op === OP.FRAME && f.data && f.data.evt === 'READY') {
        this.ready = true;
        this.sent = undefined;
        if (!this.saidHello) { this.saidHello = true; this.log('Discord: showing what you play on your profile'); }
        this.schedule();
      } else if (f.op === OP.FRAME && f.data && f.data.evt === 'ERROR') {
        this.log(`Discord status: ${(f.data.data && f.data.data.message) || 'error'}`);
      }
    }
  }

  dropped() {
    this.sock = null;
    this.ready = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.retryLater();
  }

  retryLater() {
    if (!this.enabled || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.open(); }, RETRY_MS);
  }

  /** Clear the profile and hang up. */
  shutdown() {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const sock = this.sock;
    if (sock && this.ready) {
      this.write(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid }, nonce: crypto.randomUUID() });
    }
    this.sock = null;
    this.ready = false;
    this.sent = undefined;
    if (sock) { sock.removeAllListeners('close'); sock.on('close', () => {}); sock.end(); }
  }
}

module.exports = { DiscordPresence, activityFor, encode, decode, pipePath, CLIENT_ID };

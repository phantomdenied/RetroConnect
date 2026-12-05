'use strict';
// Puts the mpv player inside the app window. mpv draws into a borderless
// window owned by the main window, kept exactly over the video area of the
// Videos page: the page tells us where that area is (player:rect) and we
// follow it as the window moves, resizes, scrolls or changes page.

const fs = require('fs');
const path = require('path');
const { app, BaseWindow, ipcMain, screen } = require('electron');
const nativeWindow = require('./native-window');

/**
 * Backup video window, for when the plain Windows one can't be made: a see-through
 * Electron window (see-through so Chromium's own drawing doesn't cover mpv's).
 */
class ElectronVideoWindow {
  constructor(main) {
    this.dip = true; // bounds in Electron's screen units, not physical pixels
    this.w = new BaseWindow({
      parent: main, show: false, frame: false, skipTaskbar: true, resizable: false, movable: false,
      minimizable: false, maximizable: false, hasShadow: false, focusable: true, transparent: true, backgroundColor: '#00000000',
      width: 320, height: 180, title: 'RetroConnect video',
    });
  }

  id() {
    const h = this.w.getNativeWindowHandle();
    return h.length >= 8 ? h.readBigUInt64LE(0).toString() : String(h.readUInt32LE(0));
  }

  alive() { return !this.w.isDestroyed(); }

  setBounds(b) { if (this.alive()) this.w.setBounds(b); }

  isVisible() { return this.alive() && this.w.isVisible(); }

  show() { if (this.alive()) this.w.showInactive(); }

  hide() { if (this.alive()) this.w.hide(); }

  destroy() { if (this.alive()) this.w.destroy(); }
}
const { MpvPlayer, findMpv, VIDEO_MODES } = require('./mpv');

// After mpv's ways of drawing comes the app's basic built-in player (no mpv):
// it plays MP4/WebM (some sound formats stay silent) but always shows inside the app.
const BASIC = VIDEO_MODES.length;
const MODES = VIDEO_MODES.length + 1;

class PlayerWindow {
  /** getWin: () => the main BrowserWindow; send(channel, payload) to the page. */
  constructor({ getWin, send, controller, tmpDir, dataDir = path.dirname(tmpDir), log = () => {}, streamUrls = null }) {
    this.getWin = getWin;
    this.send = send;
    this.controller = controller;
    this.tmpDir = tmpDir;
    this.log = log;
    this.streamUrls = streamUrls;
    this.exe = findMpv();
    this.win = null;
    this.player = null;
    this.rect = null; // { x, y, w, h, visible } in page (CSS) pixels
    this.full = false;
    this.current = null; // { where, id }
    this.stateFile = path.join(dataDir, 'player.json');
    this.logFile = path.join(dataDir, 'logs', 'mpv.log');
    this.lastPos = { position: 0, playing: true };
    this.mode = 0; // which way of drawing the picture works on this PC (see VIDEO_MODES)
    try {
      const m = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')).videoMode;
      if (Number.isInteger(m) && m >= 0 && m < MODES) this.mode = m;
    } catch { /* first time */ }
  }

  saveMode() {
    try { fs.writeFileSync(this.stateFile, JSON.stringify({ videoMode: this.mode })); } catch { /* not important */ }
  }

  /**
   * Switch to the next way of drawing the picture and reopen the video where it was.
   * auto: the player noticed no picture appeared (only moves forward, never loops).
   */
  async switchMode(auto = false) {
    if (auto && this.mode >= VIDEO_MODES.length - 1) return null;
    const cur = this.current;
    const p = this.player;
    const at = p ? p.position : this.lastPos.position;
    const playing = p ? !p.paused : this.lastPos.playing;
    this.mode = (this.mode + 1) % MODES;
    this.saveMode();
    this.log(`video: switching to ${this.mode === BASIC ? 'the basic player' : `drawing mode ${this.mode + 1}`}${auto ? ' (no picture appeared)' : ''}`);
    if (p) {
      p.removeAllListeners();
      p.on('error', () => {});
      p.quit();
      this.player = null;
    }
    // The page reopens the video itself when changing to or from the basic player.
    if (this.mode === BASIC || this.mode === 0) {
      this.current = null;
      this.setFull(false);
      this.place();
    } else if (cur) {
      await this.open({ ...cur, at, playing });
    }
    return { mode: this.mode + 1, of: MODES, basic: this.mode === BASIC, at, playing };
  }

  available() { return Boolean(this.exe); }

  basic() { return this.mode === BASIC; }

  ensureWindow() {
    const main = this.getWin();
    if (!main || main.isDestroyed()) throw new Error('The app window is closed');
    if (this.win && this.win.alive()) return;
    this.win = null;
    if (process.platform === 'win32' && process.env.RETROCONNECT_VIDEO_WINDOW !== 'electron') {
      try {
        this.win = new nativeWindow.NativeVideoWindow(main.getNativeWindowHandle());
      } catch (err) {
        this.log(`video: plain video window not available (${err.message}), using the Electron one`);
      }
    }
    if (!this.win) this.win = new ElectronVideoWindow(main);
    if (this.followWired) return;
    this.followWired = true;
    const follow = () => this.place();
    for (const ev of ['move', 'moved', 'resize', 'resized', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) main.on(ev, follow);
    main.on('minimize', () => this.place());
    // Full screen is the app window going full screen with only the video and its controls showing.
    main.on('leave-full-screen', () => { if (this.full) { this.full = false; this.send('playerFullscreen', { full: false }); } });
    main.webContents.on('zoom-changed', () => setTimeout(follow, 50));
    main.on('closed', () => this.dispose());
  }

  async ensurePlayer() {
    if (!this.exe) throw new Error("The video player isn't installed with this copy of RetroConnect");
    if (this.basic()) throw new Error('The basic player is chosen');
    this.ensureWindow();
    if (this.player && this.player.child) return this.player;
    const wid = this.win.id();
    try { fs.mkdirSync(path.dirname(this.logFile), { recursive: true }); } catch { /* the log is optional */ }
    const p = new MpvPlayer({ exe: this.exe, wid, tmpDir: this.tmpDir, mode: this.mode, logFile: this.logFile });
    p.on('novideo', () => {
      this.switchMode(true).then((r) => {
        if (r) this.send('playerNotice', { message: `The picture didn't show, so RetroConnect is trying another way of drawing it (${r.mode} of ${r.of}).` });
        else this.send('playerNotice', { message: "The picture still didn't show. Click \"No picture?\" to try again, and send the file logs\\mpv.log to your buddy." });
      }).catch((err) => this.log(`video: ${err.message}`));
    });
    p.on('action', (x) => this.send('playerAction', x));
    p.on('tick', (x) => { this.lastPos = x; this.send('playerTick', x); });
    p.on('props', (x) => this.send('playerProps', x));
    p.on('failed', (x) => this.send('playerFailed', x));
    p.on('fullscreen', (how) => this.setFull(how === 'exit' ? false : !this.full));
    p.on('error', (err) => this.log(`mpv: ${err.message}`));
    p.on('exit', (code) => {
      if (this.player === p) this.player = null;
      // The player crashed while showing a video: try the next way of drawing it.
      if (this.current && code !== 0 && this.mode < VIDEO_MODES.length - 1) {
        this.log(`video: player exited (${code}) in drawing mode ${this.mode + 1}`);
        this.switchMode(true).then((r) => {
          if (r) this.send('playerNotice', { message: `The video player stopped, so RetroConnect is trying another way of drawing the video (${r.mode} of ${r.of}).` });
        }).catch((err) => this.send('playerFailed', { message: err.message, closed: true }));
        return;
      }
      if (this.current) {
        this.current = null;
        this.send('playerFailed', { message: `the player stopped (${code})`, closed: true });
      }
      this.place();
    });
    this.player = p;
    try {
      await p.start();
    } catch (err) {
      this.player = null;
      throw err;
    }
    return p;
  }

  /** Open one of our videos or the buddy's. */
  async open({ where, id, at = 0, playing = true }) {
    const p = await this.ensurePlayer();
    let src;
    if (where === 'me') {
      const v = await this.controller.videoFile(String(id));
      if (!v) throw new Error('That video is no longer in your videos folder');
      src = { file: v.path };
    } else if (where === 'stream') {
      if (!/^[0-9a-f]{24}$/.test(String(id))) throw new Error('Bad stream id');
      const entry = this.streamUrls && this.streamUrls.get(id);
      if (!entry) throw new Error('Stream not registered — resolve it first');
      const mpvHeaders = [];
      if (entry.headers) {
        for (const [k, v] of Object.entries(entry.headers)) mpvHeaders.push(`${k}: ${v}`);
      }
      src = { url: entry.url, ...(mpvHeaders.length ? { headers: mpvHeaders } : {}) };
    } else {
      const cfg = this.controller.cfg;
      if (!cfg.peerAddress || !cfg.sharedSecret) throw new Error('Not connected to your buddy');
      if (!/^[0-9a-f]{24}$/.test(String(id))) throw new Error('Bad video id');
      const client = this.controller.client();
      src = { url: `${client.base}/files/video/${id}`, headers: [`Authorization: Bearer ${cfg.sharedSecret}`] };
    }
    this.current = { where, id };
    this.lastPos = { position: at || 0, playing };
    try {
      const gpu = app.getGPUFeatureStatus ? app.getGPUFeatureStatus() : {};
      this.log(`video: open (${where}) drawing mode ${this.mode + 1}, app drawing ${gpu.gpu_compositing || '?'}, ${this.win && this.win.dip ? 'Electron' : 'plain'} video window`);
    } catch { /* logging only */ }
    await p.load({ key: `${where}:${id}`, ...src, at, playing });
    this.place();
    return true;
  }

  async apply(x) {
    if (this.player) await this.player.apply(x);
    return true;
  }

  state() {
    const p = this.player;
    return p && this.current ? { open: true, playing: !p.paused, position: p.position, duration: p.duration, mode: this.mode + 1, picture: p.voConfigured } : { open: false };
  }

  async close() {
    this.current = null;
    this.setFull(false);
    if (this.player) await this.player.stop();
    this.place();
    return true;
  }

  setRect(r) {
    this.rect = r && typeof r === 'object' ? {
      x: Number(r.x) || 0, y: Number(r.y) || 0, w: Math.max(0, Number(r.w) || 0), h: Math.max(0, Number(r.h) || 0), visible: r.visible === true,
    } : null;
    this.place();
  }

  setFull(on) {
    if (this.full === on || (on && !this.current)) return;
    this.full = on;
    const main = this.getWin();
    if (main && !main.isDestroyed()) main.setFullScreen(on);
    this.send('playerFullscreen', { full: on });
  }

  async control(x) {
    if (!this.player || !this.current) return false;
    await this.player.control(String(x.op || ''), x.value);
    return true;
  }

  /** Line the player window up with the page's video area (or hide it). */
  place() {
    const w = this.win;
    if (!w || !w.alive()) return;
    const main = this.getWin();
    const r = this.rect;
    const show = Boolean(this.current && main && !main.isDestroyed() && !main.isMinimized() && main.isVisible() &&
      r && r.visible && r.w >= 40 && r.h >= 30);
    if (!show) {
      if (w.isVisible()) w.hide();
      return;
    }
    const c = main.getContentBounds();
    const z = main.webContents.getZoomFactor() || 1;
    const dip = { x: Math.round(c.x + r.x * z), y: Math.round(c.y + r.y * z), width: Math.round(r.w * z), height: Math.round(r.h * z) };
    w.setBounds(w.dip ? dip : screen.dipToScreenRect(main, dip));
    if (!w.isVisible()) w.show();
  }

  wire(handle) {
    handle('player:info', () => ({ mpv: this.available(), basic: this.basic() }));
    handle('player:open', (x) => this.open(x || {}));
    handle('player:apply', (x) => this.apply(x || {}));
    handle('player:state', () => this.state());
    handle('player:close', () => this.close());
    handle('player:control', (x) => this.control(x || {}));
    handle('player:switchMode', () => this.switchMode(false));
    handle('player:fullscreen', (on) => { this.setFull(on === undefined ? !this.full : Boolean(on)); return this.full; });
    ipcMain.on('player:rect', (_e, r) => this.setRect(r));
  }

  dispose() {
    this.current = null;
    if (this.player) this.player.quit();
    this.player = null;
    if (this.win) this.win.destroy();
    this.win = null;
  }
}

module.exports = { PlayerWindow, tmpDirFor: (dataDir) => path.join(dataDir, 'tmp') };

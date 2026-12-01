'use strict';
// Puts the mpv player inside the app window. mpv draws into a borderless
// window owned by the main window, kept exactly over the video area of the
// Videos page: the page tells us where that area is (player:rect) and we
// follow it as the window moves, resizes, scrolls or changes page.

const path = require('path');
const { BaseWindow, ipcMain } = require('electron');
const { MpvPlayer, findMpv } = require('./mpv');

class PlayerWindow {
  /** getWin: () => the main BrowserWindow; send(channel, payload) to the page. */
  constructor({ getWin, send, controller, tmpDir, log = () => {} }) {
    this.getWin = getWin;
    this.send = send;
    this.controller = controller;
    this.tmpDir = tmpDir;
    this.log = log;
    this.exe = findMpv();
    this.win = null;
    this.player = null;
    this.rect = null; // { x, y, w, h, visible } in page (CSS) pixels
    this.full = false;
    this.current = null; // { where, id }
  }

  available() { return Boolean(this.exe); }

  ensureWindow() {
    const main = this.getWin();
    if (!main || main.isDestroyed()) throw new Error('The app window is closed');
    if (this.win && !this.win.isDestroyed()) return;
    this.win = new BaseWindow({
      parent: main, show: false, frame: false, skipTaskbar: true, resizable: false, movable: false,
      minimizable: false, maximizable: false, hasShadow: false, focusable: true, transparent: true, backgroundColor: '#00000000',
      width: 320, height: 180, title: 'RetroConnect video',
    });
    this.win.on('closed', () => { this.win = null; });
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
    this.ensureWindow();
    if (this.player && this.player.child) return this.player;
    const hwnd = this.win.getNativeWindowHandle();
    const wid = hwnd.length >= 8 ? hwnd.readBigUInt64LE(0).toString() : String(hwnd.readUInt32LE(0));
    const p = new MpvPlayer({ exe: this.exe, wid, tmpDir: this.tmpDir });
    p.on('action', (x) => this.send('playerAction', x));
    p.on('tick', (x) => this.send('playerTick', x));
    p.on('props', (x) => this.send('playerProps', x));
    p.on('failed', (x) => this.send('playerFailed', x));
    p.on('fullscreen', (how) => this.setFull(how === 'exit' ? false : !this.full));
    p.on('error', (err) => this.log(`mpv: ${err.message}`));
    p.on('exit', (code) => {
      if (this.player === p) this.player = null;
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
    } else {
      const cfg = this.controller.cfg;
      if (!cfg.peerAddress || !cfg.sharedSecret) throw new Error('Not connected to your buddy');
      if (!/^[0-9a-f]{24}$/.test(String(id))) throw new Error('Bad video id');
      const client = this.controller.client();
      src = { url: `${client.base}/files/video/${id}`, headers: [`Authorization: Bearer ${cfg.sharedSecret}`] };
    }
    this.current = { where, id };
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
    return p && this.current ? { open: true, playing: !p.paused, position: p.position, duration: p.duration } : { open: false };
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
    if (!w || w.isDestroyed()) return;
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
    w.setBounds({ x: Math.round(c.x + r.x * z), y: Math.round(c.y + r.y * z), width: Math.round(r.w * z), height: Math.round(r.h * z) });
    if (!w.isVisible()) w.showInactive();
  }

  wire(handle) {
    handle('player:info', () => ({ mpv: this.available() }));
    handle('player:open', (x) => this.open(x || {}));
    handle('player:apply', (x) => this.apply(x || {}));
    handle('player:state', () => this.state());
    handle('player:close', () => this.close());
    handle('player:control', (x) => this.control(x || {}));
    handle('player:fullscreen', (on) => { this.setFull(on === undefined ? !this.full : Boolean(on)); return this.full; });
    ipcMain.on('player:rect', (_e, r) => this.setRect(r));
  }

  dispose() {
    this.current = null;
    if (this.player) this.player.quit();
    this.player = null;
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { PlayerWindow, tmpDirFor: (dataDir) => path.join(dataDir, 'tmp') };

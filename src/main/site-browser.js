'use strict';
// A small browser window inside RetroConnect for the Get games sites.
//
// "Open in browser" used to hand the link to the system browser, which saved
// the game wherever it saves downloads. This window shows the site instead
// (Electron is Chromium, so no other browser is needed), and anything
// downloaded in it goes straight into the right system folder of the ROM
// folder and shows in the Downloads list, like the app's own downloads.
//
// The pages are other people's websites, so the window gets no access to the
// app: no preload, sandboxed, its own cookie jar, no permissions (camera,
// notifications...), and it can only go to http(s) pages.

const fs = require('fs');
const path = require('path');
const { BrowserWindow, Menu, session, shell } = require('electron');
const { RomDownloads } = require('./romdownloads');
const transfer = require('./transfer');

const PARTITION = 'persist:rc-sites';

class SiteBrowser {
  /** romDownloads: the Get games queue; log(text, level) for the Activity log. */
  constructor({ romDownloads, log = () => {}, icon = undefined }) {
    this.romDownloads = romDownloads;
    this.log = log;
    this.icon = icon;
    this.win = null;
    this.target = null; // { folder, find, system }
    this.findPending = null;
    this.ses = null;
    this.running = new Set(); // download ids still going
    this.shown = new Map(); // id -> { name, done, size, finished } on the progress page
    this.onProgressPage = false;
    this.pending = new Map(); // url Get asked for -> its target, until the download starts
    this.starting = new Set(); // urls Get asked for that haven't started yet
    this.closeTimer = null;
  }

  setupSession() {
    if (this.ses) return this.ses;
    const ses = session.fromPartition(PARTITION);
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    ses.on('will-download', (_event, item) => this.onDownload(item));
    this.ses = ses;
    return ses;
  }

  /**
   * Show `url` and save downloads into `folder`. `find` (a game's name) is
   * highlighted on the page so it's easy to spot in a long folder listing.
   */
  open({ url, folder, find = '', system = null, source = null, gameId = null }) {
    if (!/^https?:\/\//i.test(String(url))) throw new Error('Only web links can be opened');
    if (!folder) throw new Error('No folder to save into');
    this.target = { folder, find: String(find || ''), system, source, gameId, page: url };
    this.findPending = this.target.find || null;
    this.onProgressPage = false;
    const win = this.window();
    win.loadURL(url).catch(() => { /* the page shows its own error */ });
    this.front(win);
    this.updateTitle();
  }

  /**
   * Download one game straight away: the window opens on the "Now downloading"
   * page. If the site answers with a web page instead of the file (it moved),
   * the window shows the site's folder page (`page`) with the game highlighted.
   */
  get({ url, page, folder, find = '', system = null, source = null, gameId = null }) {
    if (!/^https?:\/\//i.test(String(url))) throw new Error('Only web links can be opened');
    if (!folder) throw new Error('No folder to save into');
    const target = { folder, find: String(find || ''), system, source, gameId, page };
    this.target = target;
    this.pending.set(url, target);
    const win = this.window();
    this.starting.add(url);
    this.showProgressPage();
    win.webContents.downloadURL(url);
    this.front(win);
  }

  front(win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  window() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.setupSession();
    const win = new BrowserWindow({
      width: 1100,
      height: 800,
      minWidth: 600,
      minHeight: 400,
      title: 'RetroConnect site browser',
      backgroundColor: '#ffffff',
      icon: this.icon,
      webPreferences: {
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    const wc = win.webContents;
    win.setMenu(Menu.buildFromTemplate([
      { label: '◀ Back', accelerator: 'Alt+Left', click: () => { if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); } },
      { label: 'Forward ▶', accelerator: 'Alt+Right', click: () => { if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); } },
      { label: 'Reload', accelerator: 'F5', click: () => wc.reload() },
      { label: 'Find game', accelerator: 'CmdOrCtrl+F', click: () => this.findGame() },
      { label: 'Open save folder', click: () => this.openFolder() },
      { label: 'Open in my browser', click: () => { const u = wc.getURL(); if (/^https?:\/\//.test(u)) shell.openExternal(u); } },
    ]));
    // Links that want a new window open here instead; only web pages.
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) wc.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => { if (!/^https?:\/\//i.test(url)) e.preventDefault(); });
    wc.on('page-title-updated', (e) => { e.preventDefault(); this.updateTitle(); });
    wc.on('did-finish-load', () => {
      this.updateTitle();
      if (this.findPending) { const text = this.findPending; this.findPending = null; wc.findInPage(text); }
    });
    win.on('closed', () => { this.win = null; });
    this.win = win;
    return win;
  }

  findGame() {
    if (this.win && !this.win.isDestroyed() && this.target && this.target.find) this.win.webContents.findInPage(this.target.find);
  }

  openFolder() {
    if (!this.target) return;
    fs.mkdirSync(this.target.folder, { recursive: true });
    shell.openPath(this.target.folder);
  }

  updateTitle() {
    if (!this.win || this.win.isDestroyed()) return;
    const page = this.win.webContents.getTitle() || 'Loading...';
    const into = this.target ? ` — downloads go to ${path.basename(this.target.folder)}` : '';
    this.win.setTitle(`${page}${into}`);
  }

  /** A download started in the window: save it in the target folder and show it in Downloads. */
  onDownload(item) {
    const first = (item.getURLChain && item.getURLChain()[0]) || item.getURL();
    const target = this.pending.get(first) || this.target;
    this.pending.delete(first);
    const fromGet = this.starting.delete(first);
    if (!target) { item.cancel(); return; }
    clearTimeout(this.closeTimer);
    // Get asked for the file but the site answered with a page: the file has
    // moved. Show the site's folder with the game highlighted instead.
    if (fromGet && /^text\/html/i.test(item.getMimeType() || '')) {
      item.cancel();
      this.log(`${target.find || 'That game'} isn't at its old address on the site; showing the site so you can pick it`, 'warn');
      if (!this.running.size && target.page) this.open({ ...target, url: target.page });
      return;
    }
    let name = 'download';
    try { name = transfer.safeNameParts(path.basename(String(item.getFilename() || '').replace(/\\/g, '/')))[0] || name; } catch { /* odd name: keep "download" */ }
    const dest = path.join(target.folder, name);
    try { fs.mkdirSync(target.folder, { recursive: true }); } catch (err) {
      item.cancel();
      this.log(`Couldn't make ${target.folder}: ${err.message}`, 'warn');
      return;
    }
    item.setSavePath(RomDownloads.savePath(dest));
    const dl = this.romDownloads;
    const id = dl.addBrowserDownload({
      name, url: item.getURL(), system: target.system, dest, size: item.getTotalBytes(), source: target.source, gameId: target.gameId,
    }, {
      pause: () => { if (!item.isPaused()) item.pause(); },
      resume: () => item.resume(),
      canResume: () => item.canResume(),
      cancel: () => item.cancel(),
    });
    this.log(`Downloading ${name} into ${target.folder}`);
    this.running.add(id);
    this.shown.set(id, { name, done: 0, size: item.getTotalBytes(), finished: false });
    this.showProgressPage(target);
    item.on('updated', (_e, state) => {
      if (state !== 'progressing' || item.isPaused()) return;
      dl.browserProgress(id, item.getReceivedBytes(), item.getTotalBytes());
      Object.assign(this.shown.get(id) || {}, { done: item.getReceivedBytes(), size: item.getTotalBytes() });
      this.pushProgress();
    });
    item.once('done', async (_e, state) => {
      if (state === 'completed') await dl.browserFinished(id);
      else if (state === 'cancelled') dl.browserFailed(id, 'Cancelled');
      else dl.browserFailed(id, 'The download stopped. Press Retry to carry on from where it stopped.');
      this.running.delete(id);
      const shown = this.shown.get(id);
      if (state === 'completed' && shown) { shown.finished = true; shown.done = item.getReceivedBytes(); shown.size = shown.done; }
      else this.shown.delete(id);
      this.pushProgress();
      if (this.running.size || this.starting.size) return;
      if (state === 'completed') {
        // The game is in its folder: show "Done!" for a moment, then close.
        clearTimeout(this.closeTimer);
        this.closeTimer = setTimeout(() => {
          if (this.running.size || this.starting.size) return;
          this.shown.clear();
          this.close();
        }, 1500);
      } else {
        this.shown.clear();
        if (this.win && !this.win.isDestroyed() && this.win.webContents.getURL().startsWith('file:')) this.backToSite(target);
      }
    });
  }

  /**
   * Swap the site for RetroConnect's own "Now downloading" page while
   * downloads run (the download carries on; it belongs to the session, not the page).
   */
  showProgressPage(target = this.target) {
    if (!this.win || this.win.isDestroyed()) return;
    const wc = this.win.webContents;
    const here = wc.getURL();
    if (here.startsWith('file:')) { this.pushProgress(); return; }
    // On the site (or a new window): "Back to the site" returns here, or to the game's folder page.
    this.siteUrl = /^https?:\/\//i.test(here) ? here : (target && target.page) || this.siteUrl;
    this.onProgressPage = true;
    this.findPending = null;
    const page = path.join(__dirname, '..', 'renderer', 'site-download.html');
    wc.loadFile(page, { query: this.siteUrl ? { back: this.siteUrl } : {} })
      .then(() => this.pushProgress())
      .catch(() => {});
  }

  pushProgress() {
    if (!this.win || this.win.isDestroyed()) return;
    const items = [...this.shown.values()];
    const total = items.reduce((t, x) => t + (x.size > 0 ? x.size : 0), 0);
    const done = items.reduce((t, x) => t + (x.done || 0), 0);
    this.win.setProgressBar(items.length && total ? Math.min(1, done / total) : items.length || this.starting.size ? 2 : -1); // 2: busy, -1: none
    const wc = this.win.webContents;
    if (!items.length || !wc.getURL().startsWith('file:')) return; // nothing yet ("Starting..."), still loading, or back on the site
    const folder = this.target ? this.target.folder : '';
    wc.executeJavaScript(`window.update && window.update(${JSON.stringify(items)}, ${JSON.stringify(folder)})`).catch(() => {});
  }

  backToSite(target = this.target) {
    this.onProgressPage = false;
    const url = this.siteUrl || (target && target.page);
    if (this.win && !this.win.isDestroyed() && url) this.win.webContents.loadURL(url).catch(() => {});
  }

  close() {
    clearTimeout(this.closeTimer);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { SiteBrowser, PARTITION };

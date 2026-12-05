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
  open({ url, folder, find = '', system = null }) {
    if (!/^https?:\/\//i.test(String(url))) throw new Error('Only web links can be opened');
    if (!folder) throw new Error('No folder to save into');
    this.target = { folder, find: String(find || ''), system };
    this.findPending = this.target.find || null;
    this.onProgressPage = false;
    const win = this.window();
    win.loadURL(url).catch(() => { /* the page shows its own error */ });
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    this.updateTitle();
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
    const target = this.target;
    if (!target) { item.cancel(); return; }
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
    const id = dl.addBrowserDownload({ name, url: item.getURL(), system: target.system, dest, size: item.getTotalBytes() }, {
      pause: () => { if (!item.isPaused()) item.pause(); },
      resume: () => item.resume(),
      canResume: () => item.canResume(),
      cancel: () => item.cancel(),
    });
    this.log(`Downloading ${name} (from the site window) into ${target.folder}`);
    this.running.add(id);
    this.shown.set(id, { name, done: 0, size: item.getTotalBytes(), finished: false });
    this.showProgressPage();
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
      if (state === 'completed' && shown) { shown.finished = true; shown.done = shown.size = item.getReceivedBytes(); }
      else this.shown.delete(id);
      this.pushProgress();
      if (this.running.size) return;
      this.shown.clear();
      // The game is in its folder: the window has done its job.
      if (state === 'completed') this.close();
      else if (this.win && !this.win.isDestroyed() && this.win.webContents.getURL().startsWith('file:')) this.backToSite();
    });
  }

  /**
   * Swap the site for RetroConnect's own "Now downloading" page while
   * downloads run (the download carries on; it belongs to the session, not the page).
   */
  showProgressPage() {
    if (!this.win || this.win.isDestroyed()) return;
    const wc = this.win.webContents;
    const here = wc.getURL();
    if (!here.startsWith('file:')) { // on the site (also after "Back to the site")
      if (/^https?:\/\//i.test(here)) this.siteUrl = here;
      this.onProgressPage = true;
      this.findPending = null;
      const page = path.join(__dirname, '..', 'renderer', 'site-download.html');
      wc.loadFile(page, { query: this.siteUrl ? { back: this.siteUrl } : {} })
        .then(() => this.pushProgress())
        .catch(() => {});
    } else this.pushProgress();
  }

  pushProgress() {
    if (!this.win || this.win.isDestroyed()) return;
    const items = [...this.shown.values()];
    const total = items.reduce((t, x) => t + (x.size > 0 ? x.size : 0), 0);
    const done = items.reduce((t, x) => t + (x.done || 0), 0);
    this.win.setProgressBar(items.length && total ? Math.min(1, done / total) : items.length ? 2 : -1); // 2: busy, -1: none
    const wc = this.win.webContents;
    if (!wc.getURL().startsWith('file:')) return; // still loading the page, or the user went back to the site
    const folder = this.target ? this.target.folder : '';
    wc.executeJavaScript(`window.update && window.update(${JSON.stringify(items)}, ${JSON.stringify(folder)})`).catch(() => {});
  }

  backToSite() {
    this.onProgressPage = false;
    if (this.win && !this.win.isDestroyed() && this.siteUrl) this.win.webContents.loadURL(this.siteUrl).catch(() => {});
  }

  close() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { SiteBrowser, PARTITION };

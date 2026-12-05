'use strict';
// The "Get games" download queue.
//
// Each game downloads to "<file>.part" next to where it will end up, so a
// dropped connection or a restart carries on from where it stopped (HTTP Range).
// The finished file is moved into place; an existing file is never overwritten.
// The queue is saved in dataDir and picks up again when the app starts.

const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Readable } = require('stream');
const { fixUrl } = require('./sitefix');

const STATUSES = new Set(['queued', 'downloading', 'paused', 'done', 'failed']);
const KEEP_FINISHED = 200; // finished/failed entries kept in the list

class RomDownloads extends EventEmitter {
  constructor(file, { fetchImpl = globalThis.fetch, userAgent = 'RetroConnect', concurrency = 2 } = {}) {
    super();
    this.file = file;
    this.fetchImpl = fetchImpl;
    this.userAgent = userAgent;
    this.concurrency = concurrency;
    this.items = [];
    this.active = new Map(); // id -> AbortController
    // Downloads the in-app site window is running (Electron does the transfer):
    // id -> { pause(), resume(), canResume(), cancel() }
    this.external = new Map();
    this.saveTimer = null;
    this.changeTimer = null;
    this.stopped = false;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(saved)) {
        this.items = saved.filter((x) => x && typeof x.url === 'string' && typeof x.dest === 'string' && STATUSES.has(x.status));
      }
    } catch { /* nothing saved yet */ }
    for (const it of this.items) {
      // Anything that was downloading when the app closed carries on.
      if (it.status === 'downloading') it.status = 'queued';
      // Saved before a site moved its folders: Retry and Open in browser use the new place.
      if (it.status !== 'done') it.url = fixUrl(it.url);
    }
  }

  list() {
    return this.items.map((it) => ({ ...it }));
  }

  /** Start (or carry on with) queued downloads. */
  start() {
    this.stopped = false;
    this.pump();
  }

  /** Stop downloading (app closing). Partial files stay for next time. */
  async stop() {
    this.stopped = true;
    for (const [id, ctl] of this.active) { ctl.abort(); const it = this.get(id); if (it) it.status = 'queued'; }
    // The site window's downloads end with the app; next time they carry on here.
    for (const id of this.external.keys()) { const it = this.get(id); if (it && it.status === 'downloading') it.status = 'queued'; }
    this.external.clear();
    this.saveNow();
  }

  /**
   * A download the in-app site window started. Electron writes it to
   * "<dest>.part" (savePath()); report progress with browserProgress() and the
   * end with browserFinished() / browserFailed(). Returns the new entry's id.
   */
  addBrowserDownload({ name, url, system = null, dest, size = 0, source = null, gameId = null }, ctl) {
    const id = crypto.randomBytes(6).toString('hex');
    this.items.push({
      id, source: source || 'browser', gameId: gameId == null ? null : gameId, name, url, size: Number(size) || 0, system, dest,
      status: 'downloading', done: 0, error: null, addedAt: Date.now(), finishedAt: null, via: 'browser',
    });
    this.external.set(id, ctl);
    this.changed(true);
    return id;
  }

  /** Where a download from the site window is written until it's complete. */
  static savePath(dest) { return `${dest}.part`; }

  browserProgress(id, done, size) {
    const it = this.get(id);
    if (!it || !this.external.has(id)) return;
    it.done = Number(done) || 0;
    if (size > 0) { it.size = Number(size); it.exactSize = true; }
    if (it.status === 'queued') it.status = 'downloading';
    this.changed();
  }

  async browserFinished(id) {
    if (!this.external.has(id)) return; // cancelled, or the app took it over
    const it = this.get(id);
    this.external.delete(id);
    if (!it) return;
    try {
      const part = RomDownloads.savePath(it.dest);
      const got = (await fsp.stat(part)).size;
      it.dest = await freeName(it.dest);
      await fsp.rename(part, it.dest);
      it.done = got;
      it.size = got;
      it.exactSize = true;
      it.status = 'done';
      it.error = null;
      it.finishedAt = Date.now();
      this.emit('finished', { ...it });
    } catch (err) {
      it.status = 'failed';
      it.error = `Couldn't save the download: ${err.message}`;
      it.finishedAt = Date.now();
      this.emit('failed', { ...it });
    }
    this.trimFinished();
    this.changed(true);
  }

  browserFailed(id, message) {
    if (!this.external.has(id)) return; // cancelled from Downloads, or the app took it over
    const it = this.get(id);
    this.external.delete(id);
    if (!it || it.status === 'done') return;
    it.status = 'failed';
    it.error = message;
    it.finishedAt = Date.now();
    this.emit('failed', { ...it });
    this.trimFinished();
    this.changed(true);
  }

  get(id) { return this.items.find((x) => x.id === id) || null; }

  /**
   * Add games: [{ source, gameId, name, url, size, system, dest }]. Ones already
   * queued or downloading (same file) are skipped. Returns how many were added.
   */
  add(entries) {
    let added = 0;
    for (const e of entries) {
      const dup = this.items.find((x) => x.dest === e.dest && ['queued', 'downloading', 'paused'].includes(x.status));
      if (dup) continue;
      this.items.push({
        id: crypto.randomBytes(6).toString('hex'),
        source: e.source,
        gameId: e.gameId,
        name: e.name,
        url: e.url,
        size: Number(e.size) || 0,
        system: e.system,
        dest: e.dest,
        status: 'queued',
        done: 0,
        error: null,
        addedAt: Date.now(),
        finishedAt: null,
      });
      added++;
    }
    if (added) { this.changed(true); this.pump(); }
    return added;
  }

  pause(id) {
    const it = this.get(id);
    if (!it || !['queued', 'downloading'].includes(it.status)) return false;
    it.status = 'paused';
    const ctl = this.active.get(id);
    if (ctl) ctl.abort();
    const ext = this.external.get(id);
    if (ext) ext.pause();
    this.changed(true);
    return true;
  }

  resume(id) {
    const it = this.get(id);
    if (!it || !['paused', 'failed'].includes(it.status)) return false;
    const ext = this.external.get(id);
    if (ext && it.status === 'paused' && ext.canResume()) {
      ext.resume();
      it.status = 'downloading';
      this.changed(true);
      return true;
    }
    // Otherwise the app carries on itself from what's saved (HTTP Range on the .part file).
    if (ext) { this.external.delete(id); ext.cancel({ keepFile: true }); }
    it.status = 'queued';
    it.error = null;
    this.changed(true);
    this.pump();
    return true;
  }

  /** Cancel and forget a download; its partial file is deleted. */
  async cancel(id) {
    const it = this.get(id);
    if (!it) return false;
    const ctl = this.active.get(id);
    this.items = this.items.filter((x) => x !== it);
    if (ctl) ctl.abort();
    const ext = this.external.get(id);
    if (ext) { this.external.delete(id); ext.cancel({ keepFile: false }); }
    if (it.status !== 'done') await fsp.rm(`${it.dest}.part`, { force: true }).catch(() => {});
    this.changed(true);
    return true;
  }

  /** Drop finished and failed entries from the list. */
  clearFinished() {
    const before = this.items.length;
    this.items = this.items.filter((x) => !['done', 'failed'].includes(x.status));
    if (this.items.length !== before) this.changed(true);
  }

  pump() {
    if (this.stopped) return;
    for (const it of this.items) {
      if (this.active.size >= this.concurrency) break;
      if (it.status === 'queued' && !this.active.has(it.id)) this.run(it);
    }
  }

  async run(it) {
    const ctl = new AbortController();
    this.active.set(it.id, ctl);
    it.status = 'downloading';
    it.error = null;
    this.changed(true);
    try {
      await this.download(it, ctl.signal);
      it.status = 'done';
      it.finishedAt = Date.now();
      this.emit('finished', { ...it });
    } catch (err) {
      if (ctl.signal.aborted) {
        // Paused, cancelled or app closing: status was already set.
      } else {
        it.status = 'failed';
        it.error = err.message || String(err);
        this.emit('failed', { ...it });
      }
    } finally {
      this.active.delete(it.id);
      // Cancelled while downloading: the file was still open then, so remove the partial now.
      if (!this.items.includes(it) && it.status !== 'done') await fsp.rm(`${it.dest}.part`, { force: true }).catch(() => {});
      this.trimFinished();
      this.changed(true);
      this.pump();
    }
  }

  async download(it, signal) {
    await fsp.mkdir(path.dirname(it.dest), { recursive: true });
    const part = `${it.dest}.part`;
    let offset = 0;
    try { offset = (await fsp.stat(part)).size; } catch { /* nothing yet */ }
    // The size from the game list is only a guide (sites round it); the server's own length is what's checked.
    let expected = it.exactSize ? it.size : 0;
    if (expected && offset > expected) { await fsp.rm(part, { force: true }); offset = 0; }

    if (!(expected && offset === expected)) {
      const headers = { 'User-Agent': this.userAgent };
      if (offset) headers.Range = `bytes=${offset}-`;
      let res;
      try {
        res = await this.fetchImpl(it.url, { headers, signal });
      } catch (err) {
        if (signal.aborted) throw err;
        throw new Error(`Couldn't reach the site: ${err.cause ? err.cause.message || err.message : err.message}`);
      }
      if (res.status === 416 && offset) {
        // The server says we asked past the end: we already have every byte.
        expected = 0;
      } else {
        if (!res.ok) throw new Error(`The site answered HTTP ${res.status}${res.status === 404 ? ' (the file is gone; the game list may be out of date)' : ''}`);
        // Some sites answer an app's request with a web page (a download page, a
        // check, a block) instead of the file. Never save that as the game.
        if (/^text\/html/i.test(res.headers.get('content-type') || '')) {
          if (res.body) await res.body.cancel().catch(() => {});
          throw new Error("The site sent a web page instead of the game: the file has probably moved since the game list was made. Use Open in browser to look for it on the site.");
        }
        if (offset && res.status !== 206) offset = 0; // range not supported: start over
        const length = Number(res.headers.get('content-length'));
        const range = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
        expected = range ? Number(range[1]) : length >= 0 && res.headers.has('content-length') ? offset + length : 0;
        if (expected) { it.size = expected; it.exactSize = true; }
        it.done = offset;
        const out = fs.createWriteStream(part, { flags: offset ? 'a' : 'w' });
        const body = Readable.fromWeb(res.body);
        try {
          await new Promise((resolve, reject) => {
            body.on('data', (c) => { it.done += c.length; this.changed(); });
            body.on('error', reject);
            out.on('error', reject);
            out.on('finish', resolve);
            body.pipe(out);
          });
        } catch (err) {
          body.destroy();
          out.destroy();
          if (signal.aborted) throw err;
          throw new Error(`Download stopped: ${err.message}. Press Retry to carry on from where it stopped.`);
        }
      }
    }

    const got = (await fsp.stat(part)).size;
    if (expected && got !== expected) {
      throw new Error(`Got ${got} of ${expected} bytes. Press Retry to carry on.`);
    }
    it.done = got;
    it.size = got; // the real size, now that it's known
    it.exactSize = true;
    it.dest = await freeName(it.dest);
    await fsp.rename(part, it.dest);
  }

  trimFinished() {
    const finished = this.items.filter((x) => ['done', 'failed'].includes(x.status));
    if (finished.length <= KEEP_FINISHED) return;
    const drop = new Set(finished.sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0)).slice(0, finished.length - KEEP_FINISHED));
    this.items = this.items.filter((x) => !drop.has(x));
  }

  /** Tell listeners (at most 4 times a second) and save (soon, or now when `important`). */
  changed(important = false) {
    if (important) {
      clearTimeout(this.changeTimer);
      this.changeTimer = null;
      this.emit('change');
      this.saveSoon(0);
      return;
    }
    if (!this.changeTimer) {
      this.changeTimer = setTimeout(() => { this.changeTimer = null; this.emit('change'); }, 250);
    }
    this.saveSoon(3000);
  }

  saveSoon(ms) {
    if (this.saveTimer && ms) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), ms);
  }

  saveNow() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.items, null, 1));
      fs.renameSync(tmp, this.file);
    } catch { /* saving the queue must never break a download */ }
  }
}

/** `file`, or "name (2).ext", "name (3).ext"... if it already exists. */
async function freeName(file) {
  const exists = async (p) => { try { await fsp.stat(p); return true; } catch { return false; } };
  if (!(await exists(file))) return file;
  const ext = path.extname(file);
  const base = file.slice(0, file.length - ext.length);
  for (let n = 2; ; n++) {
    const next = `${base} (${n})${ext}`;
    if (!(await exists(next))) return next;
  }
}

module.exports = { RomDownloads, freeName };

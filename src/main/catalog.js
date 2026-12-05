'use strict';
// Game catalogs for "Get games": lists of downloadable games from ROM sites.
//
// The lists come from the Dpana Hub project (github.com/crtgamers/dpanahub-rdm),
// which publishes one SQLite database per site, packed as .7z. Each database is a
// tree of folders and files ("elements") with a direct download URL per file.
//
// A full list can be big (Myrient's had ~2.9 million files, 890 MB unpacked), so after
// downloading one we keep only the games for systems RetroConnect can play, in a
// small index of our own (<source>.games.db), and delete the rest. The system is
// worked out from folder names exactly like the game list does (systems.js), and
// the folder that named it is kept so a download lands in a matching folder.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const systems = require('./systems');
const { isContentFile } = require('./library');
const romtags = require('./romtags');
const { fixUrl } = require('./sitefix');

const REPO = 'https://github.com/crtgamers/dpanahub-rdm';
const RAW = `${REPO}/raw/main/resources`;

const SOURCES = [
  { id: 'lolroms', label: 'LoLROMs', file: 'lolrom_data.7z', about: 'Console and arcade sets (about 5 MB).' },
  { id: 'lolroms-extra', label: 'LoLROMs (Extra)', file: null, about: 'PS2, DS and more from LoLROMs (built-in, no download needed).', bundled: true },
  { id: 'myabandonware', label: 'MyAbandonware', file: 'myabandonware_data.7z', about: 'Older and abandoned games, single downloads per game (about 4 MB).' },
  { id: 'pleasuredome', label: 'PleasureDome', file: 'pleasuredome_data.7z', about: 'Mostly MAME update packs (tiny).' },
];
const BY_ID = new Map(SOURCES.map((s) => [s.id, s]));
// Sites that closed: their lists are deleted from the PC when the app starts.
// Myrient shut down on 31 March 2026; every link in its list fails.
const RETIRED = ['myrient'];

const INDEX_VERSION = 3; // 2: region, language, version tags and a per-game key (for the filters); 3: "[... hack ...]" tags count as hacks
const BATCH = 20000; // rows read per step while indexing, so the app stays responsive

function sourceInfo(id) {
  const s = BY_ID.get(String(id));
  if (!s) throw new Error(`Unknown game list: ${id}`);
  if (s.bundled) return { ...s, url: null, page: null };
  return { ...s, url: `${RAW}/${s.file}`, page: `${REPO}/blob/main/resources/${s.file}` };
}

function sqlite() {
  // Built into Node 22.5+ (and Electron 33+); loaded lazily so nothing else depends on it.
  return require('node:sqlite');
}

/**
 * Which RetroConnect system a folder path (list of names) belongs to, and the
 * folder to file it under. The system comes from the deepest folder that names
 * one (like the game list does); the folder is the highest one naming that same
 * system, so "Nintendo Entertainment System / NES 2.0 (Updated Headers)" files
 * games under "Nintendo Entertainment System".
 */
function matchFolder(segments) {
  const keyOf = (name) => { const hit = systems.SYSTEMS.find((s) => s.folder.test(String(name).trim())); return hit ? hit.key : null; };
  let system = null;
  for (let i = segments.length - 1; i >= 0 && !system; i--) system = keyOf(segments[i]);
  if (!system) return null;
  const top = segments.find((s) => keyOf(s) === system);
  return { system, dirName: String(top).trim() };
}

/** The name to save a file as: the list's name, with the URL's extension when the name has none. */
function fileName(name, url) {
  const n = String(name).trim();
  if (/\.[a-z0-9]{1,5}$/i.test(n)) return n;
  let ext = '';
  try { ext = path.posix.extname(decodeURIComponent(new URL(url).pathname)); } catch { /* bad URL */ }
  return /^\.[a-z0-9]{1,5}$/i.test(ext) ? `${n}${ext}` : n;
}

/** First folder under the site's root ("No-Intro", "Redump", ...), shown as the collection. */
function collectionOf(segments) {
  const parts = segments.filter((s) => s && s !== 'root' && !s.startsWith('/'));
  return parts.length > 1 ? parts[0] : '';
}

const nextTick = () => new Promise((r) => setImmediate(r));

/** The filter columns for one file: [gkey, regions, langs, flags, rank]. */
function tagColumns(name, collection) {
  const info = romtags.parseName(name);
  return [info.key, romtags.listText(info.regions), romtags.listText(info.langs), info.flags, romtags.baseRank(info, collection || '')];
}

const TAG_COLUMNS = [['gkey', 'TEXT'], ['regions', 'TEXT'], ['langs', 'TEXT'], ['flags', 'INTEGER'], ['rank', 'INTEGER']];

function finishIndex(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS games_system ON games (system, lname);
    CREATE INDEX IF NOT EXISTS games_lname ON games (lname);
    CREATE INDEX IF NOT EXISTS games_key ON games (system, gkey);
    CREATE INDEX IF NOT EXISTS games_gkey ON games (gkey, system, lname);`);
  const collections = db.prepare("SELECT collection, COUNT(*) AS n FROM games WHERE collection != '' GROUP BY collection ORDER BY n DESC").all().map((r) => r.collection);
  const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  setMeta.run('version', String(INDEX_VERSION));
  setMeta.run('collections', JSON.stringify(collections));
}

/**
 * Bring an index made by an older RetroConnect up to date (adds the filter
 * columns, worked out from the file names it already has). No download needed.
 */
async function upgradeIndex(file, { onProgress = null } = {}) {
  const { DatabaseSync } = sqlite();
  const db = new DatabaseSync(file);
  try {
    const have = new Set(db.prepare('PRAGMA table_info(games)').all().map((c) => c.name));
    for (const [col, type] of TAG_COLUMNS) if (!have.has(col)) db.exec(`ALTER TABLE games ADD COLUMN ${col} ${type}`);
    const total = db.prepare('SELECT COUNT(*) AS n FROM games').get().n;
    const page = db.prepare('SELECT id, name, collection FROM games WHERE id > ? ORDER BY id LIMIT ?');
    const update = db.prepare('UPDATE games SET gkey = ?, regions = ?, langs = ?, flags = ?, rank = ? WHERE id = ?');
    let last = -1;
    let done = 0;
    for (;;) {
      const rows = page.all(last, BATCH);
      if (!rows.length) break;
      db.exec('BEGIN');
      for (const r of rows) update.run(...tagColumns(r.name, r.collection), r.id);
      db.exec('COMMIT');
      last = rows[rows.length - 1].id;
      done += rows.length;
      if (onProgress) onProgress(done, total);
      await nextTick();
    }
    finishIndex(db);
  } finally {
    db.close();
  }
}

/**
 * Build our index from a downloaded list. Reads `srcFile`, writes `outFile`.
 * Returns the number of games kept. Works in batches and yields between them.
 */
async function buildIndex(srcFile, outFile, { onProgress = null } = {}) {
  const { DatabaseSync } = sqlite();
  const src = new DatabaseSync(srcFile, { readOnly: true });
  const tmp = `${outFile}.building`;
  await fsp.rm(tmp, { force: true });
  const out = new DatabaseSync(tmp);
  try {
    // Folder tree -> system for every folder that names one.
    const folders = src.prepare("SELECT id, parent_id AS parent, name FROM elements WHERE type = 'folder'").all();
    const byId = new Map(folders.map((f) => [f.id, f]));
    const segCache = new Map();
    const segmentsOf = (id) => {
      if (segCache.has(id)) return segCache.get(id);
      const f = byId.get(id);
      const segs = f ? [...(f.parent != null && f.parent !== f.id ? segmentsOf(f.parent) : []), f.name] : [];
      segCache.set(id, segs);
      return segs;
    };
    const wanted = new Map(); // folder id -> { system, dirName, collection, folder }
    for (const f of folders) {
      const segs = segmentsOf(f.id);
      const m = matchFolder(segs);
      if (m) wanted.set(f.id, { ...m, collection: collectionOf(segs), folder: segs.filter((s) => s !== 'root').join(' / ') });
    }

    out.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE games (
        id INTEGER PRIMARY KEY, system TEXT NOT NULL, name TEXT NOT NULL, lname TEXT NOT NULL,
        size INTEGER, modified TEXT, url TEXT NOT NULL, dir TEXT NOT NULL, collection TEXT, folder TEXT,
        gkey TEXT, regions TEXT, langs TEXT, flags INTEGER, rank INTEGER
      );`);
    const insert = out.prepare('INSERT INTO games (id, system, name, lname, size, modified, url, dir, collection, folder, gkey, regions, langs, flags, rank) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const total = src.prepare("SELECT COUNT(*) AS n FROM elements WHERE type = 'file'").get().n;
    const page = src.prepare("SELECT id, parent_id AS parent, name, size_bytes AS size, modified_date AS modified, url FROM elements WHERE type = 'file' AND id > ? ORDER BY id LIMIT ?");
    let last = -1;
    let seen = 0;
    let kept = 0;
    for (;;) {
      const rows = page.all(last, BATCH);
      if (!rows.length) break;
      out.exec('BEGIN');
      for (const r of rows) {
        const w = wanted.get(r.parent);
        if (!w || typeof r.url !== 'string' || !/^https:\/\//i.test(r.url)) continue;
        const name = fileName(r.name, r.url);
        if (!isContentFile(name)) continue;
        // Sizes in the lists are often rounded ("28.5 KB"): shown as a guide, never used to check a download.
        insert.run(r.id, w.system, name, name.toLowerCase(), r.size == null ? null : Number(r.size), r.modified || null, r.url, w.dirName, w.collection, w.folder, ...tagColumns(name, w.collection));
        kept++;
      }
      out.exec('COMMIT');
      last = rows[rows.length - 1].id;
      seen += rows.length;
      if (onProgress) onProgress(seen, total);
      await nextTick();
    }
    finishIndex(out);
    out.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('games', String(kept));
    out.close();
    src.close();
    await fsp.rm(outFile, { force: true });
    await fsp.rename(tmp, outFile);
    return kept;
  } catch (err) {
    try { out.close(); } catch { /* already closed */ }
    try { src.close(); } catch { /* already closed */ }
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}

const BUNDLED_DATA = path.join(__dirname, '..', 'data', 'lolroms-extra.json');

async function buildBundledIndex(outFile, { onProgress = null } = {}) {
  const data = JSON.parse(fs.readFileSync(BUNDLED_DATA, 'utf8'));
  const { DatabaseSync } = sqlite();
  const tmp = `${outFile}.building`;
  await fsp.rm(tmp, { force: true });
  const out = new DatabaseSync(tmp);
  try {
    out.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE games (
        id INTEGER PRIMARY KEY, system TEXT NOT NULL, name TEXT NOT NULL, lname TEXT NOT NULL,
        size INTEGER, modified TEXT, url TEXT NOT NULL, dir TEXT NOT NULL, collection TEXT, folder TEXT,
        gkey TEXT, regions TEXT, langs TEXT, flags INTEGER, rank INTEGER
      );`);
    const insert = out.prepare('INSERT INTO games (system, name, lname, size, url, dir, collection, folder, gkey, regions, langs, flags, rank) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    let kept = 0;
    const entries = Object.entries(data);
    const total = entries.reduce((n, [, v]) => n + v.games.length, 0);
    out.exec('BEGIN');
    for (const [sysKey, cfg] of entries) {
      for (const [name, size] of cfg.games) {
        if (!isContentFile(name)) continue;
        const url = cfg.base + encodeURIComponent(name);
        const info = romtags.parseName(name);
        insert.run(sysKey, name, name.toLowerCase(), size, url, cfg.dir, '', cfg.dir, info.key, romtags.listText(info.regions), romtags.listText(info.langs), info.flags, romtags.baseRank(info, ''));
        kept++;
        if (onProgress && kept % 2000 === 0) { out.exec('COMMIT'); onProgress(kept, total); out.exec('BEGIN'); await nextTick(); }
      }
    }
    out.exec('COMMIT');
    if (onProgress) onProgress(kept, total);
    finishIndex(out);
    out.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('games', String(kept));
    out.close();
    await fsp.rm(outFile, { force: true });
    await fsp.rename(tmp, outFile);
    return kept;
  } catch (err) {
    try { out.close(); } catch { /* already closed */ }
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}

/** Unpack a .7z with the bundled 7-Zip. */
function extract7z(archive, outDir) {
  const exe = require('./retroarch-installer').sevenZipPath();
  return new Promise((resolve, reject) => {
    execFile(exe, ['x', archive, `-o${outDir}`, '-y'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err) => {
      if (err) reject(new Error(`Couldn't unpack ${path.basename(archive)}: ${err.message}`));
      else resolve();
    });
  });
}

async function findDb(dir) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isFile() && /\.db$/i.test(e.name)) return full;
    if (e.isDirectory()) { const hit = await findDb(full); if (hit) return hit; }
  }
  return null;
}

/** Words of a search, each matched anywhere in the name. LIKE wildcards in them are escaped. */
function likeTerms(q) {
  return String(q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8)
    .map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
}

class Catalogs {
  constructor(dir, { fetchImpl = globalThis.fetch, extract = extract7z, userAgent = 'RetroConnect' } = {}) {
    this.dir = dir;
    this.fetchImpl = fetchImpl;
    this.extract = extract;
    this.userAgent = userAgent;
    this.metaFile = path.join(dir, 'catalogs.json');
    try { this.meta = JSON.parse(fs.readFileSync(this.metaFile, 'utf8')); } catch { this.meta = {}; }
    this.jobs = new Map(); // source id -> { stage, done, total }
    this.errors = new Map(); // source id -> last error message
    this.dbs = new Map(); // source id -> open index
    this.updates = new Map(); // source id -> true when a newer list was published
    this.collCache = new Map(); // source id -> collection names in its index
    this.retired = this.dropRetired(); // ids of lists removed just now
  }

  /** Delete the lists of sites that have closed. Returns their ids. */
  dropRetired() {
    const gone = [];
    for (const id of RETIRED) {
      const file = this.indexFile(id);
      if (!this.meta[id] && !fs.existsSync(file)) continue;
      try { fs.rmSync(file, { force: true }); } catch { continue; } // in use: try again next start
      delete this.meta[id];
      gone.push(id);
    }
    if (gone.length) { try { this.saveMeta(); } catch { /* read-only folder */ } }
    return gone;
  }

  /** Lists made by an older RetroConnect that need the filter columns added. */
  needsUpgrade(id) {
    return this.installed(id) && (Number(this.meta[id].version) || 1) < INDEX_VERSION;
  }

  /** Update older lists for the filters (on this PC, from the names they already have). */
  async upgradeAll(onChange = () => {}) {
    for (const s of SOURCES) {
      if (!this.needsUpgrade(s.id) || this.jobs.has(s.id)) continue;
      const job = { stage: 'upgrade', done: 0, total: 0 };
      this.jobs.set(s.id, job);
      this.errors.delete(s.id);
      onChange();
      try {
        this.close(s.id);
        await upgradeIndex(this.indexFile(s.id), { onProgress: (done, total) => { job.done = done; job.total = total; onChange(); } });
        this.meta[s.id].version = INDEX_VERSION;
        this.saveMeta();
      } catch (err) {
        this.errors.set(s.id, `Couldn't update this list for the filters (${err.message}). Re-download it.`);
      } finally {
        this.jobs.delete(s.id);
        this.collCache.delete(s.id);
        onChange();
      }
    }
  }

  indexFile(id) { return path.join(this.dir, `${id}.games.db`); }

  saveMeta() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.metaFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.meta, null, 2));
    fs.renameSync(tmp, this.metaFile);
  }

  installed(id) {
    return Boolean(this.meta[id] && fs.existsSync(this.indexFile(id)));
  }

  status() {
    return SOURCES.map((s) => {
      const m = this.meta[s.id];
      const job = this.jobs.get(s.id);
      return {
        id: s.id,
        label: s.label,
        about: s.about,
        page: sourceInfo(s.id).page,
        installed: this.installed(s.id),
        games: m ? m.games : 0,
        builtAt: m ? m.builtAt : null,
        listDate: m ? m.lastModified || null : null,
        updateAvailable: Boolean(this.updates.get(s.id)),
        job: job ? { ...job } : null,
        error: this.errors.get(s.id) || null,
      };
    });
  }

  /** Download (or refresh) a site's list and index it. `onChange` is called as it goes. */
  async install(id, onChange = () => {}) {
    const src = sourceInfo(id);
    if (this.jobs.has(src.id)) throw new Error(`${src.label}'s list is already being downloaded`);
    if (src.bundled) return this.installBundled(src, onChange);
    const job = { stage: 'download', done: 0, total: 0 };
    this.jobs.set(src.id, job);
    this.errors.delete(src.id);
    onChange();
    const work = path.join(this.dir, `${src.id}.work`);
    try {
      await fsp.rm(work, { recursive: true, force: true });
      await fsp.mkdir(work, { recursive: true });
      const archive = path.join(work, src.file);
      const res = await this.fetchImpl(src.url, { headers: { 'User-Agent': this.userAgent } });
      if (!res.ok) throw new Error(`Couldn't download ${src.label}'s list (HTTP ${res.status})`);
      job.total = Number(res.headers.get('content-length')) || 0;
      const body = Readable.fromWeb(res.body);
      body.on('data', (c) => { job.done += c.length; onChange(); });
      await pipeline(body, fs.createWriteStream(archive));

      Object.assign(job, { stage: 'unpack', done: 0, total: 0 });
      onChange();
      await this.extract(archive, work);
      const db = await findDb(work);
      if (!db) throw new Error(`${src.label}'s list didn't contain a database`);

      Object.assign(job, { stage: 'index', done: 0, total: 0 });
      onChange();
      this.close(src.id);
      const games = await buildIndex(db, this.indexFile(src.id), {
        onProgress: (done, total) => { job.done = done; job.total = total; onChange(); },
      });
      this.meta[src.id] = {
        games,
        builtAt: Date.now(),
        etag: res.headers.get('etag') || null,
        lastModified: res.headers.get('last-modified') || null,
        size: job.total,
        version: INDEX_VERSION,
      };
      this.collCache.delete(src.id);
      this.saveMeta();
      this.updates.delete(src.id);
      return games;
    } catch (err) {
      this.errors.set(src.id, err.message || String(err));
      throw err;
    } finally {
      this.jobs.delete(src.id);
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
      onChange();
    }
  }

  async installBundled(src, onChange = () => {}) {
    const job = { stage: 'index', done: 0, total: 0 };
    this.jobs.set(src.id, job);
    this.errors.delete(src.id);
    onChange();
    try {
      this.close(src.id);
      const games = await buildBundledIndex(this.indexFile(src.id), {
        onProgress: (done, total) => { job.done = done; job.total = total; onChange(); },
      });
      this.meta[src.id] = { games, builtAt: Date.now(), version: INDEX_VERSION };
      this.collCache.delete(src.id);
      this.saveMeta();
      return games;
    } catch (err) {
      this.errors.set(src.id, err.message || String(err));
      throw err;
    } finally {
      this.jobs.delete(src.id);
      onChange();
    }
  }

  /** Has the site's list changed since we downloaded it? */
  async checkUpdate(id) {
    const src = sourceInfo(id);
    if (src.bundled) return false;
    const m = this.meta[src.id];
    if (!m) return false;
    const res = await this.fetchImpl(src.url, { method: 'HEAD', headers: { 'User-Agent': this.userAgent } });
    if (!res.ok) throw new Error(`Couldn't check ${src.label}'s list (HTTP ${res.status})`);
    const etag = res.headers.get('etag');
    const size = Number(res.headers.get('content-length')) || 0;
    const changed = etag && m.etag ? etag !== m.etag : Boolean(size && m.size && size !== m.size);
    this.updates.set(src.id, changed);
    return changed;
  }

  async remove(id) {
    const src = sourceInfo(id);
    if (this.jobs.has(src.id)) throw new Error(`Wait for ${src.label}'s list to finish downloading`);
    this.close(src.id);
    await fsp.rm(this.indexFile(src.id), { force: true });
    delete this.meta[src.id];
    this.collCache.delete(src.id);
    this.updates.delete(src.id);
    this.errors.delete(src.id);
    this.saveMeta();
  }

  open(id) {
    if (!this.dbs.has(id)) {
      const { DatabaseSync } = sqlite();
      this.dbs.set(id, new DatabaseSync(this.indexFile(id), { readOnly: true }));
    }
    return this.dbs.get(id);
  }

  close(id = null) {
    for (const [k, db] of this.dbs) {
      if (id && k !== id) continue;
      try { db.close(); } catch { /* already closed */ }
      this.dbs.delete(k);
    }
  }

  /** Lists that can be searched now. */
  searchable(source = '') {
    return SOURCES.map((s) => s.id).filter((id) => (!source || id === source) && this.installed(id) && !this.jobs.has(id) && !this.needsUpgrade(id));
  }

  /**
   * Search the installed lists. Every word must appear in the file name.
   * Filters: system, source, region, lang, collection; hidePre (betas, demos,
   * prototypes, BIOS files), hideBad (bad dumps, hacks, cracks, pirate copies);
   * oneEach keeps only the best version of each game (by region, then quality).
   * Returns { rows, more } sorted by name; `more` says another page exists.
   */
  search({ q = '', system = '', source = '', region = '', lang = '', collection = '', hidePre = false, hideBad = false, oneEach = false, limit = 100, offset = 0 } = {}) {
    limit = Math.max(1, Math.min(500, Number(limit) || 100));
    offset = Math.max(0, Number(offset) || 0);
    region = romtags.REGIONS.includes(region) ? region : '';
    lang = romtags.LANGS.includes(lang) ? lang : '';
    const where = [];
    const args = [];
    if (system) { where.push('system = ?'); args.push(String(system)); }
    for (const t of likeTerms(q)) { where.push("lname LIKE ? ESCAPE '\\'"); args.push(t); }
    // World releases count for every region.
    if (region) where.push(region === 'world' ? "regions LIKE '%,world,%'" : `(regions LIKE '%,${region},%' OR regions LIKE '%,world,%')`);
    if (lang) where.push(`langs LIKE '%,${lang},%'`);
    if (collection) { where.push('collection = ?'); args.push(String(collection)); }
    if (hidePre) where.push(`(flags & ${romtags.FLAG.PRERELEASE | romtags.FLAG.BIOS}) = 0`);
    if (hideBad) where.push(`(flags & ${romtags.FLAG.BAD}) = 0`);
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const cols = 'id, system, name, size, modified, collection, folder, gkey';
    let sql;
    if (oneEach) {
      // Lower score = better: the region asked for (or USA), then World, Europe...; English first for those.
      const order = romtags.regionOrder(region);
      const regionScore = `CASE ${order.map((r, i) => `WHEN regions LIKE '%,${r},%' THEN ${i * 50}`).join(' ')} ELSE 450 END`;
      const english = ['', 'usa', 'world', 'europe', 'australia'].includes(region) && !lang ? " + CASE WHEN langs LIKE '%,en,%' THEN 0 ELSE 60 END" : '';
      sql = `SELECT ${cols}, MIN(rank + ${regionScore}${english}) AS score, COUNT(*) AS versions FROM games${whereSql} GROUP BY ${system ? 'system, gkey' : 'gkey, system'} ORDER BY gkey, system LIMIT ?`;
    } else {
      sql = `SELECT ${cols} FROM games${whereSql} ORDER BY lname LIMIT ?`;
    }
    // Each list gives its first offset+limit+1 matches; merged, sorted and cut to the page.
    let rows = [];
    for (const id of this.searchable(source)) {
      for (const r of this.open(id).prepare(sql).all(...args, offset + limit + 1)) rows.push({ ...r, source: id });
    }
    if (oneEach) {
      // The same game in two lists: keep the better copy (LoLROMs last: its list is older, so links are likelier to have moved).
      const best = new Map();
      for (const r of rows) {
        r.score += r.source === 'lolroms' ? 30 : 0;
        const k = `${r.system}|${r.gkey}`;
        const had = best.get(k);
        if (!had) best.set(k, r);
        else {
          const keep = r.score < had.score ? r : had;
          keep.versions = had.versions + r.versions;
          best.set(k, keep);
        }
      }
      rows = [...best.values()].sort((a, b) => (a.gkey < b.gkey ? -1 : a.gkey > b.gkey ? 1 : a.system.localeCompare(b.system)));
    } else {
      rows.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.source.localeCompare(b.source));
    }
    const more = rows.length > offset + limit;
    rows = rows.slice(offset, offset + limit).map(({ gkey, score, ...r }) => r);
    return { rows, more };
  }

  /** Collection names (No-Intro, Redump, TOSEC...) in the searchable lists, biggest first. */
  collections() {
    const out = [];
    for (const id of this.searchable()) {
      if (!this.collCache.has(id)) {
        let list = [];
        try { list = JSON.parse(this.open(id).prepare("SELECT value FROM meta WHERE key = 'collections'").get().value); } catch { /* none */ }
        this.collCache.set(id, list);
      }
      for (const c of this.collCache.get(id)) if (!out.includes(c)) out.push(c);
    }
    return out;
  }

  /** One game by list and id, with its download URL and folder (never trusted from the window). */
  game(source, id) {
    const src = sourceInfo(source);
    if (!this.installed(src.id)) throw new Error(`${src.label}'s list isn't downloaded`);
    const row = this.open(src.id).prepare('SELECT id, system, name, size, url, dir, collection FROM games WHERE id = ?').get(Number(id));
    if (!row) throw new Error("That game isn't in the list any more. Search again.");
    return { ...row, url: fixUrl(row.url), source: src.id };
  }

  /** Systems (keys) with at least one game in an installed list. */
  systemsAvailable() {
    const out = new Set();
    for (const s of SOURCES) {
      if (!this.searchable().includes(s.id)) continue;
      for (const r of this.open(s.id).prepare('SELECT DISTINCT system FROM games').all()) out.add(r.system);
    }
    return [...out];
  }
}

module.exports = { Catalogs, SOURCES, sourceInfo, buildIndex, buildBundledIndex, upgradeIndex, matchFolder, fileName, collectionOf, likeTerms, extract7z, INDEX_VERSION };

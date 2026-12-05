'use strict';
// Videos: share a folder of videos with your buddy, and watch them together.
//
// The owner picks a folder. Their app lists the playable videos in it and
// serves them by id (ids come from our own scan; a path never comes from the
// network), with byte ranges so the player can seek.
//
// "Watch together": each app publishes a small state at /api/watch and reads
// the other's about once a second. Play, pause and seek bump a version
// number; the higher version wins, so either person can control it. Whoever
// started is the "leader": the follower nudges its position to match the
// leader's so the two don't drift apart.

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

// Video files we share. The bundled player (mpv) plays all of them.
const VIDEO_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg',
  '.avi': 'video/x-msvideo', '.divx': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.asf': 'video/x-ms-asf',
  '.flv': 'video/x-flv', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.vob': 'video/mpeg',
  '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.mts': 'video/mp2t', '.3gp': 'video/3gpp',
};
const OTHER_VIDEO = /\.(rm|rmvb)$/i; // counted, not shared
const MAX_VIDEOS = 2000;
const MAX_DEPTH = 6;
const LIST_TTL_MS = 15000;
const ID = /^[0-9a-f]{24}$/;
const PARTY = /^[0-9a-f]{8,32}$/;

function videoId(rel, size, mtimeMs) {
  return crypto.createHash('sha256').update(`${rel}\n${size}\n${Math.floor(mtimeMs)}`).digest('hex').slice(0, 24);
}

function typeOf(file) {
  return VIDEO_TYPES[path.extname(String(file)).toLowerCase()] || null;
}

class VideoShelf {
  /** getDir: () => the folder to share ('' = none). */
  constructor(getDir) {
    this.getDir = getDir;
    this.cache = null;
  }

  dir() { return String(this.getDir() || '').trim(); }

  /** { dir, videos: [{ id, name, size, mtime, path, type }], unplayable } */
  async list({ fresh = false } = {}) {
    const dir = this.dir();
    if (!dir) return { dir: '', videos: [], unplayable: 0 };
    if (!fresh && this.cache && this.cache.dir === dir && Date.now() - this.cache.at < LIST_TTL_MS) return this.cache.result;
    const videos = [];
    let unplayable = 0;
    const walk = async (abs, rel, depth) => {
      if (depth > MAX_DEPTH) return;
      let entries;
      try { entries = await fsp.readdir(abs, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (videos.length >= MAX_VIDEOS) return;
        if (e.name.startsWith('.')) continue;
        const full = path.join(abs, e.name);
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          await walk(full, r, depth + 1);
        } else if (e.isFile()) {
          const type = typeOf(e.name);
          if (!type) { if (OTHER_VIDEO.test(e.name)) unplayable++; continue; }
          const st = await fsp.stat(full).catch(() => null);
          if (st) videos.push({ id: videoId(r, st.size, st.mtimeMs), name: r, size: st.size, mtime: Math.floor(st.mtimeMs), path: full, type });
        }
      }
    };
    await walk(dir, '', 0);
    videos.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const result = { dir, videos, unplayable };
    this.cache = { dir, at: Date.now(), result };
    return result;
  }

  /** The video with that id, if it's in the shared folder right now. */
  async lookup(id) {
    if (!ID.test(String(id))) return null;
    let v = (await this.list()).videos.find((x) => x.id === id);
    if (!v) v = (await this.list({ fresh: true })).videos.find((x) => x.id === id);
    return v || null;
  }

  /** What goes over the network: no local paths. */
  async publicList() {
    const r = await this.list({ fresh: true }); // only asked when the page is opened or refreshed
    return { videos: r.videos.map(({ id, name, size, mtime }) => ({ id, name, size, mtime })), unplayable: r.unplayable };
  }
}

function cleanName(name) {
  return String(typeof name === 'string' ? name : '').replace(/[\u0000-\u001f]/g, '').slice(0, 500);
}

/** Trust nothing from the network. */
function cleanVideoList(x) {
  const list = x && Array.isArray(x.videos) ? x.videos : [];
  const out = [];
  for (const v of list.slice(0, MAX_VIDEOS)) {
    if (!v || typeof v.id !== 'string' || !ID.test(v.id)) continue;
    if (!Number.isSafeInteger(v.size) || v.size < 0) continue;
    const name = cleanName(v.name);
    if (!name || !typeOf(name)) continue;
    out.push({ id: v.id, name, size: v.size, mtime: Number.isFinite(v.mtime) ? v.mtime : 0 });
  }
  return { videos: out, unplayable: Number.isSafeInteger(x && x.unplayable) ? x.unplayable : 0 };
}

/**
 * Parse a Range header against a file size: { start, end } (inclusive),
 * null for no/unsupported range, or { invalid: true } for one past the end.
 */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || end < start) return { invalid: true };
  return { start, end };
}

/** A buddy's watch-together state, checked. `video.on` is relative to them: "publisher" = their PC. */
function cleanWatch(w) {
  if (!w || typeof w !== 'object' || typeof w.party !== 'string' || !PARTY.test(w.party)) return null;
  const v = w.video || {};
  if (typeof v.id !== 'string' || !ID.test(v.id) || (v.on !== 'publisher' && v.on !== 'peer' && v.on !== 'stream')) return null;
  const num = (n, max) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max ? n : 0);
  return {
    party: w.party,
    video: { id: v.id, name: cleanName(v.name), on: v.on,
      ...(v.on === 'stream' && typeof v.streamUrl === 'string' && /^https?:\/\//.test(v.streamUrl) ? { streamUrl: v.streamUrl.slice(0, 2000) } : {}) },
    version: Math.floor(num(w.version, 1e12)),
    playing: w.playing === true,
    position: num(w.position, 1e7),
    leader: w.leader === true,
    by: cleanName(w.by).slice(0, 40),
  };
}

/** Seconds the follower may drift from the leader before it jumps back in step. */
const DRIFT_S = 1.2;

module.exports = { VideoShelf, cleanVideoList, cleanWatch, parseRange, typeOf, videoId, DRIFT_S, VIDEO_TYPES };

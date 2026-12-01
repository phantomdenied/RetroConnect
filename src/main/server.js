'use strict';
// The sync server every RetroConnect app runs: it tells your buddy what
// you're playing and serves the exact core and ROM files so you both match.
//
// Endpoints (all require `Authorization: Bearer <sharedSecret>`):
//   GET /api/manifest          ROM + core library
//   GET /api/session           what's being hosted right now (404 if idle)
//   GET /api/status            { session, suggestion, discord_url, versions } in one poll
//   GET /api/netplay-probe     open a short-lived listener on our netplay port
//   GET /api/probe-back?port=N try to reach the caller's netplay port
//   GET /api/save/<rom sha256> info about our battery save for that game
//   GET /files/save/<rom sha256> the save itself
//   GET /files/rom/<sha256>    a ROM, by content hash
//   GET /files/core/<sha256>   a core, by content hash
//   GET /files/send/<sha256>   a file the user chose to send (listed as `outbox` in /api/status)
//   GET /api/videos            videos in the folder the user shares
//   GET /files/video/<id>      one of those videos (byte ranges, for seeking)
//   GET /api/watch             our "watch together" state ({} when not watching)
//   GET /api/video-info/<id>   whether that video plays as is (checked with our ffmpeg)
//
// Files are only looked up by hash from our own scan, so nobody can ask for
// arbitrary paths. `Range: bytes=N-` is honoured so downloads can resume.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const { parseRange } = require('./videos');

const FILE_ROUTE = /^\/files\/(rom|core)\/([0-9a-f]{64})$/;
const SAVE_INFO_ROUTE = /^\/api\/save\/([0-9a-f]{64})$/;
const SEND_FILE_ROUTE = /^\/files\/send\/([0-9a-f]{64})$/;
const SAVE_FILE_ROUTE = /^\/files\/save\/([0-9a-f]{64})$/;
const VIDEO_ROUTE = /^\/files\/video\/([0-9a-f]{24})$/;

class SyncServer {
  constructor({ library, secret, host = '0.0.0.0', port = 55440, version = '0' }) {
    if (!secret) throw new Error('A shared secret is required to share your library');
    this.library = library;
    this.secret = secret;
    this.host = host;
    this.requestedPort = port;
    this.version = version;
    this.session = null;
    this.suggestion = null; // { id, rom, from, at }: "let's play this"
    this.discordUrl = '';
    this.versions = {}; // { app, retroarch }
    // Hooks the controller supplies for the connection check.
    this.onNetplayProbe = null; // () => Promise<{ listening, port, error? }>
    this.onProbeBack = null; // (address, port) => Promise<{ reachable, error? }>
    this.onSaveLookup = null; // (romSha) => Promise<{ path, info } | null>
    this.outbox = null; // transfer.Outbox: files picked to send the buddy
    this.index = null; // Map "kind:sha" -> absolute path
    this.videos = null; // videos.VideoShelf: the shared video folder
    this.onWatchPoll = null; // () => our watch-together state, or null
    this.onVideoInfo = null; // (id) => Promise<{ fix, why, ... }>
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) this.json(res, 500, { error: String(err.message || err) });
        else res.destroy();
      });
    });
    this.onRequest = null; // optional hook for logging
  }

  get port() {
    const addr = this.server.address();
    return addr ? addr.port : null;
  }

  start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => { this.server.off('listening', onListen); reject(err); };
      const onListen = () => { this.server.off('error', onError); resolve(this); };
      this.server.once('error', onError);
      this.server.once('listening', onListen);
      this.server.listen(this.requestedPort, this.host);
    });
  }

  stop() {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      if (this.server.closeAllConnections) this.server.closeAllConnections();
    });
  }

  async manifest() {
    const m = await this.library.manifest();
    const index = new Map();
    for (const r of m.roms) {
      index.set(`rom:${r.sha256}`, this.library.romPath(r));
      for (const p of r.parts || []) index.set(`rom:${p.sha256}`, this.library.romPath(p));
    }
    for (const c of m.cores) index.set(`core:${c.sha256}`, this.library.corePath(c));
    this.index = index;
    return m;
  }

  authorized(req) {
    const got = Buffer.from(String(req.headers.authorization || ''));
    const want = Buffer.from(`Bearer ${this.secret}`);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  json(res, status, payload) {
    const body = Buffer.from(JSON.stringify(payload));
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
      'Server': `RetroConnect/${this.version}`,
    });
    res.end(body);
  }

  async handle(req, res) {
    if (req.method !== 'GET') return this.json(res, 405, { error: 'method not allowed' });
    if (!this.authorized(req)) return this.json(res, 401, { error: 'bad or missing shared secret' });
    const url = req.url.split('?')[0];
    if (this.onRequest) this.onRequest(url, req.socket.remoteAddress);
    if (url === '/api/manifest') return this.json(res, 200, await this.manifest());
    if (url === '/api/status') {
      return this.json(res, 200, {
        session: this.session,
        suggestion: this.suggestion,
        discord_url: this.discordUrl || null,
        app_version: this.versions.app || null,
        retroarch_version: this.versions.retroarch || null,
        outbox: this.outbox ? this.outbox.publicList() : [],
        watch: this.onWatchPoll ? this.onWatchPoll() : null,
      });
    }
    if (url === '/api/netplay-probe' && this.onNetplayProbe) {
      return this.json(res, 200, await this.onNetplayProbe());
    }
    if (url === '/api/probe-back' && this.onProbeBack) {
      const port = Number(new URL(req.url, 'http://x').searchParams.get('port'));
      if (!Number.isInteger(port) || port < 1 || port > 65535) return this.json(res, 400, { error: 'bad port' });
      // Only ever dials back the address that asked, never anywhere else.
      const addr = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      return this.json(res, 200, await this.onProbeBack(addr, port));
    }
    if (url === '/api/swap' && this.onSwapPoll) {
      // The guest's app, during a game: "should I play or watch?" (?request=1: "please swap").
      const request = new URL(req.url, 'http://x').searchParams.get('request') === '1';
      const r = this.onSwapPoll(request);
      return r.error ? this.json(res, 404, r) : this.json(res, 200, r);
    }
    if (url === '/api/videos') {
      return this.json(res, 200, this.videos ? await this.videos.publicList() : { videos: [], unplayable: 0 });
    }
    if (url === '/api/watch') return this.json(res, 200, (this.onWatchPoll && this.onWatchPoll()) || {});
    const vinfo = /^\/api\/video-info\/([0-9a-f]{24})$/.exec(url);
    if (vinfo) return this.json(res, 200, this.onVideoInfo ? await this.onVideoInfo(vinfo[1]) : { unknown: true });
    const vid = VIDEO_ROUTE.exec(url);
    if (vid) {
      const v = this.videos ? await this.videos.lookup(vid[1]) : null;
      return this.streamFile(req, res, v && v.path, 'video', v && v.type);
    }
    if (url === '/api/session') {
      return this.session
        ? this.json(res, 200, this.session)
        : this.json(res, 404, { error: "not hosting a game" });
    }
    const m = FILE_ROUTE.exec(url);
    if (m) return this.sendFile(req, res, m[1], m[2]);
    const sf = SEND_FILE_ROUTE.exec(url);
    if (sf) {
      // Only files the user put in the outbox, looked up by hash.
      const file = this.outbox ? await this.outbox.lookup(sf[1]) : null;
      return this.streamFile(req, res, file, 'file');
    }
    const si = SAVE_INFO_ROUTE.exec(url) || SAVE_FILE_ROUTE.exec(url);
    if (si && this.onSaveLookup) {
      const found = await this.onSaveLookup(si[1]);
      if (!found) return this.json(res, 404, { error: 'no save for that game' });
      if (url.startsWith('/api/')) return this.json(res, 200, found.info);
      return this.streamFile(req, res, found.path);
    }
    return this.json(res, 404, { error: 'not found' });
  }

  async sendFile(req, res, kind, sha) {
    if (!this.index) await this.manifest();
    let file = this.index.get(`${kind}:${sha}`);
    if (!file) {
      await this.manifest(); // maybe added since the last scan
      file = this.index.get(`${kind}:${sha}`);
    }
    return this.streamFile(req, res, file, kind);
  }

  async streamFile(req, res, file, kind = 'file', type = 'application/octet-stream') {
    let st;
    try { st = file && (await fs.promises.stat(file)); } catch { st = null; }
    if (!st || !st.isFile()) return this.json(res, 404, { error: `that ${kind} isn't here` });

    const size = st.size;
    const range = parseRange(req.headers.range, size);
    if (range && range.invalid) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
      return res.end();
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const headers = {
      'Content-Type': type || 'application/octet-stream',
      'Content-Length': size ? end - start + 1 : 0,
      'Accept-Ranges': 'bytes',
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(range ? 206 : 200, headers);
    if (!size) return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }
}

module.exports = { SyncServer };

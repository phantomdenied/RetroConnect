'use strict';
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const https = require('https');
const EventEmitter = require('events');

const TMDB_BASE = 'https://api.themoviedb.org/3';
const PLAYER_PORT = 3000;
const MAX_RESTARTS = 5;
const STABLE_MS = 60000;

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 12000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(body)); } catch { reject(new Error('Bad JSON')); }
        } else {
          reject(new Error(`TMDB ${res.statusCode}`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('TMDB timeout')); });
  });
}

function portInUse(port) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    s.setTimeout(500);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.connect(port, '127.0.0.1');
  });
}

function waitForPort(port, ms = 60000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const poll = async () => {
      if (Date.now() - t0 > ms) return reject(new Error(`Timeout waiting for port ${port}`));
      if (await portInUse(port)) return resolve();
      setTimeout(poll, 150);
    };
    poll();
  });
}

class VylaManager extends EventEmitter {
  constructor(dataDir, log) {
    super();
    this.dataDir = dataDir;
    this.vylaDir = path.join(dataDir, 'vyla');
    this.log = log || (() => {});
    this.proc = null;
    this.restartCount = 0;
    this.stableTimer = null;
    this.stopping = false;
    this.running = false;
    this.logsDir = path.join(this.vylaDir, 'logs');
    this.tmdbKey = null;
    this._loadKey();
  }

  _loadKey() {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(this.vylaDir, 'config', 'env.json'), 'utf8'));
      this.tmdbKey = (cfg.frontend && cfg.frontend.TMDB_API_KEY) || (cfg.discord && cfg.discord.tmdbApiKey) || null;
    } catch {}
    if (!this.tmdbKey) {
      try {
        const local = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'streaming.json'), 'utf8'));
        this.tmdbKey = local.tmdbKey || null;
      } catch {}
    }
    if (!this.tmdbKey) this.tmdbKey = process.env.TMDB_API_KEY || null;
  }

  setKey(key) {
    if (key && typeof key === 'string' && key.trim()) this.tmdbKey = key.trim();
  }

  installed() {
    return fs.existsSync(path.join(this.vylaDir, 'player', 'server.js'));
  }

  status() {
    return { installed: this.installed(), running: this.running, hasTmdb: !!this.tmdbKey };
  }

  // --- TMDB browse / search ---

  async trending() {
    if (!this.tmdbKey) throw new Error('TMDB API key not configured');
    const [movies, tv] = await Promise.all([
      httpGet(`${TMDB_BASE}/trending/movie/week?api_key=${this.tmdbKey}&language=en-US`),
      httpGet(`${TMDB_BASE}/trending/tv/week?api_key=${this.tmdbKey}&language=en-US`),
    ]);
    return {
      movies: (movies.results || []).slice(0, 20).map(simplify),
      tv: (tv.results || []).slice(0, 20).map(simplify),
    };
  }

  async search(query) {
    if (!this.tmdbKey) throw new Error('TMDB API key not configured');
    if (!query || typeof query !== 'string') return { results: [] };
    const q = encodeURIComponent(query.trim().slice(0, 200));
    const data = await httpGet(`${TMDB_BASE}/search/multi?api_key=${this.tmdbKey}&language=en-US&query=${q}&page=1`);
    return {
      results: (data.results || [])
        .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
        .slice(0, 30)
        .map(simplify),
    };
  }

  async details(tmdbId, type) {
    if (!this.tmdbKey) throw new Error('TMDB API key not configured');
    if (type !== 'movie' && type !== 'tv') throw new Error('type must be movie or tv');
    const data = await httpGet(`${TMDB_BASE}/${type}/${tmdbId}?api_key=${this.tmdbKey}&language=en-US&append_to_response=credits`);
    const out = simplify(data);
    out.overview = data.overview || '';
    out.genres = (data.genres || []).map((g) => g.name);
    out.runtime = data.runtime || null;
    if (type === 'tv') {
      out.seasons = (data.seasons || []).filter((s) => s.season_number > 0).map((s) => ({
        number: s.season_number, name: s.name, episodes: s.episode_count,
      }));
    }
    return out;
  }

  async episodes(tmdbId, season) {
    if (!this.tmdbKey) throw new Error('TMDB API key not configured');
    const data = await httpGet(`${TMDB_BASE}/tv/${tmdbId}/season/${season}?api_key=${this.tmdbKey}&language=en-US`);
    return (data.episodes || []).map((ep) => ({
      number: ep.episode_number, name: ep.name, overview: ep.overview || '',
      still: ep.still_path ? `https://image.tmdb.org/t/p/w300${ep.still_path}` : null,
    }));
  }

  // --- Player service (streams + downloads) ---

  async startPlayer() {
    if (this.running) return;
    if (!this.installed()) throw new Error('Vyla player is not installed');
    this.stopping = false;
    fs.mkdirSync(this.logsDir, { recursive: true });
    if (await portInUse(PLAYER_PORT)) throw new Error(`Port ${PLAYER_PORT} already in use`);

    const cfg = {};
    try { Object.assign(cfg, JSON.parse(fs.readFileSync(path.join(this.vylaDir, 'config', 'env.json'), 'utf8')).player || {}); } catch {}
    const env = { ...process.env, PORT: String(PLAYER_PORT) };
    if (this.tmdbKey) env.TMDB_API_KEY = this.tmdbKey;

    const serviceDir = path.join(this.vylaDir, 'player');
    const child = spawn('node', [path.join(serviceDir, 'server.js')], {
      cwd: serviceDir, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false,
    });
    this.proc = child;
    child.stdout.on('data', (d) => this._logFile('player', `STDOUT: ${d.toString().trim()}`));
    child.stderr.on('data', (d) => this._logFile('player', `STDERR: ${d.toString().trim()}`));
    child.on('exit', (code, sig) => {
      this._logFile('player', `EXITED: code=${code} signal=${sig}`);
      this.proc = null;
      if (this.stableTimer) { clearTimeout(this.stableTimer); this.stableTimer = null; }
      if (!this.stopping) {
        this.restartCount++;
        if (this.restartCount > MAX_RESTARTS) {
          this.running = false;
          this.emit('status', this.status());
          return;
        }
        setTimeout(() => { if (!this.stopping) this.startPlayer().catch(() => {}); }, 1500);
      }
    });
    this.stableTimer = setTimeout(() => { this.restartCount = 0; }, STABLE_MS);
    await waitForPort(PLAYER_PORT);
    this.running = true;
    this.log('vyla: player running on port ' + PLAYER_PORT);
    this.emit('status', this.status());
  }

  async streams(tmdbId, season, episode) {
    await this._ensurePlayer();
    const qs = [`tmdbId=${tmdbId}`];
    if (season != null) qs.push(`season=${season}`);
    if (episode != null) qs.push(`episode=${episode}`);
    const data = await httpJsonLocal(`http://127.0.0.1:${PLAYER_PORT}/api/streams?${qs.join('&')}`);
    return data;
  }

  async downloads(tmdbId, season, episode) {
    await this._ensurePlayer();
    const qs = [`tmdbId=${tmdbId}`];
    if (season != null) qs.push(`season=${season}`);
    if (episode != null) qs.push(`episode=${episode}`);
    const data = await httpJsonLocal(`http://127.0.0.1:${PLAYER_PORT}/api/downloads?${qs.join('&')}`);
    return data.downloads || [];
  }

  async _ensurePlayer() {
    if (!this.running) await this.startPlayer();
  }

  stopPlayer() {
    this.stopping = true;
    if (this.stableTimer) { clearTimeout(this.stableTimer); this.stableTimer = null; }
    if (this.proc) { try { this.proc.kill('SIGTERM'); } catch {} }
    this.proc = null;
    this.running = false;
    this.emit('status', this.status());
  }

  _logFile(name, line) {
    try {
      const p = path.join(this.logsDir, `${name}.log`);
      fs.appendFile(p, `[${new Date().toISOString()}] ${line}\n`, 'utf8', () => {});
    } catch {}
  }
}

function simplify(r) {
  const type = r.media_type || (r.title ? 'movie' : 'tv');
  return {
    id: r.id,
    type,
    title: r.title || r.name || '',
    year: ((r.release_date || r.first_air_date || '')).slice(0, 4),
    poster: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : null,
    backdrop: r.backdrop_path ? `https://image.tmdb.org/t/p/w780${r.backdrop_path}` : null,
    rating: r.vote_average ? Math.round(r.vote_average * 10) / 10 : null,
  };
}

function httpJsonLocal(url) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 120000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { reject(new Error('Bad JSON from player')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Player timeout')); });
  });
}

module.exports = { VylaManager, PLAYER_PORT };

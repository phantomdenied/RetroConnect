'use strict';
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const https = require('https');
const EventEmitter = require('events');

const TMDB_BASE = 'https://api.themoviedb.org/3';
const ANIME_ONLY_KEYS = new Set(['123anime', 'anikoto', 'animeparadise', 'anizone', 'anilight', 'anv', 'kickassanime', 'mynimeku', 'reanime', 'toonix']);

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

class VylaManager extends EventEmitter {
  constructor(dataDir, log) {
    super();
    this.dataDir = dataDir;
    this.vylaDir = path.join(dataDir, 'vyla');
    this.log = log || (() => {});
    this.tmdbKey = null;
    this.sdk = null;
    this._sdkPromise = null;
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
    this.tmdbKey = typeof key === 'string' ? key.trim() || null : null;
    if (this.sdk) this.sdk.tmdbApiKey = this.tmdbKey;
    this.emit('status', this.status());
  }

  _sdkPath() {
    const appRoot = path.join(__dirname, '..', '..');
    const packed = path.join(appRoot, 'vendor', 'vyla-sdk', 'src', 'sdk.js');
    if (fs.existsSync(packed)) return packed;
    const unpacked = packed.replace('app.asar', 'app.asar.unpacked');
    return unpacked;
  }

  installed() {
    return fs.existsSync(this._sdkPath());
  }

  status() {
    return { installed: this.installed(), running: !!this.sdk, hasTmdb: !!this.tmdbKey };
  }

  async _ensureSdk() {
    if (this.sdk) return;
    if (this._sdkPromise) return this._sdkPromise;
    this._sdkPromise = (async () => {
      const sdkFile = this._sdkPath();
      if (!fs.existsSync(sdkFile)) throw new Error('Vyla streaming SDK not found');
      const mod = await import(pathToFileURL(sdkFile).href);
      this.sdk = new mod.default({ tmdbApiKey: this.tmdbKey });
      this.log('vyla: SDK loaded');
      this.emit('status', this.status());
    })();
    try {
      await this._sdkPromise;
    } catch (err) {
      this._sdkPromise = null;
      throw err;
    }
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

  // --- Stream resolution (uses SDK directly) ---

  async streamSearch(tmdbId, season, episode, onResult) {
    await this._ensureSdk();
    let sources = this.sdk.getSources(true);
    if (!season) {
      sources = sources.filter((s) => !ANIME_ONLY_KEYS.has(s.key) && !s.animeOnly);
    } else {
      sources = sources.filter((s) => s.key !== 'lmscript');
    }

    await Promise.allSettled(
      sources.map(async (src) => {
        try {
          const data = await this.sdk.getStream(src.key, String(tmdbId),
            season != null ? String(season) : null,
            episode != null ? String(episode) : null);
          if (!data || !data.url) return;

          const all = Array.isArray(data.allUrls) && data.allUrls.length
            ? data.allUrls : [data];

          for (const item of all) {
            const url = item.url || data.url;
            if (!url) continue;
            onResult({
              provider: src.key,
              label: item.label || item.server || src.label || src.key,
              url,
              type: item.type || data.type || 'direct',
              headers: item.headers || data.headers || {},
              quality: item.quality || data.quality || null,
            });
          }
        } catch {}
      })
    );
  }

  async downloads(tmdbId, season, episode) {
    await this._ensureSdk();
    const list = await this.sdk.getDownloads(
      String(tmdbId),
      season != null ? String(season) : null,
      episode != null ? String(episode) : null,
    );
    return list || [];
  }

  stopPlayer() {
    // no-op — SDK runs in-process, nothing to stop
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

module.exports = { VylaManager };

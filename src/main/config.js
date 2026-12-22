'use strict';
// User settings, stored as JSON in the app's data folder.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const platforms = require('./platforms');
const systems = require('./systems');

const CONNECTION_MODES = ['direct', 'tailscale', 'relay'];
const RELAY_SERVERS = ['nyc', 'madrid', 'saopaulo', 'singapore'];

// File extension -> default core.
const DEFAULT_CORE_MAP = {
  nes: 'mesen_libretro', fds: 'mesen_libretro', unf: 'mesen_libretro',
  sfc: 'snes9x_libretro', smc: 'snes9x_libretro',
  md: 'genesis_plus_gx_libretro', gen: 'genesis_plus_gx_libretro', smd: 'genesis_plus_gx_libretro',
  sms: 'genesis_plus_gx_libretro', gg: 'genesis_plus_gx_libretro',
  gb: 'gambatte_libretro', gbc: 'gambatte_libretro', gba: 'mgba_libretro',
  pce: 'mednafen_pce_fast_libretro', a26: 'stella_libretro', zip: 'fbneo_libretro',
  n64: 'mupen64plus_next_libretro', z64: 'mupen64plus_next_libretro', v64: 'mupen64plus_next_libretro',
  // Systems mostly recognised by folder name (see systems.js).
  '32x': 'picodrive_libretro', segacd: 'genesis_plus_gx_libretro',
  sgx: 'mednafen_supergrafx_libretro', lnx: 'handy_libretro', j64: 'virtualjaguar_libretro',
  a78: 'prosystem_libretro', d64: 'vice_x64sc_libretro', psx: 'mednafen_psx_hw_libretro',
  gcm: 'dolphin_libretro', wii: 'dolphin_libretro', nds: 'melonds_libretro',
  ps2: 'pcsx2_libretro', psp: 'ppsspp_libretro', dc: 'flycast_libretro', saturn: 'mednafen_saturn_libretro',
};

function defaults() {
  let nick = 'player';
  try { nick = os.userInfo().username || nick; } catch { /* ignore */ }
  return {
    nickname: nick,
    retroarchCommand: [], // empty = auto-detect
    romsDir: path.join(os.homedir(), 'RetroConnect', 'roms'),
    coresDir: '', // empty = auto-detect
    peerAddress: '', // your buddy's IP / Tailscale name
    connectionMode: 'direct',
    relayServer: 'nyc',
    netplayPort: 55435,
    syncPort: 55440,
    shareLibrary: true, // run the sync server whenever the app is open
    sharedSecret: '',
    coreMap: { ...DEFAULT_CORE_MAP },
    buildbotFallback: true,
    hostPlayer: 1, // when you host: 1 = you're Player 1, 2 = your buddy is
    lagFrames: -1, // netplay input delay frames: -1 = automatic from ping, 0 = off
    shareSaves: true, // pull your buddy's newer battery save before hosting
    showBoxArt: true, // fetch covers from libretro's thumbnail server
    theme: 'pixel', // A theme from the allowlist below
    retroEffects: true, // animated background (scrolling world / neon grid, CRT lines); off = still
    discordUrl: '', // invite or channel link for the Discord you both hang out in
    discordPresence: true, // show what you're playing on your Discord profile (needs the Discord app running)
    updateFeedUrl: '', // public JSON announcing new versions (overrides the built-in one)
    receiveDir: '', // where files your buddy sends you go; empty = Downloads\RetroConnect
    videosDir: '', // folder of videos to share and watch together; empty = none
    getDownloadsAtOnce: 2, // Get games: how many games download at the same time (1-4)
    tmdbApiKey: '', // TMDB v3 API key for the Streaming page
  };
}

const DISCORD_HOSTS = new Set(['discord.com', 'www.discord.com', 'discord.gg', 'ptb.discord.com', 'canary.discord.com', 'discordapp.com', 'www.discordapp.com']);

/** True for https links to Discord (invites like discord.gg/abc or channel links). */
function isDiscordUrl(u) {
  try {
    const url = new URL(String(u));
    return url.protocol === 'https:' && DISCORD_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const THEMES = ['pixel', 'space', 'synthwave', 'camp', 'labyrinth', 'grid', 'rain', 'temporal'];

function generateSecret() {
  return crypto.randomBytes(18).toString('base64url');
}

function validate(cfg) {
  if (!CONNECTION_MODES.includes(cfg.connectionMode)) {
    throw new Error(`Connection mode must be one of: ${CONNECTION_MODES.join(', ')}`);
  }
  if (!RELAY_SERVERS.includes(cfg.relayServer)) {
    throw new Error(`Relay server must be one of: ${RELAY_SERVERS.join(', ')}`);
  }
  for (const k of ['netplayPort', 'syncPort']) {
    const p = cfg[k];
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`${k} must be a port number (1-65535)`);
  }
  if (cfg.netplayPort === cfg.syncPort) throw new Error('Netplay and sync ports must differ');
  if (![1, 2].includes(cfg.hostPlayer)) throw new Error('hostPlayer must be 1 or 2');
  if (!Number.isInteger(cfg.lagFrames) || cfg.lagFrames < -1 || cfg.lagFrames > 8) throw new Error('Lag smoothing must be Auto or 0-8 frames');
  if (typeof cfg.nickname !== 'string' || !cfg.nickname.trim()) throw new Error('Nickname is required');
  if (!Array.isArray(cfg.retroarchCommand)) throw new Error('retroarchCommand must be a list');
  if (cfg.discordUrl && !isDiscordUrl(cfg.discordUrl)) {
    throw new Error('The Discord link should look like https://discord.gg/abc123 or https://discord.com/channels/…');
  }
  if (cfg.updateFeedUrl && !/^https:\/\//.test(cfg.updateFeedUrl)) throw new Error('The update link must start with https://');
  return cfg;
}

/** Merge saved/edited values over defaults, keeping only known keys. */
function normalize(raw = {}) {
  const base = defaults();
  const cfg = { ...base };
  for (const k of Object.keys(base)) if (raw[k] !== undefined) cfg[k] = raw[k];
  cfg.coreMap = { ...base.coreMap, ...(raw.coreMap || {}) };
  // Migrate old default cores to better alternatives.
  const UPGRADES = { fceumm_libretro: 'mesen_libretro', pcsx_rearmed_libretro: 'mednafen_psx_hw_libretro' };
  for (const [k, v] of Object.entries(cfg.coreMap)) {
    if (UPGRADES[v]) cfg.coreMap[k] = UPGRADES[v];
  }
  if (typeof cfg.retroarchCommand === 'string') {
    cfg.retroarchCommand = cfg.retroarchCommand ? [cfg.retroarchCommand] : [];
  }
  for (const k of ['netplayPort', 'syncPort', 'hostPlayer', 'lagFrames']) cfg[k] = Number(cfg[k]);
  cfg.nickname = String(cfg.nickname).trim();
  cfg.peerAddress = String(cfg.peerAddress || '').trim();
  cfg.sharedSecret = String(cfg.sharedSecret || '').trim();
  cfg.discordUrl = String(cfg.discordUrl || '').trim();
  if (cfg.discordUrl && !/^[a-z]+:\/\//i.test(cfg.discordUrl)) cfg.discordUrl = `https://${cfg.discordUrl}`;
  cfg.updateFeedUrl = String(cfg.updateFeedUrl || '').trim();
  cfg.receiveDir = String(cfg.receiveDir || '').trim();
  cfg.videosDir = String(cfg.videosDir || '').trim();
  cfg.tmdbApiKey = String(cfg.tmdbApiKey || '').trim();
  if (!THEMES.includes(cfg.theme)) cfg.theme = 'pixel';
  const atOnce = Math.round(Number(cfg.getDownloadsAtOnce));
  cfg.getDownloadsAtOnce = Number.isFinite(atOnce) ? Math.max(1, Math.min(4, atOnce)) : 2;
  return validate(cfg);
}

function load(file) {
  try {
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    if (err.code === 'ENOENT') return normalize({});
    throw err;
  }
}

function save(file, cfg) {
  const clean = normalize(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return clean;
}

// ----- derived values ------------------------------------------------------

function retroarchCmd(cfg) {
  return cfg.retroarchCommand.length ? [...cfg.retroarchCommand] : platforms.detectRetroarch();
}

function coresPath(cfg) {
  return cfg.coresDir || platforms.detectCoresDir(retroarchCmd(cfg));
}

function coreForExtension(cfg, ext) {
  return cfg.coreMap[String(ext).toLowerCase().replace(/^\./, '')] || null;
}

/** Core for a ROM: by the system its folders name, else by its extension. */
function coreForRom(cfg, romPath) {
  const key = systems.coreKeyForRom(romPath);
  return (key && cfg.coreMap[key]) || coreForExtension(cfg, path.extname(String(romPath)));
}

function isConfigured(cfg) {
  return Boolean(cfg.sharedSecret && cfg.romsDir);
}

module.exports = {
  CONNECTION_MODES, RELAY_SERVERS, DEFAULT_CORE_MAP,
  defaults, normalize, load, save, generateSecret, isDiscordUrl,
  retroarchCmd, coresPath, coreForExtension, coreForRom, isConfigured,
};

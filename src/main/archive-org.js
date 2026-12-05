'use strict';
// Internet Archive 1G1R ROM set integration.
//
// A curated list of "1 Game 1 ROM" collections on archive.org, mapped to
// RetroConnect systems. Each set has one clean ROM per game (best region,
// newest revision, verified dump). Clicking "Download" fetches the file list
// from the IA metadata API and queues every game file for download.

const path = require('path');

const IA_1G1R = [
  { key: 'nes', identifier: 'nes-1g1r-mattb258_202604' },
  { key: 'fds', identifier: 'fds-1g1r-mattb258_202604' },
  { key: 'sfc', identifier: 'snes-1g1r-mattb258_202604' },
  { key: 'n64', identifier: 'retrocollection-1g1r-nintendo-n64-games' },
  { key: 'gb', identifier: 'retrocollection-1g1r-nintendo-gb' },
  { key: 'gbc', identifier: 'retrocollection-1g1r-nintendo-gbc' },
  { key: 'gba', identifier: 'recalbox-nointro-gba-1g1r-retroninjasamurai' },
  { key: 'nds', identifier: 'ds-1g1r-mattb258_20260409' },
  { key: 'md', identifier: 'retrocollection-1g1r-sega-genesis' },
  { key: 'sms', identifier: 'massys-1g1r-mattb258_202604' },
  { key: 'gg', identifier: 'retrocollection-1g1r-sega-game-gear' },
  { key: 'pce', identifier: 'tg16-1g1r-mattb258_202605' },
  { key: 'saturn', identifier: 'saturn-1g1r-mattb258_202604' },
  { key: 'dc', identifier: 'recalbox-dreamcast-1g1r-fr-retroninjasamurai' },
  { key: 'psx', identifier: '1g1r-psx-redump-chd' },
  { key: 'psp', identifier: 'psp-1g1r-mattb258_202604' },
  { key: 'lnx', identifier: 'lynx-1g1r-mattb258_202605' },
  { key: 'a26', identifier: 'retrocollection-1g1r-atari-2600' },
];

const BY_KEY = new Map(IA_1G1R.map((s) => [s.key, s]));
const BY_ID = new Map(IA_1G1R.map((s) => [s.identifier, s]));

const SKIP_EXT = new Set(['.xml', '.torrent', '.sqlite', '.txt', '.nfo', '.jpg', '.jpeg', '.png', '.gif', '.htm', '.html', '.css', '.js', '.json', '.md', '.dat', '.csv', '.log', '.bak']);
const SKIP_NAME = new Set(['md5sums', 'sha256sums', 'sha1sums', 'checksums', 'filelist', 'readme', 'license']);

function isGameFile(f) {
  if (!f || !f.name) return false;
  if (f.source !== 'original') return false;
  if (f.name.startsWith('__') || f.name.startsWith('_meta') || f.name.startsWith('_files') || f.name.startsWith('_reviews')) return false;
  const base = path.basename(f.name);
  const ext = path.extname(base).toLowerCase();
  if (!ext) return false;
  if (SKIP_NAME.has(base.toLowerCase())) return false;
  return !SKIP_EXT.has(ext);
}

function encPath(name) {
  return name.split('/').map(encodeURIComponent).join('/');
}

async function listFiles(identifier, fetchImpl = globalThis.fetch, userAgent = 'RetroConnect') {
  const url = `https://archive.org/metadata/${encodeURIComponent(identifier)}/files`;
  const res = await fetchImpl(url, { headers: { 'User-Agent': userAgent } });
  if (!res.ok) throw new Error(`Internet Archive returned HTTP ${res.status}`);
  const data = await res.json();
  const files = Array.isArray(data) ? data : data.result || data.files || [];
  return files
    .filter(isGameFile)
    .map((f) => ({
      name: f.name,
      size: Number(f.size) || 0,
      url: `https://archive.org/download/${encodeURIComponent(identifier)}/${encPath(f.name)}`,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { IA_1G1R, BY_KEY, BY_ID, listFiles };

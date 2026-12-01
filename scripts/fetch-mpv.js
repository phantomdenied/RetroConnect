'use strict';
// Fetch the mpv player that ships inside RetroConnect (vendor/mpv, bundled
// by electron-builder as resources/mpv). Pinned build + sha256, so every
// installer gets exactly this one. mpv is free software (GPLv2+/LGPL):
// https://mpv.io  -  Windows builds: https://github.com/shinchiro/mpv-winbuild-cmake
//
//   node scripts/fetch-mpv.js        (does nothing if it's already there)

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { execFileSync } = require('child_process');

const MPV = {
  url: 'https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261111/mpv-x86_64-20261111-git-bcde6b93cc.7z',
  sha256: 'f259b5fd4b5c395617c948a4fadcdf55bba1c5282fb7c13e88626b3f71072baf',
};

const root = path.join(__dirname, '..');
const dest = path.join(root, 'vendor', 'mpv');
const stamp = path.join(dest, '.build');

async function main() {
  if (fs.existsSync(path.join(dest, 'mpv.exe')) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8').trim() === MPV.sha256) {
    console.log('mpv already in vendor/mpv');
    return;
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const archive = path.join(root, 'vendor', 'mpv.7z');
  console.log(`Downloading ${MPV.url}`);
  const res = await fetch(MPV.url);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(archive));
  const got = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  if (got !== MPV.sha256) throw new Error(`mpv download doesn't match the pinned sha256 (got ${got})`);
  const sevenZip = require('7zip-bin').path7za;
  execFileSync(sevenZip, ['x', archive, `-o${dest}`, '-y', '-bb0', '-bso0', '-bsp0']);
  fs.rmSync(archive, { force: true });
  // Only what playing needs: the player and its libraries (no installer scripts, docs or the console twin).
  for (const name of fs.readdirSync(dest)) {
    const keep = /^(mpv\.exe|.*\.dll)$/i.test(name);
    if (!keep) fs.rmSync(path.join(dest, name), { recursive: true, force: true });
  }
  if (!fs.existsSync(path.join(dest, 'mpv.exe'))) throw new Error('mpv.exe missing from the archive');
  fs.writeFileSync(stamp, MPV.sha256);
  fs.writeFileSync(path.join(dest, 'README.txt'),
    'mpv (https://mpv.io), free software under the GPLv2+ / LGPLv2.1+.\r\n' +
    `Windows build from https://github.com/shinchiro/mpv-winbuild-cmake (${path.basename(MPV.url)}).\r\n` +
    'Source code: https://github.com/mpv-player/mpv\r\n');
  console.log(`mpv ready in ${dest}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });

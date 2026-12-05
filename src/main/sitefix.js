'use strict';
// Fixing game links that point at folders a site has since moved.
//
// The game lists come from the Dpana Hub project and can lag behind the
// sites: its LoLROMs list dates from February 2026, and LoLROMs has since
// reorganised its folders (e.g. "SONY/PlayStation" became "Sony - PlayStation",
// GameCube's region folders were merged into one). Links into the old folders
// now get a "not found" web page. The file names themselves didn't change, so
// each rule moves a folder to where it lives now. Checked against the site on
// 2026-12-04.

// Applied in order, each to the result of the ones before: top-level moves
// first, then changes inside the (new) folders. [old folder, new folder]
const LOLROMS_MOVES = [
  // The arcade boards that sat inside console folders.
  ['SONY/PlayStation/System 573 (Arcade)/', 'Konami/System 573/'],
  ['SONY/PlayStation 2/System 246 (Arcade)/', 'Namco/System 246/'],
  ['Microsoft/XBOX/Chihiro (Arcade)/', 'SEGA/Chihiro/'],
  ['Nintendo/GameCube/Triforce (Arcade)/BIN CUE/', 'Nintendo/GameCube/Triforce/'],
  ['Nintendo/GameCube/Triforce (Arcade)/ISO/', 'Nintendo/GameCube/Triforce/ISO/'],
  // Renamed systems.
  ['SONY/PlayStation Portable (PSP)/', 'Sony - PlayStation Portable/'],
  ['SONY/PlayStation 2/', 'Sony - PlayStation 2/'],
  ['SONY/PlayStation/', 'Sony - PlayStation/'],
  ['Nintendo/64/GameCube/', 'Nintendo/GameCube/'],
  ['Nintendo/Super Nintendo Entertainment System/', 'Nintendo/Super Famicom/'],
  ['SEGA/Master System/', 'SEGA/Master System - Mark III/'],
  ['Arcade/FBNeo (1.0.0.03) [Merged]/roms/', 'Arcade/FBNeo/'],
  ['Arcade/M.A.M.E (285) [Merged]/', 'Arcade/MAME/'],
  ['Arcade/HBM.A.M.E (245.30) [Merged]/', 'Arcade/HBMAME/'],
  ['Atari/Jaguar/CD/', 'Atari/Jaguar CD/'],
  ['SEGA/Mega Drive - Genesis/CD/', 'SEGA/Mega Drive - Genesis/Mega CD/'],
  // Renamed folders inside a system.
  ['Sony - PlayStation/GameShark (Updates)/', 'Sony - PlayStation/Datel - Cheat Device Updates/'],
  ['Nintendo/Super Famicom/SA-1 (Speed Hacks)/FastROM/', 'Nintendo/Super Famicom/Speed Hacks/'],
  ['Nintendo/Super Famicom/SA-1 (Speed Hacks)/', 'Nintendo/Super Famicom/Speed Hacks/'],
  ['Nintendo/Super Famicom/SuperFX (3D)/', 'Nintendo/Super Famicom/Speed Hacks/'],
  ['Nintendo/Super Famicom/BS-X (Broadcast)/', 'Nintendo/Super Famicom/Satellaview/'],
  ['Nintendo/Super Famicom/MSU-1 (CD-Audio)/', 'Nintendo/Super Famicom/MSU-1/'],
  ['Nintendo/Super Famicom/Sufami Turbo (ST)/', 'Nintendo/Super Famicom/SuFami Turbo/'],
  ['Nintendo/Super Famicom/Hacks (Color)/', 'Nintendo/Super Famicom/Re-Colored/'],
  ['Nintendo/Game Boy Advance/Hacks (Color)/', 'Nintendo/Game Boy Advance/Re-Colored/'],
  ['Nintendo/Game Boy Advance/e-Reader (Cards)/', 'Nintendo/Game Boy Advance/e-Reader/'],
  ['Nintendo/Game Boy/Hacks (Color)/', 'Nintendo/Game Boy/Re-Colored/'],
  ['Nintendo/Nintendo Entertainment System/NES 2.0 (Updated Headers)/Aftermarket/', 'Nintendo/Nintendo Entertainment System/NES2.0/'],
  ['Nintendo/Nintendo Entertainment System/NES 2.0 (Updated Headers)/', 'Nintendo/Nintendo Entertainment System/NES2.0/'],
  ['Nintendo/Nintendo Entertainment System/Disk System (Famicom Add-On)/', 'Nintendo/Nintendo Entertainment System/Disk System/'],
  ['Nintendo/Nintendo Entertainment System/SBX-01 (Fukutake Publishing)/', 'Nintendo/Nintendo Entertainment System/StudyBox/'],
  // Sub-folders whose games now sit in the system's main folder.
  ...flatten('Nintendo/GameCube', ['USA', 'Europe', 'Japan', 'World', 'Demo']),
  ...flatten('Nintendo/Super Famicom', ['VC', 'Aftermarket', 'Enhancement Chip']),
  ...flatten('Nintendo/Game Boy Advance', ['VC', 'Aftermarket', 'BIOS', 'GameCube']),
  ...flatten('Nintendo/Game Boy', ['Aftermarket', 'BIOS']),
  ...flatten('Nintendo/Game Boy Color', ['BIOS']),
  ...flatten('Nintendo/Wii', ['USA', 'Europe', 'Japan', 'Misc Regions', 'Demo']),
  ...flatten('Atari/Lynx', ['bll', 'lnx', 'lyx']),
];

function flatten(parent, subs) {
  return subs.map((s) => [`${parent}/${s}/`, `${parent}/`]);
}

/** "SONY/PlayStation 2/x (USA).7z" -> "SONY/PlayStation%202/x%20%28USA%29.7z" */
function encodePath(p) {
  return p.split('/').map((s) => encodeURIComponent(s).replace(/[()'!*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
}

/** The link as it works today; unchanged unless it's in a folder a site has moved. */
function fixUrl(url) {
  if (typeof url !== 'string') return url;
  const m = /^https:\/\/(?:www\.)?lolroms\.com\/(.*)$/i.exec(url);
  if (!m) return url;
  // Compare decoded paths so it works whichever characters the list chose to encode.
  let path;
  try { path = decodeURIComponent(m[1]); } catch { return url; }
  let moved = false;
  for (const [from, to] of LOLROMS_MOVES) {
    if (path.startsWith(from)) { path = to + path.slice(from.length); moved = true; }
  }
  return moved ? `https://lolroms.com/${encodePath(path)}` : url;
}

module.exports = { fixUrl, encodePath };

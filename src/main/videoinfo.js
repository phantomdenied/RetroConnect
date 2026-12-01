'use strict';
// What a video is: its title worked out from the file name (and folders),
// then a short description and poster from Wikipedia, like the game panel.
//
//   "Movies/The Matrix (1999)/The.Matrix.1999.1080p.BluRay.x264.mkv" -> film "The Matrix", 1999
//   "Shows/Breaking Bad/Season 2/Breaking.Bad.S02E05.720p.mkv"          -> series "Breaking Bad", S2 E5

const { titleFits, getJson } = require('./describe');

const EXT = /\.[a-z0-9]{2,5}$/i;
// Release-name noise: everything from the first of these on is dropped.
const JUNK = /\b(2160p|1080p|720p|576p|480p|4k|uhd|hdr|hdr10|dv|blu-?ray|brrip|bdrip|bdremux|webrip|web-?dl|web|hdtv|hdrip|dvdrip|dvdscr|dvd|xvid|divx|x264|x265|h ?26[45]|hevc|avc|aac\d?|ac3|eac3|dts|ddp?|truehd|atmos|remux|proper|repack|extended|unrated|remastered|directors cut|imax|10bit|8bit|multi|subbed|dubbed|yify|yts|rarbg)\b/i;
const YEAR = /(?:^|[\s([])((?:19|20)\d{2})(?=$|[\s)\]])/g;
const EPISODE = /\bs(\d{1,2}) ?e(\d{1,3})\b|\b(\d{1,2})x(\d{2})\b/i;
const SEASON_DIR = /^(season|series|staffel|saison|temporada)\s*\d+$|^s\d{1,2}$|^specials$/i;
const GENERIC = /^(movie|film|video|main|feature|sample|trailer|title|track|clip)\s*\d*$/i;

/** "The.Matrix.1999.1080p" -> { title: "The Matrix", year: 1999 } */
function cleanPart(raw) {
  let s = String(raw || '').replace(EXT, '');
  // Dots or underscores used as spaces.
  if (!/\s/.test(s) || /[._]\S+[._]\S+[._]/.test(s)) s = s.replace(/[._]+/g, ' ');
  s = s.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  let year = null;
  // The last year in the name; one at the very start is usually the title ("2001 A Space Odyssey").
  const y = [...s.matchAll(YEAR)].filter((m) => m.index > 0 || s.length <= 6).pop();
  if (y) {
    year = Number(y[1]);
    s = s.slice(0, y.index);
  }
  const j = JUNK.exec(s);
  if (j && j.index > 0) s = s.slice(0, j.index);
  if (!s.trim() && year) { s = String(year); year = null; } // the film "2012"
  s = s.replace(/[([{-]+\s*$/, '').replace(/\(\s*\)/g, '').replace(/\s+-\s*$/, '').replace(/\s+/g, ' ').trim();
  return { title: s, year };
}

/**
 * Work out what a shared video is from its path inside the shared folder.
 * -> { kind: 'movie'|'episode', title, year, show, season, episode }
 */
function parseVideoName(rel) {
  const parts = String(rel || '').split(/[\\/]/).filter(Boolean);
  const file = parts.pop() || '';
  const dirs = parts.filter((d) => !SEASON_DIR.test(d.trim()));
  const base = file.replace(EXT, '');
  const ep = EPISODE.exec(base.replace(/[._]+/g, ' '));
  if (ep) {
    const season = Number(ep[1] || ep[3]);
    const episode = Number(ep[2] || ep[4]);
    const before = base.replace(/[._]+/g, ' ').slice(0, ep.index);
    let show = cleanPart(before);
    if (!show.title && dirs.length) show = cleanPart(dirs[dirs.length - 1]);
    return { kind: 'episode', title: show.title, show: show.title, year: show.year, season, episode };
  }
  let me = cleanPart(file);
  let parent = dirs.length ? cleanPart(dirs[dirs.length - 1]) : null;
  if (parent && GENERIC.test(parent.title)) {
    if (parent.year && !me.year) me = { ...me, year: parent.year }; // "Movie (1994)/Dolby movie.mp4"
    parent = null;
  }
  // "Title (1999)/movie.mkv" or a file without the year in a "Title (1999)" folder.
  if (parent && parent.year && (!me.title || GENERIC.test(me.title) || !me.year)) {
    if (!me.title || GENERIC.test(me.title) || titleFits(parent.title, me.title) || !me.year) me = { title: parent.title, year: parent.year };
  } else if ((!me.title || GENERIC.test(me.title)) && parent && parent.title) {
    me = parent;
  }
  return { kind: 'movie', title: me.title, year: me.year };
}

const page = (t) => encodeURIComponent(String(t).replace(/ /g, '_'));

async function summary(fetchImpl, title) {
  try {
    return await getJson(fetchImpl, `https://en.wikipedia.org/api/rest_v1/page/summary/${page(title)}`);
  } catch (err) {
    if (/HTTP 404/.test(err.message)) return null; // no such page: fine
    throw err;
  }
}

async function search(fetchImpl, q) {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=5&format=json&srsearch=${encodeURIComponent(q)}`;
  const found = await getJson(fetchImpl, url);
  return ((found.query || {}).search || []).map((s) => s.title);
}

const FILM = /\b(film|movie|documentary|animated feature)\b/i;
const SERIES = /\b(television|tv series|tv programme|tv program|web series|sitcom|anime|miniseries|series)\b/i;

/** Does this page look like the film/series we mean? */
function fits(sum, { kind, title, year }) {
  if (!sum || sum.type === 'disambiguation' || !sum.extract) return false;
  if (!titleFits(sum.title, title)) return false;
  const desc = String(sum.description || '');
  const about = `${desc} ${sum.title}`;
  if (kind === 'episode' ? !SERIES.test(about) : !FILM.test(about)) return false;
  if (kind !== 'episode' && /\b(franchise|film series|soundtrack|novel|character)\b/i.test(desc)) return false;
  if (year && kind !== 'episode') {
    const years = `${desc} ${sum.title} ${String(sum.extract).slice(0, 300)}`;
    if (![year, year - 1, year + 1].some((y) => years.includes(String(y)))) return false;
  }
  return true;
}

/** Find the Wikipedia page for a parsed video name. null if nothing fits. */
async function lookupVideo(info, { fetchImpl = globalThis.fetch } = {}) {
  let title = info.kind === 'episode' ? info.show : info.title;
  if (!title || title.length < 2) return null;
  // "The Office (US)": which country's show, as Wikipedia names them.
  const region = /\s*\((US|UK|AU|CA|NZ)\)$/i.exec(title);
  const country = region ? { US: 'American', UK: 'British', AU: 'Australian', CA: 'Canadian', NZ: 'New Zealand' }[region[1].toUpperCase()] : null;
  if (region) title = title.slice(0, region.index);
  const want = { kind: info.kind, title, year: info.year };
  const direct = info.kind === 'episode'
    ? [...(country ? [`${title} (${country} TV series)`] : []), `${title} (TV series)`, `${title} (American TV series)`, `${title} (British TV series)`, title]
    : [...(info.year ? [`${title} (${info.year} film)`] : []), `${title} (film)`, title];
  for (const t of direct) {
    const sum = await summary(fetchImpl, t);
    if (fits(sum, want)) return result(sum);
  }
  const q = info.kind === 'episode' ? `${title} TV series` : `${title} ${info.year || ''} film`;
  for (const t of (await search(fetchImpl, q)).filter((x) => titleFits(x, title)).slice(0, 3)) {
    const sum = await summary(fetchImpl, t);
    if (fits(sum, want)) return result(sum);
  }
  return null;
}

function result(sum) {
  const thumb = sum.thumbnail && typeof sum.thumbnail.source === 'string' && /^https:\/\/upload\.wikimedia\.org\//.test(sum.thumbnail.source)
    ? sum.thumbnail.source : null;
  return {
    title: sum.title,
    description: sum.description || '',
    text: sum.extract,
    url: ((sum.content_urls || {}).desktop || {}).page || `https://en.wikipedia.org/wiki/${page(sum.title)}`,
    poster: thumb,
  };
}

/** Cache key for a parsed name. */
function videoKey(info) {
  const n = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return info.kind === 'episode' ? `tv|${n(info.show)}` : `film|${n(info.title)}|${info.year || ''}`;
}

module.exports = { parseVideoName, lookupVideo, videoKey, cleanPart };

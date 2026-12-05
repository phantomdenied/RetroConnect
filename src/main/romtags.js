'use strict';
// Reading the tags in ROM file names, for the "Get games" filters.
//
// ROM sets name files in a few standard ways:
//   No-Intro / Redump: "Super Mario World (USA) (Rev 1).zip", "Game (Europe) (En,Fr,De) (Beta).zip"
//   TOSEC:             "Game v1.1 (1990)(Publisher)(US)(en)[b][h].zip"
//   GoodTools:         "Game (U) [!].zip", "Game (J) [T+Eng].zip"
// From those we work out the region(s), language(s), whether it's a finished
// release, a fixed-up dump or a hack, and a key that's the same for every
// version of one game (so "one per game" can keep just the best one).
// MAME-style short names ("sf2.zip") carry none of this and get no tags.

const REGIONS = ['usa', 'europe', 'japan', 'world', 'asia', 'korea', 'brazil', 'australia'];

const REGION_WORDS = new Map(Object.entries({
  usa: 'usa', 'united states': 'usa', america: 'usa', canada: 'usa', 'north america': 'usa', u: 'usa',
  europe: 'europe', uk: 'europe', 'united kingdom': 'europe', germany: 'europe', france: 'europe', spain: 'europe',
  italy: 'europe', netherlands: 'europe', sweden: 'europe', scandinavia: 'europe', norway: 'europe', denmark: 'europe',
  finland: 'europe', portugal: 'europe', poland: 'europe', russia: 'europe', greece: 'europe', austria: 'europe',
  switzerland: 'europe', belgium: 'europe', ireland: 'europe', e: 'europe', pal: 'europe',
  japan: 'japan', j: 'japan',
  world: 'world', w: 'world',
  asia: 'asia', china: 'asia', taiwan: 'asia', 'hong kong': 'asia', singapore: 'asia', india: 'asia',
  korea: 'korea', k: 'korea',
  brazil: 'brazil', b: 'brazil',
  australia: 'australia', 'new zealand': 'australia', a: 'australia',
}));

// TOSEC country codes (always upper case; lower case two letters are languages).
const COUNTRY_CODES = new Map(Object.entries({
  US: 'usa', CA: 'usa', EU: 'europe', GB: 'europe', DE: 'europe', FR: 'europe', ES: 'europe', IT: 'europe', NL: 'europe',
  SE: 'europe', NO: 'europe', DK: 'europe', FI: 'europe', PT: 'europe', PL: 'europe', RU: 'europe', GR: 'europe',
  AT: 'europe', CH: 'europe', BE: 'europe', IE: 'europe', CZ: 'europe', HU: 'europe', JP: 'japan', KR: 'korea',
  CN: 'asia', TW: 'asia', HK: 'asia', AS: 'asia', BR: 'brazil', AU: 'australia', NZ: 'australia',
}));

const LANGS = ['en', 'ja', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'sv', 'no', 'da', 'fi', 'pl', 'ru', 'zh', 'ko'];
const LANG_SET = new Set(LANGS);

// Single-letter GoodTools region codes only count on their own: "(U)", "(J)", "(E)".
const SHORT_REGION = new Set(['u', 'e', 'j', 'w', 'k', 'b', 'a']);

const FLAG = {
  PRERELEASE: 1, // beta, prototype, demo, sample...
  BAD: 2, // bad / over dump, hack, crack, trainer, pirate copy
  TRANSLATION: 4, // fan translation
  BIOS: 8, // a system BIOS, not a game
  ALT: 16, // an alternative dump of the same release
};

const PRERELEASE_RE = /\b(beta|proto|prototype|demo|demo-[a-z]+|sample|sampler|previews?|pre-production|alpha|kiosk|debug|trial|taikenban)\b/i;
const BAD_PAREN_RE = /^(hack|pirate|bad dump|overdump|cracked|trained)\b/i;
// Fan hacks named anywhere in a tag: "[Color hack by marc_max v2.1]", "(SA-1 Hack)".
const HACK_RE = /\bhack(ed)?\b/i;
// TOSEC / GoodTools [flags]: [b] bad, [h] hack, [t] trainer, [cr] crack, [f] fix, [o] overdump, [p] pirate, [m] modified.
const BAD_BRACKET_RE = /^(b|h|t|cr|f|o|p|m)(\d+[a-z]?|\s.*|\+.*|[a-z]{1,2})?$/i;
const TRANSLATION_RE = /^t[+-]\s?[a-z]{2,}/i;
const DISC_RE = /^((disc|disk|cd|side|tape|part)\s*[0-9a-z]+.*)$/i;

/** Every "(...)" and "[...]" group in a name, in order: [{ text, square }]. */
function groupsOf(stem) {
  const out = [];
  const re = /\(([^()]*)\)|\[([^[\]]*)\]/g;
  let m;
  while ((m = re.exec(stem))) out.push(m[1] != null ? { text: m[1].trim(), square: false } : { text: m[2].trim(), square: true });
  return out;
}

/** "Rev 2" -> 2, "Rev A" -> 1, "v1.1" -> 1.1 (higher is newer). */
function revisionOf(text) {
  let m = /^rev\s*([0-9]+|[a-z])\b/i.exec(text);
  if (m) return /^\d+$/.test(m[1]) ? Number(m[1]) : m[1].toLowerCase().charCodeAt(0) - 96;
  m = /^v\s?(\d+(?:\.\d+)?)/i.exec(text);
  if (m) return Number(m[1]);
  return 0;
}

/**
 * What a ROM file name says about itself.
 * { key, regions: [...], langs: [...], flags, rev, verified }
 */
function parseName(fileName) {
  const stem = String(fileName).replace(/\.[a-z0-9]{1,5}$/i, '');
  const regions = new Set();
  const langs = new Set();
  let flags = 0;
  let rev = 0;
  let verified = false;
  const disc = [];

  for (const g of groupsOf(stem)) {
    const t = g.text;
    if (!t) continue;
    if (g.square) {
      if (/^!$/.test(t)) { verified = true; continue; }
      if (/^bios$/i.test(t)) { flags |= FLAG.BIOS; continue; }
      if (TRANSLATION_RE.test(t)) {
        flags |= FLAG.TRANSLATION;
        if (/^t[+-]\s?(eng|en)(?![a-z])/i.test(t)) langs.add('en');
        continue;
      }
      if (/^a\d*$/i.test(t)) { flags |= FLAG.ALT; continue; }
      if (BAD_BRACKET_RE.test(t) || BAD_PAREN_RE.test(t) || HACK_RE.test(t)) { flags |= FLAG.BAD; continue; }
      if (PRERELEASE_RE.test(t)) { flags |= FLAG.PRERELEASE; continue; }
      continue;
    }
    if (DISC_RE.test(t)) { disc.push(t.toLowerCase().replace(/\s+/g, ' ')); continue; }
    if (PRERELEASE_RE.test(t)) { flags |= FLAG.PRERELEASE; continue; }
    if (BAD_PAREN_RE.test(t) || HACK_RE.test(t)) { flags |= FLAG.BAD; continue; }
    if (/^(rev\s*([0-9]+|[a-z])\b|v\s?\d)/i.test(t)) { rev = Math.max(rev, revisionOf(t)); continue; }
    // A list of regions and/or languages: "USA, Europe", "En,Fr,De", "US", "en-de", "EU-US".
    const parts = t.split(/\s*[,+]\s*|-(?=[A-Za-z]{2}\b)/).map((p) => p.trim()).filter(Boolean);
    const found = { regions: [], langs: [] };
    let all = parts.length > 0;
    for (const p of parts) {
      const lower = p.toLowerCase();
      if (/^[A-Z]{2}$/.test(p) && COUNTRY_CODES.has(p)) { found.regions.push(COUNTRY_CODES.get(p)); continue; }
      if (/^[A-Za-z][a-z]$/.test(p) && LANG_SET.has(lower)) { found.langs.push(lower); continue; }
      if (lower.length === 1 ? SHORT_REGION.has(lower) && parts.length === 1 : REGION_WORDS.has(lower)) { found.regions.push(REGION_WORDS.get(lower)); continue; }
      all = false;
      break;
    }
    if (all) { for (const r of found.regions) regions.add(r); for (const l of found.langs) langs.add(l); }
  }

  // TOSEC puts a version before the first bracket: "Game v1.1 (1990)".
  const head = stem.replace(/\s*[([].*$/, '');
  const tv = /\s(?:v|rev\s*)(\d+(?:\.\d+)?)[a-z0-9.]*$/i.exec(head);
  if (tv) rev = Math.max(rev, Number(tv[1]) || 0);
  if (/^\[bios\]/i.test(stem)) flags |= FLAG.BIOS;

  // No language tag: No-Intro leaves it out when it's the region's usual one.
  if (!langs.size) {
    if (regions.has('usa') || regions.has('world') || regions.has('australia') || regions.has('europe')) langs.add('en');
    if (regions.has('japan')) langs.add('ja');
    if (regions.has('korea')) langs.add('ko');
    if (regions.has('brazil')) langs.add('pt');
  }

  return { key: titleKey(stem, disc), regions: [...regions], langs: [...langs], flags, rev, verified };
}

/** The same for every version of a game: title without tags or version, plus disc/side. */
function titleKey(stem, disc = []) {
  let t = stem.replace(/\([^()]*\)|\[[^[\]]*\]/g, ' ');
  t = t.replace(/\s(?:v|rev\s*)\d+(?:\.\d+)?[a-z0-9.]*\s*$/i, ' ');
  t = t.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
  t = t.replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  return disc.length ? `${t} ! ${disc.join(' ')}` : t; // '!' sorts discs right after the title
}

/** ",usa,europe," style text, so SQL can match one value with LIKE '%,usa,%'. */
function listText(values) {
  return values.length ? `,${values.join(',')},` : '';
}

/** How good a version is (lower is better), before region preference is added. */
function baseRank(info, collection = '') {
  let r = 0;
  if (info.flags & FLAG.BAD) r += 1000;
  if (info.flags & FLAG.PRERELEASE) r += 500;
  if (info.flags & FLAG.BIOS) r += 500;
  if (info.flags & FLAG.TRANSLATION) r += 200;
  if (info.flags & FLAG.ALT) r += 10;
  if (!/^(no-intro|redump)$/i.test(collection)) r += /^retroachievements$/i.test(collection) ? 5 : /^tosec/i.test(collection) ? 15 : 20;
  if (info.verified) r -= 5;
  r -= Math.min(40, Math.round(info.rev * 2));
  return r;
}

/** Order regions are tried in when picking one version, the chosen one first. */
function regionOrder(preferred) {
  const base = ['usa', 'world', 'europe', 'australia', 'japan', 'asia', 'korea', 'brazil'];
  return preferred && REGIONS.includes(preferred) ? [preferred, 'world', ...base.filter((r) => r !== preferred && r !== 'world')] : base;
}

module.exports = { parseName, titleKey, listText, baseRank, regionOrder, REGIONS, LANGS, FLAG };

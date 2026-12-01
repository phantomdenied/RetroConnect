'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseVideoName, lookupVideo, videoKey } = require('../src/main/videoinfo');

test('works out films and episodes from file and folder names', () => {
  const cases = [
    ['Movies/The Matrix (1999)/The.Matrix.1999.1080p.BluRay.x264.mkv', { kind: 'movie', title: 'The Matrix', year: 1999 }],
    ['Jurassic Park (1993)/movie.mkv', { kind: 'movie', title: 'Jurassic Park', year: 1993 }],
    ['Double Dragon (1994) [1080p].mkv', { kind: 'movie', title: 'Double Dragon', year: 1994 }],
    ['2001 A Space Odyssey (1968).mkv', { kind: 'movie', title: '2001 A Space Odyssey', year: 1968 }],
    ['Heat 1995 2160p UHD.mkv', { kind: 'movie', title: 'Heat', year: 1995 }],
    ['2012.mkv', { kind: 'movie', title: '2012', year: null }],
    ['Lessons/Combo tutorial.mp4', { kind: 'movie', title: 'Combo tutorial', year: null }],
    ['Movie (1994)/Dolby movie.mp4', { kind: 'movie', title: 'Dolby movie', year: 1994 }],
  ];
  for (const [name, want] of cases) assert.deepEqual(parseVideoName(name), want, name);
  assert.deepEqual(parseVideoName('Shows/Breaking Bad/Season 2/Breaking.Bad.S02E05.720p.mkv'),
    { kind: 'episode', title: 'Breaking Bad', show: 'Breaking Bad', year: null, season: 2, episode: 5 });
  const ep = parseVideoName('Shows/Firefly/Season 1/S01E03.mkv');
  assert.equal(ep.show, 'Firefly');
  assert.equal(ep.episode, 3);
  assert.equal(parseVideoName('The Office (US) - 2x01 - The Dundies.mkv').show, 'The Office (US)');
  assert.notEqual(videoKey(parseVideoName('Heat (1995).mkv')), videoKey(parseVideoName('Heat (1986).mkv')));
});

/** Wikipedia stand-in: summaries by page title, search results by query. */
function fakeWiki(pages, searches = {}) {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const sum = /page\/summary\/(.+)$/.exec(url);
    if (sum) {
      const t = decodeURIComponent(sum[1]).replace(/_/g, ' ');
      if (!pages[t]) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, json: async () => ({ title: t, extract: `${t} is a thing.`, ...pages[t] }) };
    }
    const q = decodeURIComponent(/srsearch=(.+)$/.exec(url)[1]);
    return { ok: true, json: async () => ({ query: { search: (searches[q] || []).map((title) => ({ title })) } }) };
  };
  return { fetchImpl, asked };
}

test('finds the film page for the right year, with its poster', async () => {
  const w = fakeWiki({
    Heat: { type: 'disambiguation' },
    'Heat (1995 film)': { description: '1995 film by Michael Mann', thumbnail: { source: 'https://upload.wikimedia.org/heat.jpg' } },
    'Heat (1986 film)': { description: '1986 film by Dick Richards' },
  });
  const r = await lookupVideo(parseVideoName('Heat.1995.1080p.mkv'), { fetchImpl: w.fetchImpl });
  assert.equal(r.title, 'Heat (1995 film)');
  assert.equal(r.poster, 'https://upload.wikimedia.org/heat.jpg');
  assert.match(r.url, /wikipedia\.org\/wiki\/Heat_\(1995_film\)/);
});

test("doesn't take a page that isn't a film or is the wrong year", async () => {
  const w = fakeWiki({
    Intro: { description: 'Musical term' },
    'Alien (film)': { description: '1979 film by Ridley Scott', thumbnail: { source: 'https://evil.example/x.jpg' } },
  });
  assert.equal(await lookupVideo(parseVideoName('Lessons/Intro.mp4'), { fetchImpl: w.fetchImpl }), null);
  assert.equal(await lookupVideo(parseVideoName('Alien (2031).mkv'), { fetchImpl: w.fetchImpl }), null);
  const r = await lookupVideo(parseVideoName('Alien.mp4'), { fetchImpl: w.fetchImpl });
  assert.equal(r.title, 'Alien (film)');
  assert.equal(r.poster, null); // only Wikimedia images
});

test('finds TV series for episodes, by country when the name says', async () => {
  const w = fakeWiki({
    'The Office (American TV series)': { description: 'American mockumentary sitcom (2005–2013)' },
    'The Office': { type: 'disambiguation' },
  });
  const r = await lookupVideo(parseVideoName('The Office (US) - 2x01 - The Dundies.mkv'), { fetchImpl: w.fetchImpl });
  assert.equal(r.title, 'The Office (American TV series)');
});

test('network trouble is an error (not cached as "nothing found")', async () => {
  const fetchImpl = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(lookupVideo(parseVideoName('Heat (1995).mkv'), { fetchImpl }), /HTTP 503/);
});

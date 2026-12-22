'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Controller } = require('../src/main/controller');
const { VylaManager } = require('../src/main/vyla');
const config = require('../src/main/config');
const { cleanWatch } = require('../src/main/videos');
const read = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8');

// Exercise the real IPC handlers and renderer with local substitutes for Electron.
function ipc(extra) {
  const source = read('main/main.js');
  const handlers = {};
  vm.runInNewContext(source.slice(source.indexOf('function wireIpc()'), source.indexOf('function wireController()')) + 'wireIpc();',
    { ...extra, handle: (key, fn) => { handlers[key] = fn; } });
  return handlers;
}

function ui(rc = {}) {
  const buttons = [], notices = [], results = [];
  function element(tag, attrs, ...children) {
    if (tag === 'button') buttons.push({ label: children[0], click: attrs.onclick });
    return { append() {}, appendChild() {}, addEventListener() {}, remove() {},
      insertBefore(item) { results.push(item); } };
  }
  const context = vm.createContext({ rc, crypto: require('node:crypto'), buttons, notices, results, element,
    document: { body: { appendChild() {}, classList: { toggle() {} } }, getElementById() {}, createElement: element } });
  const run = src => vm.runInContext(src, context);
  run(read('renderer/app.js').replace(/boot\(\);\s*$/, ''));
  run(`h = element; toast = (...args) => notices.push(args); addLog = () => {};
    makeSourceRow = (s, title) => [s, title]; render = applyTheme = renderBanner = renderDrawer = () => {};
    S = { config: {}, buddy: {}, retroarch: {} };`);
  return { run, buttons, notices, results, context };
}

test('player invite publishes the registered stream and rejects expired IDs', async () => {
  const id = 'a'.repeat(24), url = 'https://example.invalid/movie';
  const host = Object.assign(Object.create(Controller.prototype), {
    cfg: { nickname: 'host' }, server: {}, emitState() {}, log() {}, startWatchPoll() {}, buddyName() { return 'guest'; }
  });
  const handlers = ipc({ controller: host, streamUrls: new Map([[id, { url }]]) });
  await handlers['watch:start']('stream', id, 'Sample');
  const invite = cleanWatch(host.watchPublic());
  assert.equal(invite.video.streamUrl, url);
  assert.throws(() => handlers['watch:start']('stream', 'b'.repeat(24), 'Expired'), /again/);
  await handlers['watch:start']('buddy', id, 'Local video');
  assert.equal(host.watchPublic().video.on, 'peer');
});

test('late source and completion events cannot affect the next picker', async () => {
  const events = {}, searches = [];
  const handlers = ipc({ send: (k, v) => events[k]?.(v), vyla: {
    streamSearch: (id, season, episode, send) => new Promise(done => searches.push({ send, done }))
  } });
  const listen = k => fn => { events[k] = fn; return () => { delete events[k]; }; };
  const { run, buttons, results } = ui({ onVylaStream: listen('vylaStream'), onVylaStreamsDone: listen('vylaStreamsDone'),
    vylaStreams: async (...args) => handlers['vyla:streams'](...args) });
  run("openSourcePicker(1, 'First')");
  buttons.find(b => b.label === 'Close').click();
  run("openSourcePicker(2, 'Second')");
  searches[0].send('late');
  searches[0].done();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(results.length, 0);
  searches[1].send('correct');
  assert.deepEqual(structuredClone(results), [['correct', 'Second']]);
  searches[1].done();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.vylaStream, undefined);
});

test('open settings preserve new invite and Discord values alongside local edits', () => {
  const { run } = ui();
  run(`S.config = { sharedSecret: 'old', discordUrl: 'old', peerAddress: 'old' };
    draft = { ...S.config, nickname: 'unsaved' }; loadLibrary = async () => {};
    receiveState({ buddy: {}, config: { sharedSecret: 'new', discordUrl: 'new', peerAddress: 'new' } });`);
  assert.deepEqual(JSON.parse(run('JSON.stringify(draft)')), {
    nickname: 'unsaved', sharedSecret: 'new', discordUrl: 'new', peerAddress: 'new'
  });
});

test('startup counts actual installed cores, including those outside setup presets', async () => {
  const configState = config.defaults();
  const installedCores = [...new Set(Object.values(configState.coreMap))];
  const { run } = ui({ retroarchLatest: async () => {}, state: async () => ({ config: configState, retroarch: {} }),
    raSetupInfo: async () => ({ systems: [], installedCores }) });
  run('let popups = []; showUpdatePopup = items => popups.push(items)');
  await run('checkForUpdatesOnStartup()');
  assert.equal(run('popups.length'), 0);
  installedCores.pop();
  await run('checkForUpdatesOnStartup()');
  assert.match(run('popups[0][0].label'), /^1 missing core$/);
  installedCores.length = 0;
  await run('checkForUpdatesOnStartup()');
  assert.equal(run('popups.length'), 1);
});

test('a same-count replacement refreshes the friend view once, unchanged polls do not', async () => {
  let sha = 'first', paints = 0;
  const { run, context } = ui({ library: async () => ({ rows: [sha] }) });
  context.paint = () => paints++;
  run("view = 'friend'; renderFriend = paint");
  const c = Object.assign(Object.create(Controller.prototype), {
    cfg: { peerAddress: 'local', sharedSecret: 'sample' }, buddy: {}, rtt: [], libraryRevision: 0,
    lagInfo: () => ({}), noteIncoming() {}, client: () => ({ status: async () => ({}),
      manifest: async () => ({ roms: [{ path: 'same', sha256: sha }] }) }),
    emitState() { context.next = { config: {}, buddy: this.buddy }; run('receiveState(next)'); }
  });
  for (sha of ['first', 'second', 'second']) {
    c.buddyManifestAt = 0;
    await c.pollBuddy();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(paints, 2);
  assert.equal(run('lib.rows[0]'), 'second');
});

test('clearing the TMDB setting clears both live clients', async () => {
  const vyla = new VylaManager(__dirname);
  vyla.sdk = {};
  vyla.setKey('sample');
  const controller = { cfg: { tmdbApiKey: 'sample' }, async saveSettings(next) { this.cfg = next; } };
  await ipc({ controller, vyla })['settings:save']({ tmdbApiKey: '' });
  assert.equal(vyla.status().hasTmdb, false);
  assert.equal(vyla.sdk.tmdbApiKey, null);
  await assert.rejects(vyla.trending(), /not configured/);
});

test('download link waits for browser handoff and surfaces failure', async () => {
  let fail = false;
  const { run, notices } = ui({ openUrl: async () => { if (fail) throw Error('Browser unavailable'); } });
  const open = () => run("vylaDownloadSource({ url: 'https://example.invalid' })");
  const pending = open();
  assert.equal(notices.length, 0);
  await pending;
  assert.match(notices[0][0], /browser/);
  fail = true;
  await open();
  assert.deepEqual([...notices[1]], ['Browser unavailable', 'error']);
});

test('startup and Settings use the release page for portable and the updater for installed copies', async () => {
  for (const installed of [false, true]) {
    const actions = [];
    const { run, buttons, context } = ui({ openUrl: url => actions.push(url), downloadUpdate: () => actions.push('installer') });
    context.installed = installed;
    run(`S.selfUpdate = installed; S.update = { asset: {}, pageUrl: 'release', url: 'exe' };
      updateButton(S.update, 'btn'); showUpdatePopup([{ type: 'app', label: 'Update' }]);`);
    for (const button of buttons.filter(b => b.label === 'Download update')) await button.click();
    assert.deepEqual(actions, Array(2).fill(installed ? 'installer' : 'release'));
  }
});


test('all eight themes persist with local styles, artwork and reduced-motion support', () => {
  const { run } = ui();
  const entries = JSON.parse(run('JSON.stringify(THEMES)'));
  assert.equal(entries.length, 8);
  assert.equal(new Set(entries.map(([id]) => id)).size, entries.length);
  assert.equal(config.defaults().theme, 'pixel');
  const common = read('renderer/cinema.css');
  assert.match(common, /prefers-reduced-motion/);
  assert.match(common, /body\.no-fx/);
  for (const [id] of entries) {
    assert.equal(config.normalize({ theme: id }).theme, id);
    const css = read('renderer/theme-' + id + '.css');
    if (['pixel', 'space', 'synthwave'].includes(id)) continue;
    assert.ok(css.includes('url("' + id + '.svg")'));
    assert.ok(css.includes('@import url("cinema.css")'));
    for (const [, file] of css.matchAll(/url\("([^"]+\.svg)"\)/g)) {
      assert.match(read('renderer/' + file), /^<svg/);
    }
    const art = read('renderer/' + id + '.svg');
    assert.match(art, /^<svg/);
    assert.doesNotMatch(art, /<script|href="https?:/);
  }
});

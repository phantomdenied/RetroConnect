'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkForUpdate, compareAppVersions, channelFor } = require('../src/main/updater');
const { Controller } = require('../src/main/controller');

function release(version) {
  const tag = 'v' + version;
  return {
    tag_name: tag, prerelease: version.includes('-beta.'), draft: false,
    published_at: '2026-01-01', html_url: 'https://example.org/releases/' + tag,
    assets: [{ name: 'RetroConnect-Setup.exe', browser_download_url: 'https://example.org/' + tag + '/Setup.exe',
      digest: 'sha256:' + '1'.repeat(64), size: 230 }],
  };
}
const stable = release('0.9.12'), beta = release('0.9.13-beta.1');
const response = data => ({ ok: true, text: async () => JSON.stringify(data) });
const check = (currentVersion, channel, data) => checkForUpdate({
  currentVersion, githubRepo: 'owner/app', channel,
  fetchImpl: async url => {
    assert.ok(url.endsWith(Array.isArray(data) ? '/releases?per_page=100' : '/releases/latest'));
    return response(data);
  },
});

test('existing stable installs see the bridge and never receive beta builds by default', async () => {
  const update = await check('0.9.11', undefined, stable);
  assert.equal(update.available, true);
  assert.equal(update.target, 'stable');
  assert.equal(channelFor('0.9.12'), 'stable');
  await assert.rejects(check('0.9.12', undefined, beta), /stable/i);
  await assert.rejects(check('0.9.12', undefined, { ...beta, prerelease: false }), /stable/i);
  assert.equal((await check('0.9.14', 'stable', stable)).available, false);
});

test('opt-in skips drafts, non-beta tags, missing installers and mismatched release flags', async () => {
  const u = await check('0.9.12', 'beta', [
    stable, beta, { ...release('0.9.20'), draft: true }, { ...release('0.9.21-beta.1'), assets: [] },
    { ...release('0.9.22-beta.1'), prerelease: false }, release('0.9.23-rc.1'),
  ]);
  assert.equal(u.available, true);
  assert.equal(u.latest, '0.9.13-beta.1');
  assert.equal(u.asset.sha256, '1'.repeat(64));
  assert.equal(u.pageUrl, beta.html_url);
  assert.equal((await check('0.9.12', 'beta', [stable])).available, false);
});

test('beta follows numeric prerelease order, then a stable promotion', async () => {
  assert.ok(compareAppVersions('0.9.13-beta.10', '0.9.13-beta.2') > 0);
  const ten = release('0.9.13-beta.10');
  assert.equal((await check('0.9.13-beta.1', undefined, [ten, stable, beta])).latest, '0.9.13-beta.10');
  assert.equal((await check('0.9.13-beta.10', undefined, [ten, release('0.9.13')])).target, 'stable');
});

test('a lower stable version is offered only when leaving a beta explicitly', async () => {
  const version = '0.9.13-beta.1';
  assert.equal((await check(version, undefined, [beta, stable])).available, false);
  assert.equal((await check(version, undefined, [stable])).available, false);
  const result = await check(version, 'stable', stable);
  assert.equal(result.available, true);
  assert.equal(result.rollback, true);
  assert.equal(result.asset.url, stable.assets[0].browser_download_url);
  assert.equal((await check(version, 'stable', release('0.9.13'))).rollback, false);
});

test('cancel ignores late beta results and drops an installer from the other channel', async () => {
  let finish;
  const c = Object.assign(Object.create(Controller.prototype), {
    version: '0.9.12', updateChannel: 'stable', checkSequence: 0, cfg: {}, githubRepo: 'owner/app',
    emitState() {}, log() {}, fetchImpl: url => url.endsWith('/latest') ? response(stable) :
      new Promise(resolve => { finish = () => resolve(response([beta])); }),
  });
  const pending = c.checkForUpdates('beta');
  await c.checkForUpdates('stable');
  finish();
  await pending;
  assert.equal(c.update.latest, '0.9.12');
  assert.equal(c.update.available, false);
  c.update.downloaded = 'old.exe';
  c.fetchImpl = async () => response([beta]);
  await c.checkForUpdates('beta');
  assert.equal(c.update.downloaded, undefined);
  c.cfg.updateFeedUrl = 'https://example.org/updates.json';
  await assert.rejects(c.checkForUpdates('beta'), /custom update link/);
});

test('channel buttons stay usable during background work and lock only for an installer', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  const requests = [];
  const state = { config: {}, update: { checking: true } };
  const ctx = vm.createContext({ state, rc: { checkForUpdates: async channel => requests.push(channel) },
    element: (tag, attrs, ...kids) => ({ tag, attrs, kids }) });
  vm.runInContext(src.replace(/boot\(\);\s*$/, ''), ctx);
  vm.runInContext('S = state; h = element;', ctx);
  const button = () => vm.runInContext('channelControls()', ctx).kids[0].kids[1];
  for (const channel of ['stable', 'beta']) {
    state.version = channel === 'stable' ? '0.9.13' : '0.9.14-beta.1';
    state.updateChannel = channel;
    for (const busy of [null, 'Updating cores']) {
      state.busy = busy;
      assert.equal(button().attrs.disabled, false);
      await button().attrs.onclick();
      assert.equal(requests.at(-1), channel === 'stable' ? 'beta' : 'stable');
    }
    state.busy = 'Downloading update';
    assert.equal(button().attrs.disabled, true);
    state.busy = null;
    state.updateChannel = channel === 'stable' ? 'beta' : 'stable';
    assert.equal(button().kids[0], 'Cancel switch');
    assert.equal(button().attrs.disabled, false);
  }
});

test('release checks have a deadline and report a retryable timeout', async () => {
  await assert.rejects(checkForUpdate({ githubRepo: 'owner/app', currentVersion: '0.9.13',
    fetchImpl: async (_url, { signal }) => {
      assert.ok(signal instanceof AbortSignal);
      throw new DOMException('timeout', 'TimeoutError');
    } }), /timed out/);
});

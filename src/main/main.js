'use strict';
// Electron entry point: window, IPC wiring, notifications.

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Notification, protocol, nativeImage } = require('electron');
const fs = require('fs');

// rcthumb://cover/<rom sha> serves cached box art to the window.
// rcvideo://me/<id> and rcvideo://buddy/<id> stream shared videos (with seeking) to the player.
protocol.registerSchemesAsPrivileged([
  { scheme: 'rcthumb', privileges: { standard: true, secure: true } },
  { scheme: 'rcvideo', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
]);
const path = require('path');
const { Controller } = require('./controller');
const config = require('./config');
const { PlayerWindow, tmpDirFor } = require('./player-window');
const { SiteBrowser } = require('./site-browser');
const { DiscordPresence } = require('./discord-presence');
const { VylaManager } = require('./vyla');

let win = null;
let controller = null;
let player = null; // the mpv video player, drawn inside the window
let siteBrowser = null; // the Get games site window, made when first needed
let presence = null; // Discord "Playing ..." status
let vyla = null;
const streamUrls = new Map();
let logFile = null;

/** Append to <data>/logs/main.log (kept under ~1 MB) so problems can be looked into afterwards. */
function fileLog(message) {
  if (!logFile) return;
  try {
    const st = fs.statSync(logFile, { throwIfNoEntry: false });
    if (st && st.size > 1024 * 1024) fs.renameSync(logFile, `${logFile}.old`);
    fs.appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } catch { /* logging must never break the app */ }
}

/** Short, non-reversible tag for a secret, so logs can tell two keys apart without containing them. */
function fingerprint(secret) {
  return secret ? require('crypto').createHash('sha256').update(String(secret)).digest('hex').slice(0, 8) : '(none)';
}

function registerStream(url, title, headers) {
  const id = require('crypto').createHash('sha256').update(url).digest('hex').slice(0, 24);
  streamUrls.set(id, { url, type: 'video/mp4', title: title || '', headers: headers || {} });
  return id;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 860,
    minHeight: 600,
    backgroundColor: '#12101c',
    title: 'RetroConnect',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Links open in the real browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('closed', () => {
    win = null;
    if (siteBrowser) siteBrowser.close(); // so the app can quit
  });
}

/** Wrap handlers so errors reach the UI as clean messages. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
}

function wireIpc() {
  handle('state', () => controller.state());
  handle('settings:save', async (partial) => {
    const r = await controller.saveSettings(partial);
    vyla.setKey(controller.cfg.tmdbApiKey);
    return r;
  });
  handle('settings:newSecret', () => config.generateSecret());
  handle('net:publicIp', (opts) => controller.publicAddress(opts || {}));
  handle('library', (opts) => controller.getLibrary(opts || {}));
  handle('host', (sha, core) => controller.host(sha, core));
  handle('host:stop', () => controller.stopHosting());
  handle('players:swap', () => controller.swapPlayers());
  handle('join', () => controller.join());
  handle('sync', (shas) => controller.syncGames(shas || null));
  handle('retroarch:latest', () => controller.checkRetroArchLatest());
  handle('retroarch:install', (version) => controller.installRetroArch(version || null));
  handle('conn:check', () => controller.checkConnection());
  handle('conn:checkPorts', () => controller.checkMyPorts());
  handle('suggest', (sha) => controller.suggest(sha));
  handle('favorite', (sha) => controller.toggleFavorite(String(sha)));
  handle('suggest:clear', () => controller.clearSuggestion());
  handle('update:check', (channel) => controller.checkForUpdates(channel));
  handle('update:download', () => controller.downloadUpdate());
  handle('update:install', () => {
    controller.installUpdate();
    // Get out of the installer's way; it reopens the new version.
    setTimeout(() => app.quit(), 400);
    return true;
  });
  handle('invite:make', (opts) => controller.makeInvite(opts || {}));
  handle('invite:redeem', (code, extra) => controller.redeemInvite(String(code || ''), extra || {}));
  handle('ra-setup:info', () => controller.retroarchSetupInfo());
  handle('ra-setup:apply', (opts) => controller.applyRetroArchSettings(opts || {}));
  handle('ra-setup:fix-audio', () => controller.fixAudio());
  handle('cores:update', () => controller.updateCores());
  handle('bios:install', () => controller.installBios());
  handle('files:add', (paths) => controller.addToOutbox(Array.isArray(paths) ? paths.map(String) : []));
  handle('files:remove', (ids) => controller.removeFromOutbox(Array.isArray(ids) ? ids : []));
  handle('files:receive', (ids) => controller.receiveFiles(Array.isArray(ids) ? ids.map(String) : []));
  handle('files:dismiss', (ids) => controller.dismissIncoming(Array.isArray(ids) ? ids.map(String) : []));
  handle('files:openFolder', async () => {
    const dir = controller.receiveDir();
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  });
  handle('files:show', (id) => {
    const p = controller.received.saved[String(id)];
    if (p && fs.existsSync(p)) shell.showItemInFolder(p);
    else throw new Error("That file isn't there any more");
    return true;
  });
  handle('dialog:sendFiles', async (folders) => {
    const r = await dialog.showOpenDialog(win, {
      title: folders ? 'Pick a folder to send' : 'Pick files to send',
      properties: folders ? ['openDirectory'] : ['openFile', 'multiSelections'],
    });
    return r.canceled ? [] : r.filePaths;
  });
  handle('thumbs:retry', () => controller.retryBoxArt());
  handle('game:unpack', (sha) => controller.unpackGame(String(sha)));
  handle('game:describe', (romPath) => controller.gameDescription(String(romPath || '')));
  handle('cheats:get', (sha) => controller.gameCheats(String(sha)));
  handle('cheats:set', (sha, indices) => controller.setCheats(String(sha), indices));
  handle('cheats:download', () => controller.downloadCheats());
  handle('cheats:make', (sha) => controller.makeCheatRom(String(sha)));
  handle('cheats:host', (sha) => controller.hostWithCheats(String(sha)));
  handle('cheats:solo', (sha) => controller.playSolo(String(sha)));
  handle('cheats:openFolder', async (sha) => {
    const info = await controller.gameCheats(String(sha));
    if (info.file) shell.showItemInFolder(info.file);
    else {
      fs.mkdirSync(info.cheatDir, { recursive: true });
      await shell.openPath(info.cheatDir);
    }
    return true;
  });
  handle('patch:inspect', (file, userHash) => controller.patchInspect(String(file || ''), String(userHash || '')));
  handle('patch:apply', (opts) => controller.patchApply(opts || {}));
  handle('patch:show', (full) => {
    if (full && fs.existsSync(String(full))) shell.showItemInFolder(String(full));
    return true;
  });
  handle('dialog:patch', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Pick a patch (.ips, .bps, .ups or a .zip with one)',
      filters: [{ name: 'ROM patches', extensions: ['ips', 'bps', 'ups', 'zip'] }, { name: 'All files', extensions: ['*'] }],
      properties: ['openFile'],
    });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('ra-setup:cores', (names) => controller.installCores(Array.isArray(names) ? names : []));
  handle('ra-setup:all', (opts) => controller.setUpEverything(opts || {}));
  handle('ra-setup:open', () => controller.openRetroArch());
  handle('pads:report', (list) => controller.reportPads(list));
  handle('pads:assign', (key, player) => controller.assignPad(String(key), player ? Number(player) : null));
  handle('ra-setup:classify', (ids) => (Array.isArray(ids) ? ids : []).map((id) => require('./retroarch-setup').classifyController(id)));
  handle('tailscale:refresh', () => controller.refreshTailscale());
  handle('tailscale:latest', () => controller.checkTailscaleLatest());
  handle('tailscale:install', () => controller.installTailscale());
  handle('tailscale:login', (authKey) => controller.loginTailscale({ authKey: authKey || null }));
  handle('tailscale:cancel', () => controller.cancelTailscaleLogin());
  handle('tailscale:start', () => controller.startTailscale());
  handle('tailscale:usePeer', (ip) => controller.useTailscalePeer(ip));
  handle('videos:mine', () => controller.myVideos());
  handle('videos:buddy', () => controller.buddyVideos());
  handle('videos:info', (where, id) => (String(where) === 'buddy' ? controller.buddyVideoInfo(String(id)) : controller.videoInfo(String(id))));
  handle('videos:fix', (id) => controller.fixVideo(String(id)));
  handle('videos:about', (name) => controller.videoAbout(String(name || '')));
  handle('videos:openFolder', async () => {
    const dir = controller.cfg.videosDir;
    if (!dir) throw new Error('Pick a videos folder first');
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return true;
  });
  handle('watch:start', (where, id, name) => controller.watchStart(String(where), String(id), String(name || '')));
  handle('watch:join', async () => {
    const r = await controller.watchJoin();
    if (r.video && r.video.where === 'stream' && controller.watch && controller.watch.video.streamUrl) {
      registerStream(controller.watch.video.streamUrl, controller.watch.video.name);
    }
    return r;
  });
  handle('watch:leave', () => controller.watchLeave());
  handle('watch:update', (u) => controller.watchUpdate(u || {}));

  // --- Streaming ---
  handle('vyla:status', () => vyla.status());
  handle('vyla:trending', () => vyla.trending());
  handle('vyla:search', (q) => vyla.search(String(q || '')));
  handle('vyla:details', (id, type) => vyla.details(Number(id), String(type)));
  handle('vyla:episodes', (id, season) => vyla.episodes(Number(id), Number(season)));
  handle('vyla:streams', (id, s, e) => {
    vyla.streamSearch(
      Number(id),
      s != null ? Number(s) : null,
      e != null ? Number(e) : null,
      (stream) => send('vylaStream', stream),
    ).then(() => send('vylaStreamsDone')).catch(() => send('vylaStreamsDone'));
    return true;
  });
  handle('vyla:downloads', (id, s, e) => vyla.downloads(Number(id), s != null ? Number(s) : null, e != null ? Number(e) : null));
  handle('vyla:stopPlayer', () => { vyla.stopPlayer(); return true; });
  handle('stream:register', (url, title, headers) => registerStream(String(url), String(title || ''), headers));
  handle('stream:watchStart', async (streamId, name) => {
    const id = String(streamId);
    if (!/^[0-9a-f]{24}$/.test(id)) throw new Error('Invalid stream id');
    const entry = streamUrls.get(id);
    const streamUrl = entry ? entry.url : null;
    return controller.watchStart('stream', id, String(name || ''), streamUrl);
  });
  handle('dialog:folder', async (title, defaultPath) => {
    const r = await dialog.showOpenDialog(win, { title, defaultPath, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('dialog:file', async (title) => {
    const filters = process.platform === 'win32' ? [{ name: 'Programs', extensions: ['exe'] }] : undefined;
    const r = await dialog.showOpenDialog(win, { title, filters, properties: ['openFile'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('open:path', async (p) => {
    if (!p || !fs.existsSync(p)) throw new Error(`That folder doesn't exist: ${p || '(not set)'}. Check Settings.`);
    const err = await shell.openPath(p);
    if (err) throw new Error(`Couldn't open ${p}: ${err}`);
    return true;
  });
  handle('open:url', (url) => {
    if (!/^https:\/\//.test(url)) throw new Error('Only https links can be opened');
    return shell.openExternal(url);
  });
  handle('clipboard:write', (text) => clipboard.writeText(String(text)));
  handle('get:state', () => controller.getGamesState());
  handle('get:install', (id) => controller.catalogInstall(String(id)));
  handle('get:remove', (id) => controller.catalogRemove(String(id)));
  handle('get:checkUpdates', () => controller.catalogCheckUpdates());
  handle('get:search', (opts) => controller.catalogSearch(opts || {}));
  handle('get:queue', (list) => controller.queueGames(Array.isArray(list) ? list : []));
  handle('get:action', (op, id) => controller.romDownloadAction(String(op), id == null ? null : String(id)));
  handle('get:setAtOnce', (n) => controller.setDownloadsAtOnce(Number(n)));
  handle('get:show', (id) => { shell.showItemInFolder(controller.romDownloadFile(String(id))); return true; });
  handle('get:browse', (opts) => controller.browseGame(opts || {}));
  handle('get:1g1r:download', (identifier) => controller.download1g1rSet(String(identifier)));

  // Ports game library — load and cache in main process (renderer has no fs access)
  let portsCache = null;
  handle('ports:load', async () => {
    if (portsCache) return portsCache;
    const srcPath = path.join(__dirname, '..', 'renderer', '..', 'data', 'game-library.json');
    const cachePath = path.join(require('os').tmpdir(), 'retroconnect-ports-cache.json');
    try {
      const srcStat = fs.statSync(srcPath);
      let cached = null;
      try {
        const cacheStat = fs.statSync(cachePath);
        if (cacheStat.mtimeMs > srcStat.mtimeMs) {
          cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        }
      } catch {}
      if (cached) {
        portsCache = cached;
        return portsCache;
      }
    } catch {}
    const raw = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
    const labels = ['Game Ports', 'Browser Games', 'Recompiled Games'];
    const sections = ['All Games', ...labels];
    const A = raw.G.map(([t, v]) => {
      const q = (t + ' ' + v.map(x => [x[0], ...x[2], x[3], x[1]].join(' ')).join(' ')).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      return { t, v, q };
    });
    const tabs = sections.map((name, i) => A.filter(a => !i || a.v.some(x => x[7].includes(i - 1))));
    const result = { S: raw.S, art: raw.art, recent: raw.recent, report: raw.report, tabs };
    fs.writeFileSync(cachePath, JSON.stringify(result));
    portsCache = result;
    return portsCache;
  });
  handle('ports:clearCache', () => {
    portsCache = null;
    try { fs.unlinkSync(path.join(require('os').tmpdir(), 'retroconnect-ports-cache.json')); } catch {}
    return true;
  });
}

function wireController() {
  controller.on('state', (s) => {
    send('state', s);
    if (!presence) return;
    presence.setEnabled(s.config.discordPresence !== false);
    presence.update(s);
  });
  controller.on('log', (entry) => send('log', entry));
  controller.on('openUrl', (url) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
  });
  const sites = () => {
    if (!siteBrowser) siteBrowser = new SiteBrowser({ romDownloads: controller.romDownloads, log: (t, level) => controller.log(t, level) });
    return siteBrowser;
  };
  controller.on('browse', (opts) => sites().open(opts));
  controller.on('getGame', (opts) => sites().get(opts));
  let lastProgress = 0;
  controller.on('progress', (p) => {
    const now = Date.now();
    if (p.done >= p.total || now - lastProgress > 100) {
      lastProgress = now;
      send('progress', p);
    }
  });
  let thumbTimer = null;
  const refreshList = () => {
    clearTimeout(thumbTimer); // covers and game info arrive in bursts: refresh the list once
    thumbTimer = setTimeout(() => send('thumbs'), 400);
  };
  controller.on('thumb', refreshList);
  controller.on('gameinfo', refreshList); // player counts / genres for a system arrived
  controller.on('suggestion', (sug) => {
    send('suggestion', sug);
    if (Notification.isSupported() && !(win && win.isFocused())) {
      const n = new Notification({ title: `${sug.from} suggests a game`, body: path.basename(sug.rom.path) });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    }
  });
  let getTimer = null;
  controller.on('getgames', () => {
    if (getTimer) return; // download progress arrives often: at most 4 updates a second
    getTimer = setTimeout(() => { getTimer = null; send('getgames', controller.getGamesState()); }, 250);
  });
  controller.on('watchApply', (x) => send('watchApply', x));
  controller.on('watchSync', (x) => send('watchSync', x));
  controller.on('watchEnded', (x) => send('watchEnded', x));
  controller.on('watchInvite', (info) => {
    send('watchInvite', info);
    if (Notification.isSupported() && !(win && win.isFocused())) {
      const n = new Notification({ title: `${info.from} wants to watch a video with you`, body: info.name });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    }
  });
  controller.on('files', (info) => {
    send('files', info);
    if (Notification.isSupported() && !(win && win.isFocused())) {
      const n = new Notification({
        title: `${info.from} wants to send you ${info.count === 1 ? 'a file' : `${info.count} files`}`,
        body: info.names.slice(0, 3).join(', ') + (info.count > 3 ? ', …' : ''),
      });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    }
  });
  controller.on('invite', (session) => {
    send('invite', session);
    if (Notification.isSupported() && !(win && win.isFocused())) {
      const n = new Notification({
        title: `${session.host_nickname} is hosting`,
        body: `${path.basename(session.rom.path)} — open RetroConnect to join`,
      });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    }
  });
}

app.whenReady().then(async () => {
  if (!gotLock) return; // another copy is already open; this one is quitting
  const dataDir = process.env.RETROCONNECT_HOME || app.getPath('userData');
  logFile = path.join(dataDir, 'logs', 'main.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fileLog(`start v${app.getVersion()} argv=${JSON.stringify(process.argv.slice(1))} cwd=${process.cwd()} dataDir=${dataDir}` +
    ` home=${process.env.RETROCONNECT_HOME ? 'env' : 'userData'} lock=${gotLock}`);
  controller = new Controller({
    dataDir,
    version: app.getVersion(),
    downloadsDir: app.getPath('downloads'),
    trash: (p) => shell.trashItem(p),
    mpvExe: require('./mpv').findMpv(),
    updateFeedDefault: (require('../../package.json').retroconnect || {}).updateFeedUrl || '',
    githubRepo: (require('../../package.json').retroconnect || {}).githubRepo || '',
    // Only an installed copy can update itself; the portable exe and `npm start` can't.
    selfUpdate: app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE && process.platform === 'win32',
    // Store covers small: 160 px wide is plenty for the game list.
    resizeImage: async (buf) => {
      const img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty()) throw new Error('not an image');
      return img.getSize().width > 160 ? img.resize({ width: 160, quality: 'good' }).toPNG() : buf;
    },
    // Big, machine-specific files belong in Local AppData, not the roaming profile.
    retroarchDir: process.env.LOCALAPPDATA && !process.env.RETROCONNECT_HOME
      ? path.join(process.env.LOCALAPPDATA, 'RetroConnect', 'RetroArch')
      : path.join(dataDir, 'RetroArch'),
    catalogDir: process.env.LOCALAPPDATA && !process.env.RETROCONNECT_HOME
      ? path.join(process.env.LOCALAPPDATA, 'RetroConnect', 'catalogs')
      : path.join(dataDir, 'catalogs'),
  });
  player = new PlayerWindow({ getWin: () => win, send, controller, tmpDir: tmpDirFor(dataDir), dataDir, log: fileLog, streamUrls });
  vyla = new VylaManager(dataDir, fileLog);
  vyla.on('status', (s) => send('vylaStatus', s));
  wireIpc();
  player.wire(handle);
  wireController();
  controller.on('log', (e) => fileLog(`${e.level || 'info'}: ${e.message}`));
  presence = new DiscordPresence({ version: app.getVersion(), log: (m) => controller.log(m) });
  await controller.init();
  vyla.setKey(controller.cfg.tmdbApiKey);
  {
    const st = controller.state();
    presence.setEnabled(st.config.discordPresence !== false);
    presence.update(st);
    fileLog(`ready config=${controller.configFile} roms=${st.config.romsDir} key=${fingerprint(st.config.sharedSecret)}` +
      ` server=${st.server.running ? `port ${st.server.port}` : `off (${st.server.error || 'not needed'})`}`);
  }
  protocol.handle('rcthumb', async (req) => {
    const sha = new URL(req.url).pathname.replace(/^\//, '');
    const file = controller.thumbFile(sha);
    if (!file) return new Response('', { status: 404 });
    return new Response(await fs.promises.readFile(file), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' } });
  });
  protocol.handle('rcvideo', (req) => serveVideo(req));
  createWindow();
  // Quietly look for a new version shortly after start, then every 6 hours.
  const check = () => { if (controller.updateFeed()) controller.checkForUpdates().catch(() => {}); };
  setTimeout(() => { if (!controller.update) check(); }, 5000);
  setInterval(check, 6 * 60 * 60 * 1000);
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', async () => {
  if (vyla) vyla.stopPlayer();
  if (player) player.dispose();
  if (presence) presence.shutdown();
  if (controller) await controller.dispose();
  app.quit();
});

/** Stream a shared video to the player, honouring Range so seeking works. */
async function serveVideo(req) {
  const { Readable } = require('stream');
  const { parseRange } = require('./videos');
  const { HttpError } = require('./sync');
  const url = new URL(req.url);
  const id = url.pathname.replace(/^\//, '');
  if (!/^[0-9a-f]{24}$/.test(id)) return new Response('', { status: 404 });
  const rangeHeader = req.headers.get('range');
  try {
    if (url.hostname === 'me') {
      const v = await controller.videoFile(id);
      if (!v) return new Response('', { status: 404 });
      const { size } = await fs.promises.stat(v.path);
      const range = parseRange(rangeHeader, size);
      if (range && range.invalid) return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      const start = range ? range.start : 0;
      const end = range ? range.end : size - 1;
      const headers = { 'Content-Type': v.type, 'Content-Length': String(size ? end - start + 1 : 0), 'Accept-Ranges': 'bytes' };
      if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      const body = size ? Readable.toWeb(fs.createReadStream(v.path, { start, end })) : null;
      return new Response(body, { status: range ? 206 : 200, headers });
    }
    if (url.hostname === 'stream') {
      const entry = streamUrls.get(id);
      if (!entry) return new Response('', { status: 404 });
      const http = entry.url.startsWith('https') ? require('https') : require('http');
      const headers = {};
      if (entry.headers) Object.assign(headers, entry.headers);
      if (rangeHeader) headers['Range'] = rangeHeader;
      return new Promise((resolve) => {
        http.get(entry.url, { headers, timeout: 15000 }, (res) => {
          const h = { 'Accept-Ranges': 'bytes' };
          for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (res.headers[k]) h[k] = res.headers[k];
          if (!h['content-type']) h['Content-Type'] = entry.type;
          resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: h }));
        }).on('error', (e) => resolve(new Response(e.message, { status: 502 })));
      });
    }
    if (url.hostname === 'buddy') {
      const res = await controller.client().open(`/files/video/${id}`, rangeHeader ? { Range: rangeHeader } : {});
      const headers = {};
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (res.headers[k]) headers[k] = res.headers[k];
      return new Response(Readable.toWeb(res), { status: res.statusCode, headers });
    }
    return new Response('', { status: 404 });
  } catch (err) {
    return new Response(String(err.message || err), { status: err instanceof HttpError ? err.status : 502 });
  }
}

'use strict';
// App state and actions, independent of Electron so it can be tested.
//
// Every RetroConnect app runs a sync server (while "share my library" is on)
// and polls the buddy's server. Either player can host; the other sees the
// invite appear and clicks Join.

const { EventEmitter } = require('events');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const platforms = require('./platforms');
const launcher = require('./launcher');
const { Library, retroarchVersion, clearVersionCache } = require('./library');
const raInstaller = require('./retroarch-installer');
const tailscaleLib = require('./tailscale');
const updater = require('./updater');
const invite = require('./invite');
const raSetup = require('./retroarch-setup');
const { fetchCoreFromBuildbot, HttpError, downloadFromHost } = require('./sync');
const transfer = require('./transfer');
const videos = require('./videos');
const mediafix = require('./mediafix');
const patcher = require('./patcher');
const cheats = require('./cheats');
const cheatcodes = require('./cheatcodes');
const describe = require('./describe');
const videoinfo = require('./videoinfo');
const mpvLib = require('./mpv');
const content = require('./content');
const netcheck = require('./netcheck');
const savesLib = require('./saves');
const { ThumbCache } = require('./thumbnails');
const gameinfo = require('./gameinfo');
const systems = require('./systems');
const netplayControl = require('./netplay-control');
const { backupExisting } = require('./sync');
const { SyncServer } = require('./server');
const { HostClient, Syncer, SyncError, compare } = require('./sync');
const { Catalogs, sourceInfo } = require('./catalog');
const { RomDownloads } = require('./romdownloads');
const archiveOrg = require('./archive-org');

const POLL_MS = 4000;
const MANIFEST_REFRESH_MS = 30000;
const WATCH_POLL_MS = 800; // how often the apps compare notes while watching together

const BIOS_REPO = 'https://raw.githubusercontent.com/Abdess/retrobios/main/bios';
const BIOS_REQS = {
  pcsx2_libretro: {
    label: 'PS2',
    check: async (sysDir) => {
      const dir = path.join(sysDir, 'pcsx2', 'bios');
      try {
        const files = await fs.promises.readdir(dir);
        return files.some((f) => /\.bin$/i.test(f));
      } catch { return false; }
    },
    files: [],
    hint: "put a PS2 BIOS in RetroArch's system\\pcsx2\\bios\\ folder",
    downloads: [
      { url: `${BIOS_REPO}/Sony/PlayStation%202/SCPH-39001.bin`, dest: 'SCPH-39001.bin', subdir: path.join('pcsx2', 'bios') },
    ],
  },
  mednafen_saturn_libretro: {
    label: 'Saturn',
    files: ['sega_101.bin', 'mpr-17933.bin', 'saturn_bios.bin'],
    hint: "put sega_101.bin in RetroArch's system\\ folder",
    downloads: [
      { url: `${BIOS_REPO}/Sega/Saturn/saturn_bios_U.bin`, dest: 'mpr-17933.bin' },
    ],
  },
};

function isTailscaleIp(ip) {
  const m = /^100\.(\d+)\./.exec(ip);
  return Boolean(m) && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

function localAddresses() {
  const out = [];
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      out.push({
        address: a.address,
        kind: isTailscaleIp(a.address) || /tailscale/i.test(ifname) ? 'tailscale' : 'lan',
      });
    }
  }
  return out;
}

// Services that answer with the caller's public IPv4 address as plain text.
const PUBLIC_IP_URLS = ['https://api.ipify.org', 'https://ipv4.icanhazip.com'];
const PUBLIC_IP_TTL_MS = 10 * 60e3;

/** This PC's internet (public) IPv4 address, as the outside world sees it. */
async function lookupPublicIp(fetchImpl, urls = PUBLIC_IP_URLS) {
  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ip = (await res.text()).trim();
      if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every((n) => Number(n) <= 255)) return ip;
      throw new Error('unexpected answer');
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Couldn't look up your internet address (${lastErr ? lastErr.message : 'no service'}). Are you online?`);
}

class Controller extends EventEmitter {
  constructor({
    dataDir, version = '0', pollMs = POLL_MS, launch = launcher.run, fetchCore,
    retroarchDir = path.join(dataDir, 'RetroArch'), installer = raInstaller,
    tailscale = tailscaleLib,
    updateFeedDefault = '', githubRepo = '', selfUpdate = false, fetchImpl = globalThis.fetch, resizeImage = null,
    netplaySend = netplayControl.sendCommand,
    downloadsDir = path.join(require('os').homedir(), 'Downloads'),
    trash = (p) => fs.promises.rm(p, { force: true }), // the app passes the Recycle Bin
    mpvExe = null, // the bundled video player, used to read a video's details
    catalogDir = path.join(dataDir, 'catalogs'), // "Get games" lists (big: the app passes Local AppData)
  } = {}) {
    super();
    this.dataDir = dataDir;
    this.configFile = path.join(dataDir, 'config.json');
    this.cacheFile = path.join(dataDir, 'hash-cache.json');
    this.version = version;
    // The installed version sets the default. A preview selection lasts until restart.
    this.updateChannel = updater.channelFor(version);
    this.checkSequence = 0;
    this.pollMs = pollMs;
    this.launch = launch;
    this.fetchCore = fetchCore;
    this.netplaySend = netplaySend; // RetroArch network commands (swap players)
    this.netplay = null; // NetplayLog of the running game
    this.cfg = null;
    this.library = null;
    this.server = null;
    this.serverError = null;
    this.buddy = { status: 'unset' };
    this.buddyManifest = null;
    this.buddyManifestAt = 0;
    this.libraryRevision = 0;
    this.hosting = null; // { rom, core, child }
    this.playing = null; // guest: { rom, core }
    this.busy = null; // description of a running job
    this.pollTimer = null;
    this.raVersion = null;
    this.retroarchDir = retroarchDir; // where "Install RetroArch" puts it
    this.installer = installer;
    this.raLatest = null; // { version, url, size } from libretro, once checked
    this.tailscale = tailscale;
    this.ts = { installed: false, state: 'Unknown', peers: [] };
    this.tsLogin = null; // { child, authUrl } while signing in
    this.tsLatest = null;
    this.tick = 0;
    this.updateFeedDefault = updateFeedDefault;
    this.githubRepo = githubRepo;
    this.selfUpdate = selfUpdate; // installed copy (not portable, not dev): can run the new installer
    this.fetchImpl = fetchImpl;
    this.update = null; // result of the last update check
    this.suggestionSeq = 0;
    this.padsFile = path.join(dataDir, 'controllers.json');
    this.livePads = []; // controllers the window can see right now
    this.padData = { known: [], assign: {} }; // last seen controllers + player assignments
    this.ctrl = null; // driver + per-controller profile status
    this.connCheck = null; // last connection check result
    this.testListener = null; // short-lived listener on our netplay port
    this.compat = null; // "will joining this session work?" summary
    this.rtt = []; // recent round-trip times to the buddy (ms), from polling
    this.thumbs = new ThumbCache(path.join(dataDir, 'thumbs'), { fetchImpl, resize: resizeImage });
    this.gameInfo = new gameinfo.GameInfoDb(path.join(dataDir, 'gameinfo'), { fetchImpl });
    this.historyFile = path.join(dataDir, 'history.json');
    this.history = { favorites: [], plays: [] };
    // File transfer: what we offer our buddy, and what they offer us.
    this.downloadsDir = downloadsDir;
    this.outbox = new transfer.Outbox(path.join(dataDir, 'outbox.json'));
    this.receivedFile = path.join(dataDir, 'received.json');
    this.received = { saved: {}, dismissed: [], ...transfer.readJson(this.receivedFile, {}) };
    this.incoming = []; // buddy's outbox, cleaned
    // Videos: our shared folder, and watching together.
    this.videos = new videos.VideoShelf(() => this.cfg && this.cfg.videosDir);
    this.watch = null; // { party, video: { id, name, where: 'me'|'buddy' }, version, playing, position, posAt, leader }
    this.buddyWatch = null; // the buddy's published state (cleaned)
    this.together = false; // buddy is in our party right now
    this.invitedParty = null; // last invite we announced
    this.watchTimer = null;
    this.toolsDir = path.join(dataDir, 'tools');
    this.videoInfoCache = new Map(); // video id -> details (and what, if anything, needs fixing)
    this.mpvExe = mpvExe;
    this.videoAbouts = new describe.DescriptionCache(path.join(dataDir, 'video-descriptions.json'));
    this.posterDir = path.join(dataDir, 'video-posters');
    this.descriptions = new describe.DescriptionCache(path.join(dataDir, 'descriptions.json'));
    this.cheatState = null; // { romSha: [cheat indices switched on] }
    this.trash = trash;
    this.unpackHintsFile = path.join(dataDir, 'unpack-hints.json');
    this.unpackHints = transfer.readJson(this.unpackHintsFile, {}); // sha -> 'disc' | 'noext' | null
    this.unpackQueue = null;
    // Get games: game lists from ROM sites, and the download queue.
    const userAgent = `RetroConnect/${version}`;
    this.catalogs = new Catalogs(catalogDir, { fetchImpl, userAgent });
    this.romDownloads = new RomDownloads(path.join(dataDir, 'rom-downloads.json'), { fetchImpl, userAgent });
    this.haveNames = null; // { at, names } file names in the ROM folder, for "You have it"
    this.romDownloads.on('change', () => this.emit('getgames'));
    this.romDownloads.on('finished', (it) => {
      this.haveNames = null;
      this.log(`Downloaded ${it.name}`);
      this.emit('thumb'); // the game list reloads and shows it
    });
    this.romDownloads.on('failed', (it) => this.log(`${it.name}: ${it.error}`, 'warn'));
  }

  // ----- lifecycle -----------------------------------------------------------

  async init() {
    this.cfg = config.load(this.configFile);
    try { this.padData = { known: [], assign: {}, ...JSON.parse(require('fs').readFileSync(this.padsFile, 'utf8')) }; } catch { /* first run */ }
    try { this.history = { favorites: [], plays: [], ...JSON.parse(require('fs').readFileSync(this.historyFile, 'utf8')) }; } catch { /* first run */ }
    await this.applyConfig();
    this.startPolling();
    this.romDownloads.concurrency = this.cfg.getDownloadsAtOnce;
    this.romDownloads.start();
    this.upgradeCatalogs();
    if (this.catalogs.retired.includes('myrient')) this.log("Removed Myrient's game list: the site closed in March 2026, so none of its links work any more");
    return this.state();
  }

  async dispose() {
    await this.romDownloads.stop();
    this.catalogs.close();
    clearTimeout(this.pollTimer);
    clearTimeout(this.watchTimer);
    this.watchTimer = null;
    this.pollTimer = null;
    if (this.testListener) this.testListener.close();
    if (this.tsLogin && this.tsLogin.child) this.tsLogin.child.kill();
    if (this.hosting && this.hosting.child) this.hosting.child.kill();
    this.stopNetplayLog();
    if (this.server) await this.server.stop();
    this.server = null;
  }

  async applyConfig() {
    const ra = config.retroarchCmd(this.cfg);
    this.library = new Library({
      romsDir: this.cfg.romsDir,
      coresDir: config.coresPath(this.cfg),
      cacheFile: this.cacheFile,
      nickname: this.cfg.nickname,
      retroarchCmd: ra,
    });
    // A RetroArch we installed knows its version; otherwise ask the binary.
    const managed = this.managedRetroArch();
    this.raVersion = managed && ra[0] === managed.exe ? managed.version : await retroarchVersion(ra);
    this.buddyManifest = null;
    this.buddyManifestAt = 0;
    await this.restartServer();
    this.emitState();
  }

  async restartServer() {
    const session = this.server ? this.server.session : null;
    if (this.server) await this.server.stop();
    this.server = null;
    this.serverError = null;
    const wanted = this.cfg.sharedSecret && (this.cfg.shareLibrary || this.hosting || this.mySuggestion || this.outbox.items.length
      || this.cfg.videosDir || this.watch);
    if (!wanted) return;
    try {
      const server = new SyncServer({
        library: this.library, secret: this.cfg.sharedSecret, port: this.cfg.syncPort, version: this.version,
      });
      await server.start();
      server.session = session;
      server.discordUrl = this.cfg.discordUrl;
      server.versions = { app: this.version, retroarch: this.raVersion };
      server.onNetplayProbe = () => this.openNetplayProbe();
      server.onSwapPoll = (request) => this.onSwapPoll(request);
      server.onRequest = (_url, addr) => this.noteBuddyAddress(addr);
      server.onProbeBack = (addr, port) => netcheck.tcpReachable(addr, port);
      server.onSaveLookup = (sha) => this.lookupSave(sha);
      server.outbox = this.outbox;
      server.videos = this.videos;
      server.onWatchPoll = () => this.watchPublic();
      server.onVideoInfo = (id) => this.videoInfo(id).catch((err) => ({ unknown: true, error: err.message }));
      this.server = server;
    } catch (err) {
      this.serverError = err.code === 'EADDRINUSE'
        ? `Port ${this.cfg.syncPort} is already in use (is RetroConnect open twice?)`
        : err.message;
    }
  }

  // ----- state for the UI ----------------------------------------------------

  state() {
    const cfg = this.cfg;
    return {
      version: this.version,
      configured: config.isConfigured(cfg),
      config: cfg,
      platform: platforms.platformTag(),
      retroarch: {
        command: config.retroarchCmd(cfg),
        version: this.raVersion,
        canInstall: platforms.osName() === 'windows' || process.env.RETROCONNECT_ALLOW_RA_INSTALL === '1',
        managed: this.managedRetroArch(),
        latest: this.raLatest,
        updateAvailable: Boolean(this.raLatest && (!this.raVersion
          || raInstaller.compareVersions(this.raLatest.version, this.raVersion) > 0)),
      },
      coresDir: config.coresPath(cfg),
      server: { running: Boolean(this.server), port: this.server ? this.server.port : null, error: this.serverError },
      addresses: localAddresses(),
      buddy: this.buddy,
      hosting: this.hosting ? { rom: this.hosting.rom, core: this.hosting.core } : null,
      playing: this.playing,
      netplay: this.netplayState(),
      busy: this.busy,
      update: this.update,
      updateChannel: this.updateChannel,
      selfUpdate: this.selfUpdate,
      updateFeed: this.updateFeed(),
      discord: this.discordLink(),
      mySuggestion: this.mySuggestion || null,
      controllers: this.ctrl,
      connCheck: this.connCheck,
      portCheck: this.portCheck || null,
      lag: this.lagInfo(),
      compat: this.compat,
      files: this.filesState(),
      watch: this.watchView(),
      tailscale: {
        ...this.ts,
        canInstall: platforms.osName() === 'windows' || process.env.RETROCONNECT_ALLOW_TS_INSTALL === '1',
        latest: this.tsLatest,
        signingIn: Boolean(this.tsLogin),
        authUrl: this.tsLogin ? this.tsLogin.authUrl : null,
        keysPage: tailscaleLib.KEYS_PAGE,
        machinesPage: tailscaleLib.MACHINES_PAGE,
      },
    };
  }

  emitState() {
    this.emit('state', this.state());
  }

  log(message, level = 'info') {
    this.emit('log', { message, level, at: Date.now() });
  }

  // ----- settings ------------------------------------------------------------

  async saveSettings(partial) {
    const next = config.normalize({ ...this.cfg, ...partial });
    const oldFeed = this.cfg?.updateFeedUrl || '';
    this.cfg = config.save(this.configFile, next);
    if (oldFeed !== this.cfg.updateFeedUrl) {
      this.checkSequence++;
      this.update = null;
      this.updateChannel = updater.channelFor(this.version);
    }
    this.romDownloads.concurrency = this.cfg.getDownloadsAtOnce;
    this.buddy = { status: this.cfg.peerAddress ? 'checking' : 'unset' };
    await this.applyConfig();
    this.pollNow();
    return this.state();
  }

  // ----- buddy polling -------------------------------------------------------

  client() {
    if (!this.cfg.sharedSecret) throw new SyncError('Set up a shared secret first (Settings)');
    return new HostClient(this.cfg.peerAddress, this.cfg.syncPort, this.cfg.sharedSecret, { timeoutMs: 5000 });
  }

  startPolling() {
    clearTimeout(this.pollTimer);
    const tick = async () => {
      // Tailscale status is cheap; check it often only while it matters.
      const tsMatters = this.cfg.connectionMode === 'tailscale' || this.tsLogin;
      if (this.tick++ % (tsMatters ? 1 : 5) === 0) await this.refreshTailscale();
      await this.pollBuddy();
      if (this.pollTimer !== null) this.pollTimer = setTimeout(tick, this.pollMs);
    };
    this.pollTimer = setTimeout(tick, 0);
  }

  pollNow() {
    if (this.pollTimer !== null) this.startPolling();
  }

  async pollBuddy() {
    if (!this.cfg.peerAddress || !this.cfg.sharedSecret) {
      this.setBuddy({ status: 'unset' });
      return;
    }
    const before = this.buddy;
    try {
      const client = this.client();
      if (!this.buddyManifest || Date.now() - this.buddyManifestAt > MANIFEST_REFRESH_MS) {
        const next = await client.manifest();
        // A swap or rename can leave the total number of ROMs unchanged.
        if (!this.buddyManifest || !require('node:util').isDeepStrictEqual(this.buddyManifest.roms, next.roms)) {
          this.libraryRevision++;
        }
        this.buddyManifest = next;
        this.buddyManifestAt = Date.now();
      }
      const t0 = Date.now();
      const status = await client.status();
      const lagBefore = JSON.stringify(this.lagInfo());
      this.rtt.push(Date.now() - t0);
      if (this.rtt.length > 10) this.rtt.shift();
      const lagAfter = this.lagInfo();
      // Tell the window when the recommendation changes (not on every ms of ping).
      if (JSON.stringify({ ...lagAfter, ping: null }) !== JSON.stringify({ ...JSON.parse(lagBefore), ping: null })) this.emitState();
      const session = status.session || null;
      // Only trust well-formed suggestions and real Discord links from the network.
      const sug = status.suggestion && status.suggestion.rom && typeof status.suggestion.rom.sha256 === 'string'
        ? status.suggestion : null;
      const m = this.buddyManifest;
      this.setBuddy({
        status: 'online',
        nickname: m.nickname || 'Buddy',
        platform: m.platform,
        romCount: m.roms.length,
        libraryRevision: this.libraryRevision,
        appVersion: status.app_version || null,
        retroarchVersion: status.retroarch_version || m.retroarch_version,
        session,
        suggestion: sug,
        discordUrl: config.isDiscordUrl(status.discord_url) ? status.discord_url : null,
      });
      this.noteIncoming(transfer.cleanIncoming(status.outbox), m.nickname || 'Your buddy');
      if ('watch' in status) this.noteBuddyWatch(videos.cleanWatch(status.watch), m.nickname || 'Your buddy');
      if (sug && !(before.suggestion && before.suggestion.id === sug.id)) {
        this.emit('suggestion', sug);
        this.log(`${sug.from} suggests playing ${sug.rom.path}`);
      }
      if (session && !(this.compat && this.compat.startedAt === session.started_at)) {
        this.compat = await this.joinCompat(session);
        this.emitState();
      } else if (!session && this.compat) {
        this.compat = null;
        this.emitState();
      }
      if (session && !(before.session && before.session.started_at === session.started_at)) {
        this.emit('invite', session);
        this.log(`${session.host_nickname} is hosting ${session.rom.path}`);
      }
    } catch (err) {
      this.buddyManifest = null;
      this.rtt = [];
      this.setBuddy({ status: 'offline', error: err.message });
    }
  }

  setBuddy(next) {
    const changed = JSON.stringify(next) !== JSON.stringify(this.buddy);
    this.buddy = next;
    if (changed) this.emitState();
  }

  // ----- library -------------------------------------------------------------

  async getLibrary({ refreshBuddy = false } = {}) {
    const local = await this.library.manifest();
    if (refreshBuddy) {
      this.buddyManifestAt = 0;
      await this.pollBuddy();
    }
    const favs = new Set(this.history.favorites);
    const stats = this.playStats();
    const rows = compare(local, this.buddyManifest).map((row) => {
      const coreName = config.coreForRom(this.cfg, row.path);
      const sha = (row.mine || row.theirs).sha256;
      const st = stats.get(sha);
      const entry = row.mine || row.theirs;
      const info = this.gameInfo.lookup(row.path, entry.crc32);
      return {
        ...row,
        sha,
        coreName,
        system: gameinfo.systemLabel(row.path),
        systemShort: systems.shortSystemForRom(row.path),
        languages: gameinfo.languagesOf(row.path),
        kind: gameinfo.kindOf(row.path),
        players: info.players,
        genre: info.genre,
        coreInstalled: Boolean(coreName && local.cores.some((c) => c.name === coreName)),
        thumb: this.cfg.showBoxArt && this.thumbs.has(sha),
        unpack: row.mine ? this.unpackHints[row.mine.sha256] || null : null,
        favorite: favs.has(sha),
        lastPlayed: st ? st.last : null,
        playCount: st ? st.count : 0,
        minutesPlayed: st ? st.minutes : 0,
      };
    });
    // Player counts and genres: fetch each system's data once in the background;
    // 'gameinfo' makes the window reload the list when it arrives.
    for (const sys of new Set(rows.map((r) => this.gameInfo.lookup(r.path).system).filter(Boolean))) {
      this.gameInfo.ensure(sys).then((fresh) => { if (fresh) this.emit('gameinfo', sys); });
    }
    this.checkUnpackHints(local.roms);
    if (this.cfg.showBoxArt) {
      // Fetch missing covers in the background; the window refreshes as they arrive.
      for (const r of rows) {
        if (!r.thumb) this.thumbs.ensure(r.sha, r.path).then((ok) => { if (ok) this.emit('thumb', r.sha); });
      }
    }
    return { rows, cores: local.cores, buddyOnline: Boolean(this.buddyManifest), romsDir: this.cfg.romsDir };
  }

  /** { address, at } of this PC's internet address; cached for a few minutes. */
  async publicAddress({ refresh = false } = {}) {
    const c = this.publicIpCache;
    if (!refresh && c && Date.now() - c.at < PUBLIC_IP_TTL_MS) return c;
    this.publicIpCache = { address: await lookupPublicIp(this.fetchImpl), at: Date.now() };
    return this.publicIpCache;
  }

  /** Look up box art again for every game that had none. */
  async retryBoxArt() {
    const n = await this.thumbs.forgetMisses();
    this.log(`Looking for box art again (${n} game${n === 1 ? '' : 's'} had none)`);
    return { count: n };
  }

  thumbFile(sha) {
    return /^[0-9a-f]{64}$/.test(sha) && this.thumbs.has(sha) ? this.thumbs.file(sha) : null;
  }

  // ----- favorites & play history ---------------------------------------------

  saveHistory() {
    try {
      require('fs').mkdirSync(this.dataDir, { recursive: true });
      require('fs').writeFileSync(this.historyFile, JSON.stringify(this.history));
    } catch (err) {
      this.log(`Couldn't save play history: ${err.message}`, 'warn');
    }
  }

  toggleFavorite(sha) {
    const favs = new Set(this.history.favorites);
    if (favs.has(sha)) favs.delete(sha); else favs.add(sha);
    this.history.favorites = [...favs];
    this.saveHistory();
    return favs.has(sha);
  }

  startPlay(rom, role, withWhom) {
    const entry = { sha: rom.sha256, path: rom.path, role, with: withWhom || null, at: Date.now(), minutes: 0 };
    this.history.plays.push(entry);
    if (this.history.plays.length > 500) this.history.plays.splice(0, this.history.plays.length - 500);
    this.saveHistory();
    return entry;
  }

  endPlay(entry) {
    entry.minutes = Math.max(0, Math.round((Date.now() - entry.at) / 60000));
    this.saveHistory();
  }

  playStats() {
    const m = new Map();
    for (const p of this.history.plays) {
      const s = m.get(p.sha) || { last: 0, count: 0, minutes: 0 };
      s.last = Math.max(s.last, p.at);
      s.count += 1;
      s.minutes += p.minutes || 0;
      m.set(p.sha, s);
    }
    return m;
  }

  // ----- lag smoothing ----------------------------------------------------------

  currentPing() {
    if (this.rtt.length >= 3) {
      const sorted = [...this.rtt].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    }
    return this.connCheck && this.connCheck.ping ? this.connCheck.ping.median : null;
  }

  /**
   * Netplay input delay. RetroArch hides lag by rolling back; a frame or two of
   * input delay (netplay_input_latency_frames_min) means fewer rollbacks and
   * less stutter, at the cost of slightly later inputs. The range lets
   * RetroArch add up to that many more frames when the connection gets worse.
   */
  lagInfo() {
    const ping = this.currentPing();
    const auto = this.cfg.lagFrames < 0;
    let frames = auto ? Controller.recommendFrames(ping) : this.cfg.lagFrames;
    const range = frames === null ? null : auto ? (frames > 0 ? 2 : 0) : 0;
    return { auto, frames, range, ping };
  }

  static recommendFrames(pingMs) {
    if (pingMs === null || pingMs === undefined) return null;
    if (pingMs < 30) return 0;
    if (pingMs < 70) return 1;
    if (pingMs < 120) return 2;
    if (pingMs < 180) return 3;
    return 4;
  }

  // ----- shared saves -----------------------------------------------------------

  saveContext() {
    const ra = config.retroarchCmd(this.cfg);
    return { ra, cfgFile: raSetup.configPath(ra) };
  }

  async saveRoot() {
    const { ra, cfgFile } = this.saveContext();
    return savesLib.savesRoot(ra, await raSetup.readSettings(cfgFile));
  }

  /** Buddy asks about our save for a game. */
  async lookupSave(romSha) {
    if (!this.cfg.shareSaves) return null;
    const rom = await this.library.findRomBySha(romSha);
    if (!rom) return null;
    const save = await savesLib.findSave(this.library.romPath(rom), await this.saveRoot());
    return save ? { path: save.path, info: await savesLib.describe(save) } : null;
  }

  /** Before hosting: if the buddy has a newer save for this game, use theirs (ours is backed up). */
  async pullNewerSave(rom) {
    if (!this.cfg.shareSaves || this.buddy.status !== 'online') return null;
    const client = this.client();
    let theirs;
    try {
      theirs = await client.getJson(`/api/save/${rom.sha256}`);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null; // no save, or an older app
      throw err;
    }
    const romFull = this.library.romPath(rom);
    const root = await this.saveRoot();
    const mineRaw = await savesLib.findSave(romFull, root);
    const mine = await savesLib.describe(mineRaw);
    if (!savesLib.theirsIsNewer(mine, theirs)) return null;
    const dest = mineRaw ? mineRaw.path : savesLib.targetPath(romFull, root, theirs.rel);
    const part = `${dest}.part`;
    await require('fs').promises.mkdir(path.dirname(dest), { recursive: true });
    const res = await client.open(`/files/save/${rom.sha256}`);
    const chunks = [];
    for await (const c of res) chunks.push(c);
    const data = Buffer.concat(chunks);
    if (require('crypto').createHash('sha256').update(data).digest('hex') !== theirs.sha256) {
      throw new Error('Their save arrived corrupted; keeping yours');
    }
    await require('fs').promises.writeFile(part, data);
    const backup = await backupExisting(dest);
    await require('fs').promises.rename(part, dest);
    const who = this.buddy.nickname || 'your buddy';
    this.log(`Using ${who}'s newer save for ${rom.path} (saved ${savesLib.ageText(theirs.age_ms)})${backup ? `; yours was kept as ${path.basename(backup)}` : ''}`);
    return { dest, backup };
  }

  // ----- connection check & compatibility -------------------------------------

  /** Buddy asked to test our netplay port: listen on it briefly (RetroArch does while hosting). */
  async openNetplayProbe() {
    const port = this.cfg.netplayPort;
    if (this.hosting) return { listening: true, port, hosting: true };
    if (this.testListener) this.testListener.close();
    const l = await netcheck.openTestListener(port);
    this.testListener = l.listening ? l : null;
    return l.listening ? { listening: true, port } : { listening: false, port, error: l.error };
  }

  /**
   * Ping + both directions of the netplay port:
   *  toBuddy:   can you connect to their netplay port (needed when they host)?
   *  fromBuddy: can they connect to yours (needed when you host)?
   */
  async checkConnection() {
    if (this.connCheck && this.connCheck.running) throw new Error('Already checking');
    const client = this.client();
    this.connCheck = { running: true };
    this.emitState();
    const result = { running: false, at: Date.now(), relay: this.cfg.connectionMode === 'relay' };
    const oldVersion = 'Ask your buddy to update RetroConnect to test this.';
    try {
      result.ping = await netcheck.measurePing(client);
      if (!result.relay) {
        // You -> buddy
        try {
          const probe = await client.getJson('/api/netplay-probe');
          result.toBuddy = probe.listening
            ? await netcheck.tcpReachable(this.cfg.peerAddress, probe.port || this.cfg.netplayPort)
            : { reachable: false, error: `their side couldn't listen: ${probe.error}` };
          result.toBuddy.port = probe.port;
        } catch (err) {
          result.toBuddy = { reachable: false, error: err instanceof HttpError && err.status === 404 ? oldVersion : err.message };
        }
        // Buddy -> you
        let mine = null;
        if (!this.hosting) {
          mine = await netcheck.openTestListener(this.cfg.netplayPort);
          if (!mine.listening) result.fromBuddy = { reachable: false, error: `couldn't listen here: ${mine.error}` };
        }
        if (!result.fromBuddy) {
          try {
            result.fromBuddy = await client.getJson(`/api/probe-back?port=${this.cfg.netplayPort}`);
          } catch (err) {
            result.fromBuddy = { reachable: false, error: err instanceof HttpError && err.status === 404 ? oldVersion : err.message };
          }
        }
        if (mine && mine.close) mine.close();
        result.fromBuddy.port = this.cfg.netplayPort;
      }
      const p = result.ping;
      this.log(`Connection check: ${p.median} ms ping (${p.quality})${result.relay ? '' : `; join them: ${result.toBuddy.reachable ? 'ok' : 'blocked'}; they join you: ${result.fromBuddy.reachable ? 'ok' : 'blocked'}`}`);
    } catch (err) {
      result.error = err.message;
    }
    this.connCheck = result;
    this.emitState();
    if (result.error) throw new Error(result.error);
    return result;
  }

  /**
   * "Are my ports open from the internet?" for whoever hosts in Direct mode,
   * without needing the buddy: make sure something is listening on both ports,
   * then have an outside service try to connect to this PC's internet address.
   */
  async checkMyPorts() {
    if (this.portCheck && this.portCheck.running) throw new Error('Already checking');
    this.portCheck = { running: true };
    this.emitState();
    const result = { running: false, at: Date.now(), ports: [] };
    const temp = [];
    try {
      const { address } = await this.publicAddress();
      result.publicIp = address;
      const wanted = [
        { port: this.cfg.syncPort, purpose: 'file sync (RetroConnect)' },
        { port: this.cfg.netplayPort, purpose: 'netplay (RetroArch)' },
      ];
      for (const w of wanted) {
        // Already served: the sync server (while sharing/hosting) or RetroArch (while hosting).
        const busy = (w.port === this.cfg.syncPort && this.server) || (w.port === this.cfg.netplayPort && this.hosting);
        if (busy) { w.listening = true; continue; }
        const l = await netcheck.openTestListener(w.port, 40000);
        w.listening = l.listening;
        if (l.listening) temp.push(l); else w.error = l.error;
      }
      const open = await netcheck.checkPortsFromInternet(this.fetchImpl, address, wanted.map((w) => w.port));
      for (const w of wanted) result.ports.push({ ...w, open: Boolean(open[w.port]) });
      this.log(`Port check from the internet (${address}): ${result.ports.map((p) => `${p.port} ${p.open ? 'open' : 'closed'}`).join(', ')}`);
    } catch (err) {
      result.error = err.message;
    } finally {
      for (const l of temp) l.close();
    }
    this.portCheck = result;
    this.emitState();
    if (result.error) throw new Error(`Couldn't check your ports: ${result.error}`);
    return result;
  }

  /** Before joining: RetroArch/core/app versions on both sides. */
  async joinCompat(session) {
    const out = { startedAt: session.started_at, warnings: [] };
    const mine = this.raVersion;
    const theirs = session.retroarch_version;
    out.retroarch = { mine, theirs, match: !mine || !theirs || mine === theirs };
    if (!out.retroarch.match) {
      out.warnings.push({
        kind: 'retroarch',
        text: `Different RetroArch versions: ${session.host_nickname} has ${theirs}, you have ${mine}. Matching versions avoids desyncs.`,
        fix: platforms.osName() === 'windows' || process.env.RETROCONNECT_ALLOW_RA_INSTALL === '1' ? { action: 'match-retroarch', version: theirs } : null,
      });
    }
    try {
      if (session.platform === this.library.platformTag && session.core) {
        const local = await this.library.findCore(session.core.name);
        if (local && local.sha256 !== session.core.sha256) {
          out.warnings.push({ kind: 'core', text: `Your ${session.core.name.replace(/_libretro$/, '')} differs from theirs. Joining swaps in their copy (yours is kept as .old).` });
        }
      }
    } catch { /* core check is best-effort */ }
    const app = this.buddy && this.buddy.appVersion;
    if (app && app !== this.version) {
      out.warnings.push({ kind: 'app', text: `${session.host_nickname} is on RetroConnect ${app}, you're on ${this.version}. Newer features may only work once you both update.` });
    }
    return out;
  }

  // ----- videos & watching together ---------------------------------------------

  async myVideos() {
    const r = await this.videos.list({ fresh: true });
    return { dir: r.dir, unplayable: r.unplayable, videos: r.videos.map(({ id, name, size, mtime }) => ({ id, name, size, mtime })) };
  }

  async buddyVideos() {
    try {
      return videos.cleanVideoList(await this.client().getJson('/api/videos'));
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return { videos: [], unplayable: 0, old: true };
      throw err;
    }
  }

  // ----- making videos play (wrong sound/picture format) -----------------------

  ffmpegPath() {
    return this.ffmpegOverride || mediafix.findFfmpeg(this.toolsDir);
  }

  /**
   * Does our video play as is? { fix: null|'audio'|'all', why, audio, video }
   * or { unknown: true, needFfmpeg: true } when there's no ffmpeg to check with.
   */
  async videoInfo(id) {
    const v = await this.videos.lookup(id);
    if (!v) throw new Error("That video isn't in your videos folder any more");
    const key = `${v.id}`;
    if (this.videoInfoCache.has(key)) return this.videoInfoCache.get(key);
    if (this.mpvExe) {
      // The bundled player plays every format, so nothing needs fixing; it just tells us the details.
      const d = await mpvLib.probe({ exe: this.mpvExe, tmpDir: path.join(this.dataDir, 'tmp'), file: v.path });
      const info = { fix: null, why: null, ...d };
      this.videoInfoCache.set(key, info);
      return info;
    }
    const ffmpeg = this.ffmpegPath();
    if (!ffmpeg) return { unknown: true, needFfmpeg: true };
    const a = await mediafix.probe(ffmpeg, v.path);
    const info = { fix: a.fix, why: a.why, audio: a.audio, video: a.video, duration: a.duration };
    this.videoInfoCache.set(key, info);
    return info;
  }

  /** The same, asked of our buddy's app for one of their videos. */
  async buddyVideoInfo(id) {
    try {
      const r = await this.client().getJson(`/api/video-info/${id}`);
      const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x < 1e7 ? x : 0);
      const codec = (x) => (typeof x === 'string' && /^[a-z0-9_.-]{1,40}$/i.test(x) ? x.toLowerCase() : null);
      return {
        fix: r.fix === 'audio' || r.fix === 'all' ? r.fix : null,
        why: typeof r.why === 'string' ? r.why.slice(0, 300) : null,
        unknown: Boolean(r.unknown),
        duration: num(r.duration), width: num(r.width), height: num(r.height), channels: num(r.channels),
        video: codec(Array.isArray(r.video) ? r.video[0] : r.video), audio: codec(Array.isArray(r.audio) ? r.audio[0] : r.audio),
      };
    } catch {
      return { unknown: true };
    }
  }

  /** Convert one of our videos so it plays with sound (downloads ffmpeg first if needed). */
  async fixVideo(id) {
    if (this.watch && this.watch.video.id === id) throw new Error('Stop watching together first, then fix it');
    return this.withBusy('Fixing video', async () => {
      const v = await this.videos.lookup(id);
      if (!v) throw new Error("That video isn't in your videos folder any more");
      let ffmpeg = this.ffmpegPath();
      if (!ffmpeg) {
        this.log('Getting ffmpeg (used to convert videos), about 100 MB');
        const ri = require('./retroarch-installer');
        ffmpeg = await mediafix.installFfmpeg(this.toolsDir, {
          download: (url, dest, onP) => ri.download(url, dest, onP, this.fetchImpl || globalThis.fetch),
          extract: (zip, dest) => ri.extract(zip, dest),
          onProgress: (p) => this.progress({ label: p.label, done: p.done || 0, total: p.total || 1 }),
        });
      }
      const a = await mediafix.probe(ffmpeg, v.path);
      if (!a.fix) {
        this.videoInfoCache.delete(v.id);
        return { name: v.name, already: true };
      }
      const label = a.fix === 'all' ? `Converting ${path.basename(v.name)}` : `Fixing the sound in ${path.basename(v.name)}`;
      this.log(`${label} (${a.why})`);
      const out = await mediafix.fix(ffmpeg, v.path, {
        mode: a.fix,
        duration: a.duration,
        remove: this.trash,
        onProgress: (f) => this.progress({ label, done: Math.round(f * 1000), total: 1000 }),
      });
      this.videoInfoCache.delete(v.id);
      this.videos.cache = null;
      const list = await this.videos.list({ fresh: true });
      const fixed = list.videos.find((x) => x.path === out);
      this.log(`Fixed ${path.basename(out)}. The original is in the Recycle Bin.`);
      return { name: fixed ? fixed.name : path.basename(out), id: fixed ? fixed.id : null, mode: a.fix };
    });
  }

  /** One of our shared videos, by id ({ path, type, size }), or null. */
  async videoFile(id) {
    return this.videos.lookup(String(id));
  }

  /**
   * What a video is, from its name: { kind, title, year, show, season, episode, wiki }.
   * wiki = { title, description, text, url, poster (data: URL) } from Wikipedia, or null.
   */
  async videoAbout(name) {
    const parsed = videoinfo.parseVideoName(String(name || '').slice(0, 500));
    const key = videoinfo.videoKey(parsed);
    let hit = this.videoAbouts.get(key);
    if (!hit) {
      if (!this.videoAbouts.pending.has(key)) {
        this.videoAbouts.pending.set(key, videoinfo.lookupVideo(parsed, { fetchImpl: this.fetchImpl })
          .then(async (r) => {
            if (r && r.poster) r.posterFile = await this.fetchPoster(r.poster).catch(() => null);
            const value = r ? { ...r, text: r.text } : { text: null };
            this.videoAbouts.set(key, value);
            return value;
          })
          .finally(() => this.videoAbouts.pending.delete(key)));
      }
      hit = await this.videoAbouts.pending.get(key);
    }
    let wiki = null;
    if (hit && hit.text) {
      let poster = null;
      if (hit.posterFile) {
        const buf = await fs.promises.readFile(path.join(this.posterDir, hit.posterFile)).catch(() => null);
        if (buf) poster = `data:${/\.png$/i.test(hit.posterFile) ? 'image/png' : 'image/jpeg'};base64,${buf.toString('base64')}`;
      }
      wiki = { title: hit.title, description: hit.description, text: hit.text, url: hit.url, poster };
    }
    return { ...parsed, wiki };
  }

  /** Save a Wikipedia poster image; returns its file name in posterDir. */
  async fetchPoster(url) {
    if (!/^https:\/\/upload\.wikimedia\.org\//.test(url)) return null;
    const res = await this.fetchImpl(url, { headers: { 'User-Agent': describe.UA } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) return null;
    const name = `${crypto.createHash('sha256').update(url).digest('hex').slice(0, 24)}${/\.png$/i.test(url) ? '.png' : '.jpg'}`;
    await fs.promises.mkdir(this.posterDir, { recursive: true });
    await fs.promises.writeFile(path.join(this.posterDir, name), buf);
    return name;
  }

  buddyName() {
    return (this.buddy && this.buddy.nickname) || 'Your buddy';
  }

  /** What the window needs. */
  watchView() {
    const w = this.watch;
    const bw = this.buddyWatch;
    const invite = !w && bw && bw.leader ? {
      party: bw.party, by: bw.by || this.buddyName(),
      video: { id: bw.video.id, name: bw.video.name, where: bw.video.on === 'stream' ? 'stream' : bw.video.on === 'publisher' ? 'buddy' : 'me' },
    } : null;
    return {
      active: Boolean(w),
      party: w ? w.party : null,
      video: w ? w.video : null,
      leader: Boolean(w && w.leader),
      together: Boolean(w && this.together),
      playing: Boolean(w && w.playing),
      invite,
    };
  }

  /** Our state as the buddy sees it: "publisher" = on our PC. */
  watchPublic() {
    const w = this.watch;
    if (!w) return null;
    const position = w.playing ? w.position + (Date.now() - w.posAt) / 1000 : w.position;
    const pub = {
      party: w.party,
      video: { id: w.video.id, name: w.video.name, on: w.video.where === 'stream' ? 'stream' : w.video.where === 'me' ? 'publisher' : 'peer' },
      version: w.version,
      playing: w.playing,
      position: Math.max(0, position),
      leader: w.leader,
      by: this.cfg.nickname,
    };
    if (w.video.where === 'stream' && w.video.streamUrl) pub.video.streamUrl = w.video.streamUrl;
    return pub;
  }

  /** Start watching a video together; where is 'me' (our folder), 'buddy' (theirs), or 'stream'. */
  async watchStart(where, id, name, streamUrl) {
    if (!/^[0-9a-f]{24}$/.test(String(id)) || (where !== 'me' && where !== 'buddy' && where !== 'stream')) throw new Error('Pick a video first');
    if (where === 'me' && !(await this.videos.lookup(id))) throw new Error("That video isn't in your videos folder any more");
    const video = { id, name: String(name || ''), where };
    if (where === 'stream' && streamUrl) video.streamUrl = streamUrl;
    this.watch = {
      party: crypto.randomBytes(6).toString('hex'),
      video,
      version: 1, playing: false, position: 0, posAt: Date.now(), leader: true,
    };
    this.together = false;
    if (!this.server) await this.restartServer();
    this.startWatchPoll();
    this.log(`Invited ${this.buddyName()} to watch ${this.watch.video.name}`);
    this.emitState();
    return this.watchView();
  }

  /** Join the video our buddy invited us to. */
  async watchJoin() {
    const bw = this.buddyWatch;
    if (!bw || !bw.leader) throw new Error(`${this.buddyName()} isn't watching anything right now`);
    const where = bw.video.on === 'stream' ? 'stream' : bw.video.on === 'publisher' ? 'buddy' : 'me';
    const video = { id: bw.video.id, name: bw.video.name, where };
    if (where === 'stream' && bw.video.streamUrl) video.streamUrl = bw.video.streamUrl;
    this.watch = {
      party: bw.party,
      video,
      version: bw.version, playing: bw.playing, position: bw.position, posAt: Date.now(), leader: false,
    };
    this.together = true;
    if (!this.server) await this.restartServer();
    this.startWatchPoll();
    this.log(`Watching ${this.watch.video.name} with ${this.buddyName()}`);
    this.emitState();
    return { ...this.watchView(), position: bw.position };
  }

  watchLeave() {
    if (this.watch) this.log('Stopped watching together');
    this.watch = null;
    this.together = false;
    clearTimeout(this.watchTimer);
    this.watchTimer = null;
    this.emitState();
    return this.watchView();
  }

  /**
   * From our player: the position every second or so, and action=true when
   * the user pressed play/pause or seeked (that's what the buddy follows).
   */
  watchUpdate({ playing, position, action = false } = {}) {
    const w = this.watch;
    if (!w) return null;
    const pos = Number(position);
    if (Number.isFinite(pos) && pos >= 0) { w.position = pos; w.posAt = Date.now(); }
    if (action) {
      const theirs = this.buddyWatch && this.buddyWatch.party === w.party ? this.buddyWatch.version : 0;
      w.version = Math.max(w.version, theirs) + 1;
      w.playing = Boolean(playing);
    } else if (typeof playing === 'boolean' && !w.playing && playing) {
      // e.g. autoplay after joining: keep our idea of "playing" honest without starting a new action
      w.playing = playing;
    }
    return null;
  }

  startWatchPoll() {
    clearTimeout(this.watchTimer);
    const tick = async () => {
      if (!this.watch) return;
      try {
        const client = new HostClient(this.cfg.peerAddress, this.cfg.syncPort, this.cfg.sharedSecret, { timeoutMs: 2500 });
        const t0 = Date.now();
        const raw = await client.getJson('/api/watch');
        this.watchRtt = Date.now() - t0;
        this.noteBuddyWatch(videos.cleanWatch(raw), this.buddyName());
      } catch { /* a missed beat; try again */ }
      if (this.watch) this.watchTimer = setTimeout(tick, WATCH_POLL_MS);
    };
    this.watchTimer = setTimeout(tick, 0);
  }

  /** Handle the buddy's watch state (from the fast watch poll or the regular status poll). */
  noteBuddyWatch(bw, who) {
    const prev = this.buddyWatch;
    this.buddyWatch = bw;
    const w = this.watch;
    if (!w) {
      if (bw && bw.leader && bw.party !== this.invitedParty) {
        this.invitedParty = bw.party;
        this.log(`${who} wants to watch ${bw.video.name} with you`);
        this.emit('watchInvite', { from: bw.by || who, name: bw.video.name });
      }
      if ((prev && prev.party) !== (bw && bw.party)) this.emitState();
      return;
    }
    const inParty = Boolean(bw && bw.party === w.party);
    if (inParty !== this.together) {
      this.together = inParty;
      if (inParty) {
        this.log(`${who} joined`);
      } else if (!w.leader) {
        // Whoever started it stopped: it's over.
        this.log(`${who} stopped watching`);
        this.emit('watchEnded', { from: who });
        this.watch = null;
        clearTimeout(this.watchTimer);
        this.watchTimer = null;
      } else {
        this.log(`${who} left`);
      }
      this.emitState();
    }
    if (!inParty || !this.watch) return;
    // The newer action wins; on a tie the leader's choice stands.
    const theirsWins = bw.version > w.version || (bw.version === w.version && bw.leader && !w.leader && bw.playing !== w.playing);
    const ahead = (this.watchRtt || 0) / 2000; // their position is this old when we see it
    if (theirsWins) {
      w.version = bw.version;
      w.playing = bw.playing;
      w.position = bw.position + (bw.playing ? ahead : 0);
      w.posAt = Date.now();
      this.emit('watchApply', { playing: w.playing, position: w.position, video: w.video });
      this.emitState();
    } else if (!w.leader && bw.leader && bw.playing && w.playing) {
      this.emit('watchSync', { position: bw.position + ahead });
    }
  }

  // ----- sending files ----------------------------------------------------------

  receiveDir() {
    return this.cfg.receiveDir || path.join(this.downloadsDir, 'RetroConnect');
  }

  filesState() {
    const saved = this.received.saved;
    const dismissed = new Set(this.received.dismissed);
    return {
      outbox: this.outbox.publicList(),
      incoming: this.incoming.map((i) => ({ ...i, savedTo: saved[i.id] || null, dismissed: dismissed.has(i.id) })),
      receiveDir: this.receiveDir(),
    };
  }

  saveReceived() {
    // Keep the record small: only ids the buddy still offers, plus the last 500.
    const keep = (id) => this.incoming.some((i) => i.id === id);
    const saved = Object.entries(this.received.saved);
    this.received.saved = Object.fromEntries(saved.filter(([id], n) => keep(id) || n >= saved.length - 500));
    this.received.dismissed = this.received.dismissed.filter((id, n, all) => keep(id) || n >= all.length - 500);
    transfer.writeJson(this.receivedFile, this.received);
  }

  noteIncoming(list, who) {
    const known = new Set(this.incoming.map((i) => i.id));
    const fresh = list.filter((i) => !known.has(i.id) && !this.received.saved[i.id] && !this.received.dismissed.includes(i.id));
    const changed = JSON.stringify(list) !== JSON.stringify(this.incoming);
    this.incoming = list;
    if (fresh.length && this.incomingSeeded) {
      const what = fresh.length === 1 ? fresh[0].name : `${fresh.length} files`;
      this.log(`${who} wants to send you ${what}`);
      this.emit('files', { from: who, count: fresh.length, names: fresh.map((i) => i.name) });
    }
    this.incomingSeeded = true; // don't announce what was already waiting at startup as "new"
    if (changed) this.emitState();
  }

  async addToOutbox(paths) {
    if (!Array.isArray(paths) || !paths.length) return this.filesState();
    await this.withBusy('Preparing files', () => this.outbox.add(paths, { onProgress: (p) => this.progress(p) }));
    if (!this.server) await this.restartServer();
    this.log(`Ready to send ${this.outbox.items.length} file(s) to your buddy`);
    this.emitState();
    return this.filesState();
  }

  async removeFromOutbox(ids) {
    this.outbox.remove(Array.isArray(ids) ? ids.map(String) : []);
    if (!this.outbox.items.length && this.server && !this.cfg.shareLibrary && !this.hosting && !this.mySuggestion) await this.restartServer();
    this.emitState();
    return this.filesState();
  }

  dismissIncoming(ids) {
    for (const id of ids || []) if (!this.received.dismissed.includes(id)) this.received.dismissed.push(String(id));
    this.saveReceived();
    this.emitState();
    return this.filesState();
  }

  /** Download files our buddy offered (by id), into the receive folder. */
  async receiveFiles(ids) {
    const want = new Set(ids || []);
    const items = this.incoming.filter((i) => want.has(i.id));
    if (!items.length) throw new Error("Those files aren't offered any more. Ask your buddy to add them again.");
    return this.withBusy('Receiving files', async () => {
      const client = this.client();
      const dir = this.receiveDir();
      const total = items.reduce((a, i) => a + i.size, 0);
      let before = 0;
      const saved = [];
      for (const item of items) {
        const { dest, already } = await transfer.destFor(dir, item.name, item.sha256);
        if (!already) {
          await downloadFromHost(client, 'send', item.sha256, item.size, dest, item.name,
            (p) => this.progress({ label: `Receiving ${item.name}`, done: before + p.done, total: total || 1 }));
        }
        before += item.size;
        this.received.saved[item.id] = dest;
        this.received.dismissed = this.received.dismissed.filter((d) => d !== item.id);
        saved.push(dest);
        this.saveReceived();
        this.emitState();
      }
      this.progress({ label: 'Receiving files', done: 1, total: 1, count: true });
      this.log(`Saved ${saved.length} file(s) to ${dir}`);
      return { saved, dir };
    });
  }

  // ----- controllers ----------------------------------------------------------

  /** The window reports the controllers it can see (browser Gamepad API). */
  async reportPads(list) {
    const pads = (Array.isArray(list) ? list : []).slice(0, 8)
      .map((g) => ({ index: Number(g.index) || 0, ...raSetup.classifyController(String(g.id || ''), String(g.mapping || '')) }));
    this.livePads = pads;
    if (pads.length) {
      // Remember them, so Host/Join still know your controller even if the
      // window hasn't seen a button press since it opened.
      this.padData.known = pads.map(({ index, ...p }) => p);
      this.savePadData();
    }
    return this.refreshControllers();
  }

  savePadData() {
    try {
      require('fs').mkdirSync(this.dataDir, { recursive: true });
      require('fs').writeFileSync(this.padsFile, JSON.stringify(this.padData, null, 2));
    } catch (err) {
      this.log(`Couldn't save controller info: ${err.message}`, 'warn');
    }
  }

  currentPads() {
    return this.livePads.length ? this.livePads : this.padData.known;
  }

  /** Work out the driver and check/create a RetroArch profile for each controller. */
  async refreshControllers() {
    const ra = config.retroarchCmd(this.cfg);
    const pads = this.currentPads();
    const driver = raSetup.chooseDriver(pads);
    const cfgValues = await raSetup.readSettings(raSetup.configPath(ra));
    const dir = raSetup.autoconfigDir(ra, cfgValues);
    let report = [];
    try {
      report = await raSetup.ensureProfiles(pads, driver, dir, { write: ra.length > 0 });
    } catch (err) {
      this.log(`Couldn't check controller profiles: ${err.message}`, 'warn');
      report = pads.map((p) => ({ ...p, profile: { status: 'unknown' } }));
    }
    for (const r of report) {
      const before = this.ctrl && this.ctrl.pads.find((p) => p.key === r.key);
      if (r.profile.status === 'created' && !(before && before.profile.status === 'created')) {
        this.log(`Created a RetroArch controller profile for ${r.name}`);
      }
    }
    this.ctrl = { live: this.livePads.length > 0, driver, autoconfigDir: dir, pads: report, assign: this.padData.assign };
    this.emitState();
    return this.ctrl;
  }

  /** Put a controller on a player number for local play (null = automatic). */
  async assignPad(key, player) {
    const assign = { ...this.padData.assign };
    for (const k of Object.keys(assign)) if (assign[k] === player) delete assign[k];
    if (player) assign[key] = player; else delete assign[key];
    this.padData.assign = assign;
    this.savePadData();
    return this.refreshControllers();
  }

  /**
   * Extra RetroArch settings for this launch: controller driver, players, and
   * what swapping players needs. No fixed netplay port is requested
   * (netplay_request_device_pN), because a request sticks: after a swap
   * RetroArch would put everyone back where they asked to be. Instead whoever
   * steps in first gets Player 1, so a host who wants to be Player 2 starts
   * out watching and steps in once their buddy has joined.
   */
  async launchOverrides({ startWatching = false } = {}) {
    let report = this.ctrl;
    try { report = await this.refreshControllers(); } catch { /* use what we have */ }
    const out = {
      input_autodetect_enable: 'true',
      ...raSetup.netplaySlotSettings(null),
      netplay_start_as_spectator: startWatching ? 'true' : 'false',
      network_cmd_enable: 'true', // NETPLAY_GAME_WATCH for swapping players (localhost UDP)
      network_cmd_port: String(netplayControl.DEFAULT_CMD_PORT),
      frontend_log_level: '1', // the log RetroConnect follows: INFO and up is enough
    };
    const lag = this.lagInfo();
    if (lag.frames !== null) {
      out.netplay_input_latency_frames_min = String(lag.frames);
      out.netplay_input_latency_frames_range = String(lag.range);
    }
    if (report && report.driver) out.input_joypad_driver = report.driver;
    if (report && Object.keys(this.padData.assign).length) Object.assign(out, raSetup.reservationSettings(report.pads, this.padData.assign));
    return out;
  }

  // ----- player numbers during a game (swap players) --------------------------
  //
  // Both apps follow their own RetroArch's log. The host runs a swap: everyone
  // steps out to watch, then whoever should be Player 1 steps back in first
  // (RetroArch gives the lowest free port). The guest's app follows the host's
  // instructions from GET /api/swap, and asks for a swap with ?request=1.

  startNetplayLog() {
    this.stopNetplayLog();
    const file = path.join(os.tmpdir(), `retroconnect-ra-${process.pid}-${Date.now()}.log`);
    this.netplay = new netplayControl.NetplayLog(file);
    this.netplay.on('change', (s) => {
      this.log(s.me ? `You're Player ${s.me}` : 'You\'re watching (not playing)');
      this.emitState();
    });
    return file;
  }

  stopNetplayLog() {
    if (!this.netplay) return;
    this.netplay.close();
    const file = this.netplay.file;
    this.netplay = null;
    clearInterval(this.swapFollowTimer);
    this.swapFollowTimer = null;
    setTimeout(() => require('fs').rm(file, { force: true }, () => {}), 2000);
  }

  setNetplayPlaying(want, opts = {}) {
    if (!this.netplay) throw new Error('No game running');
    return netplayControl.setPlaying(this.netplay, want, { send: this.netplaySend, ...opts });
  }

  /** What the UI shows: your player number and whether a swap is running. */
  netplayState() {
    if (!this.netplay || (!this.hosting && !this.playing)) return null;
    return { me: this.netplay.me, other: this.netplay.otherPort(), swapping: Boolean(this.swapRunning || this.swapAsked) };
  }

  /** Tell the guest's app to play or watch (it polls /api/swap). */
  publishGuest(mode) {
    this.swapState = { seq: (this.swapState ? this.swapState.seq : 0) + 1, guest: mode };
  }

  /** Swap Player 1 and Player 2. On the guest's side this asks the host to do it. */
  async swapPlayers() {
    if (this.playing && !this.hosting) {
      if (!this.netplay) throw new Error('No game running');
      this.swapAsked = true; // sent with the next /api/swap poll
      this.emitState();
      return { requested: true };
    }
    if (!this.hosting || !this.netplay) throw new Error('Start a game first');
    if (this.swapRunning) throw new Error('Already swapping players');
    const log = this.netplay;
    log.poll();
    if (![...log.others.keys()].length) throw new Error(`${this.buddy.nickname || 'Your buddy'} hasn't joined the game yet`);
    this.swapRunning = true;
    this.emitState();
    const othersOut = (s) => !Object.values(s.others).some(Boolean);
    try {
      const hostWasP1 = log.me === 1;
      // 1. Everyone steps out.
      this.publishGuest('spectate');
      await this.setNetplayPlaying(false);
      await log.waitFor(othersOut);
      // 2. The new Player 1 steps in first, then the other.
      if (hostWasP1) {
        this.publishGuest('play');
        await log.waitFor((s) => Object.values(s.others).includes(1));
        await this.setNetplayPlaying(true);
      } else {
        await this.setNetplayPlaying(true);
        this.publishGuest('play');
        await log.waitFor((s) => Object.values(s.others).some(Boolean));
      }
      this.log(`Swapped players: you're Player ${log.me} now`);
      return log.snapshot();
    } catch (err) {
      // Don't leave anyone stuck watching.
      this.publishGuest('play');
      try { await this.setNetplayPlaying(true, { timeoutMs: 5000 }); } catch { /* best effort */ }
      throw new Error(`Couldn't swap players: ${err.message}`);
    } finally {
      this.swapRunning = false;
      this.emitState();
    }
  }

  /** GET /api/swap from the guest's app: the current instruction, and maybe a swap request. */
  onSwapPoll(request) {
    if (!this.hosting) return { error: 'not hosting' };
    if (request && !this.swapRunning) {
      this.swapPlayers().catch((err) => this.log(err.message, 'warn'));
    }
    return { ...(this.swapState || { seq: 0, guest: 'play' }), swapping: Boolean(this.swapRunning) };
  }

  /** Guest: follow the host's play/watch instructions while the game runs. */
  followHostSwaps(client, intervalMs = 700) {
    clearInterval(this.swapFollowTimer);
    let lastSeq = 0;
    let busy = false;
    this.swapAsked = false;
    this.swapFollowTimer = setInterval(async () => {
      if (busy || !this.netplay) return;
      busy = true;
      try {
        const ask = this.swapAsked;
        const r = await client.getJson(`/api/swap${ask ? '?request=1' : ''}`);
        if (ask) { this.swapAsked = false; this.emitState(); }
        if (r && r.seq > lastSeq) {
          lastSeq = r.seq;
          await this.setNetplayPlaying(r.guest === 'play');
        }
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) {
          // The host's app predates swapping players: stop asking.
          clearInterval(this.swapFollowTimer);
          if (this.swapAsked) this.log('Your buddy needs to update RetroConnect to swap players', 'warn');
          this.swapAsked = false;
          this.emitState();
        }
      } finally {
        busy = false;
      }
    }, intervalMs);
    this.swapFollowTimer.unref();
  }

  // ----- suggestions & Discord ------------------------------------------------

  /** Tell your buddy "let's play this". Shows up as a banner in their app. */
  async suggest(sha256) {
    const local = await this.library.manifest();
    let rom = local.roms.find((r) => r.sha256 === sha256);
    if (!rom && this.buddyManifest) rom = this.buddyManifest.roms.find((r) => r.sha256 === sha256);
    if (!rom) throw new Error('That game isn\'t in either library anymore');
    if (!this.cfg.sharedSecret) throw new Error('Set up a shared secret first (Settings)');
    const suggestion = {
      id: `${Date.now()}-${++this.suggestionSeq}`,
      rom: { path: rom.path, sha256: rom.sha256, size: rom.size },
      from: this.cfg.nickname,
      at: Date.now(),
    };
    this.mySuggestion = suggestion;
    // Your buddy reads suggestions from your server, so make sure it's running
    // even if "share my library" is off.
    if (!this.server) await this.restartServer();
    if (!this.server) {
      this.mySuggestion = null;
      throw new Error(`Can't send the suggestion: ${this.serverError}`);
    }
    this.server.suggestion = suggestion;
    this.log(`Suggested ${rom.path} to ${this.buddy.nickname || 'your buddy'}`);
    this.emitState();
    return this.mySuggestion;
  }

  clearSuggestion() {
    const had = this.mySuggestion;
    if (this.server) this.server.suggestion = null;
    this.mySuggestion = null;
    // Stop a server that only ran for the suggestion.
    if (had && this.server && !this.cfg.shareLibrary && !this.hosting) this.restartServer().then(() => this.emitState());
    this.emitState();
  }

  /** Your Discord link, or your buddy's if you haven't set one. */
  discordLink() {
    if (this.cfg.discordUrl) return { url: this.cfg.discordUrl, from: 'you' };
    if (this.buddy && this.buddy.discordUrl) return { url: this.buddy.discordUrl, from: this.buddy.nickname };
    return null;
  }

  // ----- app updates ----------------------------------------------------------

  // Where updates come from: a custom link from Settings, else the built-in
  // link, else the repo's GitHub Releases. Returns a label for the UI.
  updateFeed() {
    const url = this.cfg.updateFeedUrl || this.updateFeedDefault || '';
    if (url) return url;
    return updater.isGithubRepo(this.githubRepo) ? `github.com/${this.githubRepo}/releases` : '';
  }

  async checkForUpdates(channel = this.updateChannel) {
    if (this.busy === 'Downloading update') return this.update;
    if (!['stable', 'beta'].includes(channel)) throw new Error('Unknown update channel');
    const feedUrl = this.cfg.updateFeedUrl || this.updateFeedDefault || '';
    if (feedUrl && channel !== updater.channelFor(this.version)) throw new Error('Clear your custom update link first');
    const request = ++this.checkSequence;
    const before = this.update;
    this.updateChannel = channel;
    this.update = { checking: true, channel };
    this.emitState();
    try {
      const result = await updater.checkForUpdate({
        feedUrl, githubRepo: this.githubRepo, currentVersion: this.version, channel, fetchImpl: this.fetchImpl,
      });
      if (request !== this.checkSequence) return this.update;
      if (before?.downloaded && before.latest === result.latest && before.asset?.url === result.asset?.url
          && before.asset?.sha256 === result.asset?.sha256) result.downloaded = before.downloaded;
      this.update = result;
      if (result.available) this.log(`RetroConnect ${result.latest} is available`);
    } catch (err) {
      if (request !== this.checkSequence) return this.update;
      this.update = { configured: true, channel, error: err.message, checkedAt: Date.now() };
      throw err;
    } finally {
      if (request === this.checkSequence) this.emitState();
    }
    return this.update;
  }

  // ----- RetroArch setup assistant -------------------------------------------

  async retroarchSetupInfo() {
    const file = raSetup.configPath(config.retroarchCmd(this.cfg));
    const current = await raSetup.readSettings(file);
    const installed = new Set((await this.library.scanCores()).map((c) => c.name));
    return {
      configFile: file,
      configExists: Object.keys(current).length > 0,
      current: Object.fromEntries(Object.keys(raSetup.recommendedSettings({ controllerKind: 'xbox' }))
        .map((k) => [k, current[k] ?? null])),
      systemDir: raSetup.systemDir(file, current),
      installedCores: [...installed],
      systems: await Promise.all(raSetup.SYSTEMS.map(async (s) => ({
        ...s,
        installed: installed.has(s.core),
        bios: s.bios ? await raSetup.biosStatus(raSetup.systemDir(file, current), s.bios) : null,
      }))),
    };
  }

  async _systemDir() {
    const cfgFile = raSetup.configPath(config.retroarchCmd(this.cfg));
    const settings = await raSetup.readSettings(cfgFile);
    return raSetup.systemDir(cfgFile, settings);
  }

  async assertBiosPresent(coreName) {
    const req = BIOS_REQS[coreName];
    if (!req) return;
    const sysDir = await this._systemDir();
    let ok = false;
    if (req.check) {
      ok = await req.check(sysDir);
    } else {
      let names = [];
      try { names = (await fs.promises.readdir(sysDir)).map((n) => n.toLowerCase()); } catch {}
      ok = req.files.some((f) => names.includes(f.toLowerCase()));
    }
    if (!ok) throw new Error(`${req.label} games need a BIOS to run. Use "Install BIOS files" in Settings → Cores, or ${req.hint}`);
  }

  async installBios() {
    return this.withBusy('Installing BIOS files', async () => {
      const sysDir = await this._systemDir();
      const cores = new Set(Object.values(this.cfg.coreMap || {}));
      const needed = [];
      for (const [core, req] of Object.entries(BIOS_REQS)) {
        if (!cores.has(core) || !req.downloads) continue;
        let ok = false;
        if (req.check) {
          ok = await req.check(sysDir);
        } else {
          let names = [];
          try { names = (await fs.promises.readdir(sysDir)).map((n) => n.toLowerCase()); } catch {}
          ok = req.files.some((f) => names.includes(f.toLowerCase()));
        }
        if (!ok) needed.push({ core, req });
      }
      if (!needed.length) { this.log('All BIOS files are already installed'); return { installed: [] }; }
      const installed = [];
      const failed = [];
      const total = needed.reduce((n, e) => n + e.req.downloads.length, 0);
      let done = 0;
      for (const { req } of needed) {
        for (const dl of req.downloads) {
          done++;
          this.progress({ label: `Downloading ${req.label} BIOS`, done, total, count: true });
          const dest = path.join(sysDir, ...(dl.subdir ? [dl.subdir] : []), dl.dest);
          if (fs.existsSync(dest)) { installed.push(dl.dest); continue; }
          try {
            await fs.promises.mkdir(path.dirname(dest), { recursive: true });
            const res = await (this.fetchImpl || globalThis.fetch)(dl.url);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const buf = Buffer.from(await res.arrayBuffer());
            await fs.promises.writeFile(dest, buf);
            installed.push(dl.dest);
            this.log(`Installed ${req.label} BIOS: ${dl.dest}`);
          } catch (err) {
            failed.push(dl.dest);
            this.log(`Failed to download ${dl.dest}: ${err.message}`, 'warn');
          }
        }
      }
      this.progress({ label: 'Installing BIOS files', done: total, total, count: true });
      if (failed.length) throw new Error(`Couldn't download: ${failed.join(', ')}. Check your internet and try again.`);
      return { installed };
    });
  }

  assertRetroArchClosed() {
    if (this.hosting || this.playing || this.launching) throw new Error('Close RetroArch (finish your game) first');
  }

  async applyRetroArchSettings(opts = {}) {
    this.assertRetroArchClosed();
    const report = await this.refreshControllers();
    // The detected controllers decide the driver and player slots.
    const changes = {
      ...raSetup.recommendedSettings({ ...opts, controllerKind: null }),
      ...(report.driver ? { input_joypad_driver: report.driver } : {}),
      ...(Object.keys(this.padData.assign).length ? raSetup.reservationSettings(report.pads, this.padData.assign) : {}),
    };
    const file = raSetup.configPath(config.retroarchCmd(this.cfg));
    const r = await raSetup.applySettings(file, changes);
    this.log(`Updated RetroArch settings (${Object.keys(changes).length} changes) in ${file}`);
    return r;
  }

  async fixAudio() {
    this.assertRetroArchClosed();
    const changes = {
      video_threaded: 'true',
      audio_latency: '192',
      audio_driver: 'wasapi',
      audio_max_timing_skew: '0.100000',
    };
    const file = raSetup.configPath(config.retroarchCmd(this.cfg));
    const r = await raSetup.applySettings(file, changes);
    this.log('Applied audio fix settings to RetroArch');
    return r;
  }

  async installCores(coreNames) {
    return this.withBusy('Installing cores', () => this._installCores(coreNames));
  }

  async _installCores(coreNames) {
    const fetchCore = this.fetchCore || fetchCoreFromBuildbot;
    const installed = new Set((await this.library.scanCores()).map((c) => c.name));
    const todo = [...new Set(coreNames)].filter((n) => !installed.has(n));
    const failed = [];
    for (let i = 0; i < todo.length; i++) {
      this.progress({ label: `Installing cores (${i + 1} of ${todo.length})`, done: i, total: todo.length, percent: false, count: true });
      try {
        await fetchCore(todo[i], this.library.coresDir, (m) => this.log(m));
      } catch (err) {
        failed.push(todo[i]);
        this.log(`${todo[i]}: ${err.message}`, 'warn');
      }
    }
    this.progress({ label: 'Installing cores', done: todo.length, total: todo.length || 1, count: true });
    this.log(todo.length ? `Installed ${todo.length - failed.length} core(s)` : 'Those cores were already installed');
    if (failed.length) throw new Error(`Couldn't install: ${failed.join(', ')}. Try again, or use RetroArch's Online Updater.`);
    return { installed: todo.length - failed.length };
  }

  /**
   * Re-download every installed core from the libretro buildbot (the same
   * place RetroArch's Online Updater gets them). Cores that are already the
   * latest build are left untouched; replaced ones are kept as .old.
   */
  async updateCores() {
    this.assertRetroArchClosed();
    return this.withBusy('Updating cores', async () => {
      const fetchCore = this.fetchCore || fetchCoreFromBuildbot;
      const before = await this.library.scanCores();
      if (!before.length) throw new Error('No cores installed yet. Use RetroArch → "Set it all up for me" first.');
      const installed = new Set(before.map((c) => c.name));
      const missing = [...new Set(Object.values(this.cfg.coreMap || {}))].filter((n) => !installed.has(n));
      const total = before.length + missing.length;
      const failed = [];
      for (let i = 0; i < before.length; i++) {
        this.progress({ label: `Updating cores (${i + 1} of ${total})`, done: i, total, percent: false, count: true });
        try {
          await fetchCore(before[i].name, this.library.coresDir, (m) => this.log(m), { onlyIfChanged: true });
        } catch (err) {
          failed.push(before[i].name);
          this.log(`${before[i].name}: ${err.message}`, 'warn');
        }
      }
      for (let i = 0; i < missing.length; i++) {
        this.progress({ label: `Installing ${missing[i].replace(/_libretro$/, '')} (${before.length + i + 1} of ${total})`, done: before.length + i, total, percent: false, count: true });
        try {
          await fetchCore(missing[i], this.library.coresDir, (m) => this.log(m));
          this.log(`Installed ${missing[i].replace(/_libretro$/, '')}`);
        } catch (err) {
          failed.push(missing[i]);
          this.log(`${missing[i]}: ${err.message}`, 'warn');
        }
      }
      this.progress({ label: 'Updating cores', done: total, total, count: true });
      const after = new Map((await this.library.scanCores()).map((c) => [c.name, c.sha256]));
      const updated = before.filter((c) => after.has(c.name) && after.get(c.name) !== c.sha256).map((c) => c.name);
      const newlyInstalled = missing.filter((n) => after.has(n));
      const summary = [];
      if (updated.length) summary.push(`Updated ${updated.length} core(s): ${updated.map((n) => n.replace(/_libretro$/, '')).join(', ')}`);
      if (newlyInstalled.length) summary.push(`Installed ${newlyInstalled.length} new core(s): ${newlyInstalled.map((n) => n.replace(/_libretro$/, '')).join(', ')}`);
      this.log(summary.length ? summary.join('. ') : 'All your cores were already the latest');
      this.emitState();
      if (failed.length) throw new Error(`Couldn't update: ${failed.join(', ')}. Check your internet and try again.`);
      return { checked: before.length, updated, installed: newlyInstalled };
    });
  }

  /** The big button: RetroArch (if missing) + cores + settings. */
  async setUpEverything({ cores = [], settings = {} } = {}) {
    this.assertRetroArchClosed();
    if (!config.retroarchCmd(this.cfg).length) {
      if (!this.raLatest) await this.checkRetroArchLatest();
      await this.installRetroArch();
    }
    if (cores.length) await this.installCores(cores);
    await this.applyRetroArchSettings(settings);
    this.log('RetroArch is set up. Click "Test RetroArch" to try your controller.');
    return this.retroarchSetupInfo();
  }

  /** Open RetroArch's menu on its own, e.g. to check the controller is detected. */
  openRetroArch() {
    this.assertRetroArchClosed();
    const ra = config.retroarchCmd(this.cfg);
    if (!ra.length) throw new Error('Install RetroArch first');
    const { spawn } = require('child_process');
    const child = spawn(ra[0], ra.slice(1), { detached: true, stdio: 'ignore' });
    child.on('error', (err) => this.log(`Couldn't start RetroArch: ${err.message}`, 'error'));
    child.unref();
  }

  // ----- Tailscale ------------------------------------------------------------

  async refreshTailscale() {
    let next;
    try { next = await this.tailscale.status(); } catch (err) { next = { installed: false, state: 'Unknown', peers: [], error: err.message }; }
    const changed = JSON.stringify(next) !== JSON.stringify(this.ts);
    this.ts = next;
    if (changed) this.emitState();
    return next;
  }

  async checkTailscaleLatest() {
    this.tsLatest = await this.tailscale.latestInstaller();
    this.emitState();
    return this.tsLatest;
  }

  async installTailscale() {
    return this.withBusy('Installing Tailscale', async () => {
      const result = await this.tailscale.install({
        release: this.tsLatest,
        onProgress: (p) => this.progress(p),
        log: (m) => this.log(m),
      });
      // The service takes a moment to come up after install.
      for (let i = 0; i < 10; i++) {
        const st = await this.refreshTailscale();
        if (st.installed && st.state !== 'NotRunning') break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (this.cfg.connectionMode !== 'tailscale') await this.saveSettings({ connectionMode: 'tailscale' });
      return result;
    });
  }

  /** Sign in (browser) or join with a key. Resolves once connected. */
  async loginTailscale({ authKey = null } = {}) {
    if (this.tsLogin) {
      if (this.tsLogin.authUrl && !authKey) this.emit('openUrl', this.tsLogin.authUrl);
      throw new Error('Already signing in. Finish in your browser, or cancel first.');
    }
    if (authKey && !/^tskey-/.test(authKey.trim())) {
      throw new Error('That doesn\'t look like a Tailscale key (they start with "tskey-")');
    }
    this.tsLogin = { child: null, authUrl: null };
    this.log(authKey ? 'Joining your buddy\'s Tailscale network with their key' : 'Opening Tailscale sign-in in your browser');
    this.emitState();
    try {
      await this.tailscale.login(undefined, {
        authKey,
        onStart: (child) => { if (this.tsLogin) this.tsLogin.child = child; },
        onAuthUrl: (url) => {
          if (this.tsLogin) this.tsLogin.authUrl = url;
          this.emit('openUrl', url);
          this.emitState();
        },
      });
    } finally {
      this.tsLogin = null;
      await this.refreshTailscale();
      this.emitState(); // signingIn changed even if Tailscale's own status didn't
    }
    if (this.cfg.connectionMode !== 'tailscale') await this.saveSettings({ connectionMode: 'tailscale' });
    const me = this.ts.self;
    this.log(`Connected to Tailscale${me ? ` as ${me.name} (${me.ip})` : ''}`);
    return this.state();
  }

  cancelTailscaleLogin() {
    if (this.tsLogin && this.tsLogin.child) this.tsLogin.child.kill();
  }

  async startTailscale() {
    this.tailscale.startApp();
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if ((await this.refreshTailscale()).state !== 'NotRunning') break;
    }
    return this.state();
  }

  async useTailscalePeer(ip) {
    const peer = (this.ts.peers || []).find((p) => p.ip === ip);
    if (!peer) throw new Error('That device is no longer on your Tailscale network');
    await this.saveSettings({ peerAddress: peer.ip, connectionMode: 'tailscale' });
    this.log(`Your buddy is ${peer.name} (${peer.ip})`);
    return this.state();
  }

  // ----- invites ---------------------------------------------------------------

  /** One code for the buddy: the shared secret, an optional Tailscale key, my address. */
  makeInvite({ tsKey = null } = {}) {
    const ts = this.ts || {};
    const address = this.cfg.connectionMode === 'tailscale' && ts.self && ts.self.ip ? ts.self.ip : null;
    if (tsKey && !address) throw new Error('Connect this PC to Tailscale first');
    return invite.makeInvite({ secret: this.cfg.sharedSecret, tsKey: tsKey || null, address, nickname: this.cfg.nickname });
  }

  /**
   * The buddy's side: apply an invite (plus any first-run settings). Saves the
   * secret and the inviter's address, then installs and joins Tailscale with
   * the key in it.
   */
  async redeemInvite(code, extra = {}) {
    const inv = invite.parseInvite(code);
    const partial = { ...extra, sharedSecret: inv.secret };
    if (inv.tsKey) partial.connectionMode = 'tailscale';
    if (inv.address) partial.peerAddress = inv.address;
    await this.saveSettings(partial);
    this.log(`Invite accepted${inv.nickname ? ` from ${inv.nickname}` : ''}`);
    if (inv.tsKey) {
      let ts = await this.refreshTailscale();
      if (!ts.installed) {
        const canInstall = platforms.osName() === 'windows' || process.env.RETROCONNECT_ALLOW_TS_INSTALL === '1';
        if (!canInstall) throw new Error('Install Tailscale from tailscale.com, then paste the invite again');
        if (!this.tsLatest) await this.checkTailscaleLatest();
        await this.installTailscale();
        ts = this.ts;
      }
      if (ts.state === 'NotRunning') { await this.startTailscale(); ts = this.ts; }
      // Already on the inviter's network (e.g. pasted twice)? Then the key isn't needed.
      const already = ts.state === 'Running' && inv.address && (ts.peers || []).some((p) => p.ip === inv.address);
      if (!already) await this.loginTailscale({ authKey: inv.tsKey });
      if (inv.address) await this.saveSettings({ peerAddress: inv.address, connectionMode: 'tailscale' });
    }
    this.pollBuddy().catch(() => {});
    return this.state();
  }

  /**
   * Inviter's side: the buddy's app just made a request with our shared secret,
   * so its address is the buddy's. Saved only while no address is set yet.
   */
  noteBuddyAddress(remote) {
    const addr = String(remote || '').replace(/^::ffff:/, '');
    if (!addr || this.cfg.peerAddress || this.notingBuddy || /^127\.|^::1$/.test(addr)) return;
    this.notingBuddy = true;
    this.saveSettings({ peerAddress: addr })
      .then(() => { this.log(`Your buddy connected from ${addr}. Saved as their address.`); return this.pollBuddy(); })
      .catch(() => {})
      .finally(() => { this.notingBuddy = false; });
  }

  // ----- ROM patches (IPS / BPS / UPS) -------------------------------------------

  /** CRC32s of a library ROM's game data: the file's own, or each file in its zip. */
  async romCrcs(rom) {
    if (!/\.zip$/i.test(rom.path)) return rom.crc32 ? [rom.crc32] : [];
    this.zipCrcCache = this.zipCrcCache || new Map();
    if (!this.zipCrcCache.has(rom.sha256)) {
      let list = [];
      try { list = (await patcher.zipCrcs(this.library.romPath(rom))).map((e) => e.crc32); } catch { /* not a readable zip */ }
      this.zipCrcCache.set(rom.sha256, list);
    }
    return this.zipCrcCache.get(rom.sha256);
  }

  /**
   * What a patch file holds and which of your ROMs it was made for.
   * matches: ROMs whose CRC32 is the one the patch (or its readme, or `userHash`) names.
   */
  async patchInspect(patchPath, userHash = '') {
    const input = await patcher.readPatchInput(String(patchPath));
    const typed = userHash ? patcher.hashesFromUser(userHash) : null;
    if (userHash && !typed) throw new Error('That checksum should be 8 (CRC32), 32 (MD5) or 40 (SHA-1) hex characters');
    const wantCrc = new Set([
      ...input.patches.map((p) => p.source).filter(Boolean),
      ...(typed || input.readmeHashes).crc32,
    ]);
    const roms = await this.library.scanRoms();
    const matches = [];
    if (wantCrc.size) {
      for (const rom of roms) {
        const crcs = await this.romCrcs(rom);
        const hit = input.patches.find((p) => p.source && crcs.includes(p.source));
        if (hit || crcs.some((c) => wantCrc.has(c))) matches.push({ sha: rom.sha256, path: rom.path, patch: hit ? hit.name : null });
      }
    }
    const want = typed || input.readmeHashes;
    return {
      file: String(patchPath),
      patches: input.patches.map(({ name, format, size, source, target }) => ({ name, format, size, source: source || null, target: target || null })),
      readmeNames: input.readmeNames,
      wanted: { crc32: want.crc32, md5: want.md5, sha1: want.sha1, typed: Boolean(typed) },
      matches,
    };
  }

  /**
   * Patch a ROM into a new file next to it ("Game [Patch].ext"); the original is kept.
   * Refuses a ROM that doesn't match the patch. An IPS with no known checksum
   * returns { needsConfirm } unless `force` is set.
   */
  async patchApply({ patchPath, patchName, romSha, userHash = '', force = false }) {
    return this.withBusy('Patching', async () => {
      const input = await patcher.readPatchInput(String(patchPath));
      const patch = input.patches.find((p) => p.name === patchName) || (input.patches.length === 1 ? input.patches[0] : null);
      if (!patch) throw new Error('Pick which patch in the file to use');
      const rom = await this.library.findRomBySha(String(romSha));
      if (!rom) throw new Error('That game is no longer in your ROM folder');
      const romFile = this.library.romPath(rom);
      const typed = userHash ? patcher.hashesFromUser(userHash) : null;
      if (userHash && !typed) throw new Error('That checksum should be 8 (CRC32), 32 (MD5) or 40 (SHA-1) hex characters');
      let rd;
      try { rd = await patcher.readRomData(romFile); } catch (err) { throw new Error(err.message); }
      const check = patcher.verify(patch, rd.data, rd.inner, typed || input.readmeHashes);
      if (!check.ok && !(check.needsConfirm && force)) {
        if (check.needsConfirm) return { needsConfirm: true, problem: check.problem };
        throw new Error(check.problem);
      }
      let out;
      try { out = patcher.applyPatch(check.data, patch.data); } catch (err) { throw new Error(err.message); }
      const dir = path.dirname(romFile);
      let name = patcher.outputName(rom.path, rd.inner, patch.name);
      for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = name.replace(/( \(\d+\))?(\.[^.]+)$/, ` (${n})$2`);
      const dest = path.join(dir, name);
      await fs.promises.writeFile(`${dest}.part`, out);
      await fs.promises.rename(`${dest}.part`, dest);
      const rel = path.posix.join(path.posix.dirname(rom.path), name).replace(/^\.\//, '');
      this.log(`Patched ${rom.path} with ${patch.name} → ${rel}`);
      return {
        path: rel,
        full: dest,
        verified: check.ok ? check.how : null,
        droppedHeader: Boolean(check.droppedHeader),
        size: out.length,
      };
    });
  }

  // ----- game details: description + cheats ------------------------------------------

  async localRom(sha) {
    const rom = await this.library.findRomBySha(String(sha));
    if (!rom) throw new Error("That game isn't in your ROM folder");
    return rom;
  }

  /** A short description of a game from Wikipedia (cached), or null. */
  async gameDescription(romPath) {
    return describe.describe(this.descriptions, String(romPath), { fetchImpl: this.fetchImpl });
  }

  loadCheatState() {
    if (!this.cheatState) this.cheatState = transfer.readJson(path.join(this.dataDir, 'cheats.json'), {});
    return this.cheatState;
  }

  /** Cheats for one of your games, from RetroArch's cheat folder. */
  async gameCheats(sha) {
    const rom = await this.localRom(sha);
    const { cheatDir } = await cheats.cheatPaths(config.retroarchCmd(this.cfg));
    const system = systems.thumbSystemForRom(rom.path);
    const file = await cheats.findDbCheat(cheatDir, rom.path);
    const on = new Set(this.loadCheatState()[rom.sha256] || []);
    let list = [];
    if (file) {
      try { list = cheats.parseCht(await fs.promises.readFile(file, 'latin1')); } catch { list = []; }
    }
    // Which cheats can be built into this exact ROM (checked against the file, not just the code).
    let romData = null;
    let romProblem = null;
    if (list.length && cheatcodes.BAKEABLE.has(system)) {
      try { romData = (await patcher.readRomData(this.library.romPath(rom))).data; } catch (err) { romProblem = err.message; }
    }
    const why = (code) => (romData ? cheatcodes.whyNot(system, romData, code) : (romProblem || 'needs the emulator'));
    return {
      sha: rom.sha256,
      cheatDir,
      hasDatabase: cheats.hasDatabase(cheatDir),
      file,
      fileName: file ? path.basename(file) : null,
      canBakeSystem: cheatcodes.BAKEABLE.has(system),
      cheats: list.map((c) => {
        const w = why(c.code);
        return { index: c.index, desc: c.desc, code: c.code, on: on.has(c.index), multiplayer: !w, why: w };
      }),
      headerless: Boolean(romData && system === cheatcodes.SYSTEMS.NES && romData.toString('latin1', 0, 4) !== 'NES\x1a'),
    };
  }

  /** Remember which cheats are switched on for a game. */
  setCheats(sha, indices) {
    const state = this.loadCheatState();
    const list = [...new Set((Array.isArray(indices) ? indices : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0))];
    if (list.length) state[String(sha)] = list; else delete state[String(sha)];
    transfer.writeJson(path.join(this.dataDir, 'cheats.json'), state);
    return list;
  }

  async downloadCheats() {
    const { cheatDir } = await cheats.cheatPaths(config.retroarchCmd(this.cfg));
    return this.withBusy('Downloading cheats', async () => {
      const n = await cheats.downloadDatabase(cheatDir, { fetchImpl: this.fetchImpl, onProgress: (p) => this.progress(p) });
      this.log(`Cheat database ready: ${n} games, in ${cheatDir}`);
      return { files: n, cheatDir };
    });
  }

  /**
   * Bake the switched-on multiplayer cheats into "Game [Cheats].ext" next to the
   * game. Both players run that copy, so the cheats work online.
   */
  async makeCheatRom(sha) {
    const info = await this.gameCheats(sha);
    const chosen = info.cheats.filter((c) => c.on);
    if (!chosen.length) throw new Error('Switch on at least one cheat first');
    const usable = chosen.filter((c) => c.multiplayer);
    if (!usable.length) throw new Error('None of the cheats you picked can work online. Those need "Play solo with cheats".');
    const rom = await this.localRom(sha);
    const system = systems.thumbSystemForRom(rom.path);
    return this.withBusy('Making the cheat version', async () => {
      const romFile = this.library.romPath(rom);
      const rd = await patcher.readRomData(romFile);
      const result = cheatcodes.bake(system, rd.data, usable);
      if (!result.applied.length) throw new Error(`None of the cheats fit this version of the game (${result.skipped[0].why}).`);
      const name = patcher.outputName(rom.path, rd.inner, 'Cheats');
      const dest = path.join(path.dirname(romFile), name);
      if (this.hosting && this.library.romPath(this.hosting.rom) === dest) throw new Error("You're playing the cheat version right now. Finish the game first.");
      await fs.promises.writeFile(`${dest}.part`, result.data);
      await fs.promises.rename(`${dest}.part`, dest);
      const rel = path.posix.join(path.posix.dirname(rom.path), name).replace(/^\.\//, '');
      const newSha = await this.library.fileSha(rel);
      this.log(`Made ${rel} with ${result.applied.length} cheat(s)`);
      return {
        path: rel, sha: newSha, applied: result.applied, skipped: result.skipped,
        soloOnly: chosen.filter((c) => !c.multiplayer).map((c) => c.desc),
      };
    });
  }

  /** Bake the cheats in, then host the cheat version (your buddy downloads it when joining). */
  async hostWithCheats(sha) {
    const made = await this.makeCheatRom(sha);
    await this.host(made.sha);
    return made;
  }

  /** Play on your own with the switched-on cheats (any kind) through RetroArch's cheat engine. */
  async playSolo(sha) {
    return this.startingGame(() => this._playSolo(sha));
  }

  async _playSolo(sha) {
    const rom = await this.localRom(sha);
    let coreName = config.coreForRom(this.cfg, rom.path);
    if (!coreName) throw new Error(`No core is set for ${path.extname(rom.path)} files. Pick one in Settings → Cores.`);
    if (!coreName.endsWith('_libretro')) coreName += '_libretro';
    const core = await this.library.findCore(coreName);
    if (!core) throw new Error(`${coreName} isn't installed. Get it in Settings → Cores.`);
    await this.assertBiosPresent(coreName);
    const info = await this.gameCheats(sha);
    const romFile = this.library.romPath(rom);
    const launchFile = await this.launchPath(rom.sha256, romFile);
    const overrides = { input_autodetect_enable: 'true' };
    if (info.file && info.cheats.some((c) => c.on)) {
      const all = cheats.parseCht(await fs.promises.readFile(info.file, 'latin1'));
      const on = new Set(info.cheats.filter((c) => c.on).map((c) => c.index));
      const list = all.map((c) => ({ ...c, enable: on.has(c.index) }));
      const { cheatDir, infoDir } = await cheats.cheatPaths(config.retroarchCmd(this.cfg));
      const folder = path.join(cheatDir, await cheats.coreDisplayName(infoDir, coreName));
      // RetroArch names the file after the content; for a zip that can be the zip or the file in it.
      const stems = new Set([path.basename(rom.path).replace(/\.[^.]+$/, ''), path.basename(launchFile).replace(/\.[^.]+$/, '')]);
      if (/\.zip$/i.test(rom.path)) {
        for (const e of await patcher.zipCrcs(romFile).catch(() => [])) stems.add(path.basename(e.name).replace(/\.[^.]+$/, ''));
      }
      for (const stem of stems) await cheats.writeGameCheats(path.join(folder, `${stem}.cht`), list);
      overrides.apply_cheats_after_load = 'true';
      overrides.notification_show_cheats_applied = 'true';
    }
    this.playing = { rom, core, host: null, solo: true };
    this.emitState();
    this.log(`Playing ${rom.path} with ${coreName}`);
    const play = this.startPlay(rom, 'solo', null);
    this.launch(this.cfg, 'solo', this.library.corePath(core), launchFile, { overrides })
      .then((code) => { if (code) this.log(`RetroArch exited with code ${code}`, 'warn'); })
      .catch((err) => this.log(err.message, 'error'))
      .finally(() => { this.endPlay(play); this.playing = null; this.emitState(); });
    return this.state();
  }

  // ----- installing updates -----------------------------------------------------

  /** Download the new installer (setup .exe) from the release. */
  async downloadUpdate() {
    const u = this.update;
    if (!u || !u.available) throw new Error('No update to download');
    if (!this.selfUpdate || !u.asset) {
      this.emit('openUrl', u.asset ? u.pageUrl : u.url);
      return this.update;
    }
    return this.withBusy('Downloading update', async () => {
      const dir = path.join(this.dataDir, 'updates');
      await fs.promises.rm(dir, { recursive: true, force: true });
      await fs.promises.mkdir(dir, { recursive: true });
      const dest = path.join(dir, u.asset.name);
      await updater.downloadAsset(u.asset, dest, {
        fetchImpl: this.fetchImpl,
        onProgress: (p) => this.progress({ label: `Downloading RetroConnect ${u.latest}`, ...p }),
      });
      if (this.update !== u) throw new Error('The update source changed. Check for updates again.');
      this.update = { ...u, downloaded: dest };
      this.log(`RetroConnect ${u.latest} downloaded. Restart to update.`);
      return this.update;
    });
  }

  /** Start the installer silently; it closes this app and opens the new one. */
  installUpdate({ spawnImpl = require('child_process').spawn } = {}) {
    const file = this.update && this.update.downloaded;
    if (!file || !fs.existsSync(file)) throw new Error('Download the update first');
    if (this.hosting || this.playing) throw new Error('Finish your game first, then restart to update');
    // NSIS: /S = no questions, --force-run = open RetroConnect again afterwards.
    const child = spawnImpl(file, ['/S', '--force-run'], { detached: true, stdio: 'ignore' });
    if (child && child.unref) child.unref();
    this.log(`Installing RetroConnect ${this.update.latest}. It reopens by itself in a few seconds.`);
    return true;
  }

  // ----- RetroArch install ---------------------------------------------------

  managedRetroArch() {
    const version = this.installer.installedVersion(this.retroarchDir);
    return version ? { version, dir: this.retroarchDir, exe: path.join(this.retroarchDir, 'retroarch.exe') } : null;
  }

  async checkRetroArchLatest() {
    this.raLatest = await this.installer.latestStable();
    this.emitState();
    return this.raLatest;
  }

  /** Install the latest stable RetroArch, or a specific version (e.g. to match your buddy). */
  async installRetroArch(version = null) {
    if (this.hosting || this.playing) throw new Error('Close RetroArch (finish your game) before installing');
    if (version && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Not a RetroArch version number');
    const release = version ? { version, url: raInstaller.archiveUrl(version) } : this.raLatest;
    return this.withBusy('Installing RetroArch', async () => {
      let result;
      try {
        result = await this.installer.install({
          installDir: this.retroarchDir,
          release,
          onProgress: (p) => this.progress(p),
          log: (m) => this.log(m),
        });
      } catch (err) {
        if (['EBUSY', 'EPERM'].includes(err.code)) {
          throw new Error('RetroArch is running. Close it and try again.');
        }
        throw err;
      }
      clearVersionCache();
      this.raLatest = this.raLatest || { version: result.version };
      // Point RetroConnect at it. Unless a cores folder was chosen by hand,
      // cores are then found next to retroarch.exe automatically.
      this.cfg = config.save(this.configFile, { ...this.cfg, retroarchCommand: [result.exe] });
      await this.applyConfig();
      this.compat = null; // re-check version warnings against the new RetroArch
      this.log(`RetroArch ${result.version} is ready. Get cores from RetroArch → Online Updater → Core Downloader.`);
      return result;
    });
  }

  // ----- actions -------------------------------------------------------------

  async withBusy(label, fn) {
    if (this.busy) throw new Error(`Busy: ${this.busy}`);
    this.busy = label;
    this.emitState();
    try {
      return await fn();
    } finally {
      this.busy = null;
      this.emitState();
    }
  }

  progress(p) {
    this.emit('progress', p);
  }

  // ----- Get games -----------------------------------------------------------

  romsDirOrThrow() {
    if (!this.cfg.romsDir) throw new Error('Pick your games folder in Settings first');
    return this.cfg.romsDir;
  }

  getGamesState() {
    const romsDir = this.cfg.romsDir || '';
    const shortOf = new Map(systems.SYSTEMS.map((s) => [s.key, s.short]));
    const nameOf = new Map(systems.SYSTEMS.map((s) => [s.key, s.thumbs]));
    return {
      sources: this.catalogs.status(),
      systems: this.catalogs.systemsAvailable()
        .map((key) => ({ key, short: shortOf.get(key) || key, name: nameOf.get(key) || key }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      downloads: this.romDownloads.list().map((it) => ({
        ...it,
        where: romsDir && it.dest.startsWith(romsDir) ? path.relative(romsDir, it.dest) : it.dest,
      })),
      romsDir,
      collections: this.catalogs.collections(),
      downloadsAtOnce: this.cfg.getDownloadsAtOnce,
      ia1g1r: archiveOrg.IA_1G1R.map((s) => ({
        key: s.key, identifier: s.identifier,
        short: shortOf.get(s.key) || s.key,
        name: nameOf.get(s.key) || s.key,
      })),
    };
  }

  /** Lists downloaded by an older version get the filter info added (once, in the background). */
  upgradeCatalogs() {
    let last = 0;
    const onChange = () => {
      const now = Date.now();
      if (now - last < 250) return;
      last = now;
      this.emit('getgames');
    };
    this.catalogs.upgradeAll(onChange)
      .catch((err) => this.log(`Updating the game lists: ${err.message}`, 'warn'))
      .finally(() => this.emit('getgames'));
  }

  /** How many games download at once (1-4). Saved with the settings. */
  setDownloadsAtOnce(n) {
    this.cfg = config.save(this.configFile, config.normalize({ ...this.cfg, getDownloadsAtOnce: Number(n) }));
    this.romDownloads.concurrency = this.cfg.getDownloadsAtOnce;
    this.romDownloads.pump();
    this.emit('getgames');
    return this.cfg.getDownloadsAtOnce;
  }

  /** Download a site's game list (or a newer one) and index it. Runs in the background. */
  async catalogInstall(id) {
    const src = sourceInfo(id);
    let last = 0;
    const onChange = () => {
      const now = Date.now();
      if (now - last < 150) return;
      last = now;
      this.emit('getgames');
      const job = this.catalogs.jobs.get(src.id);
      if (!job) return;
      if (job.stage === 'download' && job.total) this.progress({ label: `${src.label} game list`, done: job.done, total: job.total });
      if (job.stage === 'index' && job.total) this.progress({ label: `Sorting ${src.label}'s games`, done: job.done, total: job.total, percent: true });
    };
    this.log(`Downloading ${src.label}'s game list`);
    try {
      const games = await this.catalogs.install(src.id, onChange);
      this.progress({ label: `${src.label} game list`, done: 1, total: 1, percent: true });
      this.log(`${src.label}: ${games.toLocaleString('en-US')} games for systems RetroConnect plays`);
      return games;
    } catch (err) {
      this.log(`${src.label}'s game list: ${err.message}`, 'error');
      throw err;
    } finally {
      this.emit('getgames');
    }
  }

  async catalogRemove(id) {
    await this.catalogs.remove(id);
    this.emit('getgames');
    return true;
  }

  /** Check every downloaded list for a newer version. Returns the ids that have one. */
  async catalogCheckUpdates() {
    const newer = [];
    for (const s of this.catalogs.status().filter((x) => x.installed)) {
      try { if (await this.catalogs.checkUpdate(s.id)) newer.push(s.id); } catch (err) { this.log(err.message, 'warn'); }
    }
    this.emit('getgames');
    return newer;
  }

  /** Download a 1G1R ROM set from Internet Archive. Fetches the file list, then queues every game. */
  async download1g1rSet(identifier) {
    const set = archiveOrg.BY_ID.get(identifier);
    if (!set) throw new Error('Unknown 1G1R set');
    const romsDir = this.romsDirOrThrow();
    const sys = systems.SYSTEMS.find((s) => s.key === set.key);
    const label = sys ? sys.short : set.key.toUpperCase();

    this.log(`Fetching ${label} 1G1R file list from Internet Archive…`);
    const files = await archiveOrg.listFiles(identifier);
    if (!files.length) throw new Error('No game files found in this collection');

    const dirName = sys ? sys.thumbs : set.key;
    const sysFolder = this.systemFolder(romsDir, set.key, dirName);
    const entries = files.map((f) => ({
      source: '1g1r',
      gameId: null,
      name: path.basename(f.name),
      url: f.url,
      size: f.size,
      system: set.key,
      dest: path.join(romsDir, sysFolder, ...transfer.safeNameParts(path.basename(f.name))),
    }));

    const added = this.romDownloads.add(entries);
    if (added) this.log(`Queued ${added} games from the ${label} 1G1R set`);
    this.emit('getgames');
    const totalSize = files.reduce((n, f) => n + f.size, 0);
    return { added, total: files.length, size: totalSize };
  }

  /** Lower-case file names (with and without extension) in the ROM folder; refreshed every minute. */
  async haveSet() {
    if (this.haveNames && Date.now() - this.haveNames.at < 60e3) return this.haveNames.names;
    const names = new Set();
    try {
      for (const r of (await this.library.manifest()).roms) {
        const base = path.posix.basename(r.path).toLowerCase();
        names.add(base);
        names.add(base.replace(/\.[^.]+$/, ''));
      }
    } catch { /* no ROM folder yet */ }
    this.haveNames = { at: Date.now(), names };
    return names;
  }

  async catalogSearch(opts = {}) {
    const { rows, more } = this.catalogs.search(opts);
    const have = await this.haveSet();
    const pending = new Set(this.romDownloads.list().filter((x) => ['queued', 'downloading', 'paused'].includes(x.status)).map((x) => `${x.source}:${x.gameId}`));
    return {
      more,
      rows: rows.map((r) => {
        const base = r.name.toLowerCase();
        return {
          ...r,
          have: have.has(base) || have.has(base.replace(/\.[^.]+$/, '')),
          queued: pending.has(`${r.source}:${r.id}`),
        };
      }),
    };
  }

  /** The folder under the ROM folder for a system: an existing one that names it, else the site's folder name. */
  systemFolder(romsDir, system, siteDir) {
    try {
      for (const e of fs.readdirSync(romsDir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const hit = systems.systemFromFolders(`${e.name}/x`);
        if (hit && hit.key === system) return e.name;
      }
    } catch { /* folder not made yet */ }
    return transfer.safeNameParts(siteDir).join(' - ');
  }

  /** Queue games ([{ source, id }]) for download into the ROM folder. */
  queueGames(list) {
    const romsDir = this.romsDirOrThrow();
    if (!Array.isArray(list) || !list.length) return 0;
    const entries = [];
    for (const { source, id } of list.slice(0, 500)) {
      const g = this.catalogs.game(String(source), Number(id));
      const nameParts = transfer.safeNameParts(g.name);
      const dir = this.systemFolder(romsDir, g.system, g.dir);
      entries.push({
        source: g.source, gameId: g.id, name: g.name, url: g.url, size: g.size, system: g.system,
        dest: path.join(romsDir, dir, nameParts.join(' - ')),
      });
    }
    const added = this.romDownloads.add(entries);
    if (added) this.log(`Downloading ${added === 1 ? entries[0].name : `${added} games`}`);
    return added;
  }

  /**
   * Open a game's page in the in-app site window (main.js listens for 'browse').
   * Either { source, id } (a search result) or { download } (an entry in Downloads).
   * The window shows the folder the game is in, with the game highlighted, and
   * saves whatever is downloaded there into that system's folder.
   */
  browseGame({ source, id, download, get = false } = {}) {
    const romsDir = this.romsDirOrThrow();
    let url;
    let folder;
    let name;
    let system;
    let gameId = null;
    if (download != null) {
      const it = this.romDownloads.get(String(download));
      if (!it) throw new Error("That download isn't in the list any more");
      ({ url, name, system } = it);
      folder = path.dirname(it.dest);
    } else {
      const g = this.catalogs.game(String(source), Number(id));
      ({ url, name, system } = g);
      gameId = g.id;
      source = g.source;
      folder = path.join(romsDir, this.systemFolder(romsDir, g.system, g.dir));
    }
    if (!/^https:\/\//i.test(String(url))) throw new Error('That game has no web page to open');
    const page = new URL('.', url).href; // the folder listing the game is in
    const find = String(name).replace(/\.[a-z0-9]{1,5}$/i, '');
    if (get && download == null) {
      // Get: straight to the download, with the site's page as the fallback.
      this.emit('getGame', { url, page, folder, find, system, source, gameId });
    } else {
      this.emit('browse', { url: page, folder, find, system, source, gameId });
    }
    return true;
  }

  romDownloadAction(op, id) {
    const dl = this.romDownloads;
    if (op === 'pause') return dl.pause(String(id));
    if (op === 'resume') return dl.resume(String(id));
    if (op === 'cancel') return dl.cancel(String(id));
    if (op === 'clear') { dl.clearFinished(); return true; }
    if (op === 'pauseAll') { for (const it of dl.list()) dl.pause(it.id); return true; }
    if (op === 'resumeAll') { for (const it of dl.list()) if (it.status === 'paused') dl.resume(it.id); return true; }
    throw new Error(`Unknown download action: ${op}`);
  }

  /** Path of a finished download, to show in Explorer. */
  romDownloadFile(id) {
    const it = this.romDownloads.get(String(id));
    if (!it || it.status !== 'done' || !fs.existsSync(it.dest)) throw new Error("That file isn't there any more");
    return it.dest;
  }

  /**
   * In the background, find games RetroArch can't open well as they are
   * (disc images inside a .zip/.7z, archives whose name lost its extension).
   */
  checkUnpackHints(roms) {
    if (this.unpackQueue) return;
    const todo = roms.filter((r) => !(r.sha256 in this.unpackHints) && content.worthChecking(r.path, systems.coreKeyForRom(r.path)));
    if (!todo.length) return;
    this.unpackQueue = (async () => {
      let found = 0;
      for (const r of todo) {
        let reason = null;
        try { reason = await content.unpackReason(this.library.romPath(r)); } catch { reason = null; }
        this.unpackHints[r.sha256] = reason;
        if (reason) found++;
      }
      transfer.writeJson(this.unpackHintsFile, this.unpackHints);
      if (found) this.emit('gameinfo', 'unpack');
    })().catch(() => {}).finally(() => { this.unpackQueue = null; });
  }

  /** Unpack a game's archive next to it and send the archive to the Recycle Bin. */
  async unpackGame(sha) {
    this.assertRetroArchClosed();
    const rom = await this.localRom(sha);
    return this.withBusy('Unpacking', async () => {
      const file = this.library.romPath(rom);
      const names = await content.unpackInPlace(file, { remove: (p) => this.trash(p), onProgress: (p) => this.progress(p) });
      delete this.unpackHints[rom.sha256];
      transfer.writeJson(this.unpackHintsFile, this.unpackHints);
      await fs.promises.rm(path.join(this.dataDir, 'discs', rom.sha256), { recursive: true, force: true }).catch(() => {});
      this.log(`Unpacked ${rom.path} (${names.length} file${names.length === 1 ? '' : 's'}); the archive is in the Recycle Bin`);
      const index = content.pickDiscIndex(names) || names[0];
      return { names, game: path.posix.join(path.posix.dirname(rom.path), index.replace(/\\/g, '/')).replace(/^\.\//, '') };
    });
  }

  /** The file RetroArch should open: disc archives are unpacked whole first (see content.js). */
  async launchPath(sha, file) {
    return content.prepare(file, sha, path.join(this.dataDir, 'discs'), { onProgress: (p) => this.progress(p), log: (m) => this.log(m) });
  }

  /** One game at a time: a second click while the first is still starting is refused. */
  async startingGame(fn) {
    if (this.hosting || this.playing || this.launching) throw new Error("A game is already starting or running");
    this.launching = true;
    try { return await fn(); } finally { this.launching = false; }
  }

  async host(romSha, coreOverride = null) {
    return this.startingGame(() => this._host(romSha, coreOverride));
  }

  async _host(romSha, coreOverride = null) {
    if (this.hosting) throw new Error("You're already hosting a game");
    const rom = await this.library.findRomBySha(romSha);
    if (!rom) throw new Error('That game is no longer in your ROM folder');
    let coreName = coreOverride || config.coreForRom(this.cfg, rom.path);
    if (!coreName) throw new Error(`No core is set for ${path.extname(rom.path)} files. Pick one in Settings → Cores.`);
    if (!coreName.endsWith('_libretro')) coreName += '_libretro';
    const core = await this.library.findCore(coreName);
    if (!core) {
      throw new Error(`${coreName} isn't installed. Get it in RetroArch → Online Updater → Core Downloader.`);
    }
    await this.assertBiosPresent(coreName);
    if (!this.cfg.sharedSecret) throw new Error('Set up a shared secret first (Settings)');
    const contentPath = await this.launchPath(rom.sha256, this.library.romPath(rom));

    this.clearSuggestion(); // you're playing now; no need to keep suggesting
    if (this.testListener) { this.testListener.close(); this.testListener = null; } // free the netplay port for RetroArch
    this.hosting = { rom, core, child: null };
    if (!this.server) await this.restartServer();
    if (!this.server) {
      this.hosting = null;
      throw new Error(`Can't share files with your buddy: ${this.serverError}`);
    }
    await this.server.manifest();
    this.server.session = {
      host_nickname: this.cfg.nickname,
      platform: this.library.platformTag,
      retroarch_version: this.raVersion,
      netplay_port: this.cfg.netplayPort,
      connection_mode: this.cfg.connectionMode,
      relay_server: this.cfg.relayServer,
      host_player: this.cfg.hostPlayer, // which netplay player the host takes
      rom,
      core,
      started_at: Date.now(),
    };
    this.log(`Hosting ${rom.path} with ${coreName}`);
    this.emitState();

    try {
      await this.pullNewerSave(rom);
    } catch (err) {
      this.log(`Couldn't check your buddy's save: ${err.message}`, 'warn');
    }
    const hostAsP2 = this.cfg.hostPlayer === 2;
    const overrides = await this.launchOverrides({ startWatching: hostAsP2 });
    const play = this.startPlay(rom, 'host', this.buddy.nickname);
    const logFile = this.startNetplayLog();
    this.swapState = { seq: 0, guest: 'play' };
    // "When I host, Player 1 is: my buddy": step in once they've taken Player 1.
    if (hostAsP2) {
      const log = this.netplay;
      log.waitFor((s) => Object.values(s.others).includes(1), 30 * 60e3)
        .then(() => (this.netplay === log ? this.setNetplayPlaying(true) : null))
        .catch(() => {});
    }
    const done = this.launch(this.cfg, 'host', this.library.corePath(core), contentPath, { overrides, logFile },
      { onSpawn: (child) => { if (this.hosting) this.hosting.child = child; } });
    done.catch((err) => this.log(err.message, 'error')).finally(async () => {
      this.stopNetplayLog();
      this.endPlay(play);
      if (this.server) this.server.session = null;
      this.hosting = null;
      this.log('Stopped hosting');
      if (!this.cfg.shareLibrary) await this.restartServer();
      this.emitState();
    });
    return this.state();
  }

  stopHosting() {
    if (this.hosting && this.hosting.child) this.hosting.child.kill();
  }

  async join() {
    if (this.hosting || this.playing || this.launching) throw new Error("You're already in a game. Close RetroArch first.");
    return this.withBusy('Getting ready to join', async () => {
      const client = this.client();
      const session = await client.session();
      if (!session) throw new Error("Your buddy isn't hosting a game right now");
      this.log(`Matching ${session.rom.path} (${session.core.name}) with ${session.host_nickname}`);
      const syncer = new Syncer(this.library, client, {
        buildbotFallback: this.cfg.buildbotFallback,
        onProgress: (p) => this.progress(p),
        log: (m) => this.log(m),
        ...(this.fetchCore ? { fetchCore: this.fetchCore } : {}),
      });
      const result = await syncer.syncSession(session);
      for (const w of result.warnings) this.log(w, 'warn');
      this.log(result.downloaded.length
        ? `Downloaded ${result.downloaded.join(', ')}. Everything matches.`
        : 'You already had the same core and ROM.');

      const relay = session.connection_mode === 'relay' || this.cfg.connectionMode === 'relay';
      const cfg = relay ? { ...this.cfg, connectionMode: 'relay' } : this.cfg;
      if (relay) {
        this.log(`Relay mode: in RetroArch open Netplay → Refresh Host List and join ${session.host_nickname}.`, 'warn');
      }
      this.playing = { rom: session.rom, core: session.core, host: session.host_nickname };
      this.emitState();
      // Player numbers: whoever is playing first gets Player 1. The host sets
      // that up (see host()), so the guest asks for no particular port.
      const overrides = await this.launchOverrides();
      const play = this.startPlay(session.rom, 'guest', session.host_nickname);
      const logFile = this.startNetplayLog();
      this.followHostSwaps(client);
      const contentPath = await this.launchPath(session.rom.sha256, result.romPath);
      this.launch(cfg, 'guest', result.corePath, contentPath,
        { connectTo: this.cfg.peerAddress, port: session.netplay_port, overrides, logFile })
        .catch((err) => this.log(err.message, 'error'))
        .finally(() => { this.stopNetplayLog(); this.endPlay(play); this.playing = null; this.emitState(); });
      return { warnings: result.warnings, downloaded: result.downloaded };
    });
  }

  async syncGames(shas = null) {
    return this.withBusy(shas ? 'Downloading games' : 'Syncing library', async () => {
      const client = this.client();
      const manifest = await client.manifest();
      const syncer = new Syncer(this.library, client, {
        buildbotFallback: this.cfg.buildbotFallback,
        onProgress: (p) => this.progress(p),
        log: (m) => this.log(m),
      });
      const result = await syncer.syncLibrary(manifest, { onlySha: shas, includeCores: !shas });
      for (const w of result.warnings) this.log(w, 'warn');
      this.log(result.downloaded.length ? `Downloaded ${result.downloaded.length} file(s)` : 'Already in sync');
      this.buddyManifestAt = 0;
      return result;
    });
  }
}

module.exports = { Controller, localAddresses, isTailscaleIp, lookupPublicIp };

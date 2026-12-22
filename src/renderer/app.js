'use strict';
/* global rc */

// ----- tiny DOM helper -------------------------------------------------------

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v; // CSSOM, so the CSP needn't allow inline styles
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = Boolean(v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (sel) => document.querySelector(sel);
function mount(target, ...nodes) { target.replaceChildren(...nodes.flat().filter(Boolean)); }

// ----- app state -------------------------------------------------------------

let S = null; // state from the main process
let lib = null; // { rows, cores, buddyOnline, romsDir }
let view = 'games';
let filter = 'all';
let query = '';
let revealSecret = false;
let draft = null; // settings being edited
let mediaTab = 'videos'; // 'videos' or 'streaming'
let settingsTab = 'general'; // 'general', 'connect', 'retroarch'
let gamesTab = 'library'; // 'library' or 'get'
const logs = [];

const SYSTEMS = {
  nes: 'NES', fds: 'FDS', unf: 'NES', sfc: 'SNES', smc: 'SNES', md: 'MD', gen: 'MD', smd: 'MD',
  sms: 'SMS', gg: 'GG', gb: 'GB', gbc: 'GBC', gba: 'GBA', pce: 'PCE', a26: '2600', zip: 'ARC',
  n64: 'N64', z64: 'N64', v64: 'N64', cue: 'CD', chd: 'CD', iso: 'CD',
};
const STATUS_TEXT = {
  both: 'Ready to play', different: 'Different version', theirs: 'Buddy has it', mine: 'Only you', unknown: 'Yours',
};

const buddyName = () => (S && S.buddy && S.buddy.nickname) || 'your buddy';

/** "Legend of Zelda, The - A Link to the Past (USA) [!].sfc" -> "The Legend of Zelda - A Link to the Past" */
function gameTitle(p) {
  const base = p.split('/').pop().replace(/\.[^.]+$/, '');
  let t = base.replace(/\s*[([][^)\]]*[)\]]/g, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(/^(.+?), (The|A|An)(?=$| - |: )/, '$2 $1');
  // "contra" -> "Contra" for all-lowercase file names
  if (t && t === t.toLowerCase()) t = t.replace(/\b([a-z])/g, (c) => c.toUpperCase());
  return t || base;
}
function regionTag(p) {
  const m = /\(([^)]*(USA|Europe|Japan|World|Korea|Brazil|Australia|Germany|France|Spain|Italy)[^)]*)\)/i.exec(p);
  return m ? m[1] : null;
}
/** "Disc 2", "Disk 1 of 2 Side B"... from a file name, so discs of one game don't look like copies. */
function discTag(p) {
  const m = /\(((?:disc|disk|cd|side)\s*[0-9a-z]+[^)]*)\)/i.exec(p);
  return m ? m[1] : null;
}
function timeAgo(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const hrs = Math.round(m / 60);
  if (hrs < 24) return `${hrs} h ago`;
  const d = Math.round(hrs / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}
function cover(r) {
  const tile = h('div', { class: 'sys' }, r.systemShort || systemOf(r.path));
  if (!r.thumb) return tile;
  const img = h('img', { class: 'cover', src: `rcthumb://cover/${r.sha}`, alt: '', loading: 'lazy' });
  img.addEventListener('error', () => img.replaceWith(tile));
  return img;
}
function starButton(r) {
  return h('button', {
    class: `star ${r.favorite ? 'on' : ''}`, title: r.favorite ? 'Remove from favorites' : 'Add to favorites',
    onclick: (e) => { e.stopPropagation(); act(async () => { await rc.toggleFavorite(r.sha); await loadLibrary(); }); },
  }, r.favorite ? '★' : '☆');
}
function metaLine(r, size, extra = '') {
  const bits = [];
  const reg = regionTag(r.path);
  if (reg) bits.push(reg);
  bits.push(fmtBytes(size));
  if (extra) bits.push(extra);
  if (r.lastPlayed) bits.push(`played ${timeAgo(r.lastPlayed)}${r.playCount > 1 ? ` · ${r.playCount} times` : ''}`);
  return bits.join(' · ');
}
function systemOf(p) {
  const ext = (p.split('.').pop() || '').toLowerCase();
  return SYSTEMS[ext] || ext.slice(0, 4) || '?';
}
function fmtBytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1e3))} KB`;
}

// ----- feedback --------------------------------------------------------------

let toastTimer = null;
function toast(message, kind = 'info') {
  const t = $('#toast');
  t.textContent = message;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'error' ? 7000 : 3500);
}

async function act(fn, { success } = {}) {
  try {
    const r = await fn();
    if (success) toast(typeof success === 'function' ? success(r) : success);
    return r;
  } catch (err) {
    toast(err.message, 'error');
    addLog({ message: err.message, level: 'error', at: Date.now() });
    return undefined;
  }
}

function addLog(entry) {
  logs.push(entry);
  if (logs.length > 300) logs.shift();
  const status = $('#activity-status');
  status.textContent = entry.message;
  status.className = `activity-status ${entry.level}`;
  const t = new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const li = h('li', { class: entry.level }, h('time', {}, t), entry.message);
  const log = $('#log');
  log.append(li);
  while (log.children.length > 300) log.firstChild.remove();
  log.scrollTop = log.scrollHeight;
}

let progressHide = null;
function showProgress({ label, done, total, percent, count }) {
  const box = $('#progress');
  const pct = total ? Math.min(100, (100 * done) / total) : 100;
  box.hidden = false;
  box.querySelector('.progress-fill').style.width = `${pct}%`;
  box.querySelector('.progress-label').textContent = count
    ? label
    : percent
    ? `${label} · ${pct.toFixed(0)}%`
    : `${label.split('/').pop()} · ${pct.toFixed(0)}% of ${fmtBytes(total)}`;
  clearTimeout(progressHide);
  if (done >= total) progressHide = setTimeout(() => { box.hidden = true; }, 1500);
}

// ----- rendering -------------------------------------------------------------

function render() {
  if (!S) return;
  renderBuddyCard();
  renderBanner();
  renderDiscord();
  $('#nav-friend').textContent = S.buddy && S.buddy.nickname ? `${S.buddy.nickname}'s games` : "Friend's games";
  const newFiles = newIncomingCount();
  $('#nav-files').textContent = newFiles ? `Files (${newFiles})` : 'Files';
  $('#nav-media').textContent = S.watch && (S.watch.invite || S.watch.together) ? 'Media 👥' : 'Media';
  // A video you watch alone pauses when you leave the page; watching together keeps going.
  if (view !== 'media' && vid.current && !(S.watch && S.watch.active)) pauseVideo();
  for (const v of ['games', 'ports', 'friend', 'files', 'media', 'patcher', 'settings']) $(`#view-${v}`).hidden = v !== view;
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'games') renderGames();
  if (view === 'ports') renderPorts();
  if (view === 'friend') renderFriend();
  if (view === 'files') renderFiles();
  if (view === 'media') renderMedia();
  if (view === 'patcher') renderPatcher();
  if (view === 'settings') renderSettings();
  if (view !== 'games' && drawer) drawer = null;
  if (view !== 'media' && vdrawer) vdrawer = null;
  renderDrawer();
  renderWizard();
}

function renderBuddyCard() {
  const b = S.buddy || {};
  let dot = '', who = 'No buddy set', sub = 'Add their address in Connect';
  if (b.status === 'online') {
    dot = b.session ? 'hosting' : 'online';
    who = b.nickname;
    sub = b.session ? `Hosting ${gameTitle(b.session.rom.path)}` : `Online · ${b.romCount} games`;
  } else if (b.status === 'offline') {
    dot = 'offline';
    who = S.config.peerAddress;
    sub = 'Offline or unreachable';
  } else if (b.status === 'checking') {
    who = S.config.peerAddress;
    sub = 'Checking…';
  }
  mount($('#buddy-card'),
    h('div', { class: 'who' }, h('span', { class: `dot ${dot}` }), h('span', {}, who)),
    h('div', { class: 'sub' }, sub));
}

/** "You're Player 1 · Sam is Player 2" from what RetroArch reports, or a fallback. */
function liveplayerTag(fallback) {
  const np = S.netplay;
  if (!np) return fallback ? h('span', { class: 'player-tag' }, fallback) : null;
  if (np.swapping) return h('span', { class: 'player-tag' }, 'Swapping players…');
  const me = np.me ? `You're Player ${np.me}` : 'You\'re watching';
  const them = np.other ? ` · ${buddyName()} is Player ${np.other}` : '';
  return h('span', { class: 'player-tag' }, me + them);
}

/** Swap Player 1 and Player 2 mid-game (taking turns in single-player games). */
function swapButton() {
  const np = S.netplay;
  if (!np) return null;
  return h('button', {
    class: 'btn', disabled: np.swapping || !np.other && !np.me,
    title: `Swap who is Player 1 without stopping the game. Handy for taking turns in single-player games.`,
    onclick: () => act(() => rc.swapPlayers(), { success: (r) => (r && r.requested ? `Asked ${buddyName()}'s app to swap` : 'Swapped players') }),
  }, '⇄ Swap players');
}

function renderBanner() {
  const b = S.buddy || {};
  let node = null;
  if (S.hosting) {
    node = h('div', { class: 'banner hosting' },
      h('span', { class: 'pulse' }),
      h('div', { class: 'grow' },
        h('div', { class: 'big' }, `You're hosting ${gameTitle(S.hosting.rom.path)}`,
          liveplayerTag(`You're Player ${S.config.hostPlayer} · ${buddyName()} is Player ${3 - S.config.hostPlayer}`)),
        h('div', { class: 'muted small' },
          b.status === 'online'
            ? `${b.nickname} has been notified. Their app will download anything they're missing, then connect.`
            : `Waiting for your buddy to open RetroConnect and click Join.`),
        b.status === 'online' && b.retroarchVersion && S.retroarch.version && b.retroarchVersion !== S.retroarch.version
          ? h('div', { class: 'warn-text small' }, `⚠ ${b.nickname} has RetroArch ${b.retroarchVersion}, you have ${S.retroarch.version}. Ask them to click "Match" on their invite to avoid desyncs.`)
          : null),
      swapButton(),
      h('button', { class: 'btn danger', onclick: () => act(() => rc.stopHosting()) }, 'Stop hosting'));
  } else if (S.playing) {
    node = h('div', { class: 'banner hosting' },
      h('span', { class: 'pulse' }),
      h('div', { class: 'grow' },
        h('div', { class: 'big' }, S.playing.solo ? `Playing ${gameTitle(S.playing.rom.path)} on your own` : `Playing ${gameTitle(S.playing.rom.path)} with ${S.playing.host}`, S.playing.solo ? null : liveplayerTag(null)),
        h('div', { class: 'muted small' }, S.playing.solo ? "Close RetroArch when you're done." : 'Close RetroArch to end the session.')),
      S.playing.solo ? null : swapButton());
  } else if (b.status === 'online' && b.session) {
    const s = b.session;
    node = h('div', { class: 'banner' },
      h('span', { class: 'pulse' }),
      h('div', { class: 'grow' },
        h('div', { class: 'big' }, `${s.host_nickname} is hosting ${gameTitle(s.rom.path)}`,
          s.host_player ? h('span', { class: 'player-tag' }, `You'll be Player ${3 - Number(s.host_player)}`) : null),
        h('div', { class: 'muted small' },
          `${s.core.name.replace(/_libretro$/, '')} · ${fmtBytes(s.rom.size)}. Anything you're missing is downloaded first.`),
        compatNotes()),
      h('button', {
        class: 'btn primary', disabled: Boolean(S.busy),
        onclick: () => act(async () => { await rc.join(); await loadLibrary(); }, { success: 'Starting RetroArch…' }),
      }, S.busy ? S.busy + '…' : 'Join game'),
      S.discord ? discordButton('btn') : null);
  } else if (b.status === 'online' && b.suggestion && !dismissed.has(b.suggestion.id)) {
    node = suggestionBanner(b.suggestion);
  } else if (S.mySuggestion) {
    node = h('div', { class: 'banner suggest' },
      h('span', { class: 'emoji' }, '💬'),
      h('div', { class: 'grow' },
        h('div', { class: 'big' }, `You suggested ${gameTitle(S.mySuggestion.rom.path)}`),
        h('div', { class: 'muted small' }, `${buddyName()} sees it in their app. Host it when you're both ready.`)),
      h('button', { class: 'btn small', onclick: () => act(() => rc.clearSuggestion()) }, 'Cancel'));
  }
  mount($('#banner'), updateBanner(), node);
}

// ----- friend's library ------------------------------------------------------

let friendQuery = '';
let friendFilter = 'all';

// ----- Files page: send your buddy anything besides games ---------------------

/** Files from one picked folder show as one row; loose files show one each. */
function groupFiles(list) {
  const out = [];
  const byGroup = new Map();
  for (const f of list) {
    if (!f.group) { out.push({ key: f.id, name: f.name, files: [f] }); continue; }
    let g = byGroup.get(f.group);
    if (!g) { g = { key: `group:${f.group}`, name: f.group, folder: true, files: [] }; byGroup.set(f.group, g); out.push(g); }
    g.files.push(f);
  }
  for (const g of out) g.size = g.files.reduce((a, f) => a + f.size, 0);
  return out;
}

function fileIcon(g) {
  if (g.folder) return 'DIR';
  const ext = g.name.includes('.') ? g.name.split('.').pop() : '';
  return (ext || 'FILE').slice(0, 4);
}

function fileMeta(g) {
  const n = g.files.length;
  return g.folder ? `Folder · ${n} file${n === 1 ? '' : 's'} · ${fmtBytes(g.size)}` : fmtBytes(g.size);
}

/** How many files the buddy offers that we haven't saved or dismissed. */
function newIncomingCount() {
  const f = S && S.files;
  return f ? groupFiles(f.incoming.filter((i) => !i.savedTo && !i.dismissed)).length : 0;
}

async function addToSend(folders) {
  const paths = await rc.pickSendFiles(folders);
  if (paths && paths.length) await act(() => rc.sendFilesAdd(paths), { success: `Ready to send. ${buddyName()} will see it in a few seconds.` });
}

function renderFiles() {
  const root = $('#view-files');
  const b = S.buddy || {};
  const name = b.nickname || 'Your friend';
  const f = S.files || { outbox: [], incoming: [], receiveDir: '' };
  const busy = Boolean(S.busy);
  const online = b.status === 'online';

  const outRows = groupFiles(f.outbox);
  const sendCard = h('div', { class: 'card' },
    h('h2', {}, `Send to ${name}`),
    h('p', { class: 'muted small', style: 'margin-top:0' },
      `Anything you add here shows up on ${name}'s Files page and they choose whether to download it. ` +
      'Only these files are shared, nothing else on your PC. Keep RetroConnect open until they have it.'),
    h('div', { class: 'row', style: 'flex-wrap:wrap;margin-bottom:12px' },
      h('button', { class: 'btn primary', disabled: busy, onclick: () => addToSend(false) }, 'Add files'),
      h('button', { class: 'btn', disabled: busy, onclick: () => addToSend(true) }, 'Add folder'),
      outRows.length ? h('button', {
        class: 'btn', disabled: busy,
        onclick: () => act(() => rc.sendFilesRemove(outRows.map((g) => g.key)), { success: 'Stopped sharing all files' }),
      }, 'Remove all') : null),
    outRows.length
      ? h('div', { class: 'games' }, outRows.map((g) => h('div', { class: 'game' },
        h('span', { class: 'sys' }, fileIcon(g)),
        h('div', { style: 'min-width:0' },
          h('div', { class: 'title', title: g.name }, g.name),
          h('div', { class: 'meta' }, fileMeta(g))),
        h('span', { class: 'badge both' }, 'Shared'),
        h('div', { class: 'actions' },
          h('button', { class: 'btn small', onclick: () => act(() => rc.sendFilesRemove([g.key])) }, 'Remove')))))
      : h('p', { class: 'muted' }, 'Nothing shared yet. Mods, save files, manuals, texture packs, videos: any file works.'));

  const inRows = groupFiles(f.incoming.filter((i) => !i.dismissed || i.savedTo));
  const pending = inRows.filter((g) => g.files.some((x) => !x.savedTo));
  const recvCard = h('div', { class: 'card' },
    h('h2', {}, `From ${name}`),
    h('p', { class: 'muted small', style: 'margin-top:0' },
      'Files go to ', h('b', {}, f.receiveDir), '. You can change that in Settings.'),
    h('div', { class: 'row', style: 'flex-wrap:wrap;margin-bottom:12px' },
      pending.length > 1 ? h('button', {
        class: 'btn primary', disabled: busy || !online,
        onclick: () => act(() => rc.receiveFiles(pending.flatMap((g) => g.files.filter((x) => !x.savedTo).map((x) => x.id))),
          { success: (r) => `Saved ${r.saved.length} file(s)` }),
      }, 'Download all') : null,
      h('button', { class: 'btn', onclick: () => act(() => rc.openReceiveFolder()) }, 'Open folder')),
    !online && b.status !== 'unset' ? h('p', { class: 'muted' }, `${name} is offline. Files they share show up here when RetroConnect is open on their PC.`) : null,
    b.status === 'unset' ? h('p', { class: 'muted' }, 'Connect to your friend first (Connect page).') : null,
    inRows.length
      ? h('div', { class: 'games' }, inRows.map((g) => {
        const ids = g.files.filter((x) => !x.savedTo).map((x) => x.id);
        const done = !ids.length;
        return h('div', { class: 'game' },
          h('span', { class: 'sys' }, fileIcon(g)),
          h('div', { style: 'min-width:0' },
            h('div', { class: 'title', title: g.name }, g.name),
            h('div', { class: 'meta' }, fileMeta(g))),
          done ? h('span', { class: 'badge both' }, 'Saved') : h('span', { class: 'badge theirs' }, 'New'),
          h('div', { class: 'actions' },
            done
              ? h('button', { class: 'btn small', onclick: () => act(() => rc.showReceived(g.files[0].id)) }, 'Show')
              : h('button', {
                class: 'btn small primary', disabled: busy || !online,
                onclick: () => act(() => rc.receiveFiles(ids), { success: (r) => `Saved to ${r.dir}` }),
              }, S.busy === 'Receiving files' ? 'Downloading…' : 'Download'),
            done ? null : h('button', { class: 'btn small', onclick: () => act(() => rc.dismissFiles(ids)) }, 'Dismiss')));
      }))
      : online ? h('p', { class: 'muted' }, `Nothing from ${name} right now. When they add files on their Files page, they show up here.`) : null);

  mount(root,
    h('div', { class: 'view-head' }, h('h1', {}, 'Files')),
    h('p', { class: 'muted', style: 'margin-top:-6px' }, `Swap anything that isn't a game with ${name}. It goes straight between your two PCs.`),
    recvCard, sendCard);
}

function renderFriend() {
  const root = $('#view-friend');
  const b = S.buddy || {};
  const name = b.nickname || 'Your friend';
  const rows = (lib ? lib.rows : []).filter((r) => r.theirs);
  const head = h('div', { class: 'view-head' },
    h('h1', {}, `${name}'s games`),
    h('button', { class: 'btn', onclick: () => act(() => loadLibrary(true)) }, 'Refresh'));
  if (b.status !== 'online' && !rows.length) {
    return mount(root, head, h('div', { class: 'empty' },
      h('h2', {}, b.status === 'unset' ? 'No friend connected yet' : `${name} is offline`),
      h('p', {}, b.status === 'unset' ? 'Add your friend on the Connect page to see their games.' : 'Their library shows up here when RetroConnect is open on their PC.')));
  }
  const counts = {
    all: rows.length,
    missing: rows.filter((r) => r.status === 'theirs' || r.status === 'different').length,
    both: rows.filter((r) => r.status === 'both').length,
  };
  const q = friendQuery.trim().toLowerCase();
  const shown = rows.filter((r) => (!q || r.path.toLowerCase().includes(q))
    && (friendFilter === 'all' || (friendFilter === 'both' ? r.status === 'both' : r.status !== 'both')));
  const busy = Boolean(S.busy);
  mount(root, head,
    h('p', { class: 'muted', style: 'margin-top:-6px' }, `Ask ${name} to play something: they get a pop-up with a Host button. Anything you don't have downloads automatically when you join.`),
    h('div', { class: 'toolbar' },
      h('input', { type: 'search', placeholder: `Search ${name}'s games`, value: friendQuery, oninput: (e) => { friendQuery = e.target.value; renderFriend(); } }),
      h('div', { class: 'chips' }, [['all', 'All'], ['missing', "You don't have"], ['both', 'You both have']].map(([k, label]) =>
        h('button', { class: `chip ${friendFilter === k ? 'active' : ''}`, onclick: () => { friendFilter = k; renderFriend(); } }, label, h('span', { class: 'count' }, counts[k]))))),
    shown.length ? h('div', { class: 'games' }, shown.map((r) => h('div', { class: 'game' },
      cover(r),
      h('div', { style: 'min-width:0' },
        h('div', { class: 'title', title: r.path }, gameTitle(r.path)),
        h('div', { class: 'meta', title: r.path }, metaLine(r, r.theirs.size))),
      h('span', { class: `badge ${r.status === 'both' ? 'both' : r.status === 'different' ? 'different' : 'theirs'}` },
        r.status === 'both' ? 'You have it too' : r.status === 'different' ? 'Your copy differs' : "You don't have it"),
      h('div', { class: 'actions' },
        h('button', {
          class: 'btn small primary', disabled: b.status !== 'online',
          title: `${name} gets a pop-up asking to host ${gameTitle(r.path)}`,
          onclick: () => act(() => rc.suggest(r.theirs.sha256), { success: `Asked ${name} to play ${gameTitle(r.path)}` }),
        }, 'Ask to play'),
        r.status !== 'both' ? h('button', {
          class: 'btn small cyan', disabled: busy || b.status !== 'online',
          onclick: () => act(async () => { await rc.sync([r.theirs.sha256]); await loadLibrary(); }, { success: `Got ${gameTitle(r.path)}` }),
        }, 'Get it') : null)))) : h('div', { class: 'empty' }, rows.length ? 'No games match.' : `${name} hasn't added any games yet.`));
  const input = root.querySelector('input[type=search]');
  if (input && friendQuery) { input.focus(); input.setSelectionRange(friendQuery.length, friendQuery.length); }
}

// ----- suggestions -----------------------------------------------------------

const dismissed = new Set();
let pick = null; // row picked by "Pick a game for us"
const recentPicks = [];

function rowBySha(sha) {
  return lib ? lib.rows.find((r) => (r.mine && r.mine.sha256 === sha) || (r.theirs && r.theirs.sha256 === sha)) : null;
}

function suggestionBanner(sug) {
  const row = rowBySha(sug.rom.sha256);
  const haveIt = row && row.mine && row.mine.sha256 === sug.rom.sha256;
  const busy = Boolean(S.busy) || Boolean(S.hosting) || Boolean(S.playing);
  return h('div', { class: 'banner suggest' },
    h('span', { class: 'emoji' }, '💬'),
    h('div', { class: 'grow' },
      h('div', { class: 'big' }, `${sug.from} wants to play ${gameTitle(sug.rom.path)}`),
      h('div', { class: 'muted small' }, haveIt ? 'You have it. Host it and they get an invite.' : `You don't have it yet (${fmtBytes(sug.rom.size)}). One click gets it from them.`)),
    haveIt
      ? h('button', { class: 'btn primary', disabled: busy, onclick: () => act(() => rc.host(sug.rom.sha256), { success: `Hosting ${gameTitle(sug.rom.path)}` }) }, 'Host it')
      : h('button', {
        class: 'btn cyan', disabled: busy,
        onclick: () => act(async () => { await rc.sync([sug.rom.sha256]); await loadLibrary(); }, { success: `Got ${gameTitle(sug.rom.path)}. Now hit Host it.` }),
      }, 'Get it'),
    h('button', { class: 'btn small', onclick: () => { dismissed.add(sug.id); renderBanner(); } }, 'Not now'));
}

function pickGame() {
  const rows = lib ? lib.rows : [];
  // Prefer games you both have; otherwise anything one of you can host.
  let pool = rows.filter((r) => r.status === 'both');
  if (!pool.length) pool = rows.filter((r) => r.mine || r.theirs);
  if (!pool.length) return toast('No games yet. Add some ROMs first.', 'error');
  const fresh = pool.filter((r) => !recentPicks.includes(r.path));
  const from = fresh.length ? fresh : pool;
  // Favorites are twice as likely; games played in the last 3 days much less.
  const weight = (r) => (r.favorite ? 2 : 1) * (r.lastPlayed && Date.now() - r.lastPlayed < 3 * 864e5 ? 0.25 : 1);
  let roll = Math.random() * from.reduce((n, r) => n + weight(r), 0);
  pick = from.find((r) => (roll -= weight(r)) <= 0) || from[from.length - 1];
  recentPicks.push(pick.path);
  if (recentPicks.length > Math.min(5, pool.length - 1)) recentPicks.shift();
  renderGames();
}

function pickCard() {
  if (!pick) return null;
  const r = rowBySha((pick.mine || pick.theirs).sha256) || pick;
  const buddyOnline = S.buddy.status === 'online';
  return h('div', { class: 'pick-card' },
    r.thumb ? cover(r) : h('div', { class: 'pick-dice' }, '🎲'),
    h('div', { class: 'grow' },
      h('div', { class: 'muted small' }, 'How about…'),
      h('div', { class: 'pick-title' }, gameTitle(r.path)),
      h('div', { class: 'muted small' }, `${r.systemShort || systemOf(r.path)} · ${r.status === 'both' ? 'you both have it' : STATUS_TEXT[r.status] || ''}`)),
    h('div', { class: 'actions' },
      r.mine ? h('button', {
        class: 'btn primary', disabled: !r.coreInstalled || Boolean(S.hosting || S.playing),
        onclick: () => act(async () => { await rc.host(r.mine.sha256); pick = null; renderGames(); }, { success: `Hosting ${gameTitle(r.path)}` }),
      }, 'Host it') : null,
      buddyOnline ? h('button', {
        class: 'btn cyan',
        onclick: () => act(async () => { await rc.suggest((r.mine || r.theirs).sha256); pick = null; renderGames(); }, { success: `Suggested to ${buddyName()}` }),
      }, `Suggest to ${buddyName()}`) : null,
      h('button', { class: 'btn', onclick: pickGame }, 'Another one'),
      h('button', { class: 'btn small', title: 'Close', onclick: () => { pick = null; renderGames(); } }, '✕')));
}

// ----- Discord ---------------------------------------------------------------

function discordButton(cls = 'btn small') {
  if (!S.discord) return null;
  return h('button', { class: `${cls} discord`, onclick: () => act(() => rc.openUrl(S.discord.url)) }, 'Open Discord');
}

function renderDiscord() {
  const d = S.discord;
  mount($('#discord-slot'), d ? h('div', { class: 'discord-card' },
    discordButton('btn'),
    h('div', { class: 'muted small' }, d.from === 'you' ? 'Your group chat' : `Shared by ${d.from}`)) : null);
}

// ----- app updates -----------------------------------------------------------

let hiddenUpdate = null;
function updateBanner() {
  const u = S.update;
  if (!u || !u.available || hiddenUpdate === u.latest) return null;
  return h('div', { class: 'banner update' },
    h('span', { class: 'emoji' }, '⬆️'),
    h('div', { class: 'grow' },
      h('div', { class: 'big' }, `RetroConnect ${u.latest} is available`),
      h('div', { class: 'muted small' }, u.notes || `You have ${u.current}. Download it, run it, and it updates in place. Your settings stay.`)),
    updateButton(u, 'btn primary'),
    h('button', { class: 'btn small', onclick: () => { hiddenUpdate = u.latest; renderBanner(); } }, 'Later'));
}

/** "Download update" -> progress -> "Restart to update". Opens the browser when the app can't update itself. */
function updateButton(u, cls, onChoose = () => {}) {
  if (!S.selfUpdate || !u.asset) {
    return h('button', { class: cls, onclick: () => act(() => { onChoose(); return rc.openUrl(u.asset ? u.pageUrl : u.url); }) }, 'Download update');
  }
  if (u.downloaded) {
    return h('button', {
      class: cls, disabled: Boolean(S.hosting || S.playing),
      title: S.hosting || S.playing ? 'Finish your game first' : '',
      onclick: () => act(() => { onChoose(); return rc.installUpdate(); }, { success: 'Updating. RetroConnect reopens by itself in a few seconds.' }),
    }, 'Restart to update');
  }
  const downloading = S.busy === 'Downloading update';
  return h('button', { class: cls, disabled: Boolean(S.busy), onclick: () => act(() => { onChoose(); return rc.downloadUpdate(); }) },
    downloading ? 'Downloading…' : 'Download update');
}

// Dropdown filters on the Games page ('' = any).
const facets = { system: '', language: '', kind: '', players: '', genre: '' };
const LANG_NAMES = {
  en: 'English', ja: 'Japanese', fr: 'French', de: 'German', es: 'Spanish', it: 'Italian', nl: 'Dutch',
  pt: 'Portuguese', sv: 'Swedish', no: 'Norwegian', da: 'Danish', fi: 'Finnish', zh: 'Chinese', ko: 'Korean',
  pl: 'Polish', ru: 'Russian', ca: 'Catalan', el: 'Greek', cs: 'Czech', hu: 'Hungarian', tr: 'Turkish', ar: 'Arabic',
};
const KIND_NAMES = { official: 'Official releases', hack: 'ROM hacks', homebrew: 'Homebrew' };

/** Does a row pass the dropdown filters (optionally ignoring one of them)? */
function passesFacets(r, skip = null) {
  if (skip !== 'system' && facets.system && r.system !== facets.system) return false;
  if (skip !== 'language' && facets.language && !(r.languages || []).includes(facets.language)) return false;
  if (skip !== 'kind' && facets.kind && r.kind !== facets.kind) return false;
  if (skip !== 'players' && facets.players === 'single' && r.players !== 1) return false;
  if (skip !== 'players' && facets.players === 'multi' && !(r.players >= 2)) return false;
  if (skip !== 'genre' && facets.genre && r.genre !== facets.genre) return false;
  return true;
}

function facetBar(rows) {
  // Each dropdown counts games that match the *other* filters, so the numbers
  // say what you'd get by picking that option.
  const tally = (key, valuesOf) => {
    const m = new Map();
    for (const r of rows) if (passesFacets(r, key)) for (const v of valuesOf(r)) if (v) m.set(v, (m.get(v) || 0) + 1);
    return m;
  };
  const select = (key, anyLabel, options) => h('select', {
    class: `facet ${facets[key] ? 'active' : ''}`, 'aria-label': anyLabel,
    onchange: (e) => { facets[key] = e.target.value; renderGames(); },
  },
  h('option', { value: '' }, anyLabel),
  options.map(([value, label, n]) => h('option', { value, selected: facets[key] === value }, `${label} (${n})`)));
  const byCount = (m, names = {}) => [...m].sort((a, b) => b[1] - a[1]).map(([v, n]) => [v, names[v] || v, n]);
  const byName = (m) => [...m].sort((a, b) => a[0].localeCompare(b[0])).map(([v, n]) => [v, v, n]);
  const players = tally('players', (r) => [r.players === 1 ? 'single' : r.players >= 2 ? 'multi' : null]);
  const anySet = Object.values(facets).some(Boolean);
  return h('div', { class: 'facets' },
    select('system', 'All systems', byName(tally('system', (r) => [r.system]))),
    select('language', 'Any language', byCount(tally('language', (r) => r.languages || []), LANG_NAMES)),
    select('kind', 'Official, hacks & homebrew', ['official', 'hack', 'homebrew']
      .map((k) => [k, KIND_NAMES[k], tally('kind', (r) => [r.kind]).get(k) || 0])),
    select('players', 'Any number of players', [['single', 'Single player', players.get('single') || 0], ['multi', 'Multiplayer (2+)', players.get('multi') || 0]]),
    select('genre', 'Any genre', byName(tally('genre', (r) => [r.genre]))),
    anySet ? h('button', { class: 'btn small', onclick: () => { for (const k of Object.keys(facets)) facets[k] = ''; renderGames(); } }, 'Clear filters') : null);
}

function filteredRows() {
  if (!lib) return [];
  const q = query.trim().toLowerCase();
  const rows = lib.rows.filter((r) => {
    if (q && !r.path.toLowerCase().includes(q) && !gameTitle(r.path).toLowerCase().includes(q)) return false;
    if (!passesFacets(r)) return false;
    if (filter === 'fav') return r.favorite;
    if (filter === 'recent') return Boolean(r.lastPlayed);
    if (filter === 'unpack') return Boolean(r.mine && r.unpack);
    if (filter === 'ready') return r.status === 'both';
    if (filter === 'download') return r.status === 'theirs' || r.status === 'different';
    if (filter === 'mine') return r.status === 'mine' || r.status === 'unknown';
    return true;
  });
  if (filter === 'recent') rows.sort((a, b) => b.lastPlayed - a.lastPlayed);
  else rows.sort((a, b) => (b.favorite - a.favorite) || gameTitle(a.path).localeCompare(gameTitle(b.path)));
  return rows;
}

const UNPACK_WHY = {
  disc: "This disc game is inside a .zip/.7z. RetroArch only takes one file out of it, so music tracks go missing or the game won't start.",
  noext: "This file is an archive whose name lost its .zip/.7z ending, so RetroArch can't tell what it is.",
};

function unpackGame(r) {
  const name = r.mine.path.split('/').pop();
  const ok = window.confirm(`Unpack ${name}?\n\n` +
    'Its files (for a disc: the .cue and .bin tracks) are put in the same folder, and the archive goes to the Recycle Bin, so you can restore it from there.\n\n' +
    `Unpacked games take more space. When you host it, ${buddyName()} downloads the unpacked version.`);
  if (!ok) return;
  if (drawer && drawer.path === r.path) drawer = null;
  act(async () => { const res = await rc.unpackGame(r.mine.sha256); await loadLibrary(); return res; },
    { success: (res) => `Unpacked: ${gameTitle(res.game)}. The archive is in the Recycle Bin.` });
}

function gameRow(r) {
  const canHost = r.mine && !S.hosting && !S.playing;
  const actions = [];
  if (r.mine && r.unpack) {
    actions.push(h('button', {
      class: 'btn small warn', disabled: Boolean(S.busy) || !canHost, title: UNPACK_WHY[r.unpack],
      onclick: () => unpackGame(r),
    }, 'Unpack'));
  }
  if (r.mine) {
    actions.push(h('button', {
      class: 'btn small primary', disabled: !canHost || !r.coreInstalled,
      title: !r.coreInstalled
        ? (r.coreName ? `${r.coreName} isn't installed. Install it on the RetroArch page.` : 'No core set for this file type (Settings → Cores)')
        : `Start ${gameTitle(r.path)} and invite ${buddyName()}`,
      onclick: () => act(() => rc.host(r.mine.sha256), { success: `Hosting ${gameTitle(r.path)}` }),
    }, 'Host'));
  }
  if (r.status === 'theirs' || r.status === 'different') {
    actions.push(h('button', {
      class: 'btn small cyan', disabled: Boolean(S.busy),
      title: r.status === 'different' ? 'Replace your copy with your buddy\'s (yours is kept as .old)' : '',
      onclick: () => act(async () => { await rc.sync([r.theirs.sha256]); await loadLibrary(); },
        { success: `Got ${gameTitle(r.path)}` }),
    }, r.status === 'different' ? 'Use buddy\'s' : 'Get it'));
  }
  if (S.buddy.status === 'online' && (r.mine || r.theirs)) {
    actions.push(h('button', {
      class: 'btn small', title: `Ask ${buddyName()} to play this`,
      onclick: () => act(() => rc.suggest((r.mine || r.theirs).sha256), { success: `Suggested to ${buddyName()}` }),
    }, 'Suggest'));
  }
  const core = [
    r.coreName ? r.coreName.replace(/_libretro$/, '') : 'no core set',
    r.players === 1 ? '1 player' : r.players ? `${r.players} players` : null,
    r.genre || null,
    r.kind === 'hack' ? 'hack' : r.kind === 'homebrew' ? 'homebrew' : null,
  ].filter(Boolean).join(' · ');
  const entry = r.mine || r.theirs;
  return h('div', {
    class: `game clickable ${drawer && drawer.path === r.path ? 'selected' : ''}`,
    title: 'Details and cheats',
    onclick: (e) => { if (!e.target.closest('button, select, input, a')) openDrawer(r); },
  },
    cover(r),
    h('div', { style: 'min-width:0' },
      h('div', { class: 'title', title: r.path }, starButton(r), gameTitle(r.path)),
      h('div', { class: 'meta', title: r.path }, metaLine(r, entry.size, `${core}${r.mine && !r.coreInstalled && r.coreName ? ' (not installed)' : ''}`))),
    r.mine && r.unpack
      ? h('span', { class: 'badge different', title: UNPACK_WHY[r.unpack] }, 'Needs unpacking')
      : h('span', { class: `badge ${r.status}` }, r.status === 'theirs' ? `${buddyName()} has it` : STATUS_TEXT[r.status]),
    h('div', { class: 'actions' }, actions));
}

function renderGames() {
  const root = $('#view-games');
  if (gamesTab === 'get') { renderGamesGet(root); return; }
  const rows = lib ? lib.rows : [];
  const count = (pred) => rows.filter(pred).length;
  const needs = count((r) => r.status === 'theirs' || r.status === 'different');
  const chips = [
    ['all', 'All', rows.length],
    ['ready', 'Ready to play', count((r) => r.status === 'both')],
    ['download', 'Needs download', needs],
    ['mine', 'Only mine', count((r) => r.status === 'mine' || r.status === 'unknown')],
    ['fav', '★ Favorites', count((r) => r.favorite)],
    ['recent', 'Recently played', count((r) => r.lastPlayed)],
  ];
  const unpackN = count((r) => r.mine && r.unpack);
  if (unpackN || filter === 'unpack') chips.push(['unpack', '⚠ Needs unpacking', unpackN]);
  const search = h('input', {
    type: 'search', placeholder: 'Search games', value: query,
    oninput: (e) => { query = e.target.value; renderGameList(); },
  });
  const activeDls = get.state ? get.state.downloads.filter((d) => d.status === 'downloading' || d.status === 'queued').length : 0;
  mount(root,
    h('div', { class: 'view-head' },
      h('h1', {}, 'Games'),
      h('div', { class: 'view-actions' },
        h('div', { id: 'games-tabs', class: 'tab-bar' },
          h('button', { class: `tab ${gamesTab === 'library' ? 'active' : ''}`, 'data-games': 'library', onclick: () => { gamesTab = 'library'; renderGames(); } }, 'Library'),
          h('button', { class: `tab ${gamesTab === 'get' ? 'active' : ''}`, 'data-games': 'get', onclick: () => { gamesTab = 'get'; renderGames(); } }, activeDls ? `Get games (${activeDls})` : 'Get games')))),
    h('div', { class: 'toolbar' },
      h('div', { style: 'display:flex;gap:8px;align-items:center;flex:1' },
        search,
        h('label', { class: 'p1-select', title: 'Who controls Player 1 when you host. The other person gets Player 2.' }, 'P1:',
          h('select', { onchange: (e) => act(() => rc.saveSettings({ hostPlayer: Number(e.target.value) }), { success: 'Saved' }) },
            h('option', { value: '1', selected: S.config.hostPlayer === 1 }, 'me'),
            h('option', { value: '2', selected: S.config.hostPlayer === 2 }, buddyName())))),
      h('div', { style: 'display:flex;gap:6px' },
        h('button', { class: 'btn', onclick: pickGame }, '🎲 Pick a game'),
        h('button', { class: 'btn', onclick: () => act(() => loadLibrary(true)) }, 'Refresh'),
        lib && lib.buddyOnline && needs
          ? h('button', {
            class: 'btn cyan', disabled: Boolean(S.busy),
            onclick: () => act(async () => { await rc.sync(); await loadLibrary(); }, { success: 'Library synced' }),
          }, `Get all ${needs} from ${buddyName()}`)
          : null)),
    h('div', { class: 'chips' }, chips.map(([key, label, n]) => h('button', {
      class: `chip ${filter === key ? 'active' : ''}`,
      onclick: () => { filter = key; renderGames(); },
    }, label, h('span', { class: 'count' }, n)))),
    facetBar(rows),
    pickCard(),
    h('div', { id: 'game-list', class: 'games' }));
  renderGameList();
}

function renderGamesGet(root) {
  if (!get.state) {
    mount(root,
      h('div', { class: 'view-head' },
        h('h1', {}, 'Games'),
        h('div', { class: 'view-actions' },
          h('div', { id: 'games-tabs', class: 'tab-bar' },
            h('button', { class: `tab ${gamesTab === 'library' ? 'active' : ''}`, 'data-games': 'library', onclick: () => { gamesTab = 'library'; renderGames(); } }, 'Library'),
            h('button', { class: 'tab active', 'data-games': 'get', onclick: () => { gamesTab = 'get'; renderGames(); } }, 'Get games')))),
      h('p', { class: 'muted' }, 'Loading…'));
    loadGetState().catch((err) => toast(err.message, 'error'));
    return;
  }
  const typing = document.activeElement && document.activeElement.id === 'get-q';
  const activeDls = get.state.downloads.filter((d) => d.status === 'downloading' || d.status === 'queued').length;
  mount(root,
    h('div', { class: 'view-head' },
      h('h1', {}, 'Games'),
      h('div', { class: 'view-actions' },
        h('div', { id: 'games-tabs', class: 'tab-bar' },
          h('button', { class: `tab ${gamesTab === 'library' ? 'active' : ''}`, 'data-games': 'library', onclick: () => { gamesTab = 'library'; renderGames(); } }, 'Library'),
          h('button', { class: 'tab active', 'data-games': 'get', onclick: () => { gamesTab = 'get'; renderGames(); } }, activeDls ? `Get games (${activeDls})` : 'Get games')))),
    h('p', { class: 'muted', style: 'margin-top:-6px' },
      'Search game lists from ROM sites and download straight into your games folder',
      get.state.romsDir ? h('span', { class: 'mono' }, ` (${get.state.romsDir})`) : '',
      `, sorted by system, so they show up in your library and ${buddyName()} can get them too. `,
      'Only download games you own or are allowed to.'),
    getDownloadsCard(),
    getSearchCard(),
    get1g1rCard(),
    getListsCard());
  renderGetResults();
  if (typing) { const s = $('#get-q'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }
}

function renderGameList() {
  const list = $('#game-list');
  if (!list) return;
  if (!lib) return mount(list, h('div', { class: 'empty' }, 'Scanning your library…'));
  const rows = filteredRows();
  if (!lib.rows.length) {
    return mount(list, h('div', { class: 'empty' },
      h('h2', {}, 'No games yet'),
      h('p', {}, 'Put ROMs you own in your ROM folder (subfolders are fine), then hit Refresh.'),
      h('p', { class: 'mono' }, lib.romsDir),
      h('button', { class: 'btn', onclick: () => act(() => rc.openPath(lib.romsDir)) }, 'Open ROM folder'),
      S.buddy.status === 'online' ? null : h('p', { class: 'small' }, 'Once your buddy is connected, their games show up here too.')));
  }
  if (!rows.length) return mount(list, h('div', { class: 'empty' }, 'No games match.'));
  mount(list, rows.map(gameRow));
}

function modePicker(current, onPick) {
  const modes = [
    ['tailscale', 'Tailscale', 'Both install Tailscale. Encrypted, no router setup. Recommended.'],
    ['direct', 'Direct', 'Same home network, or the host forwards ports.'],
    ['relay', 'Relay', 'Gameplay goes through a libretro relay. File sync still needs a direct route.'],
  ];
  return h('div', { class: 'modes' }, modes.map(([key, name, desc]) => h('button', {
    class: `mode ${current === key ? 'active' : ''}`, type: 'button', onclick: () => onPick(key),
  }, h('strong', {}, name), h('span', {}, desc))));
}

function modeHelp(cfg) {
  if (cfg.connectionMode === 'tailscale') return tailscalePanel();
  if (cfg.connectionMode === 'relay') {
    return h('div', { class: 'callout' },
      `Netplay goes through the ${cfg.relayServer} relay, and the guest joins from RetroArch → Netplay → Refresh Host List. `,
      `Downloading games still needs TCP ${cfg.syncPort} reachable on the host (Tailscale or a port forward).`);
  }
  return h('div', { class: 'callout info' },
    'On the same Wi-Fi, use the LAN address. Over the internet, whoever hosts forwards these TCP ports on their router: ',
    h('b', {}, `${cfg.syncPort}`), ' (file sync) and ', h('b', {}, `${cfg.netplayPort}`),
    ' (netplay). Use their public IP as the address. Files travel unencrypted in this mode; Tailscale is safer.');
}

// This PC's internet address, looked up by the app (no "what is my IP" site needed).
let publicIp = { address: null, error: null, loading: false };

function loadPublicIp(refresh = false) {
  if (publicIp.loading) return;
  publicIp = { ...publicIp, loading: true, error: null };
  if (view === 'settings' && settingsTab === 'connect') renderSettings();
  rc.publicIp({ refresh })
    .then((r) => { publicIp = { address: r.address, error: null, loading: false }; })
    .catch((err) => { publicIp = { address: null, error: err.message, loading: false }; })
    .then(() => { if (view === 'settings' && settingsTab === 'connect') renderSettings(); });
}

function publicIpRow(cfg) {
  // Direct mode over the internet is when your buddy needs it: look it up right away.
  if (cfg.connectionMode === 'direct' && !publicIp.address && !publicIp.error && !publicIp.loading) {
    setTimeout(() => loadPublicIp(), 0);
  }
  const tag = h('span', { class: 'tag' }, 'Internet');
  let body;
  if (publicIp.address) {
    body = [h('span', { class: 'mono' }, publicIp.address), tag,
      h('button', { class: 'link-btn small', onclick: () => act(() => rc.copy(publicIp.address), { success: 'Copied' }) }, 'Copy')];
  } else if (publicIp.loading) {
    body = [h('span', { class: 'muted small' }, 'Looking up your internet address…'), tag];
  } else {
    body = [h('button', { class: 'link-btn small', onclick: () => loadPublicIp(true) }, publicIp.error ? 'Try again' : 'Show my internet address'), tag];
  }
  return [
    h('div', { class: 'addr' }, body),
    publicIp.error ? h('div', { class: 'hint small', style: 'color:var(--bad)' }, publicIp.error) : null,
    h('div', { class: 'hint small muted' }, cfg.connectionMode === 'tailscale'
      ? 'With Tailscale, send the Tailscale address. The internet address is only for Direct mode.'
      : 'On the same Wi-Fi, send the LAN address. Over the internet, send the Internet one (the host also needs the ports forwarded).'),
  ];
}

let inviteKey = '';
let inviteCode = '';
let inviteRedeem = '';
/** One code with the secret, a Tailscale key and this PC's address. The buddy pastes it once. */
function inviteCard() {
  const cfg = S.config;
  const ts = S.tailscale;
  const wantsTs = cfg.connectionMode === 'tailscale';
  const onTs = wantsTs && ts.installed && ts.state === 'Running';
  const link = (label, url) => h('button', { class: 'link-btn', onclick: () => act(() => rc.openUrl(url)) }, label);
  const keyInput = h('input', { type: 'text', class: 'secret', placeholder: 'tskey-auth-…', value: inviteKey, oninput: (e) => { inviteKey = e.target.value.trim(); inviteCode = ''; makeBtn.disabled = !/^tskey-/.test(inviteKey); } });
  const makeBtn = h('button', {
    class: 'btn primary', disabled: onTs && !/^tskey-/.test(inviteKey),
    onclick: () => act(async () => { inviteCode = await rc.makeInvite({ tsKey: onTs ? inviteKey : null }); render(); }),
  }, 'Make invite code');
  const redeemInput = h('input', { type: 'text', class: 'secret', placeholder: 'RC1-…', value: inviteRedeem, oninput: (e) => { inviteRedeem = e.target.value.trim(); } });

  let make;
  if (wantsTs && !onTs) {
    make = h('div', { class: 'callout' }, 'Set up Tailscale first (sign in below), so the invite can bring your buddy onto your Tailscale network.');
  } else {
    make = [
      onTs ? h('ol', { class: 'tight' },
        h('li', {}, link('Create a Tailscale key', ts.keysPage), ' (click Generate auth key, leave Reusable off, copy it).'),
        h('li', {}, 'Paste it here:', h('div', { class: 'row', style: 'margin-top:6px' }, keyInput))) : null,
      makeBtn,
      inviteCode ? h('div', { class: 'row', style: 'margin-top:10px' },
        h('input', { type: 'text', readonly: true, class: 'secret', value: inviteCode }),
        h('button', { class: 'btn', onclick: () => act(() => rc.copy(inviteCode), { success: 'Invite copied. Send it to your buddy privately.' }) }, 'Copy')) : null,
      inviteCode ? h('div', { class: 'hint' }, 'Send it privately (text or DM). Your buddy pastes it in RetroConnect and everything connects by itself.') : null,
    ];
  }
  return h('div', { class: 'card', style: 'margin-top:16px' },
    h('h2', {}, 'Invite your buddy'),
    h('p', { class: 'muted small', style: 'margin-top:0' }, 'One code with everything they need: the shared secret', onTs ? ', a Tailscale key and your address.' : '.'),
    make,
    h('details', { class: 'ts-help', style: 'margin-top:12px' },
      h('summary', {}, 'Got an invite code from your buddy?'),
      h('div', { class: 'row', style: 'margin-top:8px' }, redeemInput,
        h('button', {
          class: 'btn primary', disabled: Boolean(S.busy),
          onclick: () => act(async () => { await rc.redeemInvite(inviteRedeem); inviteRedeem = ''; }, { success: 'Invite accepted. You\'re connected.' }),
        }, 'Use invite'))));
}

/** Direct mode: are this PC's ports open from the internet? Works without the buddy. */
function portCheckCard() {
  const r = S.portCheck;
  const lan = (S.addresses.find((a) => a.kind === 'lan') || {}).address || 'this PC';
  let body = h('p', { class: 'muted small', style: 'margin:0' },
    `Whoever hosts over the internet needs TCP ${S.config.syncPort} (file sync) and ${S.config.netplayPort} (netplay) open. `,
    'This asks portchecker.io to try them from outside, so it sees your internet address. Your buddy doesn\'t need to be online.');
  if (r && r.running) body = h('div', { class: 'pad-waiting', style: 'margin:0' }, h('span', { class: 'pulse' }), 'Checking from the internet… (up to 20 seconds)');
  else if (r && r.error) body = h('div', { class: 'bad-text' }, r.error);
  else if (r && r.ports) {
    const closed = r.ports.filter((p) => !p.open);
    body = h('div', { class: 'checks' },
      r.ports.map((p) => h('div', { class: 'check-line' },
        h('span', { class: p.open ? 'ok-text' : 'bad-text' }, p.open ? '✓' : '✗'),
        h('div', {}, h('b', {}, `Port ${p.port}: ${p.open ? 'open' : 'closed'}`), h('div', { class: 'muted small' }, p.purpose),
          p.listening === false ? h('div', { class: 'muted small' }, `Couldn't test it: ${p.error}. Close whatever is using it.`) : null))),
      closed.length
        ? h('div', { class: 'callout' }, h('b', {}, 'To open them:'),
          h('ol', { class: 'tight' },
            h('li', {}, `On your router (usually http://192.168.1.1 or 10.0.0.1), forward TCP ${closed.map((p) => p.port).join(' and ')} to ${lan}.`),
            h('li', {}, 'When Windows Firewall asks about RetroConnect or RetroArch, click Allow.'),
            h('li', {}, 'Some internet providers share one address between customers (CGNAT); then forwarding can\'t work. Use Tailscale instead.')))
        : h('div', { class: 'ok-text small' }, `Your buddy can reach you at ${r.publicIp}.`),
      h('div', { class: 'muted small' }, `Checked ${new Date(r.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} for ${r.publicIp}`));
  }
  return h('div', { class: 'card', style: 'margin-top:16px' },
    h('div', { class: 'row' }, h('h2', { style: 'margin:0;flex:1' }, 'Are my ports open?'),
      h('button', { class: 'btn', disabled: Boolean(r && r.running), onclick: () => act(() => rc.checkPorts()) },
        r && r.at ? 'Check again' : 'Check my ports')),
    h('div', { style: 'margin-top:10px' }, body));
}

function compatNotes() {
  const c = S.compat;
  if (!c || !c.warnings.length) return null;
  return h('div', { class: 'compat' }, c.warnings.map((w) => h('div', { class: 'warn-text small' }, `⚠ ${w.text} `,
    w.fix && w.fix.action === 'match-retroarch' ? h('button', {
      class: 'btn small', disabled: Boolean(S.busy),
      onclick: () => act(() => rc.installRetroArch(w.fix.version), { success: `RetroArch ${w.fix.version} installed. Now hit Join.` }),
    }, `Match their RetroArch (${w.fix.version})`) : null)));
}

function connectionCheckCard() {
  const r = S.connCheck;
  const b = S.buddy || {};
  const who = b.nickname || 'your buddy';
  const online = b.status === 'online';
  const fixHint = (dir) => {
    if (S.config.connectionMode === 'tailscale') return 'Check Tailscale is connected on both PCs and that Windows Firewall allows RetroArch.';
    return dir === 'from'
      ? `Forward TCP ${S.config.netplayPort} to this PC on your router, and allow RetroArch in Windows Firewall. Or switch to Tailscale.`
      : `${who} needs to forward TCP ${S.config.netplayPort} to their PC and allow RetroArch in Windows Firewall. Or you both switch to Tailscale.`;
  };
  const line = (ok, title, detail) => h('div', { class: 'check-line' },
    h('span', { class: ok ? 'ok-text' : 'bad-text' }, ok ? '✓' : '✗'),
    h('div', {}, h('b', {}, title), detail ? h('div', { class: 'muted small' }, detail) : null));
  let body = h('p', { class: 'muted small', style: 'margin:0' }, `Measures the lag to ${who} and tests both directions of the netplay port (${S.config.netplayPort}), so you know a game will connect before you start one.`);
  if (r && r.running) body = h('div', { class: 'pad-waiting', style: 'margin:0' }, h('span', { class: 'pulse' }), 'Checking… (about 5 seconds)');
  else if (r && r.error) body = h('div', { class: 'bad-text' }, r.error);
  else if (r && r.ping) {
    const p = r.ping;
    body = h('div', { class: 'checks' },
      h('div', { class: 'check-line' }, h('span', { class: `ping ${p.quality}` }, `${p.median} ms`),
        h('div', {}, h('b', {}, `Lag: ${{ great: 'great', good: 'good', ok: 'playable', poor: 'high, expect some stutter' }[p.quality]}`),
          h('div', { class: 'muted small' }, `round trip, varies by ${p.jitter} ms`))),
      r.relay
        ? h('div', { class: 'muted small' }, 'Relay mode: gameplay goes through libretro\'s relay server, so no ports need to be open.')
        : [
          line(r.toBuddy.reachable, `You can join ${who}'s games`, r.toBuddy.reachable ? null : `${r.toBuddy.error}. ${fixHint('to')}`),
          line(r.fromBuddy.reachable, `${who} can join your games`, r.fromBuddy.reachable ? null : `${r.fromBuddy.error}. ${fixHint('from')}`),
          h('div', { class: 'muted small' }, 'RetroArch itself asks Windows Firewall for permission the first time it hosts. Click Allow.'),
        ],
      h('div', { class: 'muted small' }, `Lag smoothing: ${lagText(S.lag)}`),
      h('div', { class: 'muted small' }, `Checked ${new Date(r.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`));
  }
  return h('div', { class: 'card', style: 'margin-top:16px' },
    h('div', { class: 'row' }, h('h2', { style: 'margin:0;flex:1' }, 'Connection check'),
      h('button', { class: 'btn', disabled: !online || (r && r.running) || Boolean(S.hosting || S.playing), onclick: () => act(() => rc.checkConnection()) },
        r && r.at ? 'Check again' : 'Check connection')),
    h('div', { style: 'margin-top:10px' }, online ? body : h('p', { class: 'muted small', style: 'margin:0' }, `Connect to ${who} first.`)));
}

function discordCard() {
  const cfg = S.config;
  const input = h('input', { type: 'text', value: cfg.discordUrl, placeholder: 'https://discord.gg/abc123' });
  const b = S.buddy || {};
  return h('div', { class: 'card', style: 'margin-top:16px' },
    h('h2', {}, 'Discord'),
    h('p', { class: 'muted small', style: 'margin-top:0' },
      'Paste an invite (discord.gg/…) or a channel link for the Discord you both use. It shows up as an "Open Discord" button for both of you, so you can jump into voice when a game starts.'),
    h('div', { class: 'row' }, input,
      h('button', { class: 'btn primary', onclick: () => act(() => rc.saveSettings({ discordUrl: input.value }), { success: input.value ? 'Discord link saved' : 'Discord link removed' }) }, 'Save'),
      S.discord ? discordButton('btn') : null),
    !cfg.discordUrl && b.discordUrl ? h('div', { class: 'hint small muted', style: 'margin-top:8px' }, `Using ${b.nickname}'s link: ${b.discordUrl}`) : null);
}

function renderSettings() {
  if (!draft) draft = JSON.parse(JSON.stringify(S.config));
  const root = $('#view-settings');
  mount(root,
    h('div', { class: 'view-head' },
      h('h1', {}, 'Settings'),
      h('div', { class: 'view-actions' },
        h('div', { id: 'settings-tabs', class: 'tab-bar' },
          h('button', { class: `tab ${settingsTab === 'general' ? 'active' : ''}`, 'data-settings': 'general' }, 'General'),
          h('button', { class: `tab ${settingsTab === 'connect' ? 'active' : ''}`, 'data-settings': 'connect' }, 'Connect'),
          h('button', { class: `tab ${settingsTab === 'retroarch' ? 'active' : ''}`, 'data-settings': 'retroarch' }, 'RetroArch')))),
    settingsTab === 'general' ? renderSettingsGeneral() : null,
    settingsTab === 'connect' ? renderSettingsConnect() : null,
    settingsTab === 'retroarch' ? renderSettingsRetroArch() : null);
}

function renderSettingsGeneral() {
  const d = draft;
  const bind = (key, transform = (v) => v) => (e) => { d[key] = transform(e.target.type === 'checkbox' ? e.target.checked : e.target.value); };
  const browse = (key, title) => h('button', {
    class: 'btn', type: 'button',
    onclick: async () => {
      const p = await act(() => rc.pickFolder(title, d[key] || undefined));
      if (p) { d[key] = p; renderSettings(); }
    },
  }, 'Browse…');
  const raText = d.retroarchCommand.join(' ');
  const coreRows = Object.entries(d.coreMap).sort(([a], [b]) => a.localeCompare(b));
  const installed = new Set((lib ? lib.cores : []).map((c) => c.name));

  return [
    h('div', { class: 'grid-2' },
      h('div', { class: 'card' },
        h('h2', {}, 'You'),
        h('div', { class: 'field' }, h('label', {}, 'Nickname'),
          h('input', { type: 'text', value: d.nickname, oninput: bind('nickname') })),
        h('div', { class: 'field' }, h('label', {}, 'ROM folder'),
          h('div', { class: 'row' }, h('input', { type: 'text', value: d.romsDir, oninput: bind('romsDir') }), browse('romsDir', 'Choose your ROM folder')),
          h('div', { class: 'hint' }, 'Games from your buddy are saved here too.')),
        h('div', { class: 'field' }, h('label', {}, 'Received files folder'),
          h('div', { class: 'row' }, h('input', { type: 'text', value: d.receiveDir, placeholder: S.files ? `Default: ${S.files.receiveDir}` : '', oninput: bind('receiveDir') }), browse('receiveDir', 'Where should files from your buddy go?')),
          h('div', { class: 'hint' }, 'Other files your buddy sends you (Files page). Leave empty for Downloads\\RetroConnect.')),
        h('div', { class: 'field' }, h('label', {}, 'RetroArch'),
          h('div', { class: 'row' },
            h('input', { type: 'text', value: raText, placeholder: `Auto: ${S.retroarch.command.join(' ') || 'not found'}`, oninput: (e) => { d.retroarchCommand = e.target.value.trim() ? [e.target.value.trim()] : []; } }),
            h('button', {
              class: 'btn', type: 'button',
              onclick: async () => { const p = await act(() => rc.pickFile('Find RetroArch')); if (p) { d.retroarchCommand = [p]; renderSettings(); } },
            }, 'Browse…')),
          h('div', { class: 'hint' }, S.retroarch.version ? `Using RetroArch ${S.retroarch.version}. Leave blank to auto-detect.` : 'Leave blank to auto-detect.'),
          retroarchInstaller()),
        h('div', { class: 'field' }, h('label', {}, 'Cores folder'),
          h('div', { class: 'row' }, h('input', { type: 'text', value: d.coresDir, placeholder: `Auto: ${S.coresDir}`, oninput: bind('coresDir') }), browse('coresDir', "Choose RetroArch's cores folder")))),
      h('div', { class: 'card' },
        h('h2', {}, 'Network'),
        h('div', { class: 'field' }, h('div', { class: 'label' }, 'Connection'),
          modePicker(d.connectionMode, (m) => { d.connectionMode = m; renderSettings(); })),
        d.connectionMode === 'relay' ? h('div', { class: 'field' }, h('label', {}, 'Relay server'),
          h('select', { onchange: bind('relayServer') },
            ['nyc', 'madrid', 'saopaulo', 'singapore'].map((r) => h('option', { value: r, selected: d.relayServer === r }, r)))) : null,
        h('div', { class: 'row' },
          h('div', { class: 'field', style: 'flex:1' }, h('label', {}, 'Netplay port'),
            h('input', { type: 'number', value: d.netplayPort, oninput: bind('netplayPort', Number) })),
          h('div', { class: 'field', style: 'flex:1' }, h('label', {}, 'Sync port'),
            h('input', { type: 'number', value: d.syncPort, oninput: bind('syncPort', Number) }))),
        lagField(d))),
    h('div', { class: 'card', style: 'margin-top:16px' },
      h('h2', {}, 'Appearance'),
      h('div', { class: 'field' }, h('label', {}, 'Theme'),
        h('select', {
          onchange: (e) => { d.theme = e.target.value; applyTheme(d.theme); },
        },
        THEMES.map(([value, label]) => h('option', { value, selected: d.theme === value }, label))),
        h('div', { class: 'hint' }, 'Shows right away; Save settings to keep it.')),
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: d.retroEffects, onchange: bind('retroEffects') }),
        h('div', {}, h('div', {}, h('b', {}, 'Retro effects')),
          h('div', { class: 'muted small' }, 'The moving background (scrolling world, or neon grid and CRT lines). Turn off for a still background (also off if Windows has animations turned off).'))),
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: d.showBoxArt, onchange: bind('showBoxArt') }),
        h('div', {}, h('div', {}, h('b', {}, 'Show box art')),
          h('div', { class: 'muted small' }, 'Covers come from libretro\'s thumbnail server (the one RetroArch uses), or its copy on GitHub, looked up by game name, and are stored on this PC.'),
          h('button', { class: 'btn small', style: 'margin-top:6px', type: 'button',
            onclick: (e) => { e.preventDefault(); act(async () => { const r = await rc.retryBoxArt(); await loadLibrary(); return r; },
              { success: (r) => (r.count ? `Looking for covers for ${r.count} game${r.count === 1 ? '' : 's'} again. They appear as they're found.` : 'Looking for missing covers again.') }); } },
            'Look for missing covers again')))),
    h('div', { class: 'card', style: 'margin-top:16px' },
      h('h2', {}, 'Sharing & Privacy'),
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: d.discordPresence !== false, onchange: bind('discordPresence') }),
        h('div', {}, h('div', {}, h('b', {}, 'Show what I\'m playing on Discord')),
          h('div', { class: 'muted small' }, 'Your Discord profile shows the game you\'re playing, who you\'re playing with, or the video you\'re watching together. Needs the Discord app open on this PC.'))),
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: d.shareSaves, onchange: bind('shareSaves') }),
        h('div', {}, h('div', {}, h('b', {}, 'Share game saves')),
          h('div', { class: 'muted small' }, `When you host, RetroConnect grabs ${buddyName()}'s save for that game if it's newer, so co-op progress carries over. Yours is kept as a backup.`))),
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: d.shareLibrary, onchange: bind('shareLibrary') }),
        h('div', {}, h('div', {}, h('b', {}, 'Share my library while the app is open')),
          h('div', { class: 'muted small' }, 'Lets your buddy see your games and download them. When off, sharing only happens while you host.'))),
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: d.buildbotFallback, onchange: bind('buildbotFallback') }),
        h('div', {}, h('div', {}, h('b', {}, 'Download cores from libretro when we\'re on different systems')),
          h('div', { class: 'muted small' }, 'A Windows core can\'t run on a Mac (and so on), so the same core is fetched from the official libretro buildbot.')))),
    updatesCard(d),
    h('div', { class: 'card', style: 'margin-top:16px' },
      h('h2', {}, 'Streaming'),
      h('div', { class: 'field' }, h('label', {}, 'TMDB API key'),
        h('input', { type: 'text', value: d.tmdbApiKey || '', placeholder: 'Paste your TMDB v3 API key', oninput: bind('tmdbApiKey') }),
        h('div', { class: 'hint' }, 'Needed for the Streaming page. Get a free key at ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); rc.openUrl('https://www.themoviedb.org/settings/api'); } }, 'themoviedb.org/settings/api'), '. Save settings after entering it.'))),
    h('div', { class: 'card', style: 'margin-top:16px' },
      h('h2', {}, 'Cores'),
      h('p', { class: 'muted small', style: 'margin-top:0' }, 'Which core runs each file type. Both players should use the same one. Installed cores are listed in green.'),
      h('div', { class: 'row', style: 'flex-wrap:wrap;margin-bottom:12px' },
        h('button', {
          class: 'btn small',
          disabled: Boolean(S.busy) || Boolean(S.hosting) || Boolean(S.playing),
          onclick: () => act(() => rc.updateCores(), {
            success: (r) => {
              const parts = [];
              if (r.updated.length) parts.push(`Updated ${r.updated.length} of ${r.checked} cores`);
              if (r.installed && r.installed.length) parts.push(`Installed ${r.installed.length} new core(s)`);
              return parts.length ? parts.join('. ') : `All ${r.checked} cores are already the latest`;
            },
          }),
        }, S.busy === 'Updating cores' ? 'Updating cores…' : 'Update cores to latest'),
        h('button', {
          class: 'btn small',
          disabled: Boolean(S.busy) || Boolean(S.hosting) || Boolean(S.playing),
          onclick: () => act(() => rc.installBios(), {
            success: (r) => r.installed.length ? `Installed ${r.installed.length} BIOS file(s)` : 'All BIOS files are already installed',
          }),
        }, S.busy === 'Installing BIOS files' ? 'Installing BIOS…' : 'Install BIOS files'),
        h('button', {
          class: 'btn small',
          disabled: Boolean(S.busy) || Boolean(S.hosting) || Boolean(S.playing),
          onclick: () => act(() => rc.fixAudio(), {
            success: 'Audio settings applied — threaded video, higher latency, flexible timing. Restart any running game to hear the difference.',
          }),
        }, 'Fix choppy audio'),
        h('span', { class: 'muted small' }, `Downloads the newest build of every installed core from libretro and installs any missing cores from your core map (like RetroArch's Online Updater). Old copies are kept as .old. When ${buddyName()} joins your games, they get your copy automatically. Install BIOS files downloads required BIOS for systems like PS2 and Saturn.`)),
      h('table', { class: 'cores' }, h('tbody', {}, coreRows.map(([ext, core]) => h('tr', {},
        h('td', {}, `.${ext}`),
        h('td', {}, h('input', {
          type: 'text', value: core, style: installed.has(core) ? 'color:var(--ok)' : '',
          oninput: (e) => { d.coreMap[ext] = e.target.value.trim(); },
        }))))))),
    h('div', { class: 'save-bar' },
      h('button', {
        class: 'btn primary',
        onclick: () => act(async () => {
          for (const [k, v] of Object.entries(d.coreMap)) if (!v) delete d.coreMap[k];
          await rc.saveSettings(d);
          draft = null;
          await loadLibrary();
        }, { success: 'Settings saved' }),
      }, 'Save settings'),
      h('button', { class: 'btn', onclick: () => { draft = null; renderSettings(); } }, 'Discard changes'))];
}

function renderSettingsConnect() {
  const cfg = S.config;
  const b = S.buddy || {};
  const addrInput = h('input', { type: 'text', value: cfg.peerAddress, placeholder: 'e.g. 100.101.102.103 or 192.168.1.20' });
  const save = (partial, msg) => act(() => rc.saveSettings(partial), { success: msg });
  const statusLine = {
    online: h('span', {}, h('span', { class: 'dot online', style: 'display:inline-block;margin-right:6px' }), `Connected to ${b.nickname}`),
    offline: h('span', { style: 'color:var(--bad)' }, b.error || 'Unreachable'),
    checking: h('span', { class: 'muted' }, 'Checking…'),
    unset: h('span', { class: 'muted' }, 'No address yet'),
  }[b.status || 'unset'];

  return [
    inviteCard(),
    h('div', { class: 'grid-2', style: 'margin-top:16px' },
      h('div', { class: 'card' },
        h('h2', {}, "Your buddy's address"),
        h('div', { class: 'field' },
          h('div', { class: 'row' }, addrInput,
            h('button', { class: 'btn primary', onclick: () => save({ peerAddress: addrInput.value }, 'Saved') }, 'Save')),
          h('div', { class: 'hint' }, 'The address they see on their Connect page.')),
        h('dl', { class: 'kv' },
          h('dt', {}, 'Status'), h('dd', {}, statusLine),
          b.status === 'online' ? [
            h('dt', {}, 'Their system'), h('dd', {}, b.platform),
            h('dt', {}, 'RetroArch'), h('dd', {},
              b.retroarchVersion || '?',
              S.retroarch.version && b.retroarchVersion && S.retroarch.version !== b.retroarchVersion
                ? h('span', { style: 'color:var(--warn)' }, ` (you have ${S.retroarch.version}; matching versions avoid desyncs)`) : null),
            h('dt', {}, 'Games'), h('dd', {}, b.romCount),
          ] : null),
        b.status === 'offline' ? h('div', { class: 'callout bad' }, 'Check that:',
          h('ul', { class: 'tight' },
            h('li', {}, 'RetroConnect is open on their PC'),
            h('li', {}, 'You both have the same shared secret'),
            h('li', {}, `Port ${cfg.syncPort} is reachable (Tailscale running, or forwarded on their router)`))) : null),
      h('div', { class: 'card' },
        h('h2', {}, 'Your details (send these to your buddy)'),
        h('div', { class: 'label', style: 'font-weight:650;font-size:13px' }, 'Your addresses'),
        S.addresses.length
          ? S.addresses.map((a) => h('div', { class: 'addr' },
            h('span', { class: 'mono' }, a.address), h('span', { class: 'tag' }, a.kind === 'tailscale' ? 'Tailscale' : 'LAN'),
            h('button', { class: 'link-btn small', onclick: () => act(() => rc.copy(a.address), { success: 'Copied' }) }, 'Copy')))
          : h('div', { class: 'muted small' }, 'No network found'),
        publicIpRow(cfg),
        h('div', { class: 'field', style: 'margin-top:14px' },
          h('div', { class: 'label' }, 'Shared secret'),
          h('div', { class: 'row' },
            h('span', { class: 'secret', style: 'flex:1' }, revealSecret ? cfg.sharedSecret : '•'.repeat(16)),
            h('button', { class: 'btn small', onclick: () => { revealSecret = !revealSecret; render(); } }, revealSecret ? 'Hide' : 'Show'),
            h('button', { class: 'btn small', onclick: () => act(() => rc.copy(cfg.sharedSecret), { success: 'Secret copied' }) }, 'Copy')),
          h('div', { class: 'hint' }, 'You both need the same one. Send it privately.')),
        h('dl', { class: 'kv' },
          h('dt', {}, 'Sharing'), h('dd', {}, S.server.running
            ? `On, port ${S.server.port}`
            : (S.server.error ? h('span', { style: 'color:var(--bad)' }, S.server.error) : 'Off')),
          h('dt', {}, 'Your system'), h('dd', {}, S.platform)))),
    cfg.connectionMode === 'direct' ? portCheckCard() : null,
    connectionCheckCard(),
    discordCard()];
}

function renderSettingsRetroArch() {
  return renderRetroArchContent();
}

function lagText(lag) {
  if (!lag || lag.frames === null) return 'Connect to your buddy and it adjusts automatically.';
  const f = lag.frames === 0 ? 'no delay' : `${lag.frames} frame${lag.frames === 1 ? '' : 's'} of delay`;
  return lag.auto ? `Right now: ${f}${lag.ping !== null ? ` (ping ${lag.ping} ms)` : ''}.` : `Fixed: ${f}.`;
}

function lagField(d) {
  return h('div', { class: 'field' }, h('label', {}, 'Lag smoothing'),
    h('select', { onchange: (e) => { d.lagFrames = Number(e.target.value); } },
      h('option', { value: '-1', selected: d.lagFrames === -1 }, 'Automatic (recommended)'),
      h('option', { value: '0', selected: d.lagFrames === 0 }, 'Off'),
      [1, 2, 3, 4, 5, 6].map((n) => h('option', { value: String(n), selected: d.lagFrames === n }, `${n} frame${n === 1 ? '' : 's'}`))),
    h('div', { class: 'hint' }, 'Adds a tiny input delay so online games stutter less. Automatic picks it from your ping. ', lagText(S.lag)));
}

const THEMES = [['pixel', '8-bit platformer'], ['space', 'Space shooter'], ['synthwave', 'Synthwave arcade']];
/** Swap the theme stylesheet (theme-<name>.css). */
function applyTheme(name) {
  const link = document.getElementById('theme-css');
  const want = `theme-${THEMES.some(([v]) => v === name) ? name : 'pixel'}.css`;
  if (link && link.getAttribute('href') !== want) link.setAttribute('href', want);
}

function channelControls() {
  if (!S.updateChannel || S.config.updateFeedUrl) return null;
  const beta = S.updateChannel === 'beta';
  const installedBeta = /-beta\.\d+$/.test(S.version);
  const other = beta ? 'stable' : 'beta';
  const switching = beta !== installedBeta;
  const label = switching ? 'Cancel switch' : beta ? 'Return to stable' : 'Try beta';
  // A channel check is read-only. Only an in-flight installer must keep its target.
  const downloading = S.busy === 'Downloading update';
  const help = downloading ? 'Wait for the installer download to finish before switching channels.' : switching
    ? 'Review the version above before downloading. Your installed version stays in use until you install the other build.'
    : beta ? 'Beta builds may have bugs. You can install the latest stable release even if its version is lower.'
      : 'Stable builds only. Try beta to preview new features. You can switch back here.';
  return h('div', { class: 'field', style: 'margin-top:12px' },
    h('div', { class: 'row', style: 'flex-wrap:wrap' },
      h('b', {}, (switching ? 'Checking channel: ' : 'Update channel: ') + (beta ? 'Beta' : 'Stable')),
      h('button', { class: 'btn small primary', disabled: downloading,
        onclick: () => act(async () => {
          hiddenUpdate = null;
          await rc.checkForUpdates(other);
        }) }, label)),
    h('div', { class: 'hint' }, help));
}

function updateActions(d) {
  const u = S.update;
  let status = null;
  if (!S.updateFeed && !d.updateFeedUrl) status = h('span', { class: 'muted' }, 'Not set up yet. Paste the update link from whoever publishes RetroConnect.');
  else if (u && u.checking) status = h('span', { class: 'muted' }, 'Checking…');
  else if (u && u.error) status = h('span', { style: 'color:var(--bad)' }, u.error);
  else if (u && u.available) status = h('span', {}, h('b', {}, `Version ${u.latest} is available. `), updateButton(u, 'btn small primary'));
  else if (u?.channel === 'beta' && u.target === 'stable' && !/-beta\./.test(S.version)) status = h('span', { class: 'muted small' }, 'No newer beta is available.');
  else if (u && u.configured) status = h('span', { class: 'ok-text' }, `✓ You're up to date (checked ${new Date(u.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`);
  return h('div', { id: 'update-actions' },
    h('div', { class: 'row', style: 'flex-wrap:wrap' },
      h('span', {}, `RetroConnect ${S.version}`),
      h('button', { class: 'btn small', disabled: !S.updateFeed || (u && u.checking), onclick: () => act(() => rc.checkForUpdates()) }, 'Check for updates'),
      status),
    channelControls());
}

function updatesCard(d) {
  return h('div', { class: 'card', style: 'margin-top:16px' },
    h('h2', {}, 'App updates'),
    updateActions(d),
    h('div', { class: 'field', style: 'margin-top:12px;margin-bottom:0' }, h('label', {}, 'Update link'),
      h('input', { type: 'text', value: d.updateFeedUrl, placeholder: S.updateFeed && !d.updateFeedUrl ? `Built in: ${S.updateFeed}` : 'https://gist.githubusercontent.com/…/raw/retroconnect.json', oninput: (e) => { d.updateFeedUrl = e.target.value.trim(); } }),
      h('div', { class: 'hint' }, 'Leave empty to get updates from GitHub Releases. Only fill this in to use a different update file. Save settings after changing it.')));
}

// ----- RetroArch setup page --------------------------------------------------

let raInfo = null;
let raInfoLoading = false;
const raOpts = { fullscreen: true, stickAsDpad: true, startSelectMenu: true };
let raCores = null; // Set of selected core names

/** "Sega CD BIOS: ✓ bios_CD_U.bin" / "missing: put … in …". */
function biosLine(b) {
  if (!b) return null;
  if (b.ok) return h('div', { class: 'muted small' }, `${b.system} BIOS: `, h('span', { class: 'ok-text' }, `✓ ${b.found.join(', ')}`));
  const open = h('button', { class: 'link-btn small', onclick: () => act(() => rc.openPath(b.dir)) }, 'open the folder');
  return b.required
    ? h('div', { class: 'small', style: 'color:var(--warn)' }, `${b.system} games need a BIOS file: ${b.files.slice(0, 3).join(' or ')}. Put it in RetroArch's system folder (`, open, ').')
    : h('div', { class: 'muted small' }, `${b.system} BIOS: none (optional; the built-in one runs most games). Best: ${b.files[0]} in the system folder (`, open, ').');
}
let padLoop = null;
let padKey = null;

async function loadRaInfo() {
  if (raInfoLoading) return;
  raInfoLoading = true;
  try {
    raInfo = await rc.raSetupInfo();
    if (!raCores) raCores = new Set(raInfo.systems.filter((x) => x.netplay !== 'poor').map((x) => x.core));
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    raInfoLoading = false;
    if (view === 'settings' && settingsTab === 'retroarch') renderSettings();
  }
}

function readPads() {
  return [...(navigator.getGamepads ? navigator.getGamepads() : [])].filter(Boolean);
}

/** Tell the app which controllers are connected; it picks the RetroArch driver and profiles. */
function refreshPads() {
  const live = readPads();
  const key = live.map((g) => `${g.index}:${g.id}`).join('|');
  if (key === padKey) return;
  padKey = key;
  rc.reportPads(live.map((g) => ({ index: g.index, id: g.id, mapping: g.mapping }))).catch(() => {});
}

function startPadLoop() {
  if (padLoop) return;
  const tick = () => {
    if (!(view === 'settings' && settingsTab === 'retroarch')) { padLoop = null; return; }
    refreshPads();
    // Light up buttons without re-rendering the page.
    for (const g of readPads()) {
      const row = document.querySelector(`[data-pad="${g.index}"]`);
      if (!row) continue;
      g.buttons.forEach((b, i) => { const dot = row.children[i]; if (dot) dot.classList.toggle('on', b.pressed || b.value > 0.5); });
    }
    padLoop = requestAnimationFrame(tick);
  };
  padLoop = requestAnimationFrame(tick);
}

const PROFILE_TEXT = {
  builtin: (p) => h('div', { class: 'ok-text small' }, `✓ RetroArch has a profile for this controller (${p.profile.file}), so every button is mapped.`),
  created: (p) => h('div', { class: 'ok-text small' }, `✓ RetroConnect created a profile for this controller (${p.profile.file}), so every button is mapped.`),
  missing: (p) => h('div', { class: 'warn-text small' }, `⚠ ${p.profile.help}`),
  unknown: () => h('div', { class: 'muted small' }, 'Install RetroArch to check this controller.'),
};

function controllerCard() {
  const ctrl = S.controllers;
  const list = ctrl ? ctrl.pads : [];
  if (!list.length) return h('div', { class: 'pad-waiting' }, h('span', { class: 'pulse' }), 'Waiting for a controller… press any button on it.');
  const playerSelect = (p) => (p.vid
    ? h('label', { class: 'pad-assign' }, 'Local player',
      h('select', { onchange: (e) => act(() => rc.assignPad(p.key, e.target.value ? Number(e.target.value) : null)) },
        h('option', { value: '', selected: !ctrl.assign[p.key] }, 'Auto'),
        [1, 2, 3, 4].map((n) => h('option', { value: String(n), selected: ctrl.assign[p.key] === n }, `Player ${n}`))))
    : h('span', { class: 'muted small' }, 'Xbox-style controllers take player numbers in the order they connect.'));
  return h('div', { class: 'pads' },
    ctrl.live ? null : h('div', { class: 'muted small' }, 'These are the controllers from last time. Press a button to check they\'re still connected.'),
    h('div', { class: 'callout info', style: 'margin-top:0' },
      `RetroArch will use its "${ctrl.driver}" controller driver for ${list.length === 1 ? 'this controller' : 'these controllers'}. `,
      'RetroConnect sets this automatically every time you host or join, so plugging in a different controller just works.'),
    list.map((p) => h('div', { class: 'pad' },
      h('div', { class: 'row', style: 'flex-wrap:wrap' },
        h('b', {}, p.name),
        h('span', { class: 'badge both' }, p.label),
        h('span', { class: 'grow' }),
        playerSelect(p)),
      p.index !== undefined && ctrl.live ? h('div', { class: 'pad-buttons', 'data-pad': p.index }, Array.from({ length: 17 }, () => h('span', { class: 'pad-dot' }))) : null,
      (PROFILE_TEXT[p.profile.status] || PROFILE_TEXT.unknown)(p))),
    list.length > 1 ? h('div', { class: 'muted small' },
      'Online, each of you only needs your own controller: it plays as whichever player you are in the game. "Local player" matters when several people play on this PC.') : null);
}

function renderRetroArchContent() {
  if (!raInfo) { loadRaInfo(); return h('div', { class: 'empty' }, 'Loading…'); }
  startPadLoop();
  const haveRA = S.retroarch.command.length > 0;
  const busy = Boolean(S.busy) || Boolean(S.hosting || S.playing);
  const settingsFor = () => ({ ...raOpts });
  const toggle = (key, title, desc) => h('label', { class: 'toggle' },
    h('input', { type: 'checkbox', checked: raOpts[key], onchange: (e) => { raOpts[key] = e.target.checked; } }),
    h('div', {}, h('div', {}, h('b', {}, title)), h('div', { class: 'muted small' }, desc)));

  return [
    h('div', { class: 'row', style: 'margin-bottom:16px;flex-wrap:wrap' },
      h('button', { class: 'btn', disabled: !haveRA || busy, onclick: () => act(() => rc.raOpen(), { success: 'Opening RetroArch. Your controller should say "configured" in the corner.' }) }, 'Test RetroArch'),
      h('button', {
        class: 'btn primary', disabled: busy,
        onclick: () => act(async () => { raInfo = await rc.raSetupAll({ cores: [...raCores], settings: settingsFor() }); renderSettings(); await loadLibrary(); },
          { success: 'All set! Click Test RetroArch to try it.' }),
      }, S.busy ? `${S.busy}…` : 'Set it all up for me')),
    h('p', { class: 'muted', style: 'margin-top:-6px' }, 'One button does everything below: installs RetroArch if needed, the cores you tick, and the right settings for your controller.'),

    h('div', { class: 'card' },
      h('div', { class: 'ts-step' }, h('span', { class: 'step-num' }, '1'), h('div', {}, h('b', {}, 'RetroArch'),
        h('div', { class: 'muted small' }, haveRA ? `Installed${S.retroarch.version ? ` (${S.retroarch.version})` : ''}` : 'Not installed yet'))),
      retroarchInstaller({ compact: true })),

    h('div', { class: 'card', style: 'margin-top:16px' },
      h('div', { class: 'ts-step' }, h('span', { class: 'step-num' }, '2'), h('div', {}, h('b', {}, 'Your controller'),
        h('div', { class: 'muted small' }, 'Plug it in (or pair it) and press any button while this window is open. Buttons light up when they work.'))),
      controllerCard()),


    h('div', { class: 'card', style: 'margin-top:16px' },
      h('div', { class: 'ts-step' }, h('span', { class: 'step-num' }, '3'), h('div', {}, h('b', {}, 'Systems you play'),
        h('div', { class: 'muted small' }, 'Each system needs a "core" (its emulator). Ticked ones get installed.'))),
      h('div', { class: 'systems' }, raInfo.systems.map((x) => h('label', { class: 'toggle sys-row' },
        h('input', {
          type: 'checkbox', checked: x.installed || raCores.has(x.core), disabled: x.installed,
          onchange: (e) => { if (e.target.checked) raCores.add(x.core); else raCores.delete(x.core); },
        }),
        h('div', { class: 'grow' }, h('b', {}, x.label),
          x.netplay === 'poor' ? h('span', { class: 'muted small' }, ' · often laggy online') : null,
          biosLine(x.bios)),
        x.installed ? h('span', { class: 'ok-text' }, '✓ Installed') : null))),
      h('button', {
        class: 'btn', disabled: busy || !haveRA, style: 'margin-top:10px',
        onclick: () => act(async () => { await rc.raSetupCores([...raCores]); raInfo = null; await loadRaInfo(); await loadLibrary(); }, { success: 'Cores installed' }),
      }, 'Install ticked cores')),

    h('div', { class: 'card', style: 'margin-top:16px' },
      h('div', { class: 'ts-step' }, h('span', { class: 'step-num' }, '4'), h('div', {}, h('b', {}, 'Settings'),
        h('div', { class: 'muted small' }, 'Sensible defaults for couch-style netplay. Close RetroArch before applying.'))),
      h('div', { class: 'toggle static' }, h('span', { class: 'ok-text' }, '✓'),
        h('div', {}, h('div', {}, h('b', {}, 'Keep playing when RetroArch isn\'t the active window')),
          h('div', { class: 'muted small' }, 'Always on. Otherwise checking Discord would freeze the game for both of you.'))),
      toggle('startSelectMenu', 'Open the RetroArch menu with Start + Select', 'So you never need a keyboard to get to the menu, save or quit.'),
      toggle('stickAsDpad', 'Left stick works like the D-pad', 'Retro games only know the D-pad. This lets you use the stick too.'),
      toggle('fullscreen', 'Start in fullscreen', 'Alt+Enter switches back to a window.'),
      h('div', { class: 'row', style: 'margin-top:6px;flex-wrap:wrap' },
        h('button', {
          class: 'btn', disabled: busy || !haveRA,
          onclick: () => act(async () => { await rc.raSetupApply(settingsFor()); raInfo = null; await loadRaInfo(); }, { success: 'RetroArch settings saved' }),
        }, 'Apply settings'),
        h('span', { class: 'muted small mono' }, raInfo.configFile)))];
}

// ----- RetroArch install button ---------------------------------------------

let raCheck = null;
function checkLatestRetroArch() {
  if (!raCheck) {
    raCheck = rc.retroarchLatest().catch((err) => {
      raCheck = null;
      addLog({ message: err.message, level: 'warn', at: Date.now() });
    });
  }
  return raCheck;
}

function retroarchInstaller({ compact = false } = {}) {
  const ra = S.retroarch;
  if (!ra.canInstall) return null;
  if (!ra.latest) {
    checkLatestRetroArch();
    return h('div', { class: 'ra-install muted small' }, 'Checking for the latest RetroArch…');
  }
  const installing = S.busy === 'Installing RetroArch';
  const have = ra.command.length > 0;
  const v = ra.latest.version;
  let label = null;
  if (!have) label = `Install RetroArch ${v}`;
  else if (ra.updateAvailable) label = ra.managed ? `Update RetroArch to ${v}` : `Install RetroArch ${v}`;

  if (!label && installing) {
    return h('div', { class: 'ra-install' },
      h('button', { class: 'btn', disabled: true }, 'Installing…'),
      h('span', { class: 'muted small' }, 'Watch the progress bar at the bottom.'));
  }
  if (!label) {
    return h('div', { class: 'ra-install' },
      h('span', { class: 'ok-text' }, `✓ You have the latest RetroArch (${v})`),
      compact ? null : h('button', {
        class: 'link-btn small', disabled: Boolean(S.busy),
        onclick: () => act(() => rc.installRetroArch(), { success: `RetroArch ${v} reinstalled` }),
      }, 'Reinstall'));
  }
  const note = [];
  if (ra.latest.size) note.push(`${fmtBytes(ra.latest.size)} download from libretro`);
  if (have && !ra.managed) note.push(`you have ${ra.version || 'an unknown version'}; this installs a separate up-to-date copy`);
  if (ra.managed) note.push('your settings, saves and cores are kept');
  return h('div', { class: 'ra-install' },
    h('button', {
      class: `btn ${have ? 'cyan' : 'primary'}`, disabled: Boolean(S.busy),
      onclick: () => act(() => rc.installRetroArch(), { success: (r) => `RetroArch ${r.version} installed` }),
    }, installing ? 'Installing…' : label),
    h('span', { class: 'muted small' }, installing ? 'Watch the progress bar at the bottom. This takes a minute or two.' : note.join(' · ')));
}

// ----- Tailscale panel --------------------------------------------------------

let tsCheck = null;
let tsKeyDraft = '';
let tsShowKey = false;

function tailscalePanel({ compact = false } = {}) {
  const ts = S.tailscale;
  const busyInstall = S.busy === 'Installing Tailscale';
  const link = (label, url) => h('button', { class: 'link-btn', onclick: () => act(() => rc.openUrl(url)) }, label);
  const box = (...kids) => h('div', { class: 'ts-panel' }, ...kids);

  if (!ts.installed) {
    if (!ts.canInstall) {
      return box(h('p', {}, 'Tailscale isn\'t installed. ', link('Download Tailscale', 'https://tailscale.com/download')));
    }
    if (!ts.latest && !tsCheck) tsCheck = rc.tsLatest().catch((err) => { tsCheck = null; addLog({ message: err.message, level: 'warn', at: Date.now() }); });
    const v = ts.latest && ts.latest.version ? ` ${ts.latest.version}` : '';
    return box(
      h('div', { class: 'ts-step' }, h('span', { class: 'step-num' }, '1'),
        h('div', {}, h('b', {}, 'Install Tailscale'),
          h('div', { class: 'muted small' }, 'Free, about 40 MB. Windows asks for permission once. Click Yes.'))),
      h('div', { class: 'ra-install' },
        h('button', { class: 'btn primary', disabled: Boolean(S.busy), onclick: () => act(() => rc.tsInstall(), { success: 'Tailscale installed' }) },
          busyInstall ? 'Installing…' : `Install Tailscale${v}`)));
  }

  if (ts.state === 'NotRunning') {
    return box(h('p', {}, 'Tailscale is installed but not running.'),
      h('button', { class: 'btn primary', onclick: () => act(() => rc.tsStart()) }, 'Start Tailscale'));
  }

  if (ts.state !== 'Running') {
    if (ts.signingIn) {
      return box(
        h('div', { class: 'row' }, h('span', { class: 'pulse' }),
          h('b', {}, ts.authUrl ? 'Finish signing in in your browser…' : 'Connecting to Tailscale…')),
        ts.authUrl ? h('p', { class: 'muted small' }, 'Didn\'t see a browser window? ', link('Open the sign-in page', ts.authUrl)) : null,
        h('button', { class: 'btn small', onclick: () => act(() => rc.tsCancel()) }, 'Cancel'));
    }
    const keyInput = h('input', {
      type: 'text', class: 'secret', placeholder: 'tskey-auth-…', value: tsKeyDraft,
      oninput: (e) => { tsKeyDraft = e.target.value.trim(); },
    });
    return box(
      h('div', { class: 'ts-step' }, h('span', { class: 'step-num' }, '2'),
        h('div', {}, h('b', {}, 'Connect this PC to Tailscale'),
          h('div', { class: 'muted small' }, 'One of you needs a free Tailscale account. The other can join with a key, no account needed.'))),
      h('div', { class: 'choice' },
        h('button', { class: 'mode', onclick: () => act(() => rc.tsLogin(), { success: 'Connected to Tailscale' }) },
          h('strong', {}, 'Sign in'), h('span', {}, 'Opens your browser. Use Google, Microsoft, GitHub or Apple to sign in or create a free account.')),
        h('button', { class: `mode ${tsShowKey ? 'active' : ''}`, onclick: () => { tsShowKey = true; render(); } },
          h('strong', {}, 'My buddy sent me a key'), h('span', {}, 'Join their Tailscale network without making an account.'))),
      tsShowKey ? h('div', { class: 'row' }, keyInput,
        h('button', {
          class: 'btn primary',
          onclick: () => act(async () => { await rc.tsLogin(keyInput.value.trim()); tsKeyDraft = ''; tsShowKey = false; }, { success: 'Joined your buddy\'s Tailscale network' }),
        }, 'Join')) : null);
  }

  // Connected
  const me = ts.self || {};
  const peers = ts.peers || [];
  const current = S.config.peerAddress;
  return box(
    h('div', { class: 'row' }, h('span', { class: 'ok-text' }, `✓ On Tailscale as ${me.name || 'this PC'}`),
      me.ip ? h('span', { class: 'mono muted' }, me.ip) : null,
      me.ip ? h('button', { class: 'link-btn small', onclick: () => act(() => rc.copy(me.ip), { success: 'Copied' }) }, 'Copy') : null),
    h('div', { class: 'label', style: 'margin-top:12px;font-weight:650;font-size:13px' }, 'Which one is your buddy?'),
    peers.length
      ? h('div', { class: 'peers' }, peers.map((p) => h('div', { class: `peer ${p.ip === current ? 'chosen' : ''}` },
        h('span', { class: `dot ${p.online ? 'online' : ''}` }),
        h('div', { class: 'grow' }, h('div', {}, h('b', {}, p.name), h('span', { class: 'muted small' }, `  ${p.os || ''}${p.online ? '' : ' · offline'}`)),
          h('div', { class: 'mono muted' }, p.ip)),
        p.ip === current
          ? h('span', { class: 'ok-text' }, '✓ Your buddy')
          : h('button', { class: 'btn small', onclick: () => act(() => rc.tsUsePeer(p.ip), { success: `${p.name} is your buddy` }) }, 'This is my buddy'))))
      : h('div', { class: 'callout' }, 'Your buddy isn\'t on your Tailscale network yet.'),
    compact ? null : h('details', { class: 'ts-help', open: !peers.length || null },
      h('summary', {}, 'How to add your buddy'),
      h('ol', { class: 'tight' },
        h('li', {}, 'Easiest: use ', h('b', {}, 'Invite your buddy'), ' at the top of this page. It puts a Tailscale key, the shared secret and your address in one code.'),
        h('li', {}, 'Or ', link('create a key', ts.keysPage),
          ' (click Generate auth key; leave Reusable off) and send just that. In RetroConnect they choose ', h('b', {}, 'My buddy sent me a key'), ' and paste it.'),
        h('li', {}, 'Or, if they already have their own Tailscale account, share this PC with them from the ', link('Machines page', ts.machinesPage), ' (… menu → Share).'))));
}

// ----- first-run wizard ------------------------------------------------------

const isInviteCode = (text) => /^RC1-/i.test(String(text || '').trim());

const wiz = { step: 0, data: null, role: null };

function renderWizard() {
  const box = $('#wizard');
  if (S.configured) { box.hidden = true; return; }
  box.hidden = false;
  if (!wiz.data) wiz.data = JSON.parse(JSON.stringify(S.config));
  const d = wiz.data;
  const steps = 3;
  const next = () => { wiz.step++; renderWizard(); };
  const back = () => { wiz.step--; renderWizard(); };
  let body;

  if (wiz.step === 0) {
    body = [
      h('h1', {}, 'Welcome to RetroConnect'),
      h('p', { class: 'muted' }, 'Play RetroArch netplay with a friend. Whoever hosts, the other gets the exact same core and ROM automatically.'),
      h('div', { class: 'field' }, h('label', {}, 'Your nickname'),
        h('input', { type: 'text', value: d.nickname, oninput: (e) => { d.nickname = e.target.value; } })),
      h('div', { class: 'field' }, h('label', {}, 'ROM folder'),
        h('div', { class: 'row' }, h('input', { type: 'text', value: d.romsDir, oninput: (e) => { d.romsDir = e.target.value; } }),
          h('button', { class: 'btn', onclick: async () => { const p = await act(() => rc.pickFolder('Choose your ROM folder', d.romsDir)); if (p) { d.romsDir = p; renderWizard(); } } }, 'Browse…')),
        h('div', { class: 'hint' }, "Where your games are, or where your buddy's games should go. It's created if it doesn't exist.")),
    ];
  } else if (wiz.step === 1) {
    const found = S.retroarch.command.length;
    body = [
      h('h1', {}, 'RetroArch'),
      found
        ? h('div', { class: 'callout info' }, `Found RetroArch${S.retroarch.version ? ' ' + S.retroarch.version : ''}: `, h('span', { class: 'mono' }, S.retroarch.command.join(' ')))
        : h('div', { class: 'callout' }, S.retroarch.canInstall
          ? "RetroArch isn't installed yet. Install it with one click, or point to an existing copy below."
          : "Couldn't find RetroArch automatically. Install it from retroarch.com, or point to it below."),
      retroarchInstaller({ compact: true }),
      h('div', { class: 'field', style: 'margin-top:14px' }, h('label', {}, found ? 'Use a different RetroArch (optional)' : 'RetroArch location'),
        h('div', { class: 'row' },
          h('input', { type: 'text', value: d.retroarchCommand.join(' '), oninput: (e) => { d.retroarchCommand = e.target.value.trim() ? [e.target.value.trim()] : []; } }),
          h('button', { class: 'btn', onclick: async () => { const p = await act(() => rc.pickFile('Find RetroArch')); if (p) { d.retroarchCommand = [p]; renderWizard(); } } }, 'Browse…'))),
      h('p', { class: 'muted small' }, `Cores folder: ${d.coresDir || S.coresDir} (change it later in Settings).`),
      found || S.retroarch.canInstall ? null : h('button', { class: 'link-btn', onclick: () => act(() => rc.openUrl('https://www.retroarch.com/?page=platforms')) }, 'Download RetroArch'),
    ];
  } else {
    body = [
      h('h1', {}, 'Pair with your buddy'),
      h('p', { class: 'muted' }, 'You both need the same shared secret. One of you creates it and sends it to the other.'),
      h('div', { class: 'choice' },
        h('button', {
          class: `mode ${wiz.role === 'create' ? 'active' : ''}`,
          onclick: async () => { wiz.role = 'create'; d.sharedSecret = await rc.newSecret(); renderWizard(); },
        }, h('strong', {}, "I'm first"), h('span', {}, 'Create a secret to send')),
        h('button', {
          class: `mode ${wiz.role === 'paste' ? 'active' : ''}`,
          onclick: () => { wiz.role = 'paste'; d.sharedSecret = ''; renderWizard(); },
        }, h('strong', {}, 'My buddy sent me one'), h('span', {}, 'Paste their invite code or secret'))),
      wiz.role === 'create' ? h('div', { class: 'field' }, h('label', {}, 'Your shared secret'),
        h('div', { class: 'row' }, h('input', { type: 'text', value: d.sharedSecret, readonly: true, class: 'secret' }),
          h('button', { class: 'btn', onclick: () => act(() => rc.copy(d.sharedSecret), { success: 'Copied. Send it to your buddy.' }) }, 'Copy'))) : null,
      wiz.role === 'paste' ? h('div', { class: 'field' }, h('label', {}, 'Invite code (or secret) from your buddy'),
        h('input', {
          type: 'text', class: 'secret', value: d.sharedSecret, placeholder: 'RC1-…',
          oninput: (e) => {
            const was = isInviteCode(d.sharedSecret);
            d.sharedSecret = e.target.value.trim();
            if (was !== isInviteCode(d.sharedSecret)) renderWizard();
            else $('#wizard .wizard-actions .btn.primary').disabled = !d.sharedSecret;
          },
        })) : null,
      isInviteCode(d.sharedSecret)
        ? h('div', { class: 'callout' }, '✓ Invite code. Click Finish and RetroConnect connects you to your buddy by itself (it may install Tailscale; click Yes if Windows asks).')
        : [
          h('div', { class: 'field' }, h('div', { class: 'label' }, 'How will you connect?'),
            modePicker(d.connectionMode, (m) => { d.connectionMode = m; renderWizard(); })),
          d.connectionMode === 'tailscale' ? tailscalePanel({ compact: true }) : null,
          wiz.role === 'create' ? h('p', { class: 'muted small' }, 'Tip: after setup, Connect → Invite your buddy makes one code with this secret and a Tailscale key, so your buddy only pastes once.') : null,
          h('div', { class: 'field' }, h('label', {}, "Buddy's address (optional; add it later on the Connect page)"),
            h('input', { type: 'text', value: d.peerAddress, placeholder: 'e.g. 100.101.102.103', oninput: (e) => { d.peerAddress = e.target.value; } })),
        ],
    ];
  }

  const last = wiz.step === steps - 1;
  mount(box, h('div', { class: 'wizard-box' },
    h('div', { class: 'steps' }, Array.from({ length: steps }, (_, i) => h('span', { class: i <= wiz.step ? 'done' : '' }))),
    body,
    h('div', { class: 'wizard-actions' },
      wiz.step ? h('button', { class: 'btn', onclick: back }, 'Back') : h('span'),
      last
        ? h('button', {
          class: 'btn primary', disabled: !d.sharedSecret,
          onclick: () => act(async () => {
            if (isInviteCode(d.sharedSecret)) {
              const { sharedSecret: code, ...rest } = d;
              wiz.data = null;
              await rc.redeemInvite(code, rest);
            } else {
              await rc.saveSettings(d);
              wiz.data = null;
            }
            await loadLibrary();
          }, { success: "You're all set!" }),
        }, 'Finish')
        : h('button', { class: 'btn primary', disabled: wiz.step === 0 && !(d.nickname.trim() && d.romsDir.trim()), onclick: next }, 'Next'))));
}

// ----- game panel (right side): description + cheats ---------------------------

let drawer = null; // { path, sha, desc, cheats, q }

function openDrawer(r) {
  const sha = r.mine ? r.mine.sha256 : null;
  if (drawer && drawer.path === r.path) { closeDrawer(); return; }
  drawer = { path: r.path, sha, desc: undefined, cheats: undefined, q: '' };
  renderDrawer();
  renderGameList();
  const mine = drawer;
  rc.describeGame(r.path)
    .then((d) => { if (drawer === mine) { drawer.desc = d; renderDrawer(); } })
    .catch(() => { if (drawer === mine) { drawer.desc = null; renderDrawer(); } });
  loadDrawerCheats();
}

function loadDrawerCheats() {
  const mine = drawer;
  if (!mine || !mine.sha) return;
  rc.cheats(mine.sha)
    .then((c) => { if (drawer === mine) { drawer.cheats = c; renderDrawer(); } })
    .catch((err) => { if (drawer === mine) { drawer.cheats = { error: err.message }; renderDrawer(); } });
}

function closeDrawer() {
  drawer = null;
  renderDrawer();
  renderGameList();
}

function drawerRow() {
  if (!drawer || !lib) return null;
  return lib.rows.find((r) => r.path === drawer.path) || null;
}

function cheatSection(r) {
  if (!r.mine) return h('p', { class: 'muted small' }, `Get the game first (from ${buddyName()}) to use cheats.`);
  const c = drawer.cheats;
  if (c === undefined) return h('p', { class: 'muted small' }, 'Looking for cheats…');
  if (c.error) return h('p', { class: 'bad-text small' }, c.error);
  const busy = Boolean(S.busy) || Boolean(S.hosting || S.playing);
  if (!c.file) {
    return h('div', {},
      c.hasDatabase
        ? h('p', { class: 'muted small' }, "RetroArch's cheat database has nothing for this game.")
        : h('p', { class: 'muted small' }, "RetroArch's cheat database isn't on this PC yet. It's a free download (about 40 MB) with cheats for thousands of games."),
      h('div', { class: 'row', style: 'flex-wrap:wrap' },
        c.hasDatabase ? null : h('button', {
          class: 'btn primary small', disabled: Boolean(S.busy),
          onclick: () => act(async () => { await rc.downloadCheats(); loadDrawerCheats(); }, { success: 'Cheats downloaded' }),
        }, S.busy === 'Downloading cheats' ? 'Downloading…' : 'Download cheats'),
        h('button', { class: 'btn small', onclick: () => act(() => rc.openCheatFolder(r.mine.sha256)) }, 'Open cheat folder')));
  }
  const on = c.cheats.filter((x) => x.on);
  const onlineOn = on.filter((x) => x.multiplayer);
  const q = drawer.q.trim().toLowerCase();
  const shown = c.cheats.filter((x) => !q || x.desc.toLowerCase().includes(q) || x.code.toLowerCase().includes(q));
  const save = () => rc.setCheats(r.mine.sha256, c.cheats.filter((x) => x.on).map((x) => x.index)).catch((err) => toast(err.message, 'error'));
  const onlineCount = c.cheats.filter((x) => x.multiplayer).length;
  return h('div', {},
    h('p', { class: 'muted small', style: 'margin-top:0' },
      c.canBakeSystem
        ? `${onlineCount} of ${c.cheats.length} work online: they're built into a copy of the game, so you and ${buddyName()} both get them. "Solo" cheats change memory while the game runs, which RetroArch only allows when you play alone.`
        : 'On this system cheats only work when you play alone (RetroArch turns them off online).'),
    c.headerless ? h('p', { class: 'warn-text small' }, "⚠ This NES file has no header, so cheats can't be built into it. A headered copy of the game (the usual .nes from No-Intro) would let them work online.") : null,
    c.cheats.length > 12 ? h('input', {
      type: 'search', placeholder: 'Search cheats', value: drawer.q,
      oninput: (e) => { drawer.q = e.target.value; renderCheatList(); },
    }) : null,
    h('div', { id: 'cheat-list', class: 'cheat-list' }, shown.map((x) => h('label', { class: `cheat ${x.on ? 'on' : ''}` },
      h('input', {
        type: 'checkbox', checked: x.on,
        onchange: (e) => { x.on = e.target.checked; save(); renderDrawer(); },
      }),
      h('span', { class: 'grow' }, x.desc, h('span', { class: 'mono muted cheat-code' }, x.code)),
      h('span', { class: `badge ${x.multiplayer ? 'both' : 'mine'}`, title: x.multiplayer ? 'Works when you play together' : `Only when playing alone: ${x.why || 'needs the emulator'}` }, x.multiplayer ? 'Online' : 'Solo')))),
    h('div', { class: 'drawer-actions' },
      h('button', {
        class: 'btn primary', disabled: busy || !onlineOn.length || !r.coreInstalled,
        title: onlineOn.length ? `Host a copy of the game with ${onlineOn.length} cheat(s) built in. ${buddyName()} downloads it when they join.` : 'Switch on an "Online" cheat first',
        onclick: () => act(async () => {
          const made = await rc.hostWithCheats(r.mine.sha256);
          await loadLibrary();
          return made;
        }, { success: (m) => `Hosting with ${m.applied.length} cheat(s)${m.soloOnly.length ? ` (${m.soloOnly.length} solo-only left out)` : ''}${m.skipped.length ? `; ${m.skipped.length} didn't fit this version` : ''}` }),
      }, onlineOn.length ? `Host with ${onlineOn.length} cheat${onlineOn.length === 1 ? '' : 's'}` : 'Host with cheats'),
      h('button', {
        class: 'btn', disabled: busy || !on.length || !r.coreInstalled,
        onclick: () => act(() => rc.playSolo(r.mine.sha256), { success: `Playing on your own with ${on.length} cheat(s)` }),
      }, 'Play solo with cheats'),
      h('button', {
        class: 'btn small', disabled: busy || !onlineOn.length,
        title: 'Save "Game [Cheats]" next to the game without starting it',
        onclick: () => act(async () => { const m = await rc.makeCheatRom(r.mine.sha256); await loadLibrary(); return m; },
          { success: (m) => `Saved ${m.path.split('/').pop()}` }),
      }, 'Save cheat copy'),
      h('button', { class: 'link-btn small', onclick: () => act(() => rc.openCheatFolder(r.mine.sha256)) }, 'Show cheat file')));
}

function renderCheatList() {
  // Re-render only the list while typing in the search box (keeps focus).
  const list = $('#cheat-list');
  if (!list || !drawer || !drawer.cheats || !drawer.cheats.cheats) return;
  const box = document.activeElement;
  renderDrawer();
  if (box && box.type === 'search') { const s = $('#drawer input[type=search]'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }
}

function renderDrawer() {
  const el = $('#drawer');
  if (view === 'media' && mediaTab === 'videos') { renderVideoDrawer(el); return; }
  const r = drawerRow();
  if (!drawer || !r) {
    el.hidden = true;
    document.body.classList.remove('drawer-open');
    if (drawer && lib) drawer = null;
    return;
  }
  el.hidden = false;
  document.body.classList.add('drawer-open');
  const d = drawer.desc;
  const canHost = r.mine && !S.hosting && !S.playing && r.coreInstalled;
  const facts = [r.system, regionTag(r.path), r.players ? (r.players === 1 ? '1 player' : `${r.players} players`) : null, r.genre].filter(Boolean);
  const big = r.thumb
    ? h('img', { class: 'drawer-cover', src: `rcthumb://cover/${r.sha}`, alt: '' })
    : h('div', { class: 'drawer-cover sys' }, r.systemShort || systemOf(r.path));
  mount(el,
    h('div', { class: 'drawer-head' },
      h('div', { class: 'grow' },
        h('div', { class: 'drawer-title' }, gameTitle(r.path)),
        h('div', { class: 'muted small' }, facts.join(' · '))),
      h('button', { class: 'btn small', title: 'Close', onclick: closeDrawer }, '✕')),
    big,
    h('div', { class: 'drawer-actions' },
      r.mine ? h('button', {
        class: 'btn primary', disabled: !canHost,
        onclick: () => act(() => rc.host(r.mine.sha256), { success: `Hosting ${gameTitle(r.path)}` }),
      }, 'Host') : null,
      r.mine ? h('button', {
        class: 'btn', disabled: !canHost || Boolean(S.busy),
        title: 'Play on your own (no netplay)',
        onclick: () => act(() => rc.playSolo(r.mine.sha256), { success: `Playing ${gameTitle(r.path)}` }),
      }, 'Play solo') : null,
      !r.mine && r.theirs ? h('button', {
        class: 'btn cyan', disabled: Boolean(S.busy),
        onclick: () => act(async () => { await rc.sync([r.theirs.sha256]); await loadLibrary(); }, { success: `Got ${gameTitle(r.path)}` }),
      }, 'Get it') : null),
    r.mine && r.unpack ? h('div', { class: 'drawer-section' },
      h('p', { class: 'warn-text small', style: 'margin-top:0' }, '⚠ ', UNPACK_WHY[r.unpack]),
      h('button', { class: 'btn warn', disabled: Boolean(S.busy) || !canHost, onclick: () => unpackGame(r) }, 'Unpack it'),
      h('p', { class: 'muted small', style: 'margin-bottom:0' }, "Until then RetroConnect unpacks it to a temporary folder each time you play, so it still works.")) : null,
    h('div', { class: 'drawer-section' },
      h('h2', {}, 'About'),
      d === undefined ? h('p', { class: 'muted small' }, 'Looking it up…')
        : d ? h('div', {},
          h('p', { class: 'drawer-desc' }, d.text),
          h('button', { class: 'link-btn small', onclick: () => act(() => rc.openUrl(d.url)) }, `From Wikipedia: ${d.title}`))
          : h('p', { class: 'muted small' }, 'No description found for this one.'),
      h('p', { class: 'muted small mono', style: 'margin-bottom:0' }, r.path)),
    h('div', { class: 'drawer-section' },
      h('h2', {}, 'Cheats'),
      cheatSection(r)));
}

// ----- Videos page ---------------------------------------------------------------
//
// The <video> element lives in index.html and is never re-rendered (that would
// stop playback); only the bar above it and the lists below are.

const vid = { mine: null, buddy: null, buddyError: null, loadedAt: 0, loading: false, current: null, open: { me: new Set(), buddy: new Set() }, info: {} };
const DRIFT_S = 1.2; // follower jumps back in step past this
// While we apply the buddy's play/pause/seek, the player's own events must not be sent back as ours.
let remoteExpect = null; // { until, playing, position }
let lastPosSent = 0;
let lastDriftFix = 0;

const videoEl = () => $('#video-el');
// The bundled mpv player (plays everything, with sound) when this copy has it;
// otherwise the built-in <video> element.
let useMpv = false;
let mpvAvailable = false; // bundled; useMpv is off when the basic player was chosen ("No picture?")
const mpvNow = { playing: false, position: 0 };
const mpvProps = { duration: 0, volume: 100, mute: false, subs: [], audios: [], sid: null, aid: null };
let videoFull = false;
let seekDragging = false;

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

/** Replace a <select>'s options only when they changed (so an open menu isn't disturbed). */
function fillSelect(el, opts, value) {
  const sig = JSON.stringify(opts);
  if (el.dataset.sig !== sig) {
    el.dataset.sig = sig;
    el.replaceChildren(...opts.map((o) => h('option', { value: o.id }, o.label)));
  }
  if (document.activeElement !== el) el.value = value;
}

/** The control bar under the player: play/pause, position, volume, subtitles, sound track, full screen. */
function updateControls() {
  const box = $('#video-controls');
  if (!box) return;
  box.hidden = !useMpv || !vid.current;
  if (box.hidden) return;
  $('#vc-play').textContent = mpvNow.playing ? '⏸' : '▶';
  const seek = $('#vc-seek');
  seek.max = String(mpvProps.duration || 0);
  if (!seekDragging) seek.value = String(mpvNow.position || 0);
  $('#vc-time').textContent = fmtClock(seekDragging ? Number(seek.value) : mpvNow.position);
  $('#vc-dur').textContent = fmtClock(mpvProps.duration);
  $('#vc-mute').textContent = mpvProps.mute || mpvProps.volume === 0 ? '🔇' : '🔊';
  const vol = $('#vc-vol');
  if (document.activeElement !== vol) vol.value = String(Math.round(mpvProps.volume));
  const sub = $('#vc-sub');
  fillSelect(sub, mpvProps.subs.length
    ? [{ id: '', label: 'Subtitles off' }, ...mpvProps.subs.map((t) => ({ id: String(t.id), label: `CC: ${t.label}` }))]
    : [{ id: '', label: 'No subtitles' }], mpvProps.sid ? String(mpvProps.sid) : '');
  sub.disabled = !mpvProps.subs.length;
  const audio = $('#vc-audio');
  fillSelect(audio, mpvProps.audios.map((t) => ({ id: String(t.id), label: `Audio: ${t.label}` })), mpvProps.aid ? String(mpvProps.aid) : '');
  audio.hidden = mpvProps.audios.length < 2;
  $('#vc-full').textContent = videoFull ? '🗗 Exit full screen' : '⛶';
}

function togglePlay() {
  if (!useMpv || !vid.current) return;
  mpvNow.playing = !mpvNow.playing;
  rc.playerControl('pause', !mpvNow.playing).catch(() => {});
  updateControls();
}

function seekTo(sec) {
  if (!useMpv || !vid.current) return;
  const to = Math.max(0, Math.min(mpvProps.duration || Infinity, sec));
  mpvNow.position = to;
  rc.playerControl('seek', to).catch(() => {});
  updateControls();
}

function setVolume(v) {
  const vol = Math.max(0, Math.min(130, Math.round(v)));
  mpvProps.volume = vol;
  rc.playerControl('volume', vol).catch(() => {});
  if (mpvProps.mute && vol > 0) { mpvProps.mute = false; rc.playerControl('mute', false).catch(() => {}); }
  updateControls();
}

function setupVideoControls() {
  $('#vc-play').addEventListener('click', togglePlay);
  const seek = $('#vc-seek');
  seek.addEventListener('input', () => { seekDragging = true; $('#vc-time').textContent = fmtClock(Number(seek.value)); });
  seek.addEventListener('change', () => { seekDragging = false; seekTo(Number(seek.value)); });
  $('#vc-vol').addEventListener('input', (e) => setVolume(Number(e.target.value)));
  $('#vc-mute').addEventListener('click', () => {
    mpvProps.mute = !mpvProps.mute;
    rc.playerControl('mute', mpvProps.mute).catch(() => {});
    updateControls();
  });
  $('#vc-sub').addEventListener('change', (e) => rc.playerControl('sub', e.target.value ? Number(e.target.value) : null).catch(() => {}));
  $('#vc-audio').addEventListener('change', (e) => rc.playerControl('audio', Number(e.target.value)).catch(() => {}));
  $('#vc-full').addEventListener('click', () => rc.playerFullscreen().catch(() => {}));
  // If a click reaches the page instead of the player: click = play/pause, double-click = full screen.
  $('#video-surface').addEventListener('click', togglePlay);
  $('#video-surface').addEventListener('dblclick', () => rc.playerFullscreen().catch(() => {}));
  document.addEventListener('keydown', (e) => {
    if (!useMpv || !vid.current || view !== 'media' || e.ctrlKey || e.altKey || e.metaKey) return;
    const t = e.target;
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.tagName === 'INPUT' && t.type !== 'range'))) return;
    const k = e.key;
    if (k === ' ' || k === 'k') togglePlay();
    else if (k === 'ArrowLeft' || k === 'j') seekTo(mpvNow.position - 10);
    else if (k === 'ArrowRight' || k === 'l') seekTo(mpvNow.position + 10);
    else if (k === 'ArrowUp') setVolume(mpvProps.volume + 5);
    else if (k === 'ArrowDown') setVolume(mpvProps.volume - 5);
    else if (k === 'm') $('#vc-mute').click();
    else if (k === 'f') rc.playerFullscreen().catch(() => {});
    else if (k === 'Escape' && videoFull) rc.playerFullscreen(false).catch(() => {});
    else return;
    e.preventDefault();
  });
}
const videoTitle = (name) => String(name || '').split('/').pop().replace(/\.[^.]+$/, '');

function remote(playing, position, fn) {
  remoteExpect = { until: Date.now() + 4000, playing, position };
  fn();
}

async function loadVideos(force = false) {
  if (vid.loading || (!force && Date.now() - vid.loadedAt < 10000)) return;
  vid.loading = true;
  try {
    const online = S.buddy && S.buddy.status === 'online';
    const [mine, buddy] = await Promise.allSettled([rc.myVideos(), online ? rc.buddyVideos() : Promise.resolve(null)]);
    vid.mine = mine.status === 'fulfilled' ? mine.value : { dir: S.config.videosDir, videos: [], unplayable: 0, error: mine.reason && mine.reason.message };
    vid.buddy = buddy.status === 'fulfilled' ? buddy.value : null;
    vid.buddyError = buddy.status === 'rejected' ? (buddy.reason && buddy.reason.message) : null;
    vid.loadedAt = Date.now();
  } finally {
    vid.loading = false;
  }
  if (view === 'media') renderVideos();
}

const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/** "Lessons/Part 2.mp4" style names -> { folders: Map(name -> node), files: [...] } */
function videoTree(list) {
  const root = { folders: new Map(), files: [] };
  for (const v of list) {
    let node = root;
    for (const part of v.name.split('/').slice(0, -1)) {
      if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), files: [] });
      node = node.folders.get(part);
    }
    node.files.push(v);
  }
  return root;
}

const videosIn = (node) => node.files.length + [...node.folders.values()].reduce((n, sub) => n + videosIn(sub), 0);

/** Folders first (click to open/close), then this folder's videos, like Explorer. */
function videoTreeRows(where, node, row, prefix = '', depth = 0) {
  const open = vid.open[where];
  const out = [];
  for (const [name, sub] of [...node.folders.entries()].sort(([a], [b]) => byName(a, b))) {
    const key = prefix ? `${prefix}/${name}` : name;
    const isOpen = open.has(key);
    const n = videosIn(sub);
    out.push(h('button', {
      class: `video-folder${isOpen ? ' open' : ''}`, style: `margin-left:${depth * 22}px`, type: 'button',
      title: isOpen ? 'Close folder' : 'Open folder',
      onclick: () => { if (isOpen) open.delete(key); else open.add(key); renderVideos(); },
    },
    h('span', { class: 'chev' }, isOpen ? '▾' : '▸'),
    h('span', { class: 'folder-name' }, '📁 ', name),
    h('span', { class: 'muted small' }, `${n} video${n === 1 ? '' : 's'}`)));
    if (isOpen) out.push(...videoTreeRows(where, sub, row, key, depth + 1));
  }
  for (const v of [...node.files].sort((a, b) => byName(a.name, b.name))) out.push(row(where, v, depth));
  return out;
}

/** Open the folders a video is in, so it's visible in the list. */
function revealVideo(where, name) {
  const parts = String(name).split('/').slice(0, -1);
  for (let i = 1; i <= parts.length; i++) vid.open[where].add(parts.slice(0, i).join('/'));
}

function openVideo(where, id, name, { autoplay = true, at = null } = {}) {
  revealVideo(where, name);
  const el = videoEl();
  const src = `rcvideo://${where}/${id}`;
  const same = vid.current && vid.current.where === where && vid.current.id === id;
  vid.current = { where, id, name };
  $('#video-stage').hidden = false;
  el.hidden = useMpv;
  $('#video-surface').hidden = !useMpv;
  if (useMpv) {
    mpvNow.playing = autoplay;
    if (at !== null) mpvNow.position = at;
    if (!same) Object.assign(mpvProps, { duration: 0, subs: [], audios: [], sid: null, aid: null });
    const p = same ? rc.playerApply({ playing: autoplay, position: at }) : rc.playerOpen({ where, id, at: at || 0, playing: autoplay });
    p.catch((err) => toast(`Can't play ${videoTitle(name)}: ${err.message}`, 'error'));
  } else {
    if (el.dataset.src !== src) { el.dataset.src = src; el.src = src; }
    remote(autoplay, at, () => {
      if (at !== null) el.currentTime = at;
      if (autoplay) el.play().catch(() => {}); else el.pause();
    });
  }
  renderVideoBar();
  updateControls();
  if (view === 'media') renderVideos();
  $('#video-stage').scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (!useMpv) checkVideo(where, id);
  placePlayer();
}

/** Where the video area is on screen, so the mpv window can sit exactly over it. */
let lastRect = '';
function placePlayer() {
  if (!useMpv) return;
  const surface = $('#video-surface');
  const main = surface && surface.closest('.main');
  let r = { x: 0, y: 0, w: 0, h: 0, visible: false };
  if (surface && main && view === 'media' && vid.current && !surface.hidden && !$('#video-stage').hidden && !$('#view-media').hidden) {
    const b = surface.getBoundingClientRect();
    const m = main.getBoundingClientRect();
    const top = Math.max(b.top, m.top);
    const bottom = Math.min(b.bottom, m.bottom);
    // Only while (nearly) all of it is in view: the player can't be half covered.
    r = { x: b.left, y: b.top, w: b.width, h: b.height, visible: b.height > 0 && (videoFull || bottom - top >= b.height * 0.9) };
  }
  const key = JSON.stringify(r);
  if (key === lastRect) return;
  lastRect = key;
  rc.playerRect(r);
}

function pauseVideo() {
  if (!vid.current) return;
  if (useMpv) {
    if (mpvNow.playing) { mpvNow.playing = false; rc.playerApply({ playing: false }).catch(() => {}); }
  } else if (!videoEl().paused) videoEl().pause();
}

/** "No picture?": the next way of drawing the video, then the basic player, then back to the start. */
async function switchPlayerMode() {
  const c = vid.current;
  const wasMpv = useMpv;
  const at = c && !wasMpv ? videoEl().currentTime : null;
  const playing = c && !wasMpv ? !videoEl().paused : null;
  const r = await rc.playerSwitchMode();
  useMpv = !r.basic;
  if (c && wasMpv !== useMpv) {
    // Changing between mpv and the basic player: reopen the video in the other one.
    const el = videoEl();
    el.pause();
    el.removeAttribute('src');
    el.dataset.src = '';
    vid.current = null;
    openVideo(c.where, c.id, c.name, { autoplay: wasMpv ? r.playing !== false : playing !== false, at: wasMpv ? r.at || 0 : at || 0 });
  }
  return r;
}

async function videoPosition() {
  if (!useMpv) return videoEl().currentTime;
  const st = await rc.playerState().catch(() => null);
  return st && st.open ? st.position : mpvNow.position;
}

/** Ask (our app or the buddy's) whether this video plays with sound as is. */
async function checkVideo(where, id) {
  const key = `${where}:${id}`;
  if (vid.info[key]) return;
  vid.info[key] = { checking: true };
  try {
    vid.info[key] = await rc.videoInfo(where, id);
  } catch {
    vid.info[key] = { unknown: true };
  }
  if (vid.current && vid.current.id === id) renderVideoBar();
}

function fixVideo(c, info) {
  const file = c.name.split('/').pop();
  const all = info.fix === 'all';
  const ok = window.confirm(`${all ? 'Convert' : 'Fix the sound in'} ${file}?\n\n${info.why || ''}\n\n` +
    (all
      ? 'RetroConnect converts the picture and sound to formats the player handles. This takes a long time: roughly as long as the video itself.'
      : "RetroConnect converts just the sound to AAC; the picture is copied untouched, so it's quick (a minute or two for a movie) and looks the same.") +
    '\n\nThe original goes to the Recycle Bin. You need about as much free space as the video takes.' +
    (info.needFfmpeg ? '\n\nFirst RetroConnect downloads ffmpeg, the free converter it uses (about 100 MB, once).' : ''));
  if (!ok) return;
  closeVideo();
  act(async () => {
    const r = await rc.fixVideo(c.id);
    vid.info = {};
    await loadVideos(true);
    if (r && r.id) openVideo('me', r.id, r.name, { autoplay: false });
    return r;
  }, { success: (r) => (r && r.already ? 'That video already plays with sound.' : `Fixed ${videoTitle(r.name)}. The original is in the Recycle Bin.`) });
}

function closeVideo() {
  const el = videoEl();
  el.pause();
  el.removeAttribute('src');
  el.dataset.src = '';
  el.load();
  if (useMpv) rc.playerClose().catch(() => {});
  vid.current = null;
  $('#video-stage').hidden = true;
  updateControls();
  placePlayer();
  if (S.watch && S.watch.active) act(() => rc.watchLeave());
  if (view === 'media') renderVideos();
}

function startTogether(where, id, name) {
  const same = vid.current && vid.current.id === id;
  act(async () => {
    const at = same ? await videoPosition() : 0;
    await rc.watchStart(where, id, name);
    openVideo(where, id, name, { autoplay: false, at });
    // Start from where we are, paused: press play once they've joined.
    await rc.watchUpdate({ playing: false, position: at, action: true });
  }, { success: `Invited ${buddyName()}. Press play once they've joined.` });
}

function joinTogether() {
  act(async () => {
    const r = await rc.watchJoin();
    view = 'media'; mediaTab = 'videos';
    render();
    openVideo(r.video.where, r.video.id, r.video.name, { autoplay: r.playing, at: r.position });
  });
}

function renderVideoBar() {
  const c = vid.current;
  if (!c) return;
  const w = S.watch || {};
  const name = buddyName();
  const online = S.buddy && S.buddy.status === 'online';
  let status;
  if (w.active && w.together) status = `👥 Watching together with ${name}. Play, pause and skipping happen for both of you.`;
  else if (w.active && w.leader) status = `👥 Waiting for ${name} to join. They got an invite.`;
  else if (w.active) status = `👥 Joining ${name}…`;
  else status = c.where === 'stream' ? 'Streaming online' : c.where === 'buddy' ? `Streaming from ${name}'s PC` : 'From your videos folder';
  const info = vid.info[`${c.where}:${c.id}`] || {};
  let problem = null;
  if (useMpv) {
    // mpv plays any sound and picture format: nothing to fix.
  } else if (info.fix && c.where === 'me') {
    problem = h('div', { class: 'warn-text small' }, `🔇 ${info.why} `,
      h('button', { class: 'btn small warn', disabled: Boolean(S.busy), onclick: () => fixVideo(c, info) }, info.fix === 'all' ? 'Convert it' : 'Fix sound'));
  } else if (info.fix) {
    problem = h('div', { class: 'warn-text small' }, `🔇 ${info.why} Ask ${name} to click "Fix sound" on this video on their Videos page.`);
  } else if (info.needFfmpeg && c.where === 'me') {
    problem = h('div', { class: 'muted small' }, 'No sound, or no picture? ',
      h('button', { class: 'btn small', disabled: Boolean(S.busy), onclick: () => fixVideo(c, { fix: 'audio', why: '', needFfmpeg: true }) }, 'Check and fix this video'));
  }
  mount($('#video-bar'),
    h('div', { style: 'min-width:0;flex:1' },
      h('div', { class: 'title', title: c.name }, videoTitle(c.name)),
      h('div', { class: 'muted small' }, status),
      problem),
    !w.active && online ? h('button', { class: 'btn small primary', onclick: () => startTogether(c.where, c.id, c.name) }, `Watch with ${name}`) : null,
    w.active ? h('button', { class: 'btn small', onclick: () => act(() => rc.watchLeave()) }, 'Stop watching together') : null,
    mpvAvailable ? h('button', {
      class: 'link-btn small',
      title: useMpv ? 'Black picture but sound plays? Try another way of drawing the video (some graphics cards need it). After those comes the basic player.'
        : 'Go back to the full player (plays every format, with subtitles).',
      onclick: () => act(switchPlayerMode, {
        success: (r) => (r.basic ? 'Switched to the basic player. It plays MP4 and WebM; some sound formats stay silent. "Use the full player" goes back.'
          : `Trying another way of drawing the video (${r.mode} of ${r.of - 1}). It's remembered for next time.`),
      }),
    }, useMpv ? 'No picture?' : 'Use the full player') : null,
    h('button', { class: 'btn small', title: 'Close the video', onclick: closeVideo }, '✕'));
}

function renderMedia() {
  const videosPane = $('#media-videos');
  const streamingPane = $('#media-streaming');
  if (videosPane) videosPane.hidden = mediaTab !== 'videos';
  if (streamingPane) streamingPane.hidden = mediaTab !== 'streaming';
  document.querySelectorAll('#media-tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.media === mediaTab));
  if (mediaTab === 'videos') renderVideos();
  if (mediaTab === 'streaming') renderVyla();
}

function renderVideos() {
  loadVideos();
  const name = buddyName();
  const online = S.buddy && S.buddy.status === 'online';
  const w = S.watch || {};
  const busy = Boolean(S.busy);

  const picked = (v) => (vdrawer && vdrawer.id === v.id) || (vid.current && vid.current.id === v.id);
  const row = (where, v, depth = 0) => h('div', {
    class: `game clickable${picked(v) ? ' selected' : ''}`, style: depth ? `margin-left:${depth * 22}px` : null,
    title: 'Click for info', onclick: () => openVideoDrawer(where, v),
  },
    h('span', { class: 'sys' }, '▶'),
    h('div', { style: 'min-width:0' },
      h('div', { class: 'title', title: v.name }, videoTitle(v.name)),
      h('div', { class: 'meta' }, fmtBytes(v.size))),
    h('div', { class: 'actions', onclick: (e) => e.stopPropagation() },
      h('button', { class: 'btn small', onclick: () => openVideo(where, v.id, v.name) }, 'Watch'),
      online ? h('button', { class: 'btn small primary', disabled: Boolean(w.active), onclick: () => startTogether(where, v.id, v.name) }, `Watch with ${name}`) : null));

  const invite = w.invite ? h('div', { class: 'card video-invite' },
    h('h2', {}, `${w.invite.by} wants to watch with you`),
    h('p', { style: 'margin-top:0' }, h('b', {}, videoTitle(w.invite.video.name))),
    h('button', { class: 'btn primary', onclick: joinTogether }, 'Join')) : null;

  let theirsBody;
  if (!S.buddy || S.buddy.status === 'unset') theirsBody = h('p', { class: 'muted' }, 'Connect to your friend first (Connect page).');
  else if (!online) theirsBody = h('p', { class: 'muted' }, `${name} is offline. Their videos show up here when RetroConnect is open on their PC.`);
  else if (vid.buddyError) theirsBody = h('p', { class: 'warn-text' }, vid.buddyError);
  else if (!vid.buddy) theirsBody = h('p', { class: 'muted' }, 'Loading…');
  else if (vid.buddy.old) theirsBody = h('p', { class: 'muted' }, `${name} needs to update RetroConnect to share videos.`);
  else if (!vid.buddy.videos.length) theirsBody = h('p', { class: 'muted' }, `${name} hasn't shared any videos. They pick a folder on their Videos page.`);
  else theirsBody = h('div', { class: 'games video-tree' }, videoTreeRows('buddy', videoTree(vid.buddy.videos), row));
  const theirs = h('div', { class: 'card' },
    h('div', { class: 'row', style: 'justify-content:space-between' },
      h('h2', { style: 'margin:0' }, `${name}'s videos`),
      online ? h('button', { class: 'btn small', onclick: () => loadVideos(true) }, 'Refresh') : null),
    theirsBody);

  const m = vid.mine || { dir: S.config.videosDir, videos: [], unplayable: 0 };
  const mine = h('div', { class: 'card' },
    h('h2', {}, 'Your videos'),
    h('p', { class: 'muted small', style: 'margin-top:0' },
      m.dir ? ['Sharing ', h('b', {}, m.dir), ` with ${name}. Only videos in this folder are shared, nothing else on your PC. They play straight from here, no download.`]
        : `Pick a folder of videos (tutorials, clips, anything) to share with ${name}. They watch them straight from your PC.`),
    h('div', { class: 'row', style: 'flex-wrap:wrap;margin-bottom:12px' },
      h('button', {
        class: m.dir ? 'btn' : 'btn primary', disabled: busy,
        onclick: () => act(async () => {
          const d = await rc.pickFolder('Pick a folder of videos to share', S.config.videosDir || undefined);
          if (!d) return;
          await rc.saveSettings({ videosDir: d });
          await loadVideos(true);
        }),
      }, m.dir ? 'Change folder' : 'Choose folder'),
      m.dir ? h('button', { class: 'btn', onclick: () => act(() => rc.openVideosFolder()) }, 'Open folder') : null,
      m.dir ? h('button', { class: 'btn', onclick: () => loadVideos(true) }, 'Refresh') : null,
      m.dir ? h('button', {
        class: 'btn', onclick: () => act(async () => { await rc.saveSettings({ videosDir: '' }); await loadVideos(true); }, { success: 'Stopped sharing videos' }),
      }, 'Stop sharing') : null),
    m.dir && !m.videos.length ? h('p', { class: 'muted' }, 'No videos in that folder yet. Most video files work (MP4, MKV, AVI and more); add some and hit Refresh.') : null,
    m.videos.length ? h('div', { class: 'games video-tree' }, videoTreeRows('me', videoTree(m.videos), row)) : null,
    m.unplayable ? h('p', { class: 'muted small' }, `${m.unplayable} video${m.unplayable === 1 ? ' is' : 's are'} in a format the player can't show (RealMedia). Convert to MP4 to share ${m.unplayable === 1 ? 'it' : 'them'}.`) : null);

  mount($('#video-lists'), invite, theirs, mine);
  renderVideoBar();
}

function setupVideoPlayer() {
  const el = videoEl();
  rc.playerInfo().then((i) => { mpvAvailable = Boolean(i && i.mpv); useMpv = mpvAvailable && !i.basic; }).catch(() => {});
  const main = $('#video-surface').closest('.main');
  let queued = false;
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; placePlayer(); }); } };
  main.addEventListener('scroll', later, { passive: true });
  window.addEventListener('resize', later);
  new ResizeObserver(later).observe($('#video-surface'));
  new ResizeObserver(later).observe(main);
  setInterval(placePlayer, 400); // catches layout changes nothing else reports
  const fromRemote = () => {
    const e = remoteExpect;
    if (!e || Date.now() > e.until) return false;
    const posOk = e.position === null || Math.abs(el.currentTime - e.position) < 1.5;
    return el.paused === !e.playing && posOk;
  };
  const userAction = () => {
    if (!S.watch || !S.watch.active || fromRemote()) return;
    remoteExpect = null;
    rc.watchUpdate({ playing: !el.paused, position: el.currentTime, action: true }).catch(() => {});
  };
  el.addEventListener('play', userAction);
  el.addEventListener('pause', userAction);
  el.addEventListener('seeked', userAction);
  el.addEventListener('timeupdate', () => {
    if (!S.watch || !S.watch.active || Date.now() - lastPosSent < 1000) return;
    lastPosSent = Date.now();
    rc.watchUpdate({ playing: !el.paused, position: el.currentTime }).catch(() => {});
  });
  el.addEventListener('error', () => {
    if (!vid.current || !el.getAttribute('src')) return;
    toast(`Can't play ${videoTitle(vid.current.name)}. The format may not be supported (MP4 and WebM work best), or the other PC went offline.`, 'error');
  });
  setupVideoControls();
  rc.onPlayerProps((x) => { Object.assign(mpvProps, x); updateControls(); });
  rc.onPlayerNotice((x) => toast(x.message));
  rc.onPlayerAction((x) => {
    mpvNow.playing = x.playing;
    mpvNow.position = x.position;
    updateControls();
    if (S.watch && S.watch.active) rc.watchUpdate({ playing: x.playing, position: x.position, action: true }).catch(() => {});
  });
  let lastWatchTick = 0;
  rc.onPlayerTick((x) => {
    mpvNow.playing = x.playing;
    mpvNow.position = x.position;
    updateControls();
    if (!S.watch || !S.watch.active || Date.now() - lastWatchTick < 1000) return;
    lastWatchTick = Date.now();
    rc.watchUpdate({ playing: x.playing, position: x.position }).catch(() => {});
  });
  rc.onPlayerFailed((x) => {
    if (!vid.current) return;
    toast(`Can't play ${videoTitle(vid.current.name)} (${x.message}). The file may be damaged, or the other PC went offline.`, 'error');
    if (x.closed) closeVideo();
  });
  rc.onPlayerFullscreen((x) => {
    videoFull = Boolean(x && x.full);
    document.body.classList.toggle('video-full', videoFull);
    updateControls();
    lastRect = '';
    requestAnimationFrame(() => requestAnimationFrame(placePlayer));
  });
  rc.onWatchApply((x) => {
    if (!vid.current || vid.current.id !== x.video.id) {
      view = 'media'; mediaTab = 'videos';
      render();
      openVideo(x.video.where, x.video.id, x.video.name, { autoplay: x.playing, at: x.position });
      return;
    }
    if (useMpv) {
      mpvNow.playing = x.playing;
      mpvNow.position = x.position;
      updateControls();
      rc.playerApply({ playing: x.playing, position: x.position }).catch(() => {});
      return;
    }
    remote(x.playing, x.position, () => {
      if (Math.abs(el.currentTime - x.position) > 0.5) el.currentTime = x.position;
      if (x.playing) el.play().catch(() => {}); else el.pause();
    });
  });
  rc.onWatchSync((x) => {
    if (useMpv) {
      if (!mpvNow.playing || Date.now() - lastDriftFix < 5000 || Math.abs(mpvNow.position - x.position) <= DRIFT_S) return;
      lastDriftFix = Date.now();
      rc.playerApply({ playing: true, position: x.position }).catch(() => {});
      return;
    }
    if (el.paused || Date.now() - lastDriftFix < 5000 || Math.abs(el.currentTime - x.position) <= DRIFT_S) return;
    lastDriftFix = Date.now();
    remote(true, x.position, () => { el.currentTime = x.position; });
  });
  rc.onWatchEnded((x) => toast(`${x.from} stopped watching together. The video stays open for you.`));
  rc.onWatchInvite((x) => toast(`${x.from} wants to watch "${videoTitle(x.name)}" with you. Open the Videos page and click Join.`));
}

// ----- video panel (right side): what it is, from Wikipedia, plus the file's details

let vdrawer = null; // { where, id, name, size, mtime, about, details }

function openVideoDrawer(where, v) {
  if (vdrawer && vdrawer.where === where && vdrawer.id === v.id) { closeVideoDrawer(); return; }
  const mine = { where, id: v.id, name: v.name, size: v.size, mtime: v.mtime, about: undefined, details: undefined };
  vdrawer = mine;
  renderDrawer();
  renderVideos();
  const again = () => { if (vdrawer === mine) renderDrawer(); };
  rc.videoAbout(v.name).then((a) => { mine.about = a; }, () => { mine.about = null; }).finally(again);
  rc.videoInfo(where, v.id).then((d) => { mine.details = d; }, () => { mine.details = null; }).finally(again);
}

function closeVideoDrawer() {
  vdrawer = null;
  renderDrawer();
  renderVideos();
}

const CODECS = {
  h264: 'H.264', hevc: 'H.265 (HEVC)', h265: 'H.265 (HEVC)', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg4: 'MPEG-4', mpeg2video: 'MPEG-2',
  msmpeg4v3: 'DivX 3', wmv3: 'WMV 9', vc1: 'VC-1', mjpeg: 'Motion JPEG', theora: 'Theora',
  aac: 'AAC', mp3: 'MP3', ac3: 'Dolby Digital (AC-3)', eac3: 'Dolby Digital Plus', truehd: 'Dolby TrueHD', dts: 'DTS',
  opus: 'Opus', vorbis: 'Vorbis', flac: 'FLAC', pcm_s16le: 'PCM', wmav2: 'WMA', mp2: 'MP2',
};
const niceCodec = (c) => (c ? CODECS[c] || c.toUpperCase() : null);
const CHANNELS = { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' };

function fmtLength(sec) {
  if (!sec) return null;
  const s = Math.round(sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return hh ? `${hh} h ${mm} min` : mm ? `${mm} min ${String(ss).padStart(2, '0')} s` : `${ss} s`;
}

function renderVideoDrawer(el) {
  const d = vdrawer;
  if (!d) {
    el.hidden = true;
    document.body.classList.remove('drawer-open');
    return;
  }
  el.hidden = false;
  document.body.classList.add('drawer-open');
  const a = d.about;
  const wiki = a && a.wiki;
  const name = buddyName();
  const online = S.buddy && S.buddy.status === 'online';
  const w = S.watch || {};
  const title = a && a.title ? (a.kind === 'episode' ? a.show : a.title) : videoTitle(d.name);
  const facts = [];
  if (a && a.kind === 'episode') facts.push(`Season ${a.season} · Episode ${a.episode}`);
  if (a && a.year && !(wiki && String(wiki.description).includes(String(a.year)))) facts.push(String(a.year));
  if (wiki && wiki.description) facts.push(wiki.description);
  const folder = d.name.includes('/') ? d.name.split('/').slice(0, -1).join(' / ') : null;
  const det = d.details || {};
  const lines = [
    ['File', d.name.split('/').pop()],
    folder ? ['Folder', folder] : null,
    ['Size', fmtBytes(d.size)],
    ['Length', fmtLength(det.duration)],
    ['Picture', [det.width && det.height ? `${det.width}×${det.height}` : null, niceCodec(det.video)].filter(Boolean).join(' · ') || null],
    ['Sound', [niceCodec(det.audio), CHANNELS[det.channels] || (det.channels ? `${det.channels} channels` : null)].filter(Boolean).join(' · ') || null],
    ['From', d.where === 'buddy' ? `${name}'s PC` : 'Your videos folder'],
  ].filter((x) => x && x[1]);
  mount(el,
    h('div', { class: 'drawer-head' },
      h('div', { class: 'grow' },
        h('div', { class: 'drawer-title' }, title),
        h('div', { class: 'muted small' }, facts.join(' · '))),
      h('button', { class: 'btn small', title: 'Close', onclick: closeVideoDrawer }, '✕')),
    wiki && wiki.poster ? h('img', { class: 'drawer-cover', src: wiki.poster, alt: '' }) : null,
    h('div', { class: 'drawer-actions' },
      h('button', { class: 'btn primary', onclick: () => openVideo(d.where, d.id, d.name) }, '▶ Watch'),
      online ? h('button', { class: 'btn', disabled: Boolean(w.active), onclick: () => startTogether(d.where, d.id, d.name) }, `Watch with ${name}`) : null),
    h('div', { class: 'drawer-section' },
      h('h2', {}, 'About'),
      a === undefined ? h('p', { class: 'muted small' }, 'Looking it up…')
        : wiki ? h('div', {},
          h('p', { class: 'drawer-desc' }, wiki.text),
          h('button', { class: 'link-btn small', onclick: () => act(() => rc.openUrl(wiki.url)) }, `From Wikipedia: ${wiki.title}`))
          : h('p', { class: 'muted small' }, 'No description found for this one. Films and shows are found best when the file or folder is named like "Title (Year)" or "Show S01E02".')),
    h('div', { class: 'drawer-section' },
      h('h2', {}, 'File'),
      h('dl', { class: 'video-facts' }, ...lines.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      d.details === undefined ? h('p', { class: 'muted small', style: 'margin:0' }, 'Reading the file…') : null));
}

// ----- Patcher page -------------------------------------------------------------

const pat = { file: null, info: null, patchName: null, romSha: null, hash: '', q: '', result: null, confirm: null, loading: false };

async function patchInspect() {
  pat.loading = true;
  pat.result = null;
  pat.confirm = null;
  renderPatcher();
  try {
    pat.info = await rc.patchInspect(pat.file, pat.hash.trim());
    const first = pat.info.matches[0];
    if (!pat.info.patches.some((p) => p.name === pat.patchName)) pat.patchName = (first && first.patch) || pat.info.patches[0].name;
    if (pat.info.matches.length === 1) pat.romSha = first.sha;
    else if (!pat.info.matches.some((m) => m.sha === pat.romSha) && pat.info.matches.length) pat.romSha = null;
  } catch (err) {
    pat.info = null;
    toast(err.message, 'error');
  } finally {
    pat.loading = false;
    renderPatcher();
  }
}

async function patchApply(force = false) {
  const r = await act(() => rc.patchApply({ patchPath: pat.file, patchName: pat.patchName, romSha: pat.romSha, userHash: pat.hash.trim(), force }));
  if (!r) return;
  if (r.needsConfirm) { pat.confirm = r.problem; pat.result = null; }
  else { pat.result = r; pat.confirm = null; await loadLibrary().catch(() => {}); }
  renderPatcher();
}

function renderPatcher() {
  const root = $('#view-patcher');
  const busy = Boolean(S.busy);
  const info = pat.info;
  const patch = info && info.patches.find((p) => p.name === pat.patchName);
  const mineRows = lib ? lib.rows.filter((r) => r.mine) : [];
  const matchSet = new Set(info ? info.matches.map((m) => m.sha) : []);

  const hashLine = () => {
    if (!patch) return null;
    if (patch.format !== 'ips') {
      return h('p', { class: 'small' }, '✓ This ', patch.format.toUpperCase(), ' patch names the exact ROM it needs (CRC32 ', h('span', { class: 'mono' }, patch.source), '). The wrong ROM is refused.');
    }
    const w = info.wanted;
    const list = [...w.crc32.map((x) => `CRC32 ${x}`), ...w.md5.map((x) => `MD5 ${x}`), ...w.sha1.map((x) => `SHA-1 ${x}`)];
    if (list.length) {
      return h('p', { class: 'small' }, `✓ ${w.typed ? 'You gave' : 'Its readme names'} the right ROM: `, h('span', { class: 'mono' }, list.slice(0, 3).join(', ')), '. The wrong ROM is refused.');
    }
    return h('p', { class: 'small warn-text' }, "⚠ IPS patches don't say which ROM they're for, and this one came without a readme naming it. If the patch's web page lists a checksum (CRC32, MD5 or SHA-1), paste it below so the ROM gets checked.");
  };

  const fileCard = h('div', { class: 'card' },
    h('h2', {}, '1. The patch'),
    h('div', { class: 'row', style: 'flex-wrap:wrap;margin-bottom:10px' },
      h('button', {
        class: 'btn primary', disabled: busy || pat.loading,
        onclick: async () => {
          const f = await act(() => rc.pickPatch());
          if (!f) return;
          Object.assign(pat, { file: f, info: null, patchName: null, romSha: null, hash: '', result: null, confirm: null });
          await patchInspect();
        },
      }, pat.file ? 'Choose another patch' : 'Choose a patch'),
      pat.file ? h('span', { class: 'mono small' }, pat.file.split(/[\\/]/).pop()) : h('span', { class: 'muted small' }, '.ips, .bps, .ups, or a .zip with one inside')),
    pat.loading ? h('p', { class: 'muted small' }, 'Reading the patch and checking your ROMs…') : null,
    info && info.patches.length > 1 ? h('div', { class: 'field' },
      h('label', {}, 'This file has several patches. Use:'),
      h('select', { onchange: (e) => { pat.patchName = e.target.value; pat.result = null; renderPatcher(); } },
        info.patches.map((p) => h('option', { value: p.name, selected: p.name === pat.patchName }, `${p.name} (${p.format.toUpperCase()})`)))) : null,
    info && patch && info.patches.length === 1 ? h('p', { class: 'muted small', style: 'margin:0' }, `${patch.format.toUpperCase()} patch · ${fmtBytes(patch.size)}`) : null,
    hashLine(),
    patch && patch.format === 'ips' ? h('div', { class: 'field', style: 'margin-bottom:0' },
      h('label', {}, 'Checksum of the right ROM (optional)'),
      h('div', { class: 'row' },
        h('input', { type: 'text', placeholder: 'CRC32, MD5 or SHA-1', value: pat.hash, oninput: (e) => { pat.hash = e.target.value; } }),
        h('button', { class: 'btn', disabled: pat.loading, onclick: patchInspect }, 'Check'))) : null);

  const romItem = (r) => h('div', {
    class: `game pick-rom ${pat.romSha === r.mine.sha256 ? 'selected' : ''}`,
    onclick: () => { pat.romSha = r.mine.sha256; pat.result = null; pat.confirm = null; renderPatcher(); },
  },
  cover(r),
  h('div', { style: 'min-width:0' },
    h('div', { class: 'title' }, gameTitle(r.path)),
    h('div', { class: 'meta' }, r.path)),
  matchSet.has(r.mine.sha256) ? h('span', { class: 'badge both' }, '✓ Right ROM') : h('span', {}),
  h('span', { class: 'muted' }, pat.romSha === r.mine.sha256 ? '●' : '○'));

  let romCard = null;
  if (info) {
    const matched = mineRows.filter((r) => matchSet.has(r.mine.sha256));
    const q = pat.q.trim().toLowerCase();
    const others = q ? mineRows.filter((r) => !matchSet.has(r.mine.sha256) && r.path.toLowerCase().includes(q)).slice(0, 40) : [];
    romCard = h('div', { class: 'card' },
      h('h2', {}, '2. Your ROM'),
      matched.length
        ? h('p', { class: 'muted small', style: 'margin-top:0' }, matched.length === 1 ? 'Found the ROM this patch was made for:' : 'These ROMs match the patch:')
        : h('p', { class: 'muted small', style: 'margin-top:0' }, patch && (patch.format !== 'ips' || info.wanted.crc32.length)
          ? "None of your ROMs is the exact one this patch needs. Search for the game below; if it's a different version (region or revision) it will be refused, and you'll need the right dump."
          : 'Search for the game to patch:'),
      matched.length ? h('div', { class: 'games' }, matched.map(romItem)) : null,
      h('input', {
        type: 'search', placeholder: 'Search your games', value: pat.q, style: 'margin-top:10px',
        oninput: (e) => { pat.q = e.target.value; renderPatcherList(); },
      }),
      h('div', { id: 'patch-rom-list', class: 'games', style: 'margin-top:8px' }, others.map(romItem)));
  }

  const sel = pat.romSha && mineRows.find((r) => r.mine.sha256 === pat.romSha);
  const goCard = info && patch ? h('div', { class: 'card' },
    h('h2', {}, '3. Patch it'),
    h('p', { class: 'muted small', style: 'margin-top:0' }, 'The patched game is saved as a new file next to the original, which stays as it is.'),
    pat.confirm ? h('div', { class: 'banner suggest', style: 'margin-bottom:12px' },
      h('div', { class: 'grow' },
        h('div', { class: 'big' }, "Can't check this ROM"),
        h('div', { class: 'small' }, pat.confirm, ' Patching the wrong ROM gives a broken game (the original is never touched).')),
      h('button', { class: 'btn', disabled: busy, onclick: () => patchApply(true) }, 'Patch anyway'),
      h('button', { class: 'btn small', onclick: () => { pat.confirm = null; renderPatcher(); } }, 'Cancel')) : null,
    h('button', {
      class: 'btn primary', disabled: busy || !sel,
      onclick: () => patchApply(false),
    }, sel ? `Patch ${gameTitle(sel.path)}` : 'Pick a ROM first'),
    pat.result ? h('div', { class: 'patch-done' },
      h('div', { class: 'big' }, `✓ Saved ${pat.result.path.split('/').pop()}`),
      h('div', { class: 'small muted' },
        pat.result.verified ? `Checked: ${pat.result.verified}.` : 'Not checked (you chose to patch anyway).',
        pat.result.droppedHeader ? ' The ROM had a 512-byte copier header, which was removed first.' : '',
        ` It's in your library now, so you can host it; ${buddyName()} downloads it when they join.`),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('button', { class: 'btn small', onclick: () => act(() => rc.showPatched(pat.result.full)) }, 'Show in folder'),
        h('button', { class: 'btn small', onclick: () => { view = 'games'; query = gameTitle(pat.result.path); render(); } }, 'Find it in Games'))) : null) : null;

  mount(root,
    h('div', { class: 'view-head' }, h('h1', {}, 'Patcher')),
    h('p', { class: 'muted', style: 'margin-top:-6px' }, 'Apply translations, hacks and fixes (IPS, BPS, UPS) to your games. Each patch is checked against your ROM first so you don\'t end up with a broken game.'),
    fileCard, romCard, goCard);
}

function renderPatcherList() {
  const box = document.activeElement;
  renderPatcher();
  if (box && box.type === 'search') { const s = $('#view-patcher input[type=search]'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }
}

// ----- get games -------------------------------------------------------------
//
// Game lists from ROM sites (downloaded once, kept on this PC), a search over
// them, and the download queue. Downloads land in the games folder, sorted by system.

const GET_FILTER_DEFAULTS = { region: '', lang: '', collection: '', oneEach: true, hidePre: true, hideBad: true };
const get = { state: null, q: '', system: '', source: '', rows: [], more: false, searching: false, searched: false, error: null, f: { ...GET_FILTER_DEFAULTS }, iaFetching: null };
try { Object.assign(get.f, JSON.parse(localStorage.getItem('rc.getFilters') || '{}')); } catch { /* none saved */ }
let getSearchTimer = null;

const GET_STAGE = { download: 'Downloading the list', unpack: 'Unpacking', index: 'Sorting out the games for your systems', upgrade: 'Updating the list for the new filters' };
const GET_REGIONS = [['usa', 'USA'], ['europe', 'Europe'], ['japan', 'Japan'], ['world', 'World only'], ['asia', 'Asia'], ['korea', 'Korea'], ['brazil', 'Brazil'], ['australia', 'Australia']];
const GET_LANGS = [['en', 'English'], ['ja', 'Japanese'], ['fr', 'French'], ['de', 'German'], ['es', 'Spanish'], ['it', 'Italian'], ['pt', 'Portuguese'], ['nl', 'Dutch'], ['sv', 'Swedish'], ['zh', 'Chinese'], ['ko', 'Korean']];

function setGetFilter(key, value) {
  get.f[key] = value;
  try { localStorage.setItem('rc.getFilters', JSON.stringify(get.f)); } catch { /* not saved */ }
  getSearch();
}

function sourceLabel(id) {
  const s = get.state && get.state.sources.find((x) => x.id === id);
  return s ? s.label : id;
}

function installedSources() {
  return get.state ? get.state.sources.filter((s) => s.installed && !s.job) : [];
}

async function loadGetState() {
  get.state = await rc.getState();
  if (view === 'games' && gamesTab === 'get') renderGames();
}

async function getSearch(append = false) {
  const q = get.q.trim();
  if (!q && !get.system) { Object.assign(get, { rows: [], more: false, searched: false, error: null }); renderGetResults(); return; }
  get.searching = true;
  renderGetResults();
  try {
    const r = await rc.getSearch({ q, system: get.system, source: get.source, ...get.f, limit: 100, offset: append ? get.rows.length : 0 });
    get.rows = append ? get.rows.concat(r.rows) : r.rows;
    get.more = r.more;
    get.error = null;
  } catch (err) {
    get.error = err.message;
  }
  get.searching = false;
  get.searched = true;
  renderGetResults();
}

function queueGames(rows) {
  return act(async () => {
    const n = await rc.getQueue(rows.map((r) => ({ source: r.source, id: r.id })));
    for (const r of rows) r.queued = true;
    renderGetResults();
    return n;
  }, { success: (n) => (n ? `Downloading ${n === 1 ? gameTitle(rows[0].name) : `${n} games`}` : 'Already downloading') });
}

function getListsCard() {
  const sources = get.state.sources;
  return h('div', { class: 'card', id: 'get-lists' },
    h('div', { class: 'row', style: 'margin-bottom:6px' },
      h('h2', { style: 'margin:0;margin-right:auto' }, 'Game lists'),
      installedSources().length ? h('button', {
        class: 'btn small',
        onclick: () => act(async () => { const n = await rc.getCheckUpdates(); await loadGetState(); return n; },
          { success: (n) => (n.length ? `Newer list for ${n.map(sourceLabel).join(', ')}` : 'Your lists are up to date') }),
      }, 'Check for newer lists') : null),
    h('p', { class: 'muted small', style: 'margin-top:0' },
      'Each list is downloaded once and kept on this PC, with only the games for systems RetroConnect plays. ',
      'The lists come from the Dpana Hub project.'),
    h('div', { class: 'games' }, sources.map((s) => {
      let status;
      if (s.job) {
        const pct = s.job.total ? ` ${Math.floor((100 * s.job.done) / s.job.total)}%` : '';
        status = h('span', {}, `${GET_STAGE[s.job.stage] || 'Working'}…${pct}`);
      } else if (s.error) {
        status = h('span', { class: 'warn-text' }, s.error);
      } else if (s.installed) {
        status = h('span', {}, `${s.games.toLocaleString('en-US')} games`,
          s.builtAt ? ` · downloaded ${timeAgo(s.builtAt)}` : '',
          s.updateAvailable ? h('span', { class: 'warn-text' }, ' · a newer list is out') : '');
      } else {
        status = h('span', {}, 'Not downloaded');
      }
      const buttons = [];
      if (!s.job) {
        if (!s.installed) {
          buttons.push(h('button', { class: 'btn small primary', onclick: () => act(() => rc.getInstall(s.id)) }, 'Download list'));
        } else {
          buttons.push(h('button', {
            class: `btn small ${s.updateAvailable ? 'primary' : ''}`, title: 'Download the list again (picks up new games)',
            onclick: () => act(() => rc.getInstall(s.id)),
          }, s.updateAvailable ? 'Update' : 'Re-download'));
          buttons.push(h('button', {
            class: 'btn small danger', title: "Delete this list from your PC (your games stay)",
            onclick: () => act(async () => { await rc.getRemove(s.id); await loadGetState(); getSearch(); }),
          }, 'Remove'));
        }
      }
      return h('div', { class: 'game get-source' },
        h('div', { class: 'sys' }, s.label.slice(0, 3).toUpperCase()),
        h('div', { style: 'min-width:0' },
          h('div', { class: 'title' }, s.label),
          h('div', { class: 'meta', title: s.about }, s.about),
          h('div', { class: 'meta' }, status)),
        h('span', {}),
        h('div', { class: 'actions' }, buttons));
    })));
}

function getSearchCard() {
  const lists = installedSources();
  if (!lists.length) {
    return h('div', { class: 'card', id: 'get-search' },
      h('h2', {}, 'Find games'),
      h('p', { class: 'muted', style: 'margin:0' }, get.state.sources.some((s) => s.job)
        ? 'Searching starts as soon as the list is ready.'
        : 'Download a game list (below) to start searching. LoLROMs has the most consoles and is a quick one to try first.'));
  }
  const onType = () => { clearTimeout(getSearchTimer); getSearchTimer = setTimeout(() => getSearch(), 300); };
  return h('div', { class: 'card', id: 'get-search' },
    h('h2', {}, 'Find games'),
    h('div', { class: 'row', style: 'flex-wrap:wrap;gap:8px' },
      h('input', {
        type: 'search', id: 'get-q', placeholder: 'Game name, e.g. zelda link past', value: get.q, style: 'flex:1;min-width:220px',
        oninput: (e) => { get.q = e.target.value; onType(); },
      }),
      h('select', { onchange: (e) => { get.system = e.target.value; getSearch(); } },
        h('option', { value: '' }, 'All systems'),
        get.state.systems.map((s) => h('option', { value: s.key, selected: s.key === get.system }, s.name))),
      lists.length > 1 ? h('select', { onchange: (e) => { get.source = e.target.value; getSearch(); } },
        h('option', { value: '' }, 'All lists'),
        lists.map((s) => h('option', { value: s.id, selected: s.id === get.source }, s.label))) : null),
    getFiltersRow(),
    h('div', { id: 'get-results', style: 'margin-top:12px' }));
}

function getFiltersRow() {
  const f = get.f;
  const pick = (key, all, options, title) => h('select', { title, onchange: (e) => setGetFilter(key, e.target.value) },
    h('option', { value: '' }, all),
    options.map(([v, label]) => h('option', { value: v, selected: v === f[key] }, label)));
  const tick = (key, label, title) => h('label', { class: 'get-tick', title },
    h('input', { type: 'checkbox', checked: f[key], onchange: (e) => setGetFilter(key, e.target.checked) }), label);
  const collections = (get.state.collections || []).map((c) => [c, c]);
  const changed = Object.keys(GET_FILTER_DEFAULTS).some((k) => f[k] !== GET_FILTER_DEFAULTS[k]);
  return h('div', { class: 'get-filters' },
    h('div', { class: 'row', style: 'flex-wrap:wrap;gap:8px' },
      pick('region', 'Any region', GET_REGIONS, 'Where the game was released. World releases show up under every region.'),
      pick('lang', 'Any language', GET_LANGS, "The game's language. Fan translations count. Arcade games with short names (like sf2) have no language and are hidden by this."),
      collections.length > 1 ? pick('collection', 'Any collection', collections, 'The set the file comes from. No-Intro (cartridges) and Redump (discs) are the most reliable.') : null),
    h('div', { class: 'row', style: 'flex-wrap:wrap;gap:4px 16px;margin-top:8px' },
      tick('oneEach', 'One per game', 'Hide duplicates: show only the best version of each game (your region first, then World, USA, Europe, Japan; newest revision; clean dumps from No-Intro or Redump). Each disc of a multi-disc game still shows.'),
      tick('hideBad', 'Hide hacks & bad dumps', 'Hide hacks, bad or over dumps, cracks, trainers and pirate copies.'),
      tick('hidePre', 'Hide betas & demos', 'Hide betas, prototypes, demos, samples, kiosk versions and BIOS files.'),
      changed ? h('button', { class: 'btn small', style: 'margin-left:auto', onclick: () => { Object.assign(get.f, GET_FILTER_DEFAULTS); setGetFilter('region', ''); renderGames(); } }, 'Reset filters') : null));
}

function getResultRow(r) {
  const sys = get.state.systems.find((s) => s.key === r.system);
  const meta = [regionTag(r.name), r.size ? fmtBytes(r.size) : null, r.collection || null, sourceLabel(r.source), r.versions > 1 ? `best of ${r.versions} versions` : null].filter(Boolean).join(' · ');
  return h('div', { class: 'game' },
    h('div', { class: 'sys' }, sys ? sys.short : r.system),
    h('div', { style: 'min-width:0' },
      h('div', { class: 'title', title: r.name }, gameTitle(r.name), discTag(r.name) ? h('span', { class: 'muted' }, ` · ${discTag(r.name)}`) : null),
      h('div', { class: 'meta', title: `${r.name}\n${r.folder || ''}` }, meta)),
    r.have ? h('span', { class: 'badge both', title: 'A file with this name is already in your games folder' }, 'You have it')
      : r.queued ? h('span', { class: 'badge theirs' }, 'Downloading') : h('span', {}),
    h('div', { class: 'actions' },
      h('button', {
        class: 'btn small primary', disabled: r.queued,
        title: `${r.have ? 'Download it again (saved next to yours, not over it)' : `Download into your games folder${sys ? ` (${sys.name})` : ''}`}. A window shows the progress and closes when it's done.`,
        onclick: () => act(() => rc.getBrowse({ source: r.source, id: r.id, get: true })),
      }, 'Get')));
}

function renderGetResults() {
  const box = $('#get-results');
  if (!box) return;
  if (get.error) { mount(box, h('p', { class: 'warn-text' }, get.error)); return; }
  if (!get.q.trim() && !get.system) { mount(box, h('p', { class: 'muted small', style: 'margin:0' }, 'Type part of a game name, or pick a system to browse it.')); return; }
  if (get.searching && !get.rows.length) { mount(box, h('p', { class: 'muted small', style: 'margin:0' }, 'Searching…')); return; }
  if (get.searched && !get.rows.length) {
    const filtered = Object.keys(GET_FILTER_DEFAULTS).some((k) => get.f[k] !== GET_FILTER_DEFAULTS[k] && k !== 'oneEach');
    mount(box, h('p', { class: 'muted small', style: 'margin:0' }, `No games found. Try fewer words, another system${filtered ? ', or fewer filters' : ''}.`));
    return;
  }
  const fresh = get.rows.filter((r) => !r.have && !r.queued);
  const total = fresh.reduce((n, r) => n + (r.size || 0), 0);
  mount(box,
    h('div', { class: 'row', style: 'margin-bottom:8px' },
      h('span', { class: 'muted small', style: 'margin-right:auto' }, `${get.rows.length}${get.more ? '+' : ''} ${get.rows.length === 1 && !get.more ? 'game' : 'games'}`),
      fresh.length > 1 ? h('button', {
        class: 'btn small',
        onclick: () => { if (confirm(`Download ${fresh.length} games (${fmtBytes(total)})?`)) queueGames(fresh); },
      }, `Get all ${fresh.length} shown (${fmtBytes(total)})`) : null),
    h('div', { class: 'games' }, get.rows.map(getResultRow)),
    get.more ? h('button', { class: 'btn', style: 'margin-top:10px', disabled: get.searching, onclick: () => getSearch(true) }, get.searching ? 'Loading…' : 'Show more') : null);
}

const DL_TEXT = { queued: 'Waiting', downloading: 'Downloading', paused: 'Paused', done: 'Done', failed: 'Failed' };
const DL_BADGE = { queued: 'mine', downloading: 'theirs', paused: 'mine', done: 'both', failed: 'different' };

function getDownloadsCard() {
  const list = get.state.downloads;
  if (!list.length) return h('div', { id: 'get-downloads' });
  const order = { downloading: 0, queued: 1, paused: 2, failed: 3, done: 4 };
  const sorted = list.slice().sort((a, b) => order[a.status] - order[b.status] || (b.finishedAt || b.addedAt) - (a.finishedAt || a.addedAt));
  const running = list.some((d) => d.status === 'downloading' || d.status === 'queued');
  const paused = list.some((d) => d.status === 'paused');
  const finished = list.some((d) => d.status === 'done' || d.status === 'failed');
  return h('div', { class: 'card', id: 'get-downloads' },
    h('div', { class: 'row', style: 'margin-bottom:10px' },
      h('h2', { style: 'margin:0;margin-right:auto' }, 'Downloads'),
      h('label', { class: 'muted small', title: 'How many games download at the same time. The sites are free and run on donations, so a few at a time is kinder to them; each one also gets more of your connection.' },
        'At once ',
        h('select', { class: 'vc-select', style: 'width:auto', onchange: (e) => act(() => rc.getSetAtOnce(Number(e.target.value))) },
          [1, 2, 3, 4].map((n) => h('option', { value: n, selected: n === (get.state.downloadsAtOnce || 2) }, String(n))))),
      running ? h('button', { class: 'btn small', onclick: () => act(() => rc.getAction('pauseAll')) }, 'Pause all') : null,
      paused ? h('button', { class: 'btn small', onclick: () => act(() => rc.getAction('resumeAll')) }, 'Resume all') : null,
      finished ? h('button', { class: 'btn small', onclick: () => act(() => rc.getAction('clear')) }, 'Clear finished') : null),
    h('div', { class: 'games' }, sorted.map((d) => {
      const pct = d.size ? Math.min(100, (100 * d.done) / d.size) : 0;
      const sys = get.state.systems.find((s) => s.key === d.system);
      const bits = [d.where];
      if (d.status === 'downloading' || d.status === 'paused') bits.push(d.size ? `${fmtBytes(d.done)} of ${fmtBytes(d.size)}` : fmtBytes(d.done));
      else if (d.size) bits.push(fmtBytes(d.size));
      const buttons = [];
      if (d.status === 'downloading' || d.status === 'queued') buttons.push(h('button', { class: 'btn small', onclick: () => act(() => rc.getAction('pause', d.id)) }, 'Pause'));
      if (d.status === 'paused') buttons.push(h('button', { class: 'btn small', onclick: () => act(() => rc.getAction('resume', d.id)) }, 'Resume'));
      if (d.status === 'failed') buttons.push(h('button', { class: 'btn small primary', onclick: () => act(() => rc.getAction('resume', d.id)) }, 'Retry'));
      if (d.status === 'failed' && /^https:\/\//.test(d.url)) {
        buttons.push(h('button', { class: 'btn small', title: "Open the site's page for this game in a RetroConnect window. What you download there is saved into the same folder, and the window closes when it's done.", onclick: () => act(() => rc.getBrowse({ download: d.id })) }, 'Open in browser'));
      }
      if (d.status === 'done') buttons.push(h('button', { class: 'btn small', onclick: () => act(() => rc.getShow(d.id)) }, 'Show in folder'));
      if (d.status !== 'done') buttons.push(h('button', { class: 'btn small danger', title: 'Stop and delete the partial download', onclick: () => act(() => rc.getAction('cancel', d.id)) }, 'Cancel'));
      return h('div', { class: 'game' },
        h('div', { class: 'sys' }, sys ? sys.short : d.system),
        h('div', { style: 'min-width:0' },
          h('div', { class: 'title', title: d.name }, gameTitle(d.name)),
          h('div', { class: 'meta', title: d.error || d.where }, d.status === 'failed' && d.error ? h('span', { class: 'warn-text' }, d.error) : bits.join(' · ')),
          d.status === 'downloading' || d.status === 'paused'
            ? h('div', { class: 'dl-bar' }, h('div', { class: 'dl-fill', style: `width:${pct.toFixed(1)}%` })) : null),
        h('span', { class: `badge ${DL_BADGE[d.status]}` }, d.status === 'downloading' && d.size ? `${pct.toFixed(0)}%` : DL_TEXT[d.status]),
        h('div', { class: 'actions' }, buttons));
    })));
}

function download1g1r(identifier) {
  get.iaFetching = identifier;
  renderGames();
  act(async () => {
    try {
      return await rc.download1g1rSet(identifier);
    } finally {
      get.iaFetching = null;
      renderGames();
    }
  }, {
    success: (r) => r.added ? `Downloading ${r.added} games (${fmtBytes(r.size)})` : 'All games are already downloading',
  });
}

function get1g1rCard() {
  const sets = get.state.ia1g1r;
  if (!sets || !sets.length) return h('div', { id: 'get-1g1r' });
  return h('div', { class: 'card', id: 'get-1g1r' },
    h('h2', { style: 'margin:0 0 6px' }, '1G1R ROM sets'),
    h('p', { class: 'muted small', style: 'margin-top:0' },
      'Complete "1 Game 1 ROM" sets from Internet Archive — one clean ROM per game, the best version for your region. ',
      'Only download games you own or are allowed to.'),
    h('div', { class: 'games' }, sets.map((s) => {
      const busy = get.iaFetching === s.identifier;
      return h('div', { class: 'game get-source' },
        h('div', { class: 'sys' }, s.short),
        h('div', { style: 'min-width:0' },
          h('div', { class: 'title' }, s.name),
          h('div', { class: 'meta' }, busy ? 'Fetching file list from Internet Archive…' : 'Full 1G1R set from archive.org')),
        h('span', {}),
        h('div', { class: 'actions' },
          h('button', {
            class: 'btn small primary',
            disabled: busy || Boolean(S.busy) || Boolean(S.hosting) || Boolean(S.playing),
            onclick: () => download1g1r(s.identifier),
          }, busy ? 'Fetching…' : 'Download set'),
          h('button', {
            class: 'btn small',
            onclick: () => rc.openUrl(`https://archive.org/details/${encodeURIComponent(s.identifier)}`),
          }, 'Browse')));
    })));
}

/** Live updates (download progress, list status) without disturbing the search box. */
function onGetGames(s) {
  const hadLists = installedSources().map((x) => x.id).join();
  get.state = s;
  const activeDls = s.downloads.filter((d) => d.status === 'downloading' || d.status === 'queued').length;
  const getTab = document.querySelector('#games-tabs .tab[data-games="get"]');
  if (getTab) getTab.textContent = activeDls ? `Get games (${activeDls})` : 'Get games';
  // Search results follow the queue ("Downloading" goes away when one fails or is cancelled).
  const pending = new Set(s.downloads.filter((d) => ['queued', 'downloading', 'paused'].includes(d.status)).map((d) => `${d.source}:${d.gameId}`));
  const doneNow = new Set(s.downloads.filter((d) => d.status === 'done').map((d) => `${d.source}:${d.gameId}`));
  let resultsChanged = false;
  for (const r of get.rows) {
    const key = `${r.source}:${r.id}`;
    const queued = pending.has(key);
    const have = r.have || doneNow.has(key);
    if (queued !== r.queued || have !== r.have) { r.queued = queued; r.have = have; resultsChanged = true; }
  }
  if (view !== 'games' || gamesTab !== 'get') return;
  if (installedSources().map((x) => x.id).join() !== hadLists) { renderGames(); return; }
  for (const [id, make] of [['get-downloads', getDownloadsCard], ['get-1g1r', get1g1rCard], ['get-lists', getListsCard]]) {
    const old = document.getElementById(id);
    if (old) old.replaceWith(make());
  }
  if (resultsChanged) renderGetResults();
}

// ----- data loading ----------------------------------------------------------

async function loadLibrary(refreshBuddy = false) {
  lib = await rc.library({ refreshBuddy });
  if (S) renderBanner(); // e.g. a suggestion banner changes from "Get it" to "Host it"
  if (view === 'games') renderGames();
  if (view === 'patcher') renderPatcher();
  renderDrawer();
}

let lastBuddyKey = '';
async function boot() {
  document.querySelectorAll('.nav-item').forEach((b) => b.addEventListener('click', () => {
    view = b.dataset.view;
    if (view !== 'settings') { draft = null; applyTheme(S.config.theme); } // drop an unsaved theme preview
    render();
  }));
  $('#buddy-card').addEventListener('click', () => { view = 'settings'; settingsTab = 'connect'; render(); });
  setupVideoPlayer();
  $('#activity-toggle').addEventListener('click', () => { const l = $('#log'); l.hidden = !l.hidden; });

  rc.onState((s) => {
    const prev = S;
    S = s;
    document.body.classList.toggle('no-fx', s.config.retroEffects === false);
    applyTheme(s.config.theme);
    // Reload the merged game list when the buddy comes online / goes away.
    const key = `${s.buddy.status}:${s.buddy.romCount || 0}:${s.config.romsDir}`;
    if (key !== lastBuddyKey) { lastBuddyKey = key; loadLibrary().catch(() => {}); }
    // Something changed settings behind an open form (Install RetroArch, picking a Tailscale buddy):
    // carry it into the drafts so saving them doesn't undo it.
    for (const key of ['retroarchCommand', 'peerAddress', 'connectionMode']) {
      if (prev && JSON.stringify(prev.config[key]) !== JSON.stringify(s.config[key])) {
        const v = JSON.parse(JSON.stringify(s.config[key]));
        if (draft) draft[key] = v;
        if (wiz.data) wiz.data[key] = v;
        if (key === 'retroarchCommand') { raInfo = null; }
      }
    }
    // Don't rebuild a form while someone is typing in it.
    const typing = document.activeElement && document.activeElement.matches('input[type=text], input[type=search], input[type=number], textarea, select')
      && document.activeElement.closest('.main, #wizard');
    if (typing) {
      // Keep channel controls current without disturbing the focused input.
      if (view === 'settings' && draft) $('#update-actions')?.replaceWith(updateActions(draft));
      renderBuddyCard();
      renderBanner();
      return;
    }
    render();
  });
  rc.onLog(addLog);
  rc.onProgress(showProgress);
  rc.onInvite((s) => toast(`${s.host_nickname} is hosting ${gameTitle(s.rom.path)}. Click Join!`));
  rc.onThumbs(() => loadLibrary().catch(() => {}));
  rc.onGetGames(onGetGames);
  rc.onSuggestion((sug) => toast(`${sug.from} wants to play ${gameTitle(sug.rom.path)}`));
  rc.onFiles((info) => toast(`${info.from} wants to send you ${info.count === 1 ? info.names[0] : `${info.count} files`}. See the Files page.`));
  // Always keep an eye on connected controllers (cheap), so Host/Join use the right setup.
  window.addEventListener('gamepadconnected', refreshPads);
  window.addEventListener('gamepaddisconnected', refreshPads);
  setInterval(refreshPads, 1000);

  S = await rc.state();
  render();
  if (S.server.error) addLog({ message: S.server.error, level: 'error', at: Date.now() });
  rc.getState().then(onGetGames).catch(() => {}); // downloads carried over from last time show in the nav
  await loadLibrary().catch((err) => toast(err.message, 'error'));

  checkForUpdatesOnStartup();
  setTimeout(() => loadPortsData(), 2000);

  // --- Media tab switching ---
  document.querySelectorAll('#media-tabs .tab').forEach((t) => t.addEventListener('click', () => {
    mediaTab = t.dataset.media;
    renderMedia();
  }));

  // --- Settings tab switching ---
  document.addEventListener('click', (e) => {
    const t = e.target.closest('#settings-tabs .tab');
    if (!t) return;
    settingsTab = t.dataset.settings;
    renderSettings();
  });

  // --- Streaming wiring ---
  rc.onVylaStatus((s) => { vylaState = s; });
  rc.vylaStatus().then((s) => { vylaState = s; }).catch(() => {});
  $('#vyla-search-btn').addEventListener('click', vylaDoSearch);
  $('#vyla-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') vylaDoSearch(); });
}

// ===== Startup Update Check ==================================================

async function checkForUpdatesOnStartup() {
  const updates = [];
  try {
    if (S.updateFeed) {
      await rc.checkForUpdates();
      S = await rc.state();
      if (S.update && S.update.available) updates.push({ type: 'app', release: S.update, label: `RetroConnect ${S.update.latest}`, notes: S.update.notes || '', current: S.update.current });
    }
  } catch {}
  try {
    await rc.retroarchLatest();
    S = await rc.state();
    if (S.retroarch.updateAvailable) updates.push({ type: 'retroarch', label: `RetroArch ${S.retroarch.latest.version}`, notes: '', current: S.retroarch.version || 'not installed' });
  } catch {}
  try {
    const info = await rc.raSetupInfo();
    const installed = new Set(info.systems.filter(x => x.installed).map(x => x.core));
    const mapped = new Set(Object.values(S.config.coreMap || {}));
    const missing = [...mapped].filter(c => c && !installed.has(c));
    if (missing.length) updates.push({ type: 'cores', label: `${missing.length} missing core${missing.length > 1 ? 's' : ''}`, notes: missing.slice(0, 5).join(', ') + (missing.length > 5 ? '…' : ''), current: `${installed.size} installed` });
  } catch {}
  if (updates.length) showUpdatePopup(updates);
}

function showUpdatePopup(updates) {
  const existing = document.getElementById('startup-update-popup');
  if (existing) existing.remove();
  const backdrop = h('div', { id: 'startup-update-popup', class: 'update-popup-backdrop', onclick: (e) => { if (e.target === backdrop) backdrop.remove(); } },
    h('div', { class: 'update-popup' },
      h('div', { class: 'update-popup-head' },
        h('h2', {}, 'Updates Available'),
        h('button', { class: 'btn small', onclick: () => backdrop.remove() }, 'Later')),
      h('div', { class: 'update-popup-body' },
        ...updates.map(u => h('div', { class: 'update-popup-item' },
          h('div', { class: 'update-popup-icon' }, u.type === 'app' ? '\u2b06' : u.type === 'retroarch' ? '\ud83c\udfae' : '\ud83e\udde9'),
          h('div', { class: 'grow' },
            h('div', { class: 'update-popup-title' }, u.label),
            h('div', { class: 'muted small' }, u.type === 'app' ? `You have ${u.current}` : u.type === 'retroarch' ? `You have ${u.current}` : u.current),
            u.notes ? h('div', { class: 'muted small', style: 'margin-top:2px' }, u.notes) : null),
          u.type === 'app' ? updateButton(u.release || S.update, 'btn primary small', () => backdrop.remove()) :
          u.type === 'retroarch' ? h('button', { class: 'btn primary small', onclick: () => {
            backdrop.remove();
            act(() => rc.installRetroArch(), { success: 'RetroArch updated' });
          } }, 'Update') :
          h('button', { class: 'btn primary small', onclick: () => {
            backdrop.remove();
            act(() => rc.updateCores(), { success: (r) => {
              const parts = [];
              if (r.updated.length) parts.push(`Updated ${r.updated.length} cores`);
              if (r.installed && r.installed.length) parts.push(`Installed ${r.installed.length} new core(s)`);
              return parts.length ? parts.join('. ') : 'All cores up to date';
            } });
          } }, 'Install'))))));
  document.body.appendChild(backdrop);
}

// ===== Ports (Game Library) ==================================================

let portsData = null;
let portsSection = 0;
let portsPage = 0;
let portsGallery = true;
let portsQuery = '';
let portsFilters = { kind: '', source: '', system: '', multi: 0 };
let portsArtOnly = false;
let portsSelected = [];
let portsLabels = ['Game Ports', 'Browser Games', 'Recompiled Games'];
let portsSections = ['All Games', ...portsLabels];
let portsTabs = [];
let portsFreshRows = [];
let portsShown = [];
let portsDialogGame = null;

let portsLoading = false;
let portsLoadProgress = 0;

async function loadPortsData() {
  if (portsData || portsLoading) return;
  portsLoading = true;
  portsLoadProgress = 10;
  if (view === 'ports') renderPortsLoading();
  try {
    portsLoadProgress = 30;
    if (view === 'ports') renderPortsLoading();
    const result = await rc.loadPorts();
    portsData = { S: result.S, art: result.art, recent: result.recent, report: result.report };
    portsTabs = result.tabs;
    portsLoadProgress = 100;
    portsLoading = false;
    if (view === 'ports') renderPorts();
  } catch (e) {
    console.error('Failed to load ports data:', e);
    portsLoading = false;
  }
}

function renderPortsLoading() {
  const root = $('#view-ports');
  mount(root,
    h('div', { class: 'view-head' }, h('h1', {}, 'Ports')),
    h('div', { class: 'ports-loading' },
      h('p', {}, 'Loading game library...'),
      h('div', { class: 'ports-progress-track' },
        h('div', { class: 'ports-progress-bar', style: `width:${portsLoadProgress}%` })),
      h('span', { class: 'muted small' }, `${portsLoadProgress}%`)));
}

function portsChangeSection(i) {
  portsSection = i;
  portsPage = 0;
  const sources = new Set(), systems = new Set(), kinds = new Set();
  portsSelected = portsTabs[i].map(a => {
    const v = a.v.filter(x => !i || x[7].includes(i - 1));
    for (const x of v) { x[5].forEach(k => sources.add(k)); x[2].forEach(k => systems.add(k)); kinds.add(x[4]); }
    return { ...a, v };
  });
  const lookup = new Map(portsSelected.map(a => [a.t, [a.t, a.v]]));
  portsFreshRows = (portsData.recent[i] || []).map(([t]) => lookup.get(t)).filter(Boolean);
  portsFilters = { kind: '', source: '', system: '', multi: 0 };
  renderPorts();
}

function portsFilteredRows() {
  const q = portsQuery.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const { kind, source, system, multi } = portsFilters;
  const rows = [];
  let links = 0;
  for (const a of portsSelected) {
    if (portsArtOnly && !portsData.art[a.t]) continue;
    if (q && !a.q.includes(q)) continue;
    let v = a.v.filter(x =>
      (source === '' || x[5].includes(+source)) &&
      (!system || x[2].includes(system)) &&
      (!kind || kind === x[4])
    );
    if (!v.length) continue;
    if (multi === 1 && new Set(v.flatMap(x => x[5])).size < 2) continue;
    if (multi === 2 && v.length < 2) continue;
    rows.push([a.t, v]);
    links += v.length;
  }
  return { rows, links };
}

function portsHue(t) { return [...t].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7); }

function portsEsc(s) {
  const d = document.createElement('span');
  d.textContent = s;
  return d.innerHTML;
}

function portsBadges(v) {
  return [...new Set(v.flatMap(x => x[7]))].sort().map(i =>
    h('span', { class: `ports-label ports-c${i}` }, portsLabels[i])
  );
}

function portsOpenGame(title, variants) {
  portsDialogGame = { title, variants };
  renderPorts();
}

function renderPorts() {
  const root = $('#view-ports');
  if (!portsData) {
    renderPortsLoading();
    loadPortsData().then(() => { if (view === 'ports') renderPorts(); });
    return;
  }

  if (!portsSelected.length) portsChangeSection(0);

  const { rows, links } = portsFilteredRows();
  const maxPage = Math.max(1, Math.ceil(rows.length / 50));
  portsShown = rows.slice(50 * portsPage, 50 * portsPage + 50);

  const sources = new Set(), systems = new Set(), kinds = new Set();
  for (const a of portsSelected) {
    for (const x of a.v) { x[5].forEach(k => sources.add(k)); x[2].forEach(k => systems.add(k)); kinds.add(x[4]); }
  }

  const sourceOpts = [...sources].map(j => [j, portsData.S[j]]).sort((a, b) => a[1].localeCompare(b[1]));
  const systemOpts = [...systems].sort();
  const kindOpts = [...kinds].sort();

  mount(root,
    h('div', { class: 'view-head' },
      h('h1', {}, 'Ports'),
      h('button', { class: 'btn small', title: 'Refresh game list', onclick: () => {
        rc.clearPortsCache().catch(() => {});
        portsData = null; portsTabs = []; portsSelected = []; portsPage = 0; portsLoading = false;
        renderPorts();
      } }, '\u21bb Refresh'),
      h('div', { class: 'view-actions' },
        h('div', { class: 'tab-bar' },
          ...portsSections.map((s, j) =>
            h('button', {
              class: `tab ${j === portsSection ? 'active' : ''}`,
              onclick: () => portsChangeSection(j),
            }, s, h('small', { class: 'ports-tab-count' }, ` ${portsTabs[j].length.toLocaleString()}`))
          )))),

    portsFreshRows.length ? h('div', { class: 'ports-fresh' },
      h('h2', {}, 'Just Added'),
      h('div', { class: 'ports-rail' },
        ...portsFreshRows.slice(0, 20).map(([t, v]) => portsTileEl(t, v, true)))
    ) : null,

    h('nav', { class: 'ports-nav' },
      h('input', {
        type: 'search', class: 'input', placeholder: 'Search games, systems or projects',
        value: portsQuery,
        oninput: (e) => { portsQuery = e.target.value; portsPage = 0; renderPorts(); },
      }),
      h('select', {
        class: 'ports-select',
        onchange: (e) => { portsFilters.kind = e.target.value; portsPage = 0; renderPorts(); },
      }, h('option', { value: '' }, portsSection === 3 ? 'All statuses' : 'All types'),
        ...kindOpts.map(k => h('option', { value: k, selected: portsFilters.kind === k }, k))),
      h('select', {
        class: 'ports-select',
        onchange: (e) => { portsFilters.source = e.target.value; portsPage = 0; renderPorts(); },
      }, h('option', { value: '' }, 'All sources'),
        ...sourceOpts.map(([j, name]) => h('option', { value: j, selected: portsFilters.source === String(j) }, name))),
      h('select', {
        class: 'ports-select',
        onchange: (e) => { portsFilters.system = e.target.value; portsPage = 0; renderPorts(); },
      }, h('option', { value: '' }, 'All systems'),
        ...systemOpts.map(s => h('option', { value: s, selected: portsFilters.system === s }, s))),
      h('select', {
        class: 'ports-select',
        onchange: (e) => { portsFilters.multi = +e.target.value; portsPage = 0; renderPorts(); },
      }, h('option', { value: 0 }, 'All games'),
        h('option', { value: 1, selected: portsFilters.multi === 1 }, 'Multiple sources'),
        h('option', { value: 2, selected: portsFilters.multi === 2 }, 'Multiple links')),
      h('button', { class: 'btn small', onclick: () => { portsQuery = ''; portsFilters = { kind: '', source: '', system: '', multi: 0 }; portsArtOnly = false; portsPage = 0; renderPorts(); } }, 'Reset'),
    ),

    h('div', { class: 'ports-bar' },
      h('div', {},
        h('button', { class: `ports-view-btn ${portsGallery ? 'active' : ''}`, onclick: () => { portsGallery = true; renderPorts(); } }, 'Gallery'),
        ' ',
        h('button', { class: `ports-view-btn ${!portsGallery ? 'active' : ''}`, onclick: () => { portsGallery = false; renderPorts(); } }, 'List')),
      h('label', { class: 'ports-art-toggle' },
        h('input', { type: 'checkbox', checked: portsArtOnly, onchange: (e) => { portsArtOnly = e.target.checked; portsPage = 0; renderPorts(); } }),
        ' With artwork')),

    h('div', { class: 'ports-stats' },
      h('b', {}, rows.length.toLocaleString() + ' title' + (rows.length === 1 ? '' : 's')),
      ' ',
      h('span', { class: 'muted' }, links.toLocaleString() + ' link' + (links === 1 ? '' : 's'))),

    portsGallery
      ? h('div', { class: 'ports-tiles' }, ...portsShown.map(([t, v]) => portsTileEl(t, v, false)))
      : h('div', { class: 'ports-list' }, ...portsShown.map(([t, v]) => portsListEl(t, v))),

    h('div', { class: 'ports-footer' },
      h('button', { class: 'btn small', disabled: !portsPage, onclick: () => { portsPage--; renderPorts(); document.getElementById('view-ports').scrollIntoView(); } }, '← Previous'),
      h('span', { class: 'muted' }, `${portsPage + 1} / ${maxPage}`),
      h('button', { class: 'btn small', disabled: portsPage + 1 >= maxPage, onclick: () => { portsPage++; renderPorts(); document.getElementById('view-ports').scrollIntoView(); } }, 'Next →')),

    portsDialogGame ? portsDialogEl() : null,
  );
}

function portsTileEl(t, v, isRail) {
  const hue = portsHue(t);
  const artUrl = portsData.art[t];
  const sysList = [...new Set(v.flatMap(x => x[2]))].filter(x => x !== 'Unspecified').slice(0, 2).join(' · ') || portsData.S[v[0][5][0]];
  const btn = h('button', {
    class: `ports-tile${isRail ? ' ports-rail-tile' : ''}`,
    onclick: () => portsOpenGame(t, v),
  });
  const cover = h('span', { class: 'ports-cover', style: `--h:${hue}` });
  cover.innerHTML = '<svg viewBox="0 0 150 200" xmlns="http://www.w3.org/2000/svg"><circle cx="75" cy="124" r="42" fill="hsl(' + ((hue + 115) % 360) + ' 86% 70%)"/><path d="M0 143L35 107L53 131L70 118L99 149L122 120L150 144V200H0" fill="#101125"/></svg>';
  cover.append(h('b', {}, t.slice(0, 46)));
  if (artUrl) {
    const img = h('img', { alt: '', referrerpolicy: 'no-referrer', loading: 'lazy', src: artUrl });
    img.addEventListener('error', () => img.remove());
    cover.append(img);
  }
  if (v.length > 1) cover.append(h('i', { class: 'ports-link-count' }, v.length + ' links'));
  btn.append(cover, h('strong', {}, t), h('div', {}, ...portsBadges(v)), h('em', { class: 'muted small' }, sysList));
  return btn;
}

function portsListEl(t, v) {
  return h('details', { class: 'ports-detail' },
    h('summary', {},
      h('span', { class: 'ports-link-badge' }, v.length + ' link' + (v.length === 1 ? '' : 's')),
      t,
      h('div', {}, ...portsBadges(v))),
    ...v.map(x => portsArticleEl(x)));
}

function portsArticleEl(x) {
  const [name, url, platforms, note, status, sourceIds, releaseUrl, cats] = x;
  const isPlay = cats.includes(1) && !cats.includes(2);
  const label = isPlay ? (url.includes('ported2browser.com/') ? 'Port page' : 'Play') : 'Project';
  return h('article', { class: 'ports-article' },
    h('div', { class: 'ports-article-info' },
      h('div', {}, ...portsBadges([x])),
      h('b', {}, name),
      h('span', { class: 'muted small' }, platforms.join(' · ') + ' · ' + status),
      note ? h('small', { class: 'muted' }, note) : null,
      h('small', { class: 'muted' }, sourceIds.map(i => portsData.S[i]).join(' · '))),
    h('div', { class: 'ports-article-links' },
      h('a', { href: url, class: 'btn small ports-link-btn', onclick: (e) => { e.preventDefault(); rc.openUrl(url); } }, label + ' ↗'),
      releaseUrl ? h('a', { href: releaseUrl, class: 'btn small ports-link-btn', onclick: (e) => { e.preventDefault(); rc.openUrl(releaseUrl); } }, 'Release ↗') : null));
}

function portsDialogEl() {
  const { title, variants } = portsDialogGame;
  return h('div', { class: 'ports-dialog-backdrop', onclick: (e) => { if (e.target === e.currentTarget) { portsDialogGame = null; renderPorts(); } } },
    h('div', { class: 'ports-dialog' },
      h('div', { class: 'ports-dialog-head' },
        h('h2', {}, title),
        h('button', { class: 'btn small', onclick: () => { portsDialogGame = null; renderPorts(); } }, '✕')),
      h('div', { class: 'ports-dialog-body' },
        ...variants.map(x => portsArticleEl(x)))));
}

// ===== Streaming (Vyla) ======================================================

let vylaState = { installed: false, running: false, hasTmdb: false };
let vylaTrending = null;
let vylaSearchResults = null;
let vylaLoading = false;
let vylaDetail = null;

function vylaDoSearch() {
  const q = ($('#vyla-search').value || '').trim();
  if (!q) { vylaSearchResults = null; renderVyla(); return; }
  vylaLoading = true; renderVyla();
  rc.vylaSearch(q).then((r) => {
    vylaSearchResults = r.results;
    vylaLoading = false;
    renderVyla();
  }).catch((e) => { vylaLoading = false; toast(e.message, 'error'); renderVyla(); });
}

function renderVyla() {
  const grid = $('#vyla-grid');
  if (!grid) return;

  if (vylaDetail) { renderVylaDetail(grid); return; }

  if (vylaLoading) { mount(grid, h('div', { class: 'vyla-loading' }, 'Loading...')); return; }

  if (vylaSearchResults) {
    mount(grid,
      h('div', { class: 'row', style: 'justify-content:space-between;align-items:center' },
        h('h3', { class: 'vyla-row-title' }, 'Search results'),
        h('button', { class: 'btn small', onclick: () => { vylaSearchResults = null; $('#vyla-search').value = ''; renderVyla(); } }, 'Clear')),
      vylaSearchResults.length
        ? h('div', { class: 'vyla-posters' }, ...vylaSearchResults.map(vylaCard))
        : h('p', { class: 'muted' }, 'No results.'));
    return;
  }

  if (!vylaTrending) {
    vylaLoading = true;
    mount(grid, h('div', { class: 'vyla-loading' }, 'Loading trending...'));
    rc.vylaTrending().then((t) => {
      vylaTrending = t;
      vylaLoading = false;
      renderVyla();
    }).catch((e) => {
      vylaLoading = false;
      mount(grid, h('p', { class: 'muted' }, e.message || 'Could not load trending.'));
    });
    return;
  }

  mount(grid,
    h('h3', { class: 'vyla-row-title' }, 'Trending Movies'),
    h('div', { class: 'vyla-posters' }, ...vylaTrending.movies.map(vylaCard)),
    h('h3', { class: 'vyla-row-title' }, 'Trending TV Shows'),
    h('div', { class: 'vyla-posters' }, ...vylaTrending.tv.map(vylaCard)));
}

function vylaCard(item) {
  return h('div', { class: 'vyla-card', onclick: () => openVylaDetail(item) },
    item.poster
      ? h('img', { src: item.poster, alt: item.title, loading: 'lazy' })
      : h('div', { style: 'width:100%;aspect-ratio:2/3;background:var(--panel-2);display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--muted)' }, 'No poster'),
    h('div', { class: 'vc-info' },
      h('div', { class: 'vc-title' }, item.title),
      h('div', { class: 'vc-sub' }, [item.year, item.rating ? `★ ${item.rating}` : ''].filter(Boolean).join(' · '))));
}

function openVylaDetail(item) {
  vylaDetail = { id: item.id, type: item.type, data: null, episodes: null, season: 1, loadingStreams: false };
  renderVyla();
  rc.vylaDetails(item.id, item.type).then((d) => {
    vylaDetail.data = d;
    renderVyla();
  }).catch((e) => toast(e.message, 'error'));
}

function closeVylaDetail() {
  vylaDetail = null;
  renderVyla();
}

function renderVylaDetail(grid) {
  const d = vylaDetail;
  if (!d.data) { mount(grid, h('div', { class: 'vyla-loading' }, 'Loading details...')); return; }
  const info = d.data;
  const isTV = d.type === 'tv';

  const actions = [];
  if (!isTV) {
    actions.push(h('button', { class: 'btn primary', disabled: d.loadingStreams, onclick: () => vylaShowPicker(d.id, info.title) }, d.loadingStreams ? 'Finding streams...' : 'Play / Download'));
  }
  if (!isTV && S.buddy && S.buddy.status === 'online') {
    actions.push(h('button', { class: 'btn cyan', disabled: d.loadingStreams, onclick: () => vylaShowPicker(d.id, info.title, null, null, 'watch') }, 'Watch together'));
  }

  const nodes = [
    h('div', { class: 'vyla-detail' },
      h('button', { class: 'btn small', onclick: closeVylaDetail, style: 'margin-bottom:12px' }, '← Back'),
      h('div', { class: 'vd-top' },
        h('div', { class: 'vd-poster' }, info.poster ? h('img', { src: info.poster }) : null),
        h('div', { class: 'vd-meta' },
          h('h2', {}, info.title),
          h('div', { class: 'vd-tags' }, [info.year, info.genres.join(', '), info.runtime ? `${info.runtime} min` : ''].filter(Boolean).join(' · ')),
          info.overview ? h('div', { class: 'vd-overview' }, info.overview) : null,
          h('div', { class: 'vd-actions' }, ...actions)))),
  ];

  if (isTV && info.seasons && info.seasons.length) {
    const seasonSelect = h('select', { class: 'input', onchange: (e) => { loadVylaEpisodes(d.id, Number(e.target.value)); renderVyla(); } },
      ...info.seasons.map((s) => h('option', { value: s.number, selected: s.number === d.season }, `Season ${s.number} (${s.episodes} ep)`)));
    nodes.push(h('div', { class: 'vyla-seasons', style: 'padding:0 16px' }, seasonSelect));

    if (d.episodes) {
      const epNodes = d.episodes.map((ep) =>
        h('div', { class: 'vyla-ep', onclick: () => vylaShowPicker(d.id, `${info.title} S${d.season}E${ep.number}`, d.season, ep.number) },
          h('span', { class: 'ep-num' }, String(ep.number)),
          ep.still ? h('img', { src: ep.still, loading: 'lazy' }) : null,
          h('span', { class: 'ep-name' }, ep.name),
          S.buddy && S.buddy.status === 'online'
            ? h('button', { class: 'btn small cyan', onclick: (e) => { e.stopPropagation(); vylaShowPicker(d.id, `${info.title} S${d.season}E${ep.number}`, d.season, ep.number, 'watch'); } }, '👥')
            : null));
      nodes.push(h('div', { class: 'vyla-episodes', style: 'padding:0 16px 16px' }, ...epNodes));
    } else {
      nodes.push(h('div', { class: 'vyla-loading' }, 'Loading episodes...'));
      loadVylaEpisodes(d.id, d.season);
    }
  }

  mount(grid, ...nodes);
}

function loadVylaEpisodes(tmdbId, season) {
  if (!vylaDetail) return;
  vylaDetail.season = season;
  vylaDetail.episodes = null;
  rc.vylaEpisodes(tmdbId, season).then((eps) => {
    if (vylaDetail && vylaDetail.id === tmdbId) { vylaDetail.episodes = eps; renderVyla(); }
  }).catch((e) => toast(e.message, 'error'));
}

let _pickerCleanup = null;

function vylaShowPicker(tmdbId, title, season, episode, mode) {
  if (vylaDetail) { vylaDetail.loadingStreams = true; renderVyla(); }
  openSourcePicker(tmdbId, title, season, episode, mode || 'play');
}

function sourcePickerTag(quality) {
  if (!quality || quality === 'Auto') return null;
  const cls = /2160|4k/i.test(quality) ? 'sp-tag gold' : /1080/i.test(quality) ? 'sp-tag blue' : 'sp-tag';
  return h('span', { class: cls }, quality);
}

function streamBuiltinCompat(s) {
  const t = (s.type || '').toLowerCase();
  if (t === 'hls' || t === 'dash') return false;
  const lbl = (s.label || '') + ' ' + (s.quality || '');
  if (/x265|h\.?265|hevc/i.test(lbl)) return false;
  if (/\.mkv(\?|$)/i.test(s.url || '')) return false;
  return true;
}

function makeSourceRow(s, title, mode, closeFn) {
  const tags = [];
  if (s.quality) tags.push(s.quality);
  const typeLbl = (s.type || '').toUpperCase();
  if (typeLbl && typeLbl !== 'DIRECT') tags.push(typeLbl);

  const compat = streamBuiltinCompat(s);

  const buttons = [];
  if (mode === 'watch') {
    buttons.push(h('button', { class: 'btn cyan small', onclick: () => { closeFn(); vylaWatchSource(s, title); } }, 'Watch'));
  } else {
    buttons.push(h('button', { class: 'btn primary small', onclick: () => { closeFn(); vylaPlaySource(s, title); } }, 'Play'));
  }
  if (s.type !== 'hls' && s.type !== 'dash') {
    buttons.push(h('button', { class: 'btn small', onclick: () => { closeFn(); vylaDownloadSource(s); } }, 'Download'));
  }

  return h('div', { class: 'sp-row' },
    h('div', { class: 'sp-info' },
      h('div', { class: 'sp-label' }, s.label || s.provider || 'Source'),
      h('div', { class: 'sp-tags' },
        ...tags.map((t) => sourcePickerTag(t) || h('span', { class: 'sp-tag' }, t)),
        h('span', { class: compat ? 'sp-tag compat' : 'sp-tag incompat' }, compat ? 'Built-in OK' : 'mpv only'))),
    h('div', { class: 'sp-actions' }, ...buttons));
}

function openSourcePicker(tmdbId, title, season, episode, mode) {
  if (_pickerCleanup) { _pickerCleanup(); _pickerCleanup = null; }

  const overlay = document.createElement('div');
  overlay.className = 'sp-overlay';

  const list = h('div', { class: 'sp-list' });
  const countEl = h('span', { class: 'muted' }, 'Searching...');
  const spinner = h('div', { class: 'sp-searching' }, 'Scanning sources...');
  list.append(spinner);
  let count = 0;

  const close = () => {
    if (_pickerCleanup) { _pickerCleanup(); _pickerCleanup = null; }
    overlay.remove();
    if (vylaDetail) { vylaDetail.loadingStreams = false; renderVyla(); }
  };

  overlay.append(
    h('div', { class: 'sp-modal' },
      h('div', { class: 'sp-header' },
        h('h3', {}, 'Sources'),
        countEl,
        h('button', { class: 'btn small', onclick: close, style: 'margin-left:auto' }, 'Close')),
      list));
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);

  const offStream = rc.onVylaStream((s) => {
    count++;
    countEl.textContent = `${count} found`;
    list.insertBefore(makeSourceRow(s, title, mode, close), spinner);
  });

  const offDone = rc.onVylaStreamsDone(() => {
    spinner.textContent = count ? '' : 'No streams found.';
    if (!count) spinner.className = 'sp-empty';
    cleanup();
  });

  function cleanup() { offStream(); offDone(); _pickerCleanup = null; }
  _pickerCleanup = () => { cleanup(); };

  rc.vylaStreams(tmdbId, season || null, episode || null).catch(() => {});
}

async function vylaPlaySource(source, title) {
  try {
    const streamId = await rc.streamRegister(source.url, title, source.headers || {});
    toast(`Playing from ${source.label || 'source'}...`);
    view = 'media'; mediaTab = 'videos';
    render();
    openVideo('stream', streamId, title);
  } catch (e) { toast(e.message, 'error'); }
}

function vylaDownloadSource(source) {
  if (source.url) {
    rc.openUrl(source.url);
    toast(`Download started from ${source.label || 'source'}.`);
  } else {
    toast('No download link found.', 'error');
  }
}

async function vylaWatchSource(source, title) {
  try {
    const streamId = await rc.streamRegister(source.url, title, source.headers || {});
    await rc.streamWatchStart(streamId, title);
    view = 'media'; mediaTab = 'videos';
    render();
    openVideo('stream', streamId, title, { autoplay: false });
    await rc.watchUpdate({ playing: false, position: 0, action: true });
    toast(`Invited ${buddyName()} to stream ${title}. Press play once they've joined.`);
  } catch (e) { toast(e.message, 'error'); }
}

boot();

/* The Companion's window, in tabs so nothing needs a long scroll: Home (account, status, the
 * latest events), Sharing (what the app sends), Updates, Settings (the game folder, how it
 * starts) and Activity. Everything goes through window.companion (preload.js). */
const $ = id => document.getElementById(id);
const esc = s =>
  String(s ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
let settings = null;
let code = null;
let updates = { app: null, addon: null, pathfinder: null };
let news = []; // What's new since the app last showed it (CHANGELOG.md, src/core/changelog.js)
const events = []; // {at, text, kind}, newest last: Home's readout draws them

/** Over the whole window, and nothing under it can be used: a new version of the app, which
 * only goes away by updating (Update now: it installs and opens again), and after an update,
 * what is new (Continue). The update comes first. */
class Gate {
  static shown = null;

  // A changelog line: escaped, with **bold** and `code`.
  static line(text) {
    return esc(text)
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/`(.+?)`/g, '<code>$1</code>');
  }

  static open(kind, html) {
    const gate = $('gate');
    if (Gate.shown !== kind) gate.innerHTML = html;
    gate.hidden = false;
    for (const el of document.querySelectorAll('body > header, body > nav, body > main')) el.inert = true;
    if (Gate.shown !== kind) gate.querySelector('button')?.focus();
    Gate.shown = kind;
  }

  static close() {
    $('gate').hidden = true;
    for (const el of document.querySelectorAll('body > header, body > nav, body > main')) el.inert = false;
    Gate.shown = null;
  }

  static render() {
    const app = updates.app;
    if (app?.update) {
      Gate.open(
        'update',
        `<div class="gate-card revision" role="alertdialog" aria-modal="true" aria-labelledby="gateTitle">
 <div class="revision-mark" aria-hidden="true"><img src="emblem.png" alt="" /></div>
 <p class="label">Revision ${esc(app.current)} → ${esc(app.latest)}</p>
 <h2 id="gateTitle">A new version is ready</h2>
 <p>Update to go on using the app: it downloads the new version, closes, installs it and opens again.</p>
 <div class="row"><button id="gateUpdate">Update now</button></div><p class="muted" id="gateMsg" role="status"></p></div>`
      );
      $('gateUpdate').onclick = async e => {
        e.target.disabled = true;
        $('gateMsg').textContent = 'Downloading the new version…';
        $('gate').querySelector('.revision')?.classList.add('busy');
        const r = await window.companion.updateApp();
        if (r?.error) {
          $('gate').querySelector('.revision')?.classList.remove('busy');
          // Still the old version: try again, or the installer from the site by hand.
          $('gateMsg').innerHTML =
            `${esc(r.error)} Try again, or <a href="#" id="gateSite">download it from the site</a>.`;
          $('gateSite').onclick = ev => (ev.preventDefault(), window.companion.open('companion.html'));
          e.target.disabled = false;
        }
      };
      return;
    }
    if (news.length) {
      Gate.open(
        'news',
        `<div class="gate-card" role="dialog" aria-modal="true" aria-labelledby="gateTitle">
 <p class="label">Revision notes</p>
 <h2 id="gateTitle">What's new</h2>
 ${news.map(e => `<h3>${esc(e.id)}</h3><ul>${e.items.map(i => `<li>${Gate.line(i)}</li>`).join('')}</ul>`).join('')}
 <div class="row"><button id="gateContinue">Continue</button></div></div>`
      );
      $('gateContinue').onclick = async () => {
        news = [];
        await window.companion.changelogSeen();
        Gate.render();
      };
      return;
    }
    if (Gate.shown) Gate.close();
  }
}

// Updates: always shown with the versions, a button to look now, and the addon's automatic
// updates. A newer app or addon is installed when the player presses Update (the addon
// also by itself when autoUpdateAddon is on).
function updatesBox() {
  const u = updates,
    box = $('updates'),
    s = settings || {};
  const app = u.app,
    addon = u.addon,
    checked = Math.max(app?.checkedAt || 0, addon?.checkedAt || 0);
  box.hidden = false;
  const appLine = app?.update
    ? `<p>Companion <b>${esc(app.latest)}</b> is ready (you have ${esc(app.current)}).</p><div class="row"><button id="updApp">Update the app</button></div><p class="muted">It downloads the new version, closes, installs it and opens again.</p>`
    : `<p>Companion <b>${esc(app?.current || $('version').dataset.v || '')}</b>${app ? ' · up to date' : ''}</p>`;
  const where = addon?.folders?.length > 1 ? ` in ${addon.folders.map(esc).join(', ')}` : '';
  const addonLine = !addon
    ? '<p class="muted">GearExport addon: not checked yet (World of Warcraft not found?).</p>'
    : addon.update
      ? `<p>GearExport addon <b>${esc(addon.latest)}</b> is ready${where} (${addon.installed ? 'you have ' + esc(addon.installed) : 'not installed yet'}).</p><div class="row"><button id="updAddon">${addon.installed ? 'Update the addon' : 'Install the addon'}</button></div><p class="muted">Replaces Interface\\AddOns\\GearExport. Type /reload in game afterwards.</p>`
      : `<p>GearExport addon <b>${esc(addon.installed)}</b> · up to date</p>`;
  // ForeverGearLab Pathfinder (a beta): offered, installed only when the player presses Install.
  const fc = u.pathfinder;
  const beta = '<span class="beta">Beta</span>';
  const fcLine = !fc?.latest
    ? ''
    : !fc.installed
      ? `<div class="fc-offer"><p><b>ForeverGearLab Pathfinder</b> ${beta} <span class="muted">${esc(fc.latest)}</span><br><small>Leveling and completion guides for every zone, including Forever\'s new zones, with a waypoint arrow and reminders. Pathfinder is in active development: some guides are incomplete and some steps may be inaccurate.</small></p><div class="row"><button id="instFc">Install the beta</button><button class="secondary" id="aboutFc">What is it?</button></div></div>`
      : fc.update
        ? `<p>ForeverGearLab Pathfinder ${beta} <b>${esc(fc.latest)}</b> is ready (you have ${esc(fc.installed)}).</p><div class="row"><button id="instFc">Update ForeverGearLab Pathfinder</button></div>`
        : `<p>ForeverGearLab Pathfinder ${beta} <b>${esc(fc.installed)}</b> · up to date</p>`;
  $('updatesDot').hidden = !(app?.update || addon?.update || (fc?.installed && fc?.update));
  box.innerHTML = `<h2>Updates</h2>${appLine}${addonLine}${fcLine}
 <label class="toggle"><input type="checkbox" id="autoApp"${s.autoUpdateApp !== false ? ' checked' : ''}><span><b>Update the app automatically</b><br><small>A newer Companion installs itself while the game is closed, and opens again.</small></span></label>
 <label class="toggle"><input type="checkbox" id="autoAddon"${s.autoUpdateAddon !== false ? ' checked' : ''}><span><b>Update the addons automatically</b><br><small>A newer GearExport (and ForeverGearLab Pathfinder, if you have it) is installed as soon as it is found; /reload in game to use it.</small></span></label>
 <div class="row"><button class="secondary" id="checkNow">Check for updates</button><span class="muted">${checked ? 'Checked ' + new Date(checked).toLocaleTimeString() : ''}</span></div>`;
  const run = (id, fn) => {
    const b = $(id);
    if (b)
      b.onclick = async () => {
        b.disabled = true;
        const r = await fn();
        if (r?.error) line({ text: r.error, kind: 'error', at: Date.now() });
        if (r?.addon) updates.addon = r.addon;
        if (r?.pathfinder) updates.pathfinder = r.pathfinder;
        if (r?.app !== undefined) updates.app = r.app;
        b.disabled = false;
        updatesBox();
      };
  };
  run('updApp', () => window.companion.updateApp());
  run('updAddon', () => window.companion.updateAddon());
  run('instFc', () => window.companion.installPathfinder());
  if ($('aboutFc')) $('aboutFc').onclick = () => window.companion.open('pathfinder.html');
  run('checkNow', () => window.companion.checkUpdates());
  $('autoAddon').onchange = async e => {
    settings = await window.companion.set({ autoUpdateAddon: e.target.checked });
  };
  $('autoApp').onchange = async e => {
    settings = await window.companion.set({ autoUpdateApp: e.target.checked });
  };
}

function account() {
  const s = settings;
  if (s.signedIn) {
    $('account').innerHTML =
      `<h2>Account</h2><p>Signed in as <b>${esc(s.account?.name || s.account?.email || '')}</b>${s.account?.name ? ` <span class="muted">(${esc(s.account.email)})</span>` : ''}.</p>
 <div class="row"><button class="secondary" id="logs">My combat logs</button><button class="secondary" id="apps">Connected apps</button><button class="secondary" id="out">Sign out</button></div>`;
    $('logs').onclick = () => window.companion.open('logs.html');
    $('apps').onclick = () => window.companion.open('connect.html');
    $('out').onclick = () => window.companion.signOut();
  } else if (code) {
    $('account').innerHTML =
      `<h2>Sign in</h2><p>Your browser opened forevergearlab.com. Sign in there and allow this code:</p><div class="code">${esc(code.code)}</div>
 <p class="muted">Waiting for you to allow it…</p><div class="row"><button class="secondary" id="again">Open the page again</button><button class="secondary" id="cancel">Cancel</button></div>`;
    $('again').onclick = () => window.companion.open(code.url.replace(/^https?:\/\/[^/]+\//, ''));
    $('cancel').onclick = () => {
      window.companion.cancelSignIn();
      code = null;
      render();
    };
  } else {
    $('account').innerHTML =
      `<h2>Account</h2><p>Sign in with your ForeverGearLab account. The app gets its own key that can only upload, and you can remove it on the site at any time.</p><button id="in">Sign in</button>`;
    $('in').onclick = async () => {
      const r = await window.companion.signIn();
      code = null;
      if (r.error && r.error !== 'cancelled')
        line({ text: 'Sign-in failed: ' + r.error, kind: 'error', at: Date.now() });
      render();
    };
  }
}

function game() {
  const f = settings.folders;
  $('game').innerHTML = `<h2>World of Warcraft</h2>${
    f.root
      ? `<p>${esc(f.root)}</p>${f.flavors.length > 1 ? `<p class="row">Game version <select id="flavor">${f.flavors.map(x => `<option${x === f.flavor ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select></p>` : `<p class="muted">${esc(f.flavor)}</p>`}`
      : '<p class="muted">Not found in the usual places.</p>'
  }<div class="row"><button class="secondary" id="folder">Choose folder…</button></div>
 <p class="muted">The GearExport addon turns on the combat log in dungeons and raids (or type <b>/combatlog</b>): the game writes Logs\\WoWCombatLog*.txt and the app reads it as you play.</p>`;
  $('folder').onclick = async () => {
    settings = await window.companion.chooseFolder();
    render();
  };
  if ($('flavor')) $('flavor').onchange = e => window.companion.set({ flavor: e.target.value });
}

// When the system holds back "Start with my computer" (src/core/loginitem.js), what to do.
function startupNote(st) {
  if (!st?.problem) return '';
  const text = {
    approval:
      'macOS is waiting for your OK: in System Settings → General → Login Items, turn on ForeverGearLab Companion.',
    disabled: 'Windows has it turned off: in Task Manager → Startup apps (or Settings → Apps → Startup), turn it on.',
    failed: 'The system did not take it. Open its startup settings and add ForeverGearLab Companion there.'
  }[st.problem];
  return `<p class="warn">${esc(text)}${st.page ? ' <button type="button" class="link" id="startupSettings">Open those settings</button>' : ''}</p>`;
}

function sharing() {
  const s = { ...settings, raidPublic: settings.raidVisibility !== 'private' };
  const toggle = (key, title, text) =>
    `<label class="toggle"><input type="checkbox" data-key="${key}"${s[key] ? ' checked' : ''}><span><b>${title}</b><br><small>${text}</small></span></label>`;
  $('logsBox').innerHTML = `<h2>Combat logs and raids</h2>
 ${toggle('uploadLogs', 'Upload my combat logs', 'After each fight, a private analysis goes to your account (Logs on the site).')}
 ${toggle('bossesOnly', 'Boss fights only', 'Leave out trash fights.')}
 ${toggle('hideNames', 'Hide player names', 'Players are shown as Player 1, Player 2, … in the uploaded analyses.')}
 ${toggle('uploadRaids', 'Publish raid and dungeon reports', 'When a raid or dungeon ends, the whole night goes to Raids on the site as one report: every pull, every player by name, your guild from the addon, and each fight for the replay. Fights outside raids and dungeons stay private analyses.')}
 ${toggle('raidConsent', 'I am fine with raid reports holding every player’s name, our guild and every event of each fight', 'Nothing is published until you tick this. The other players in your raid are named in the report, so publish nights your raid is fine with sharing. You ticked it? Then no crying about it afterwards. Mmmkay? Delete a report any time on its page.')}
 ${s.uploadRaids && !s.raidConsent ? '<p class="warn">Raid reports are not published until you tick the box above; your fights go up as private analyses meanwhile.</p>' : ''}
 ${s.signedIn && s.account?.scopes && !s.account.scopes.includes('raids') ? '<p class="warn">This app was connected before raid reports: sign out and in again to allow them.</p>' : ''}
 ${toggle('raidPublic', 'Raid reports are public', 'Anyone can find them by guild, player, raid or encounter. Untick to keep them to yourself.')}
 ${toggle('keepRaids', 'Keep raid reports in my account', 'Otherwise a report is deleted after 90 days.')}
`;
  $('sharing').innerHTML = `<h2>What the app shares</h2>
 <h3>Gear</h3>
 ${toggle('syncGear', 'Sync my gear with the optimizer', 'When you log out, each character’s gear, bags and talents go to your account, so the site’s optimizer has them without copy and paste. A plan you send from the optimizer is written into the addon, which shows it at your next login. Only you see them.')}
 ${s.signedIn && s.account?.scopes && !s.account.scopes.includes('sync') ? '<p class="warn">This app was connected before gear sync: sign out and in again to allow it.</p>' : ''}
 <h3>For ForeverGearLab only</h3>
 ${toggle('shareLogs', 'Share my combat logs with ForeverGearLab (on by default)', 'The combat log itself, as the game writes it, in packed parts, and the older logs in your Logs folder (while the game is closed). It improves the site’s own data (spells, damage and NPC abilities as WoW Forever has them): the site keeps only game facts with nobody’s name, never shows the log on the site or to other players, and deletes it once read. It holds what the log holds, including the names of the players around you. Untick to stop.')}
 ${toggle('shareProfiles', 'Match my boss fights to my gear (on by default)', 'GearExport saves your level, gear, stats, talents and buffs at the pull. After logout or /reload the app pairs them with your combat results. Your account keeps up to 100 matches for 30 days. Only group statistics improve the simulator. Requires combat log sharing and gear sync. Untick to stop and discard pending matches.')}
 ${s.shareProfiles && !s.matching ? '<p class="warn">Matching paused. Sign in with gear sync and game data permissions and turn on both sharing options.</p>' : ''}
 <h3>Game data for everyone</h3>
 ${toggle('shareWorld', 'Share world data (optional, on by default)', 'NPCs, mining and herb nodes, vendors and loot the GearExport addon recorded, and the quest and NPC texts in the game’s cache (Cache\\WDB), for everyone in the site’s database. Only game data: no chat, no other players, no account names. Sent when the game saves it (logout or /reload), only when it changed. Untick to stop.')}
 ${toggle('sharePlay', 'Share how I play quests, for better Pathfinder guides (on by default)', 'Pathfinder (or GearExport, when Pathfinder is not installed) notes where you take and hand in quests, which quests NPCs offer you, where quest objectives get done (and whether that was indoors), the way you walk, flights, deaths and levels, with times. No character names, no chat and no other players: each game install has a random id. The site only shows what many players did together, never one player, and deletes the sessions after 90 days. Untick to stop: the addons then stop recording and clear what they kept.')}
 ${toggle('shareHotfixes', 'Share the game’s hotfix cache (optional, off by default)', 'The game’s Cache\\ADB\\enUS\\DBCache.bin: the items, spells and fixes Blizzard sent after the game version came out, so the site’s database has them too. Only game data: no chat, no characters, no account. Sent when it changed (about 0.5 MB).')}`;
  $('settingsDot').hidden = !(s.startup?.problem || !s.folders?.root);
  $('startup').innerHTML = `<h2>Starting</h2>
 ${toggle('startAtLogin', 'Start with my computer', 'The app starts when you log in, so it is ready before you play.')}
 ${startupNote(s.startup)}
 ${toggle('startMinimized', 'Start minimized', 'Opens in the menu bar (Mac) or the notification area by the clock (Windows) instead of showing this window. Click its icon to open it.')}`;
  $('startupSettings')?.addEventListener('click', () => window.companion.openStartupSettings());
  for (const box of document.querySelectorAll('[data-key]'))
    box.onchange = async () => {
      const change =
        box.dataset.key === 'raidPublic'
          ? { raidVisibility: box.checked ? 'public' : 'private' }
          : { [box.dataset.key]: box.checked };
      settings = await window.companion.set(change);
    };
}

const RECENT = 6; // lines on Home; Activity has them all

function line(l) {
  const make = () => {
    const li = document.createElement('li');
    li.className = l.kind;
    const time = document.createElement('time');
    time.textContent = new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const text = document.createElement('span');
    text.textContent = l.text;
    li.append(text, time);
    return li;
  };
  $('activity').prepend(make());
  const recent = $('recent');
  recent.prepend(make());
  while (recent.children.length > RECENT) recent.lastChild.remove();
  events.push(l);
  if (events.length > 500) events.shift();
  if (settings) readout();
}

// Home's readout, first: what the app is doing now in a line, the latest thing it did in large
// type, and every event of the last six hours as a spike on a trace.
const TRACE_HOURS = 6;
function readout() {
  const s = settings || {};
  const state = !s.folders?.root
    ? ['warn', 'Looking for World of Warcraft']
    : s.uploadLogs || s.shareLogs
      ? ['live', 'Watching your combat log']
      : ['idle', 'Combat logs are not uploaded'];
  const last = events[events.length - 1];
  const now = Date.now(),
    from = now - TRACE_HOURS * 3600e3;
  const W = 440,
    H = 46;
  const spikes = events
    .filter(e => e.at >= from)
    .map(e => {
      const x = (((e.at - from) / (now - from)) * W).toFixed(1);
      const h = e.kind === 'error' ? 14 : e.kind === 'ok' ? 34 : 22;
      return `<line x1="${x}" x2="${x}" y1="${H - 6}" y2="${H - 6 - h}" class="${esc(e.kind || '')}"/>`;
    })
    .join('');
  $('readout').innerHTML = `<p class="label state ${state[0]}"><span class="pulse"></span>${esc(state[1])}</p>
 <p class="big">${last ? esc(last.text) : 'Ready when you play'}</p>
 <p class="label muted">${last ? 'At ' + esc(new Date(last.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) : 'Nothing yet this session'}</p>
 <svg class="trace" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Events in the last ${TRACE_HOURS} hours">
 <line x1="0" x2="${W}" y1="${H - 6}" y2="${H - 6}" class="base"/>${spikes}</svg>
 <p class="label axis"><span>−${TRACE_HOURS} h</span><span>Now</span></p>`;
}

// Home's status: the game, the updates and what is shared, each a line that leads to its tab.
function summary() {
  const s = settings,
    u = updates;
  const shared = [
    s.uploadLogs && 'combat logs',
    s.shareLogs && 'the combat log',
    s.matching && 'matched boss fights',
    s.uploadRaids && s.raidConsent && 'raid reports',
    s.syncGear && 'gear',
    s.shareWorld && 'world data',
    s.sharePlay && 'quest play',
    s.shareHotfixes && 'hotfixes'
  ].filter(Boolean);
  const anyUpdate = u.app?.update || u.addon?.update || (u.pathfinder?.installed && u.pathfinder?.update);
  const rows = [
    [
      'Game',
      s.folders?.root ? 'ok' : 'warn',
      s.folders?.root ? `World of Warcraft found (${esc(s.folders.flavor || '')})` : 'World of Warcraft not found',
      'settings'
    ],
    [
      'Updates',
      anyUpdate ? 'warn' : 'ok',
      anyUpdate
        ? 'An update is ready'
        : `Up to date${u.addon?.installed ? ` · GearExport ${esc(u.addon.installed)}` : ''}`,
      'updates'
    ],
    [
      'Sharing',
      shared.length ? 'ok' : 'warn',
      shared.length ? 'Sharing ' + shared.join(', ') : 'Sharing nothing',
      'sharing'
    ],
    [
      'Combat logs',
      s.uploadLogs ? 'ok' : 'warn',
      s.uploadLogs ? 'Combat logs go up after each fight' : 'Combat logs are not uploaded',
      'logs'
    ]
  ];
  if (s.startup?.problem)
    rows.push(['Starting', 'warn', 'Start with my computer is held back by the system', 'settings']);
  $('summary').innerHTML = rows
    .map(
      ([label, kind, text, tab]) =>
        `<li class="${kind}"><button type="button" class="link" data-go="${tab}"><small>${label}</small><span>${text}</span></button></li>`
    )
    .join('');
}

// The tabs: the one chosen last is opened again (a view setting, kept in this window only).
function tab(name) {
  const tabs = [...document.querySelectorAll('[role=tab]')];
  tabs.forEach((b, i) => {
    b.setAttribute('aria-selected', String(b.dataset.tab === name));
    if (b.dataset.tab === name)
      $('sheetName').textContent =
        `Sheet ${String(i + 1).padStart(2, '0')} · ${b.textContent.replace(/^\s*\d+\s*/, '').trim()}`;
  });
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
  try {
    localStorage.setItem('companion:tab', name);
  } catch (_) {}
}

document.addEventListener('click', e => {
  const t = e.target.closest('[role=tab],[data-go]');
  if (t) tab(t.dataset.tab || t.dataset.go);
});

function render() {
  readout();
  updatesBox();
  account();
  game();
  sharing();
  summary();
}

(async () => {
  try {
    const saved = localStorage.getItem('companion:tab');
    if (saved && document.querySelector(`[data-panel="${saved}"]`)) tab(saved);
  } catch (_) {}
  const state = await window.companion.state();
  settings = state.settings;
  $('version').textContent = 'Companion ' + state.version;
  $('version').dataset.v = state.version;
  for (const l of [...state.history].reverse()) line(l);
  render();
  window.companion.on('status', line);
  window.companion.on('code', c => {
    code = c;
    render();
  });
  window.companion.on('settings', s => {
    settings = s;
    render();
  });
  window.companion.on('updates', u => {
    updates = { ...updates, ...u };
    updatesBox();
    summary();
    Gate.render();
  });
  setInterval(readout, 60e3); // the trace moves on with the clock
  updates = await window.companion.updates();
  news = (await window.companion.changelog()) || [];
  updatesBox();
  summary();
  Gate.render();
})();

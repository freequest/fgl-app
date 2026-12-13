/* The Companion's work, without the window (src/app/main.js shows it):
 *
 * - Combat logs: follows the game's log (logwatcher.js); after each boss fight (or
 *   every fight, if chosen) it uploads that fight's analysis as a private report to
 *   the player's account. Names can be hidden in that report. Raw log sharing is separate.
 * - Raid and dungeon reports (raidsession.js): with the "raids" permission, a raid or
 *   dungeon night is published as one report on the site's Raids page when it ends (the
 *   zone changes or the log goes quiet), with every player by name, each fight's events
 *   for the replay and the guild from the addon (GearExportDB.guilds). Public unless the
 *   player chose otherwise; fights outside raids and dungeons stay private analyses.
 * - The combat log itself (logarchive.js; on from the start, the player can turn it off, with the
 *   gamedata permission): what the game writes to the log goes up in gzipped parts for the
 *   site's own data. It is kept on the site's disk and shown to nobody; analyses and raid
 *   reports above are still the player's choice.
 * - World data (on from the start, the player can turn it off): when the game writes
 *   GearExport's SavedVariables (at logout or /reload) and its world data changed, it is
 *   shared for the site's database (NPCs, mining and herb nodes, vendors, loot). Only
 *   when the account allowed it for this app (the gamedata permission).
 * - Game hotfixes (optional, off until the player turns it on): when the game's hotfix cache changes
 *   (<version folder>/Cache/ADB/enUS/DBCache.bin: items, spells and fixes Blizzard pushed
 *   after the build), it is shared too, so the site's database gets them without anyone
 *   sending files (hotfix_store.py on the server).
 *
 * - The game's cache (Cache/WDB/<locale>/*.wdb: quest texts, creatures, objects as the server
 *   sent them), with "Share world data" on: each file that changed goes up once the game is done
 *   writing it. An admin's fills the site's database; anyone else's only fills in what it lacks.
 *
 * - Gear sync (on from the start, with the "sync" permission): each character's export the
 *   addon saved at logout (GearExportDB.sync) goes up for the optimizer, and the plans the
 *   player sends from the optimizer come back as the addon's Plans.lua (GearExportPlans),
 *   which it reads at login. No copy and paste either way (sync_api.py on the server).
 *
 * - Updates (updates.js): the GearExport addon, installed as soon as a newer one is found
 *   (autoUpdateAddon, on by default) in every game version folder that has it, and the app
 *   itself, installed when the player presses Update in the window.
 *
 * Settings and the upload queue live in the app's data folder.
 */
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Api } = require('./api');
const { LogWatcher, LOG } = require('./logwatcher');
const { CombatProfiles } = require('./combatprofiles');
const { LogArchive } = require('./logarchive');
const { UploadQueue, writeJson } = require('./queue');
const { gameData, guilds, playData, syncExports } = require('./savedvars');
const { RaidSessions } = require('./raidsession');
const { AddonUpdate, GearExportData, PathfinderGuides, Versions } = require('./updates');
const wow = require('./wow');
const { anonymize } = require('./combatlog');

const DEFAULTS = {
  apiBase: 'https://forevergearlab.com',
  token: '',
  account: null, // {email, name, scopes}
  wowRoot: '',
  flavor: '', // _classic_ ...
  uploadLogs: true,
  shareLogs: true, // the raw combat log for the site's own data (never shown), with the gamedata permission
  shareProfiles: true, // own boss pulls, with gear sync, log sharing and both permissions
  bossesOnly: true,
  hideNames: false,
  uploadRaids: true, // raid and dungeon nights as reports on the site (needs the raids permission)
  raidVisibility: 'public', // 'public' (searchable) or 'private'
  keepRaids: false, // kept in the account until deleted; else deleted after 90 days
  raidConsent: false, // the player confirmed in the window that reports carry names and events
  shareWorld: true, // on from the start; the player can turn it off
  sharePlay: true, // Pathfinder's nameless quest play (PlayData.lua), on from the start; the player can turn it off
  shareHotfixes: false, // the game's hotfix cache, only when the player turns it on
  syncGear: true, // each character's gear up to the optimizer, its plan back to the addon
  startAtLogin: true, // the app starts when the computer does (src/app/main.js)
  startMinimized: true, // and then stays in the menu bar / notification area
  startupDefaults: 0, // 1 once the two above have been turned on for an install made when they were off
  autoUpdateAddon: true, // a newer GearExport is installed as soon as it is found
  autoUpdateApp: true, // a newer app installs itself while the game is closed (src/app/main.js)
  appAutoTried: {}, // {version, at}: the last automatic install, tried once a day per version
  log: {}, // logwatcher state
  world: {}, // SavedVariables file -> hash of the world data last shared
  worldSent: [], // world collections on the site (install:saved), told to GearExport (tellAddon)
  play: {}, // SavedVariables file -> hash of the quest play last shared
  hotfix: {}, // DBCache.bin -> {stamp, hash} of the hotfix cache last shared
  synced: {}, // character -> the time of its export last sent
  // Cache/WDB file -> {stamp, hash} last sent. A new name sends every file
  // once more: the server kept only one game version folder's files before it kept each build.
  wdbSent: {},
  shared: {} // saved variables file the site asked for -> hash last sent (shareFiles)
};

// What the window may change (src/app/main.js); the rest is the app's own state.
const EDITABLE = Object.keys(DEFAULTS).filter(
  k =>
    ![
      'token',
      'account',
      'wowRoot',
      'startupDefaults',
      'log',
      'world',
      'play',
      'hotfix',
      'synced',
      'wdb',
      'wdbSent',
      'shared',
      'appAutoTried'
    ].includes(k)
);

// Settings that change nothing the app watches: no restart when they change.
const STARTUP = ['startAtLogin', 'startMinimized', 'autoUpdateAddon', 'autoUpdateApp'];

class Companion extends EventEmitter {
  constructor({ dataDir, fetch, platform = process.platform, version = '' } = {}) {
    super();
    this.dataDir = dataDir;
    this.version = version;
    this.platform = platform;
    this.retryWaits = [5000, 20000]; // reach(): the site not reached, tried again after these
    this.file = path.join(dataDir, 'settings.json');
    const saved = this.read();
    delete saved.ahSent; // TradeSkillMaster's file, sent before the site read Blizzard's auction houses
    this.settings = { ...structuredClone(DEFAULTS), ...saved };
    // Installs from before starting with the computer was on by default saved it off without
    // the player choosing so: turned on once; what the player sets after that is kept.
    if (!saved.startupDefaults) {
      Object.assign(this.settings, { startAtLogin: true, startMinimized: true, startupDefaults: 1 });
      if (Object.keys(saved).length) this.save();
    }
    this.api = new Api({ base: this.settings.apiBase, token: this.settings.token, fetch });
    this.queue = new UploadQueue({
      allowed: job => this.canUpload(job),
      owner: () => this.queueOwner(),
      dir: path.join(dataDir, 'queue'),
      send: job => this.send(job),
      onEvent: e => this.queued(e)
    });
    this.watcher = null;
    this.worldTimer = null;
    this.sessions = new RaidSessions();
    this.history = []; // the newest status lines, for the window
    this.fetchImpl = fetch;
    this.addon = null; // {installed, latest, update} once checked
    this.pathfinder = null; // ForeverGearLab Pathfinder: {installed, latest, beta, update, folders, checkedAt}
  }

  read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (_) {
      return {};
    }
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    writeJson(this.file, this.settings);
  }

  // A line for the window's activity list; the same line again right after is not repeated
  // (a restart after each setting change said "Watching …" every time).
  status(text, kind = 'info') {
    if (this.history[0]?.text === text && this.history[0].kind === kind) return;
    const line = { at: Date.now(), text, kind };
    this.history = [line, ...this.history].slice(0, 50);
    this.emit('status', line);
  }

  set(changes) {
    if ('apiBase' in changes && changes.apiBase !== this.settings.apiBase) this.clearProfiles();
    Object.assign(this.settings, changes);
    if ('apiBase' in changes) this.api.base = String(changes.apiBase).replace(/\/$/, '');
    if (['shareProfiles', 'shareLogs', 'syncGear', 'apiBase'].some(k => k in changes)) this.configureProfiles();
    this.save();
    // How the app starts does not change what it watches.
    if (Object.keys(changes).some(k => !STARTUP.includes(k))) this.restart();
    // Pathfinder stops (and clears) its play recording when sharing is turned off.
    if ('sharePlay' in changes && this.appInfo) this.tellAddon(this.appInfo);
    this.emit('settings', this.publicSettings());
  }

  publicSettings() {
    const { token, combatKey, log, world, play, hotfix, synced, wdb, wdbSent, ...rest } = this.settings;
    return { ...rest, signedIn: !!token, matching: this.profilesEnabled(), folders: this.folders() };
  }

  // --- sign-in ---

  async signIn(name = 'ForeverGearLab Companion') {
    const label = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[this.platform] || this.platform;
    const start = await this.api.startSignIn(name, label);
    this.emit('code', { code: start.user_code, url: this.settings.apiBase + start.verification_path });
    this.abort = new AbortController();
    const done = await this.api.waitForApproval(start, { signal: this.abort.signal });
    if (this.settings.token !== done.token && this.settings.combatKey) this.clearProfiles();
    this.settings.token = done.token;
    this.settings.account = await this.api.me();
    this.save();
    this.status('Signed in as ' + (this.settings.account.name || this.settings.account.email), 'ok');
    this.restart();
    this.emit('settings', this.publicSettings());
    return this.settings.account;
  }

  cancelSignIn() {
    this.abort?.abort();
  }

  signOut() {
    this.settings.token = '';
    this.settings.account = null;
    this.api.token = '';
    this.configureProfiles();
    this.save();
    this.stop();
    this.status('Signed out. Remove the app on forevergearlab.com/connect.html to revoke its key.');
    this.emit('settings', this.publicSettings());
  }

  // --- the game folders ---

  folders() {
    const root = this.settings.wowRoot || wow.find(this.platform)?.root || '';
    const flavors = root ? wow.flavors(root) : [];
    // The chosen one, else the one the game used last (a new game version gets its own folder).
    const flavor =
      flavors.find(f => f.name === this.settings.flavor) ||
      [...flavors].sort((a, b) => wow.lastUsed(b) - wow.lastUsed(a))[0] ||
      null;
    return {
      root,
      flavors: flavors.map(f => f.name),
      flavor: flavor?.name || '',
      dir: flavor?.dir || '',
      logs: flavor?.logs || '',
      wtf: flavor?.wtf || ''
    };
  }

  // --- the addon ---

  addonUpdate() {
    return new AddonUpdate({ base: this.settings.apiBase, fetch: this.fetchImpl || globalThis.fetch });
  }

  // The game version folders the addon is kept up to date in: the one watched, and every
  // other one that has GearExport installed.
  addonFolders() {
    const f = this.folders();
    if (!f.root) return [];
    return wow
      .flavors(f.root)
      .filter(x => x.name === f.flavor || AddonUpdate.installed(x.dir))
      .map(x => ({ name: x.name, dir: x.dir }));
  }

  // The site not reached at all ("fetch failed": no network yet after the computer woke or the
  // app restarted after an update, a dropped connection): tried again after a short wait
  // (retryWaits) before it is told. An answer from the site (HTTP 404, ...) is told at once.
  async reach(fn) {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        const network = /fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket/i.test(
          `${e.message || ''} ${e.cause?.code || ''}`
        );
        if (!network || i >= this.retryWaits.length) {
          if (network) e.message = 'forevergearlab.com could not be reached (no internet?)';
          throw e;
        }
        await new Promise(r => setTimeout(r, this.retryWaits[i]));
      }
    }
  }

  // Whether the GearExport addon is the site's newest: {installed, latest, update, folders,
  // checkedAt}; installed is the watched folder's. With autoUpdateAddon a newer one is
  // installed right away (auto: false only checks, as after an install).
  async checkAddon({ auto = true } = {}) {
    const targets = this.addonFolders();
    if (!targets.length) return null;
    try {
      const updater = this.addonUpdate(),
        found = [];
      for (const t of targets) found.push({ ...t, ...(await this.reach(() => updater.check(t.dir))) });
      const watched = found.find(x => x.name === this.folders().flavor) || found[0];
      this.addon = {
        installed: watched.installed,
        latest: watched.latest,
        update: found.some(x => x.update),
        folders: found.filter(x => x.update).map(x => x.name),
        checkedAt: Date.now()
      };
    } catch (e) {
      this.addon = null;
      this.status('Could not check the GearExport addon: ' + e.message, 'warn');
    }
    this.emit('updates', { addon: this.addon });
    let result = this.addon;
    if (auto && this.addon?.update && this.settings.autoUpdateAddon) {
      try {
        result = await this.installAddon({ auto: true });
      } catch (e) {
        this.status('Could not update the GearExport addon: ' + e.message, 'warn');
      }
    }
    if (auto && this.settings.autoUpdateAddon) await this.syncAddonData(targets);
    return result;
  }

  // GearExport's dungeon loot (DungeonLoot.lua) as the site has it now, into every folder with
  // the addon, without a new version of it.
  async syncAddonData(targets = this.addonFolders()) {
    const have = targets.filter(t => AddonUpdate.installed(t.dir));
    if (!have.length) return [];
    let written = [];
    try {
      const data = new GearExportData({ base: this.settings.apiBase, fetch: this.fetchImpl || globalThis.fetch });
      const files = await this.reach(() => data.files());
      for (const t of have) written = written.concat(data.sync(t.dir, files));
    } catch (e) {
      this.status('Could not update the GearExport dungeon loot: ' + e.message, 'warn');
      return [];
    }
    if (written.length) {
      this.status('GearExport dungeon loot updated. Type /reload in game to use it.', 'ok');
    }
    return written;
  }

  // Installs the site's addon in every folder that needs it (or the watched one).
  async installAddon({ auto = false } = {}) {
    const targets = this.addonFolders();
    if (!targets.length) throw new Error('World of Warcraft was not found');
    const need = this.addon?.folders?.length ? targets.filter(t => this.addon.folders.includes(t.name)) : targets;
    const updater = this.addonUpdate();
    let version = '';
    for (const t of need.length ? need : targets) version = await updater.install(t.dir);
    this.status(
      `GearExport ${version} installed${auto ? ' automatically' : ''}. Type /reload in game (or log in again) to use it.`,
      'ok'
    );
    this.emit('addonInstalled', { version, auto });
    if (this.appInfo) this.tellAddon(this.appInfo); // the new folder's Companion.lua is the empty one
    return this.checkAddon({ auto: false });
  }

  // The app's own version for GearExport and Pathfinder (Companion.lua in each: GearExportCompanion,
  // ForeverGearLabPathfinderCompanion): the addons tell in the game when the app is out of date,
  // where players see it, and that it is there at all (without the file they invite the player to
  // get it). Unchanged files are left alone.
  tellAddon({ version = '', latest = '', update = false } = {}) {
    this.appInfo = { version, latest, update };
    const clean = v => String(v || '').replace(/[^\w.+-]/g, '');
    const share = this.settings.sharePlay === false ? 'false' : 'true';
    const sent = (this.settings.worldSent || [])
      .filter(k => /^[A-Za-z0-9]{1,40}:\d{1,12}$/.test(k))
      .map(k => `["${k}"] = true`)
      .join(', ');
    const body = `{version = "${clean(version)}", latest = "${clean(latest)}", update = ${update ? 'true' : 'false'}, sharePlay = ${share}, worldSent = {${sent}}}\n`;
    const files = [
      [
        AddonUpdate.GEAREXPORT,
        '-- Written by the ForeverGearLab Companion: its version, for GearExport.\nGearExportCompanion = '
      ],
      [
        AddonUpdate.PATHFINDER,
        '-- Written by the ForeverGearLab Companion: its version, for Pathfinder.\nForeverGearLabPathfinderCompanion = '
      ]
    ];
    let wrote = 0;
    for (const t of this.addonFolders())
      for (const [addon, head] of files) {
        const file = path.join(AddonUpdate.folder(t.dir, addon), 'Companion.lua');
        const active = addon === AddonUpdate.GEAREXPORT && this.profilesEnabled() && this.settings.combatKey;
        const text = head + (active ? body.replace('{version', `{combatKey = "${active}", version`) : body);
        try {
          if (!fs.existsSync(path.dirname(file))) continue;
          if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) continue;
          fs.writeFileSync(file, text);
          wrote++;
        } catch (_) {}
      }
    return wrote;
  }

  // --- ForeverGearLab Pathfinder (optional, a beta; formerly Forever Completionist): installed only
  // when the player chooses it in the window; from then on kept up to date like GearExport
  // (autoUpdateAddon) in every folder that has it ---

  pathfinderUpdate() {
    return new AddonUpdate({
      base: this.settings.apiBase,
      fetch: this.fetchImpl || globalThis.fetch,
      addon: AddonUpdate.PATHFINDER
    });
  }

  // What a game folder has: {installed, old}. installed: Pathfinder's version, else the version
  // of a test version under an earlier name (the player chose it then); old: such a folder is
  // there, so installing (which removes it) is due whatever the version numbers say.
  static pathfinderIn(dir) {
    const PF = AddonUpdate.PATHFINDER;
    const earlier = PF.replaces.map(folder => AddonUpdate.installed(dir, { folder })).find(Boolean) || '';
    return { installed: AddonUpdate.installed(dir, PF) || earlier, old: !!earlier };
  }

  // The game version folders that have it.
  pathfinderFolders() {
    const f = this.folders();
    if (!f.root) return [];
    return wow
      .flavors(f.root)
      .filter(x => Companion.pathfinderIn(x.dir).installed)
      .map(x => ({ name: x.name, dir: x.dir }));
  }

  async checkPathfinder({ auto = true } = {}) {
    const f = this.folders();
    if (!f.root) return (this.pathfinder = null);
    const targets = this.pathfinderFolders();
    try {
      const latest = await this.reach(() => this.pathfinderUpdate().latest());
      const found = targets.map(t => {
        const { installed, old } = Companion.pathfinderIn(t.dir);
        return { ...t, installed, update: !!latest && (old || Versions.newer(latest, installed)) };
      });
      const watched = found.find(x => x.name === f.flavor) || found[0];
      this.pathfinder = {
        installed: watched?.installed || '',
        latest,
        beta: /beta/i.test(latest),
        update: found.some(x => x.update),
        folders: found.filter(x => x.update).map(x => x.name),
        checkedAt: Date.now()
      };
    } catch (e) {
      this.pathfinder = null;
      this.status('Could not check ForeverGearLab Pathfinder: ' + e.message, 'warn');
    }
    this.emit('updates', { pathfinder: this.pathfinder });
    // Only an addon the player has is updated by itself; installing it is their choice.
    if (auto && this.pathfinder?.update && this.settings.autoUpdateAddon) {
      try {
        return await this.installPathfinder({ auto: true });
      } catch (e) {
        this.status('Could not update ForeverGearLab Pathfinder: ' + e.message, 'warn');
      }
    }
    if (auto && this.settings.autoUpdateAddon) await this.syncPathfinderGuides(targets);
    return this.pathfinder;
  }

  // The profession guides' newest routes (the server works them out again when auction house
  // prices change) into every folder that has Pathfinder, without a new version of the addon.
  async syncPathfinderGuides(targets = this.pathfinderFolders()) {
    if (!targets.length) return [];
    const guides = new PathfinderGuides({ base: this.settings.apiBase, fetch: this.fetchImpl || globalThis.fetch });
    let written = [];
    try {
      const { files = [] } = await guides.json('/api/db/pathfinder-guides');
      for (const t of targets) written = written.concat(await guides.sync(t.dir, files));
    } catch (e) {
      this.status('Could not update the Pathfinder profession guides: ' + e.message, 'warn');
      return [];
    }
    if (written.length) {
      const names = [...new Set(written.map(n => n.replace(/^Professions_|\.lua$/g, '')))];
      this.status(
        `Pathfinder profession guides updated (${names.join(', ')}). Type /reload in game to use them.`,
        'ok'
      );
    }
    return written;
  }

  // Installs it where it needs an update, or (the player pressed Install) in the watched folder.
  async installPathfinder({ auto = false } = {}) {
    const f = this.folders();
    if (!f.root || !f.dir) throw new Error('World of Warcraft was not found');
    const have = this.pathfinderFolders();
    const need = have.length
      ? have.filter(t => !this.pathfinder?.folders?.length || this.pathfinder.folders.includes(t.name))
      : [{ name: f.flavor, dir: f.dir }];
    const updater = this.pathfinderUpdate();
    let version = '';
    for (const t of need.length ? need : have) version = await updater.install(t.dir);
    this.status(
      `ForeverGearLab Pathfinder ${version} ${have.length ? 'updated' : 'installed'}${auto ? ' automatically' : ''}. Type /reload in game (or log in again) to use it.`,
      'ok'
    );
    this.emit('addonInstalled', { version, auto, name: 'ForeverGearLab Pathfinder' });
    if (this.appInfo) this.tellAddon(this.appInfo); // the new folder's Companion.lua is the empty one
    return this.checkPathfinder({ auto: false });
  }

  // --- running ---

  start() {
    this.configureProfiles();
    const f = this.folders();
    if (!this.settings.token) return this.status('Sign in to start uploading.', 'warn');
    if (!f.logs) return this.status('World of Warcraft was not found: choose its folder.', 'warn');
    if (this.settings.uploadLogs || this.settings.shareLogs) {
      this.watcher = new LogWatcher({
        dir: f.logs,
        state: this.settings.log,
        onFights: fights => this.fights(fights),
        onLog: log => {
          this.sessions.attach(log);
          this.pulls?.attach(log, e => this.status('Could not save an encounter measurement: ' + e.message, 'warn'));
        },
        onRaw: (file, offset, bytes) => this.rawLog(file, offset, bytes),
        onError: e => this.status('Reading the log failed: ' + e.message, 'error')
      });
      this.watcher.start();
      this.status(`Watching ${f.logs}. The GearExport addon logs dungeons and raids (or type /combatlog).`, 'ok');
    }
    if (this.settings.shareWorld || this.settings.shareHotfixes || this.settings.sharePlay) {
      this.world();
      this.worldTimer = setInterval(() => this.world(), 30000);
      this.worldTimer.unref?.();
    }
    // What the account may do can change on the site (new permissions, the head admin's
    // cache upload): asked again at every start, quietly.
    void this.refreshAccount();
    // Says it is running (the admin panel's Live tab counts the apps and open games).
    void this.ping();
    this.pingTimer = setInterval(() => void this.ping(), 120000);
    this.pingTimer.unref?.();
    this.wdbTimer = setInterval(() => {
      this.wdbCache();
      void this.shareFiles();
    }, 60000);
    this.wdbTimer.unref?.();
    if (this.settings.syncGear) {
      this.syncGear();
      this.syncTimer = setInterval(() => this.syncGear(), 30000);
      this.syncTimer.unref?.();
    }
    this.queueTimer = setInterval(() => {
      this.logArchive?.tick();
      void this.backfillLogs();
      void this.flushSessions();
      void this.queue.run();
    }, 15000);
    this.queueTimer.unref?.();
    void this.queue.run();
  }

  stop() {
    this.watcher?.stop();
    this.watcher = null;
    try {
      this.logArchive?.flush();
    } catch (_) {}
    clearInterval(this.worldTimer);
    clearInterval(this.syncTimer);
    clearInterval(this.wdbTimer);
    clearInterval(this.queueTimer);
    clearInterval(this.pingTimer);
  }

  async ping() {
    if (!this.settings.token) return;
    try {
      await this.api.ping({ version: this.version, game: await wow.gameRunning(this.platform) });
    } catch (_) {
      // A site without this route yet, or offline: nothing to tell.
    }
  }

  restart() {
    this.stop();
    this.start();
  }

  // The combat log for the site's own data: with the setting and the gamedata permission.
  logsShared() {
    const scopes = this.settings.account?.scopes;
    return !!(this.settings.shareLogs && this.settings.token && (!scopes || scopes.includes('gamedata')));
  }

  rawLog(file, offset, bytes) {
    if (!this.logsShared()) return;
    try {
      this.logArchive ||= new LogArchive({ dir: path.join(this.dataDir, 'combatlog'), queue: this.queue });
      this.logArchive.add(file, offset, bytes);
    } catch (e) {
      if (!this.toldRawLog) this.status('Keeping the combat log for sharing failed: ' + e.message, 'warn');
      this.toldRawLog = true;
    }
  }

  // The older logs in the Logs folder, shared too: one part at a time when no other part waits
  // and the game is closed (it reads and sends up to 16 MB), newest log first. Not the log the
  // watcher follows, nor one written in the last five minutes.
  async backfillLogs() {
    if (!this.logsShared() || this.backfilling) return false;
    const dir = this.folders().logs;
    if (!dir) return false;
    this.backfilling = true;
    try {
      const owner = this.queueOwner();
      if (this.queue.jobs().some(j => j.kind === 'rawlog' && (!j.owner || j.owner === owner))) return false;
      if (await wow.gameRunning(this.platform)) return false;
      const now = Date.now();
      const current = this.watcher?.state?.file;
      const logs = fs
        .readdirSync(dir)
        .filter(n => LOG.test(n))
        .map(n => {
          const file = path.join(dir, n);
          const st = fs.statSync(file);
          return { file, size: st.size, mtimeMs: st.mtimeMs };
        })
        .filter(l => l.file !== current && now - l.mtimeMs > 5 * 60 * 1000 && l.size > 0)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      this.logArchive ||= new LogArchive({ dir: path.join(this.dataDir, 'combatlog'), queue: this.queue });
      const queued = this.logArchive.backfill(logs);
      if (queued) void this.queue.run();
      return queued;
    } catch (_) {
      return false;
    } finally {
      this.backfilling = false;
    }
  }

  // Raid and dungeon reports need the permission; an app connected before it asks again.
  raidsAllowed() {
    const scopes = this.settings.account?.scopes;
    const s = this.settings;
    return !!(s.uploadLogs && s.uploadRaids && s.raidConsent && scopes && scopes.includes('raids'));
  }

  // Finished fights from the log: in a raid or dungeon they wait for the night's report;
  // otherwise each becomes one private analysis.
  fights(list) {
    this.settings.log = this.watcher?.state || this.settings.log;
    this.save();
    if (!this.settings.uploadLogs) return; // only the log itself is shared
    if (this.raidsAllowed()) {
      this.sessions.take(list);
      void this.flushSessions();
      return;
    }
    this.personal(list);
  }

  personal(list) {
    for (const fight of list) {
      if (this.settings.bossesOnly && fight.kind !== 'boss') continue;
      let report = {
        schema: 1,
        source: 'companion',
        start: fight.start,
        end: fight.start + fight.duration * 1000,
        fights: [fight]
      };
      if (this.settings.hideNames) report = anonymize(report);
      const when = new Date(fight.start).toISOString().slice(0, 16).replace('T', ' ');
      this.queue.add({
        kind: 'log',
        title: `${fight.name}${fight.success === false ? ' (wipe)' : ''} · ${when}`,
        report
      });
      this.status(`${fight.name}: analysis queued for upload.`);
    }
    void this.queue.run();
  }

  // Sessions that ended: raid and dungeon nights to publish, the rest as private analyses.
  async flushSessions({ all = false } = {}) {
    for (const done of await this.sessions.ready({ all })) {
      if (done.type === 'personal' || !this.raidsAllowed()) this.personal(done.fights || done.report.fights);
      else await this.queueRaid(done);
    }
  }

  // The guild of the uploader's characters in the report (the addon records it).
  guildOf(report) {
    const known = {};
    const f = this.folders();
    for (const file of f.wtf ? wow.savedVariables(f.wtf) : []) {
      try {
        Object.assign(known, guilds(fs.readFileSync(file, 'utf8')));
      } catch (_) {}
    }
    const norm = n => String(n).toLowerCase().replace(/\s+/g, '');
    const byName = {};
    for (const [who, guild] of Object.entries(known)) {
      byName[norm(who)] = guild;
      byName[norm(who.split('-')[0])] ??= guild;
    }
    const votes = {};
    for (const fight of report.fights)
      for (const a of fight.actors || []) {
        const g = byName[norm(a.name)] ?? byName[norm(String(a.name).split('-')[0])];
        if (g) votes[g] = (votes[g] || 0) + 1;
      }
    return Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  }

  queueRaid({ type, raid, report, bundles }) {
    const dir = path.join(this.dataDir, 'raids', `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    return Promise.all(
      bundles.map(async b => {
        const data = Buffer.from(await b.blob.arrayBuffer());
        const file = path.join(dir, b.fightId + '.jsonl.gz');
        fs.writeFileSync(file, data);
        files.push({
          id: b.fightId,
          path: file,
          bytes: data.length,
          sha256: crypto.createHash('sha256').update(data).digest('hex')
        });
      })
    ).then(() => {
      files.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
      const day = new Date(report.start).toLocaleDateString('en-GB', {
        weekday: 'long',
        day: 'numeric',
        month: 'long'
      });
      const title = `${raid || (type === 'raid' ? 'Raid' : 'Dungeon')} · ${day}`;
      this.queue.add({
        kind: 'raid',
        title,
        dir,
        files: files.map(({ id, path: p }) => ({ id, path: p })),
        body: {
          title,
          guild: this.guildOf(report),
          raid,
          type,
          visibility: this.settings.raidVisibility === 'private' ? 'private' : 'public',
          keep: !!this.settings.keepRaids,
          consent: true,
          summary: report,
          fights: files.map(({ id, bytes, sha256 }) => ({ id, bytes, sha256 }))
        }
      });
      this.status(`${title}: ${type} report queued for publishing.`);
      void this.queue.run();
    });
  }

  // When the app quits: a raid still open is published (or kept as private analyses).
  async close() {
    await this.flushSessions({ all: true });
    this.stop();
  }

  // World data: shared when the addon's SavedVariables hold new data.
  // Every game version folder's SavedVariables, not only the watched one's: the addon may be
  // played in another folder (a new game version gets its own).
  world() {
    const f = this.folders();
    if (
      !(this.settings.shareWorld || this.settings.shareHotfixes || this.settings.sharePlay) ||
      !this.settings.token ||
      !f.root
    )
      return;
    // Not when the player did not allow world data when connecting the app: said once.
    const scopes = this.settings.account?.scopes;
    if (scopes && !scopes.includes('gamedata')) {
      if (!this.toldNoWorld)
        this.status(
          'World data and hotfixes are not shared: this app was connected without permission for it. Sign out and in again to allow it.',
          'warn'
        );
      this.toldNoWorld = true;
      return;
    }
    if (this.settings.shareHotfixes) this.hotfixes();
    if (this.settings.sharePlay) this.play(f);
    if (!this.settings.shareWorld) return void this.queue.run();
    // GearExport's world data, and Pathfinder's (it records when GearExport is not installed).
    const files = wow
      .flavors(f.root)
      .flatMap(x => [...wow.savedVariables(x.wtf), ...wow.savedVariables(x.wtf, 'ForeverGearLabPathfinder.lua')]);
    for (const file of files) {
      let data = null;
      try {
        data = gameData(fs.readFileSync(file, 'utf8'));
      } catch (_) {}
      if (!data) continue;
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      if (this.settings.world[file] === hash) continue;
      this.queue.add({ kind: 'world', title: 'World data', data, sent: Companion.worldKey(data) });
      this.settings.world[file] = hash;
      this.save();
      this.status('New world data from the addon queued for sharing.');
    }
    void this.queue.run();
  }

  // Which collection a world upload is (GearExport 0.81 and later: its header's install id and the
  // time it was saved), told back to the addon once it is on the site (tellAddon worldSent): a full
  // collection is then cleared in the game and starts afresh.
  static worldKey(data) {
    const head = String(data).split('\n', 1)[0].split('|');
    return head.length > 7 && /^[A-Za-z0-9]{1,40}$/.test(head[4]) && /^\d{1,12}$/.test(head[7])
      ? `${head[4]}:${head[7]}`
      : '';
  }

  // Pathfinder's quest play (PlayData.lua): sessions without names, sent when they change. The site
  // keeps each session once (the longest copy) and shows only what many players did together.
  play(f = this.folders()) {
    // Pathfinder's, and GearExport's (GearPlay.lua: it records when Pathfinder is not installed).
    const files = wow
      .flavors(f.root)
      .flatMap(x => [
        ...wow.savedVariables(x.wtf, 'ForeverGearLabPathfinder.lua'),
        ...wow.savedVariables(x.wtf, 'GearExport.lua'),
      ]);
    for (const file of files) {
      let data = null;
      try {
        data = playData(fs.readFileSync(file, 'utf8'));
      } catch (_) {}
      if (!data) continue;
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      if (this.settings.play[file] === hash) continue;
      this.queue.add({ kind: 'play', title: 'Quest play', data });
      this.settings.play[file] = hash;
      this.save();
    }
  }

  async refreshAccount() {
    try {
      const account = await this.api.me();
      if (JSON.stringify(account) === JSON.stringify(this.settings.account)) return;
      const before = this.profilesEnabled();
      this.settings.account = account;
      if (before !== this.profilesEnabled()) this.restart();
      this.save();
      this.emit('settings', this.publicSettings());
    } catch (_) {
      // Offline or signed out: the queue says so when it next sends.
    }
  }

  // --- saved variables files the site asks this account for ---

  // The site lists them in the account (/api/armory/device/me shareFiles): for the head admin
  // only, nobody else gets any. Each one goes up when it changed (the game writes saved variables
  // at a /reload or logout), from every game version folder; a failed upload is tried next time.
  async shareFiles() {
    const names = this.settings.account?.shareFiles || [];
    const f = this.folders();
    if (!names.length || !this.settings.token || !f.root || this.sharing) return 0;
    this.sharing = true;
    this.settings.shared ||= {};
    let sent = 0;
    try {
      for (const name of names) {
        if (!/^[A-Za-z0-9_]+\.lua$/.test(name)) continue;
        for (const file of wow.flavors(f.root).flatMap(x => wow.savedVariables(x.wtf, name))) {
          let data;
          try {
            data = fs.readFileSync(file, 'utf8');
          } catch (_) {
            continue;
          }
          const hash = crypto.createHash('sha256').update(data).digest('hex');
          if (this.settings.shared[file] === hash) continue;
          try {
            const r = await this.api.shareFile(name, data);
            this.settings.shared[file] = hash;
            this.save();
            sent++;
            if (r.added) this.status(`Sent ${r.added} new dev change${r.added > 1 ? 's' : ''} to the site.`, 'ok');
          } catch (e) {
            if (e.status === 400 || e.status === 403) {
              // Never accepted as it is: not tried again until the file changes.
              this.settings.shared[file] = hash;
              this.save();
            }
          }
        }
      }
    } finally {
      this.sharing = false;
    }
    return sent;
  }

  // --- the game's cache (head admin only) ---

  // Every Cache/WDB file of every game version folder that changed and that the game is done
  // writing (unchanged for a minute) goes up, at most 10 MB packed (the site's upload limit).
  wdbCache(now = Date.now()) {
    const f = this.folders();
    // Everyone's cache, with world data sharing on and the gamedata permission: the server keeps
    // an admin's and lets anyone else's only fill in what the site lacks.
    const scopes = this.settings.account?.scopes;
    if (!this.settings.token || !this.settings.shareWorld || (scopes && !scopes.includes('gamedata')) || !f.root)
      return 0;
    this.settings.wdbSent ||= {};
    let queued = 0;
    for (const flavor of wow.flavors(f.root)) {
      const base = path.join(flavor.dir, 'Cache', 'WDB');
      let locales = [];
      try {
        locales = fs.readdirSync(base).filter(l => /^[a-z]{2}[A-Z]{2}$/.test(l));
      } catch (_) {
        continue;
      }
      for (const locale of locales)
        for (const name of fs.readdirSync(path.join(base, locale)).filter(n => /^[a-z]{3,40}cache\.wdb$/i.test(n))) {
          const file = path.join(base, locale, name);
          let st;
          try {
            st = fs.statSync(file);
          } catch (_) {
            continue;
          }
          const stamp = `${st.size}:${st.mtimeMs}`,
            last = this.settings.wdbSent[file];
          if (last?.stamp === stamp || now - st.mtimeMs < 60e3) continue;
          let hash;
          try {
            hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
          } catch (_) {
            continue;
          }
          if (last?.hash !== hash) {
            this.queue.add({ kind: 'wdb', title: `${flavor.name} ${locale}/${name}`, wdb: name.toLowerCase(), file });
            queued++;
          }
          this.settings.wdbSent[file] = { stamp, hash };
          this.save();
        }
    }
    if (queued) void this.queue.run();
    return queued;
  }

  // --- gear sync ---

  profilesEnabled() {
    const s = this.settings, scopes = s.account?.scopes;
    return !!(s.shareProfiles && s.syncGear && this.logsShared() && scopes?.includes('sync') && scopes.includes('gamedata'));
  }

  clearProfiles() {
    this.pulls = null;
    delete this.settings.combatKey;
    fs.rmSync(path.join(this.dataDir, 'pending-pulls.json'), { force: true });
    for (const job of this.queue.jobs()) if (job.kind === 'combatProfile') this.queue.remove(job.name);
  }

  configureProfiles() {
    const file = path.join(this.dataDir, 'pending-pulls.json');
    const before = this.settings.combatKey;
    if (this.profilesEnabled()) {
      if (!/^[a-f0-9]{32}$/.test(before || '')) this.settings.combatKey = crypto.randomBytes(16).toString('hex');
      this.pulls = new CombatProfiles(file, this.settings.combatKey);
    } else {
      this.clearProfiles();
    }
    if (before !== this.settings.combatKey) {
      this.save();
      this.tellAddon(this.appInfo || { version: this.version });
    }
  }

  // The permission came with gear sync: an app connected before asks again, said once.
  syncAllowed() {
    const scopes = this.settings.account?.scopes;
    if (!this.settings.syncGear || !this.settings.token) return false;
    if (scopes && !scopes.includes('sync')) {
      if (!this.toldNoSync)
        this.status('Gear sync is off: this app was connected before it. Sign out and in again to allow it.', 'warn');
      this.toldNoSync = true;
      return false;
    }
    return true;
  }

  // Each character's export the addon saved since the last one sent goes up, from every game
  // version folder; every two minutes the plans come back down.
  syncGear(now = Date.now()) {
    const f = this.folders();
    if (!f.root || !this.syncAllowed()) return;
    if (this.pulls && this.profilesEnabled() && f.wtf) {
      try {
        this.pulls.match(wow.savedVariables(f.wtf), this.queue);
      } catch (e) {
        this.status('Could not pair encounter measurements: ' + e.message, 'warn');
      }
    }
    this.settings.synced ||= {};
    for (const file of wow.flavors(f.root).flatMap(x => wow.savedVariables(x.wtf))) {
      let found = [];
      try {
        found = syncExports(fs.readFileSync(file, 'utf8'));
      } catch (_) {}
      for (const e of found) {
        if ((this.settings.synced[e.character] || 0) >= e.at) continue;
        this.queue.add({ kind: 'sync', title: e.character, character: e.character, text: e.text, at: e.at });
        this.settings.synced[e.character] = e.at;
        this.save();
        this.status(`${e.character}: gear queued for the optimizer.`);
      }
    }
    void this.queue.run();
    if (now - (this.plansAt || 0) >= 120e3) {
      this.plansAt = now;
      return this.fetchPlans();
    }
  }

  // The plans from the optimizer, written into the addon's folder of every game version that
  // has it (Plans.lua, read by the addon at login). Unchanged files are left alone.
  async fetchPlans() {
    let plans;
    try {
      plans = await this.api.plans();
    } catch (e) {
      if (e.status === 401) this.queued({ type: 'signed-out', job: { kind: 'sync', title: 'plans' }, error: e });
      return;
    }
    const text = Companion.plansFile(plans);
    let wrote = 0;
    for (const t of this.addonFolders()) {
      const file = path.join(AddonUpdate.folder(t.dir), 'Plans.lua');
      try {
        if (!fs.existsSync(path.dirname(file))) continue;
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) continue;
        fs.writeFileSync(file, text);
        wrote++;
      } catch (_) {}
    }
    const fresh = Object.entries(plans).filter(([c, p]) => (this.plansSeen?.[c] || 0) < p.at);
    this.plansSeen = Object.fromEntries(Object.entries(plans).map(([c, p]) => [c, p.at]));
    if (wrote && fresh.length)
      this.status(
        `New plan for ${fresh.map(([c]) => c).join(', ')}: the addon shows it at your next login or /reload.`,
        'ok'
      );
    return wrote;
  }

  // Plans.lua: GearExportPlans = {["Name-Realm"] = {at = …, plan = "…"}}. Every string is
  // escaped, so nothing from the server can end the string or run as Lua.
  static plansFile(plans) {
    // Byte by byte over UTF-8: letters like ö in a name come back the same in the game.
    const lua = v =>
      '"' +
      [...Buffer.from(String(v), 'utf8')]
        .map(b =>
          b < 32 || b > 126 || b === 34 || b === 92 ? '\\' + String(b).padStart(3, '0') : String.fromCharCode(b)
        )
        .join('') +
      '"';
    const rows = Object.entries(plans || {})
      .filter(([c, p]) => c && p && typeof p.plan === 'string' && Number.isFinite(+p.at))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([c, p]) => `  [${lua(c)}] = {at = ${Math.floor(+p.at)}, plan = ${lua(p.plan)}},`);
    return (
      '-- Written by the ForeverGearLab Companion: the plans you sent from the optimizer.\n' +
      '-- GearExport reads it at login. Changes here are replaced.\n' +
      'GearExportPlans = {\n' +
      rows.join('\n') +
      (rows.length ? '\n' : '') +
      '}\n'
    );
  }

  // The game's hotfix cache of every game version folder, when it changed and the game is
  // done writing it (unchanged for a minute). The server keeps only its own build's.
  hotfixes(now = Date.now()) {
    const f = this.folders();
    if (!f.root) return;
    this.settings.hotfix ||= {};
    for (const flavor of wow.flavors(f.root)) {
      const file = path.join(flavor.dir, 'Cache', 'ADB', 'enUS', 'DBCache.bin');
      let st;
      try {
        st = fs.statSync(file);
      } catch (_) {
        continue;
      }
      const stamp = `${st.size}:${st.mtimeMs}`;
      const last = this.settings.hotfix[file];
      if (last?.stamp === stamp || now - st.mtimeMs < 60e3) continue;
      let hash;
      try {
        hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      } catch (_) {
        continue;
      }
      if (last?.hash !== hash) {
        this.queue.add({ kind: 'hotfix', title: 'Game hotfixes', file, hash });
      }
      this.settings.hotfix[file] = { stamp, hash };
      this.save();
    }
  }

  queueOwner() {
    const email = this.settings.account?.email;
    return email ? crypto.createHash('sha256').update(JSON.stringify([this.api.base, email])).digest('hex') : null;
  }

  canUpload(job) {
    const s = this.settings;
    if (!s.token) return false;
    const game = !s.account?.scopes || s.account.scopes.includes('gamedata');
    switch (job.kind) {
      case 'raid': return this.raidsAllowed();
      case 'rawlog': return this.logsShared();
      case 'log': return s.uploadLogs && (!s.account?.scopes || s.account.scopes.includes('logs'));
      case 'play': return game && s.sharePlay;
      case 'wdb':
      case 'world': return game && s.shareWorld;
      case 'hotfix': return game && s.shareHotfixes;
      case 'sync': return this.syncAllowed();
      case 'combatProfile': return this.profilesEnabled();
      case 'ah': return true; // retired, discarded locally
      default: return false;
    }
  }

  send(job) {
    if (job.kind === 'combatProfile') {
      if (!this.profilesEnabled() || job.key !== this.settings.combatKey)
        return Promise.reject(Object.assign(new Error('Combat profile sharing stopped'), { status: 410 }));
      return this.api.call('POST', '/api/sync/combat', job.data);
    }
    if (job.kind === 'rawlog') {
      let data;
      try {
        data = fs.readFileSync(job.path).toString('base64');
      } catch (_) {
        return Promise.reject(Object.assign(new Error('the part is gone'), { status: 410 }));
      }
      // The site keeps no more for now (507): dropped, not tried again and again.
      return this.api.uploadCombatLog(job, data).catch(e => {
        throw e.status === 507 ? Object.assign(e, { status: 410 }) : e;
      });
    }
    if (job.kind === 'raid') {
      const { token, base } = this.api;
      const privateOnly = () => this.settings.raidVisibility === 'private' && job.body.visibility !== 'private';
      if (privateOnly()) {
        // An incomplete public report cannot safely be completed as a private one.
        delete job.raidId;
        job.body.visibility = 'private';
      }
      return this.api.uploadRaid(job, file => fs.readFileSync(file), () => {
        if (token !== this.api.token || base !== this.api.base || !this.canUpload(job) || privateOnly())
          throw new Error('Raid upload paused after a settings change');
      });
    }
    if (job.kind === 'wdb') {
      let data;
      try {
        data = zlib.gzipSync(fs.readFileSync(job.file)).toString('base64');
      } catch (e) {
        // The game cleared its cache meanwhile: nothing to send, ever.
        return Promise.reject(Object.assign(new Error('the file is gone'), { status: 410 }));
      }
      if (data.length > 10 * 1024 * 1024)
        return Promise.reject(Object.assign(new Error('larger than the site takes (10 MB packed)'), { status: 413 }));
      return this.api.uploadWdb(job.wdb, data); // job.name is the queue's own file name
    }
    // Auction house prices queued by an earlier version: the site reads Blizzard's now.
    if (job.kind === 'ah') return Promise.reject(Object.assign(new Error('no longer sent'), { status: 410 }));
    if (job.kind === 'play') return this.api.uploadPlay(job.data);
    if (job.kind === 'sync') return this.api.uploadExport(job.character, job.text, job.at);
    if (job.kind === 'hotfix')
      return this.api.uploadHotfixes(zlib.gzipSync(fs.readFileSync(job.file)).toString('base64'));
    if (job.kind === 'log') return this.api.uploadReport(job.title, this.settings.hideNames ? anonymize(job.report) : job.report);
    return this.api.uploadGameData(job.data);
  }

  queued(e) {
    if (e.type === 'invalid') return this.status('An unreadable upload was set aside in the queue folder.', 'warn');
    if (e.type === 'sent' && e.job.kind === 'world' && e.job.sent) {
      // On the site: the addon may start afresh when that collection is full (the latest 20 kept).
      this.settings.worldSent = [...(this.settings.worldSent || []).filter(k => k !== e.job.sent), e.job.sent].slice(-20);
      this.save();
      if (this.appInfo) this.tellAddon(this.appInfo);
    }
    if ((e.type === 'sent' || e.type === 'dropped') && e.job.kind === 'rawlog') {
      try {
        fs.unlinkSync(e.job.path);
      } catch (_) {}
      if (e.type === 'sent') this.status(`${e.job.title} shared. Thank you!`, 'ok');
      return;
    }
    if ((e.type === 'sent' || e.type === 'dropped') && e.job.kind === 'raid' && e.job.dir)
      fs.rmSync(e.job.dir, { recursive: true, force: true });
    if (e.type === 'sent' && e.job.kind === 'raid')
      this.status(`Published: ${e.job.title} (${this.settings.apiBase}/raid.html?report=${e.job.raidId})`, 'ok');
    else if (e.type === 'sent')
      this.status(
        e.job.kind === 'log'
          ? `Uploaded: ${e.job.title}`
          : e.job.kind === 'hotfix'
            ? 'Game hotfixes shared. Thank you!'
            : e.job.kind === 'wdb'
              ? `Game cache uploaded: ${e.job.title}`
              : e.job.kind === 'sync'
                ? `${e.job.title}: gear is in the optimizer.`
                : 'World data shared. Thank you!',
        'ok'
      );
    else if (e.type === 'dropped' && e.job.kind === 'hotfix') {
      // Another build than the site's (409): nothing to share, and nothing to tell.
      if (e.error.status !== 409) this.status(`Hotfixes not shared: ${e.error.message}`, 'warn');
    } else if (e.type === 'signed-out') {
      this.status('The site no longer accepts this app: sign in again.', 'error');
      this.settings.token = '';
      this.configureProfiles();
      this.save();
      this.stop();
      this.emit('settings', this.publicSettings());
    } else if (e.type === 'dropped') this.status(`Not uploaded (${e.error.message}): ${e.job.title}`, 'error');
    // Waiting its turn in the server's queue (429) is how it should work: not told.
    else if (e.type === 'retry' && e.error.status !== 429)
      this.status(`Will retry in ${Math.round(e.wait / 1000)} s: ${e.error.message}`, 'warn');
  }
}

module.exports = { Companion, DEFAULTS, EDITABLE };

// The Companion's core without Electron: game folders, world data from SavedVariables,
// following a growing combat log, the upload queue and the whole flow with a fake site.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wow = require('../src/core/wow');
const { gameData } = require('../src/core/savedvars');
const { LogWatcher } = require('../src/core/logwatcher');
const { UploadQueue } = require('../src/core/queue');
const { Companion } = require('../src/core/companion');

// A made-up combat log: the site's tests/fixtures here, test/fixtures in the public fgl-app copy.
const SYNTHETIC = fs.readFileSync(
  [
    path.join(__dirname, '../../tests/fixtures/combatlog/synthetic.txt'),
    path.join(__dirname, 'fixtures/synthetic.txt')
  ].find(f => fs.existsSync(f)),
  'utf8'
);
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fgl-companion-'));

// A WoW folder: World of Warcraft/_classic_/{Logs, WTF/Account/ACC/SavedVariables}.
function install() {
  const root = path.join(temp(), 'World of Warcraft'),
    dir = path.join(root, '_classic_');
  fs.mkdirSync(path.join(dir, 'Logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'WTF', 'Account', 'ACC', 'SavedVariables'), { recursive: true });
  return {
    root,
    logs: path.join(dir, 'Logs'),
    sv: path.join(dir, 'WTF', 'Account', 'ACC', 'SavedVariables', 'GearExport.lua')
  };
}

test('finds the game version folders and the addon file', () => {
  const w = install();
  fs.writeFileSync(w.sv, 'GearExportDB = {}');
  const flavors = wow.flavors(w.root);
  assert.deepStrictEqual(
    flavors.map(f => f.name),
    ['_classic_']
  );
  assert.deepStrictEqual(wow.savedVariables(flavors[0].wtf), [w.sv]);
  assert.ok(wow.candidates('win32', {}).some(p => p.includes('Program Files (x86)')));
  assert.ok(wow.candidates('darwin', {})[0].startsWith('/Applications'));
});

test('reads world data from SavedVariables, and waits for a file still being written', () => {
  assert.strictEqual(
    gameData('GearExportDB = {\n ["gd"] = "V|1|x\\nN|448|Hogger\\t\\"q\\"",\n}'),
    'V|1|x\nN|448|Hogger\t"q"'
  );
  assert.strictEqual(gameData('GearExportDB = {["gd"] = "V|1|x'), null);
  assert.strictEqual(gameData('GearExportDB = {}'), null);
});

test('follows a growing log: old logs are skipped, each fight comes out once', () => {
  const w = install();
  fs.writeFileSync(path.join(w.logs, 'WoWCombatLog-old.txt'), SYNTHETIC);
  const got = [];
  const watcher = new LogWatcher({ dir: w.logs, onFights: f => got.push(...f.map(x => x.name)) });
  watcher.tick();
  assert.deepStrictEqual(got, [], 'a log from before the app is not uploaded');
  // A new log, written in pieces while the app watches.
  const file = path.join(w.logs, 'WoWCombatLog-new.txt'),
    lines = SYNTHETIC.split('\n');
  const future = new Date(Date.now() + 5000);
  for (let i = 0; i < lines.length; i += 37) {
    fs.appendFileSync(file, lines.slice(i, i + 37).join('\n') + (i + 37 < lines.length ? '\n' : ''));
    fs.utimesSync(file, future, future);
    watcher.tick(future.getTime());
  }
  assert.deepStrictEqual(got, ['Ragnaros']);
  watcher.tick(future.getTime() + 60000); // the log went quiet: the trash fight is over
  assert.deepStrictEqual(got, ['Ragnaros', 'Firewalker']);
  watcher.tick(future.getTime() + 120000);
  assert.deepStrictEqual(got, ['Ragnaros', 'Firewalker'], 'once each');
  // After a restart it goes on from where it was.
  const again = new LogWatcher({ dir: w.logs, state: watcher.state, onFights: f => got.push(...f.map(x => x.name)) });
  again.tick(future.getTime() + 180000);
  assert.strictEqual(got.length, 2);
});

test('the queue retries, waits when asked, drops what can never pass, and stops when signed out', async () => {
  let clock = 1000;
  const events = [];
  const answers = [Object.assign(Error('down'), { status: 502 }), { id: 'r1' }];
  const q = new UploadQueue({
    dir: temp(),
    now: () => clock,
    onEvent: e => events.push(e.type),
    send: async job => {
      if (job.kind === 'bad') throw Object.assign(Error('invalid'), { status: 400 });
      if (job.kind === 'limit') throw Object.assign(Error('slow'), { status: 429, data: { retry_after: 30 } });
      if (job.kind === 'gone') throw Object.assign(Error('no'), { status: 401 });
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    }
  });
  q.add({ kind: 'log' });
  await q.run();
  assert.deepStrictEqual(events, ['retry']);
  await q.run();
  assert.deepStrictEqual(events, ['retry'], 'waits before the retry');
  clock += 60000;
  await q.run();
  assert.deepStrictEqual(events, ['retry', 'sent']);
  q.add({ kind: 'bad' });
  await q.run();
  assert.strictEqual(events.at(-1), 'dropped');
  q.add({ kind: 'limit' });
  await q.run();
  assert.strictEqual(q.jobs()[0].next, clock + 30000, '429: as long as the server says');
  clock += 31000;
  q.jobs().forEach(j => fs.unlinkSync(path.join(q.dir, j.name)));
  q.add({ kind: 'gone' });
  await q.run();
  assert.strictEqual(events.at(-1), 'signed-out');
  assert.strictEqual(q.jobs().length, 1, 'kept for after the next sign-in');
});

test('the latest copy replaces a waiting one, and a paced kind does not hold up the others', async () => {
  let clock = 1000;
  const sent = [];
  const q = new UploadQueue({
    dir: temp(),
    now: () => clock++,
    send: async job => {
      if (job.kind === 'ah' && sent.some(j => j.kind === 'ah'))
        throw Object.assign(Error('Queued'), { status: 429, data: { retry_after: 20 } });
      sent.push(job);
      return {};
    }
  });
  // The auction house file changed five times while the queue waited: sent once.
  for (let i = 0; i < 5; i++) q.add({ kind: 'ah', file: 'AppData.lua' });
  q.add({ kind: 'sync', character: 'Brack-Living Flame', at: 1 });
  q.add({ kind: 'sync', character: 'Brack-Living Flame', at: 2 });
  q.add({ kind: 'world', data: 'a' });
  q.add({ kind: 'world', data: 'b' });
  assert.strictEqual(q.jobs().length, 4, 'one ah, one sync (the newest), every world data');
  assert.strictEqual(q.jobs().find(j => j.kind === 'sync').at, 2);
  await q.run();
  assert.deepStrictEqual(
    sent.map(j => j.kind),
    ['ah', 'sync', 'world', 'world']
  );
  // A second ah upload is paced (429): it waits, the world data behind it still goes.
  q.add({ kind: 'ah', file: 'AppData.lua' });
  q.add({ kind: 'world', data: 'c' });
  await q.run();
  assert.deepStrictEqual(sent.map(j => j.data || j.kind).slice(-1), ['c']);
  assert.strictEqual(q.jobs().length, 1, 'the ah upload waits for its turn');
});

test('jobs an older app queued twice are sent once', async () => {
  const dir = temp();
  for (const n of ['1-a.json', '2-b.json', '3-c.json'])
    fs.writeFileSync(path.join(dir, n), JSON.stringify({ kind: 'ah', file: 'AppData.lua', attempts: 0, next: 0 }));
  const sent = [];
  const q = new UploadQueue({ dir, send: async job => sent.push(job.name) });
  await q.run();
  assert.deepStrictEqual(sent, ['3-c.json']);
});

test('signs in with a code, uploads boss fights and, when allowed, world data', async () => {
  const w = install();
  const calls = [];
  let polls = 0;
  const fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: url.replace('https://example.test', ''), auth: init.headers.Authorization || '', body });
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (url.endsWith('/device/code'))
      return reply(201, {
        device_code: 'd',
        user_code: 'BCDF-GHJK',
        verification_path: '/connect.html?code=BCDF-GHJK',
        interval: 0,
        expires_in: 60
      });
    if (url.endsWith('/device/token'))
      return ++polls < 2
        ? reply(400, { error: 'pending' })
        : reply(200, { token: 'fgld_x', scopes: ['logs', 'gamedata'] });
    if (url.endsWith('/device/me'))
      return reply(200, { email: 'grom@example.org', name: 'Grom', scopes: ['logs', 'gamedata'] });
    if (url.endsWith('/api/logs')) return reply(201, { id: 'r' + calls.length });
    if (url.endsWith('/api/db/submit')) return reply(201, { ok: true });
    return reply(404, {});
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  app.set({ apiBase: 'https://example.test', wowRoot: w.root });
  const shown = [];
  app.on('code', c => shown.push(c.code));
  app.api.waitForApproval = (
    orig => (start, o) =>
      orig.call(app.api, start, { ...o, sleep: async () => {} })
  )(app.api.waitForApproval);
  const account = await app.signIn();
  assert.deepStrictEqual([shown, account.name], [['BCDF-GHJK'], 'Grom']);
  // The log: only the boss fight is uploaded, privately, with the app's token.
  fs.writeFileSync(path.join(w.logs, 'WoWCombatLog-1.txt'), SYNTHETIC);
  app.watcher.tick(Date.now() + 60000);
  await new Promise(r => setTimeout(r, 50));
  await app.queue.run();
  const logs = calls.filter(c => c.url === '/api/logs');
  assert.strictEqual(logs.length, 1);
  assert.strictEqual(logs[0].auth, 'Bearer fgld_x');
  assert.strictEqual(logs[0].body.visibility, 'private');
  assert.deepStrictEqual(
    logs[0].body.report.fights.map(f => f.name),
    ['Ragnaros']
  );
  assert.ok(JSON.stringify(logs[0].body.report).includes('Testwar'));
  // World data: on from the start, not when turned off, and only when it changed.
  app.set({ shareWorld: false });
  fs.writeFileSync(w.sv, 'GearExportDB = {["gd"] = "V|1|x\\nN|448|Hogger"}');
  app.world();
  await app.queue.run();
  assert.strictEqual(calls.filter(c => c.url === '/api/db/submit').length, 0, 'not when turned off');
  app.set({ shareWorld: true, hideNames: true });
  await new Promise(r => setTimeout(r, 50));
  await app.queue.run();
  const world = calls.filter(c => c.url === '/api/db/submit');
  assert.deepStrictEqual(
    world.map(c => c.body.data),
    ['V|1|x\nN|448|Hogger']
  );
  app.world();
  await app.queue.run();
  assert.strictEqual(calls.filter(c => c.url === '/api/db/submit').length, 1, 'unchanged data is not sent again');
  // Played in another game version folder (the launch client's own): shared too.
  const other = path.join(w.root, '_forever_', 'WTF', 'Account', 'ACC', 'SavedVariables');
  fs.mkdirSync(other, { recursive: true });
  fs.mkdirSync(path.join(w.root, '_forever_', 'Logs'));
  fs.writeFileSync(path.join(other, 'GearExport.lua'), 'GearExportDB = {["gd"] = "V|1|y\\nN|66|Tharynn"}');
  app.world();
  await app.queue.run();
  assert.deepStrictEqual(
    calls.filter(c => c.url === '/api/db/submit').map(c => c.body.data),
    ['V|1|x\nN|448|Hogger', 'V|1|y\nN|66|Tharynn']
  );
  // The Pathfinder addon's world data (it records when GearExport is not installed): shared too.
  fs.writeFileSync(
    path.join(other, 'ForeverGearLabPathfinder.lua'),
    'ForeverGearLabPathfinderDB = {}\nForeverGearLabPathfinderRecDB = {["gd"] = "V|1|z\\nN|299|Young Wolf"}'
  );
  app.world();
  await app.queue.run();
  await new Promise(r => setTimeout(r, 50));
  await app.queue.run();
  assert.deepStrictEqual(
    calls
      .filter(c => c.url === '/api/db/submit')
      .map(c => c.body.data)
      .slice(2),
    ['V|1|z\nN|299|Young Wolf']
  );
  // Connected without the permission: nothing sent, and the window says why (once).
  app.settings.account.scopes = ['logs'];
  fs.writeFileSync(path.join(other, 'GearExport.lua'), 'GearExportDB = {["gd"] = "V|1|y\\nN|67|Other"}');
  const lines = [];
  app.on('status', l => lines.push(l));
  app.world();
  app.world();
  await app.queue.run();
  assert.strictEqual(calls.filter(c => c.url === '/api/db/submit').length, 3, 'nothing more');
  assert.strictEqual(lines.filter(l => l.text.includes('without permission')).length, 1);
  app.stop();
});

test("shares the game's hotfix cache when it changed and the game is done writing it", async () => {
  const zlib = require('zlib');
  const w = install();
  const calls = [];
  const fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: url.replace('https://example.test', ''), body });
    const status = body?.data === 'other-build' ? 409 : 201;
    return { ok: status < 400, status, json: async () => ({}) };
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  app.set({ apiBase: 'https://example.test', wowRoot: w.root });
  assert.strictEqual(app.settings.shareHotfixes, false, 'off until the player turns it on');
  Object.assign(app.settings, { token: 'fgld_x', account: { scopes: ['logs', 'gamedata'] } });
  app.api.token = 'fgld_x';
  const dir = path.join(w.root, '_classic_', 'Cache', 'ADB', 'enUS');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'DBCache.bin');
  const write = (bytes, ageMs) => {
    fs.writeFileSync(file, bytes);
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(file, t, t);
  };
  // world() starts the queue itself: let that run finish before looking.
  const flush = async () => {
    await new Promise(r => setTimeout(r, 30));
    await app.queue.run();
  };
  const sent = () =>
    calls
      .filter(c => c.url === '/api/db/hotfixes')
      .map(c => zlib.gunzipSync(Buffer.from(c.body.data, 'base64')).toString());
  write('XFTH first', 120e3);
  app.world();
  await flush();
  assert.deepStrictEqual(sent(), [], 'not while it is off');
  app.settings.shareHotfixes = true;
  app.settings.shareWorld = false; // the two settings are separate
  write('XFTH first', 1000);
  app.world();
  await flush();
  assert.deepStrictEqual(sent(), [], 'not while the game may still be writing it');
  write('XFTH first', 120e3);
  app.world();
  await flush();
  assert.deepStrictEqual(sent(), ['XFTH first']);
  write('XFTH first', 90e3); // touched, same bytes
  app.world();
  await flush();
  assert.deepStrictEqual(sent(), ['XFTH first'], 'the same cache is not sent again');
  write('XFTH second', 120e3);
  app.world();
  await flush();
  assert.deepStrictEqual(sent(), ['XFTH first', 'XFTH second']);
  // Not once it is turned off again.
  app.settings.shareHotfixes = false;
  write('XFTH third', 120e3);
  app.world();
  await flush();
  assert.strictEqual(sent().length, 2);
  app.stop();
});

test('the window may change every setting it shows, never the token or the app state', () => {
  const { EDITABLE } = require('../src/core/companion');
  for (const k of [
    'autoUpdateAddon',
    'autoUpdateApp',
    'startAtLogin',
    'startMinimized',
    'shareWorld',
    'sharePlay',
    'shareHotfixes',
    'uploadLogs',
    'shareLogs',
    'flavor'
  ])
    assert.ok(EDITABLE.includes(k), k);
  for (const k of ['token', 'account', 'log', 'world', 'play', 'hotfix', 'wowRoot', 'appAutoTried'])
    assert.ok(!EDITABLE.includes(k), k);
  // Every toggle the window draws (data-key or its own id) is editable.
  const ui = fs.readFileSync(path.join(__dirname, '../src/app/renderer.js'), 'utf8');
  for (const m of ui.matchAll(/toggle\('(\w+)'/g)) if (m[1] !== 'raidPublic') assert.ok(EDITABLE.includes(m[1]), m[1]);
  for (const m of ui.matchAll(/companion\.set\(\{ (\w+):/g)) assert.ok(EDITABLE.includes(m[1]), m[1]);
});

test('how the app starts: on and minimized by default, kept, and changing it does not restart the watcher', () => {
  const dir = temp();
  const app = new Companion({ dataDir: dir, fetch: async () => ({}), platform: 'darwin' });
  assert.deepStrictEqual([app.settings.startAtLogin, app.settings.startMinimized], [true, true]);
  let restarts = 0;
  app.restart = () => restarts++;
  app.set({ startAtLogin: false, startMinimized: false });
  assert.strictEqual(restarts, 0);
  app.set({ bossesOnly: false });
  assert.strictEqual(restarts, 1);
  // What the player chose is kept.
  const again = new Companion({ dataDir: dir, fetch: async () => ({}), platform: 'darwin' });
  assert.deepStrictEqual([again.settings.startAtLogin, again.settings.startMinimized], [false, false]);
  assert.strictEqual(again.publicSettings().startMinimized, false);
});

test('an install from when starting with the computer was off by default has it turned on once', () => {
  const dir = temp();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ token: 't', startAtLogin: false, startMinimized: false })
  );
  const app = new Companion({ dataDir: dir, fetch: async () => ({}), platform: 'win32' });
  assert.deepStrictEqual([app.settings.startAtLogin, app.settings.startMinimized], [true, true]);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).startAtLogin, true);
  app.set({ startAtLogin: false });
  const again = new Companion({ dataDir: dir, fetch: async () => ({}), platform: 'win32' });
  assert.strictEqual(again.settings.startAtLogin, false);
  assert.strictEqual(again.settings.token, 't');
});

test('a raid night becomes one report: summary, each fight in parts, the guild from the addon', async () => {
  const w = install();
  const calls = [];
  const fetch = async (url, init) => {
    const raw = init.headers['Content-Type'] === 'application/octet-stream';
    const body = init.body && !raw ? JSON.parse(init.body) : null;
    calls.push({
      url: url.replace('https://example.test', ''),
      auth: init.headers.Authorization || '',
      body,
      bytes: raw ? init.body.length : 0
    });
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (url.endsWith('/api/raids')) return reply(201, { id: 'abcdef0123456789', partSize: 1000 });
    if (url.includes('/parts/')) return reply(200, { received: 1 });
    if (url.endsWith('/complete')) return reply(200, { id: 'abcdef0123456789', status: 'ready' });
    return reply(404, {});
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  app.set({ apiBase: 'https://example.test', wowRoot: w.root, shareWorld: false });
  app.settings.token = 'fgld_x';
  app.api.token = 'fgld_x';
  app.settings.account = { email: 'grom@example.org', scopes: ['logs', 'raids'] };
  app.settings.raidConsent = true; // the player ticked the box in the window
  fs.writeFileSync(w.sv, 'GearExportDB = {\n["guilds"] = {\n["Testwar-Forever"] = "Nightfall Raiders",\n},\n}');
  app.restart();
  const zone = '10/27/2026 20:59:00.0000-4  ZONE_CHANGE,409,"Molten Core",9\n';
  fs.writeFileSync(path.join(w.logs, 'WoWCombatLog-1.txt'), zone + SYNTHETIC);
  app.watcher.tick(Date.now() + 60000);
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(calls.filter(c => c.url === '/api/logs').length, 0, 'no private analyses for a raid');
  await app.close();
  // The queue is already sending in the background: wait until it is empty.
  for (let i = 0; i < 100 && app.queue.jobs().length; i++) await new Promise(r => setTimeout(r, 20));
  const made = calls.find(c => c.url === '/api/raids');
  assert.ok(made, 'the report was created');
  assert.strictEqual(made.auth, 'Bearer fgld_x');
  assert.deepStrictEqual(
    [made.body.type, made.body.raid, made.body.guild, made.body.visibility, made.body.keep],
    ['raid', 'Molten Core', 'Nightfall Raiders', 'public', false]
  );
  assert.deepStrictEqual(
    made.body.summary.fights.map(f => f.name),
    ['Ragnaros', 'Firewalker']
  );
  assert.ok(JSON.stringify(made.body.summary).includes('Healbot-Forever'), 'names are shown');
  const parts = calls.filter(c => c.url.includes('/parts/'));
  const sizes = Object.fromEntries(made.body.fights.map(f => [f.id, f.bytes]));
  for (const f of made.body.fights)
    assert.strictEqual(
      parts.filter(p => p.url.includes('/fights/' + f.id + '/')).reduce((s, p) => s + p.bytes, 0),
      sizes[f.id],
      'every byte of ' + f.id + ' sent'
    );
  assert.ok(calls.some(c => c.url === '/api/raids/abcdef0123456789/complete'));
  assert.deepStrictEqual(fs.readdirSync(path.join(app.dataDir, 'raids')), [], 'its files are gone after publishing');
});

test('raid reports wait for the player to agree to names and events being published', () => {
  const app = new Companion({
    dataDir: temp(),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform: 'darwin'
  });
  app.settings.account = { email: 'grom@example.org', scopes: ['logs', 'raids'] };
  assert.strictEqual(app.raidsAllowed(), false, 'off until the box is ticked');
  app.settings.raidConsent = true;
  assert.strictEqual(app.raidsAllowed(), true);
});

// --- updates (src/core/updates.js) ---
const zlib = require('zlib');
const crypto = require('crypto');
const { Versions, Zip, AddonUpdate, AppUpdate } = require('../src/core/updates');

// A small zip, as tools/package_addon.py makes it: GearExport/<file>, deflated.
function zipOf(files) {
  const locals = [],
    central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(text)),
      n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(text.length, 22);
    local.writeUInt16LE(n.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(text.length, 24);
    dir.writeUInt16LE(n.length, 28);
    dir.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(dir, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const site = routes => async url => {
  const body = routes[new URL(url).pathname];
  if (body === undefined) return { ok: false, status: 404 };
  return {
    ok: true,
    status: 200,
    json: async () => body,
    arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)))
  };
};

test('versions compare part by part', () => {
  assert.ok(Versions.newer('0.11', '0.9'));
  assert.ok(Versions.newer('0.1.12', '0.1.9'));
  assert.ok(!Versions.newer('0.10', '0.10'));
  assert.ok(Versions.newer('0.1', ''));
  assert.deepStrictEqual(
    Zip.entries(zipOf({ 'GearExport/a.txt': 'hello' })).map(e => [e.name, e.data.toString()]),
    [['GearExport/a.txt', 'hello']]
  );
});

test('the addon is checked and updated in Interface/AddOns, nothing outside its folder', async () => {
  const dir = path.join(temp(), '_classic_');
  const folder = AddonUpdate.folder(dir);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'GearExport.toc'), '## Title: GearExport\n## Version: 0.10\n');
  fs.writeFileSync(path.join(folder, 'old.lua'), 'old');
  const zip = zipOf({
    'GearExport/GearExport.toc': '## Version: 0.11\n',
    'GearExport/GearExport.lua': '-- new',
    '../evil.lua': 'x'
  });
  const updater = new AddonUpdate({
    base: 'https://example.org',
    fetch: site({ '/downloads/GearExport.version.json': { version: '0.11' }, '/api/dl/addon-update': zip })
  });
  assert.deepStrictEqual(await updater.check(dir), { installed: '0.10', latest: '0.11', update: true });
  assert.strictEqual(await updater.install(dir), '0.11');
  assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['GearExport.lua', 'GearExport.toc'], 'the old files are gone');
  assert.ok(!fs.existsSync(path.join(dir, 'Interface', 'evil.lua')));
  assert.strictEqual((await updater.check(dir)).update, false);
});

test('the addon is updated by itself in every game version folder that has it', async () => {
  const root = path.join(temp(), 'World of Warcraft');
  const make = (name, version, at) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'Logs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'WTF'), { recursive: true });
    if (version) {
      fs.mkdirSync(AddonUpdate.folder(dir), { recursive: true });
      fs.writeFileSync(path.join(AddonUpdate.folder(dir), 'GearExport.toc'), '## Version: ' + version + '\n');
    }
    const t = new Date(at);
    for (const p of [path.join(dir, 'Logs'), path.join(dir, 'WTF')]) fs.utimesSync(p, t, t);
    return dir;
  };
  const beta = make('_classic_beta_', '0.12', '2026-11-01'),
    launch = make('_forever_', '0.12', '2026-11-05'),
    other = make('_retail_', '', '2026-10-01');
  const zip = zipOf({ 'GearExport/GearExport.toc': '## Version: 0.13\n', 'GearExport/GearExport.lua': '-- new' });
  const app = new Companion({
    dataDir: temp(),
    platform: 'win32',
    fetch: site({ '/downloads/GearExport.version.json': { version: '0.13' }, '/api/dl/addon-update': zip })
  });
  app.settings.wowRoot = root;
  assert.strictEqual(app.folders().flavor, '_forever_', 'the folder the game used last is watched');
  const installed = [];
  app.on('addonInstalled', e => installed.push(e));
  const found = await app.checkAddon();
  assert.deepStrictEqual([AddonUpdate.installed(beta), AddonUpdate.installed(launch)], ['0.13', '0.13']);
  assert.strictEqual(AddonUpdate.installed(other), '', 'a folder without the addon is left alone');
  assert.deepStrictEqual(installed, [{ version: '0.13', auto: true }]);
  assert.strictEqual(found.update, false);
  assert.strictEqual(found.installed, '0.13');
  assert.ok(found.checkedAt > 0);

  // Off: only found, installed when the player presses Update.
  app.set({ autoUpdateAddon: false });
  fs.writeFileSync(path.join(AddonUpdate.folder(launch), 'GearExport.toc'), '## Version: 0.12\n');
  const waiting = await app.checkAddon();
  assert.deepStrictEqual([waiting.update, waiting.folders], [true, ['_forever_']]);
  assert.strictEqual(AddonUpdate.installed(launch), '0.12');
  assert.strictEqual((await app.installAddon()).update, false);
  assert.strictEqual(AddonUpdate.installed(launch), '0.13');
});

test('ForeverGearLab Pathfinder: a beta, offered, installed only when chosen, then kept up to date', async () => {
  const root = path.join(temp(), 'World of Warcraft');
  const make = name => {
    const dir = path.join(root, name);
    for (const d of ['Logs', 'WTF']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    return dir;
  };
  const dir = make('_forever_');
  const PF = AddonUpdate.PATHFINDER;
  const addons = d => path.join(d, 'Interface', 'AddOns');
  let latest = '0.1.0-beta';
  const zip = v =>
    zipOf({
      'ForeverGearLabPathfinder/ForeverGearLabPathfinder.toc': '## Version: ' + v + '\n',
      'ForeverGearLabPathfinder/Libs/AceGUI-3.0/widgets/AceGUIWidget-DropDown-Items.lua': '-- lib',
      'ForeverGearLabPathfinder_Guides/ForeverGearLabPathfinder_Guides.toc': '## Title: Guides\n',
      'ForeverGearLabPathfinder_Recipes/Recipes_185.lua': '-- recipes',
      'ForeverGearLabPathfinder_Dev/Dev.lua': '-- private',
      'ForeverGearLabPathfinder/../../evil.lua': 'x',
      'GearExport/GearExport.toc': 'not this one'
    });
  let asked = 0;
  const fetch = async url => {
    if (url.endsWith('/downloads/ForeverGearLabPathfinder.version.json'))
      return { ok: true, status: 200, json: async () => ({ version: latest, beta: true }) };
    if (url.endsWith('/api/dl/pathfinder-update')) {
      asked++;
      const b = zip(latest);
      return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const app = new Companion({ dataDir: temp(), platform: 'win32', fetch });
  app.settings.wowRoot = root;
  // Not installed: only offered (as a beta), even with automatic updates on.
  const offered = await app.checkPathfinder();
  assert.deepStrictEqual(
    [offered.installed, offered.latest, offered.beta, offered.update],
    ['', '0.1.0-beta', true, false]
  );
  assert.strictEqual(asked, 0, 'nothing downloaded without the player choosing it');
  // The player presses Install: its folders and subfolders, nothing else.
  const done = await app.installPathfinder();
  assert.strictEqual(done.installed, '0.1.0-beta');
  assert.deepStrictEqual(fs.readdirSync(addons(dir)).sort(), [...PF.parts].sort());
  assert.ok(
    fs.existsSync(path.join(addons(dir), PF.folder, 'Libs', 'AceGUI-3.0', 'widgets', 'AceGUIWidget-DropDown-Items.lua'))
  );
  assert.ok(!fs.existsSync(path.join(root, 'evil.lua')) && !fs.existsSync(path.join(dir, 'Interface', 'evil.lua')));
  // A new version: updated by itself.
  latest = '0.2.0-beta';
  const after = await app.checkPathfinder();
  assert.deepStrictEqual([after.installed, after.update], ['0.2.0-beta', false]);

  // A test version under an earlier name (with a higher number) counts as having it: replaced by
  // this one, and the old folders are removed so the game does not load both.
  const old = make('_classic_');
  for (const [folder, version] of [
    ['ForeverGearPathfinder', '2.0.1-beta'],
    ['ForeverGearPathfinder_Guides', ''],
    ['ForeverCompletionist', '1.12.0']
  ]) {
    fs.mkdirSync(path.join(addons(old), folder), { recursive: true });
    fs.writeFileSync(path.join(addons(old), folder, folder + '.toc'), version ? '## Version: ' + version + '\n' : '');
  }
  await app.checkPathfinder();
  assert.strictEqual(AddonUpdate.installed(old, PF), '0.2.0-beta');
  assert.deepStrictEqual(fs.readdirSync(addons(old)).sort(), [...PF.parts].sort());
});

test('the app finds its installer and checks the download', async () => {
  const exe = Buffer.from('installer bytes');
  const sha256 = crypto.createHash('sha256').update(exe).digest('hex');
  const latest = { version: '0.1.40', files: { 'win-x64': { name: 'ForeverGearLab-Companion-win-x64.exe', sha256 } } };
  const make = body =>
    new AppUpdate({
      base: 'https://example.org',
      version: '0.1.39',
      platform: 'win32',
      arch: 'x64',
      fetch: site({
        '/downloads/companion/latest.json': latest,
        '/api/dl/companion-update-win-x64': body
      })
    });
  const found = await make(exe).check();
  assert.strictEqual(found.update, true);
  const file = await make(exe).download(found.file, temp());
  assert.strictEqual(fs.readFileSync(file).toString(), 'installer bytes');
  await assert.rejects(make(Buffer.from('tampered')).download(found.file, temp()), /checksum/);
  const mac = new AppUpdate({ base: 'x', version: '0.1.39', platform: 'darwin', arch: 'arm64', fetch: site({}) });
  assert.strictEqual(mac.key(), 'mac-arm64');
});

test('a Mac build that did not run: Macs keep their version under "older"', async () => {
  const latest = {
    version: '0.1.215',
    files: { 'win-x64': { name: 'w.exe', sha256: 'a', version: '0.1.215' } },
    older: { 'mac-arm64': { name: 'm.dmg', sha256: 'b', version: '0.1.212' } }
  };
  const check = (version, platform, arch) =>
    new AppUpdate({ base: 'https://example.org', version, platform, arch, fetch: site({ '/downloads/companion/latest.json': latest }) }).check();
  assert.strictEqual((await check('0.1.212', 'darwin', 'arm64')).update, false, 'not the same Mac version again');
  assert.deepStrictEqual(
    [(await check('0.1.210', 'darwin', 'arm64')).update, (await check('0.1.210', 'darwin', 'arm64')).latest],
    [true, '0.1.212']
  );
  assert.strictEqual((await check('0.1.212', 'win32', 'x64')).update, true);
});

// --- start with the computer (src/core/loginitem.js) ---
const { LoginItem } = require('../src/core/loginitem');
function fakeApp(state) {
  const app = {
    written: [],
    setLoginItemSettings: s => app.written.push(s),
    getLoginItemSettings: opts => ({ ...state, asked: opts })
  };
  return app;
}
test('login item: the setting is written at every start, never switched off by the system state', () => {
  const app = fakeApp({ openAtLogin: false });
  const item = new LoginItem(app, 'win32');
  const settings = { startAtLogin: true, startMinimized: true };
  item.apply(settings);
  assert.deepStrictEqual(app.written[0], { openAtLogin: true, openAsHidden: true, args: ['--hidden'] });
  assert.strictEqual(settings.startAtLogin, true);
  assert.strictEqual(item.status(settings).problem, 'failed');
  assert.strictEqual(new LoginItem(fakeApp({}), 'linux').status(settings).supported, false);
});
test('login item: hidden only when the computer started it with "Start minimized"', () => {
  const on = { startMinimized: true };
  assert.strictEqual(LoginItem.openedHidden(['app.exe', '--hidden'], on, 'win32'), true);
  assert.strictEqual(LoginItem.openedHidden(['app.exe'], on, 'win32'), false, 'opened by hand');
  assert.strictEqual(LoginItem.openedHidden(['app.exe', '--hidden'], { startMinimized: false }, 'win32'), false);
  assert.strictEqual(LoginItem.openedHidden(['App'], on, 'darwin', { wasOpenedAtLogin: true }), true);
  assert.strictEqual(LoginItem.openedHidden(['App'], on, 'darwin', {}), false);
});
test('login item: macOS approval and Windows Startup apps are reported with their settings page', () => {
  const mac = new LoginItem(fakeApp({ openAtLogin: false, status: 'requires-approval' }), 'darwin');
  const st = mac.status({ startAtLogin: true });
  assert.strictEqual(st.problem, 'approval');
  assert.match(st.page, /LoginItems/);
  assert.strictEqual(
    new LoginItem(fakeApp({ openAtLogin: true, status: 'enabled' }), 'darwin').status({ startAtLogin: true }).problem,
    null
  );
  const win = new LoginItem(fakeApp({ openAtLogin: true, executableWillLaunchAtLogin: false }), 'win32');
  assert.strictEqual(win.status({ startAtLogin: true }).problem, 'disabled');
  assert.strictEqual(win.status({ startAtLogin: false }).problem, null);
});

test('gear sync: each character goes up once per logout, plans come back as Plans.lua', async () => {
  const w = install();
  const addon = path.join(w.root, '_classic_', 'Interface', 'AddOns', 'GearExport');
  fs.mkdirSync(addon, { recursive: true });
  fs.writeFileSync(path.join(addon, 'GearExport.toc'), '## Version: 0.39\n');
  const calls = [];
  let plans = {};
  const fetch = async (url, init) => {
    calls.push({ url: url.replace('https://example.test', ''), body: init.body ? JSON.parse(init.body) : null });
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (url.endsWith('/api/sync/exports')) return reply(201, { ok: true, saved: true });
    if (url.endsWith('/api/sync/plans')) return reply(200, { plans });
    return reply(404, {});
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  // syncGear starts the queue itself: wait until that run is done, then run it once more.
  const drain = async () => {
    while (app.queue.busy) await new Promise(r => setTimeout(r, 5));
    await app.queue.run();
  };
  Object.assign(app.settings, {
    apiBase: 'https://example.test',
    token: 'fgld_x',
    wowRoot: w.root,
    shareWorld: false,
    account: { scopes: ['sync'] }
  });
  app.api.base = 'https://example.test';
  app.api.token = 'fgld_x';
  fs.writeFileSync(
    w.sv,
    'GearExportDB = {["sync"] = "Brack-Living Flame\\t1700000000\\tGEZ1:QUJD\\nZug-Living Flame\\t1700000100\\tGEZ1:REVG"}'
  );
  await app.syncGear(0);
  await drain();
  const sent = () => calls.filter(c => c.url === '/api/sync/exports').map(c => [c.body.character, c.body.at]);
  assert.deepStrictEqual(sent().sort(), [
    ['Brack-Living Flame', 1700000000],
    ['Zug-Living Flame', 1700000100]
  ]);
  // Nothing new in the file: nothing sent again. A new logout of one character: that one only.
  await app.syncGear(1000);
  await drain();
  assert.strictEqual(sent().length, 2);
  fs.writeFileSync(w.sv, 'GearExportDB = {["sync"] = "Brack-Living Flame\\t1700000500\\tGEZ1:QUJE"}');
  await app.syncGear(2000);
  await drain();
  assert.deepStrictEqual(sent()[2], ['Brack-Living Flame', 1700000500]);
  // A plan from the optimizer: written into the addon's folder, escaped, and only when it changed.
  plans = { 'Brack-Living Flame': { plan: 'QUJD', at: 9 }, 'Evil"]]-x': { plan: 'a"\n', at: 1 } };
  await app.syncGear(200000);
  const file = path.join(addon, 'Plans.lua');
  const lua = fs.readFileSync(file, 'utf8');
  assert.ok(lua.includes('["Brack-Living Flame"] = {at = 9, plan = "QUJD"},'));
  assert.ok(lua.includes('["Evil\\034]]-x"] = {at = 1, plan = "a\\034\\010"},'));
  const stamp = fs.statSync(file).mtimeMs;
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(await app.fetchPlans(), 0, 'unchanged plans are not written again');
  assert.strictEqual(fs.statSync(file).mtimeMs, stamp);
  // Connected before gear sync: nothing is sent, and the window says why once.
  app.settings.account.scopes = ['logs'];
  const lines = [];
  app.on('status', l => lines.push(l));
  fs.writeFileSync(w.sv, 'GearExportDB = {["sync"] = "Brack-Living Flame\\t1700000900\\tGEZ1:QUJF"}');
  await app.syncGear(400000);
  await app.syncGear(600000);
  await drain();
  assert.strictEqual(sent().length, 3);
  assert.strictEqual(lines.filter(l => l.text.includes('Gear sync is off')).length, 1);
  app.stop();
});

test("the game's WDB cache goes up with world data sharing on, once the game is done writing it", async () => {
  const w = install();
  const wdb = path.join(w.root, '_classic_', 'Cache', 'WDB', 'enUS');
  fs.mkdirSync(wdb, { recursive: true });
  const header = Buffer.concat([Buffer.from('TSQW'), Buffer.from([1, 2, 0, 0]), Buffer.from('SUne'), Buffer.alloc(8)]);
  fs.writeFileSync(path.join(wdb, 'questcache.wdb'), Buffer.concat([header, Buffer.from('Kill 10 Kobolds\0')]));
  fs.writeFileSync(path.join(wdb, 'notes.txt'), 'not a cache file');
  const calls = [];
  const me = { email: 'p@example.test', scopes: ['gamedata'], owner: false }; // any player
  const fetch = async (url, init) => {
    calls.push({ url: url.replace('https://example.test', ''), body: init.body ? JSON.parse(init.body) : null });
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (url.endsWith('/api/armory/device/me')) return reply(200, me);
    if (url.endsWith('/api/db/wdb')) return reply(201, { ok: true });
    return reply(404, {});
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  Object.assign(app.settings, { apiBase: 'https://example.test', token: 'fgld_x', wowRoot: w.root, account: me });
  app.api.base = 'https://example.test';
  app.api.token = 'fgld_x';
  const later = Date.now() + 120e3;
  app.settings.shareWorld = false;
  assert.strictEqual(app.wdbCache(later), 0, 'world data sharing off: nothing');
  app.settings.shareWorld = true;
  app.settings.account = { ...me, scopes: ['logs'] };
  assert.strictEqual(app.wdbCache(later), 0, 'connected without the gamedata permission: nothing');
  // What the account may do is asked again at every start: the permission is there now.
  await app.refreshAccount();
  assert.deepStrictEqual(app.settings.account.scopes, ['gamedata']);
  assert.strictEqual(app.wdbCache(Date.now()), 0, 'the game may still be writing it');
  assert.strictEqual(app.wdbCache(later), 1);
  while (app.queue.busy) await new Promise(r => setTimeout(r, 5));
  await app.queue.run();
  const sent = calls.filter(c => c.url === '/api/db/wdb');
  assert.deepStrictEqual(
    sent.map(c => c.body.name),
    ['questcache.wdb']
  );
  const zlib = require('zlib');
  assert.ok(zlib.gunzipSync(Buffer.from(sent[0].body.data, 'base64')).toString().includes('Kill 10 Kobolds'));
  assert.strictEqual(app.wdbCache(later + 1000), 0, 'unchanged: not sent again');
  app.stop();
});

test('saved variables the site asks for go up for the head admin only, once per change', async () => {
  const w = install();
  const dev = path.join(path.dirname(w.sv), 'ForeverGearLabPathfinder_Dev.lua');
  fs.writeFileSync(dev, 'ForeverGearLabPathfinderDevDB = { ["upload"] = { ["markers"] = "x" } }');
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: url.replace('https://example.test', ''), body: init.body ? JSON.parse(init.body) : null });
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (url.endsWith('/api/db/share-file')) return reply(201, { ok: true, added: 1 });
    return reply(404, {});
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  const player = { email: 'p@example.test', scopes: ['gamedata'], owner: false, shareFiles: [] };
  Object.assign(app.settings, { apiBase: 'https://example.test', token: 'fgld_x', wowRoot: w.root, account: player });
  app.api.base = 'https://example.test';
  app.api.token = 'fgld_x';
  assert.strictEqual(await app.shareFiles(), 0, 'any other account: nothing');
  app.settings.account = { ...player, owner: true, shareFiles: ['ForeverGearLabPathfinder_Dev.lua'] };
  assert.strictEqual(await app.shareFiles(), 1);
  const sent = calls.filter(c => c.url === '/api/db/share-file');
  assert.deepStrictEqual(sent[0].body.file, 'ForeverGearLabPathfinder_Dev.lua');
  assert.ok(sent[0].body.data.includes('["markers"]'));
  assert.strictEqual(await app.shareFiles(), 0, 'unchanged: not sent again');
  fs.writeFileSync(dev, 'ForeverGearLabPathfinderDevDB = { ["upload"] = { ["markers"] = "y" } }');
  assert.strictEqual(await app.shareFiles(), 1, 'after a /reload with changes: sent again');
  app.stop();
});

test("the Pathfinder profession guides the server worked out again go into the game's addon", async () => {
  const w = install();
  const crypto = require('crypto');
  const sha = t => crypto.createHash('sha256').update(Buffer.from(t, 'utf8')).digest('hex');
  const dir = path.join(w.root, '_classic_', 'Interface', 'AddOns', 'ForeverGearLabPathfinder_Guides');
  const newer = 'ForeverGearLabPathfinder:RegisterGuideSource("Professions/Alchemy", [=[\nnew route]=])\n';
  const files = [
    { name: 'Professions_Alchemy.lua', sha256: sha(newer), bytes: newer.length },
    { name: 'Professions_Tailoring.lua', sha256: sha('same'), bytes: 4 },
    { name: 'Professions_Mining.lua', sha256: sha('x'), bytes: 1 }, // not a file this addon has
    { name: '../../GearExport/GearExport.lua', sha256: sha('x'), bytes: 1 } // never outside the folder
  ];
  const calls = [];
  const fetch = async url => {
    calls.push(url.replace('https://example.test', ''));
    const reply = data => ({ ok: true, status: 200, json: async () => data });
    if (url.endsWith('/api/db/pathfinder-guides')) return reply({ files });
    if (url.endsWith('/Professions_Alchemy.lua')) return reply({ name: 'Professions_Alchemy.lua', text: newer });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  Object.assign(app.settings, { apiBase: 'https://example.test', wowRoot: w.root });
  assert.deepStrictEqual(
    await app.syncPathfinderGuides([{ name: '_classic_', dir: path.join(w.root, '_classic_') }]),
    []
  );
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Professions_Alchemy.lua'), 'old route');
  fs.writeFileSync(path.join(dir, 'Professions_Tailoring.lua'), 'same');
  const lines = [];
  app.on('status', l => lines.push(l.text));
  const target = [{ name: '_classic_', dir: path.join(w.root, '_classic_') }];
  assert.deepStrictEqual(await app.syncPathfinderGuides(target), ['Professions_Alchemy.lua']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'Professions_Alchemy.lua'), 'utf8'), newer);
  assert.ok(!fs.existsSync(path.join(dir, 'Professions_Mining.lua')), 'only files the addon has');
  assert.ok(lines.some(t => /Alchemy.*\/reload/.test(t)));
  assert.deepStrictEqual(await app.syncPathfinderGuides(target), [], 'the same again: nothing to write');
  assert.strictEqual(calls.filter(c => c.endsWith('/Professions_Alchemy.lua')).length, 1);
  // A file that does not match its checksum is not written.
  files[0].sha256 = sha('something else');
  fs.writeFileSync(path.join(dir, 'Professions_Alchemy.lua'), 'old route');
  assert.deepStrictEqual(await app.syncPathfinderGuides(target), []);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'Professions_Alchemy.lua'), 'utf8'), 'old route');
});

test("GearExport's dungeon loot from the server goes into the game's addon", async () => {
  const w = install();
  const crypto = require('crypto');
  const sha = t => crypto.createHash('sha256').update(Buffer.from(t, 'utf8')).digest('hex');
  const dir = path.join(w.root, '_classic_', 'Interface', 'AddOns', 'GearExport');
  const newer = 'local _, NS = ...\nNS.DUNGEON_LOOT = {[36] = {{"Sneed", 9, 5195, 4}}}\n';
  const files = [
    { name: 'DungeonLoot.lua', sha256: sha(newer), text: newer },
    { name: 'Other.lua', sha256: sha('x'), text: 'x' }, // not a file this addon has
    { name: '../GearExport.toc', sha256: sha('x'), text: 'x' } // never outside the folder
  ];
  const fetch = async url =>
    url.endsWith('/api/db/gearexport-data')
      ? { ok: true, status: 200, json: async () => ({ files }) }
      : { ok: false, status: 404, json: async () => ({}) };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  Object.assign(app.settings, { apiBase: 'https://example.test', wowRoot: w.root });
  const target = [{ name: '_classic_', dir: path.join(w.root, '_classic_') }];
  assert.deepStrictEqual(await app.syncAddonData(target), [], 'no GearExport installed: nothing');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'GearExport.toc'), '## Version: 0.76\nDungeonLoot.lua\n');
  fs.writeFileSync(path.join(dir, 'DungeonLoot.lua'), 'old');
  const lines = [];
  app.on('status', l => lines.push(l.text));
  assert.deepStrictEqual(await app.syncAddonData(target), ['DungeonLoot.lua']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'DungeonLoot.lua'), 'utf8'), newer);
  assert.ok(!fs.existsSync(path.join(dir, 'Other.lua')), 'only files the addon has');
  assert.ok(lines.some(t => /dungeon loot.*\/reload/.test(t)));
  assert.deepStrictEqual(await app.syncAddonData(target), [], 'the same again: nothing to write');
  files[0].sha256 = sha('something else');
  fs.writeFileSync(path.join(dir, 'DungeonLoot.lua'), 'old');
  assert.deepStrictEqual(await app.syncAddonData(target), [], 'a wrong checksum: not written');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'DungeonLoot.lua'), 'utf8'), 'old');
});

test('the open game is found in the process list, on Windows and on a Mac', async () => {
  const list = out => async () => out;
  assert.equal(await wow.gameRunning('win32', list('"WowClassic.exe","4242","Console"\n')), true);
  assert.equal(await wow.gameRunning('win32', list('"chrome.exe","1","Console"\n')), false);
  assert.equal(
    await wow.gameRunning(
      'darwin',
      list('/Applications/World of Warcraft/_classic_/World of Warcraft Classic.app/x\n')
    ),
    true
  );
  assert.equal(
    await wow.gameRunning('linux', async () => {
      throw new Error('no ps');
    }),
    false
  );
});

// What's new (src/core/changelog.js): shown once after an update, never on a new install.
test('changelog: the entries since the last one shown', () => {
  const { Changelog } = require('../src/core/changelog');
  const dir = temp(),
    file = path.join(dir, 'CHANGELOG.md');
  fs.writeFileSync(
    file,
    '# Changelog\n\nIntro.\n\n## 2026-12-10\n\n- **New.** Two\n  lines.\n\n## 2026-12-01\n\n- Old one.\n'
  );
  assert.deepStrictEqual(Changelog.parse(fs.readFileSync(file, 'utf8')), [
    { id: '2026-12-10', items: ['**New.** Two lines.'] },
    { id: '2026-12-01', items: ['Old one.'] }
  ]);
  const fresh = new Changelog({ file, dataDir: path.join(dir, 'new') });
  assert.deepStrictEqual(fresh.unseen(), [], 'a new install shows nothing');
  assert.strictEqual(fresh.seen(), '2026-12-10');
  const used = path.join(dir, 'used');
  fs.mkdirSync(used);
  fs.writeFileSync(path.join(used, 'settings.json'), '{}');
  const before = new Changelog({ file, dataDir: used });
  assert.deepStrictEqual(
    before.unseen().map(e => e.id),
    ['2026-12-10'],
    'an app used before: the newest once'
  );
  before.markSeen('2026-12-01');
  assert.deepStrictEqual(
    before.unseen().map(e => e.id),
    ['2026-12-10'],
    'what came after the last one shown'
  );
  before.markSeen();
  assert.deepStrictEqual(before.unseen(), []);
  // The changelog shipped with the app reads.
  assert.ok(Changelog.parse(fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8')).length > 0);
});

test('the combat log itself: kept in parts, each byte once, across restarts and logs started over', () => {
  const { LogArchive } = require('../src/core/logarchive');
  const dir = temp(),
    logs = temp();
  const jobs = [];
  const queue = { add: j => jobs.push(j) };
  let now = 1e6;
  const file = path.join(logs, 'WoWCombatLog.txt');
  const text = '12/6 20:00:00.000  COMBAT_LOG_VERSION,20\n' + 'x'.repeat(100) + '\n';
  fs.writeFileSync(file, text);
  const bytes = Buffer.from(text);
  let a = new LogArchive({ dir, queue, part: 64, now: () => now });
  a.add(file, 0, bytes.subarray(0, 50));
  assert.strictEqual(jobs.length, 0, 'not a whole part yet');
  a.add(file, 50, bytes.subarray(50));
  assert.strictEqual(jobs.length, 1, 'a whole part goes up');
  const read = j => require('zlib').gunzipSync(fs.readFileSync(j.path)).toString();
  assert.deepStrictEqual([jobs[0].offset, jobs[0].file, read(jobs[0])], [0, 'WoWCombatLog.txt', text]);
  assert.match(jobs[0].log, /^[0-9a-f]{32}$/);
  // The app starts again and the watcher reads from its older place: nothing is kept twice.
  a = new LogArchive({ dir, queue, part: 64, now: () => now });
  a.add(file, 0, bytes);
  assert.strictEqual(jobs.length, 1);
  fs.appendFileSync(file, 'more\n');
  a.add(file, bytes.length - 10, Buffer.concat([bytes.subarray(-10), Buffer.from('more\n')]));
  assert.strictEqual(jobs.length, 1, 'a small piece waits');
  now += 3 * 60 * 1000;
  a.tick();
  assert.deepStrictEqual([jobs[1].offset, read(jobs[1])], [bytes.length, 'more\n'], 'two quiet minutes: it goes up');
  // A spool left by an app that stopped without flushing goes up at the next start.
  fs.appendFileSync(file, 'tail\n');
  a.add(file, bytes.length + 5, Buffer.from('tail\n'));
  new LogArchive({ dir, queue, part: 64, now: () => now });
  assert.deepStrictEqual([jobs[2].offset, read(jobs[2])], [bytes.length + 5, 'tail\n']);
  // The game starts the log over: another log, from its start.
  fs.writeFileSync(file, '12/7 21:00:00.000  COMBAT_LOG_VERSION,20\n');
  a = new LogArchive({ dir, queue, part: 10, now: () => now });
  a.add(file, 0, fs.readFileSync(file));
  assert.strictEqual(jobs.length, 4);
  assert.notStrictEqual(jobs[3].log, jobs[0].log);
  assert.strictEqual(jobs[3].offset, 0);
});

test('the combat log is shared with the setting and the gamedata permission, analyses or not', async () => {
  const w = install();
  const calls = [];
  let scopes = ['logs', 'gamedata'];
  const fetch = async (url, o) => {
    calls.push({ url: url.replace('https://example.test', ''), body: o.body ? JSON.parse(o.body) : null });
    const reply = (status, data) => ({ ok: status < 300, status, json: async () => data });
    if (url.endsWith('/device/me')) return reply(200, { name: 'Grom', scopes });
    return reply(201, { ok: true });
  };
  const run = async settings => {
    calls.length = 0;
    const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
    app.set({ apiBase: 'https://example.test', wowRoot: w.root, token: 'fgld_x', account: { scopes }, ...settings });
    app.start();
    const log = path.join(w.logs, `WoWCombatLog-${Math.random().toString(36).slice(2)}.txt`);
    fs.writeFileSync(log, SYNTHETIC);
    app.watcher?.tick(Date.now() + 60000);
    app.stop(); // what was read goes up when the app stops
    await new Promise(r => setTimeout(r, 50));
    await app.queue.run();
    return calls.filter(c => c.url === '/api/db/combatlog');
  };
  const shared = await run({});
  assert.strictEqual(shared.length, 1);
  const body = shared[0].body;
  assert.strictEqual(require('zlib').gunzipSync(Buffer.from(body.data, 'base64')).toString(), SYNTHETIC);
  assert.deepStrictEqual([body.offset, /^WoWCombatLog-\w+\.txt$/.test(body.file)], [0, true]);
  assert.strictEqual((await run({ uploadLogs: false })).length, 1, 'shared without the analyses too');
  assert.strictEqual(calls.filter(c => c.url === '/api/logs').length, 0, 'and then no analyses');
  assert.strictEqual((await run({ shareLogs: false })).length, 0, 'not when turned off');
  scopes = ['logs'];
  assert.strictEqual((await run({})).length, 0, 'not without the gamedata permission');
});

test("the addon is told the app's version (Companion.lua), written only when it changes", () => {
  const { AddonUpdate } = require('../src/core/updates');
  const app = new Companion({ dataDir: temp(), fetch: async () => ({}), platform: 'darwin' });
  const flavor = temp();
  fs.mkdirSync(AddonUpdate.folder(flavor), { recursive: true });
  app.addonFolders = () => [{ name: '_classic_', dir: flavor }];
  const file = path.join(AddonUpdate.folder(flavor), 'Companion.lua');
  assert.equal(app.tellAddon({ version: '0.1.181', latest: '0.1.190"]] x', update: true }), 1);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(
    text,
    /GearExportCompanion = \{version = "0.1.181", latest = "0.1.190x", update = true, sharePlay = true, worldSent = \{\}\}/
  );
  assert.equal(app.tellAddon({ version: '0.1.181', latest: '0.1.190"]] x', update: true }), 0, 'unchanged');
  assert.equal(app.tellAddon({ version: '0.1.190', latest: '0.1.190' }), 1);
  assert.match(fs.readFileSync(file, 'utf8'), /update = false/);
  // Pathfinder's folder gets its own, under its own name.
  const pf = path.join(AddonUpdate.folder(flavor, AddonUpdate.PATHFINDER), 'Companion.lua');
  fs.mkdirSync(path.dirname(pf), { recursive: true });
  assert.equal(app.tellAddon({ version: '0.1.181', latest: '0.1.190', update: true }), 2);
  assert.match(
    fs.readFileSync(pf, 'utf8'),
    /ForeverGearLabPathfinderCompanion = \{version = "0.1.181", latest = "0.1.190", update = true, sharePlay = true, worldSent = \{\}\}/
  );
  assert.equal(app.settings.autoUpdateApp, true, 'the app updates itself by default');
  // Turning play sharing off tells Pathfinder at once (it stops recording and clears it).
  app.restart = () => {};
  app.set({ sharePlay: false });
  assert.match(fs.readFileSync(pf, 'utf8'), /sharePlay = false, worldSent = \{\}\}/);
  // A world upload on the site is told to GearExport: a full collection may then start afresh.
  const data = 'V|1|1.60.1.71346|enUS|AbCdEf0123456789|Alliance|0.81|1796900000\nZ|1429|Elwynn Forest';
  assert.equal(Companion.worldKey(data), 'AbCdEf0123456789:1796900000');
  assert.equal(Companion.worldKey('V|1|1.60.1|enUS|AbCdEf0123456789|Alliance'), '', 'an older addon: nothing');
  app.queued({ type: 'sent', job: { kind: 'world', sent: Companion.worldKey(data) } });
  assert.match(fs.readFileSync(file, 'utf8'), /worldSent = \{\["AbCdEf0123456789:1796900000"\] = true\}\}/);
  app.stop?.();
});

test("GearExport's quest play goes up too (it records when Pathfinder is not installed)", async () => {
  const w = install();
  const calls = [];
  const me = { email: 'p@example.test', scopes: ['gamedata'], owner: false };
  const fetch = async (url, init) => {
    calls.push({ url: url.replace('https://example.test', ''), body: init.body ? JSON.parse(init.body) : null });
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (url.endsWith('/api/armory/device/me')) return reply(200, me);
    if (url.endsWith('/api/db/play')) return reply(201, { ok: true });
    return reply(404, {});
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  Object.assign(app.settings, { apiBase: 'https://example.test', token: 'fgld_x', wowRoot: w.root, account: me });
  app.settings.shareWorld = false;
  app.api.base = 'https://example.test';
  app.api.token = 'fgld_x';
  const play = 'S\\tge12\\tcd34\\t100\\tROGUE\\tHuman\\tAlliance\\t12\\tGE 0.82\\n0\\taccept\\t1429\\t25.5\\t78.0\\tq=179';
  fs.writeFileSync(w.sv, `GearExportDB = {\n["play"] = "${play}",\n}`);
  app.world();
  while (app.queue.busy) await new Promise(r => setTimeout(r, 5));
  await app.queue.run();
  const sent = calls.filter(c => c.url === '/api/db/play');
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].body.data.startsWith('S\tge12\tcd34'));
  app.stop?.();
});

test("Pathfinder's quest play goes up when it changed, on by default, never when turned off", async () => {
  const w = install();
  const pf = path.join(path.dirname(w.sv), 'ForeverGearLabPathfinder.lua');
  const calls = [];
  const me = { email: 'p@example.test', scopes: ['gamedata'], owner: false };
  const fetch = async (url, init) => {
    calls.push({ url: url.replace('https://example.test', ''), body: init.body ? JSON.parse(init.body) : null });
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (url.endsWith('/api/armory/device/me')) return reply(200, me);
    if (url.endsWith('/api/db/play')) return reply(201, { ok: true });
    return reply(404, {});
  };
  const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
  assert.strictEqual(app.settings.sharePlay, true, 'on from the start');
  Object.assign(app.settings, { apiBase: 'https://example.test', token: 'fgld_x', wowRoot: w.root, account: me });
  app.api.base = 'https://example.test';
  app.api.token = 'fgld_x';
  const play = 'S\\tab12\\tcd34\\t100\\tWARRIOR\\tDwarf\\tAlliance\\t12\\t0.2.6\\n0\\taccept\\t1429\\t0.4\\t0.6\\tq=33';
  fs.writeFileSync(pf, `ForeverGearLabPathfinderRecDB = {\n["play"] = "${play}",\n}`);
  app.world();
  while (app.queue.busy) await new Promise(r => setTimeout(r, 5));
  await app.queue.run();
  let sent = calls.filter(c => c.url === '/api/db/play');
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].body.data.startsWith('S\tab12\tcd34'));
  assert.ok(sent[0].body.data.includes('\n0\taccept\t1429'));
  app.world();
  await app.queue.run();
  assert.strictEqual(calls.filter(c => c.url === '/api/db/play').length, 1, 'unchanged: not again');
  app.settings.sharePlay = false;
  fs.writeFileSync(
    pf,
    `ForeverGearLabPathfinderRecDB = {\n["play"] = "${play}\\n5\\tlevel\\t1429\\t0.4\\t0.6\\tlevel=13",\n}`
  );
  app.world();
  await app.queue.run();
  assert.strictEqual(calls.filter(c => c.url === '/api/db/play').length, 1, 'not when turned off');
  app.stop();
});

test('older combat logs go up too: a part at a time, each byte once, never before the watcher began', () => {
  const { LogArchive } = require('../src/core/logarchive');
  const dir = temp(),
    logs = temp();
  const jobs = [];
  const queue = { add: j => jobs.push(j) };
  const write = (name, text) => {
    const file = path.join(logs, name);
    fs.writeFileSync(file, text);
    return { file, size: Buffer.byteLength(text) };
  };
  const read = j => require('zlib').gunzipSync(fs.readFileSync(j.path)).toString();
  const old = write('WoWCombatLog-1.txt', '12/1 20:00:00.000  COMBAT_LOG_VERSION,20\n' + 'a'.repeat(110) + '\n');
  const watched = write('WoWCombatLog-2.txt', '12/2 20:00:00.000  COMBAT_LOG_VERSION,20\n' + 'b'.repeat(110) + '\n');
  const before = write('WoWCombatLog-3.txt', '12/3 20:00:00.000  COMBAT_LOG_VERSION,20\n' + 'c'.repeat(110) + '\n');
  let a = new LogArchive({ dir, queue, part: 64 });
  // The watcher began reading the second log at 100; an older app read the third (where from is not known).
  a.add(watched.file, 100, fs.readFileSync(watched.file).subarray(100));
  a.state.upTo[a.idOf(before.file, 0)] = 50;
  a.state.start = Object.fromEntries(Object.entries(a.state.start).filter(([id]) => id !== a.idOf(before.file, 0)));
  a.flush();
  jobs.length = 0;
  const logsNewestFirst = [before, watched, old];
  while (a.backfill(logsNewestFirst)) a = new LogArchive({ dir, queue, part: 64 }); // across restarts too
  const parts = jobs.map(j => [j.file, j.offset, read(j).length]);
  assert.deepStrictEqual(parts, [
    ['WoWCombatLog-2.txt', 0, 64],
    ['WoWCombatLog-2.txt', 64, 36],
    ['WoWCombatLog-1.txt', 0, 64],
    ['WoWCombatLog-1.txt', 64, 64],
    ['WoWCombatLog-1.txt', 128, old.size - 128]
  ]);
  assert.strictEqual(jobs.map(read).filter(t => t.startsWith('12/1')).length, 1);
  assert.strictEqual(a.backfill(logsNewestFirst), false, 'nothing left');
});

test('the app shares older logs in the Logs folder with the setting, one part at a time', async () => {
  const w = install();
  const calls = [];
  const fetch = async (url, o) => {
    calls.push({ url: url.replace('https://example.test', ''), body: o.body ? JSON.parse(o.body) : null });
    const reply = (status, data) => ({ ok: status < 300, status, json: async () => data });
    if (url.endsWith('/device/me')) return reply(200, { name: 'Grom', scopes: ['logs', 'gamedata'] });
    return reply(201, { ok: true });
  };
  const log = path.join(w.logs, 'WoWCombatLog-old.txt');
  fs.writeFileSync(log, SYNTHETIC);
  const hourAgo = new Date(Date.now() - 3600e3);
  fs.utimesSync(log, hourAgo, hourAgo);
  const run = async settings => {
    calls.length = 0;
    const app = new Companion({ dataDir: temp(), fetch, platform: 'darwin' });
    app.set({
      apiBase: 'https://example.test',
      wowRoot: w.root,
      token: 'fgld_x',
      account: { scopes: ['logs', 'gamedata'] },
      ...settings
    });
    app.stop(); // no watcher: it would follow the newest log (the only one here) itself
    const queued = await app.backfillLogs();
    await app.queue.run();
    assert.strictEqual(await app.backfillLogs(), false, 'each log once');
    return [queued, calls.filter(c => c.url === '/api/db/combatlog')];
  };
  const [queued, sent] = await run({});
  assert.strictEqual(queued, true);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(require('zlib').gunzipSync(Buffer.from(sent[0].body.data, 'base64')).toString(), SYNTHETIC);
  assert.strictEqual(sent[0].body.file, 'WoWCombatLog-old.txt');
  assert.deepStrictEqual(await run({ shareLogs: false }), [false, []], 'not when turned off');
});

test('the site not reached is tried again before it is told, an answer from it is told at once', async () => {
  const app = new Companion({ dataDir: temp(), fetch: async () => ({}), platform: 'darwin' });
  app.retryWaits = [0, 0];
  let tries = 0;
  const flaky = async () => {
    if (++tries < 3) throw new TypeError('fetch failed');
    return 'ok';
  };
  assert.strictEqual(await app.reach(flaky), 'ok');
  assert.strictEqual(tries, 3);
  tries = -10;
  await assert.rejects(app.reach(flaky), /could not be reached/);
  assert.strictEqual(tries, -7, 'three tries in all');
  tries = 0;
  await assert.rejects(
    app.reach(async () => {
      tries++;
      throw new Error('HTTP 404');
    }),
    /HTTP 404/
  );
  assert.strictEqual(tries, 1);
});

test('matched fights are on by default for existing installs and stop on opt-out, including a retry', async () => {
  const w = install();
  const dataDir = temp();
  const addon = path.join(w.root, '_classic_', 'Interface', 'AddOns', 'GearExport');
  fs.mkdirSync(addon, { recursive: true });
  const settings = { wowRoot: w.root, token: 'test', account: { scopes: ['gamedata', 'sync'] } };
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings));
  let called = 0, release;
  const app = new Companion({
    dataDir,
    fetch: async (url, options) => {
      called++;
      assert.equal(new URL(url).pathname, '/api/sync/combat');
      assert.deepEqual(JSON.parse(options.body), { id: 'one' });
      await new Promise(resolve => (release = resolve));
      throw Error('offline');
    }
  });
  app.restart = () => {};
  app.configureProfiles();
  assert.equal(app.publicSettings().shareProfiles, true);
  assert.equal(app.publicSettings().matching, true);
  assert.equal(app.publicSettings().combatKey, undefined);
  const local = () => fs.readFileSync(path.join(addon, 'Companion.lua'), 'utf8');
  assert.match(local(), /combatKey = "[a-f0-9]{32}"/);
  const key = app.settings.combatKey;
  app.queue.add({ kind: 'combatProfile', key, data: { id: 'one' } });
  const run = app.queue.run();
  assert.equal(called, 1);
  app.set({ shareProfiles: false });
  assert.doesNotMatch(local(), /combatKey/);
  assert.equal(app.publicSettings().matching, false);
  assert.equal(app.settings.shareLogs, true);
  assert.equal(app.settings.syncGear, true);
  release();
  await run;
  assert.equal(app.queue.jobs().length, 0, 'a failed request must not be requeued after opt-out');
  assert.equal(new Companion({ dataDir }).settings.shareProfiles, false);
  app.set({ shareProfiles: true });
  assert.notEqual(key, app.settings.combatKey);
  await assert.rejects(app.send({ kind: 'combatProfile', key }), e => e.status === 410);
  assert.equal(called, 1);
});

test('a watcher resuming beyond the header keeps the modern log layout', () => {
  const w = install();
  const file = path.join(w.logs, 'WoWCombatLog-test.txt');
  const log = '12/6/2026 20:15:00.000  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n';
  fs.writeFileSync(file, log + '12/6/2026 20:15:01.000  ENCOUNTER_START,672,"Boss",9,40,409\n');
  const watcher = new LogWatcher({
    dir: w.logs,
    state: { started: true, file, offset: log.length },
    onFights: () => {}
  });
  watcher.tick();
  assert.equal(watcher.log.logVersion, 22);
  assert.equal(watcher.log.encounter.name, 'Boss');
});

test('a failed replacement keeps the last queued copy and a broken file cannot stop other jobs', async () => {
  const dir = temp(), sent = [];
  const q = new UploadQueue({dir, send: async j => sent.push(j.at)});
  const first = q.add({kind: 'sync', character: 'Rogue-Realm', at: 1});
  const write = fs.writeFileSync;
  try {
    fs.writeFileSync = () => { throw Error('disk full'); };
    assert.throws(() => q.add({kind: 'sync', character: 'Rogue-Realm', at: 2}), /disk full/);
  } finally { fs.writeFileSync = write; }
  assert.ok(fs.existsSync(path.join(dir, first)), 'the previous export is still on disk');
  fs.writeFileSync(path.join(dir,'truncated.json'), '{"kind":');
  await q.run();
  assert.deepEqual(sent,[1]);
  assert.equal(q.jobs().length,0);
  assert.ok(fs.readdirSync(dir).some(f=>f.includes('truncated') && f.endsWith('.invalid')));
});

test('a superseded request cannot queue itself again after a timeout', async () => {
  let reject;
  const q = new UploadQueue({dir:temp(),send:()=>new Promise((resolve,no)=>{reject=no;})});
  q.add({kind:'sync', character:'Rogue-Realm', at:1});
  const pending = q.run();
  q.add({kind:'sync', character:'Rogue-Realm', at:2});
  reject(Error('timeout'));
  await pending;
  assert.deepEqual(q.jobs().map(j=>j.at), [2]);
});

test('queued jobs respect the current settings and account, even after restarting', async () => {
  const dataDir = temp();
  const app = new Companion({ dataDir });
  const account = { email: 'one@example.test', scopes: ['sync', 'raids', 'logs', 'gamedata'] };
  Object.assign(app.settings, { token: 'a', account, shareLogs: false, sharePlay: false, syncGear: false,
    shareWorld: false, uploadLogs: false, shareHotfixes: false });
  app.save();
  for (const kind of ['rawlog', 'log', 'raid', 'play', 'world', 'wdb', 'hotfix', 'sync'])
    app.queue.add({ kind, character: 'Rogue-Realm' });
  const next = new Companion({ dataDir });
  const sent = [];
  next.send = async job => sent.push(job.kind);
  await next.queue.run();
  assert.equal(sent.length, 0);
  assert.equal(next.queue.jobs().length, 8);
  next.settings.syncGear = true;
  next.settings.account = { ...account, email: 'two@example.test' };
  next.queue.add({ kind: 'sync', character: 'Rogue-Realm' });
  await next.queue.run();
  assert.deepEqual(sent, ['sync']);
  assert.equal(next.queue.jobs().length, 8, 'a replacement only affects the same account');
  next.settings.account = account;
  await next.queue.run();
  assert.deepEqual(sent, ['sync', 'sync']);
});

test('raid consent is checked before each part and completion, and private stays private', async () => {
  const app = new Companion({ dataDir: temp() });
  Object.assign(app.settings, { token: 'a', account: { scopes: ['raids'] }, raidConsent: true });
  const file = path.join(temp(), 'fight');
  fs.writeFileSync(file, 'abcd');
  const seen = [];
  app.api.call = async (method, url, body) => {
    seen.push([url, body.visibility]);
    return { id: 'myraid', partSize: 2 };
  };
  app.api.raw = async () => {
    seen.push('part');
    app.settings.raidConsent = false;
  };
  const job = { kind: 'raid', files: [{ path: file, id: 'fight' }], body: { visibility: 'public' } };
  await assert.rejects(app.send(job), /paused/);
  assert.deepEqual(seen, [['/api/raids', 'public'], 'part']);
  app.settings.raidConsent = true;
  app.settings.raidVisibility = 'private';
  app.api.raw = async () => seen.push('part');
  await app.send(job);
  assert.deepEqual(seen.slice(2), [['/api/raids', 'private'], 'part', 'part', ['/api/raids/myraid/complete', undefined]]);
});

test('default tracking records are isolated between installations', () => {
  const a = new Companion({ dataDir: temp() });
  const b = new Companion({ dataDir: temp() });
  a.settings.synced['Mage-Realm'] = 1;
  assert.equal(b.settings.synced['Mage-Realm'], undefined);
});

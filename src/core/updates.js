/* Keeping things up to date (when each is installed: src/core/companion.js, src/app/main.js):
 *
 * - AddonUpdate: an addon in Interface/AddOns against the site's (downloads/<Name>.version.json,
 *   tools/package_addon.py): GearExport, or ForeverGearLab Pathfinder (AddonUpdate.PATHFINDER,
 *   a beta: several folders with subfolders). Installing unpacks the site's zip over the addon's
 *   folders; the game uses it after /reload.
 * - AppUpdate: this app against downloads/companion/latest.json (the companion workflow).
 * - PathfinderGuides: the Pathfinder addon's profession guide files the server worked out again
 *   with new auction house prices (/api/db/pathfinder-guides, profession_guides_job.py), put in
 *   place without a new version of the addon; the game reads them after a /reload.
 *   The installer is downloaded and checked against its SHA-256; src/app/main.js runs it.
 *
 * No Electron here, so the tests run it with temporary folders and a fake site. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

class Versions {
  // "0.11" > "0.9": numbers compared part by part; "" (none) is the oldest.
  static newer(a, b) {
    const pa = String(a || '')
      .split(/[.-]/)
      .map(n => parseInt(n, 10) || 0);
    const pb = String(b || '')
      .split(/[.-]/)
      .map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d > 0;
    }
    return false;
  }
}

/** The files of a zip (stored or deflated), from its central directory. */
class Zip {
  static entries(buffer) {
    let end = buffer.length - 22;
    while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--;
    if (end < 0) throw new Error('Not a zip file');
    const count = buffer.readUInt16LE(end + 10);
    let at = buffer.readUInt32LE(end + 16);
    const out = [];
    for (let i = 0; i < count; i++) {
      if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('Broken zip directory');
      const method = buffer.readUInt16LE(at + 10),
        size = buffer.readUInt32LE(at + 20),
        nameLength = buffer.readUInt16LE(at + 28),
        extra = buffer.readUInt16LE(at + 30),
        comment = buffer.readUInt16LE(at + 32),
        local = buffer.readUInt32LE(at + 42);
      const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const raw = buffer.subarray(start, start + size);
      if (!name.endsWith('/'))
        out.push({ name, data: method === 8 ? zlib.inflateRawSync(raw) : method === 0 ? raw : null });
      at += 46 + nameLength + extra + comment;
    }
    return out;
  }
}

class AddonUpdate {
  // The addons the app keeps up to date: their folder, the site's version file and download
  // (counted: /api/dl/<key>), and whether the zip has subfolders.
  static GEAREXPORT = Object.freeze({
    name: 'GearExport',
    folder: 'GearExport',
    version: '/downloads/GearExport.version.json',
    download: '/api/dl/addon-update',
    nested: false
  });
  // ForeverGearLab Pathfinder: its main folder and its load-on-demand parts. "replaces": the
  // folders of its earlier names (test versions: ForeverGear Pathfinder, Forever Completionist),
  // removed when it is installed so the game does not load both. Never its private *_Dev addons.
  static PATHFINDER = Object.freeze({
    name: 'ForeverGearLab Pathfinder',
    folder: 'ForeverGearLabPathfinder',
    parts: Object.freeze([
      'ForeverGearLabPathfinder',
      'ForeverGearLabPathfinder_Guides',
      'ForeverGearLabPathfinder_Recipes'
    ]),
    replaces: Object.freeze([
      'ForeverGearPathfinder',
      'ForeverGearPathfinder_Guides',
      'ForeverGearPathfinder_Recipes',
      'ForeverCompletionist'
    ]),
    version: '/downloads/ForeverGearLabPathfinder.version.json',
    download: '/api/dl/pathfinder-update',
    nested: true
  });
  static FOLDER = 'GearExport';

  constructor({ base, fetch: f = globalThis.fetch, addon = AddonUpdate.GEAREXPORT }) {
    this.base = base;
    this.fetch = f;
    this.addon = addon;
  }

  // The addon folder of a game version folder (…/_classic_/Interface/AddOns/GearExport).
  static folder(flavorDir, addon = AddonUpdate.GEAREXPORT) {
    return path.join(flavorDir, 'Interface', 'AddOns', addon.folder);
  }

  static installed(flavorDir, addon = AddonUpdate.GEAREXPORT) {
    try {
      const toc = fs.readFileSync(path.join(AddonUpdate.folder(flavorDir, addon), addon.folder + '.toc'), 'utf8');
      return (toc.match(/^## Version:\s*(.+)$/m) || [])[1]?.trim() || '';
    } catch (_) {
      return '';
    }
  }

  // The site's version, without looking at what is installed.
  async latest() {
    const r = await this.fetch(this.base + this.addon.version, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return String((await r.json()).version || '');
  }

  // The addon folders the zip may write: its own (Pathfinder: its parts).
  tops() {
    return this.addon.parts || [this.addon.folder];
  }

  // A file of the zip inside one of the addon's folders: [folder, ...path below it], else null.
  // GearExport has no subfolders; Pathfinder has (Data/Guides, Libs/AceGUI-3.0/widgets).
  inside(name) {
    const parts = name.split('/');
    if (!this.tops().includes(parts[0]) || parts.length < 2) return null;
    const rest = parts.slice(1);
    if (!this.addon.nested && rest.length !== 1) return null;
    if (!rest.every(p => /^[\w.() -]+$/.test(p) && p !== '.' && p !== '..')) return null;
    return parts;
  }

  // {installed, latest, update}: update when the site has a newer one (or none is installed).
  async check(flavorDir) {
    const r = await this.fetch(this.base + this.addon.version, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const latest = String((await r.json()).version || '');
    const installed = AddonUpdate.installed(flavorDir, this.addon);
    return { installed, latest, update: !!latest && (!installed || Versions.newer(latest, installed)) };
  }

  // Unpacks the site's zip into a new folder, then swaps it in for the old one.
  async install(flavorDir) {
    // Through the site's download counter (/api/dl/addon-update), which sends on to downloads/GearExport.zip.
    const r = await this.fetch(this.base + this.addon.download, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const files = Zip.entries(Buffer.from(await r.arrayBuffer()));
    const addons = path.join(flavorDir, 'Interface', 'AddOns');
    const written = new Set();
    for (const f of files) {
      // Only files inside the addon's own folders: nothing elsewhere on the computer.
      const parts = this.inside(f.name);
      if (!parts || !f.data) continue;
      if (!written.has(parts[0])) fs.rmSync(path.join(addons, parts[0] + '.new'), { recursive: true, force: true });
      written.add(parts[0]);
      const file = path.join(addons, parts[0] + '.new', ...parts.slice(1));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, f.data);
    }
    const clear = () =>
      written.forEach(t => fs.rmSync(path.join(addons, t + '.new'), { recursive: true, force: true }));
    if (!fs.existsSync(path.join(addons, this.addon.folder + '.new', this.addon.folder + '.toc'))) {
      clear();
      throw new Error('The download holds no addon');
    }
    for (const top of written) {
      const target = path.join(addons, top),
        fresh = target + '.new';
      const old = target + '.old';
      fs.rmSync(old, { recursive: true, force: true });
      if (fs.existsSync(target)) fs.renameSync(target, old);
      fs.renameSync(fresh, target);
      fs.rmSync(old, { recursive: true, force: true });
    }
    // The addon under an earlier name: gone, so the game does not load it next to this one.
    for (const name of this.addon.replaces || []) fs.rmSync(path.join(addons, name), { recursive: true, force: true });
    return AddonUpdate.installed(flavorDir, this.addon);
  }
}

class AppUpdate {
  constructor({ base, version, platform = process.platform, arch = process.arch, fetch: f = globalThis.fetch }) {
    Object.assign(this, { base, version, platform, arch, fetch: f });
  }

  // The installer for this computer in latest.json: mac-arm64, mac-x64 or win-x64.
  key() {
    if (this.platform === 'darwin') return this.arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
    if (this.platform === 'win32') return 'win-x64';
    return null;
  }

  // {current, latest, update, file}
  async check() {
    const r = await this.fetch(this.base + '/downloads/companion/latest.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const latest = await r.json();
    // A Mac build that did not run keeps the previous Mac installer under "older", with its version.
    const file = latest.files?.[this.key()] || latest.older?.[this.key()] || null;
    const version = file?.version || latest.version || '';
    return {
      current: this.version,
      latest: version,
      update: !!file && Versions.newer(version, this.version),
      file
    };
  }

  // Downloads the installer to a temporary folder and checks its SHA-256.
  async download(file, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fgl-update-'))) {
    if (!/^[\w.-]+$/.test(file?.name || '')) throw new Error('Bad installer name');
    // Counted on the site (/api/dl/companion-update-<key>), which sends on to downloads/companion/.
    const r = await this.fetch(this.base + '/api/dl/companion-update-' + this.key(), { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = Buffer.from(await r.arrayBuffer());
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    if (file.sha256 && sha !== file.sha256) throw new Error('The download does not match its checksum');
    const out = path.join(dir, file.name);
    fs.writeFileSync(out, data);
    return out;
  }
}

class PathfinderGuides {
  static FOLDER = 'ForeverGearLabPathfinder_Guides';
  static NAME = /^Professions_[A-Za-z]{1,40}\.lua$/;

  constructor({ base, fetch: f = globalThis.fetch }) {
    Object.assign(this, { base, fetch: f });
  }

  async json(url) {
    const r = await this.fetch(this.base + url, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  static sha256(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
  }

  // The server's files into one game folder's addon: [names written]. Only a file the addon
  // already has (its .toc loads it), only when it differs, only with the checksum the list gave.
  async sync(flavorDir, files = null) {
    const dir = path.join(flavorDir, 'Interface', 'AddOns', PathfinderGuides.FOLDER);
    if (!fs.existsSync(dir)) return [];
    const list = files || (await this.json('/api/db/pathfinder-guides')).files || [];
    const written = [];
    for (const f of list) {
      if (!PathfinderGuides.NAME.test(f.name || '') || !/^[0-9a-f]{64}$/.test(f.sha256 || '')) continue;
      const target = path.join(dir, f.name);
      let have = null;
      try {
        have = fs.readFileSync(target);
      } catch (_) {
        continue; // not a file this version of the addon loads
      }
      if (PathfinderGuides.sha256(have) === f.sha256) continue;
      const got = await this.json('/api/db/pathfinder-guides/' + encodeURIComponent(f.name));
      const data = Buffer.from(String(got.text || ''), 'utf8');
      if (PathfinderGuides.sha256(data) !== f.sha256) throw new Error(f.name + ' does not match its checksum');
      // Written beside it and moved in, so the game never reads half a file.
      const tmp = target + '.fgl-new';
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, target);
      written.push(f.name);
    }
    return written;
  }
}

// GearExport's data files the server keeps up to date (DungeonLoot.lua: what each dungeon and
// raid boss drops, for its dungeon mode) into every folder that has the addon, without a new
// version of it. Only a file the installed version already has (its .toc loads it), only when it
// differs, only with the checksum the server gave.
class GearExportData {
  static URL = '/api/db/gearexport-data';
  static NAME = /^[A-Za-z]{1,40}\.lua$/;

  constructor({ base, fetch: f = globalThis.fetch }) {
    Object.assign(this, { base, fetch: f });
  }

  async files() {
    const r = await this.fetch(this.base + GearExportData.URL, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return (await r.json()).files || [];
  }

  // One game folder: [names written].
  sync(flavorDir, files) {
    const dir = AddonUpdate.folder(flavorDir);
    const written = [];
    for (const f of files || []) {
      if (!GearExportData.NAME.test(f.name || '') || !/^[0-9a-f]{64}$/.test(f.sha256 || '')) continue;
      const target = path.join(dir, f.name);
      let have;
      try {
        have = fs.readFileSync(target);
      } catch (_) {
        continue; // not a file this version of the addon loads
      }
      if (PathfinderGuides.sha256(have) === f.sha256) continue;
      const data = Buffer.from(String(f.text || ''), 'utf8');
      if (PathfinderGuides.sha256(data) !== f.sha256) throw new Error(f.name + ' does not match its checksum');
      const tmp = target + '.fgl-new';
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, target);
      written.push(f.name);
    }
    return written;
  }
}

module.exports = { Versions, Zip, AddonUpdate, AppUpdate, PathfinderGuides, GearExportData };

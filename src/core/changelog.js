/* What is new in the app (CHANGELOG.md, shipped with it), shown once after an update
 * (src/app/renderer.js, the What's new screen). Entries are dated headings ("## 2026-12-01"),
 * newest first; the newest one shown is kept in changelog.json in the app's data folder.
 *
 * A new install shows nothing (there is nothing it had before); an app used before this screen
 * existed (settings.json, no changelog.json) shows the newest entry once.
 *
 * No Electron here, so the tests run it with temporary folders. */
const fs = require('fs');
const path = require('path');

class Changelog {
  constructor({ file = path.join(__dirname, '..', '..', 'CHANGELOG.md'), dataDir }) {
    this.file = file;
    this.seenFile = path.join(dataDir, 'changelog.json');
    this.settingsFile = path.join(dataDir, 'settings.json');
  }

  // [{id: "2026-12-01", items: ["**Bold** text", ...]}], newest first.
  static parse(text) {
    const out = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      const head = line.match(/^##\s+(.+?)\s*$/);
      if (head) out.push({ id: head[1], items: [] });
      else if (out.length && /^\s*-\s+/.test(line)) out[out.length - 1].items.push(line.replace(/^\s*-\s+/, '').trim());
      else if (out.length && out[out.length - 1].items.length && /^\s{2,}\S/.test(line))
        out[out.length - 1].items[out[out.length - 1].items.length - 1] += ' ' + line.trim();
    }
    return out.filter(e => e.items.length);
  }

  entries() {
    try {
      return Changelog.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (_) {
      return [];
    }
  }

  seen() {
    try {
      return JSON.parse(fs.readFileSync(this.seenFile, 'utf8')).seen || null;
    } catch (_) {
      return null;
    }
  }

  // The entries to show now: those above the newest one shown.
  unseen() {
    const all = this.entries();
    if (!all.length) return [];
    const seen = this.seen();
    if (seen === null) {
      if (!fs.existsSync(this.settingsFile)) {
        this.markSeen(all[0].id); // a new install
        return [];
      }
      return all.slice(0, 1);
    }
    const at = all.findIndex(e => e.id === seen);
    return at < 0 ? all.slice(0, 1) : all.slice(0, at);
  }

  markSeen(id = this.entries()[0]?.id) {
    if (!id) return;
    fs.mkdirSync(path.dirname(this.seenFile), { recursive: true });
    fs.writeFileSync(this.seenFile, JSON.stringify({ seen: id }));
  }
}

module.exports = { Changelog };

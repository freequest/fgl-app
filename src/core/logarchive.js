/* The combat log as the game wrote it, shared with ForeverGearLab for the site's own data
 * (the "shareLogs" setting, with the account's gamedata permission). Not shown anywhere: the
 * site keeps the parts on its own disk (combatlog_store.py); analysing or publishing a fight
 * is still the player's choice (the analyses and raid reports).
 *
 * What the log watcher reads goes into a spool file in the app's data folder; at 16 MB, when
 * another log starts, after two quiet minutes or when the app stops, the spool is gzipped
 * and queued as one part ({kind: 'rawlog', log, file, offset, path}). The log's id is a hash
 * of its name and first bytes, so a log the game starts over is another log. How far each
 * log was kept is remembered, so a part read twice (the watcher starts again from its last
 * saved place after a restart) is not kept twice.
 *
 * Older logs in the Logs folder go up as well (backfill), a part at a time while nothing else
 * waits: newest first, each from its start up to where the watcher began reading it (start),
 * so no byte is sent twice. A log the watcher read before `start` was kept (older apps) is
 * left alone: where it began is not known. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PART = 16 << 20;
const KEEP_IDS = 5000; // finished older logs remembered (32 characters each)
const QUIET_MS = 2 * 60 * 1000;

class LogArchive {
  constructor({ dir, queue, part = PART, now = () => Date.now() }) {
    this.dir = dir;
    this.queue = queue; // UploadQueue: add(job)
    this.part = part;
    this.now = now;
    this.ids = new Map(); // log file -> id
    this.file = path.join(dir, 'state.json');
    this.spoolFile = path.join(dir, 'spool.txt');
    fs.mkdirSync(path.join(dir, 'parts'), { recursive: true });
    this.state = this.read();
    // A spool left by an app that stopped without flushing: its real size counts (it may
    // have been written after the state was).
    if (this.state.spool) {
      let size = 0;
      try {
        size = fs.statSync(this.spoolFile).size;
      } catch (_) {}
      this.state.spool.size = size;
      this.state.upTo[this.state.spool.id] = this.state.spool.start + size;
      this.flush();
    }
  }

  read() {
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { upTo: s.upTo || {}, spool: s.spool || null, start: s.start || {}, old: s.old || {} };
    } catch (_) {
      return { upTo: {}, spool: null, start: {}, old: {} };
    }
  }

  save() {
    // Only the newest logs' places are worth keeping.
    const ids = Object.keys(this.state.upTo);
    if (ids.length > 50) for (const id of ids.slice(0, ids.length - 50)) delete this.state.upTo[id];
    for (const key of ['start', 'old']) {
      const all = Object.keys(this.state[key]);
      if (all.length > KEEP_IDS) for (const id of all.slice(0, all.length - KEEP_IDS)) delete this.state[key][id];
    }
    fs.writeFileSync(this.file, JSON.stringify(this.state));
  }

  // The log's id: its name and first bytes (the first line has the time the log began).
  idOf(file, offset) {
    if (offset > 0 && this.ids.has(file)) return this.ids.get(file);
    const head = Buffer.alloc(256);
    let n = 0;
    const fd = fs.openSync(file, 'r');
    try {
      n = fs.readSync(fd, head, 0, 256, 0);
    } finally {
      fs.closeSync(fd);
    }
    const id = crypto
      .createHash('sha256')
      .update(path.basename(file) + '\n')
      .update(head.subarray(0, n))
      .digest('hex')
      .slice(0, 32);
    this.ids.set(file, id);
    return id;
  }

  // A piece of the log the watcher read: bytes from `offset` in `file`.
  add(file, offset, bytes) {
    if (!bytes.length) return;
    const id = this.idOf(file, offset);
    if (this.state.upTo[id] === undefined && this.state.start[id] === undefined) this.state.start[id] = offset;
    const upTo = this.state.upTo[id] || 0;
    if (upTo >= offset + bytes.length) return; // kept already
    if (upTo > offset) {
      bytes = bytes.subarray(upTo - offset);
      offset = upTo;
    }
    const spool = this.state.spool;
    if (spool && (spool.id !== id || spool.start + spool.size !== offset)) this.flush();
    if (!this.state.spool) this.state.spool = { id, file: path.basename(file), start: offset, size: 0, at: this.now() };
    fs.appendFileSync(this.spoolFile, bytes);
    this.state.spool.size += bytes.length;
    this.state.spool.at = this.now();
    this.state.upTo[id] = offset + bytes.length;
    if (this.state.spool.size >= this.part) this.flush();
    else this.save();
  }

  // One part of an older log: `logs` are [{file, size}], newest first, none the watcher follows.
  // Returns whether a part was queued (false: every log is up already).
  backfill(logs) {
    for (const { file, size } of logs) {
      const id = this.idOf(file, 0);
      const old = this.state.old[id];
      if (old === true) continue;
      const end = this.state.start[id] ?? (this.state.upTo[id] !== undefined ? 0 : size);
      const from = old || 0;
      if (from >= end) {
        this.state.old[id] = true;
        this.save();
        continue;
      }
      const length = Math.min(this.part, end - from);
      const buf = Buffer.alloc(length);
      const fd = fs.openSync(file, 'r');
      let n = 0;
      try {
        n = fs.readSync(fd, buf, 0, length, from);
      } finally {
        fs.closeSync(fd);
      }
      if (n <= 0) {
        this.state.old[id] = true;
        this.save();
        continue;
      }
      const out = path.join(this.dir, 'parts', `${id}-${from}.txt.gz`);
      fs.writeFileSync(out, zlib.gzipSync(buf.subarray(0, n)));
      this.queue.add({
        kind: 'rawlog',
        title: `Older combat log (${(n / 1048576).toFixed(1)} MB)`,
        log: id,
        file: path.basename(file),
        offset: from,
        path: out
      });
      this.state.old[id] = from + n >= end ? true : from + n;
      this.save();
      return true;
    }
    return false;
  }

  // Two quiet minutes: what was read so far goes up.
  tick() {
    if (this.state.spool && this.now() - this.state.spool.at >= QUIET_MS) this.flush();
  }

  flush() {
    const spool = this.state.spool;
    this.state.spool = null;
    if (spool && spool.size > 0) {
      let raw = null;
      try {
        raw = fs.readFileSync(this.spoolFile);
      } catch (_) {}
      if (raw && raw.length) {
        const out = path.join(this.dir, 'parts', `${spool.id}-${spool.start}.txt.gz`);
        fs.writeFileSync(out, zlib.gzipSync(raw));
        this.queue.add({
          kind: 'rawlog',
          title: `Combat log (${(raw.length / 1048576).toFixed(1)} MB)`,
          log: spool.id,
          file: spool.file,
          offset: spool.start,
          path: out
        });
      }
    }
    try {
      fs.unlinkSync(this.spoolFile);
    } catch (_) {}
    this.save();
  }
}

module.exports = { LogArchive, PART, QUIET_MS };

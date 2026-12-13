/* Follows the combat log while the game writes it. Polls the Logs folder, reads only
 * what was added to the newest WoWCombatLog*.txt since the last look (the offset is
 * remembered across restarts), feeds whole lines to the reader and hands out each
 * fight once it is over. A log that existed before the app first saw it is skipped,
 * so old fights are not uploaded by surprise. */
const fs = require('fs');
const path = require('path');
const { CombatLog } = require('./combatlog');

const LOG = /^WoWCombatLog.*\.txt$/i;
const CHUNK = 4 << 20;

class LogWatcher {
  // state: {file, offset} remembered by the caller (config); onFights(fights, info);
  // onLog(log): each new reader, before any line goes in (raidsession.js listens to it).
  // onRaw(file, offset, bytes): each piece of the log as read, before it is split into lines
  // (logarchive.js keeps it for sharing).
  constructor({ dir, state = {}, onFights, onError = () => {}, onLog = () => {}, onRaw = () => {} }) {
    this.onLog = onLog;
    this.onRaw = onRaw;
    this.dir = dir;
    this.state = { ...state };
    this.onFights = onFights;
    this.onError = onError;
    this.log = null;
    this.rest = '';
    this.timer = null;
  }

  newest() {
    let names = [];
    try {
      names = fs.readdirSync(this.dir).filter(n => LOG.test(n));
    } catch (_) {
      return null;
    }
    let best = null;
    for (const n of names) {
      const full = path.join(this.dir, n),
        st = fs.statSync(full);
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: full, size: st.size, mtimeMs: st.mtimeMs };
    }
    return best;
  }

  reader() {
    const log = new CombatLog({ clock: { offsetMinutes: -new Date().getTimezoneOffset() } });
    // Resuming in the middle of a modern log still requires its layout. Read
    // only the version header. Never reprocess a fight before the saved offset.
    if (this.state.offset && this.state.file) {
      const buf = Buffer.alloc(1024);
      const fd = fs.openSync(this.state.file, 'r');
      try {
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        const first = buf.toString('utf8', 0, n).split(/\r?\n/, 1)[0];
        if (first.includes('  COMBAT_LOG_VERSION,')) log.push(first);
      } finally {
        fs.closeSync(fd);
      }
    }
    this.onLog(log);
    return log;
  }

  // One look: new lines in, finished fights out. `now` is for tests.
  tick(now = Date.now()) {
    const found = this.newest();
    // The first look ever: a log that is already there is old and skipped.
    if (!this.state.started) {
      this.state = found ? { file: found.file, offset: found.size, started: true } : { started: true };
      this.log = this.reader();
      this.rest = '';
    }
    if (!found) return [];
    if (found.file !== this.state.file || found.size < (this.state.offset || 0)) {
      // A new log, or one the game started over: read from its start.
      this.state = { file: found.file, offset: 0, started: true };
      this.log = this.reader();
      this.rest = '';
    }
    if (!this.log) this.log = this.reader();
    const fights = [];
    while (this.state.offset < found.size) {
      const length = Math.min(CHUNK, found.size - this.state.offset),
        buf = Buffer.alloc(length),
        fd = fs.openSync(found.file, 'r');
      try {
        fs.readSync(fd, buf, 0, length, this.state.offset);
      } finally {
        fs.closeSync(fd);
      }
      this.onRaw(found.file, this.state.offset, buf);
      this.state.offset += length;
      const lines = (this.rest + buf.toString('utf8')).split('\n');
      this.rest = lines.pop();
      for (const line of lines) if (line.length > 20) this.log.push(line.replace(/\r$/, ''));
      fights.push(...this.log.takeFinished());
    }
    // Quiet log: combat outside encounters ends after its gap of silence.
    if (this.log.last && now - found.mtimeMs > 10000) fights.push(...this.log.takeFinished(this.log.last + 9000));
    if (fights.length) this.onFights(fights, { file: found.file, version: this.log.version });
    return fights;
  }

  start(every = 2000) {
    this.stop();
    const run = () => {
      try {
        this.tick();
      } catch (e) {
        this.onError(e);
      }
    };
    run();
    this.timer = setInterval(run, every);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { LogWatcher, LOG };

/* Uploads that survive a closed app or a lost connection: each job is a JSON file in
 * the queue folder until the server took it. Retries with growing waits; a 429 waits
 * as long as the server says; a 4xx other than 429 drops the job (it would never pass).
 *
 * A job that stands for a file's latest state (the auction house prices, a game cache file,
 * the hotfix cache: each sends the file as it is when sent) or a character's latest export
 * replaces a waiting one of the same (UploadQueue.key): the server needs it once, not once
 * for every time it changed while the queue waited. A 429 holds back that kind of upload
 * only (the server paces each kind on its own, gamedata_api.UploadQueue); the rest go on. */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

// A failed write must never truncate the last good settings or queue entry.
function writeJson(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch (_) {}
    throw e;
  }
}

class UploadQueue {
  constructor({ dir, send, allowed = () => true, owner = () => null, onEvent = () => {}, now = () => Date.now() }) {
    this.dir = dir;
    this.allowed = allowed;
    this.owner = owner;
    this.send = send; // async job -> result
    this.onEvent = onEvent;
    this.now = now;
    this.busy = false;
    fs.mkdirSync(dir, { recursive: true });
  }

  // What a job stands for when only its latest copy matters, else null (every one is sent).
  static key(job) {
    const prefix = job.owner ? job.owner + ':' : '';
    if (job.kind === 'ah' || job.kind === 'wdb') return prefix + job.kind + ':' + job.file;
    if (job.kind === 'hotfix') return prefix + 'hotfix';
    if (job.kind === 'sync') return prefix + 'sync:' + job.character;
    return null;
  }

  add(job) {
    const entry = { ...job, owner: this.owner(), attempts: 0, next: 0 };
    const key = UploadQueue.key(entry);
    const previous = key ? this.jobs().filter(old => UploadQueue.key(old) === key) : [];
    const name = `${this.now()}-${randomUUID()}.json`;
    writeJson(path.join(this.dir, name), entry);
    for (const old of previous) this.remove(old.name);
    return name;
  }

  remove(name) {
    try {
      fs.unlinkSync(path.join(this.dir, name));
    } catch (_) {}
  }

  // Jobs queued before add() replaced older ones (an older app): the newest of each kept.
  dedupe() {
    const seen = new Set();
    for (const job of this.jobs().reverse()) {
      const key = UploadQueue.key(job);
      if (!key) continue;
      if (seen.has(key)) this.remove(job.name);
      else seen.add(key);
    }
  }

  jobs() {
    const jobs = [];
    for (const name of fs.readdirSync(this.dir).filter(n => n.endsWith('.json')).sort()) {
      const file = path.join(this.dir, name);
      try {
        const job = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!job || typeof job.kind !== 'string') throw new SyntaxError('No job type');
        jobs.push({ ...job, name });
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        if (!(e instanceof SyntaxError)) throw e;
        fs.renameSync(file, file + '.' + randomUUID() + '.invalid');
        this.onEvent({ type: 'invalid', name });
      }
    }
    return jobs;
  }

  async run() {
    if (this.busy) return;
    this.busy = true;
    try {
      this.dedupe();
      const held = new Set(); // kinds the server asked to wait (429)
      for (const job of this.jobs()) {
        if (job.next > this.now() || held.has(job.kind)) continue;
        const file = path.join(this.dir, job.name);
        // A setting, account or queued file may have changed while waiting.
        if ((job.owner && job.owner !== this.owner()) || !this.allowed(job)) continue;
        if (!fs.existsSync(file)) continue;
        try {
          const result = await this.send(job);
          if (!fs.existsSync(file)) continue;
          fs.unlinkSync(file);
          this.onEvent({ type: 'sent', job, result });
        } catch (e) {
          // Never recreate a cancelled upload on a transient error.
          if (!fs.existsSync(file)) continue;
          const status = e.status || 0;
          if (status === 401) {
            this.onEvent({ type: 'signed-out', job, error: e });
            break;
          }
          if (status >= 400 && status < 500 && status !== 429 && status !== 408) {
            fs.unlinkSync(file);
            this.onEvent({ type: 'dropped', job, error: e });
            continue;
          }
          const attempts = job.attempts + 1;
          const wait = status === 429 ? (+e.data?.retry_after || 60) * 1000 : Math.min(3600e3, 15e3 * 2 ** attempts);
          const { name, ...rest } = job;
          writeJson(file, { ...rest, attempts, next: this.now() + wait });
          this.onEvent({ type: 'retry', job, error: e, wait });
          if (status === 429) held.add(job.kind);
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { UploadQueue, writeJson };

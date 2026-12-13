/* ForeverGearLab for the app: sign-in with a code (the site's connect.html approves
 * it, devices.py) and uploads with the app's token: combat log analyses (/api/logs)
 * the addon's world data (/api/db/submit), the game's hotfixes (/api/db/hotfixes) and raid
 * reports (/api/raids), the combat log itself (/api/db/combatlog), and gear sync with the optimizer (/api/sync, sync_api.py). */
class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data || {};
  }
}

class Api {
  constructor({ base = 'https://forevergearlab.com', token = '', fetch: f = globalThis.fetch } = {}) {
    this.base = base.replace(/\/$/, '');
    this.token = token;
    this.fetch = f;
  }

  async call(method, path, body) {
    const r = await this.fetch(this.base + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}),
        'User-Agent': 'ForeverGearLab-Companion'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    let data = {};
    try {
      data = await r.json();
    } catch (_) {}
    if (!r.ok) throw new ApiError(r.status, data.error || 'HTTP ' + r.status, data);
    return data;
  }

  // Step 1: a code to show; step 2: wait until the player approves it on the site.
  startSignIn(name, platform) {
    return this.call('POST', '/api/armory/device/code', { name, platform });
  }

  async waitForApproval(start, { sleep = ms => new Promise(r => setTimeout(r, ms)), signal } = {}) {
    let interval = (start.interval || 5) * 1000;
    const until = Date.now() + (start.expires_in || 600) * 1000;
    while (Date.now() < until) {
      if (signal?.aborted) throw new ApiError(0, 'cancelled');
      await sleep(interval);
      try {
        const done = await this.call('POST', '/api/armory/device/token', { device_code: start.device_code });
        this.token = done.token;
        return done;
      } catch (e) {
        if (e.data.error === 'slow_down') interval += 2000;
        else if (e.data.error !== 'pending') throw e;
      }
    }
    throw new ApiError(410, 'expired');
  }

  me() {
    return this.call('GET', '/api/armory/device/me');
  }

  // A saved variables file the site asked this account for (the account's shareFiles).
  shareFile(file, data) {
    return this.call('POST', '/api/db/share-file', { file, data });
  }

  // The running app, every 2 minutes: its version and whether the game is open.
  ping(body) {
    return this.call('POST', '/api/armory/device/ping', body);
  }

  uploadReport(title, report) {
    return this.call('POST', '/api/logs', { title, report, visibility: 'private' });
  }

  // A raid report (raid_api.py): created once (job.raidId is kept across retries), then every
  // fight's events in parts (a part the server already has is ignored), then completed.
  async uploadRaid(job, read, check = () => {}) {
    check();
    if (!job.raidId) {
      const made = await this.call('POST', '/api/raids', job.body);
      job.raidId = made.id;
      job.partSize = made.partSize;
    }
    for (const f of job.files) {
      const data = read(f.path);
      for (let n = 0, at = 0; at < data.length; n++, at += job.partSize) {
        check();
        await this.raw(
          'POST',
          `/api/raids/${job.raidId}/fights/${f.id}/parts/${n}`,
          data.subarray(at, at + job.partSize)
        );
      }
    }
    check();
    return this.call('POST', `/api/raids/${job.raidId}/complete`, {});
  }

  async raw(method, path, bytes) {
    const r = await this.fetch(this.base + path, {
      method,
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}),
        'User-Agent': 'ForeverGearLab-Companion'
      },
      body: bytes
    });
    let data = {};
    try {
      data = await r.json();
    } catch (_) {}
    if (!r.ok) throw new ApiError(r.status, data.error || 'HTTP ' + r.status, data);
    return data;
  }

  // A part of the combat log, gzipped and base64, for the site's own data (combatlog_store.py).
  uploadCombatLog(job, data) {
    return this.call('POST', '/api/db/combatlog', { log: job.log, file: job.file, offset: job.offset, data });
  }

  uploadGameData(data) {
    return this.call('POST', '/api/db/submit', { data });
  }

  // Pathfinder's nameless quest play sessions (PlayData.lua).
  uploadPlay(data) {
    return this.call('POST', '/api/db/play', { data });
  }

  // A character's export, saved by the addon at logout, for the optimizer.
  uploadExport(character, text, at) {
    return this.call('POST', '/api/sync/exports', { character, text, at });
  }

  // The plans the player sent from the optimizer: {character: {plan, at}}.
  async plans() {
    return (await this.call('GET', '/api/sync/plans')).plans || {};
  }

  // One of the game's Cache/WDB files, gzipped and base64 (wdb_store.py; the head admin's app only).
  uploadWdb(name, data) {
    return this.call('POST', '/api/db/wdb', { name, data });
  }

  // The game's hotfix cache, gzipped and base64 (hotfix_store.py).
  uploadHotfixes(data) {
    return this.call('POST', '/api/db/hotfixes', { data });
  }
}

module.exports = { Api, ApiError };

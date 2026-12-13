/* Pair the local player's live encounter with the addon's snapshot, which only
 * reaches disk at logout or /reload. Keep at most a day's pending summaries
 * across restarts. No raw lines, names, character ids or clock times in uploads. */
const fs = require('fs');
const crypto = require('crypto');
const { CombatLog } = require('./combatlog');
const { stringField } = require('./savedvars');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const rows = text => (text ? text.split(',').map(r => r.split(':').map(Number)) : []);

function snapshots(text, key) {
  const out = [];
  for (const line of (stringField(text, 'combatProfiles') || '').split('\n').slice(0, 64)) {
    const f = line.split('\t');
    if (f.length !== 16 || f[0] !== key || !/^Player-[\da-f-]+$/i.test(f[5])) continue;
    const [, start, end, encounter, kill, guid, build, level, cls, race, gear, talents, stats, buffs, kind, difficulty] = f;
    if (!/^[A-Z]+$/.test(cls) || !/^[a-zA-Z]+$/.test(race) || !/^(party|raid)$/.test(kind)) continue;
    const sheet = {};
    for (const stat of stats.split(',')) {
      const [k, n] = stat.split(':');
      if (/^(str|agi|sta|int|spi|ap|crit|armor|health|healing|sp[2-7])$/.test(k)) sheet[k] = Number(n) / 100;
    }
    out.push({
      owner: hash(key + guid), start: +start * 1000, end: +end * 1000, encounter: +encounter,
      difficulty: +difficulty, kill: +kill,
      profile: {
        build: +build, level: +level, class: cls[0] + cls.slice(1).toLowerCase(), race, kind,
        gear: rows(gear), talents: rows(talents), stats: sheet, buffs: buffs ? buffs.split(',').map(Number) : []
      }
    });
  }
  return out;
}

class CombatProfiles {
  constructor(file, key, now = Date.now) {
    this.file = file;
    this.key = key;
    this.now = now;
    this.pending = [];
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.key === key) this.pending = saved.pending.filter(p => this.recent(p));
      if (saved.pending.length !== this.pending.length) this.save();
    } catch (_) {}
  }

  recent(p) {
    return p.end >= this.now() - 86400000 && p.end <= this.now() + 60000;
  }

  save() {
    this.pending = this.pending.filter(p => this.recent(p)).slice(-64);
    fs.writeFileSync(this.file, JSON.stringify({ key: this.key, pending: this.pending }), { mode: 0o600 });
  }

  attach(log, onError) {
    const previous = log.onLine;
    let pull;
    log.onLine = (line, fight) => {
      previous?.(line, fight);
      const { event, f, t } = line;
      if (event === 'COMBAT_LOG_VERSION') pull = null;
      if (event === 'ENCOUNTER_START') {
        pull = log.logVersion >= 20 && fight ? {
          encounter: +f[1], difficulty: +f[3], start: t, mine: new Set(), white: new Map()
        } : null;
        return;
      }
      if (!pull) return;
      if (event === 'ENCOUNTER_END') {
        const p = pull;
        pull = null;
        if (!fight || fight.start !== p.start || p.encounter !== +f[1] || p.difficulty !== +f[3]) return;
        try {
          this.finish(log, fight, p);
        } catch (e) {
          onError(e);
        }
        return;
      }
      // AFFILIATION_MINE and a player GUID. Never infer ownership from a name.
      for (const i of [1, 5]) if ((parseInt(f[i + 2], 16) & 1) && f[i]?.startsWith('Player-')) pull.mine.add(f[i]);
      if (!pull.mine.has(f[1]) || !/^(Creature|Vehicle)-/.test(f[5])) return;
      // Use normalized melee events only. The reader's 'white' includes Auto Shot.
      if (event !== 'SWING_DAMAGE' && event !== 'SWING_MISSED') return;
      const hit = event === 'SWING_DAMAGE';
      const { rest } = CombatLog.suffix(f, 0, hit ? 9 : 1);
      const outcome = hit ? (['1', 'true'].includes(rest[7]) ? 'glance' : 'hit') : rest[0]?.toLowerCase();
      if (!['hit', 'glance', 'miss', 'dodge', 'parry', 'block'].includes(outcome)) return;
      const row = pull.white.get(f[5]) || { attempts: 0, glance: 0, miss: 0, dodge: 0, parry: 0, block: 0 };
      row.attempts++;
      if (outcome !== 'hit') row[outcome]++;
      pull.white.set(f[5], row);
    };
  }

  finish(log, fight, p) {
    const ms = fight.end - p.start;
    if (p.mine.size !== 1 || ms < 30000 || ms > 900000 || !this.recent(fight)) return;
    const [guid] = p.mine;
    const actor = fight.actors.get(guid);
    if (!actor) return;
    const totals = { damage: 0, heal: 0, overheal: 0 };
    for (const ab of actor.abilities.values()) for (const k of Object.keys(totals)) totals[k] += ab[k];
    if (!totals.damage && !totals.heal && !actor.taken) return;
    const swings = new Map();
    for (const [target, counts] of p.white) {
      const level = log.levels.get(target);
      if (!level) continue;
      const row = swings.get(level) || { level };
      for (const [k, n] of Object.entries(counts)) row[k] = (row[k] || 0) + n;
      swings.set(level, row);
    }
    const owner = hash(this.key + guid);
    const id = hash([owner, p.start, p.encounter].join('/'));
    if (this.pending.some(x => x.data.id === id)) return;
    const main = [...fight.hostile.entries()].sort((a, b) => b[1].damage - a[1].damage)[0]?.[0];
    const targetLevel = log.levels.get(main) || 0;
    // A rough activity indicator, never a divisor for DPS/HPS. Count time
    // beyond four seconds between logged actions, including the final pause.
    const delayed = actor.gaps.reduce((sum, [a,b]) => sum + Math.max(0, b - a - 4000), 0);
    const tail = Math.max(0, fight.end - (actor.lastAction ?? fight.start) - 4000);
    const activeMs = Math.max(0, ms - delayed - tail);
    const data = {
      id, ms, activeMs, targetLevel, encounter: p.encounter, difficulty: p.difficulty, kill: Number(fight.success),
      ...totals, taken: actor.taken, deaths: actor.deaths.length, swings: [...swings.values()]
    };
    this.pending.push({ owner, start: p.start, end: fight.end, data });
    this.save();
  }

  match(files, queue) {
    if (!this.pending.length) return 0;
    const profiles = [];
    for (const file of files) {
      try {
        profiles.push(...snapshots(fs.readFileSync(file, 'utf8'), this.key));
      } catch (_) {}
    }
    const paired = new Set();
    for (const p of this.pending) {
      if (!this.recent(p)) continue;
      const matches = profiles.filter(s =>
        s.owner === p.owner && s.encounter === p.data.encounter && s.difficulty === p.data.difficulty &&
        s.kill === p.data.kill && Math.abs(s.start - p.start) <= 3000 && Math.abs(s.end - p.end) <= 3000);
      if (matches.length !== 1) continue;
      queue.add({
        kind: 'combatProfile', key: this.key, title: 'Private encounter measurement',
        data: { ...p.data, profile: matches[0].profile }
      });
      paired.add(p);
    }
    if (paired.size || this.pending.some(p => !this.recent(p))) {
      this.pending = this.pending.filter(p => !paired.has(p));
      this.save();
    }
    return paired.size;
  }
}

module.exports = { CombatProfiles, snapshots };

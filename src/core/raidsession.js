/* Raid and dungeon nights as one report (the site's raid_api.py), from the log the app
 * follows. Everything between two zone changes is a session: its fights' summaries (from
 * the reader) and each fight's events, packed like the site's analyzer does
 * (normalize.js FightBundles). When a session ends (the zone changes, the log goes quiet
 * for a while, or the app stops) it is a raid (a boss fight for 10 or more), a dungeon
 * (another boss fight) or personal (no boss fight): a raid or dungeon becomes one report
 * to publish; a personal session hands its fights back for the private analyses. */
const { events: N } = require('./combatlog');

const QUIET_MS = 20 * 60 * 1000; // a session ends after this long without new fights

class Session {
  constructor(zone) {
    this.zone = zone;
    this.bundles = new N.FightBundles({ sourceLogId: 'companion' });
    this.fightIds = new Set();
    this.summaries = [];
    this.closedAt = null; // wall clock, when the zone changed
  }
}

class RaidSessions {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.current = new Session(null);
    this.closing = [];
    this.normalizer = null;
    this.lastFight = now();
  }

  // A new reader (a new log file): its lines feed the current session.
  attach(log) {
    if (this.current.fightIds.size) this.rotate(null);
    this.normalizer = new N.Normalizer({ sourceLogId: 'companion', onEvent: e => this.event(e) });
    this.normalizer.attach(log);
  }

  event(e) {
    if (e.type === 'ZONE_CHANGE') {
      if (e.result?.zone !== this.current.zone) this.rotate(e.result?.zone || null);
      return;
    }
    if (!e.fightId) return;
    this.current.fightIds.add(e.fightId);
    this.current.bundles.add(e);
  }

  rotate(zone) {
    if (this.current.fightIds.size) {
      this.current.closedAt = this.now();
      this.closing.push(this.current);
    }
    this.current = new Session(zone);
  }

  // Finished fights from the reader go to the session they were read in.
  take(summaries) {
    for (const f of summaries) {
      const s = [this.current, ...this.closing].find(x => x.fightIds.has(f.id));
      if (s) s.summaries.push(f);
      this.lastFight = this.now();
    }
  }

  // Sessions that are over, finished: [{type, report, bundles} | {type: 'personal', fights}].
  async ready({ all = false } = {}) {
    const t = this.now();
    if (all || (this.current.fightIds.size && t - this.lastFight > QUIET_MS)) this.rotate(this.current.zone);
    const done = this.closing.filter(s => all || t - s.closedAt > 15000);
    this.closing = this.closing.filter(s => !done.includes(s));
    const out = [];
    for (const s of done) out.push(await this.finish(s));
    return out.filter(x => (x.type === 'personal' ? x.fights.length : x.report.fights.length));
  }

  async finish(s) {
    const format = this.normalizer ? this.normalizer.report() : {};
    const groups = Object.entries(format.fightGroups || {})
      .filter(([id]) => s.fightIds.has(id))
      .map(([, g]) => g);
    const fights = s.summaries.sort((a, b) => a.start - b.start);
    const bosses = fights.filter(f => f.kind === 'boss');
    const packed = await s.bundles.finish(fights.map(f => f.id));
    if (!bosses.length) return { type: 'personal', fights };
    const type = groups.some(g => g.groupSize >= 10) ? 'raid' : 'dungeon';
    const zones = format.fightZones || {};
    const raid = bosses.map(f => zones[f.id]).find(Boolean) || s.zone || '';
    const report = {
      schema: 1,
      detail: 2,
      source: 'companion',
      version: this.normalizer?.log?.version || '',
      start: fights[0].start,
      end: Math.max(...fights.map(f => f.start + f.duration * 1000)),
      fights,
      format: { ...format, fightZones: Object.fromEntries(fights.map(f => [f.id, zones[f.id] || null])) }
    };
    return { type, raid, report, bundles: packed.filter(b => fights.some(f => f.id === b.fightId)) };
  }
}

module.exports = { RaidSessions, QUIET_MS };

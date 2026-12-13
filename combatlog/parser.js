/* WoWCombatLog.txt reader (window.FGLCombatLog in the browser and its Web Worker,
 * module.exports in Node for tests and tools/validate_sim_with_logs.cjs).
 *
 * Reads the game's combat log line by line (the client format: a timestamp, two
 * spaces, then EVENT,fields...), with or without advanced logging. It groups events
 * into fights (ENCOUNTER_START/END for bosses, otherwise combat separated by 8 s
 * without damage), attributes pets to their owners, and aggregates per player:
 * damage and healing per ability with hits, crits, misses, dodges, parries,
 * glancing and crushing blows, casts, buff and debuff uptime, resources gained,
 * cooldown use, idle time between casts, and deaths with the hits before them.
 * For a closer look (detail 2): smallest, biggest and average hits and crits per
 * ability, damage and healing per target, damage taken by ability and source (with
 * what was avoided), healing received, damage/healing/taken over time (5 s steps),
 * the cast sequence, when each buff and debuff was up, interrupts and dispels, and
 * per enemy the damage it took and what it hit players with.
 *
 * Only that compact analysis leaves the reader; the raw file stays in the browser.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FGLCombatLog = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const GAP = 8000; // ms without damage that ends a fight outside encounters
  const MIN_FIGHT = 5000;
  const ADVANCED = 17; // fields of the advanced-logging block
  const TYPE_PLAYER = 0x400,
    TYPE_PET = 0x1000,
    TYPE_GUARDIAN = 0x2000,
    REACTION_HOSTILE = 0x40,
    CONTROL_PLAYER = 0x100;
  const POWER = { 0: 'mana', 1: 'rage', 2: 'focus', 3: 'energy', 4: 'happiness', 6: 'runic power' };
  // Abilities that tell a player's class.
  const SIGNATURES = {
    Warrior: [
      'Heroic Strike',
      'Bloodthirst',
      'Mortal Strike',
      'Whirlwind',
      'Battle Shout',
      'Sunder Armor',
      'Execute',
      'Revenge',
      'Shield Slam',
      'Overpower',
      'Cleave'
    ],
    Rogue: ['Sinister Strike', 'Backstab', 'Eviscerate', 'Slice and Dice', 'Hemorrhage', 'Rupture', 'Ambush'],
    Mage: ['Frostbolt', 'Fireball', 'Arcane Missiles', 'Scorch', 'Arcane Explosion', 'Fire Blast', 'Pyroblast'],
    Warlock: [
      'Shadow Bolt',
      'Corruption',
      'Curse of Agony',
      'Immolate',
      'Life Tap',
      'Searing Pain',
      'Curse of the Elements'
    ],
    Priest: [
      'Greater Heal',
      'Flash Heal',
      'Renew',
      'Mind Blast',
      'Power Word: Shield',
      'Prayer of Healing',
      'Mind Flay',
      'Smite'
    ],
    Druid: [
      'Healing Touch',
      'Rejuvenation',
      'Regrowth',
      'Moonfire',
      'Wrath',
      'Starfire',
      'Shred',
      'Maul',
      'Ferocious Bite'
    ],
    Shaman: [
      'Lightning Bolt',
      'Chain Heal',
      'Healing Wave',
      'Lesser Healing Wave',
      'Stormstrike',
      'Earth Shock',
      'Chain Lightning'
    ],
    Paladin: [
      'Holy Light',
      'Flash of Light',
      'Judgement',
      'Holy Shock',
      'Consecration',
      'Seal of Righteousness',
      'Crusader Strike'
    ],
    Hunter: ['Auto Shot', 'Aimed Shot', 'Multi-Shot', 'Arcane Shot', 'Serpent Sting', "Hunter's Mark", 'Steady Shot']
  };
  const CLASS_OF = new Map(Object.entries(SIGNATURES).flatMap(([cls, list]) => list.map(n => [n, cls])));
  // Cooldowns worth using every time they are ready (seconds).
  const COOLDOWNS = {
    Warrior: { 'Death Wish': 180, Bloodrage: 60, 'Sweeping Strikes': 30 },
    Rogue: { 'Adrenaline Rush': 300, 'Blade Flurry': 120, 'Cold Blood': 180 },
    Mage: { 'Arcane Power': 180, 'Presence of Mind': 180, Combustion: 180, 'Icy Veins': 180 },
    Warlock: { 'Amplify Curse': 180 },
    Priest: { 'Inner Focus': 180, 'Power Infusion': 180 },
    Druid: { Innervate: 360, "Nature's Swiftness": 180 },
    // Lightning Mastery: Elemental Mastery's name from the launch build (1.60.1.70790).
    Shaman: { 'Lightning Mastery': 180, 'Elemental Mastery': 180, "Nature's Swiftness": 180 },
    Paladin: { 'Divine Favor': 120 },
    Hunter: { 'Rapid Fire': 300, 'Bestial Wrath': 120 }
  };
  // Buffs a player keeps up on themselves.
  const MAINTAINED = {
    Warrior: ['Battle Shout'],
    Rogue: ['Slice and Dice'],
    Mage: ['Mage Armor', 'Frost Armor', 'Ice Armor', 'Molten Armor'],
    Warlock: ['Demon Armor', 'Demon Skin'],
    Priest: ['Inner Fire'],
    Druid: ['Moonkin Form'],
    Shaman: ['Lightning Shield', 'Water Shield'],
    Paladin: ['Seal of Righteousness', 'Seal of Command', 'Seal of Wisdom', 'Seal of Light'],
    Hunter: ['Aspect of the Hawk', 'Trueshot Aura']
  };
  const STEP = 5; // seconds per step of the over-time series
  const IDLE_MS = 4000; // a player doing nothing for longer than this is a gap
  const MOVING = 1.5; // yards per second: faster than this between two samples is moving
  const SCHOOL = { 1: 'Physical', 2: 'Holy', 4: 'Fire', 8: 'Nature', 16: 'Frost', 32: 'Shadow', 64: 'Arcane' };
  // Channelled spells: their ticks are the player acting, other ticks (DoTs, HoTs) are not.
  const CHANNELS = new Set([
    'Arcane Missiles',
    'Blizzard',
    'Drain Life',
    'Drain Mana',
    'Drain Soul',
    'Evocation',
    'Hellfire',
    'Hurricane',
    'Mind Flay',
    'Rain of Fire',
    'Tranquility',
    'Volley',
    'First Aid'
  ]);
  const CONSUMABLE =
    /Potion|Healthstone|^Restore (Mana|Energy)$|^(Great |Mighty )?Rage$|Free Action|Invulnerability|Sapper|Grenade|Dynamite|^First Aid$/;
  const MAX_CASTS = 1000; // casts kept per player for the cast sequence
  const MAX_SPANS = 120; // up-and-down spans kept per buff or debuff
  const RECAP = 12; // events kept before a death
  const CASTERS = new Set(['Mage', 'Warlock', 'Priest', 'Shaman', 'Druid', 'Paladin', 'Hunter']);

  /** One line of the log: CSV with quoted names that may hold commas. */
  class Line {
    static fields(text) {
      const out = [];
      let i = 0;
      while (i <= text.length) {
        if (text[i] === '"') {
          const end = text.indexOf('"', i + 1);
          out.push(text.slice(i + 1, end < 0 ? text.length : end));
          i = (end < 0 ? text.length : end) + 2;
        } else {
          let end = text.indexOf(',', i);
          if (end < 0) end = text.length;
          out.push(text.slice(i, end));
          i = end + 1;
        }
      }
      return out;
    }

    // "10/27 21:03:04.123" or "10/27/2026 21:03:04.1234-4" -> UTC ms (Clock).
    static time(stamp, clock = new Clock()) {
      return clock.at(stamp);
    }

    static parse(raw, clock) {
      const split = raw.indexOf('  ');
      if (split < 0) return null;
      const t = Line.time(raw.slice(0, split), clock);
      if (!Number.isFinite(t)) return null;
      const f = Line.fields(raw.slice(split + 2).trim());
      return { t, event: f[0], f };
    }
  }

  /** The log's timestamps as UTC milliseconds. A line may carry its year and time zone
   * ("10/27/2026 21:03:04.1234-4": UTC-4); when it does not, the year comes from the
   * file (when it was last written, `endsAt`) and the zone from the computer that wrote
   * it (`offsetMinutes`, east of UTC). Within one log the year goes up at New Year, and
   * the hour a clock goes back in autumn (without a zone) is taken out, so times only
   * go forward. What it found is in `stats` (the format report shows it). */
  class Clock {
    static STAMP =
      /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([+-])(\d{1,2})(?::?(\d{2}))?)?/;

    constructor({ year, endsAt, offsetMinutes } = {}) {
      this.year = Number.isInteger(year) ? year : null;
      this.endsAt = Number.isFinite(endsAt) ? endsAt : null;
      this.offset = Number.isFinite(offsetMinutes) ? offsetMinutes : 0;
      this.month = null;
      this.last = null;
      this.shift = 0;
      this.stats = {
        withYear: 0,
        withZone: 0,
        yearFrom: this.year !== null ? 'given' : null, // 'log' | 'given' | 'file' | 'assumed'
        rollovers: 0,
        clockBack: 0,
        outOfOrder: 0,
        invalid: 0
      };
    }

    // The year of a line without one: the file's year, one less if the log began in a
    // later month than the file was written (December lines in a January file).
    yearFor(month) {
      if (this.year === null) {
        if (this.endsAt !== null) {
          const end = new Date(this.endsAt);
          this.year = end.getUTCFullYear() - (month > end.getUTCMonth() + 1 ? 1 : 0);
          this.stats.yearFrom = 'file';
        } else {
          this.year = new Date().getUTCFullYear();
          this.stats.yearFrom = 'assumed';
        }
      } else if (this.month !== null && this.month - month >= 6) {
        this.year++;
        this.stats.rollovers++;
      }
      this.month = month;
      return this.year;
    }

    at(stamp) {
      const m = Clock.STAMP.exec(stamp);
      if (!m) {
        this.stats.invalid++;
        return NaN;
      }
      const month = +m[1];
      let year;
      if (m[3]) {
        year = +m[3] + (m[3].length === 2 ? 2000 : 0);
        this.stats.withYear++;
        this.stats.yearFrom ||= 'log';
      } else year = this.yearFor(month);
      let offset = this.offset;
      if (m[8]) {
        offset = (m[8] === '-' ? -1 : 1) * (+m[9] * 60 + (m[10] ? +m[10] : 0));
        this.stats.withZone++;
      }
      const frac = m[7] ? Math.round(+('0.' + m[7]) * 1000) : 0;
      let ms = Date.UTC(year, month - 1, +m[2], +m[4], +m[5], +m[6], frac) - offset * 60000 + this.shift;
      if (!Number.isFinite(ms)) {
        this.stats.invalid++;
        return NaN;
      }
      if (this.last !== null && ms < this.last) {
        const back = this.last - ms;
        // Without a zone in the line, a clock set back an hour (summer time ends).
        if (!m[8] && back > 30 * 60000 && back < 150 * 60000) {
          const hours = Math.round(back / 3600000) * 3600000;
          this.shift += hours;
          ms += hours;
          this.stats.clockBack++;
        } else this.stats.outOfOrder++;
      }
      this.last = Math.max(this.last ?? ms, ms);
      return ms;
    }
  }

  const round1 = x => Math.round(x * 10) / 10;
  const num = v => (v === undefined || v === '' || v === 'nil' ? 0 : +v || 0);
  const flag = v => v === '1' || v === 'true';

  class Interval {
    constructor() {
      this.open = null;
      this.total = 0;
      this.count = 0;
      this.spans = []; // [from, to] in ms, when it was up
    }
    on(t) {
      if (this.open === null) {
        this.open = t;
        this.count++;
      }
    }
    off(t) {
      if (this.open !== null) {
        this.total += Math.max(0, t - this.open);
        if (this.spans.length < MAX_SPANS) this.spans.push([this.open, t]);
      }
      this.open = null;
    }
    // Seconds into the fight, the last one still open at its end.
    spansIn(start, end) {
      const out = this.spans.map(([a, b]) => [Math.max(a, start), Math.min(b, end)]);
      if (this.open !== null && out.length < MAX_SPANS) out.push([Math.max(this.open, start), end]);
      return out.filter(([a, b]) => b > a).map(([a, b]) => [round1((a - start) / 1000), round1((b - start) / 1000)]);
    }
    within(start, end) {
      return this.total + (this.open !== null ? Math.max(0, end - Math.max(this.open, start)) : 0);
    }
  }

  /** One player (pets count for their owner) in one fight. */
  class Actor {
    constructor(guid, name) {
      this.guid = guid;
      this.name = name;
      this.abilities = new Map();
      this.buffs = new Map(); // aura name -> Interval, on this actor
      this.debuffs = new Map(); // target guid -> aura name -> Interval, applied by this actor
      this.casts = [];
      this.resources = {};
      this.deaths = [];
      this.recent = []; // damage taken and healing received, for death recaps
      this.taken = 0;
      this.versus = new Map(); // target guid -> its attack table against this player (by level difference later)
      this.targets = new Map(); // guid -> {name, damage, heal}: whom this player hit or healed
      this.takenBy = new Map(); // source + ability -> damage taken from it
      this.healers = new Map(); // healer name -> healing received
      this.received = 0;
      this.series = { damage: [], heal: [], taken: [] }; // per STEP seconds
      this.interrupts = [];
      this.dispels = 0;
      this.dispelled = []; // {at, with, what, on, type}: what this player dispelled
      this.resurrects = []; // {at, with, on}: whom this player brought back
      this.afflicted = new Map(); // debuff name -> {iv: Interval, by}: debuffs on this player
      this.gains = new Map(); // resource + spell -> {type, name, amount}
      this.first = Infinity;
      this.last = 0;
      this.shielded = 0; // damage this player's shields absorbed on others
      this.schools = {}; // damage taken by magic school
      this.move = { yards: 0, moving: 0, samples: 0, last: null }; // from the advanced positions
      this.power = { type: null, steps: [], min: null, last: null }; // share of the resource, per STEP
      this.gaps = []; // [from, to]: nothing done in between (while alive)
      this.lastAction = null;
      this.dead = null; // when this player died, until resurrected
      this.deadFor = 0;
    }

    // Something the player did (a cast, a swing, a direct heal): a long pause before it is a gap.
    act(t, fightStart) {
      if (this.dead !== null) return;
      const from = this.lastAction ?? fightStart;
      if (t - from > IDLE_MS) this.gaps.push([from, t]);
      this.lastAction = t;
    }

    // One attempt on a target for the attack table: white (melee, Auto Shot) or special,
    // and what came of it (hits, crits, glance, miss, dodge, parry, block).
    tally(target, white, ...kinds) {
      if (!target) return;
      let v = this.versus.get(target);
      if (!v) this.versus.set(target, (v = { white: {}, special: {} }));
      const part = v[white ? 'white' : 'special'];
      for (const k of kinds) part[k] = (part[k] || 0) + 1;
    }

    // The advanced block about this player: where they stood and how much of their resource was left.
    observe(adv, t, fightStart) {
      const x = num(adv[12]),
        y = num(adv[13]);
      if (x || y) {
        const last = this.move.last;
        if (last && t > last.t && t - last.t <= 5000) {
          const d = Math.hypot(x - last.x, y - last.y);
          if (d < 60) {
            this.move.yards += d;
            if (d / ((t - last.t) / 1000) > MOVING) this.move.moving += t - last.t;
          }
        }
        this.move.last = { t, x, y };
        this.move.samples++;
      }
      const max = num(adv[10]);
      if (max > 0) {
        const share = Math.max(0, Math.min(1, num(adv[9]) / max));
        if (this.power.type === null) this.power.type = num(adv[8]);
        if (num(adv[8]) !== this.power.type) return;
        const i = Math.max(0, Math.floor((t - fightStart) / 1000 / STEP));
        this.power.steps[i] = share;
        this.power.min = this.power.min === null ? share : Math.min(this.power.min, share);
        this.power.last = share;
      }
    }

    ability(key, name, school) {
      let a = this.abilities.get(key);
      if (!a)
        this.abilities.set(
          key,
          (a = {
            name,
            school,
            damage: 0,
            heal: 0,
            overheal: 0,
            hits: 0,
            crits: 0,
            ticks: 0,
            casts: 0,
            miss: 0,
            dodge: 0,
            parry: 0,
            glance: 0,
            crush: 0,
            block: 0,
            resist: 0,
            absorb: 0,
            other: 0,
            min: 0, // smallest and biggest normal hit, and the same for crits
            max: 0,
            critMin: 0,
            critMax: 0,
            hitDamage: 0, // of normal hits (not crits, not ticks)
            critDamage: 0,
            tickDamage: 0,
            absorbed: 0, // amounts taken off hits by the target
            blocked: 0,
            resisted: 0,
            shield: 0 // damage this ability (a shield) absorbed
          })
        );
      return a;
    }

    seen(t) {
      if (t < this.first) this.first = t;
      if (t > this.last) this.last = t;
    }

    add(kind, fightStart, t, amount) {
      const i = Math.max(0, Math.floor((t - fightStart) / 1000 / STEP)),
        list = this.series[kind];
      while (list.length <= i) list.push(0);
      list[i] += amount;
    }

    target(guid, name) {
      let x = this.targets.get(guid);
      if (!x)
        this.targets.set(
          guid,
          (x = { name: name || 'Unknown', damage: 0, heal: 0, overheal: 0, shield: 0, spells: new Map() })
        );
      return x;
    }

    // Damage taken from one ability of one source.
    hitBy(source, ability) {
      const key = source + '\u0000' + ability;
      let x = this.takenBy.get(key);
      if (!x)
        this.takenBy.set(
          key,
          (x = {
            by: source,
            name: ability,
            amount: 0,
            hits: 0,
            crits: 0,
            crush: 0,
            max: 0,
            miss: 0,
            dodge: 0,
            parry: 0,
            block: 0,
            absorbed: 0
          })
        );
      return x;
    }

    remember(entry) {
      this.recent.push(entry);
      if (this.recent.length > RECAP * 2) this.recent.splice(0, this.recent.length - RECAP);
    }
  }

  /** A fight: an encounter, or combat between quiet gaps. */
  class Fight {
    constructor(t, name, kind, id) {
      this.id = id; // F1, F2, ... in the order the log starts them
      this.start = t;
      this.end = t;
      this.name = name;
      this.kind = kind; // 'boss' | 'combat'
      this.success = null;
      this.actors = new Map();
      this.hostile = new Map(); // guid -> {name, damage, done, abilities}: enemies
      this.lastDamage = t;
    }

    actor(guid, name) {
      let a = this.actors.get(guid);
      if (!a) this.actors.set(guid, (a = new Actor(guid, name)));
      if (name && !a.name) a.name = name;
      return a;
    }
  }

  /** Logs from version 20 on (the launch client writes COMBAT_LOG_VERSION 22) differ from the
   * classic layout (version 9) in two places: the advanced block has two more fields after
   * absorb (19 in all), and damage and healing carry a base amount after the amount. Each such
   * line is turned into the classic layout as it is read, so the reader and the normalizer
   * (which reads the same line) take the fields where they always have. */
  class ModernLayout {
    static FROM = 20;
    static EXTRA = 2; // advanced fields after absorb (block index 8)
    static GUID = /^(Player|Creature|Pet|Vehicle|GameObject|Item|Corpse|Vignette|Cast|0000000000000000)/;

    static prefix(event) {
      if (event.startsWith('SWING_')) return 0;
      if (event.startsWith('ENVIRONMENTAL_')) return 1;
      if (
        event.startsWith('SPELL_') ||
        event.startsWith('RANGE_') ||
        event.startsWith('DAMAGE_SHIELD') ||
        event === 'DAMAGE_SPLIT'
      )
        return 3;
      return null;
    }

    static classic(event, f) {
      const prefix = ModernLayout.prefix(event);
      if (prefix === null || f.length < 9 + prefix) return f;
      let at = 9 + prefix;
      // The advanced block starts with the unit and its owner, both GUIDs.
      if (ModernLayout.GUID.test(f[at] || '') && ModernLayout.GUID.test(f[at + 1] || '') && f.length >= at + 19) {
        f = f.slice(0, at + 8).concat(f.slice(at + 8 + ModernLayout.EXTRA));
        at += ADVANCED;
      }
      const damage = /_DAMAGE$/.test(event) && !event.includes('DURABILITY'),
        heal = event.endsWith('_HEAL');
      if ((damage || heal || event === 'DAMAGE_SPLIT' || event === 'DAMAGE_SHIELD') && f.length > at + 1)
        f = f.slice(0, at + 1).concat(f.slice(at + 2));
      return f;
    }
  }

  class CombatLog {
    // options.clock: the Clock's options (year, endsAt, offsetMinutes); options.onLine(line, fight):
    // called with every line read and the fight it counted for (null between fights), for the
    // event stream (js/combatlog/normalize.js). The summary is the same either way.
    constructor(options = {}) {
      this.clock = new Clock(options.clock);
      this.onLine = options.onLine || null;
      this.fightCount = 0;
      this.at = null;
      this.owners = new Map(); // pet guid -> owner guid
      this.auras = new Map(); // unit guid -> aura name -> {kind, by}: what is up right now
      this.names = new Map(); // guid -> name
      this.levels = new Map(); // guid -> level, from the advanced blocks (players and creatures)
      this.fights = [];
      this.current = null;
      this.encounter = null;
      this.lines = 0;
      this.skipped = 0;
      this.version = '';
      this.logVersion = 0; // COMBAT_LOG_VERSION's number: 20 and up is the modern layout
      this.first = null;
      this.last = null;
    }

    static isPlayer(flags) {
      return (flags & TYPE_PLAYER) !== 0 && (flags & CONTROL_PLAYER) !== 0;
    }

    static isPet(flags) {
      return (flags & (TYPE_PET | TYPE_GUARDIAN)) !== 0 && (flags & CONTROL_PLAYER) !== 0;
    }

    // The player behind a unit: itself, or the owner of its pet.
    playerOf(guid, flags) {
      if (CombatLog.isPlayer(flags)) return guid;
      if (CombatLog.isPet(flags)) return this.owners.get(guid) || null;
      return null;
    }

    fight(t, name, kind) {
      if (this.current && kind === 'combat' && t - this.current.lastDamage <= GAP) return this.current;
      this.close(t);
      this.current = new Fight(t, name, kind, 'F' + ++this.fightCount);
      this.fights.push(this.current);
      this.seed(this.current);
      return this.current;
    }

    // Buffs and debuffs already up when a fight starts (Battle Shout before the pull).
    seed(fight) {
      for (const [guid, auras] of this.auras)
        for (const [name, { kind, by }] of auras) {
          if (kind === 'BUFF' && by === 'self') {
            const a = fight.actor(guid, this.names.get(guid));
            const iv = new Interval();
            iv.on(fight.start);
            a.buffs.set(name, iv);
          } else if (kind === 'DEBUFF' && by) {
            const a = fight.actor(by, this.names.get(by));
            const target = a.debuffs.get(guid) || new Map();
            a.debuffs.set(guid, target);
            const iv = new Interval();
            iv.on(fight.start);
            target.set(name, iv);
          }
        }
    }

    close(t) {
      const f = this.current;
      if (!f) return;
      if (f.kind === 'combat') f.end = Math.min(f.end, f.lastDamage);
      this.current = null;
    }

    push(raw) {
      this.lines++;
      const line = Line.parse(raw, this.clock);
      if (!line) {
        this.skipped++;
        return;
      }
      if (this.first === null) this.first = line.t;
      this.last = line.t;
      this.at = null;
      if (this.logVersion >= ModernLayout.FROM && line.event !== 'COMBAT_LOG_VERSION')
        line.f = ModernLayout.classic(line.event, line.f);
      this.read(line);
      if (this.onLine) this.onLine(line, this.at);
    }

    read(line) {
      const { t, event, f } = line;
      if (event === 'COMBAT_LOG_VERSION') {
        this.version = f.slice(1).join(',');
        this.logVersion = +f[1] || 0;
        return;
      }
      if (event === 'ENCOUNTER_START') {
        this.close(t);
        this.current = new Fight(t, f[2] || 'Encounter', 'boss', 'F' + ++this.fightCount);
        this.fights.push(this.current);
        this.encounter = this.current;
        this.at = this.current;
        this.seed(this.current);
        return;
      }
      if (event === 'ENCOUNTER_END') {
        if (this.encounter) {
          this.at = this.encounter;
          this.encounter.end = t;
          this.encounter.success = f[5] === '1';
        }
        this.encounter = null;
        this.current = null;
        return;
      }
      if (f.length < 9) return;
      const src = f[1],
        srcName = f[2],
        srcFlags = parseInt(f[3], 16) || 0,
        dst = f[5],
        dstName = f[6],
        dstFlags = parseInt(f[7], 16) || 0;
      if (srcName && srcName !== 'nil') this.names.set(src, srcName);
      if (dstName && dstName !== 'nil') this.names.set(dst, dstName);
      if (event === 'SPELL_SUMMON' && CombatLog.isPlayer(srcFlags)) this.owners.set(dst, src);
      this.event(t, event, f, src, srcName, srcFlags, dst, dstName, dstFlags);
    }

    // The suffix fields after the base, prefix and (if present) advanced blocks.
    static suffix(f, prefix, minimum) {
      let at = 9 + prefix;
      if (f.length - at >= ADVANCED + minimum) {
        // Advanced block: its owner GUID names the owner of a pet.
        at += ADVANCED;
      }
      return { rest: f.slice(at), advanced: at > 9 + prefix ? f.slice(9 + prefix, 9 + prefix + ADVANCED) : null };
    }

    // The advanced block of a line describes its source or its target; a player's feeds their
    // movement and resource.
    observe(fight, adv, t) {
      if (adv && adv[0]) {
        const level = num(adv[16]);
        // From version 20 on a player's field there is their average item level, not the level.
        const itemLevel = this.logVersion >= ModernLayout.FROM && /^Player-/.test(adv[0]);
        if (level > 0 && level < 100 && !itemLevel) this.levels.set(adv[0], level);
      }
      if (!adv || !/^Player-/.test(adv[0] || '')) return;
      fight.actor(adv[0], this.names.get(adv[0])).observe(adv, t, fight.start);
    }

    event(t, event, f, src, srcName, srcFlags, dst, dstName, dstFlags) {
      const swing = event.startsWith('SWING_'),
        range = event.startsWith('RANGE_'),
        spell = event.startsWith('SPELL_'),
        prefix = swing ? 0 : spell || range ? 3 : event.startsWith('ENVIRONMENTAL_') ? 1 : 0;
      const spellId = prefix === 3 ? f[9] : '',
        spellName = prefix === 3 ? f[10] : swing ? 'Melee' : event.startsWith('ENVIRONMENTAL_') ? f[9] : '',
        school = prefix === 3 ? f[11] : '';
      const by = this.playerOf(src, srcFlags),
        on = this.playerOf(dst, dstFlags);
      const pet = by && by !== src;
      // Off-hand swings are counted apart (the attack table differs for the off hand).
      let offHand = false;
      const keyOf = () => (pet ? 'pet:' : '') + (swing ? (offHand ? 'melee-oh' : 'melee') : spellId || spellName);
      const label = () =>
        (pet ? (this.names.get(src) || 'Pet') + ': ' : '') + (swing && offHand ? 'Melee (off hand)' : spellName);
      const damage = event.endsWith('_DAMAGE') && !event.endsWith('DURABILITY_DAMAGE');
      const hostileHit = (damage || event.endsWith('_MISSED')) && by && !on && dstFlags & REACTION_HOSTILE;
      const hostileTaken = damage && on && !by && srcFlags & REACTION_HOSTILE;

      // Fights outside encounters start with the first blow between players and enemies.
      let fight = this.encounter;
      if (!fight && (hostileHit || hostileTaken)) fight = this.fight(t, hostileHit ? dstName : srcName, 'combat');
      if (!fight) fight = this.current;
      // Between fights (healing up, buffing) only the aura state is kept.
      const quiet = !fight || (fight.kind === 'combat' && t - fight.lastDamage > GAP);
      if (event === 'SPELL_AURA_APPLIED' || event === 'SPELL_AURA_REFRESH' || event === 'SPELL_AURA_REMOVED') {
        const units = this.auras.get(dst) || new Map();
        this.auras.set(dst, units);
        if (event === 'SPELL_AURA_REMOVED') units.delete(spellName);
        else units.set(spellName, { kind: f[12], by: on && dst === on ? 'self' : by && !on && !pet ? by : null });
      }
      if (quiet) return;
      this.at = fight;
      if (hostileHit || hostileTaken) {
        fight.lastDamage = t;
        if (fight.kind === 'combat') fight.end = t;
      }

      // A shield took a hit: credited to the one who cast it (the shield's caster, its spell).
      if (event === 'SPELL_ABSORBED') {
        const k = /^(Player|Creature|Pet|Vehicle)-/.test(f[9] || '') ? 9 : 12;
        const caster = f[k],
          casterFlags = parseInt(f[k + 2], 16) || 0,
          amount = num(f[k + 7]);
        const p = this.playerOf(caster, casterFlags);
        if (p && p === caster && amount > 0) {
          const a = fight.actor(p, this.names.get(p));
          a.ability(f[k + 4] || f[k + 5], f[k + 5] || 'Absorb', f[k + 6]).shield += amount;
          a.shielded += amount;
          a.target(dst, dstName).shield += amount;
        }
        return;
      }
      if (damage) {
        const { rest, advanced } = CombatLog.suffix(f, prefix, 9);
        this.observe(fight, advanced, t);
        // Advanced logging names a pet's owner.
        if (advanced && !by && CombatLog.isPet(srcFlags) && /^Player-/.test(advanced[1] || ''))
          this.owners.set(src, advanced[1]);
        offHand = swing && flag(rest[9]);
        const amount = num(rest[0]),
          overkill = Math.max(0, num(rest[1])),
          resisted = num(rest[3]),
          blocked = num(rest[4]),
          absorbed = num(rest[5]),
          crit = flag(rest[6]),
          glancing = flag(rest[7]),
          crushing = flag(rest[8]);
        if (by && !on) {
          const a = fight.actor(by, this.names.get(by));
          a.seen(t);
          const ab = a.ability(keyOf(), label(), school);
          ab.damage += amount;
          ab.absorbed += absorbed;
          ab.blocked += blocked;
          ab.resisted += resisted;
          if (event.includes('PERIODIC')) {
            ab.ticks++;
            ab.tickDamage += amount;
          } else {
            ab.hits++;
            if (crit) {
              ab.crits++;
              ab.critDamage += amount;
              ab.critMin = ab.critMin ? Math.min(ab.critMin, amount) : amount;
              ab.critMax = Math.max(ab.critMax, amount);
            } else {
              ab.hitDamage += amount;
              ab.min = ab.min ? Math.min(ab.min, amount) : amount;
              ab.max = Math.max(ab.max, amount);
            }
            if (glancing) ab.glance++;
            if (crushing) ab.crush++;
            if (!pet)
              a.tally(
                dst,
                swing || spellName === 'Auto Shot',
                'hits',
                ...(crit ? ['crits'] : []),
                ...(glancing ? ['glance'] : [])
              );
          }
          a.add('damage', fight.start, t, amount);
          if (!pet && (!event.includes('PERIODIC') || CHANNELS.has(spellName))) a.act(t, fight.start);
          a.target(dst, dstName).damage += amount;
          if (dstFlags & REACTION_HOSTILE) this.enemy(fight, dst, dstName).damage += amount;
        }
        if (on && dst === on) {
          const a = fight.actor(on, this.names.get(on));
          a.taken += amount;
          a.add('taken', fight.start, t, amount);
          const what = spellName || 'Melee',
            from = by ? this.names.get(by) || srcName : srcName || 'Unknown';
          const x = a.hitBy(from || 'Unknown', what);
          x.amount += amount;
          x.hits++;
          x.absorbed += absorbed;
          if (crit) x.crits++;
          if (crushing) x.crush++;
          x.max = Math.max(x.max, amount);
          const named = prefix === 3 ? parseInt(school, 16) || 0 : swing ? 1 : 0;
          const kind = SCHOOL[named] || (named ? 'Multiple' : 'Other');
          a.schools[kind] = (a.schools[kind] || 0) + amount;
          if (!fight.spread) fight.spread = new Map();
          const hitKey = from + '\u0000' + what;
          if (!fight.spread.has(hitKey)) fight.spread.set(hitKey, new Set());
          fight.spread.get(hitKey).add(on);
          a.remember({ t, by: srcName, what, amount, crit, crushing, overkill });
          if (!by && srcFlags & REACTION_HOSTILE) {
            const e = this.enemy(fight, src, srcName);
            e.done += amount;
            const hit = e.abilities.get(what) || { name: what, amount: 0, hits: 0, crits: 0, max: 0 };
            hit.amount += amount;
            hit.hits++;
            if (crit) hit.crits++;
            hit.max = Math.max(hit.max, amount);
            e.abilities.set(what, hit);
          }
        }
        return;
      }
      // Attacks on a player that missed, were dodged, parried, blocked or absorbed.
      if (event.endsWith('_MISSED') && on && dst === on && !by) {
        const { rest } = CombatLog.suffix(f, prefix, 1);
        const a = fight.actor(on, this.names.get(on)),
          kind = String(rest[0] || '').toUpperCase();
        const x = a.hitBy(srcName || 'Unknown', spellName || 'Melee');
        if (kind === 'MISS') x.miss++;
        else if (kind === 'DODGE') x.dodge++;
        else if (kind === 'PARRY') x.parry++;
        else if (kind === 'BLOCK') x.block++;
        else if (kind === 'ABSORB') x.absorbed += num(rest[2]);
        return;
      }
      if (event.endsWith('_MISSED') && by && !on) {
        const { rest } = CombatLog.suffix(f, prefix, 1);
        offHand = swing && flag(rest[1]);
        const a = fight.actor(by, this.names.get(by));
        a.seen(t);
        if (!pet) a.act(t, fight.start);
        const ab = a.ability(keyOf(), label(), school),
          kind = String(rest[0] || '').toUpperCase();
        if (kind === 'MISS') ab.miss++;
        else if (kind === 'DODGE') ab.dodge++;
        else if (kind === 'PARRY') ab.parry++;
        else if (kind === 'BLOCK') ab.block++;
        else if (kind === 'RESIST') ab.resist++;
        else if (kind === 'ABSORB') ab.absorb++;
        else ab.other++; // immune, evade, deflect, reflect ...
        if (!pet && ['MISS', 'DODGE', 'PARRY', 'BLOCK'].includes(kind))
          a.tally(dst, swing || spellName === 'Auto Shot', kind.toLowerCase());
        return;
      }
      if (event.endsWith('_HEAL') && by) {
        const { rest, advanced } = CombatLog.suffix(f, prefix, 3);
        this.observe(fight, advanced, t);
        const a = fight.actor(by, this.names.get(by));
        a.seen(t);
        const ab = a.ability(keyOf(), label(), school),
          amount = num(rest[0]),
          over = num(rest[1]);
        const done = amount - over,
          crit = flag(rest[3]);
        ab.heal += done;
        ab.overheal += over;
        if (event.includes('PERIODIC')) {
          ab.ticks++;
          ab.tickDamage += done;
        } else {
          ab.hits++;
          if (crit) {
            ab.crits++;
            ab.critDamage += done;
            ab.critMin = ab.critMin ? Math.min(ab.critMin, amount) : amount;
            ab.critMax = Math.max(ab.critMax, amount);
          } else {
            ab.hitDamage += done;
            ab.min = ab.min ? Math.min(ab.min, amount) : amount;
            ab.max = Math.max(ab.max, amount);
          }
        }
        a.add('heal', fight.start, t, done);
        if (!pet && (!event.includes('PERIODIC') || CHANNELS.has(spellName))) a.act(t, fight.start);
        const tg = a.target(dst, dstName);
        tg.heal += done;
        tg.overheal += over;
        const per = tg.spells.get(spellName) || [0, 0];
        per[0] += done;
        per[1] += over;
        tg.spells.set(spellName, per);
        if (on && dst === on) {
          const healed = fight.actor(on, this.names.get(on));
          healed.received += done;
          const from = this.names.get(by) || srcName || 'Unknown';
          healed.healers.set(from, (healed.healers.get(from) || 0) + done);
          if (done > 0) healed.remember({ t, by: from, what: spellName, amount: -done, crit });
        }
        return;
      }
      if (event === 'SPELL_INTERRUPT' && by && !pet) {
        const { rest } = CombatLog.suffix(f, prefix, 2);
        const a = fight.actor(by, this.names.get(by));
        a.interrupts.push({ at: round1((t - fight.start) / 1000), with: spellName, what: rest[1] || '', on: dstName });
        return;
      }
      if (event === 'SPELL_DISPEL' && by) {
        const { rest } = CombatLog.suffix(f, prefix, 4);
        const a = fight.actor(by, this.names.get(by));
        a.dispels++;
        if (a.dispelled.length < 100)
          a.dispelled.push({
            at: round1((t - fight.start) / 1000),
            with: label(),
            what: rest[1] || '',
            on: dstName || '',
            type: String(rest[3] || '')
          });
        return;
      }
      if (event === 'SPELL_CAST_SUCCESS' && !by && srcFlags & REACTION_HOSTILE) {
        const e = this.enemy(fight, src, srcName);
        e.casts.set(spellName, (e.casts.get(spellName) || 0) + 1);
        return;
      }
      if (event === 'SPELL_CAST_SUCCESS' && by && !pet) {
        this.observe(fight, CombatLog.suffix(f, prefix, 0).advanced, t);
        const a = fight.actor(by, this.names.get(by));
        a.seen(t);
        a.act(t, fight.start);
        a.ability(keyOf(), label(), school).casts++;
        a.casts.push({ t, name: spellName });
        return;
      }
      if ((event === 'SPELL_ENERGIZE' || event === 'SPELL_PERIODIC_ENERGIZE') && on && dst === on) {
        const { rest, advanced } = CombatLog.suffix(f, prefix, 3);
        this.observe(fight, advanced, t);
        const a = fight.actor(on, this.names.get(on)),
          type = POWER[num(rest[2])] || 'power ' + rest[2];
        const gained = num(rest[0]) - num(rest[1]);
        a.resources[type] = (a.resources[type] || 0) + gained;
        const key = type + '\u0000' + spellName;
        const g = a.gains.get(key) || { type, name: spellName || 'Unknown', amount: 0, count: 0 };
        g.amount += gained;
        g.count++;
        a.gains.set(key, g);
        return;
      }
      if (event === 'SPELL_AURA_APPLIED' || event === 'SPELL_AURA_REFRESH' || event === 'SPELL_AURA_REMOVED') {
        const kind = f[12],
          applied = event !== 'SPELL_AURA_REMOVED';
        if (kind === 'BUFF' && on && dst === on) {
          const a = fight.actor(on, this.names.get(on));
          const iv = a.buffs.get(spellName) || new Interval();
          a.buffs.set(spellName, iv);
          if (applied) iv.on(Math.max(t, fight.start));
          else iv.off(t);
        } else if (kind === 'DEBUFF' && on && dst === on) {
          // Debuffs on a player (from enemies above all): what dispellers could have removed.
          const a = fight.actor(on, this.names.get(on));
          const x = a.afflicted.get(spellName) || { iv: new Interval(), by: by ? '' : srcName || '' };
          a.afflicted.set(spellName, x);
          if (applied) x.iv.on(Math.max(t, fight.start));
          else x.iv.off(t);
        } else if (kind === 'BUFF' && !on && dstFlags & REACTION_HOSTILE) {
          // An enemy's own buffs (enrage, frenzy, shields): what tranquilizing or purging was for.
          const e = this.enemy(fight, dst, dstName);
          const iv = e.buffs.get(spellName) || new Interval();
          e.buffs.set(spellName, iv);
          if (applied) iv.on(Math.max(t, fight.start));
          else iv.off(t);
        } else if (kind === 'DEBUFF' && by && !on && !pet) {
          const a = fight.actor(by, this.names.get(by));
          const target = a.debuffs.get(dst) || new Map();
          a.debuffs.set(dst, target);
          const iv = target.get(spellName) || new Interval();
          target.set(spellName, iv);
          if (applied) iv.on(Math.max(t, fight.start));
          else iv.off(t);
        }
        return;
      }
      if (event === 'UNIT_DIED' && on && dst === on) {
        const a = fight.actor(on, this.names.get(on));
        a.deaths.push({ t, recap: a.recent.slice(-RECAP) });
        if (a.dead === null) a.dead = t;
        a.lastAction = null;
        return;
      }
      if (event === 'SPELL_RESURRECT' && by && !pet) {
        const r = fight.actor(by, this.names.get(by)).resurrects;
        if (r.length < 50) r.push({ at: round1((t - fight.start) / 1000), with: spellName, on: dstName || '' });
      }
      if (event === 'SPELL_RESURRECT' && on && dst === on) {
        const a = fight.actor(on, this.names.get(on));
        if (a.dead !== null) a.deadFor += t - a.dead;
        a.dead = null;
        a.lastAction = t;
      }
    }

    enemy(fight, guid, name) {
      let e = fight.hostile.get(guid);
      if (!e)
        fight.hostile.set(
          guid,
          (e = {
            name: name || 'Unknown',
            damage: 0,
            done: 0,
            abilities: new Map(),
            casts: new Map(),
            buffs: new Map()
          })
        );
      return e;
    }

    // --- the compact analysis ---

    static className(actor) {
      const votes = {};
      for (const ab of actor.abilities.values()) {
        const cls = CLASS_OF.get(ab.name);
        if (cls) votes[cls] = (votes[cls] || 0) + ab.hits + ab.casts + ab.ticks + 1;
      }
      return Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    }

    // Seconds without a cast, beyond a global cooldown and a little reaction time.
    static idle(actor, start, end) {
      const times = actor.casts.map(c => c.t).filter(t => t >= start && t <= end);
      if (times.length < 2) return 0;
      let idle = 0;
      for (let i = 1; i < times.length; i++) idle += Math.max(0, times[i] - times[i - 1] - 2500);
      return idle / 1000;
    }

    summary(fight) {
      const duration = Math.max(1, (fight.end - fight.start) / 1000);
      const main = [...fight.hostile.entries()].sort((a, b) => b[1].damage - a[1].damage)[0];
      const actors = [];
      for (const a of fight.actors.values()) {
        const abilities = [...a.abilities.values()];
        const damage = abilities.reduce((s, x) => s + x.damage, 0),
          heal = abilities.reduce((s, x) => s + x.heal, 0),
          overheal = abilities.reduce((s, x) => s + x.overheal, 0);
        if (!damage && !heal && !a.taken && !a.casts.length) continue;
        const cls = CombatLog.className(a);
        // The attack table by the target's level less the player's (advanced logging tells both):
        // {"+3": {white: {hits, crits, ...}, special: {...}}}, for the simulator's check.
        const byLevel = {},
          mine = this.levels.get(a.guid);
        for (const [target, v] of a.versus) {
          const theirs = this.levels.get(target);
          if (!mine || !theirs) continue;
          const d = Math.max(-10, Math.min(5, theirs - mine)),
            key = (d > 0 ? '+' : '') + d;
          const into = (byLevel[key] ||= { white: {}, special: {} });
          for (const part of ['white', 'special'])
            for (const [k, n] of Object.entries(v[part])) into[part][k] = (into[part][k] || 0) + n;
        }
        const aura = ([name, iv]) => ({
          name,
          uptime: Math.min(1, iv.within(fight.start, fight.end) / 1000 / duration),
          count: iv.count,
          spans: iv.spansIn(fight.start, fight.end)
        });
        const buffs = [...a.buffs.entries()]
          .map(aura)
          .filter(b => b.uptime > 0)
          .sort((x, y) => y.uptime - x.uptime)
          .slice(0, 30);
        const onMain = main ? a.debuffs.get(main[0]) : null;
        const debuffs = onMain ? [...onMain.entries()].map(aura) : [];
        // The cast sequence: names once, then [seconds into the fight, name index].
        const castNames = [],
          index = new Map();
        const casts = a.casts
          .filter(c => c.t >= fight.start && c.t <= fight.end)
          .slice(0, MAX_CASTS)
          .map(c => {
            if (!index.has(c.name)) index.set(c.name, castNames.push(c.name) - 1);
            return [round1((c.t - fight.start) / 1000), index.get(c.name)];
          });
        const steps = Math.ceil(duration / STEP);
        const series = Object.fromEntries(
          Object.entries(a.series).map(([k, list]) => [
            k,
            Array.from({ length: steps }, (_, i) => Math.round(list[i] || 0))
          ])
        );
        const cooldowns = Object.entries(COOLDOWNS[cls] || {})
          .map(([name, cd]) => ({
            name,
            used: a.casts.filter(c => c.name === name).length,
            possible: Math.floor(duration / cd) + 1
          }))
          .filter(c => c.used || abilities.some(x => x.name === c.name) || a.buffs.has(c.name));
        actors.push({
          name: a.name || 'Unknown',
          class: cls,
          damage,
          heal,
          overheal,
          taken: a.taken,
          dps: damage / duration,
          hps: heal / duration,
          abilities: abilities
            .filter(x => x.damage || x.heal || x.casts || x.miss || x.dodge || x.parry)
            .sort((x, y) => y.damage + y.heal - (x.damage + x.heal))
            .slice(0, 40),
          buffs,
          debuffs,
          resources: a.resources,
          cooldowns,
          casts: a.casts.length,
          ...(Object.keys(byLevel).length ? { level: this.levels.get(a.guid), byLevel } : {}),
          idle: CASTERS.has(cls) ? CombatLog.idle(a, fight.start, fight.end) : null,
          deaths: a.deaths.map(d => ({
            at: (d.t - fight.start) / 1000,
            recap: d.recap.map(r => ({ ...r, at: round1((r.t - fight.start) / 1000), t: undefined }))
          })),
          targets: [...a.targets.values()]
            .filter(x => x.damage || x.heal || x.shield)
            .sort((x, y) => y.damage + y.heal + y.shield - (x.damage + x.heal + x.shield))
            .slice(0, 25)
            .map(({ spells, overheal, shield, ...x }) => ({
              ...x,
              ...(overheal ? { overheal } : {}),
              ...(shield ? { shield } : {}),
              ...(x.heal || overheal
                ? {
                    spells: [...spells]
                      .map(([name, [heal, over]]) => ({ name, heal, overheal: over }))
                      .sort((p, q) => q.heal + q.overheal - (p.heal + p.overheal))
                      .slice(0, 8)
                  }
                : {})
            })),
          takenBy: [...a.takenBy.values()]
            .sort((x, y) => y.amount - x.amount)
            .slice(0, 30)
            .map(x => ({ ...x, players: fight.spread?.get(x.by + '\u0000' + x.name)?.size || (x.amount ? 1 : 0) })),
          shielded: a.shielded,
          schools: a.schools,
          movement:
            a.move.samples > 1 ? { yards: Math.round(a.move.yards), moving: round1(a.move.moving / 1000) } : null,
          power:
            a.power.type === null
              ? null
              : {
                  type: POWER[a.power.type] || 'power',
                  steps: Array.from({ length: steps }, (_, i) =>
                    a.power.steps[i] === undefined ? null : Math.round(a.power.steps[i] * 100)
                  ),
                  min: Math.round(a.power.min * 100),
                  end: Math.round(a.power.last * 100)
                },
          gaps: a.gaps
            .filter(([s, e]) => e > fight.start && s < fight.end)
            .map(([s, e]) => ({ at: round1((s - fight.start) / 1000), length: round1((e - s) / 1000) }))
            .sort((x, y) => y.length - x.length)
            .slice(0, 8),
          inactive: round1(a.gaps.reduce((t, [s, e]) => t + (e - s), 0) / 1000),
          deadFor: round1((a.deadFor + (a.dead !== null ? Math.max(0, fight.end - a.dead) : 0)) / 1000),
          consumables: Object.entries(
            a.casts.filter(c => CONSUMABLE.test(c.name)).reduce((m, c) => ((m[c.name] = (m[c.name] || 0) + 1), m), {})
          ).map(([name, count]) => ({ name, count })),
          received: a.received,
          healers: [...a.healers.entries()]
            .map(([name, amount]) => ({ name, amount }))
            .sort((x, y) => y.amount - x.amount)
            .slice(0, 15),
          series,
          sequence: { names: castNames, casts },
          interrupts: a.interrupts.slice(0, 50),
          dispels: a.dispels,
          dispelled: a.dispelled,
          resurrects: a.resurrects,
          afflicted: [...a.afflicted.entries()]
            .map(([name, x]) => ({ ...aura([name, x.iv]), by: x.by }))
            .filter(x => x.uptime > 0)
            .sort((x, y) => y.uptime - x.uptime)
            .slice(0, 25),
          gains: [...a.gains.values()].sort((x, y) => y.amount - x.amount).slice(0, 15)
        });
      }
      actors.sort((x, y) => y.damage + y.heal - (x.damage + x.heal));
      const enemies = [...fight.hostile.values()]
        .filter(e => e.damage || e.done)
        .sort((x, y) => y.damage - x.damage)
        .slice(0, 30)
        .map(e => ({
          name: e.name,
          damage: e.damage,
          done: e.done,
          abilities: [...e.abilities.values()]
            .sort((x, y) => y.amount - x.amount)
            .slice(0, 20)
            .map(x => ({ ...x, players: fight.spread?.get(e.name + '\u0000' + x.name)?.size || 0 })),
          casts: [...e.casts.entries()]
            .map(([name, count]) => ({ name, count }))
            .sort((x, y) => y.count - x.count)
            .slice(0, 20),
          buffs: [...e.buffs.entries()]
            .map(([name, iv]) => ({
              name,
              uptime: Math.min(1, iv.within(fight.start, fight.end) / 1000 / duration),
              count: iv.count,
              spans: iv.spansIn(fight.start, fight.end)
            }))
            .filter(b => b.uptime > 0)
            .sort((x, y) => y.uptime - x.uptime)
            .slice(0, 15)
        }));
      return {
        id: fight.id,
        name: fight.name || main?.[1].name || 'Fight',
        target: main?.[1].name || '',
        kind: fight.kind,
        success: fight.success,
        start: fight.start,
        duration,
        step: STEP,
        enemies,
        actors
      };
    }

    // Fights that are over (an encounter ended, or 8 s without damage before `now`), as
    // summaries, once each; the Companion app reads a log while it is being written.
    takeFinished(now = this.last) {
      const out = [];
      for (const f of [...this.fights]) {
        const open = f === this.encounter || (f === this.current && !(f.kind === 'combat' && now - f.lastDamage > GAP));
        if (open) continue;
        if (f === this.current) this.close(now);
        this.fights.splice(this.fights.indexOf(f), 1);
        if (f.end - f.start >= MIN_FIGHT && f.actors.size) {
          const summary = this.summary(f);
          if (summary.actors.length) out.push(summary);
        }
      }
      return out;
    }

    finish() {
      this.close(this.last || 0);
      const fights = this.fights
        .filter(f => f.end - f.start >= MIN_FIGHT && f.actors.size)
        .map(f => this.summary(f))
        .filter(f => f.actors.length);
      return {
        schema: 1,
        detail: 2,
        version: this.version,
        lines: this.lines,
        skipped: this.skipped,
        start: this.first,
        end: this.last,
        fights
      };
    }
  }

  /** Concrete advice for one player in one fight, each with the reason it is given. */
  class Advice {
    static forActor(fight, a) {
      const out = [];
      const pct = x => Math.round(x * 100) + ' %';
      for (const d of a.deaths)
        out.push({
          kind: 'death',
          text: `You died ${Math.floor(d.at / 60)}:${String(Math.floor(d.at % 60)).padStart(2, '0')} into the fight.`,
          why: d.recap.some(r => r.amount > 0)
            ? 'Last hits: ' +
              d.recap
                .filter(r => r.amount > 0)
                .slice(-5)
                .map(r => `${r.what} ${r.amount}${r.crit ? ' (crit)' : ''}${r.crushing ? ' (crushing)' : ''}`)
                .join(', ') +
              '.'
            : 'No damage was logged just before.'
        });
      if (fight.duration >= 45)
        for (const name of MAINTAINED[a.class] || []) {
          const b = a.buffs.find(x => x.name === name);
          if (b && b.uptime < 0.85)
            out.push({
              kind: 'uptime',
              text: `Keep ${name} up: it was active ${pct(b.uptime)} of the fight.`,
              why: 'Measured from when the buff was applied and when it fell off.'
            });
        }
      for (const c of a.cooldowns)
        if (c.used < c.possible && fight.duration >= 60)
          out.push({
            kind: 'cooldown',
            text: `${c.name}: used ${c.used} of ${c.possible} possible times.`,
            why: 'Its cooldown would have allowed more uses in a fight this long. Saving it for a burn phase can be right; the log cannot tell.'
          });
      const white = a.abilities.filter(x => x.name.startsWith('Melee') || x.name === 'Auto Shot');
      const special = a.abilities.filter(x => !white.includes(x) && x.hits + x.miss > 5 && !x.name.includes(':'));
      const rate = (list, k) => {
        const n = list.reduce((s, x) => s + x.hits + x.miss + x.dodge + x.parry + x.block, 0);
        return n ? list.reduce((s, x) => s + x[k], 0) / n : 0;
      };
      if (special.length && rate(special, 'miss') > 0.06)
        out.push({
          kind: 'hit',
          text: `${pct(rate(special, 'miss'))} of your special attacks missed.`,
          why: 'Against a boss about 8-9 % hit removes most special misses (Classic values; Forever is not verified). Check the hit target in the optimizer.'
        });
      if (white.length && rate(white, 'dodge') + rate(white, 'parry') > 0.08 && rate(white, 'parry') > 0.02)
        out.push({
          kind: 'position',
          text: `${pct(rate(white, 'parry'))} of your melee was parried.`,
          why: 'Bosses parry only from the front: attack from behind. Parries also speed up the boss’s swings.'
        });
      if (a.idle !== null && fight.duration >= 30 && a.idle / fight.duration > 0.15)
        out.push({
          kind: 'idle',
          text: `About ${Math.round(a.idle)} s (${pct(a.idle / fight.duration)}) without casting.`,
          why: 'Counted between casts beyond a global cooldown and a short reaction time. Movement and mechanics can explain it.'
        });
      if (a.heal > 0 && a.overheal / (a.heal + a.overheal) > 0.35)
        out.push({
          kind: 'overheal',
          text: `${pct(a.overheal / (a.heal + a.overheal))} of your healing was overhealing.`,
          why: 'Smaller ranks or later casts heal the same with less mana. Some overhealing is normal when several healers heal one target.'
        });
      return out;
    }
  }

  /** Names replaced by Player 1, Player 2, ... (for sharing a report): players and their
   * pets wherever they appear (targets, healers, death recaps, damage taken). */
  function anonymize(report) {
    const copy = JSON.parse(JSON.stringify(report));
    const names = new Map(),
      pets = new Set();
    for (const f of copy.fights)
      for (const a of f.actors) {
        if (!names.has(a.name)) names.set(a.name, 'Player ' + (names.size + 1));
        for (const ab of a.abilities) if (ab.name.includes(': ')) pets.add(ab.name.split(': ')[0]);
      }
    const alias = n => names.get(n) || (pets.has(n) ? 'Pet' : n);
    for (const f of copy.fights)
      for (const a of f.actors) {
        a.name = alias(a.name);
        for (const ab of a.abilities)
          if (ab.name.includes(': ')) ab.name = 'Pet: ' + ab.name.split(': ').slice(1).join(': ');
        for (const x of a.targets || []) x.name = alias(x.name);
        for (const x of a.healers || []) x.name = alias(x.name);
        for (const x of a.takenBy || []) x.by = alias(x.by);
        for (const d of a.deaths) for (const r of d.recap) r.by = alias(r.by);
        for (const x of [...(a.dispelled || []), ...(a.resurrects || []), ...(a.interrupts || [])]) x.on = alias(x.on);
        for (const x of a.dispelled || [])
          if (x.with.includes(': ')) x.with = 'Pet: ' + x.with.split(': ').slice(1).join(': ');
      }
    copy.anonymized = true;
    return copy;
  }

  // Lines from a string (Node, tests).
  function read(text, options) {
    const log = new CombatLog(options);
    for (const line of String(text).split(/\r?\n/)) if (line.trim()) log.push(line);
    return log.finish();
  }

  return Object.freeze({
    Line,
    Clock,
    CombatLog,
    ADVANCED,
    ModernLayout,
    Advice,
    anonymize,
    read,
    COOLDOWNS,
    MAINTAINED,
    SIGNATURES
  });
});

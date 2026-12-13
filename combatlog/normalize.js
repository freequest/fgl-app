/* The combat log as a stream of normalized events (window.FGLCombatEvents in the browser
 * and its Web Worker, module.exports in Node): the first part of Raid Intelligence
 * (docs/RAID_INTELLIGENCE.md). It rides along with the reader (js/combatlog/parser.js,
 * CombatLog's onLine) and never changes the reader's summary.
 *
 * Every line becomes one event in the versioned contract (schema 1): its time in UTC
 * milliseconds and from the start of its fight, source and target, spell, result, and
 * the health and position samples of the advanced-logging block, tied to the unit the
 * block describes (the source or the target, never guessed). Unknown events keep their
 * type and fields. The format report says what a log holds: whether advanced logging is
 * on, how many lines have positions and health, for how many players, how far apart the
 * samples are, and what the timestamps carried; that decides what a replay can show.
 */
(function (root, factory) {
  const reader = typeof module === 'object' && module.exports ? require('./parser.js') : root.FGLCombatLog;
  const api = factory(reader);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FGLCombatEvents = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (reader) {
  'use strict';
  const PARSER = 'raid-parser-1';
  const SCHEMA = 1;
  const ADVANCED = reader.ADVANCED;
  // The advanced block, in the order the client writes it ("advanced-17").
  const ADVANCED_FIELDS = [
    'unit',
    'owner',
    'hp',
    'hpMax',
    'attackPower',
    'spellPower',
    'armor',
    'absorb',
    'powerType',
    'power',
    'powerMax',
    'powerCost',
    'x',
    'y',
    'map',
    'facing',
    'level'
  ];
  const TYPE_PLAYER = 0x400,
    CONTROL_PLAYER = 0x100;
  // Fields after the prefix (and the advanced block) per event suffix, and how many must be there.
  // The first whose end an event has is its suffix: a longer end before a shorter one it ends with.
  const SUFFIXES = [
    ['_DURABILITY_DAMAGE', 0, []],
    [
      '_DAMAGE',
      9,
      ['amount', 'overkill', 'school', 'resisted', 'blocked', 'absorbed', 'critical', 'glancing', 'crushing', 'offHand']
    ],
    ['_MISSED', 1, ['missType', 'offHand', 'amount', 'critical']],
    ['_HEAL', 3, ['amount', 'overheal', 'absorbed', 'critical']],
    ['_ENERGIZE', 3, ['amount', 'overEnergize', 'powerType', 'powerMax']],
    ['_DRAIN', 2, ['amount', 'powerType', 'extraAmount', 'powerMax']],
    ['_LEECH', 2, ['amount', 'powerType', 'extraAmount']],
    ['_INTERRUPT', 2, ['extraSpellId', 'extraSpellName', 'extraSchool']],
    ['_DISPEL', 3, ['extraSpellId', 'extraSpellName', 'extraSchool', 'auraType']],
    ['_STOLEN', 3, ['extraSpellId', 'extraSpellName', 'extraSchool', 'auraType']],
    ['_AURA_APPLIED_DOSE', 2, ['auraType', 'amount']],
    ['_AURA_REMOVED_DOSE', 2, ['auraType', 'amount']],
    ['_AURA_APPLIED', 1, ['auraType', 'amount']],
    ['_AURA_REMOVED', 1, ['auraType', 'amount']],
    ['_AURA_REFRESH', 1, ['auraType', 'amount']],
    ['_AURA_BROKEN_SPELL', 2, ['extraSpellId', 'extraSpellName', 'extraSchool', 'auraType']],
    ['_AURA_BROKEN', 1, ['auraType']],
    ['_CAST_FAILED', 1, ['failedType']],
    ['_CAST_START', 0, []],
    ['_CAST_SUCCESS', 0, []],
    ['_SUMMON', 0, []],
    ['_CREATE', 0, []],
    ['_INSTAKILL', 0, []],
    ['_RESURRECT', 0, []],
    ['_EXTRA_ATTACKS', 1, ['amount']],
    ['_DURABILITY_DAMAGE_ALL', 0, []]
  ];
  const NUMERIC = new Set([
    'amount',
    'overkill',
    'school',
    'resisted',
    'blocked',
    'absorbed',
    'overheal',
    'overEnergize',
    'powerType',
    'powerMax',
    'extraAmount',
    'extraSpellId',
    'extraSchool'
  ]);
  const FLAGS = new Set(['critical', 'glancing', 'crushing', 'offHand']);
  const UNIT_EVENTS = new Set(['UNIT_DIED', 'UNIT_DESTROYED', 'UNIT_DISSIPATES', 'PARTY_KILL']);
  // Gaps between two position samples of a player, in buckets (ms), for the 95th percentile.
  const GAP_BUCKETS = [250, 500, 1000, 2000, 3000, 5000, 10000, 30000, Infinity];
  const MAX_KINDS = 60;
  // Raids by instance id (ENCOUNTER_START), when the log has no ZONE_CHANGE before the pull.
  const INSTANCES = {
    249: "Onyxia's Lair",
    309: "Zul'Gurub",
    409: 'Molten Core',
    469: 'Blackwing Lair',
    509: "Ruins of Ahn'Qiraj",
    531: "Temple of Ahn'Qiraj",
    533: 'Naxxramas'
  };

  const num = v => (v === undefined || v === '' || v === 'nil' ? null : Number.isFinite(+v) ? +v : null);
  const isPlayer = flags => (flags & TYPE_PLAYER) !== 0 && (flags & CONTROL_PLAYER) !== 0;
  const unit = (guid, name, flags) =>
    guid && guid !== '0000000000000000'
      ? { guid, name: name && name !== 'nil' ? name : null, flags, ownerGuid: null }
      : null;

  /** Where a line's prefix and suffix are: SWING_ has none, SPELL_/RANGE_ three fields
   * (id, name, school), ENVIRONMENTAL_ one (its type). */
  function shape(event) {
    let prefix = null;
    if (event.startsWith('SWING_')) prefix = 0;
    else if (
      event.startsWith('SPELL_') ||
      event.startsWith('RANGE_') ||
      event.startsWith('DAMAGE_SHIELD') ||
      event === 'DAMAGE_SPLIT'
    )
      prefix = 3;
    else if (event.startsWith('ENVIRONMENTAL_')) prefix = 1;
    if (prefix === null) return null;
    const rest = event.startsWith('DAMAGE_') ? event.replace(/^DAMAGE_SHIELD|^DAMAGE_SPLIT/, '_DAMAGE') : event;
    const suffix = SUFFIXES.find(([end]) => rest.endsWith(end)); // DAMAGE_SHIELD_MISSED: _MISSED
    return suffix ? { prefix, suffix } : null;
  }

  /** The advanced block of a line, read with the advanced-17 layout. */
  class AdvancedBlock {
    static LAYOUT = 'advanced-17';

    static read(f, at) {
      const out = {};
      ADVANCED_FIELDS.forEach((k, i) => (out[k] = k === 'unit' || k === 'owner' ? f[at + i] : num(f[at + i])));
      return out;
    }

    // A position only when both coordinates are numbers and not both 0 (unlogged).
    static position(b) {
      return b.x !== null && b.y !== null && (b.x !== 0 || b.y !== 0) ? { x: b.x, y: b.y } : null;
    }

    static health(b) {
      return b.hp !== null && b.hpMax !== null && b.hpMax > 0 && b.hp >= 0 && b.hp <= b.hpMax * 1.5
        ? { hp: b.hp, hpMax: b.hpMax }
        : null;
    }
  }

  /** What a log holds, counted while it is read (the format report). */
  class FormatReport {
    constructor() {
      this.events = 0;
      this.types = new Map();
      this.unsupported = new Map();
      this.version = null;
      this.advancedLines = 0;
      this.positions = 0;
      this.health = 0;
      this.unowned = 0;
      this.implausible = 0;
      this.combatantInfo = 0;
      this.zone = null; // the zone the log is in (ZONE_CHANGE)
      this.zones = new Map(); // zone name -> lines read there
      this.fightZones = {}; // fight id -> the zone it began in
      this.fightGroups = {}; // boss fight id -> {groupSize, difficulty, instanceId}
      this.players = new Map(); // guid -> {position, health, lastAt}
      this.gaps = GAP_BUCKETS.map(() => 0);
      this.gapMax = 0;
    }

    count(map, key) {
      if (map.has(key) || map.size < MAX_KINDS) map.set(key, (map.get(key) || 0) + 1);
    }

    player(guid) {
      let p = this.players.get(guid);
      if (!p) this.players.set(guid, (p = { position: 0, health: 0, lastAt: null, fight: null }));
      return p;
    }

    sample(u, at, fight, pos, hp) {
      if (!u || !isPlayer(u.flags)) return;
      const p = this.player(u.guid);
      if (hp) p.health++;
      if (!pos) return;
      p.position++;
      // Gaps only within one fight: between fights nothing needs to move.
      if (p.lastAt !== null && p.fight === fight && fight) {
        const gap = at - p.lastAt;
        this.gaps[GAP_BUCKETS.findIndex(b => gap <= b)]++;
        this.gapMax = Math.max(this.gapMax, gap);
      }
      p.lastAt = at;
      p.fight = fight;
    }

    percentile(q) {
      const total = this.gaps.reduce((a, b) => a + b, 0);
      if (!total) return null;
      let seen = 0;
      for (let i = 0; i < GAP_BUCKETS.length; i++) {
        seen += this.gaps[i];
        if (seen / total >= q) return GAP_BUCKETS[i] === Infinity ? this.gapMax : GAP_BUCKETS[i];
      }
      return this.gapMax;
    }

    summary(log) {
      const players = [...this.players.values()];
      const withPos = players.filter(p => p.position > 0).length,
        withHp = players.filter(p => p.health > 0).length;
      const advanced = this.advancedLines > 0;
      const spatial = !withPos ? 'no' : withPos === players.length ? 'yes' : 'partial';
      return {
        parser: PARSER,
        schema: SCHEMA,
        version: this.version,
        lines: log.lines,
        events: this.events,
        skipped: log.skipped,
        time: { ...log.clock.stats },
        types: Object.fromEntries([...this.types].sort((a, b) => b[1] - a[1])),
        unsupported: Object.fromEntries(this.unsupported),
        advanced: {
          enabled: this.version ? this.version.advanced : null,
          layout: AdvancedBlock.LAYOUT,
          lines: this.advancedLines,
          positions: this.positions,
          health: this.health,
          unowned: this.unowned,
          implausible: this.implausible
        },
        players: { total: players.length, withPosition: withPos, withHealth: withHp },
        positionGapMs: { p95: this.percentile(0.95), max: this.gapMax || null },
        combatantInfo: this.combatantInfo,
        zones: Object.fromEntries(this.zones),
        fightZones: { ...this.fightZones },
        fightGroups: { ...this.fightGroups },
        replay: {
          events: this.events > 0 ? 'yes' : 'no',
          spatial,
          health: !withHp ? 'no' : withHp === players.length ? 'yes' : 'partial',
          note: !advanced
            ? 'Advanced combat logging is off: no positions or health in this log.'
            : !withPos
              ? 'Advanced logging is on, but no line has a position.'
              : `Positions for ${withPos} of ${players.length} players.`
        }
      };
    }
  }

  /** Turns the reader's lines into events (schema 1) and counts the format report. */
  class Normalizer {
    // keep: collect the events in .events; onEvent(event): receive each one. Neither: only
    // the format report is counted (cheap enough for a 300 MB log in the browser).
    constructor({ sourceLogId = 'local', keep = false, onEvent = null } = {}) {
      this.sourceLogId = sourceLogId;
      this.keep = keep;
      this.onEvent = onEvent;
      this.events = [];
      this.sequence = 0;
      this.format = new FormatReport();
      this.log = null;
    }

    attach(log) {
      this.log = log;
      log.onLine = (line, fight) => this.line(line, fight);
      return log;
    }

    line(line, fight) {
      const e = this.read(line, fight);
      if (this.keep) this.events.push(e);
      if (this.onEvent) this.onEvent(e);
    }

    report() {
      return this.format.summary(this.log);
    }

    static version(f) {
      const out = { log: num(f[1]), advanced: null, build: null, project: null, raw: f.slice(1).join(',') };
      for (let i = 2; i + 1 < f.length; i += 2) {
        if (f[i] === 'ADVANCED_LOG_ENABLED') out.advanced = f[i + 1] === '1';
        else if (f[i] === 'BUILD_VERSION') out.build = f[i + 1];
        else if (f[i] === 'PROJECT_ID') out.project = num(f[i + 1]);
      }
      return out;
    }

    read({ t, event, f }, fight) {
      const r = this.format;
      r.events++;
      r.count(r.types, event);
      const e = {
        schema: SCHEMA,
        eventId: `${this.sourceLogId}:${this.sequence}`,
        sourceLogId: this.sourceLogId,
        sequence: this.sequence++,
        atMs: t,
        fightId: fight ? fight.id : null,
        fightOffsetMs: fight ? t - fight.start : null,
        type: event,
        source: null,
        target: null,
        spell: null,
        result: null,
        samples: { source: null, target: null },
        coverage: { advanced: false, position: 'none', health: 'none' },
        parserVersion: PARSER
      };
      if (event === 'COMBAT_LOG_VERSION') {
        e.result = r.version = Normalizer.version(f);
        return e;
      }
      if (fight && !(fight.id in r.fightZones)) r.fightZones[fight.id] = r.zone;
      if (event === 'ZONE_CHANGE') {
        e.result = { instanceId: num(f[1]), zone: f[2] || null, difficulty: num(f[3]) };
        r.zone = e.result.zone;
        if (r.zone) r.count(r.zones, r.zone);
        return e;
      }
      if (event === 'ENCOUNTER_START' && fight && !r.fightZones[fight.id])
        r.fightZones[fight.id] = INSTANCES[num(f[5])] || null;
      if (event === 'ENCOUNTER_START' || event === 'ENCOUNTER_END') {
        e.result = {
          encounterId: num(f[1]),
          encounterName: f[2] || null,
          difficulty: num(f[3]),
          groupSize: num(f[4]),
          ...(event === 'ENCOUNTER_START' ? { instanceId: num(f[5]) } : { success: f[5] === '1' })
        };
        if (event === 'ENCOUNTER_START' && fight)
          r.fightGroups[fight.id] = {
            groupSize: e.result.groupSize,
            difficulty: e.result.difficulty,
            instanceId: e.result.instanceId
          };
        return e;
      }
      if (event === 'COMBATANT_INFO') r.combatantInfo++;
      const s = shape(event);
      if (f.length < 9 || (!s && !UNIT_EVENTS.has(event))) {
        // Kept with its fields, never dropped quietly.
        r.count(r.unsupported, event);
        e.result = { fields: f.slice(1, 41) };
        return e;
      }
      const srcFlags = parseInt(f[3], 16) || 0,
        dstFlags = parseInt(f[7], 16) || 0;
      e.source = unit(f[1], f[2], srcFlags);
      e.target = unit(f[5], f[6], dstFlags);
      if (!s) return e;
      if (s.prefix === 3) e.spell = { id: num(f[9]), name: f[10] || null, school: num(f[11]) };
      else if (s.prefix === 1) e.spell = { id: null, name: f[9] || null, school: null };
      else if (event.startsWith('SWING_')) e.spell = { id: null, name: 'Melee', school: 1 };
      const [, minimum, names] = s.suffix;
      let at = 9 + s.prefix;
      if (f.length - at >= ADVANCED + minimum) {
        const b = AdvancedBlock.read(f, at);
        at += ADVANCED;
        r.advancedLines++;
        e.coverage.advanced = true;
        const pos = AdvancedBlock.position(b),
          hp = AdvancedBlock.health(b);
        if (b.hp !== null && !hp) r.implausible++;
        const sample = {
          x: pos?.x ?? null,
          y: pos?.y ?? null,
          map: b.map,
          hp: hp?.hp ?? null,
          hpMax: hp?.hpMax ?? null
        };
        // The block describes one unit: the source or the target, by its GUID.
        const side =
          e.source && b.unit === e.source.guid ? 'source' : e.target && b.unit === e.target.guid ? 'target' : null;
        if (side) {
          e.samples[side] = sample;
          if (b.owner && b.owner !== '0000000000000000') e[side].ownerGuid = b.owner;
          r.sample(e[side], t, e.fightId, pos, hp);
        } else r.unowned++;
        if (pos) r.positions++;
        if (hp) r.health++;
        e.coverage.position = pos && side ? 'observed' : 'none';
        e.coverage.health = hp && side ? 'observed' : 'none';
      }
      const result = {};
      names.forEach((k, i) => {
        const v = f[at + i];
        if (v === undefined) return;
        result[k] = FLAGS.has(k) ? v === '1' || v === 'true' : NUMERIC.has(k) ? num(v) : v === 'nil' ? null : v;
      });
      if ('overkill' in result && result.overkill !== null) result.overkill = Math.max(0, result.overkill);
      e.result = result;
      return e;
    }
  }

  // An event as a line of a fight's bundle: no empty fields, and nothing the bundle's
  // header already says (schema, parser, log, fight).
  function compact(e) {
    const out = {};
    for (const [k, v] of Object.entries(e)) {
      if (v === null || v === undefined || k === 'schema' || k === 'parserVersion' || k === 'sourceLogId') continue;
      if (k === 'eventId' || k === 'fightId') continue;
      if (typeof v === 'object' && !Array.isArray(v)) {
        const inner = compact(v);
        if (Object.keys(inner).length) out[k] = inner;
      } else out[k] = v;
    }
    return out;
  }

  /** Each fight's events as gzipped JSON lines (a header line, then one event per line),
   * for a raid report (raid_api.py) and its replay. A fight's stream closes when the next
   * fight starts (the reader keeps fights apart), so only one is open at a time. */
  class FightBundles {
    constructor({ sourceLogId = 'local' } = {}) {
      this.sourceLogId = sourceLogId;
      this.open = new Map();
      this.closed = [];
      this.encoder = new TextEncoder();
    }

    add(e) {
      if (!e.fightId) return;
      let b = this.open.get(e.fightId);
      if (!b) {
        for (const other of [...this.open.keys()]) this.close(other);
        b = this.start(e.fightId);
      }
      b.text += JSON.stringify(compact(e)) + '\n';
      b.events++;
      if (b.text.length > 1 << 16) this.flush(b);
    }

    start(fightId) {
      const gz = new CompressionStream('gzip');
      const b = {
        fightId,
        writer: gz.writable.getWriter(),
        blob: new Response(gz.readable).blob(),
        events: 0,
        text:
          JSON.stringify({
            header: true,
            schema: SCHEMA,
            parserVersion: PARSER,
            sourceLogId: this.sourceLogId,
            fightId
          }) + '\n'
      };
      this.open.set(fightId, b);
      return b;
    }

    flush(b) {
      if (!b.text) return;
      void b.writer.write(this.encoder.encode(b.text));
      b.text = '';
    }

    close(fightId) {
      const b = this.open.get(fightId);
      this.flush(b);
      void b.writer.close();
      this.open.delete(fightId);
      this.closed.push(b);
    }

    // [{fightId, events, blob}] for the fights in `keep` (the summary's, at least 5 s long).
    async finish(keep) {
      for (const id of [...this.open.keys()]) this.close(id);
      const wanted = new Set(keep);
      const out = [];
      for (const b of this.closed)
        if (wanted.has(b.fightId)) out.push({ fightId: b.fightId, events: b.events, blob: await b.blob });
      return out;
    }

    // A bundle's events again, from its gzipped bytes (Raid Replay, tests).
    static async read(blob) {
      const text = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
      const lines = text
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l));
      const header = lines.shift();
      return { header, events: lines };
    }
  }

  /** The events of a whole log (tests, tools): the reader's summary, the events and the report. */
  function readEvents(text, { sourceLogId = 'local', clock } = {}) {
    const n = new Normalizer({ sourceLogId, keep: true });
    const log = n.attach(new reader.CombatLog({ clock }));
    for (const line of String(text).split(/\r?\n/)) if (line.trim()) log.push(line);
    const summary = log.finish();
    return { summary, events: n.events, format: n.report() };
  }

  return Object.freeze({
    PARSER,
    SCHEMA,
    INSTANCES,
    FightBundles,
    compact,
    ADVANCED_FIELDS,
    AdvancedBlock,
    FormatReport,
    Normalizer,
    readEvents,
    shape
  });
});

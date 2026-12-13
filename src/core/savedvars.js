/* What the GearExport addon keeps in its SavedVariables file: the world data it records (NPCs,
 * mining and herb nodes, vendors, loot; GearExportDB["gd"], one Lua string), each character's
 * export for gear sync (GearExportDB["sync"]) and each character's guild. The game
 * writes the file when the player logs out or reloads. Same reading as the site's
 * Database → Share game data (js/database.js). */
function stringField(text, key) {
  const found = new RegExp('\\["' + key + '"\\]\\s*=\\s*"').exec(text);
  if (!found) return null;
  let out = '';
  for (let i = found.index + found[0].length; i < text.length; i++) {
    const c = text[i];
    if (c === '"') return out;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const n = text[++i];
    if (n === 'n' || n === '\n') out += '\n';
    else if (n === 't') out += '\t';
    else if (n === 'r') out += '\r';
    else if (/\d/.test(n)) {
      let d = n;
      while (d.length < 3 && /\d/.test(text[i + 1])) d += text[++i];
      out += String.fromCharCode(+d);
    } else out += n;
  }
  return null; // cut off: the game is still writing it
}

function gameData(text) {
  return stringField(text, 'gd');
}

/* Pathfinder's quest play (ForeverGearLabPathfinderRecDB["play"], PlayData.lua): sessions, each a
 * head line "S<TAB>install<TAB>session..." and event lines. Only text in that shape is sent. */
function playData(text) {
  const raw = stringField(text, 'play');
  return raw && raw.startsWith('S\t') ? raw : null;
}

/* Each character's export the addon saved at logout (GearExportDB["sync"], GearSync in
 * GearExport.lua): one line per character, "Name-Realm<TAB>time<TAB>GEZ1:packed". */
function syncExports(text) {
  const raw = stringField(text, 'sync');
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    const [character, at, packed] = line.split('\t');
    if (character && /^\d+$/.test(at || '') && /^GEZ1:[A-Za-z0-9+/]+$/.test(packed || ''))
      out.push({ character, at: +at, text: packed });
  }
  return out;
}

// The guild of each character (GearExportDB["guilds"]["Name-Realm"] = "Guild"), for raid reports.
function guilds(text) {
  const start = text.search(/\["guilds"\]\s*=\s*\{/);
  if (start < 0) return {};
  const end = text.indexOf('}', start);
  const out = {};
  const block = text.slice(start, end < 0 ? text.length : end);
  for (const m of block.matchAll(/\["((?:[^"\\]|\\.)+)"\]\s*=\s*"((?:[^"\\]|\\.)*)"/g))
    if (m[1] !== 'guilds') out[m[1]] = m[2].replace(/\\(.)/g, '$1');
  return out;
}

module.exports = { gameData, playData, guilds, syncExports, stringField };

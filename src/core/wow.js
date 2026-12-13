/* Where World of Warcraft is: the install folder and, per game version folder
 * (_classic_, _classic_era_, ...), its Logs and WTF folders. */
const fs = require('fs');
const path = require('path');
const os = require('os');

function candidates(platform = process.platform, env = process.env) {
  if (platform === 'darwin')
    return ['/Applications/World of Warcraft', path.join(os.homedir(), 'Applications', 'World of Warcraft')];
  if (platform === 'win32') {
    const out = [];
    for (const drive of ['C', 'D', 'E', 'F'])
      for (const dir of ['Program Files (x86)', 'Program Files', 'Games', ''])
        out.push(path.win32.join(drive + ':\\', dir, 'World of Warcraft'));
    if (env['ProgramFiles(x86)']) out.unshift(path.win32.join(env['ProgramFiles(x86)'], 'World of Warcraft'));
    return [...new Set(out)];
  }
  return [path.join(os.homedir(), 'Games', 'world-of-warcraft', 'drive_c', 'Program Files (x86)', 'World of Warcraft')];
}

// The game version folders under an install that hold Logs or WTF.
function flavors(root) {
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (_) {
    return [];
  }
  return entries
    .filter(e => e.isDirectory() && e.name.startsWith('_'))
    .map(e => ({ name: e.name, dir: path.join(root, e.name) }))
    .filter(f => fs.existsSync(path.join(f.dir, 'Logs')) || fs.existsSync(path.join(f.dir, 'WTF')))
    .map(f => ({ ...f, logs: path.join(f.dir, 'Logs'), wtf: path.join(f.dir, 'WTF') }));
}

// When the game last used a version folder: its log, settings or SavedVariables written.
function lastUsed(flavor) {
  let at = 0;
  for (const p of [flavor.logs, flavor.wtf, path.join(flavor.wtf, 'Config.wtf')])
    try {
      at = Math.max(at, fs.statSync(p).mtimeMs);
    } catch (_) {}
  return at;
}

function find(platform, env) {
  for (const root of candidates(platform, env)) {
    const list = flavors(root);
    if (list.length) return { root, flavors: list };
  }
  return null;
}

// An addon's SavedVariables file (GearExport's unless named), one per account folder.
function savedVariables(wtf, name = 'GearExport.lua') {
  const out = [];
  let accounts = [];
  try {
    accounts = fs.readdirSync(path.join(wtf, 'Account'), { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const a of accounts) {
    const file = path.join(wtf, 'Account', a.name, 'SavedVariables', name);
    if (a.isDirectory() && fs.existsSync(file)) out.push(file);
  }
  return out;
}

// Whether the game is open: its process in the system's process list (tasklist on Windows,
// ps elsewhere). False when the list cannot be read.
function gameRunning(platform = process.platform, run = defaultRun) {
  const [cmd, args] = platform === 'win32' ? ['tasklist', ['/NH', '/FO', 'CSV']] : ['ps', ['-axo', 'comm']];
  return run(cmd, args).then(
    out => /(^|[\\/"])(wow[a-z]*\.exe|world of warcraft[^\n]*)/im.test(out || ''),
    () => false
  );
}

function defaultRun(cmd, args) {
  const { execFile } = require('child_process');
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 5000, windowsHide: true, maxBuffer: 4 << 20 }, (err, out) =>
      err ? reject(err) : resolve(String(out))
    )
  );
}

module.exports = { candidates, flavors, lastUsed, find, savedVariables, gameRunning };

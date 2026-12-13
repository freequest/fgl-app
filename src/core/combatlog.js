// The site's combat log reader (js/combatlog/parser.js) and its event stream
// (normalize.js, `events`): copied into src/shared by scripts/sync-shared.cjs for a
// packaged app, read from the repository in development (js/combatlog here,
// combatlog/ in the public fgl-app repository). Both come from the same place,
// so an old copy of one never meets a new copy of the other.
const fs = require('fs');
const path = require('path');
// In development: the site's repository (js/combatlog) or the app's public one (combatlog/).
const dir = [
  path.join(__dirname, '..', 'shared'),
  path.join(__dirname, '..', '..', '..', 'js', 'combatlog'),
  path.join(__dirname, '..', '..', 'combatlog')
].find(d => ['parser.js', 'normalize.js'].every(n => fs.existsSync(path.join(d, n))));
module.exports = { ...require(path.join(dir, 'parser.js')), events: require(path.join(dir, 'normalize.js')) };

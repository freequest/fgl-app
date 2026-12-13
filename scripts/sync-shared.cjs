// Copies the site's combat log reader and its event stream into the app, so the packaged
// app carries the same code as logs.html (src/core/combatlog.js loads them). In the site's
// repository they are js/combatlog/; in the app's public repository (fgl-app), combatlog/.
const fs = require('fs');
const path = require('path');
const sources = [path.join(__dirname, '..', '..', 'js', 'combatlog'), path.join(__dirname, '..', 'combatlog')];
const from = sources.find(dir => fs.existsSync(path.join(dir, 'parser.js')));
if (!from) throw new Error('The combat log reader (parser.js, normalize.js) was not found');
for (const name of ['parser.js', 'normalize.js']) {
  const to = path.join(__dirname, '..', 'src', 'shared', name);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(from, name), to);
  console.log('synced', path.relative(process.cwd(), to));
}

/* ForeverGearLab Companion: the Electron shell around src/core/companion.js.
 * A small window (settings, sign-in, what was uploaded) and an icon in the menu bar
 * (macOS) or the notification area (Windows) that keeps it running in the background.
 * The window is sandboxed and talks to this process only through preload.js. */
const path = require('path');
const { spawn } = require('child_process');
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, dialog, nativeImage } = require('electron');
const { Companion, EDITABLE } = require('../core/companion');
const { AppUpdate } = require('../core/updates');
const { Changelog } = require('../core/changelog');
const { LoginItem } = require('../core/loginitem');
const wow = require('../core/wow');

let win = null,
  tray = null,
  companion = null,
  appUpdate = null, // {current, latest, update, file, checkedAt} once checked
  lastCheck = 0;
// Two small files on the site: checked every half hour and when the window opens.
const UPDATE_CHECK_MS = 30 * 60 * 1000,
  CHECK_ON_OPEN_MS = 2 * 60 * 1000;

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => show());

function icon(name) {
  return nativeImage.createFromPath(path.join(__dirname, '..', '..', 'build', name));
}

function show() {
  if (!win) {
    win = new BrowserWindow({
      width: 560,
      height: 700,
      resizable: true,
      title: 'ForeverGearLab Companion',
      icon: icon('icon.png'),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    win.removeMenu?.();
    win.loadFile(path.join(__dirname, 'index.html'));
    // Opening the window looks for updates (at most every two minutes).
    win.on('show', () => Date.now() - lastCheck > CHECK_ON_OPEN_MS && void checkUpdates());
    // Closing the window keeps the app running; quit from the tray.
    win.on('close', e => {
      if (!app.isQuitting) {
        e.preventDefault();
        win.hide();
      }
    });
  }
  win.show();
  win.focus();
}

function send(channel, value) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, value);
}

// Start with the computer (src/core/loginitem.js): the setting decides; the window shows
// when the system holds it back (macOS approval, Windows Startup apps).
let startup = null;
function loginItem() {
  startup ||= new LoginItem(app);
  startup.apply(companion.settings);
}

// The settings the window sees, with whether the system will start the app.
function publicSettings() {
  return { ...companion.publicSettings(), startup: (startup || new LoginItem(app)).status(companion.settings) };
}

function trayMenu() {
  const s = companion.publicSettings();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: s.signedIn ? 'Signed in as ' + (s.account?.name || s.account?.email || '') : 'Not signed in',
        enabled: false
      },
      ...(appUpdate?.update ? [{ label: `Update to version ${appUpdate.latest}…`, click: show }] : []),
      ...(companion.addon?.update ? [{ label: `Update the GearExport addon…`, click: show }] : []),
      ...(companion.pathfinder?.update ? [{ label: `Update ForeverGearLab Pathfinder…`, click: show }] : []),
      { label: 'Check for updates', click: () => void checkUpdates({ tell: true }) },
      { label: 'Open', click: show },
      { label: 'My combat logs', click: () => shell.openExternal(s.apiBase + '/logs.html') },
      { type: 'separator' },
      {
        label: 'Start with my computer',
        type: 'checkbox',
        checked: !!s.startAtLogin,
        click: item => companion.set({ startAtLogin: item.checked })
      },
      {
        label: 'Start minimized',
        type: 'checkbox',
        checked: !!s.startMinimized,
        click: item => companion.set({ startMinimized: item.checked })
      },
      { label: 'Quit', click: () => ((app.isQuitting = true), app.quit()) }
    ])
  );
}

// --- updates: found here, installed only when the player presses Update in the window ---

function updater() {
  return new AppUpdate({ base: companion.settings.apiBase, version: app.getVersion() });
}

// A system notification, once per thing it tells (a version found, an addon installed).
const told = new Set();
function notify(key, title, body) {
  if (told.has(key) || !Notification.isSupported()) return;
  told.add(key);
  const n = new Notification({ title, body, icon: icon('icon.png') });
  n.on('click', show);
  n.show();
}

// tell: also say so when everything is up to date (the player asked from the tray).
async function checkUpdates({ tell = false } = {}) {
  lastCheck = Date.now();
  try {
    appUpdate = { ...(await updater().check()), checkedAt: Date.now() };
  } catch (_) {
    appUpdate = null;
  }
  await companion.checkAddon();
  await companion.checkPathfinder();
  send('updates', { app: appUpdate, addon: companion.addon, pathfinder: companion.pathfinder });
  trayMenu();
  // Also when the check failed: the addons then still know the app is there.
  companion.tellAddon({ version: app.getVersion(), latest: appUpdate?.latest || '', update: !!appUpdate?.update });
  if (appUpdate?.update && companion.settings.autoUpdateApp && (await autoInstall(appUpdate))) return;
  if (appUpdate?.update)
    notify(
      'app ' + appUpdate.latest,
      `Companion ${appUpdate.latest} is ready`,
      'Open the app and press Update: it installs and opens again.'
    );
  if (companion.addon?.update)
    notify(
      'addon ' + companion.addon.latest,
      `GearExport ${companion.addon.latest} is ready`,
      'Open the app and press Update the addon.'
    );
  if (tell && !appUpdate?.update && !companion.addon?.update)
    notify(
      'uptodate ' + Date.now(),
      'Everything is up to date',
      `Companion ${app.getVersion()}` +
        (companion.addon?.installed ? `, GearExport ${companion.addon.installed}.` : '.')
    );
}

// The new installer replaces this app, then opens it again: Windows runs the installer,
// macOS copies the app out of the disk image once this app has quit.
const MAC_SWAP = `DMG="$1"; APP="$2"; PID="$3"
while kill -0 "$PID" 2>/dev/null; do sleep 0.5; done
MOUNT="$(mktemp -d)"
hdiutil attach "$DMG" -nobrowse -readonly -mountpoint "$MOUNT" -quiet || exit 1
SRC="$(find "$MOUNT" -maxdepth 1 -name '*.app' | head -1)"
rm -rf "$APP.old"
if mv "$APP" "$APP.old" && cp -R "$SRC" "$APP"; then rm -rf "$APP.old"; else rm -rf "$APP"; mv "$APP.old" "$APP"; fi
xattr -dr com.apple.quarantine "$APP" 2>/dev/null
hdiutil detach "$MOUNT" -quiet
rm -f "$DMG"
open "$APP"`;

// A newer app installs itself (autoUpdateApp, on by default): only while the game is closed and
// the player is not using the window, and each version at most once a day (a failed install is
// not tried again and again). Most players keep the app in the tray and never press Update.
async function autoInstall(found) {
  const tried = companion.settings.appAutoTried || {};
  if (tried.version === found.latest && Date.now() - (tried.at || 0) < 24 * 3600e3) return false;
  if (await wow.gameRunning(process.platform).catch(() => true)) return false;
  if (win?.isVisible() && win.isFocused()) return false; // the window's own update screen asks
  companion.settings.appAutoTried = { version: found.latest, at: Date.now() };
  companion.save();
  try {
    const r = await installApp({ quiet: true });
    return !!r?.ok;
  } catch (_) {
    return false;
  }
}

// quiet: the installer shows nothing and opens the app again (Windows: /S --force-run).
async function installApp({ quiet = false } = {}) {
  const u = updater();
  const found = await u.check();
  if (!found.update) return { error: 'This is the newest version.' };
  send('status', { text: `Downloading version ${found.latest}…`, kind: 'ok', at: Date.now() });
  const file = await u.download(found.file);
  if (process.platform === 'win32')
    spawn(file, quiet ? ['/S', '--updated', '--force-run'] : [], { detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'darwin') {
    const bundle = path.resolve(process.execPath, '..', '..', '..');
    spawn('/bin/bash', ['-c', MAC_SWAP, 'fgl-update', file, bundle, String(process.pid)], {
      detached: true,
      stdio: 'ignore'
    }).unref();
  } else return { error: 'Updating is only built for macOS and Windows.' };
  app.isQuitting = true;
  app.quit();
  return { ok: true };
}

app.whenReady().then(() => {
  // Before the app writes its settings: a new install has none, and shows no changelog.
  const changelog = new Changelog({ dataDir: app.getPath('userData') });
  let news = changelog.unseen();
  companion = new Companion({ dataDir: app.getPath('userData'), version: app.getVersion() });
  companion.on('status', line => send('status', line));
  companion.on('code', code => {
    send('code', code);
    void shell.openExternal(code.url);
  });
  companion.on('addonInstalled', ({ version, name = 'GearExport' }) =>
    notify(
      'installed ' + name + ' ' + version,
      `${name} ${version} installed`,
      'Type /reload in game (or log in again) to use it.'
    )
  );
  companion.on('settings', () => {
    loginItem();
    send('settings', publicSettings());
    trayMenu();
  });
  // Written again at every start: an updated or moved app keeps starting with the computer.
  loginItem();
  tray = new Tray(icon(process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
  tray.setToolTip('ForeverGearLab Companion');
  tray.on('click', show);
  trayMenu();

  ipcMain.handle('state', () => ({
    settings: publicSettings(),
    history: companion.history,
    version: app.getVersion()
  }));
  ipcMain.handle('set', (_, changes) => {
    // Only the settings the window shows (EDITABLE): never the token or the app's own state.
    companion.set(Object.fromEntries(Object.entries(changes || {}).filter(([k]) => EDITABLE.includes(k))));
    return publicSettings();
  });
  ipcMain.handle('sign-in', async () => {
    try {
      return { account: await companion.signIn() };
    } catch (e) {
      return { error: e.message };
    }
  });
  ipcMain.handle('cancel-sign-in', () => companion.cancelSignIn());
  ipcMain.handle('updates', () => ({ app: appUpdate, addon: companion.addon, pathfinder: companion.pathfinder }));
  // What's new since this app last showed it (CHANGELOG.md): shown once, over the window.
  ipcMain.handle('changelog', () => news);
  ipcMain.handle('changelog-seen', () => {
    news = [];
    changelog.markSeen();
  });
  ipcMain.handle('check-updates', async () => {
    await checkUpdates();
    return { app: appUpdate, addon: companion.addon, pathfinder: companion.pathfinder };
  });
  // ForeverGearLab Pathfinder: installed only when the player presses Install (or Update).
  ipcMain.handle('install-pathfinder', async () => {
    try {
      return { pathfinder: await companion.installPathfinder() };
    } catch (e) {
      return { error: e.message };
    }
  });
  ipcMain.handle('update-addon', async () => {
    try {
      return { addon: await companion.installAddon() };
    } catch (e) {
      return { error: e.message };
    }
  });
  ipcMain.handle('update-app', async () => {
    try {
      return await installApp();
    } catch (e) {
      return { error: e.message };
    }
  });
  ipcMain.handle('sign-out', () => companion.signOut());
  ipcMain.handle('choose-folder', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose your World of Warcraft folder',
      properties: ['openDirectory']
    });
    if (!r.canceled && r.filePaths[0]) companion.set({ wowRoot: r.filePaths[0], flavor: '' });
    return companion.publicSettings();
  });
  // The system's own page for apps that start with the computer.
  ipcMain.handle('open-startup-settings', () => {
    const page = LoginItem.SETTINGS_PAGE[process.platform];
    if (page) void shell.openExternal(page);
  });
  ipcMain.handle('open', (_, page) =>
    shell.openExternal(companion.settings.apiBase + '/' + String(page).replace(/^\//, ''))
  );

  companion.start();
  void checkUpdates();
  setInterval(() => void checkUpdates(), UPDATE_CHECK_MS);
  // Check run (FGL_COMPANION_CHECK=<file.png>): show the window, save a picture, quit.
  if (process.env.FGL_COMPANION_CHECK) {
    show();
    win.webContents.once('did-finish-load', () =>
      setTimeout(async () => {
        const image = await win.webContents.capturePage();
        require('fs').writeFileSync(process.env.FGL_COMPANION_CHECK, image.toPNG());
        console.log(await win.webContents.executeJavaScript('document.body.innerText'));
        app.isQuitting = true;
        app.quit();
      }, 800)
    );
    return;
  }
  // Started minimized by the computer (src/core/loginitem.js): stay in the tray, unless the
  // app is not signed in yet, which needs the window. Opened by hand: the window shows.
  const hidden = LoginItem.openedHidden(
    process.argv,
    companion.settings,
    process.platform,
    process.platform === 'darwin' ? app.getLoginItemSettings() : {}
  );
  if (!companion.settings.token || !hidden) show();
});

app.on('window-all-closed', e => e.preventDefault?.());
app.on('activate', show);
app.on('before-quit', e => {
  app.isQuitting = true;
  if (!companion || app.companionClosed) return companion?.stop();
  // A raid still open is queued first (published at the next start if not now).
  e.preventDefault();
  app.companionClosed = true;
  Promise.race([companion.close(), new Promise(done => setTimeout(done, 5000))]).finally(() => app.quit());
});

/* "Start with my computer": the app's setting decides, the system only says whether it will.
 *
 * Every start writes the login item again from the setting (macOS login items, the Windows
 * Run key), so a moved or updated app still starts, and a setting is never switched off
 * behind the player's back. What the system reports is shown in the window instead:
 *  - macOS 13+ may hold the item for approval (System Settings → General → Login Items),
 *    which is the rule for an app that is not notarized;
 *  - Windows may have it turned off under Task Manager → Startup apps.
 *
 * `app` is Electron's app (setLoginItemSettings / getLoginItemSettings); tests pass a fake. */
class LoginItem {
  static SETTINGS_PAGE = {
    darwin: 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension',
    win32: 'ms-settings:startupapps'
  };

  constructor(app, platform = process.platform) {
    this.app = app;
    this.platform = platform;
  }

  get supported() {
    return this.platform === 'darwin' || this.platform === 'win32';
  }

  // Windows matches the Run key by its arguments: the same ones as when it was written.
  options(settings) {
    return { args: settings.startMinimized ? ['--hidden'] : [] };
  }

  apply(settings) {
    if (!this.supported) return;
    this.app.setLoginItemSettings({
      openAtLogin: !!settings.startAtLogin,
      openAsHidden: !!settings.startMinimized, // macOS before 13; later versions ignore it
      ...this.options(settings)
    });
  }

  /** Whether this start came from the login item with "Start minimized": Windows passes
   * --hidden (only the Run key does), macOS says it opened the app at login. A start by hand
   * shows the window. */
  static openedHidden(argv, settings, platform = process.platform, login = {}) {
    if (!settings.startMinimized) return false;
    if (argv.includes('--hidden')) return true;
    return platform === 'darwin' && !!(login.wasOpenedAtLogin || login.wasOpenedAsHidden);
  }

  /** {supported, problem: null | 'approval' | 'disabled' | 'failed', page} */
  status(settings) {
    if (!this.supported) return { supported: false, problem: null };
    const page = LoginItem.SETTINGS_PAGE[this.platform];
    if (!settings.startAtLogin) return { supported: true, problem: null, page };
    let s = {};
    try {
      s = this.app.getLoginItemSettings(this.platform === 'win32' ? this.options(settings) : undefined) || {};
    } catch (_) {
      return { supported: true, problem: 'failed', page };
    }
    let problem = null;
    if (this.platform === 'darwin') {
      if (s.status === 'requires-approval') problem = 'approval';
      else if (!s.openAtLogin && s.status !== 'enabled') problem = 'failed';
    } else if (!s.openAtLogin) problem = 'failed';
    else if (s.executableWillLaunchAtLogin === false) problem = 'disabled';
    return { supported: true, problem, page };
  }
}

module.exports = { LoginItem };

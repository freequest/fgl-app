// The only bridge between the window and the app (the window has no Node access).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('companion', {
  state: () => ipcRenderer.invoke('state'),
  set: changes => ipcRenderer.invoke('set', changes),
  signIn: () => ipcRenderer.invoke('sign-in'),
  cancelSignIn: () => ipcRenderer.invoke('cancel-sign-in'),
  signOut: () => ipcRenderer.invoke('sign-out'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  open: page => ipcRenderer.invoke('open', page),
  openStartupSettings: () => ipcRenderer.invoke('open-startup-settings'),
  updates: () => ipcRenderer.invoke('updates'),
  checkUpdates: () => ipcRenderer.invoke('check-updates'),
  updateAddon: () => ipcRenderer.invoke('update-addon'),
  installPathfinder: () => ipcRenderer.invoke('install-pathfinder'),
  updateApp: () => ipcRenderer.invoke('update-app'),
  changelog: () => ipcRenderer.invoke('changelog'),
  changelogSeen: () => ipcRenderer.invoke('changelog-seen'),
  on: (channel, fn) => {
    if (['status', 'code', 'settings', 'updates'].includes(channel)) ipcRenderer.on(channel, (_, value) => fn(value));
  }
});

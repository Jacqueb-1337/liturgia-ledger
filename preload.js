const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ledgerBridge', {
  // Ledger's own secure token storage
  getToken:    ()      => ipcRenderer.invoke('auth:get-token'),
  setToken:    (token) => ipcRenderer.invoke('auth:set-token', token),
  deleteToken: ()      => ipcRenderer.invoke('auth:delete-token'),

  // Read worship app's saved login (keychain + settings.json fallback)
  getWorshipToken: () => ipcRenderer.invoke('auth:get-worship-token'),

  // Deep-link auth token pushed from main process
  onDeepLinkToken: (fn) => {
    ipcRenderer.on('deep-link:auth-token', (_event, data) => fn(data));
  },
});

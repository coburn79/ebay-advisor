const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),

  checkEbayLogin: () => ipcRenderer.invoke('check-ebay-login'),
  openEbayLogin: () => ipcRenderer.invoke('open-ebay-login'),
  logoutEbay: () => ipcRenderer.invoke('logout-ebay'),
  onEbayLoginClosed: (cb) => ipcRenderer.on('ebay-login-closed', cb),

  fetchListings: () => ipcRenderer.invoke('fetch-listings'),
  fetchItemDetails: (id) => ipcRenderer.invoke('fetch-item-details', id),
  analyzeItem: (payload) => ipcRenderer.invoke('analyze-item', payload),

  openUrl: (url) => ipcRenderer.invoke('open-url', url)
});

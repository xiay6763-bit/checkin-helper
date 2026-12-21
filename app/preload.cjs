const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('helper', {
  call: (action, payload) => ipcRenderer.invoke('helper:call', action, payload),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('helper:state', listener);
    return () => ipcRenderer.removeListener('helper:state', listener);
  },
});

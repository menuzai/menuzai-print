const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  login: (email, password) => ipcRenderer.invoke("login", { email, password }),
  logout: () => ipcRenderer.invoke("logout"),
  getState: () => ipcRenderer.invoke("get-state"),
  getPrinters: () => ipcRenderer.invoke("get-printers"),
  setPrinter: (name) => ipcRenderer.invoke("set-printer", name),
  testPrint: () => ipcRenderer.invoke("test-print"),
  openDashboard: () => ipcRenderer.invoke("open-dashboard"),

  on: (channel, fn) => {
    const allowed = ["auth-state", "connection-state", "new-order", "order-printed"];
    if (allowed.includes(channel)) ipcRenderer.on(channel, (_, data) => fn(data));
  },
  off: (channel) => ipcRenderer.removeAllListeners(channel),
});

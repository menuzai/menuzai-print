const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  sendOtp: (email) => ipcRenderer.invoke("send-otp", { email }),
  verifyOtp: (email, token) => ipcRenderer.invoke("verify-otp", { email, token }),
  logout: () => ipcRenderer.invoke("logout"),
  getState: () => ipcRenderer.invoke("get-state"),
  getPrinters: () => ipcRenderer.invoke("get-printers"),
  setPrinter: (name) => ipcRenderer.invoke("set-printer", name),
  setPaperWidth: (mm) => ipcRenderer.invoke("set-paper-width", mm),
  testPrint: () => ipcRenderer.invoke("test-print"),
  openDashboard: () => ipcRenderer.invoke("open-dashboard"),
  closeWindow: () => ipcRenderer.invoke("close-window"),

  on: (channel, fn) => {
    const allowed = ["auth-state", "connection-state", "new-order", "order-printed"];
    if (allowed.includes(channel)) ipcRenderer.on(channel, (_, data) => fn(data));
  },
  off: (channel) => ipcRenderer.removeAllListeners(channel),
});

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, Notification } = require("electron");
const path = require("path");
const Store = require("electron-store");
const { PrintQueue } = require("./queue");
const { processPrintJob } = require("./print-engine");

// ── Config ────────────────────────────────────────────────────────────────────
const SUPABASE_URL = "https://ixbydyiuacoueipvwmep.supabase.co";
const SUPABASE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Iml4YnlkeWl1YWNvdWVpcHZ3bWVwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM0MTcwMjcsImV4cCI6MjA4ODk5MzAyN30.iXt4rEKoWmz8xvsayR6hTMczOpXqHHfBMYz86GjRrwE";

const store = new Store();

// ── State ─────────────────────────────────────────────────────────────────────
let tray = null;
let trayWindow = null;
let printWindow = null;
let supabase = null;
let realtimeChannel = null;
let isConnected = false;
let currentUser = null;
let currentRestaurant = null;
let recentOrders = [];
let printQueue = null;

// ── App single-instance lock ──────────────────────────────────────────────────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }

app.on("second-instance", () => {
  if (trayWindow) showTrayWindow();
});

// ── Electron ready ────────────────────────────────────────────────────────────
app.whenReady().then(async () => {
  app.setAppUserModelId("com.menuzai.print");

  // Hide from dock (Mac) and taskbar
  if (process.platform === "darwin") app.dock.hide();

  // Auto-start with Windows login (only in packaged build, not dev)
  if (app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: true, openAsHidden: true });
  }

  createTray();
  createTrayWindow();
  createPrintWindow();
  initPrintQueue();

  // Auto-login if session saved
  const savedSession = store.get("session");
  if (savedSession) {
    await initSupabase(savedSession);
  }
});

app.on("window-all-closed", (e) => {
  // Prevent quit when all windows closed — app lives in tray
  e.preventDefault();
});

// ── Tray ──────────────────────────────────────────────────────────────────────
function createTray() {
  const iconPath = path.join(__dirname, "assets", "tray-icon.png");
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.resize({ width: 16, height: 16 }));
  tray.setToolTip("MenuzAI Print");
  updateTrayMenu();

  tray.on("click", () => toggleTrayWindow());
}

function updateTrayMenu() {
  const menu = Menu.buildFromTemplate([
    {
      label: isConnected
        ? `✅ Conectado — ${currentRestaurant?.name || "Restaurante"}`
        : "⚪ Desconectado",
      enabled: false,
    },
    { type: "separator" },
    { label: "Abrir painel", click: () => showTrayWindow() },
    { type: "separator" },
    { label: "Sair", click: () => { app.exit(0); } },
  ]);
  tray.setContextMenu(menu);
}

function toggleTrayWindow() {
  if (trayWindow.isVisible()) {
    trayWindow.hide();
  } else {
    showTrayWindow();
  }
}

function showTrayWindow() {
  const trayBounds = tray.getBounds();
  const windowBounds = trayWindow.getBounds();
  const x = Math.round(trayBounds.x + trayBounds.width / 2 - windowBounds.width / 2);
  const y = Math.round(trayBounds.y - windowBounds.height - 8);
  trayWindow.setPosition(x, y, false);
  trayWindow.show();
  trayWindow.focus();
}

// ── Tray Window ───────────────────────────────────────────────────────────────
function createTrayWindow() {
  trayWindow = new BrowserWindow({
    width: 360,
    height: 520,
    show: false,
    frame: false,
    resizable: false,
    alwaysOnTop: false,
    skipTaskbar: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  trayWindow.loadFile("renderer.html");
  // Não fecha ao perder o foco — fica aberta até o usuário fechar
}

// ── Print Window (hidden) ─────────────────────────────────────────────────────
function createPrintWindow() {
  printWindow = new BrowserWindow({
    width: 400,
    height: 600,
    show: false,
    skipTaskbar: true,
    webPreferences: { contextIsolation: true },
  });
}

// ── Print Queue ───────────────────────────────────────────────────────────────
// Realtime → Fila → Print Engine → Printer Adapter. This wires the Fila
// (PrintQueue) to the Print Engine (processPrintJob) and reflects the
// outcome of every job back into the tray UI — supabase/printWindow are
// read live via closure since both are only assigned after this runs.
function initPrintQueue() {
  printQueue = new PrintQueue(store, (job) => processPrintJob(job, { supabase, printWindow }));

  printQueue.onJobDone((job) => {
    const success = job.status === "success";
    const i = recentOrders.findIndex(o => o.id === job.orderId);
    if (i >= 0) recentOrders[i].printed = success;
    sendToRenderer("order-printed", { orderId: job.orderId, recentOrders, success });

    if (!success) {
      console.error(`[print] falhou pedido #${job.order.order_number} (${job.orderId}) após ${job.attempts.length} tentativa(s)`);
      new Notification({
        title: `⚠️ Falha ao imprimir pedido #${job.order.order_number}`,
        body: "A impressora não confirmou a impressão. Verifique a conexão.",
        silent: false,
      }).show();
    }
  });

  printQueue.resume();
}

// ── Supabase ──────────────────────────────────────────────────────────────────
async function initSupabase(session) {
  const { createClient } = require("@supabase/supabase-js");
  supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

  // Restore session
  await supabase.auth.setSession(session);
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    store.delete("session");
    sendToRenderer("auth-state", { logged: false });
    return;
  }

  currentUser = user;

  // Load restaurant
  const { data: restaurant } = await supabase
    .from("restaurants")
    .select("id, name, slug")
    .eq("user_id", user.id)
    .single();

  if (!restaurant) {
    sendToRenderer("auth-state", { logged: true, error: "Nenhum restaurante encontrado." });
    return;
  }

  currentRestaurant = restaurant;
  startRealtime();
}

async function sendOtp(email) {
  const { createClient } = require("@supabase/supabase-js");
  supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

  const { error } = await supabase.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
  if (error) return { error: error.message };
  return { ok: true };
}

async function verifyOtp(email, token) {
  const { data, error } = await supabase.auth.verifyOtp({ email, token, type: "email" });
  if (error) return { error: error.message };

  store.set("session", data.session);
  currentUser = data.user;

  const { data: restaurant } = await supabase
    .from("restaurants")
    .select("id, name, slug")
    .eq("user_id", data.user.id)
    .single();

  if (!restaurant) return { error: "Nenhum restaurante encontrado para este usuário." };

  currentRestaurant = restaurant;
  startRealtime();
  return { ok: true, restaurant };
}

async function logout() {
  stopRealtime();
  if (supabase) await supabase.auth.signOut();
  store.delete("session");
  currentUser = null;
  currentRestaurant = null;
  isConnected = false;
  recentOrders = [];
  updateTrayMenu();
  sendToRenderer("auth-state", { logged: false });
}

// ── Realtime ──────────────────────────────────────────────────────────────────
function startRealtime() {
  if (!supabase || !currentRestaurant) return;
  stopRealtime();

  realtimeChannel = supabase
    .channel(`orders-print-${currentRestaurant.id}`)
    // Novo pedido chega → notifica e imprime na hora (mesma regra do painel
    // web: PIX espera o comprovante, não imprime ainda sem prova de pagamento)
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "orders",
        filter: `restaurant_id=eq.${currentRestaurant.id}`,
      },
      (payload) => handleOrderReceived(payload.new)
    )
    // Comprovante PIX chega depois → imprime agora que tem prova de pagamento
    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "orders",
        filter: `restaurant_id=eq.${currentRestaurant.id}`,
      },
      (payload) => {
        const order = payload.new;
        const prev  = payload.old;
        if (order.payment_method === "pix" && order.payment_proof_url && !prev.payment_proof_url) {
          handlePixProofArrived(order);
        }
      }
    )
    .subscribe((status) => {
      isConnected = status === "SUBSCRIBED";
      updateTrayMenu();
      sendToRenderer("connection-state", { connected: isConnected, restaurant: currentRestaurant });
    });
}

function stopRealtime() {
  if (realtimeChannel) {
    supabase?.removeChannel(realtimeChannel);
    realtimeChannel = null;
  }
  isConnected = false;
}

// ── Order handling ────────────────────────────────────────────────────────────

// Pedido chegou (INSERT) — notifica e enfileira a impressão, exceto PIX
// aguardando comprovante
function handleOrderReceived(order) {
  if (order.is_test) return;

  recentOrders.unshift({ ...order, printed: false, time: new Date().toLocaleTimeString("pt-BR") });
  if (recentOrders.length > 20) recentOrders.pop();

  sendToRenderer("new-order", { order, recentOrders });

  if (order.payment_method === "pix") {
    new Notification({
      title: `🔔 Novo pedido #${order.order_number}`,
      body: `${order.customer_name || "Cliente"} — R$${(order.total_price || 0).toFixed(2)} — Aguardando comprovante PIX`,
      silent: false,
    }).show();
    return;
  }

  enqueuePrint(order);
}

// Comprovante PIX chega (UPDATE) — enfileira a impressão
function handlePixProofArrived(order) {
  if (order.is_test) return;

  // Atualiza ou adiciona na lista (pode ter chegado antes do INSERT chegar)
  const idx = recentOrders.findIndex(o => o.id === order.id);
  if (idx >= 0) {
    recentOrders[idx] = { ...recentOrders[idx], ...order, printed: false };
  } else {
    recentOrders.unshift({ ...order, printed: false, time: new Date().toLocaleTimeString("pt-BR") });
    if (recentOrders.length > 20) recentOrders.pop();
  }

  sendToRenderer("new-order", { order, recentOrders });

  enqueuePrint(order);
}

function enqueuePrint(order, itemsOverride) {
  new Notification({
    title: `🖨️ Imprimindo pedido #${order.order_number}`,
    body: `${order.customer_name || "Cliente"} — R$${(order.total_price || 0).toFixed(2)}`,
    silent: false,
  }).show();

  printQueue.enqueue(order, {
    printerName: store.get("printer"),
    widthMm: store.get("paperWidth") === 58 ? 58 : 80,
    restaurantName: currentRestaurant?.name,
    itemsOverride,
  });
}

// ── IPC handlers ──────────────────────────────────────────────────────────────
ipcMain.handle("send-otp", async (_, { email }) => sendOtp(email));
ipcMain.handle("verify-otp", async (_, { email, token }) => verifyOtp(email, token));
ipcMain.handle("logout", async () => logout());

ipcMain.handle("get-state", () => ({
  logged: !!currentUser,
  connected: isConnected,
  restaurant: currentRestaurant,
  recentOrders,
  printer: store.get("printer") || null,
  paperWidth: store.get("paperWidth") === 58 ? 58 : 80,
  pendingPrintCount: printQueue ? printQueue.pendingCount() : 0,
}));

ipcMain.handle("get-printers", async () => {
  return printWindow.webContents.getPrintersAsync();
});

ipcMain.handle("set-printer", (_, printerName) => {
  store.set("printer", printerName);
});

ipcMain.handle("test-print", async () => {
  const fakeOrder = {
    id: "test",
    order_number: 0,
    customer_name: "Pedido Teste",
    customer_phone: "(11) 99999-9999",
    order_type: "delivery",
    delivery_address: "Rua Exemplo, 123",
    notes: "Sem cebola",
    total_price: 42.90,
    created_at: new Date().toISOString(),
    is_test: true,
  };
  const fakeItems = [
    { name: "Hambúrguer Smash", quantity: 2, price: 19.90, order_item_extras: [{ item_extras: { name: "Bacon extra", price: 3.00 } }], order_item_complements: [] },
    { name: "Refrigerante", quantity: 1, price: 7.00, order_item_extras: [], order_item_complements: [] },
  ];
  // Test print bypasses the queue on purpose — it's a manual, one-off action
  // where the "Teste" button needs an immediate success/failure result,
  // not queued/retried behavior.
  const job = {
    order: fakeOrder,
    attempts: [],
    meta: {
      printerName: store.get("printer"),
      widthMm: store.get("paperWidth") === 58 ? 58 : 80,
      restaurantName: currentRestaurant?.name,
      itemsOverride: fakeItems,
    },
  };
  return processPrintJob(job, { supabase, printWindow });
});

ipcMain.handle("set-paper-width", (_, mm) => {
  store.set("paperWidth", mm === 58 ? 58 : 80);
});

ipcMain.handle("open-dashboard", () => {
  shell.openExternal("https://menuzai.com/dashboard");
});

ipcMain.handle("close-window", () => {
  if (trayWindow) trayWindow.hide();
});

// ── Helpers ───────────────────────────────────────────────────────────────────
function sendToRenderer(channel, data) {
  if (trayWindow && !trayWindow.isDestroyed()) {
    trayWindow.webContents.send(channel, data);
  }
}

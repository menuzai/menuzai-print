const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, Notification } = require("electron");
const path = require("path");
const Store = require("electron-store");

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

// Pedido chegou (INSERT) — notifica e imprime na hora, exceto PIX aguardando comprovante
async function handleOrderReceived(order) {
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

  await printReceivedOrder(order);
}

async function printReceivedOrder(order) {
  new Notification({
    title: `🖨️ Imprimindo pedido #${order.order_number}`,
    body: `${order.customer_name || "Cliente"} — R$${(order.total_price || 0).toFixed(2)}`,
    silent: false,
  }).show();

  const selectedPrinter = store.get("printer");
  const success = await printOrder(order, selectedPrinter);

  const i = recentOrders.findIndex(o => o.id === order.id);
  if (i >= 0) recentOrders[i].printed = success;
  sendToRenderer("order-printed", { orderId: order.id, recentOrders, success });

  if (!success) {
    console.error(`[print] falhou pedido #${order.order_number} (${order.id})`);
    new Notification({
      title: `⚠️ Falha ao imprimir pedido #${order.order_number}`,
      body: "A impressora não confirmou a impressão. Verifique a conexão.",
      silent: false,
    }).show();
  }
}

// Comprovante PIX chega (UPDATE) — imprime a comanda
async function handlePixProofArrived(order) {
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

  await printReceivedOrder(order);
}

// ── Printing ──────────────────────────────────────────────────────────────────
// printWindow is a single shared BrowserWindow reused for every print job —
// two orders arriving close together could both call loadURL() on it before
// the first one's did-finish-load fires, mixing up which comanda gets
// measured/printed. Chaining every call onto the same promise serializes
// them so only one print job touches printWindow at a time. The proper
// persisted queue (with retry/job tracking) comes later — this is just the
// minimal lock needed for correctness right now.
let printChain = Promise.resolve();

function printOrder(order, printerName, itemsOverride) {
  const result = printChain.then(() => printOrderInternal(order, printerName, itemsOverride));
  // keep the chain alive even if this job fails, so the next one still runs
  printChain = result.catch(() => {});
  return result;
}

async function printOrderInternal(order, printerName, itemsOverride) {
  const widthMm = store.get("paperWidth") === 58 ? 58 : 80;

  // Fetch order items. order_items only has name/price/quantity — extras and
  // complements live in separate join tables (order_item_extras/item_extras,
  // order_item_complements/complement_options), same shape as the dashboard.
  let items = itemsOverride || [];
  if (!itemsOverride && supabase) {
    const { data } = await supabase
      .from("order_items")
      .select("name, quantity, price, order_item_extras(item_extras(name, price)), order_item_complements(complement_options(name, price))")
      .eq("order_id", order.id);
    items = data || [];
  }

  const html = buildComandaHtml(order, items, widthMm);

  return new Promise((resolve) => {
    printWindow.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    printWindow.webContents.once("did-finish-load", async () => {
      // The installed Windows printer driver (e.g. a generic "POS58 Printer"
      // queue) doesn't reliably honor continuous-roll/auto page length, and
      // falls back to a full default page, wasting paper. Measuring the
      // rendered content and passing an exact pageSize in microns sidesteps
      // that — same fix as the web dashboard, but through Electron's native
      // print pipeline instead of CSS @page.
      //
      // "did-finish-load" only means the navigation/resource load finished —
      // Chromium's layout pass for a data: URL can still land a beat later,
      // so measuring immediately here caught scrollHeight at ~0 and printed
      // a near-blank sliver of paper. A short wait plus a sanity floor fixes it.
      let heightMicrons = 200000; // ~200mm fallback if measuring fails
      try {
        await new Promise((r) => setTimeout(r, 150));
        const contentHeightPx = await printWindow.webContents.executeJavaScript("document.body.scrollHeight");
        const measuredMicrons = Math.ceil((contentHeightPx * 25400) / 96) + 5000;
        heightMicrons = Math.max(measuredMicrons, 40000); // never below ~40mm
      } catch {
        // keep fallback height
      }

      const options = {
        silent: true,
        printBackground: true,
        margins: { marginType: "none" },
        pageSize: { width: widthMm * 1000, height: heightMicrons },
      };
      if (printerName) options.deviceName = printerName;

      printWindow.webContents.print(options, (success, reason) => {
        if (!success) console.error("Print failed:", reason);
        resolve(success);
      });
    });
  });
}

function buildComandaHtml(order, items, widthMm) {
  const typeLabel =
    order.order_type === "delivery" ? "🛵 Entrega" :
    order.order_type === "pickup" ? "📦 Retirada" : "🍽️ Mesa";

  const date = order.created_at
    ? new Date(order.created_at).toLocaleString("pt-BR")
    : new Date().toLocaleString("pt-BR");

  const itemsHtml = items.map(i => {
    const complements = (i.order_item_complements || []).map(oc => oc.complement_options).filter(Boolean);
    const extras = (i.order_item_extras || []).map(oe => oe.item_extras).filter(Boolean);
    const addOnsHtml = [...complements, ...extras].map(e =>
      `<div class="extra">+ ${e.name}${e.price > 0 ? ` (R$${Number(e.price).toFixed(2)})` : ""}</div>`
    ).join("");
    const total = (i.price ?? 0) * (i.quantity ?? 1);
    return `
      <div class="item">
        <div class="item-row">
          <span>${i.quantity}x ${i.name}</span>
          <span>R$${Number(total).toFixed(2)}</span>
        </div>
        ${addOnsHtml}
      </div>`;
  }).join("");

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    @page { size: ${widthMm}mm auto; margin: 0; }
    body { font-family: 'Courier New', monospace; font-size: ${widthMm === 58 ? 11 : 12}px; width: ${widthMm}mm; padding: 4mm; }
    .center { text-align: center; }
    .bold { font-weight: bold; }
    .big { font-size: 15px; font-weight: bold; }
    hr { border: none; border-top: 1px dashed #000; margin: 4px 0; }
    .row { display: flex; justify-content: space-between; margin: 2px 0; }
    .item { margin-bottom: 4px; }
    .item-row { display: flex; justify-content: space-between; font-weight: bold; }
    .extra { padding-left: 12px; font-size: 11px; color: #333; }
    .obs { font-style: italic; }
    .total { display: flex; justify-content: space-between; font-size: 14px; font-weight: bold; margin-top: 4px; }
  </style>
  </head><body>
    <div class="center big">PEDIDO #${order.order_number}</div>
    <div class="center" style="font-size:10px;margin-top:2px;">${date}</div>
    <div class="center" style="font-size:11px;margin-top:1px;">${currentRestaurant?.name || ""}</div>
    <hr>
    <div class="row"><span class="bold">Tipo:</span><span>${typeLabel}</span></div>
    <div class="row"><span class="bold">Cliente:</span><span>${order.customer_name || "-"}</span></div>
    ${order.customer_phone ? `<div class="row"><span class="bold">Tel:</span><span>${order.customer_phone}</span></div>` : ""}
    ${order.delivery_address ? `<div style="margin:2px 0;"><span class="bold">End.:</span> ${order.delivery_address}</div>` : ""}
    <hr>
    <div class="bold" style="margin-bottom:4px;">ITENS</div>
    ${itemsHtml || "<div style='color:#666;'>—</div>"}
    <hr>
    <div class="total"><span>TOTAL</span><span>R$${(order.total_price || 0).toFixed(2)}</span></div>
    ${order.notes ? `<hr><div><span class="bold">Obs.:</span> ${order.notes}</div>` : ""}
  </body></html>`;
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
}));

ipcMain.handle("get-printers", async () => {
  return printWindow.webContents.getPrintersAsync();
});

ipcMain.handle("set-printer", (_, printerName) => {
  store.set("printer", printerName);
});

ipcMain.handle("test-print", async () => {
  const fakePrinter = store.get("printer");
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
  return printOrder(fakeOrder, fakePrinter, fakeItems);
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

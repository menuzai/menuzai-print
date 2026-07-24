// Print Engine — decides *how* a job becomes ink on paper. Fetches the
// order's items, builds the receipt content, and hands bytes to the
// Printer Adapter (Electron's silent webContents.print, in this app).
// Knows nothing about queueing or retries — that's the Print Queue's job —
// and the Printer Adapter it calls into knows nothing about orders/items,
// only how to print a rendered page.

async function processPrintJob(job, { supabase, printWindow }) {
  const order = job.order;
  const { printerName, widthMm, restaurantName, itemsOverride } = job.meta;

  let items = itemsOverride || [];
  if (!itemsOverride && supabase) {
    const { data } = await supabase
      .from("order_items")
      .select("name, quantity, price, order_item_extras(item_extras(name, price)), order_item_complements(complement_options(name, price))")
      .eq("order_id", order.id);
    items = data || [];
  }

  const html = buildComandaHtml(order, items, widthMm, restaurantName);
  return printHtml(html, widthMm, printerName, printWindow);
}

function printHtml(html, widthMm, printerName, printWindow) {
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

function buildComandaHtml(order, items, widthMm, restaurantName) {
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
    <div class="center" style="font-size:11px;margin-top:1px;">${restaurantName || ""}</div>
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

module.exports = { processPrintJob, buildComandaHtml };

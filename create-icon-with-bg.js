const sharp = require("sharp");
const path = require("path");
const fs = require("fs");

const SIZE = 512;
const RADIUS = SIZE * 0.22; // corner radius
const BG_COLOR = { r: 249, g: 115, b: 22 }; // #f97316 orange

// Create rounded-square orange background SVG
const svg = `
<svg width="${SIZE}" height="${SIZE}" xmlns="http://www.w3.org/2000/svg">
  <rect width="${SIZE}" height="${SIZE}" rx="${RADIUS}" ry="${RADIUS}"
        fill="rgb(${BG_COLOR.r},${BG_COLOR.g},${BG_COLOR.b})"/>
</svg>`;

async function main() {
  const assetsDir = path.join(__dirname, "assets");

  // Compose: orange rounded square + logo centered (80% of size)
  const logoSize = Math.round(SIZE * 0.72);
  const offset = Math.round((SIZE - logoSize) / 2);

  const logoResized = await sharp(path.join(assetsDir, "icon-original.png"))
    .resize(logoSize, logoSize, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .toBuffer();

  const composed = await sharp(Buffer.from(svg))
    .composite([{ input: logoResized, top: offset, left: offset }])
    .png()
    .toBuffer();

  // Save main icon (512x512)
  fs.writeFileSync(path.join(assetsDir, "icon.png"), composed);
  console.log("icon.png created (512x512 with orange background)");

  // Save tray icon (64x64)
  const tray = await sharp(composed).resize(64, 64).png().toBuffer();
  fs.writeFileSync(path.join(assetsDir, "tray-icon.png"), tray);
  console.log("tray-icon.png created (64x64)");
}

main().catch(console.error);

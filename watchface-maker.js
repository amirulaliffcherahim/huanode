/**
 * hua-node custom .hwt watchface maker (WP-06).
 *
 * Pure Node (zero npm deps): builds a standard ZIP `.hwt` package with
 * description.xml, watch_face_config.xml, and solid-color BMP background +
 * preview sized for Band 11 Pro (194x368).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const WF_DIR = process.env.WATCHFACE_DIR || path.join(__dirname, 'watchfaces');

function ensureDir() {
  if (!fs.existsSync(WF_DIR)) fs.mkdirSync(WF_DIR, { recursive: true });
}

// ---------- minimal ZIP writer (store / deflate) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = crc32(raw);
    const comp = zlib.deflateRawSync(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x5421, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x5421, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);

    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

const FONT_5X7 = {
  '0': [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
  '1': [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
  '2': [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
  '3': [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
  '4': [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
  '5': [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
  '6': [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
  '7': [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
  '9': [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
  'A': [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
  'B': [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
  'C': [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
  'D': [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
  'E': [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
  'F': [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
  'G': [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
  'H': [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
  'I': [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
  'K': [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  'L': [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
  'M': [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
  'N': [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  'O': [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
  'P': [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
  'R': [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
  'S': [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
  'T': [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  'U': [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
  'V': [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
  'W': [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
  'Y': [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
  ':': [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
  '-': [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
  '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  '%': [0x19, 0x1A, 0x02, 0x04, 0x08, 0x13, 0x13],
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
};

function parseHexRgb(hexColor, fallback = [11, 16, 22]) {
  const clean = String(hexColor || '').replace('#', '');
  if (clean.length < 6) return fallback;
  return [
    parseInt(clean.slice(0, 2), 16) || 0,
    parseInt(clean.slice(2, 4), 16) || 0,
    parseInt(clean.slice(4, 6), 16) || 0,
  ];
}

function makeCoastalPulseBmp({
  width,
  height,
  bgColor = '#0B1016',
  accentColor = '#3EC9A7',
  textColor = '#F1F5F9',
  readiness = null,
  readinessLabel = null,
  avgHr = null,
  ctl = null,
  tsb = null,
}) {
  const [bgR, bgG, bgB] = parseHexRgb(bgColor, [11, 16, 22]);
  const [cardR, cardG, cardB] = [20, 28, 36]; // #141C24
  const [accR, accG, accB] = parseHexRgb(accentColor, [62, 201, 167]);
  const [coralR, coralG, coralB] = [255, 122, 89]; // #FF7A59
  const [skyR, skyG, skyB] = [91, 164, 245]; // #5BA4F5
  const [inkR, inkG, inkB] = parseHexRgb(textColor, [241, 245, 249]);

  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelSize = rowStride * height;
  const buf = Buffer.alloc(54 + pixelSize);

  buf.write('BM', 0);
  buf.writeUInt32LE(54 + pixelSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelSize, 34);

  function setPx(x, yTopDown, r, g, b) {
    if (x < 0 || x >= width || yTopDown < 0 || yTopDown >= height) return;
    const yBmp = height - 1 - yTopDown;
    const p = 54 + yBmp * rowStride + x * 3;
    buf[p] = b;
    buf[p + 1] = g;
    buf[p + 2] = r;
  }

  function fillRect(x0, y0, w, h, r, g, b) {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) setPx(x, y, r, g, b);
    }
  }

  function drawText(str, x0, y0, scale, r, g, b) {
    const s = String(str || '').toUpperCase();
    let cx = x0;
    for (const ch of s) {
      const glyph = FONT_5X7[ch] || FONT_5X7[' '];
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col++) {
          if (bits & (1 << (4 - col))) {
            fillRect(cx + col * scale, y0 + row * scale, scale, scale, r, g, b);
          }
        }
      }
      cx += 6 * scale;
    }
  }

  // Base Obsidian canvas
  fillRect(0, 0, width, height, bgR, bgG, bgB);
  // Top Readiness card + Seafoam Teal accent bar
  fillRect(10, 12, width - 20, 28, cardR, cardG, cardB);
  fillRect(10, 12, width - 20, 3, accR, accG, accB);
  const readyText = readiness != null
    ? `READY ${Math.round(readiness)} ${String(readinessLabel || '').slice(0, 7)}`
    : 'READY -- SYNC';
  drawText(readyText, 18, 21, 1, accR, accG, accB);

  // Lower compact stats card under time
  fillRect(10, 214, width - 20, 44, cardR, cardG, cardB);
  const hrText = avgHr != null ? `AVG HR ${Math.round(avgHr)}` : 'AVG HR --';
  drawText(hrText, 18, 222, 1, coralR, coralG, coralB);
  const loadText = ctl != null
    ? `CTL ${Math.round(ctl)} TSB ${tsb != null ? Math.round(tsb) : 0}`
    : 'COASTAL PULSE';
  drawText(loadText, 18, 238, 1, skyR, skyG, skyB);

  // Subtle bottom divider
  fillRect(18, 354, width - 36, 2, inkR >> 2, inkG >> 2, inkB >> 2);
  return buf;
}

function createWatchface({
  name = '2184079901_2.9.0',
  bgColor = '#0B1016',
  accentColor = '#3EC9A7',
  textColor = '#F1F5F9',
  width = 194,
  height = 368,
  readiness = null,
  readinessLabel = null,
  avgHr = null,
  ctl = null,
  tsb = null,
} = {}) {
  ensureDir();
  const safe = String(name).replace(/[^A-Za-z0-9_.-]/g, '_') || '2184079901_2.9.0';
  const fileName = safe.endsWith('.hwt') ? safe : `${safe}.hwt`;

  const descXml = `<?xml version="1.0" encoding="utf-8"?>
<HwTheme>
  <title>${safe}</title>
  <title-cn>${safe}</title-cn>
  <author>HuaBand</author>
  <designer>HuaBand</designer>
  <screen>${width}x${height}</screen>
  <version>2.9.0</version>
  <font>Default</font>
  <font-cn>Default</font-cn>
  <themeType>watchface</themeType>
</HwTheme>
`;

  const configXml = `<?xml version="1.0" encoding="utf-8"?>
<watchface width="${width}" height="${height}" version="2.9.0" bgColor="${bgColor}">
  <widget type="image" x="0" y="0" w="${width}" h="${height}" src="res/bg.bmp" />
  <widget type="date" x="20" y="48" fontSize="16" color="#9FB0C2" />
  <widget type="time_hour" x="20" y="76" fontSize="58" color="${textColor}" />
  <widget type="time_minute" x="20" y="140" fontSize="58" color="${accentColor}" />
  <widget type="steps" x="20" y="268" fontSize="18" color="${textColor}" />
  <widget type="heart_rate" x="20" y="296" fontSize="18" color="#FF7A59" />
  <widget type="battery" x="20" y="326" fontSize="15" color="#9FB0C2" />
</watchface>
`;

  const bmp = makeCoastalPulseBmp({
    width,
    height,
    bgColor,
    accentColor,
    textColor,
    readiness,
    readinessLabel,
    avgHr,
    ctl,
    tsb,
  });
  const innerZip = buildZip([
    { name: 'watch_face_config.xml', data: configXml },
    { name: 'res/bg.bmp', data: bmp },
  ]);

  const hwtBuf = buildZip([
    { name: 'description.xml', data: descXml },
    { name: 'preview/cover.bmp', data: bmp },
    { name: 'com.huawei.watchface', data: innerZip },
  ]);

  const outPath = path.join(WF_DIR, fileName);
  fs.writeFileSync(outPath, hwtBuf);
  return { fileName, size: hwtBuf.length, buffer: hwtBuf };
}

function listWatchfaces() {
  ensureDir();
  return fs
    .readdirSync(WF_DIR)
    .filter((f) => f.endsWith('.hwt'))
    .map((f) => ({
      fileName: f,
      size: fs.statSync(path.join(WF_DIR, f)).size,
    }));
}

function readWatchface(fileName) {
  ensureDir();
  const safe = path.basename(fileName);
  const full = path.join(WF_DIR, safe);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full);
}

module.exports = { createWatchface, listWatchfaces, readWatchface };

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

function makeSolidBmp(width, height, hexColor) {
  const clean = String(hexColor || '#101820').replace('#', '');
  const r = parseInt(clean.slice(0, 2) || '10', 16) || 16;
  const g = parseInt(clean.slice(2, 4) || '18', 16) || 24;
  const b = parseInt(clean.slice(4, 6) || '20', 16) || 32;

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

  for (let y = 0; y < height; y++) {
    const rowOff = 54 + y * rowStride;
    for (let x = 0; x < width; x++) {
      const p = rowOff + x * 3;
      buf[p] = b;
      buf[p + 1] = g;
      buf[p + 2] = r;
    }
  }
  return buf;
}

function createWatchface({
  name = 'HuaBand_Custom',
  bgColor = '#101820',
  accentColor = '#00BFA6',
  textColor = '#FFFFFF',
  width = 194,
  height = 368,
} = {}) {
  ensureDir();
  const safe = String(name).replace(/[^A-Za-z0-9_-]/g, '_') || 'HuaBand_Custom';
  const fileName = `${safe}.hwt`;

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
  <widget type="time_hour" x="24" y="88" fontSize="56" color="${textColor}" />
  <widget type="time_minute" x="24" y="152" fontSize="56" color="${accentColor}" />
  <widget type="date" x="24" y="54" fontSize="18" color="${textColor}" />
  <widget type="steps" x="24" y="250" fontSize="20" color="${textColor}" />
  <widget type="heart_rate" x="24" y="286" fontSize="20" color="${accentColor}" />
  <widget type="battery" x="24" y="322" fontSize="16" color="${textColor}" />
</watchface>
`;

  const bmp = makeSolidBmp(width, height, bgColor);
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

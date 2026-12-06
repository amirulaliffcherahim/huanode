/**
 * Minimal ZIP reader + `.hwt` unwrapper (zero npm deps).
 *
 * A Band 11 Pro `.hwt` is not what the band installs. The upload path wants the
 * raw `watchface.bin` payload. Ships as either:
 *   .hwt  -> zip -> com.huawei.watchface (raw payload), or
 *   .hwt  -> zip -> com.huawei.watchface (zip) -> watchface.bin (raw payload)
 *
 * The 2.y.z spec (286x482) uses the nested form, so this peels until it finds a
 * buffer that starts with the payload header (version = 2, u16le).
 */
const zlib = require('zlib');

/** Read every entry of a ZIP held in memory. */
function readZip(buf) {
  const out = new Map();

  // Locate End Of Central Directory (0x06054b50), scanning back over the comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 0xffff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;

  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);

    // Local header carries its own name/extra lengths.
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    let data = null;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw);
      } catch (_) {
        data = null;
      }
    }
    if (data) out.set(name, data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function looksLikePayload(buf) {
  // header: version u16le (=2), prolen u16le, fatlen u16le, 0, bodylen u32le, 0
  if (!buf || buf.length < 16) return false;
  const version = buf.readUInt16LE(0);
  const prolen = buf.readUInt16LE(2);
  const fatlen = buf.readUInt16LE(4);
  const rsv = buf.readUInt16LE(6);
  const bodylen = buf.readUInt32LE(8);
  if (version !== 2 || rsv !== 0) return false;
  if (fatlen === 0 || fatlen % 8 !== 0) return false;
  if (prolen === 0) return false;
  return 16 + prolen + fatlen + bodylen === buf.length;
}

/**
 * Peel a .hwt down to the payload the band installs.
 * Returns { payload, steps } or null when no recognisable payload is inside.
 */
function unpackHwt(buf) {
  const steps = [];
  let cur = buf;

  for (let depth = 0; depth < 4; depth++) {
    if (looksLikePayload(cur)) {
      steps.push(`payload ${cur.length} B`);
      return { payload: cur, steps };
    }
    const zip = readZip(cur);
    if (!zip) {
      steps.push('not a zip and not a payload');
      return null;
    }
    steps.push(`zip entries: ${[...zip.keys()].join(',')}`);

    const inner =
      zip.get('watchface.bin') ||
      zip.get('com.huawei.watchface') ||
      [...zip.entries()].find(([n]) => n.toLowerCase().endsWith('.bin'))?.[1];
    if (!inner) {
      steps.push('no watchface.bin / com.huawei.watchface inside');
      return null;
    }
    cur = inner;
  }
  return null;
}

module.exports = { readZip, looksLikePayload, unpackHwt };

/**
 * RINEX 3 broadcast navigation -> RTCM 3.3 ephemeris frames.
 *
 * Currently emits RTCM message 1019 (GPS LNAV ephemeris). That is the single
 * biggest contributor to GPS time-to-first-fix, and it is what the band's
 * `HW_AGNSS_RTCM_33` blob is built from.
 *
 * Zero dependencies. Deterministic bit packing — verified against the RTCM 3.3
 * field layout (DF002..DF103).
 */
'use strict';

// ---------- CRC24Q (RTCM 3) ----------
const CRC24_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 16;
    for (let j = 0; j < 8; j++) {
      c <<= 1;
      if (c & 0x1000000) c ^= 0x1864cfb;
    }
    t[i] = c & 0xffffff;
  }
  return t;
})();

function crc24q(buf) {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc = ((crc << 8) & 0xffffff) ^ CRC24_TABLE[((crc >> 16) ^ buf[i]) & 0xff];
  }
  return crc;
}

// ---------- bit writer (big endian, two's complement) ----------
class BitWriter {
  constructor() {
    this.bits = [];
  }
  put(value, nbits) {
    let n = Number(value);
    if (!Number.isFinite(n)) throw new TypeError(`BitWriter.put: non-finite value ${value}`);
    let v = BigInt(Math.round(n));
    const mod = 1n << BigInt(nbits);
    v = ((v % mod) + mod) % mod; // wrap to two's complement
    for (let i = nbits - 1; i >= 0; i--) {
      this.bits.push(Number((v >> BigInt(i)) & 1n));
    }
    return this;
  }
  toBuffer() {
    const out = Buffer.alloc(Math.ceil(this.bits.length / 8));
    for (let i = 0; i < this.bits.length; i++) {
      if (this.bits[i]) out[i >> 3] |= 0x80 >> (i & 7);
    }
    return out;
  }
}

// ---------- RTCM3 framing ----------
function rtcmFrame(payload) {
  const len = payload.length;
  const head = Buffer.from([0xd3, (len >> 8) & 0x03, len & 0xff]);
  const body = Buffer.concat([head, payload]);
  const crc = crc24q(body);
  return Buffer.concat([body, Buffer.from([(crc >> 16) & 0xff, (crc >> 8) & 0xff, crc & 0xff])]);
}

// ---------- RINEX helpers ----------
function rinexFloat(s) {
  const t = s.trim();
  if (!t) return 0;
  // RINEX uses D for exponent; some writers omit the E entirely ("1.2-05")
  let x = t.replace(/[dD]/g, 'E');
  if (!/[eE]/.test(x)) x = x.replace(/([0-9.])([+-])([0-9]+)$/, '$1E$2$3');
  const v = Number(x);
  return Number.isFinite(v) ? v : 0;
}

function splitRinex(line) {
  // RINEX nav values live in fixed 19-char columns starting at col 4.
  // Always return exactly 4 slots so indices stay aligned even when a record
  // has fewer trailing values (line 7 has 3, line 8 has 2).
  const vals = [];
  for (let i = 0; i < 4; i++) {
    const s = (line || '').substring(4 + i * 19, 4 + (i + 1) * 19);
    vals.push(rinexFloat(s));
  }
  return vals;
}

/** Parse GPS records from a RINEX 3 mixed-navigation text body. */
function parseGpsNav(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let i = 0;
  // skip header
  while (i < lines.length && !/END OF HEADER/.test(lines[i])) i++;
  i++;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (!l || l[0] !== 'G') continue;
    const prn = parseInt(l.substring(1, 3), 10);
    if (!Number.isFinite(prn)) continue;
    const ep = l.substring(4, 23).trim().split(/\s+/).map(Number);
    const d1 = splitRinex(l); // af0 af1 af2 <spare>
    const block = [];
    for (let k = 1; k <= 7; k++) block.push(...splitRinex(lines[i + k]));
    // block indices: 0 IODE,1 Crs,2 dN,3 M0, 4 Cuc,5 e,6 Cus,7 sqrtA,
    //                8 toe,9 Cic,10 OMEGA0,11 Cis, 12 i0,13 Crc,14 omega,15 OMEGAdot,
    //                16 IDOT,17 CodesL2,18 GPSWeek,19 L2P, 20 SVacc,21 health,22 TGD,23 IODC,
    //                24 TransTime,25 FitInt
    out.push({
      prn,
      y: ep[0], mo: ep[1], d: ep[2], h: ep[3], mi: ep[4], s: ep[5],
      af0: d1[0], af1: d1[1], af2: d1[2],
      iode: block[0], crs: block[1], dn: block[2], m0: block[3],
      cuc: block[4], e: block[5], cus: block[6], sqrtA: block[7],
      toe: block[8], cic: block[9], om0: block[10], cis: block[11],
      i0: block[12], crc: block[13], omega: block[14], omegadot: block[15],
      idot: block[16], codesL2: block[17], week: block[18], l2p: block[19],
      svacc: block[20], health: block[21], tgd: block[22], iodc: block[23],
      fit: block[25],
    });
    i += 7;
  }
  return out;
}

const SC = {
  idot: 2 ** -43, toc: 16, af2: 2 ** -55, af1: 2 ** -43, af0: 2 ** -31,
  crs: 2 ** -5, dn: 2 ** -43, m0: 2 ** -31, cuc: 2 ** -29, e: 2 ** -33,
  cus: 2 ** -29, sqrtA: 2 ** -19, toe: 16, cic: 2 ** -29, om0: 2 ** -31,
  cis: 2 ** -29, i0: 2 ** -31, crc: 2 ** -5, omega: 2 ** -31,
  omegadot: 2 ** -43, tgd: 2 ** -31,
};

/** Build an RTCM 1019 frame from one parsed GPS record. */
function gps1019(r) {
  const w = new BitWriter();
  w.put(1019, 12);              // DF002 message number
  w.put(r.prn, 6);              // DF009 SV ID
  w.put(r.week, 10);            // DF076 week
  w.put(r.svacc, 4);            // DF077 SV accuracy
  w.put(r.codesL2, 2);          // DF078 code on L2
  w.put(r.idot / SC.idot, 14);  // DF079 IDOT
  w.put(r.toe / SC.toc, 16);    // DF071 toc
  w.put(r.af2 / SC.af2, 8);     // DF081 af2
  w.put(r.af1 / SC.af1, 16);    // DF082 af1
  w.put(r.af0 / SC.af0, 22);    // DF083 af0
  w.put(r.iodc, 10);            // DF084 IODC
  w.put(r.crs / SC.crs, 16);    // DF085 Crs
  w.put(r.dn / SC.dn, 16);      // DF086 delta n
  w.put(r.m0 / SC.m0, 32);      // DF087 M0
  w.put(r.cuc / SC.cuc, 16);    // DF088 Cuc
  w.put(r.e / SC.e, 32);        // DF089 e
  w.put(r.cus / SC.cus, 16);    // DF090 Cus
  w.put(r.sqrtA / SC.sqrtA, 32); // DF091 sqrtA
  w.put(r.toe / SC.toe, 16);    // DF092 toe
  w.put(r.cic / SC.cic, 16);    // DF093 Cic
  w.put(r.om0 / SC.om0, 32);    // DF094 OMEGA0
  w.put(r.cis / SC.cis, 16);    // DF095 Cis
  w.put(r.i0 / SC.i0, 32);      // DF096 i0
  w.put(r.crc / SC.crc, 16);    // DF097 Crc
  w.put(r.omega / SC.omega, 32); // DF098 omega
  w.put(r.omegadot / SC.omegadot, 24); // DF099 OMEGAdot
  w.put(r.tgd / SC.tgd, 8);     // DF100 tGD
  w.put(r.health, 6);           // DF101 SV health
  w.put(r.l2p, 1);              // DF102 L2 P data flag
  w.put(r.fit, 1);              // DF103 fit interval
  return rtcmFrame(w.toBuffer());
}

/** Convert a RINEX 3 mixed-nav text body into an RTCM 3.3 byte stream. */
function rinexToRtcm(text) {
  const gps = parseGpsNav(text);
  const frames = gps.map(gps1019);
  return { buffer: Buffer.concat(frames), gpsCount: frames.length };
}

module.exports = { rinexToRtcm, parseGpsNav, gps1019, crc24q, rtcmFrame };

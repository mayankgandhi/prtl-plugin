// A small QR code encoder for Prtl's pairing screen, with no dependencies.
//
// Written for Prtl (MIT, same as the plugin) from ISO/IEC 18004: byte mode, error correction level M, versions 1-10
// (up to 213 bytes, plenty for a pairing link). The tables and the mask rules follow the standard; the output was
// cross-checked module for module against qrcode-generator 2.0.4 by Kazuhiko Arase (MIT,
// https://github.com/kazuhikoarase/qrcode-generator) and decoded with macOS's own QR detector (see plugin/test/qr.test.mjs).
//
//   qrMatrix(text)              -> boolean[][] (true = dark), without the quiet zone
//   renderQr(text, { color })   -> the lines to print, drawn with half blocks, two modules per character row

const ECC_M = [
  // [error correction codewords per block, [[blocks, data codewords per block], ...]] for versions 1..10
  [10, [[1, 16]]],
  [16, [[1, 28]]],
  [26, [[1, 44]]],
  [18, [[2, 32]]],
  [24, [[2, 43]]],
  [16, [[4, 27]]],
  [18, [[4, 31]]],
  [22, [[2, 38], [2, 39]]],
  [22, [[3, 36], [2, 37]]],
  [26, [[4, 43], [1, 44]]],
];
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

// GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

/** The error correction codewords for one block of data. */
function reedSolomon(data, nEcc) {
  let gen = [1];
  for (let i = 0; i < nEcc; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gen[j] === 0 ? 0 : EXP[LOG[gen[j]] + i];
    }
    gen = next;
  }
  const rem = new Array(nEcc).fill(0);
  for (const b of data) {
    const f = b ^ rem.shift();
    rem.push(0);
    if (f !== 0) for (let i = 0; i < nEcc; i++) rem[i] ^= gen[i + 1] === 0 ? 0 : EXP[LOG[gen[i + 1]] + LOG[f]];
  }
  return rem;
}

const blocksOf = (v) => ECC_M[v - 1][1];
const dataCapacity = (v) => blocksOf(v).reduce((n, [c, d]) => n + c * d, 0);

/** The data and error correction codewords, interleaved as the standard says. */
function codewords(bytes, version) {
  const bits = [];
  const put = (value, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  put(0b0100, 4); // byte mode
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const cap = dataCapacity(version) * 8;
  for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0; data.length < dataCapacity(version); pad++) data.push(pad % 2 ? 0x11 : 0xec);

  const [nEcc, groups] = ECC_M[version - 1];
  const blocks = [];
  let at = 0;
  for (const [count, size] of groups)
    for (let i = 0; i < count; i++) {
      const d = data.slice(at, at + size);
      at += size;
      blocks.push({ d, e: reedSolomon(d, nEcc) });
    }
  const out = [];
  const longest = Math.max(...blocks.map((b) => b.d.length));
  for (let i = 0; i < longest; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < nEcc; i++) for (const b of blocks) out.push(b.e[i]);
  return out;
}

const MASKS = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
];

/** BCH remainder of `value` (already shifted) by `poly`, as the standard's format and version codes use. */
function bch(value, poly) {
  const top = (x) => 31 - Math.clz32(x);
  let v = value;
  while (v > 0 && top(v) >= top(poly)) v ^= poly << (top(v) - top(poly));
  return v;
}

/** The matrix with every function pattern in place and the data cells empty (null). */
function frame(version) {
  const size = 17 + 4 * version;
  const m = Array.from({ length: size }, () => new Array(size).fill(null));
  const finder = (r, c) => {
    for (let i = -1; i <= 7; i++)
      for (let j = -1; j <= 7; j++) {
        if (r + i < 0 || r + i >= size || c + j < 0 || c + j >= size) continue;
        m[r + i][c + j] = (i >= 0 && i <= 6 && (j === 0 || j === 6)) || (j >= 0 && j <= 6 && (i === 0 || i === 6)) || (i >= 2 && i <= 4 && j >= 2 && j <= 4);
      }
  };
  finder(0, 0);
  finder(size - 7, 0);
  finder(0, size - 7);
  const pos = ALIGN[version - 1];
  for (const r of pos)
    for (const c of pos) {
      if (m[r][c] !== null) continue; // under a finder
      for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) m[r + i][c + j] = Math.max(Math.abs(i), Math.abs(j)) !== 1;
    }
  for (let i = 8; i < size - 8; i++) {
    if (m[i][6] === null) m[i][6] = i % 2 === 0;
    if (m[6][i] === null) m[6][i] = i % 2 === 0;
  }
  return m;
}

function place(m, words, mask, version) {
  const size = m.length;
  const fn = (i, j) => m[i][j] !== null;
  // The format cells and the dark module, then the version cells (version 7 up), are function cells too.
  const bits = (0b00 << 3) | mask; // level M is 00
  const format = ((bits << 10) | bch(bits << 10, 0x537)) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const b = ((format >> i) & 1) === 1;
    m[i < 6 ? i : i < 8 ? i + 1 : size - 15 + i][8] = b;
    m[8][i < 8 ? size - i - 1 : i < 9 ? 15 - i - 1 + 1 : 15 - i - 1] = b;
  }
  m[size - 8][8] = true;
  if (version >= 7) {
    const info = (version << 12) | bch(version << 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const b = ((info >> i) & 1) === 1;
      m[Math.floor(i / 3)][(i % 3) + size - 11] = b;
      m[(i % 3) + size - 11][Math.floor(i / 3)] = b;
    }
  }
  let inc = -1;
  let row = size - 1;
  let bit = 7;
  let byte = 0;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (;;) {
      for (let c = 0; c < 2; c++)
        if (m[row][col - c] === null) {
          let dark = byte < words.length && ((words[byte] >>> bit) & 1) === 1;
          if (MASKS[mask](row, col - c)) dark = !dark;
          m[row][col - c] = dark;
          if (--bit < 0) {
            byte++;
            bit = 7;
          }
        }
      row += inc;
      if (row < 0 || row >= size) {
        row -= inc;
        inc = -inc;
        break;
      }
    }
  }
  return m;
}

/** The standard's four penalty rules; the mask with the lowest score wins. */
function penalty(m) {
  const n = m.length;
  let score = 0;
  const lines = [...m, ...m.map((_, c) => m.map((row) => row[c]))];
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && line[i] === line[i - 1]) run++;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    const s = line.map((x) => (x ? "1" : "0")).join("");
    for (const pat of ["10111010000", "00001011101"]) for (let at = s.indexOf(pat); at >= 0; at = s.indexOf(pat, at + 1)) score += 40;
  }
  for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) if (m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) score += 3;
  const dark = m.reduce((a, row) => a + row.filter(Boolean).length, 0);
  score += 10 * (Math.ceil(Math.abs(dark * 20 - n * n * 10) / (n * n)) - 1);
  return score;
}

/** The QR matrix for `text` (UTF-8, level M, smallest version that fits). `mask` forces a mask (tests). */
export function qrMatrix(text, { mask } = {}) {
  const bytes = [...new TextEncoder().encode(String(text))];
  let version = 1;
  while (version <= 10 && bytes.length + (version < 10 ? 2 : 3) > dataCapacity(version)) version++;
  if (version > 10) throw new Error("That text is too long for this QR encoder");
  const words = codewords(bytes, version);
  const masks = mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [mask];
  let best = null;
  for (const k of masks) {
    const m = place(frame(version), words, k, version);
    const p = masks.length === 1 ? 0 : penalty(m);
    if (!best || p < best.p) best = { m, p };
  }
  return best.m;
}

const QUIET = 4;

/**
 * The lines to print. Two module rows share one character row (upper and lower half blocks), so the code is about as
 * wide as it is tall. With `color`, every cell sets its own black and white explicitly (256-colour black 16 on white
 * 231, which terminal themes don't remap), so it scans in dark and light terminals. Without colour (no terminal, or
 * NO_COLOR) the light modules are drawn as blocks and the dark ones as blanks, which reads right on a dark background.
 */
export function renderQr(text, { color = false, quiet = QUIET } = {}) {
  const m = qrMatrix(text);
  const n = m.length + 2 * quiet;
  const dark = (r, c) => {
    const i = r - quiet;
    const j = c - quiet;
    return i >= 0 && j >= 0 && i < m.length && j < m.length && m[i][j];
  };
  const lines = [];
  for (let r = 0; r < n; r += 2) {
    let line = "";
    for (let c = 0; c < n; c++) {
      const top = dark(r, c);
      const bottom = r + 1 < n ? dark(r + 1, c) : false;
      if (color) line += `\x1b[38;5;${top ? 16 : 231}m\x1b[48;5;${bottom ? 16 : 231}m▀`;
      else line += top ? (bottom ? " " : "▄") : bottom ? "▀" : "█";
    }
    lines.push(color ? `${line}\x1b[0m` : line);
  }
  return lines;
}

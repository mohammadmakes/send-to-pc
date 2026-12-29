// Small QR encoder: version 3, error correction M, byte mode (up to 42 bytes, enough for http://<ip>:<port>).
const N = 29, DATA = 44, EC = 26;

const EXP = [], LOG = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
const mul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

function errorCorrection(data) {
  let gen = [1];
  for (let i = 0; i < EC; i++) {
    const next = new Array(gen.length + 1).fill(0);
    gen.forEach((g, j) => { next[j] ^= g; next[j + 1] ^= mul(g, EXP[i]); });
    gen = next;
  }
  const rest = [...data, ...new Array(EC).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const f = rest[i];
    if (f) gen.forEach((g, j) => { rest[i + j] ^= mul(g, f); });
  }
  return rest.slice(data.length);
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

export function qrMatrix(text, forcedMask) {
  const bytes = [...Buffer.from(text, 'utf8')];
  if (bytes.length > DATA - 2) throw new Error('text too long for QR');
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  put(4, 4); put(bytes.length, 8); bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, DATA * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < DATA; pad ^= 0xec ^ 0x11) data.push(pad);
  const stream = [...data, ...errorCorrection(data)].flatMap((b) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (b >> i) & 1));

  const base = Array.from({ length: N }, () => new Array(N).fill(null));
  const finder = (top, left) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      if (top + r < 0 || top + r >= N || left + c < 0 || left + c >= N) continue;
      const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      base[top + r][left + c] = ring <= 3 && ring !== 2;
    }
  };
  finder(0, 0); finder(0, N - 7); finder(N - 7, 0);
  for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) base[22 + r][22 + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1;
  for (let i = 8; i < N - 8; i++) base[6][i] = base[i][6] = i % 2 === 0;

  const build = (mask) => {
    const m = base.map((row) => [...row]);
    let f = mask << 10; // level M is 00
    for (let i = 14; i >= 10; i--) if ((f >> i) & 1) f ^= 0x537 << (i - 10);
    const format = ((mask << 10) | f) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const dark = ((format >> i) & 1) === 1;
      if (i < 6) m[i][8] = dark; else if (i < 8) m[i + 1][8] = dark; else m[N - 15 + i][8] = dark;
      if (i < 8) m[8][N - 1 - i] = dark; else if (i < 9) m[8][7] = dark; else m[8][14 - i] = dark;
    }
    m[N - 8][8] = true;
    let k = 0, up = true;
    for (let col = N - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let i = 0; i < N; i++) {
        const r = up ? N - 1 - i : i;
        for (const c of [col, col - 1]) if (m[r][c] === null) m[r][c] = (stream[k++] === 1) !== MASKS[mask](r, c);
      }
      up = !up;
    }
    return m;
  };
  const penalty = (m) => {
    let p = 0, dark = 0;
    for (const grid of [m, m.map((_, i) => m.map((row) => row[i]))]) for (const row of grid) {
      for (let i = 0; i < N;) { let j = i; while (j < N && row[j] === row[i]) j++; if (j - i >= 5) p += j - i - 2; i = j; }
      const s = row.map(Number).join('');
      for (let i = 0; i + 11 <= N; i++) if (['10111010000', '00001011101'].includes(s.slice(i, i + 11))) p += 40;
    }
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
      if (m[r][c]) dark++;
      if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) p += 3;
    }
    return p + Math.floor(Math.abs((dark * 100) / (N * N) - 50) / 5) * 10;
  };
  if (forcedMask !== undefined) return build(forcedMask);
  return MASKS.map((_, i) => build(i)).reduce((a, b) => (penalty(b) < penalty(a) ? b : a));
}

export function qrPath(text) {
  let d = '';
  qrMatrix(text).forEach((row, r) => row.forEach((on, c) => { if (on) d += `M${c} ${r}h1v1h-1z`; }));
  return { size: N, d };
}

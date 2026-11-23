/**
 * Pembaca "lapisan glyph" — untuk PDF yang hurufnya DIGAMBAR, bukan ditulis.
 *
 * Label yang dicetak lewat "Microsoft Print to PDF" tidak punya lapisan teks:
 * tiap karakter disimpan sebagai gambar kecil. OCR membaca nama dan alamatnya
 * cukup baik, tetapi masker nomor HP ("********3878") nyaris selalu gagal —
 * deret bintang yang menempel pada empat digit terbaca jadi huruf acak
 * ("weeeiee7608", "SAME T632"), digitnya ikut salah, dan sampahnya menempel
 * ke nama penerima. Pada batch 22 Nov 2026 itu menjatuhkan separuh label ke
 * "Manual / WA" walau ordernya ada.
 *
 * Padahal strukturnya PASTI: driver cetak memakai ulang gambar yang sama untuk
 * karakter yang sama, jadi masker itu adalah ≥5 gambar identik (bintang) lalu
 * 3–4 gambar digit, dan baris "Penerima:" punya pola pengulangan huruf yang
 * khas. Posisi dan perannya diketahui tanpa menebak. Digitnya dikenali dengan
 * membandingkan bentuk terhadap digit nomor resi di halaman yang sama — yang
 * nilainya sudah pasti dari barcode. Tidak ada OCR di jalur ini.
 *
 * Modul ini murni (tanpa DOM, tanpa pdf.js): pemanggil menyerahkan daftar
 * operasi halaman dan cara mengambil piksel, sehingga kode yang sama diuji di
 * Node dan dijalankan di browser.
 */

/** Satu gambar yang dilukis halaman, dalam koordinat viewport skala 1 (y ke bawah). */
export interface GlyphBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Mat = number[];

function mul(m: Mat, n: Mat): Mat {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

/** Di bawah ini halamannya bukan "huruf sebagai gambar" — tidak usah dicoba. */
export const MIN_GLYPHS = 150;

/**
 * Semua gambar tegak (tanpa rotasi) yang dilukis halaman, urut lukis.
 *
 * Matriksnya diikuti sendiri lewat save/restore/transform — operasi yang sama
 * dengan yang dijalankan pdf.js saat merender, jadi kotaknya jatuh persis di
 * piksel yang dilukis.
 */
export function glyphBoxes(
  ops: { fnArray: ArrayLike<number>; argsArray: ArrayLike<unknown> },
  OPS: Record<string, number>,
  viewportTransform: number[],
): GlyphBox[] {
  let ctm: Mat = viewportTransform.slice(0, 6);
  const stack: Mat[] = [];
  const out: GlyphBox[] = [];

  const add = (id: unknown, m: Mat) => {
    if (typeof id !== "string") return;
    // Miring/berputar = bukan teks mendatar yang kita cari.
    if (Math.abs(m[1]) > 1e-6 || Math.abs(m[2]) > 1e-6) return;
    const x0 = Math.min(m[4], m[4] + m[0]);
    const y0 = Math.min(m[5], m[5] + m[3]);
    out.push({ id, x: x0, y: y0, w: Math.abs(m[0]), h: Math.abs(m[3]) });
  };

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const a = ops.argsArray[i] as unknown[] | null | undefined;
    if (fn === OPS.save || fn === OPS.beginGroup) {
      stack.push(ctm);
    } else if (fn === OPS.restore || fn === OPS.endGroup || fn === OPS.paintFormXObjectEnd) {
      ctm = stack.pop() ?? ctm;
    } else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      const m = a?.[0];
      if (Array.isArray(m) && m.length >= 6) ctm = mul(ctm, m as Mat);
    } else if (fn === OPS.transform) {
      if (a && a.length >= 6) ctm = mul(ctm, a as Mat);
    } else if (fn === OPS.paintImageXObject) {
      add(a?.[0], ctm);
    } else if (fn === OPS.paintImageXObjectRepeat) {
      // Bentuk ringkas pdf.js untuk gambar yang sama berulang.
      const sx = a?.[1] as number, sy = a?.[2] as number;
      const pos = (a?.[3] ?? []) as ArrayLike<number>;
      for (let k = 0; k + 1 < pos.length; k += 2) add(a?.[0], mul(ctm, [sx, 0, 0, sy, pos[k], pos[k + 1]]));
    }
  }
  return out;
}

/** `b` melanjutkan `a` ke kanan pada baris yang sama. */
function follows(a: GlyphBox, b: GlyphBox): boolean {
  const tinggi = Math.max(a.h, b.h);
  if (b.x <= a.x) return false;
  if (b.x - (a.x + a.w) > tinggi * 1.5) return false;
  return b.y < a.y + a.h + tinggi * 0.5 && a.y < b.y + b.h + tinggi * 0.5;
}

/** Pola pengulangan: tiap unsur diganti indeks kemunculan pertamanya. */
function pattern(ids: readonly string[]): string {
  return ids.map((id) => ids.indexOf(id)).join(",");
}

const POLA_PENERIMA = pattern([..."Penerima"]);
const POLA_PENGIRIM = pattern([..."Pengirim"]);

export interface MaskRun {
  /** Empat (atau tiga) gambar digit yang tidak termasker. */
  digits: GlyphBox[];
  /** Kotak seluruh masker: bintang + digit. */
  box: Box;
  /** Milik siapa nomor ini — dibaca dari kata di awal barisnya. */
  role: "recipient" | "sender";
}

/** Kotak terkecil yang memuat semua glyph. */
export function unionBox(gs: readonly GlyphBox[]): Box {
  const x0 = Math.min(...gs.map((g) => g.x));
  const y0 = Math.min(...gs.map((g) => g.y));
  const x1 = Math.max(...gs.map((g) => g.x + g.w));
  const y1 = Math.max(...gs.map((g) => g.y + g.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Rentang indeks [awal, akhir] glyph yang bertumpuk lurus ke bawah. */
function columnRanges(glyphs: readonly GlyphBox[]): [number, number][] {
  const out: [number, number][] = [];
  let i = 0;
  while (i < glyphs.length) {
    let j = i;
    while (
      j + 1 < glyphs.length &&
      Math.abs(glyphs[j + 1].x - glyphs[j].x) < 1.5 &&
      glyphs[j + 1].y >= glyphs[j].y + glyphs[j].h * 0.5 &&
      glyphs[j + 1].y - (glyphs[j].y + glyphs[j].h) < 6
    ) j++;
    if (j - i + 1 >= 6) out.push([i, j]);
    i = j + 1;
  }
  return out;
}

/**
 * Teks tegak di tepi label (nomor resi yang dicetak menyamping): gambar yang
 * bertumpuk lurus ke bawah. OCR membacanya sebagai baris sampah yang menyusup
 * ke tengah alamat — dan angka di dalamnya pernah terpilih sebagai kode pos.
 */
export function findSideColumns(glyphs: readonly GlyphBox[]): Box[] {
  return columnRanges(glyphs).map(([i, j]) => unionBox(glyphs.slice(i, j + 1)));
}

/**
 * Masker nomor HP: ≥5 gambar IDENTIK berjajar (bintang), langsung diikuti
 * 3–4 gambar yang lebih tinggi (digit), lalu barisnya berakhir.
 *
 * Hanya masker yang barisnya diawali "Penerima"/"Pengirim" yang dikembalikan —
 * dikenali dari pola pengulangan hurufnya (P-e-n-E-r-i-m-a: huruf ke-2 dan
 * ke-4 sama; P-e-n-g-I-r-I-m: huruf ke-5 dan ke-7 sama). Deret lain yang
 * kebetulan mirip (garis putus, hiasan) tidak punya awalan itu dan dibuang.
 */
export function findMasks(glyphs: readonly GlyphBox[]): MaskRun[] {
  const out: MaskRun[] = [];
  // Teks tegak di tepi label melintasi baris "Penerima" — kalau ikut dihitung,
  // glyph-nya menyelip di depan kata itu dan polanya tidak lagi dikenali.
  const tepi = new Set<GlyphBox>();
  for (const [a, b] of columnRanges(glyphs)) for (let t = a; t <= b; t++) tepi.add(glyphs[t]);
  let i = 0;
  while (i < glyphs.length) {
    let j = i;
    while (j + 1 < glyphs.length && glyphs[j + 1].id === glyphs[i].id && follows(glyphs[j], glyphs[j + 1])) j++;
    const bintang = j - i + 1;
    if (bintang < 5) {
      i = j + 1;
      continue;
    }
    let k = j;
    while (k + 1 < glyphs.length && glyphs[k + 1].id !== glyphs[i].id && follows(glyphs[k], glyphs[k + 1]) && k - j < 5) k++;
    const digits = glyphs.slice(j + 1, k + 1);
    const lanjut = k + 1;
    i = lanjut;
    if (digits.length < 3 || digits.length > 4) continue;
    // Bintang kecil dan menggantung; digit setinggi baris.
    if (!digits.every((d) => d.h > glyphs[j].h * 1.2)) continue;

    const all = glyphs.slice(lanjut - digits.length - bintang, lanjut);
    const box = unionBox(all);
    const pita = unionBox(digits);
    const kiri = glyphs
      .filter((g) => !tepi.has(g) && g.x + g.w <= box.x && g.y + g.h / 2 > pita.y - pita.h * 0.4 && g.y + g.h / 2 < pita.y + pita.h * 1.4)
      .sort((a, b) => a.x - b.x)
      .slice(0, 8)
      .map((g) => g.id);
    if (kiri.length < 8) continue;
    const pola = pattern(kiri);
    const role = pola === POLA_PENERIMA ? "recipient" : pola === POLA_PENGIRIM ? "sender" : null;
    if (role) out.push({ digits, box, role });
  }
  return out;
}

/**
 * Deret gambar yang mengeja nomor resi: panjangnya sama dan pola pengulangan
 * karakternya sama dengan nomor dari barcode ("JD0604759811" — angka 0 muncul
 * di posisi 3 dan 5, angka 1 di dua posisi terakhir). Dua belas karakter
 * dengan pola seperti itu tidak cocok secara kebetulan. Yang dikembalikan
 * deret TERBESAR (di bawah barcode utama), bentuknya paling tajam.
 */
export function findAwbRun(glyphs: readonly GlyphBox[], awb: string): GlyphBox[] | null {
  const n = awb.length;
  if (n < 8) return null;
  const target = pattern([...awb]);
  let best: GlyphBox[] | null = null;
  let i = 0;
  while (i < glyphs.length) {
    let j = i;
    while (j + 1 < glyphs.length && follows(glyphs[j], glyphs[j + 1])) j++;
    if (j - i + 1 === n) {
      const run = glyphs.slice(i, j + 1);
      if (pattern(run.map((g) => g.id)) === target) {
        const tinggi = Math.max(...run.map((g) => g.h));
        if (!best || tinggi > Math.max(...best.map((g) => g.h))) best = run;
      }
    }
    i = j + 1;
  }
  return best;
}

/* ───────────────────────── bentuk digit ───────────────────────── */

const GW = 8;
const GH = 12;

/** Bentuk satu glyph yang sudah dinormalkan: kisi kegelapan + perbandingan sisi. */
export interface Shape {
  v: Float32Array;
  ar: number;
}

/** Ambil potongan piksel RGBA dari kanvas halaman (koordinat piksel kanvas). */
export type PixelSource = (x: number, y: number, w: number, h: number) => {
  data: ArrayLike<number>;
  width: number;
  height: number;
};

/**
 * Bentuk glyph dari piksel kanvas: dipangkas ke tintanya, lalu diperas ke
 * kisi 8×12. Ukuran aslinya hilang — itu tujuannya: digit "3" pada masker
 * (huruf kecil) dan "3" pada nomor resi (huruf besar) jadi sebanding.
 */
export function glyphShape(sample: PixelSource, g: GlyphBox, scale: number): Shape | null {
  const px = Math.max(0, Math.floor(g.x * scale) - 1);
  const py = Math.max(0, Math.floor(g.y * scale) - 1);
  const pw = Math.ceil(g.w * scale) + 3;
  const ph = Math.ceil(g.h * scale) + 3;
  const img = sample(px, py, pw, ph);
  const W = img.width, H = img.height, d = img.data;
  if (W < 3 || H < 3) return null;
  const dark = (x: number, y: number) => {
    const i = (y * W + x) * 4;
    // Piksel transparan = kertas kosong.
    const alpha = d[i + 3] / 255;
    return (255 - (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114)) * alpha;
  };
  let x0 = 0, y0 = 0, x1 = W, y1 = H;
  const rowInk = (y: number) => { for (let x = 0; x < W; x++) if (dark(x, y) > 96) return true; return false; };
  const colInk = (x: number) => { for (let y = y0; y < y1; y++) if (dark(x, y) > 96) return true; return false; };
  while (y0 < y1 - 1 && !rowInk(y0)) y0++;
  while (y1 - 1 > y0 && !rowInk(y1 - 1)) y1--;
  while (x0 < x1 - 1 && !colInk(x0)) x0++;
  while (x1 - 1 > x0 && !colInk(x1 - 1)) x1--;
  const w = x1 - x0, h = y1 - y0;
  if (w < 2 || h < 4) return null;

  const v = new Float32Array(GW * GH);
  for (let gy = 0; gy < GH; gy++) {
    const sy0 = y0 + (gy * h) / GH, sy1 = y0 + ((gy + 1) * h) / GH;
    for (let gx = 0; gx < GW; gx++) {
      const sx0 = x0 + (gx * w) / GW, sx1 = x0 + ((gx + 1) * w) / GW;
      let s = 0, n = 0;
      const yEnd = Math.max(Math.floor(sy0) + 1, Math.ceil(sy1));
      const xEnd = Math.max(Math.floor(sx0) + 1, Math.ceil(sx1));
      for (let y = Math.floor(sy0); y < yEnd; y++) {
        for (let x = Math.floor(sx0); x < xEnd; x++) {
          s += dark(Math.min(x, W - 1), Math.min(y, H - 1));
          n++;
        }
      }
      v[gy * GW + gx] = s / n / 255;
    }
  }
  return { v, ar: w / h };
}

function distance(a: Shape, b: Shape): number {
  let s = 0;
  for (let i = 0; i < a.v.length; i++) s += Math.abs(a.v[i] - b.v[i]);
  return s / a.v.length + 0.5 * Math.abs(a.ar - b.ar);
}

/**
 * Bentuk baku digit 0–9 (Arial tebal, huruf bawaan label J&T di Windows),
 * dirata-rata dari 690 digit nomor resi pada 69 label asli. Dipakai hanya
 * untuk digit yang BELUM punya contoh dari berkas yang sedang dibaca — satu
 * label saja jarang memuat kesepuluh digit di nomor resinya.
 * Tiap karakter = kegelapan satu sel kisi 8×12 (0–f); empat angka di belakang
 * = perbandingan sisi ×1000.
 */
const BAWAAN: Record<string, string> = {
  "0": "03bffb302cfedfc28fc33cf9bf7007fbff5005feff5005feff5005feff5005febf8007fb9fd55cf83bffefb2029dea20|622",
  "1": "00006dfe0026dffe26cffffeeffebffedb737ffe21007ffe00007ffe00007ffe00007ffe00007ffe00007ffe00007eed|438",
  "2": "03aefd713cfedfe89fd52afe596005ff000008fc00005ef70005ef80006de92005ef80003dfc55559fffffffceeeeeed|647",
  "3": "04cfeb304dfedfc29ec34df834401bf90003bfb20009ff7100046ce8000006fe8a5005ffcfc54bfc4dffefc403beea20|621",
  "4": "00009e700004ef70001bff70007fdf7002dc9f7008e68f707e808f70efa9cfc8effffffe8999cfc800008f7000008f70|738",
  "5": "08eeeee80bfffff91cf955534ee411006ffccb609fffffe57c911afc011005fe682005febfa34cfb5efdefd405cfeb40|666",
  "6": "029dfc601afeefe57fc33bd7bf600220de8beb40efefffd5efb44bfcef5005ffbf6005ff8fd54bfc19ffffd4017dda40|631",
  "7": "deeeeeeefffffffe55557ee800009f910003ee200008f900004ec200009f900001df500002ff200004fe100006fd0000|657",
  "8": "05cffc505efccfe6afb11bfbbf9009fb4df99fd419ffff917ed66de8cf8006feef5005ffcfb22afc5dfddfd504addb40|628",
  "9": "05cfe9205efeefa2bfa33cf8ef5006fbef6006ffbfc55cff4cfffdef039b97ee143006fb8ec45ce74dffff9105bec810|629",
};

function decodeBawaan(s: string): Shape {
  const [sel, ar] = s.split("|");
  const v = new Float32Array(GW * GH);
  for (let i = 0; i < v.length; i++) v[i] = parseInt(sel[i], 16) / 15;
  return { v, ar: +ar / 1000 };
}

/**
 * Jarak terjauh yang masih dianggap "digit yang sama", dan selisih minimum
 * terhadap tebakan kedua. Diukur pada 276 digit masker dari 69 label asli:
 * digit yang benar tidak pernah lebih jauh dari 0,066, digit yang salah tidak
 * pernah lebih dekat dari 0,139, dan selisih terkecilnya 0,076 — kedua ambang
 * duduk di tengah celah itu.
 */
const MAX_DISTANCE = 0.1;
const MIN_MARGIN = 0.04;

export interface DigitModel {
  /** Tambah contoh berlabel pasti (digit nomor resi, nilainya dari barcode). */
  learn(digit: string, shape: Shape): void;
  /** Baca sederet glyph digit. `null` = ada yang meragukan; jangan dipakai. */
  read(shapes: readonly (Shape | null)[]): { text: string; margin: number } | null;
}

export function createDigitModel(): DigitModel {
  const sum = new Map<string, { v: Float32Array; ar: number; n: number }>();
  const bawaan = new Map(Object.entries(BAWAAN).map(([k, s]) => [k, decodeBawaan(s)]));

  const template = (digit: string): Shape | null => {
    const t = sum.get(digit);
    if (!t) return bawaan.get(digit) ?? null;
    const v = new Float32Array(t.v.length);
    for (let i = 0; i < v.length; i++) v[i] = t.v[i] / t.n;
    return { v, ar: t.ar / t.n };
  };

  return {
    learn(digit, shape) {
      if (!/^\d$/.test(digit)) return;
      let t = sum.get(digit);
      if (!t) sum.set(digit, (t = { v: new Float32Array(GW * GH), ar: 0, n: 0 }));
      for (let i = 0; i < t.v.length; i++) t.v[i] += shape.v[i];
      t.ar += shape.ar;
      t.n++;
    },
    read(shapes) {
      const tpl: [string, Shape][] = [];
      for (let d = 0; d <= 9; d++) {
        const t = template(String(d));
        if (t) tpl.push([String(d), t]);
      }
      if (tpl.length < 10) return null;
      let text = "";
      let margin = Infinity;
      for (const s of shapes) {
        if (!s) return null;
        let best = "", d1 = Infinity, d2 = Infinity;
        for (const [digit, t] of tpl) {
          const d = distance(s, t);
          if (d < d1) { d2 = d1; d1 = d; best = digit; }
          else if (d < d2) d2 = d;
        }
        if (d1 > MAX_DISTANCE || d2 - d1 < MIN_MARGIN) return null;
        text += best;
        margin = Math.min(margin, d2 - d1);
      }
      return { text, margin };
    },
  };
}

/** Masker satu halaman yang bentuk digitnya sudah diambil, menunggu dibaca. */
export interface PendingMask {
  role: MaskRun["role"];
  /** Pola pengulangan digitnya ("3878" → "0,1,2,1") — tidak bergantung huruf. */
  pattern: string;
  shapes: (Shape | null)[];
}

export function pendingMask(mask: MaskRun, sample: PixelSource, scale: number): PendingMask {
  return {
    role: mask.role,
    pattern: pattern(mask.digits.map((g) => g.id)),
    shapes: mask.digits.map((g) => glyphShape(sample, g, scale)),
  };
}

/**
 * Empat digit HP penerima untuk satu halaman — atau `null` kalau ada keraguan
 * sekecil apa pun.
 *
 * Label mencetak nomor itu dua kali (blok utama dan lembar pengirim di bawah),
 * dengan ukuran huruf berbeda. Keduanya harus punya pola pengulangan digit
 * yang sama, dan setiap salinan yang terbaca yakin harus menghasilkan angka
 * yang sama. Satu pertentangan = tidak dipakai: nomor yang salah membuang
 * order yang benar, sedangkan nomor kosong hanya membuat kartunya dicocokkan
 * lewat nama + kode pos.
 */
export function resolveRecipientPhone(model: DigitModel, masks: readonly PendingMask[]): string | null {
  const milik = masks.filter((m) => m.role === "recipient");
  if (!milik.length) return null;
  if (new Set(milik.map((m) => m.pattern)).size > 1) return null;
  let best: { text: string; margin: number } | null = null;
  for (const m of milik) {
    const r = model.read(m.shapes);
    if (!r) continue;
    if (best && best.text !== r.text) return null;
    if (!best || r.margin > best.margin) best = r;
  }
  return best ? best.text : null;
}

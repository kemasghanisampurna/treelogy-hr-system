/**
 * Pencocok order Shopify — menghubungkan tiap label resi ke satu order dan
 * mengembalikan data kontak penerima yang BERSIH (nama, HP, alamat) plus nomor
 * ordernya. Dirancang untuk bekerja dari hasil OCR lokal yang berisik, tanpa LLM.
 *
 * Strategi — angka dulu, fuzzy, berbasis kumpulan (pool):
 *   1. Ambil POOL order di sekitar tanggal kirim (satu query terpaginasi).
 *   2. Cocokkan tiap label ke pool lewat tiga sinyal INDEPENDEN:
 *        • 4 digit HP — label menyamarkan nomor jadi "****1234"; empat digit itu
 *          harus sama dengan ekor nomor order (toleransi 1 salah baca).
 *        • kodepos    — 5 digit dari alamat label vs zip order (toleransi 1).
 *        • irisan nama — token nama yang sama (tahan terhadap sampah OCR).
 *   3. Sebuah kecocokan baru "certain" kalau DUA sinyal independen setuju —
 *      jadi tebakan satu-sinyal tidak pernah lolos diam-diam.
 *
 * Ini mengalahkan pencarian-nama karena OCR membaca angka jauh lebih andal
 * daripada area nama yang tercetak kecil, dan nama/HP final justru datang dari
 * Shopify sendiri.
 */

import type { AltOrder } from "./label-core";
import { poolAnchorDate } from "./label-core";
import { withCountryCode } from "../qontak/phone";

export interface MatchResult {
  phone: string | null;
  name: string | null;
  address: string | null;
  city: string | null;
  zip: string | null;
  orderName: string | null;
  /** ID numerik order Shopify (`legacyResourceId`) — kunci eksak saat fulfill. */
  legacyId: string | null;
  confidence: "certain" | "high" | "low";
  reasons: string[];
  flag: string | null;
  candidateCount: number;
  /**
   * Order LAIN milik pembeli yang sama yang juga lolos semua penjaga keras —
   * urut dari yang paling mirip. Dipakai saat dua label tercocok ke satu
   * order: pembeli yang memesan dua kali dalam waktu dekat menghasilkan dua
   * label dengan nama/HP/alamat identik, dan label keduanya harus punya jalan
   * ke order keduanya, bukan dibuang.
   */
  alternates: AltOrder[];
  /** Halaman-halaman (termasuk ini) yang labelnya milik pembeli yang sama dan
   *  ordernya dibagi otomatis — supaya kartu bisa menyebut pembagiannya dan
   *  pemakai bisa menukar. Kosong = bukan bagian kelompok. */
  twinPages: number[];
}

export interface MatchInput {
  page: number;
  name: string;
  zip: string;
  phoneLast4: string;
  /** ISO date; kosong = pakai hari ini. */
  shipDate: string;
  /** Isi "KOTA TUJUAN" di label — bukti geografis, dibandingkan ke order. */
  destCity?: string;
  /** Tanggal DIBUAT yang PASTI (label menulisnya demikian). Kosong = penjaga
   *  jendela 3 hari tidak berlaku — lebih baik longgar daripada salah. */
  labelDate?: string;
}

interface PoolOrder {
  orderName: string;
  legacyId: string;
  createdAt: string;
  shipName: string;
  address: string;
  city: string;
  zip: string;
  phone: string;
  /** Order ini sudah pernah di-fulfill di Shopify. */
  fulfilled: boolean;
  /** Kota + provinsi tujuan order, untuk diadu dengan KOTA TUJUAN label. */
  place: string;
}

const API_VERSION = "2026-07";
/** Jendela pencarian order relatif tanggal kirim di label (hari). */
const WINDOW_BEFORE_DAYS = 30;
const WINDOW_AFTER_DAYS = 10;
/**
 * Jendela dipecah jadi beberapa potongan yang diambil BERSAMAAN.
 *
 * Paginasi Shopify berbasis kursor: halaman ke-2 baru bisa diminta setelah
 * halaman ke-1 tiba. Satu jendela 40 hari di toko ini berisi ±1.800 order —
 * kalau ditarik berurutan, itu 18 kali bolak-balik yang saling menunggu.
 * Dengan memecah jendelanya menurut tanggal, tiap potongan punya rantai
 * kursornya sendiri dan semuanya berjalan serentak: kedalaman menunggu turun
 * jadi ±3 permintaan, sementara cakupannya justru naik.
 */
const POOL_SHARDS = 8;
/**
 * Maksimum halaman × 100 order per potongan — REM DARURAT, bukan ukuran normal.
 *
 * Dulu 3 (= 300 order). Begitu order melonjak (442 order dalam 10–11 Nov),
 * tiap potongan terpotong diam-diam: kursor berjalan dari yang TERBARU, jadi
 * order pagi hari yang hilang. Resi 10/11 tidak menemukan ordernya dan 80 dari
 * 124 halaman jatuh ke "Manual / WA"; tanpa batas, 120 tercocok. Batas ini
 * cukup untuk ±1.500 order per potongan (±300/hari) sambil tetap menjaga
 * permintaan yang macet tidak berputar selamanya.
 */
const MAX_PAGES_PER_SHARD = 15;

const digits = (s: string | null) => (s || "").replace(/\D/g, "");
/**
 * Gelar/sapaan di label bukan bagian dari nama. "IBU SYLVI" menyisakan satu
 * token nyata (sylvi) — dan token tunggal itulah yang dulu cukup untuk
 * memenangkan order milik orang lain yang nama depannya kebetulan sama.
 */
const TITLES = new Set(["ibu", "bu", "bapak", "bpk", "pak", "mr", "mrs", "ms", "sdr", "sdri", "kak", "mba", "mbak", "mas", "tuan", "nyonya", "tn"]);

const nameTokens = (s: string) =>
  new Set(
    (s || "")
      .toLowerCase()
      .replace(/[^a-z ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !TITLES.has(w)),
  );

function lev(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return d[m][n];
}

/**
 * Apakah nomor order berakhir dengan 4 digit dari label (persis, atau 1 salah
 * baca)? Yang dibandingkan hanya EKOR nomor — bukan sembarang jendela 4 digit di
 * tengah — supaya kecocokan kebetulan (label "3555" vs "…3155 88" milik orang
 * lain) tidak terlihat seperti kecocokan telepon.
 */
/** Token tempat: huruf saja, ≥3 huruf, tanpa kata perekat administratif. */
const PLACE_STOP = new Set(["kota", "kab", "kabupaten", "kec", "kecamatan", "kel", "kelurahan", "desa", "jalan", "jl", "udik", "indonesia", "id", "raya", "barat", "timur", "utara", "selatan", "tengah", "pusat"]);

/**
 * Nama tempat ditulis sesuka pembeli. Sinonim ini menyamakan yang paling
 * sering ditemui, dan sisanya ditolong perbandingan fuzzy — alamat memang
 * tidak perlu sama persis, cukup mirip.
 */
const PLACE_SYN: Record<string, string> = {
  jogja: "yogyakarta", jogjakarta: "yogyakarta", yogya: "yogyakarta", diy: "yogyakarta",
  tangsel: "tangerangselatan", tangerangselatan: "tangerangselatan",
  jakut: "jakarta", jaksel: "jakarta", jakbar: "jakarta", jaktim: "jakarta", jakpus: "jakarta", dki: "jakarta",
  bekasi: "bekasi", depok: "depok", tangerang: "tangerang",
  denpasar: "bali", badung: "bali", gianyar: "bali", kuta: "bali",
  sby: "surabaya", bdg: "bandung", smg: "semarang", mdn: "medan", mks: "makassar",
};
const canonPlace = (w: string) => PLACE_SYN[w] ?? w;

function placeTokens(s: string): Set<string> {
  return new Set(
    (s || "")
      .toLowerCase()
      .replace(/[^a-z\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !PLACE_STOP.has(w))
      .map(canonPlace),
  );
}

/** Dua kumpulan tempat dianggap sepakat kalau ada token yang sama ATAU mirip
 *  (selisih satu huruf) — "Slemam" tetap bertemu "Sleman". */
function placeAgrees(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) for (const y of b) {
    if (x === y) return true;
    if (Math.abs(x.length - y.length) <= 1 && Math.max(x.length, y.length) >= 5 && lev(x, y) <= 1) return true;
  }
  return false;
}

/**
 * NAMA PENERIMA — satu-satunya bukti yang harus benar-benar sama.
 *
 * Diukur pada 166 label sungguhan: 164 sudah identik, dan satu-satunya yang
 * berbeda adalah label lengkap "NURHIDAYATI ENDAH PUSPITA SARI" lawan order
 * yang disingkat "NURHIDAYATI ENDAH" — sah. Maka aturannya: seluruh token
 * nama yang LEBIH PENDEK harus ada di yang lebih panjang, dan yang lebih
 * pendek wajib punya ≥2 token kecuali keduanya identik. Syarat terakhir itu
 * yang menutup "IBU SYLVI" (satu token) agar tidak pernah lagi mengambil alih
 * "Sylvi Karyono" milik orang lain.
 */
function nameAgrees(aRaw: string, bRaw: string): boolean {
  const a = [...nameTokens(aRaw)], b = [...nameTokens(bRaw)];
  if (!a.length || !b.length) return false;
  const [pendek, panjang] = a.length <= b.length ? [a, b] : [b, a];
  const cocok = (t: string) =>
    panjang.some((u) => u === t || (Math.max(t.length, u.length) >= 5 && Math.abs(t.length - u.length) <= 1 && lev(t, u) <= 1));
  if (!pendek.every(cocok)) return false;
  return pendek.length >= 2 || pendek.length === panjang.length;
}

/** Jarak edit yang menghitung dua huruf bertukar tempat sebagai SATU salah
 *  ketik ("BACTHIAR" ↔ "Bachtiar") — bentuk keliru yang paling sering dibuat
 *  orang saat menyalin nama ke formulir kurir. */
function levTukar(a: string, b: string): number {
  const m = a.length, n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const beda = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + beda);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[m][n];
}

/**
 * NAMA YANG MIRIP — hanya berlaku bila 4 digit HP sudah sama persis.
 *
 * Penjaga nama di atas sengaja ketat karena nama sering jadi satu-satunya
 * bukti. Tetapi begitu empat digit HP di label SAMA PERSIS dengan HP order,
 * sudah ada bukti kedua yang independen, dan ejaan nama tidak lagi perlu
 * sempurna. Pada batch 22 Nov 2026, enam order yang HP dan kode posnya cocok
 * persis tetap ditolak hanya karena ejaan: "DEW SARTIKA" (OCR menelan satu
 * huruf) lawan "Dewi Sartika", "BACTHIAR" lawan "Bachtiar", "ALKAITRI" lawan
 * "Alkatiri", "RIFKI RIFKI" lawan "Rifkii Rifki", "ANGGRAINI J." lawan
 * "Anggraini J. Parengkuan", "WANT WANTI" lawan "Wanti Wanti".
 *
 * Aturannya: SETIAP kata dari nama yang lebih pendek harus punya pasangan di
 * nama yang lebih panjang — sama, salah satunya awalan dari yang lain, atau
 * beda satu salah ketik (termasuk dua huruf bertukar). Nama yang sama sekali
 * berbeda tetap ditolak walau HP-nya cocok.
 */
function nameLooseAgrees(aRaw: string, bRaw: string): boolean {
  const a = [...nameTokens(aRaw)], b = [...nameTokens(bRaw)];
  if (!a.length || !b.length) return false;
  const [pendek, panjang] = a.length <= b.length ? [a, b] : [b, a];
  return pendek.every((t) =>
    panjang.some(
      (u) =>
        u === t ||
        u.startsWith(t) ||
        t.startsWith(u) ||
        (Math.max(t.length, u.length) >= 4 && Math.abs(t.length - u.length) <= 1 && levTukar(t, u) <= 1),
    ),
  );
}

/**
 * Resi dicetak saat paket berangkat, jadi ordernya dibuat SEBELUM itu — dan
 * dalam hitungan hari, bukan minggu. Jendela ini yang menutup pintu bagi order
 * lama pembeli yang sama.
 */
const MATCH_BEFORE_DAYS = 3;
const MATCH_AFTER_DAYS = 1;
function withinWindow(orderIso: string, shipIso: string): boolean {
  // HANYA ISO ketat yang dipercaya. "08/09/2026" dibaca JavaScript sebagai
  // 9 AGUSTUS (format Amerika), bukan 8 September — dan penjaga yang memakai
  // tanggal salah akan membuang semua kandidat yang benar. Kalau bentuknya
  // bukan ISO, penjaga ini memilih diam daripada salah menghakimi.
  if (!/^\d{4}-\d{2}-\d{2}/.test(shipIso)) return true;
  const o = +new Date(orderIso), b = +new Date(shipIso);
  if (!Number.isFinite(o) || !Number.isFinite(b)) return true;
  const d = (b - o) / 86400000;
  return d >= -MATCH_AFTER_DAYS && d <= MATCH_BEFORE_DAYS + 1;
}

function phoneTail(phone: string, last4: string): "exact" | "fuzzy" | null {
  if (!phone || last4.length < 3) return null;
  const p = digits(phone);
  if (p.length < last4.length) return null;
  if (p.endsWith(last4)) return "exact";
  if (lev(p.slice(-last4.length), last4) <= 1) return "fuzzy";
  return null;
}

const POOL_QUERY = `query Pool($q: String!, $c: String) {
  orders(first: 100, after: $c, query: $q, sortKey: CREATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    edges { node { name legacyResourceId createdAt displayFulfillmentStatus shippingAddress { name address1 city province zip phone countryCodeV2 } } }
  }
}`;

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Satu potongan jendela tanggal, ditarik sampai habis atau sampai batas halaman. */
async function fetchShard(
  store: string,
  token: string,
  from: string,
  to: string,
): Promise<PoolOrder[]> {
  const q = `created_at:>=${from} created_at:<=${to}`;
  const out: PoolOrder[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    // Satu halaman bisa ditolak dengan THROTTLED kalau kuota kalkulasi Shopify
    // sedang habis. Itu keadaan sementara, bukan kegagalan — tunggu sebentar
    // lalu ulangi halaman yang sama, jangan buang yang sudah terkumpul.
    let json: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res: Response = await fetch(`https://${store}/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({ query: POOL_QUERY, variables: { q, c: cursor } }),
        // Tanpa batas waktu, satu panggilan yang menggantung menahan seluruh
        // pencocokan — dan halamannya berputar tanpa akhir. Bentuk cacat yang
        // sama dengan yang menjatuhkan aplikasi 27 Agustus.
        signal: AbortSignal.timeout(25_000),
      });
      json = await res.json().catch(() => null);
      const throttled =
        res.status === 429 ||
        (json?.errors ?? []).some((e: any) => e?.extensions?.code === "THROTTLED");
      if (!throttled) break;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    if (!json || json.errors) {
      // Bedakan "tokennya tidak berizin" dari "Shopify sedang bermasalah".
      // Keduanya menghasilkan nol kecocokan, tapi hanya satu yang bisa
      // diperbaiki — dan tanpa dibedakan, layarnya terlanjur menyimpulkan
      // "order tidak ada di Shopify" padahal kita tidak pernah boleh melihat.
      const ditolak = (json?.errors ?? []).some(
        (e: any) => e?.extensions?.code === "ACCESS_DENIED" || /access denied/i.test(e?.message ?? ""),
      );
      throw new Error(ditolak ? "shopify_forbidden" : "shopify_error");
    }

    const conn = json.data?.orders;
    for (const e of conn?.edges ?? []) {
      const a = e.node.shippingAddress ?? {};
      out.push({
        orderName: e.node.name,
        legacyId: String(e.node.legacyResourceId ?? ""),
        createdAt: e.node.createdAt,
        fulfilled: e.node.displayFulfillmentStatus === "FULFILLED",
        place: [a?.city, a?.province].filter(Boolean).join(" "),
        shipName: a.name ?? "",
        address: [a.address1, a.city, a.province, a.zip].filter(Boolean).join(", "),
        city: a.city ?? "",
        zip: digits(a.zip ?? ""),
        // Nomor lokal pembeli luar negeri ("8627 1943") dilengkapi kode
        // negara alamatnya di sini, sekali, supaya tampilan, ekspor, dan blast
        // WhatsApp semuanya memakai nomor yang benar.
        phone: withCountryCode(a.phone, a.countryCodeV2),
      });
    }
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    pages++;
  } while (cursor && pages < MAX_PAGES_PER_SHARD);
  // Terpotong = ada order yang tidak pernah diperiksa; labelnya akan tampak
  // "tidak ada order" padahal ada. Tinggalkan jejak di log server.
  if (cursor) console.warn(`[receipt] pool ${from}..${to} terpotong di ${out.length} order`);
  return out;
}

const DAY = 86400000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function buildPool(store: string, token: string, shipDate: string): Promise<PoolOrder[]> {
  const base = +new Date(shipDate);
  const start = base - WINDOW_BEFORE_DAYS * DAY;
  const end = base + WINDOW_AFTER_DAYS * DAY;
  const span = Math.max(1, Math.ceil((end - start) / DAY));
  const perShard = Math.ceil(span / POOL_SHARDS);

  const ranges: [string, string][] = [];
  for (let d = 0; d < span; d += perShard) {
    const from = start + d * DAY;
    const to = Math.min(end, start + (d + perShard - 1) * DAY);
    ranges.push([iso(from), iso(to)]);
  }

  const shards = await Promise.all(ranges.map(([from, to]) => fetchShard(store, token, from, to)));
  // Potongan tanggal tidak tumpang tindih, tetapi satu order tetap bisa muncul
  // dua kali di batas hari (zona waktu) — disatukan menurut id ordernya.
  const seen = new Set<string>();
  const pool: PoolOrder[] = [];
  for (const shard of shards) {
    for (const o of shard) {
      const key = o.legacyId || o.orderName;
      if (seen.has(key)) continue;
      seen.add(key);
      pool.push(o);
    }
  }
  // TERBARU DULU. Shard dirakit dari potongan tanggal tertua, dan pemilih
  // kandidat memenangkan skor-seri untuk yang DULUAN diperiksa — kombinasi
  // yang membuat pembeli langganan tercocok ke order LAMA-nya: sembilan label
  // batch reg1 jatuh ke order Agustus yang sudah terkirim, gagal deterministik
  // di verifikasi, dan retry pun gagal identik. Urutan ini membalik nasib seri.
  pool.sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
  return pool;
}

/**
 * Simpanan pool di memori instance.
 *
 * Satu batch label biasanya diproses beberapa kali berturut-turut (unggah
 * susulan, ulang setelah perbaikan), dan semuanya memakai jendela tanggal yang
 * sama. Menyimpan hasilnya sebentar membuat pengambilan kedua dan seterusnya
 * tidak menyentuh jaringan sama sekali. Yang disimpan adalah PROMISE-nya, bukan
 * hasilnya: dua permintaan yang datang bersamaan ikut menunggu pengambilan yang
 * sama, bukan menembak Shopify dua kali.
 */
const POOL_TTL_MS = 3 * 60 * 1000;
const POOL_CACHE_MAX = 4;
const poolCache = new Map<string, { at: number; pool: Promise<PoolOrder[]> }>();

function fetchPool(store: string, token: string, shipDate: string): Promise<PoolOrder[]> {
  const key = `${store}|${shipDate}`;
  const hit = poolCache.get(key);
  if (hit && Date.now() - hit.at < POOL_TTL_MS) return hit.pool;

  const pool = buildPool(store, token, shipDate);
  // Pengambilan yang gagal tidak boleh ikut tersimpan — kalau tidak, satu
  // gangguan jaringan akan terus dijawab dari cache selama TTL berjalan.
  pool.catch(() => poolCache.delete(key));
  poolCache.set(key, { at: Date.now(), pool });

  for (const [k, v] of poolCache) {
    if (poolCache.size <= POOL_CACHE_MAX) break;
    if (k !== key) poolCache.delete(k);
    else void v;
  }
  return pool;
}

/** Siapkan pool lebih awal (dipanggil saat pembacaan label baru dimulai), agar
 *  ongkos jaringannya habis di belakang layar sebelum hasilnya dibutuhkan. */
export async function warmPool(shipDate: string): Promise<number> {
  const store = process.env.STORE_NAME;
  const token = process.env.ADMIN_API_KEY;
  if (!store || !token) return 0;
  try {
    return (await fetchPool(store, token, shipDate || new Date().toISOString().slice(0, 10))).length;
  } catch {
    return 0;
  }
}

function emptyResult(flag: string, candidateCount = 0): MatchResult {
  return {
    phone: null, name: null, address: null, city: null, zip: null,
    orderName: null, legacyId: null, confidence: "low", reasons: [], flag, candidateCount,
    alternates: [], twinPages: [],
  };
}

/** Bentuk publik satu kandidat — cukup untuk ditampilkan dan dipilih di kartu. */
function toAlt(o: PoolOrder, reasons: string[]): AltOrder {
  return {
    orderName: o.orderName, legacyId: o.legacyId, createdAt: o.createdAt, fulfilled: o.fulfilled,
    phone: o.phone || null, name: o.shipName || null, address: o.address || null, reasons,
  };
}

/** Berapa order lain yang disebutkan per label. Pembeli langganan jarang
 *  punya lebih dari dua-tiga order dalam jendela 3 hari. */
const MAX_ALTERNATES = 5;

interface Scored {
  o: PoolOrder;
  score: number;
  reasons: string[];
}

/**
 * Indeks terbalik atas pool.
 *
 * Tanpa ini, tiap label harus diadu dengan SETIAP order di pool: 150 label ×
 * 1.100 order = 165.000 pembandingan, masing-masing menghitung jarak edit —
 * beberapa detik CPU hanya untuk mencocokkan. Dengan indeks, tiap label hanya
 * mengambil order yang setidaknya berbagi satu kunci dengannya (ekor nomor HP,
 * kodepos, atau token nama), biasanya belasan saja.
 */
interface PoolIndex {
  pool: PoolOrder[];
  byPhone: Map<string, PoolOrder[]>;
  byZip: Map<string, PoolOrder[]>;
  byToken: Map<string, PoolOrder[]>;
}

function push(map: Map<string, PoolOrder[]>, key: string, o: PoolOrder) {
  const cur = map.get(key);
  if (cur) cur.push(o);
  else map.set(key, [o]);
}

/** Panjang ekor nomor yang mungkin terbaca di label (masker "****1234"). */
const TAIL_LENGTHS = [3, 4];
const phoneKey = (len: number, tail: string) => `${len}:${tail}`;

function buildIndex(pool: PoolOrder[]): PoolIndex {
  const byPhone = new Map<string, PoolOrder[]>();
  const byZip = new Map<string, PoolOrder[]>();
  const byToken = new Map<string, PoolOrder[]>();
  for (const o of pool) {
    const p = digits(o.phone);
    // Kuncinya EKOR nomor — persis yang dibandingkan phoneTail(). Label bisa
    // menampilkan 3 atau 4 digit, jadi keduanya diindeks; kalau hanya satu
    // panjang yang diindeks, label dengan panjang lain tidak akan pernah ketemu.
    for (const len of TAIL_LENGTHS) if (p.length >= len) push(byPhone, phoneKey(len, p.slice(-len)), o);
    if (o.zip) push(byZip, o.zip, o);
    for (const t of nameTokens(o.shipName)) push(byToken, t, o);
  }
  return { pool, byPhone, byZip, byToken };
}

/**
 * Semua deret digit yang berjarak edit ≤1 dari `s` pada panjang yang sama.
 *
 * Karena yang dibandingkan selalu potongan sepanjang `s`, jarak edit 1 pada
 * panjang yang sama berarti tepat satu digit berbeda — cukup 9 kemungkinan per
 * posisi. Membangkitkan kuncinya (puluhan) jauh lebih murah daripada menyapu
 * seluruh pool, dan hasilnya identik dengan perbandingan satu per satu.
 */
function digitNeighbors(s: string): string[] {
  const out = [s];
  for (let i = 0; i < s.length; i++) {
    for (let d = 0; d <= 9; d++) {
      const c = String(d);
      if (c === s[i]) continue;
      out.push(s.slice(0, i) + c + s.slice(i + 1));
    }
  }
  return out;
}

/** Kandidat = order yang berbagi minimal satu kunci dengan label ini. */
function candidatesFor(inp: MatchInput, idx: PoolIndex, inTokens: Set<string>): PoolOrder[] {
  const seen = new Set<PoolOrder>();
  const take = (list?: PoolOrder[]) => {
    if (list) for (const o of list) seen.add(o);
  };

  if (inp.phoneLast4.length >= 3) {
    const len = inp.phoneLast4.length;
    for (const k of digitNeighbors(inp.phoneLast4)) take(idx.byPhone.get(phoneKey(len, k)));
  }
  if (inp.zip) for (const k of digitNeighbors(inp.zip)) take(idx.byZip.get(k));
  for (const t of inTokens) take(idx.byToken.get(t));

  return [...seen];
}

/**
 * Semua kandidat yang lolos penjaga keras, berikut skornya, urut skor tertinggi
 * dulu. Urutan seri mengikuti urutan pool (terbaru dulu) — sama persis dengan
 * pemenang versi "pilih satu" sebelumnya, jadi kalibrasi 166 label tetap berlaku.
 */
function rankCandidates(inp: MatchInput, idx: PoolIndex): { ranked: Scored[]; ditolakGate: number } {
  const inTokens = nameTokens(inp.name);
  const ranked: Scored[] = [];

  const inPlace = placeTokens(inp.destCity ?? "");
  let ditolakGate = 0;

  for (const o of candidatesFor(inp, idx, inTokens)) {
    // ── EMPAT PENJAGA KERAS ──────────────────────────────────
    // Satu kecocokan keliru lebih mahal daripada satu kecocokan yang hilang:
    // yang hilang muncul sebagai "perlu dicek", yang keliru memasang resi
    // orang lain ke pesanan yang salah. Jadi penjaga di bawah MEMBUANG
    // kandidat, bukan sekadar mengurangi skornya.

    // 1. NAMA PENERIMA harus sama. Ini bukti yang paling tidak boleh meleset:
    //    alamat boleh ditulis semaunya, nama tidak. Satu kelonggaran: kalau
    //    EMPAT digit HP label sama persis dengan HP order, nama cukup mirip
    //    (lihat nameLooseAgrees) — dua bukti independen sudah saling menguatkan.
    let namaMirip = false;
    if (inp.name && o.shipName && !nameAgrees(inp.name, o.shipName)) {
      const hpPersis = inp.phoneLast4.length === 4 && digits(o.phone).endsWith(inp.phoneLast4);
      if (!hpPersis || !nameLooseAgrees(inp.name, o.shipName)) { ditolakGate++; continue; }
      namaMirip = true;
    }

    // 2. Empat digit yang TIDAK termasker harus sama PERSIS. Toleransi
    //    satu digit dulu meloloskan 5309 → 5399 (dua orang berbeda).
    if (inp.phoneLast4.length >= 3 && o.phone) {
      const p = digits(o.phone);
      if (p.length >= inp.phoneLast4.length && !p.endsWith(inp.phoneLast4)) { ditolakGate++; continue; }
    }

    // 3. Order harus dibuat sekitar tanggal resi DICETAK (3 hari ke belakang).
    //    Hanya berlaku kalau labelnya betul-betul menulis tanggal DIBUAT;
    //    format lain (J&T, JNE, foto) tidak punya kata itu, dan menghakimi
    //    dengan tanggal tebakan lebih berbahaya daripada tidak menghakimi.
    if (inp.labelDate && !withinWindow(o.createdAt, inp.labelDate)) { ditolakGate++; continue; }

    // 4. Kode pos — kunci geografis yang jujur karena bentuknya baku. Dua-duanya
    //    terbaca tapi berbeda jauh (bukan salah ketik satu digit) = wilayah lain.
    const zipCocok = Boolean(inp.zip && o.zip && (inp.zip === o.zip || lev(inp.zip, o.zip) <= 1));
    if (inp.zip && o.zip && !zipCocok) { ditolakGate++; continue; }

    // 5. Kota tujuan — HANYA menghakimi kalau kode pos tidak bisa memastikan
    //    geografinya. Nama kota diketik bebas oleh pembeli dan penulisannya
    //    berantakan: "Tangsel" untuk Tangerang Selatan, "Slemam" salah ketik,
    //    "Bali" diisi provinsi, sementara label mencetak kecamatan. Menolak
    //    berdasarkan itu membuang order yang HP dan kode posnya cocok persis —
    //    lima kali dalam satu batch waktu diuji. Jadi: kalau kode pos sudah
    //    setuju, kota tidak berhak membatalkan; kalau kode pos bungkam, kota
    //    jadi penjaga terakhir.
    if (!zipCocok && inPlace.size && o.place) {
      const oPlace = placeTokens(o.place);
      if (oPlace.size && !placeAgrees(inPlace, oPlace)) { ditolakGate++; continue; }
    }

    let score = 0;
    const reasons: string[] = [];

    const ph = phoneTail(o.phone, inp.phoneLast4);
    if (ph === "exact") {
      score += 4;
      reasons.push("HP-4 ✓");
    } else if (ph === "fuzzy") {
      score += 3;
      reasons.push("HP-4 ~");
    }

    if (inp.zip && o.zip) {
      if (o.zip === inp.zip) {
        score += 3;
        reasons.push("kodepos");
      } else if (lev(o.zip, inp.zip) <= 1) {
        score += 1.5;
        reasons.push("kodepos ~");
      }
    }

    if (inPlace.size && o.place) {
      const oPlace = placeTokens(o.place);
      const sama = [...inPlace].filter((t) => oPlace.has(t)).length || (placeAgrees(inPlace, oPlace) ? 1 : 0);
      if (sama) {
        score += sama >= 2 ? 2.5 : 1.5;
        reasons.push("kota" + (sama >= 2 ? "×" + sama : ""));
      }
    }

    const shared = [...inTokens].filter((t) => nameTokens(o.shipName).has(t)).length;
    if (shared >= 2) {
      score += 3;
      reasons.push("nama×" + shared);
    } else if (shared === 1) {
      score += 1.5;
      reasons.push("nama×1");
    } else if (namaMirip) {
      // Lolos lewat kemiripan ejaan (hanya mungkin bila HP-4 persis).
      score += 1.5;
      reasons.push("nama ~");
    }

    const days = Math.abs((+new Date(o.createdAt) - +new Date(inp.shipDate)) / 86400000);
    if (days <= 4) score += 1;

    // Label resi yang SEDANG dipindai adalah paket yang baru mau berangkat —
    // ordernya hampir pasti belum ter-fulfill. Bobot ini yang memisahkan dua
    // order pembeli langganan yang sinyal HP/kodepos/namanya identik persis:
    // tanpa ini keduanya seri, dan seri pernah dimenangkan order lama.
    if (!o.fulfilled) {
      score += 2;
      reasons.push("belum terkirim");
    }

    if (score > 0) ranked.push({ o, score, reasons });
  }

  // Stabil: seri tetap pada urutan masuk (pool terbaru dulu).
  ranked.sort((a, b) => b.score - a.score);
  return { ranked, ditolakGate };
}

/**
 * Susun hasil dari kandidat peringkat pertama. `ranked[0]` adalah pemenang;
 * sisanya jadi `alternates`. Dipanggil ulang saat pembagian order kembar
 * menggeser pemenang sebuah halaman ke kandidat berikutnya.
 */
function buildResult(inp: MatchInput, idx: PoolIndex, ranked: Scored[], ditolakGate: number): MatchResult {
  const pool = idx.pool;
  const inTokens = nameTokens(inp.name);
  const top = ranked[0];
  const best = top?.o ?? null;
  const bestScore = top?.score ?? -Infinity;
  const bestReasons = top?.reasons ?? [];

  if (!best || bestScore <= 0) {
    // Disebut apa adanya: "dibuang penjaga" berarti ADA order mirip tapi
    // bukti kerasnya bertentangan — itu keterangan yang berbeda dari
    // "memang tidak ada", dan orang yang membaca perlu tahu bedanya.
    return emptyResult(
      ditolakGate
        ? `tidak ada order yang lolos pemeriksaan ketat (${ditolakGate} kandidat mirip ditolak: nama/HP/tanggal/kodepos)`
        : "tidak ada order yang cocok",
      pool.length,
    );
  }

  const phoneExact = bestReasons.includes("HP-4 ✓");
  const phoneAny = bestReasons.some((r) => r.startsWith("HP-4"));
  const hasZip = bestReasons.some((r) => r.startsWith("kodepos"));
  const hasName = bestReasons.some((r) => r.startsWith("nama"));

  // Kalau label MENAMPILKAN 4 digit HP dan digit itu TIDAK cocok dengan order
  // ini, order tersebut hampir pasti milik orang lain (nama/area sama, nomor
  // beda) — jangan pernah sebut pasti, sekalipun nama + kodepos cocok.
  const phoneContradicts =
    inp.phoneLast4.length >= 3 && !!best.phone && !phoneTail(best.phone, inp.phoneLast4);

  let confidence: MatchResult["confidence"];
  let flag: string | null = null;

  if (phoneContradicts) {
    confidence = "low";
    flag = "4 digit HP berbeda dari order ini — cek ke label";
  } else if (hasName && phoneExact) {
    // Nama + 4 digit HP PERSIS. "Selisih satu digit" tidak lagi diterima di
    // sini — dua nomor berbeda satu digit adalah dua orang berbeda, dan
    // penjaga di atas sudah membuang kandidat semacam itu.
    confidence = "certain";
  } else if (phoneExact && hasZip) {
    // HP persis + kodepos persis: bukti angka sangat kuat meski nama kacau.
    confidence = "certain";
  } else if (hasName && hasZip) {
    // Nama + kodepos tanpa konfirmasi HP. Aman hanya kalau nama itu unik di area
    // tersebut — kalau tidak, dua tetangga bernama mirip bisa tertukar.
    const dupes = (inp.zip ? (idx.byZip.get(inp.zip) ?? []) : []).filter((o) => {
      return [...inTokens].some((t) => nameTokens(o.shipName).has(t));
    }).length;
    if (dupes <= 1) {
      confidence = "certain";
    } else {
      confidence = "low";
      flag = "ada beberapa order dengan nama + area yang sama — cek ke label";
    }
  } else {
    confidence = "low";
    flag = hasName || phoneAny || hasZip ? "cocok satu sinyal saja — cek ke label" : "kecocokan lemah — perlu diperiksa";
  }

  if (best.fulfilled && inp.labelDate && !withinWindow(best.createdAt, inp.labelDate)) {
    // Bendera ini hanya berarti kalau ordernya TUA. Sejak jendela 3 hari
    // dipasang, order yang sudah terkirim di dalam jendela hampir pasti hasil
    // run kita sendiri — menandainya cuma membuat 164 kartu yang sehat tampak
    // bermasalah, dan langkah fulfill sudah melaporkannya sebagai "sudah
    // terkirim sebelumnya".
    flag = flag
      ? `${flag} · order ini sudah pernah terkirim di Shopify`
      : "order ini sudah pernah terkirim di Shopify — kemungkinan label lama, cek dulu";
  }

  return {
    phone: best.phone || null,
    name: best.shipName || null,
    address: best.address || null,
    city: best.city || null,
    zip: best.zip || null,
    orderName: best.orderName,
    legacyId: best.legacyId || null,
    confidence,
    reasons: bestReasons,
    flag,
    candidateCount: pool.length,
    alternates: ranked.slice(1, 1 + MAX_ALTERNATES).map((c) => toAlt(c.o, c.reasons)),
    twinPages: [],
  };
}

/**
 * PEMBAGIAN ORDER KEMBAR.
 *
 * Pembeli yang memesan dua kali dalam waktu dekat mencetak dua label yang
 * sinyalnya identik (nama, HP, kodepos) — keduanya menang di order yang sama,
 * dan dulu salah satunya terpaksa dilewati. Padahal ordernya memang ada dua.
 *
 * Di sini, halaman-halaman yang berebut satu order dibagi: yang pertama tetap
 * di pemenangnya, yang berikutnya digeser ke order lain milik pembeli itu
 * yang (a) lolos semua penjaga keras, (b) BELUM terkirim, (c) belum diklaim
 * halaman lain, dan (d) hasilnya tetap "certain" — kalau tidak, halaman itu
 * dibiarkan kembar supaya manusia yang memutuskan seperti sebelumnya.
 *
 * Label mana untuk order mana tidak bisa dipastikan dari label saja (isinya
 * sama persis), jadi keduanya diberi `twinPages` dan daftar `alternates` agar
 * pemakai bisa menukar dari kartu bila terbalik. Salah tukar hanya menukar
 * nomor lacak dua paket yang sama-sama menuju pembeli itu — jauh lebih ringan
 * daripada satu order yang tidak pernah terkirim.
 */
function spreadTwins(
  inputs: MatchInput[],
  idx: PoolIndex,
  out: Map<number, MatchResult>,
  rankedBy: Map<number, { ranked: Scored[]; ditolakGate: number }>,
) {
  const byOrder = new Map<string, number[]>();
  for (const inp of inputs) {
    const m = out.get(inp.page);
    if (m?.confidence === "certain" && m.legacyId) byOrder.set(m.legacyId, [...(byOrder.get(m.legacyId) ?? []), inp.page]);
  }
  const claimed = new Set(byOrder.keys());
  const inputByPage = new Map(inputs.map((i) => [i.page, i]));

  for (const [, pages] of byOrder) {
    if (pages.length < 2) continue;
    const group = [...pages].sort((a, b) => a - b);
    const assigned = new Map<number, string>([[group[0], out.get(group[0])!.legacyId!]]);

    for (const page of group.slice(1)) {
      const entry = rankedBy.get(page);
      const inp = inputByPage.get(page);
      if (!entry || !inp) continue;
      const pilihan = entry.ranked.find(
        (c) => c.o.legacyId && !claimed.has(c.o.legacyId) && !c.o.fulfilled,
      );
      if (!pilihan) continue;
      const ulang = [pilihan, ...entry.ranked.filter((c) => c !== pilihan)];
      const hasil = buildResult(inp, idx, ulang, entry.ditolakGate);
      if (hasil.confidence !== "certain") continue;
      out.set(page, hasil);
      claimed.add(pilihan.o.legacyId);
      assigned.set(page, pilihan.o.legacyId);
    }

    if (assigned.size < 2) continue;
    const twinPages = [...assigned.keys()];
    for (const page of twinPages) out.set(page, { ...out.get(page)!, twinPages });
  }
}

export async function matchAll(rawInputs: MatchInput[]): Promise<Map<number, MatchResult>> {
  const store = process.env.STORE_NAME;
  const token = process.env.ADMIN_API_KEY;
  const out = new Map<number, MatchResult>();

  if (!store || !token) {
    for (const i of rawInputs) out.set(i.page, emptyResult("Shopify belum dikonfigurasi"));
    return out;
  }

  // Satu batch bisa memuat beberapa berkas dengan tanggal cetak berbeda; pool
  // dibangun di sekitar tanggal yang PALING SERING muncul, bukan yang kebetulan
  // terbaca pertama — dan tanggal yang jauh dari hari ini hanya dipercaya kalau
  // mayoritas halaman menulisnya (lihat poolAnchorDate: satu alamat berisi
  // "20/04/2023" pernah menggeser jendela pencarian 69 label sekaligus).
  const shipDate = poolAnchorDate(rawInputs.map((i) => i.shipDate));
  // Halaman tanpa tanggal ikut tanggal acuan batch, supaya bonus "order
  // berdekatan dengan tanggal kirim" tetap dihitung untuknya.
  const inputs = rawInputs.map((i) => (i.shipDate ? i : { ...i, shipDate }));
  let pool: PoolOrder[];
  try {
    pool = await fetchPool(store, token, shipDate);
  } catch {
    for (const i of inputs) out.set(i.page, emptyResult("gagal menghubungi Shopify"));
    return out;
  }

  // Indeks dibangun sekali untuk seluruh batch, lalu dipakai ulang tiap label.
  const idx = buildIndex(pool);
  const rankedBy = new Map<number, { ranked: Scored[]; ditolakGate: number }>();
  for (const inp of inputs) {
    const entry = rankCandidates(inp, idx);
    rankedBy.set(inp.page, entry);
    out.set(inp.page, buildResult(inp, idx, entry.ranked, entry.ditolakGate));
  }
  spreadTwins(inputs, idx, out, rankedBy);
  return out;
}

/**
 * PENCOCOKAN ULANG DARI NOMOR HP YANG DIKETIK MANUSIA.
 *
 * Label yang 4 digit HP-nya tidak terbaca hanya punya nama + kodepos sebagai
 * bukti, dan itu sering tidak cukup untuk "certain" — kartunya jatuh ke
 * "Manual / WA" tanpa order, sehingga tidak pernah ikut fulfill. Dulu nomor
 * yang lalu diketik di kartu hanya masuk ke ekspor; ordernya tidak pernah
 * dicari ulang.
 *
 * Di sini nomor itu menjadi bukti `phoneLast4`, lalu SEMUA penjaga keras yang
 * sama berlaku. Satu syarat tambahan: hasil hanya "certain" kalau 4 digit
 * nomor ketikan itu PERSIS sama dengan HP order — manusia mengetik nomor
 * justru untuk memastikan, jadi kecocokan yang tidak bersandar padanya bukan
 * jawaban atas ketikannya.
 *
 * `claimed` = order yang sudah dipegang halaman lain di batch ini. Kalau
 * pemenangnya sudah diklaim, dicari order lain pembeli yang sama yang belum
 * terkirim (pola yang sama dengan spreadTwins); kalau tidak ada, pemenang
 * aslinya dikembalikan dan penjaga kembar-order di klien yang menahannya.
 *
 * `poolDate` = tanggal acuan pool batch ini (dihitung klien dengan cara yang
 * sama seperti matchAll), supaya kena cache dan memakai jendela yang sama.
 */
export async function matchManual(
  rawInput: MatchInput,
  claimed: string[],
  poolDate: string,
): Promise<MatchResult> {
  const store = process.env.STORE_NAME;
  const token = process.env.ADMIN_API_KEY;
  if (!store || !token) return emptyResult("Shopify belum dikonfigurasi");

  const acuan = poolDate || rawInput.shipDate || new Date().toISOString().slice(0, 10);
  // Halaman tanpa tanggal ikut tanggal acuan batch — sama seperti di matchAll.
  const input = rawInput.shipDate ? rawInput : { ...rawInput, shipDate: acuan };
  const pool = await fetchPool(store, token, acuan);
  const idx = buildIndex(pool);
  const { ranked, ditolakGate } = rankCandidates(input, idx);
  const taken = new Set(claimed);

  let hasil = buildResult(input, idx, ranked, ditolakGate);
  if (hasil.confidence === "certain" && hasil.legacyId && taken.has(hasil.legacyId)) {
    const pilihan = ranked.find((c) => c.o.legacyId && !taken.has(c.o.legacyId) && !c.o.fulfilled);
    if (pilihan) {
      const ulang = buildResult(input, idx, [pilihan, ...ranked.filter((c) => c !== pilihan)], ditolakGate);
      if (ulang.confidence === "certain") hasil = ulang;
    }
  }

  if (hasil.confidence === "certain" && !hasil.reasons.includes("HP-4 ✓")) {
    return { ...emptyResult("nomor HP ini tidak cocok persis dengan order yang mirip", pool.length), alternates: [] };
  }
  return hasil;
}

/* ───────────────────────── PILIH ORDER MANUAL ─────────────────────────
 *
 * Kartu "Manual / WA" bisa saja order Shopify yang labelnya ditulis keliru
 * oleh kurir: nama disingkat, HP salah ketik, kodepos meleset. Penjaga keras
 * di atas memang dirancang untuk MENOLAK kasus begitu — jadi di sini, untuk
 * orang yang sudah menyatakan "ini order Shopify", penjaganya dilonggarkan
 * menjadi SKOR saja. Keputusannya tetap di tangan manusia: sistem hanya
 * mengurutkan, tidak pernah memasang sendiri.
 */

/** Satu kandidat rekomendasi beserta seberapa mirip (0–100). */
export interface SuggestedOrder extends AltOrder {
  similarity: number;
}

/** Kemiripan nama longgar: porsi token label yang punya pasangan (≤1 huruf beda). */
function nameSimilarity(aRaw: string, bRaw: string): number {
  const a = [...nameTokens(aRaw)], b = [...nameTokens(bRaw)];
  if (!a.length || !b.length) return 0;
  const [pendek, panjang] = a.length <= b.length ? [a, b] : [b, a];
  const kena = pendek.filter((t) =>
    panjang.some(
      (u) => u === t || u.startsWith(t) || t.startsWith(u) || (Math.max(t.length, u.length) >= 4 && lev(t, u) <= 1),
    ),
  ).length;
  return kena / pendek.length;
}

const MAX_SUGGESTIONS = 6;

export async function suggestOrders(input: MatchInput, poolDate: string): Promise<SuggestedOrder[]> {
  const store = process.env.STORE_NAME;
  const token = process.env.ADMIN_API_KEY;
  if (!store || !token) return [];
  const pool = await fetchPool(store, token, poolDate || input.shipDate || new Date().toISOString().slice(0, 10));
  const inPlace = placeTokens(input.destCity ?? "");
  const acuan = input.labelDate || input.shipDate || poolDate;

  const scored: { o: PoolOrder; score: number; reasons: string[] }[] = [];
  for (const o of pool) {
    let score = 0;
    const reasons: string[] = [];

    const nama = nameSimilarity(input.name, o.shipName);
    if (nama >= 1) { score += 4; reasons.push("nama sama"); }
    else if (nama >= 0.5) { score += 2.5; reasons.push("nama mirip"); }

    const ph = phoneTail(o.phone, input.phoneLast4);
    if (ph === "exact") { score += 4; reasons.push("HP-4 ✓"); }
    else if (ph === "fuzzy") { score += 2; reasons.push("HP-4 ~"); }

    if (input.zip && o.zip) {
      if (o.zip === input.zip) { score += 3; reasons.push("kodepos"); }
      else if (lev(o.zip, input.zip) <= 1) { score += 1.5; reasons.push("kodepos ~"); }
    }

    if (inPlace.size && o.place && placeAgrees(inPlace, placeTokens(o.place))) { score += 1.5; reasons.push("kota"); }

    // Tanpa satu pun sinyal identitas, kedekatan tanggal saja bukan kemiripan.
    if (score === 0) continue;

    if (acuan && withinWindow(o.createdAt, acuan)) { score += 1; reasons.push("tanggal dekat"); }
    if (!o.fulfilled) { score += 1; reasons.push("belum terkirim"); }
    scored.push({ o, score, reasons });
  }

  // Stabil: seri tetap pada urutan pool (terbaru dulu).
  scored.sort((a, b) => b.score - a.score);
  const MAKS = 4 + 4 + 3 + 1.5 + 1 + 1;
  return scored.slice(0, MAX_SUGGESTIONS).map(({ o, score, reasons }) => ({
    ...toAlt(o, reasons),
    similarity: Math.round((score / MAKS) * 100),
  }));
}

const SEARCH_QUERY = `query FindOrders($q: String!) {
  orders(first: 8, query: $q, sortKey: CREATED_AT, reverse: true) {
    edges { node { name legacyResourceId createdAt displayFulfillmentStatus shippingAddress { name address1 city province zip phone countryCodeV2 } } }
  }
}`;

/**
 * Cari order menurut kode ordernya (mis. "8496" atau "#8496") — di SELURUH
 * toko, bukan hanya pool tanggal, karena justru order yang luput dari pool
 * yang biasanya dicari dengan cara ini.
 */
export async function searchOrders(raw: string): Promise<AltOrder[]> {
  const store = process.env.STORE_NAME;
  const token = process.env.ADMIN_API_KEY;
  if (!store || !token) return [];
  const kode = raw.replace(/[^0-9A-Za-z-]/g, "");
  if (!kode) return [];
  const res = await fetch(`https://${store}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ query: SEARCH_QUERY, variables: { q: `name:#${kode} OR name:${kode}` } }),
    signal: AbortSignal.timeout(15_000),
  });
  const json: any = await res.json().catch(() => null);
  if (!json || json.errors) {
    const ditolak = (json?.errors ?? []).some(
      (e: any) => e?.extensions?.code === "ACCESS_DENIED" || /access denied/i.test(e?.message ?? ""),
    );
    throw new Error(ditolak ? "shopify_forbidden" : "shopify_error");
  }
  return (json.data?.orders?.edges ?? []).map((e: any) => {
    const a = e.node.shippingAddress ?? {};
    return {
      orderName: e.node.name,
      legacyId: String(e.node.legacyResourceId ?? ""),
      createdAt: e.node.createdAt,
      fulfilled: e.node.displayFulfillmentStatus === "FULFILLED",
      phone: withCountryCode(a.phone, a.countryCodeV2) || null,
      name: a.name || null,
      address: [a.address1, a.city, a.province, a.zip].filter(Boolean).join(", ") || null,
      reasons: [],
    } satisfies AltOrder;
  });
}

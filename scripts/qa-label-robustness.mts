#!/usr/bin/env node --experimental-strip-types
/**
 * Penjaga "order ada di Shopify tapi tidak terdeteksi".
 *
 * Tiap uji di sini berasal dari satu penyebab nyata pada batch 22 Nov 2026
 * (69 label J&T hasil "Microsoft Print to PDF" — 0 dari 69 tercocok):
 *   1. satu alamat berisi "20/04/2023" membajak tanggal acuan pool;
 *   2. kode pos tertimpa sampah teks tepi label;
 *   3. digit masker HP hasil OCR yang keliru membuang order yang benar;
 *   4. sisa masker menempel ke nama penerima;
 *   5. ejaan nama beda tipis padahal HP + kode pos sama persis;
 *   6. masker HP pada PDF "huruf sebagai gambar" tidak terbaca OCR.
 *
 * Tanpa jaringan dan tanpa data pelanggan: fetch Shopify di-stub, halaman PDF
 * disusun sintetis. Jalankan:
 *   node --experimental-strip-types --no-warnings scripts/qa-label-robustness.mts
 */
process.env.STORE_NAME = "test.myshopify.com";
process.env.ADMIN_API_KEY = "x";

const { registerHooks } = await import("node:module");
registerHooks({
  resolve(spec, ctx, next) {
    try { return next(spec, ctx); } catch (e) { if (spec.startsWith(".")) return next(spec + ".ts", ctx); throw e; }
  },
});

let gagal = 0;
const cek = (kondisi: boolean, pesan: string) => { console.log((kondisi ? "✓ " : "✗ ") + pesan); if (!kondisi) gagal++; };

const { extractZip, poolAnchorDate } = await import("../src/lib/receipt/label-core.ts");
const { parseLabelFields } = await import("../src/lib/receipt/local-extract.ts");
const G = await import("../src/lib/receipt/glyph-layer.ts");

/* ── 1. tanggal acuan pool ─────────────────────────────────────────── */
const T = "2026-11-23";
cek(poolAnchorDate([...Array(68).fill(""), "2023-04-20"], T) === T, "1 tanggal nyasar (2023) vs 68 halaman tanpa tanggal → hari ini");
cek(poolAnchorDate(["", "", "", "", "2023-04-20"], T) === T, "batch kecil: 1 nyasar vs 4 kosong → hari ini");
cek(poolAnchorDate(Array(120).fill("2026-09-01"), T) === "2026-09-01", "batch lama, semua halaman bertanggal → tanggal batch");
cek(poolAnchorDate(["2026-09-01"], T) === "2026-09-01", "satu label lama bertanggal → tanggalnya sendiri");
cek(poolAnchorDate(["2026-11-22", "", "", "", ""], T) === "2026-11-22", "tanggal dekat, minoritas → tetap dipakai");
cek(poolAnchorDate(["2028-11-22", "2028-11-22", ""], T) === T, "tanggal di masa depan (salah baca tahun) → hari ini");
cek(poolAnchorDate([], T) === T && poolAnchorDate(["", ""], T) === T, "tanpa tanggal sama sekali → hari ini");

/* ── 2. kode pos ───────────────────────────────────────────────────── */
cek(extractZip("JIMBARAN KUTA SELATAN, BALI 80361, sg9se220900r, sg9se2") === "80361", "sampah menempel huruf tidak mengalahkan kode pos");
cek(extractZip("SOKA BANDENGAN JAKARTA, JAKARTA 14450, 48460820900, 48460820900r") === "14450", "deret 11 digit bukan kode pos");
cek(extractZip("KOTA DEPOK, JAWA, BARAT, 16454(BLOK A NO 3)") === "16454", "kode pos menempel kurung tetap terbaca");
cek(extractZip("BEKASI 5117510") === "17510", "digit barcode menempel di depan → cara lama tetap jalan");
cek(extractZip("JL. KUSUMA V BLOK A NO. 11") === null, "alamat tanpa kode pos → kosong");

/* ── 3 & 4. digit masker dan nama dari OCR ─────────────────────────── */
const ocr = (baris: string, opts = { ocr: true }) => parseLabelFields(`Penerima: ${baris}\nJAKARTA 12420\nPengirim: TREELOGY`, 1, "label", opts);
cek(ocr("NOLA DUDI 1948335").recipient_phone_last4 === null, "OCR tanpa bintang: digit masker TIDAK dipercaya");
cek(ocr("ARDIAN weeeiee7608 |S").recipient_name === "ARDIAN", "sisa masker huruf kecil dibuang dari nama");
cek(ocr("MAYA SHAFIRA ****3878").recipient_phone_last4 === "3878", "OCR dengan bintang terbaca: digit dipercaya");
cek(ocr("MAYA SHAFIRA 081234567890").recipient_phone_last4 === "7890", "nomor utuh tetap diambil ekornya");
cek(ocr("ADLI RAFI RAMADHAN &", { ocr: true, maskErased: true } as never).recipient_name === "ADLI RAFI RAMADHAN", "masker sudah dihapus: nama tiga kata utuh");
cek(ocr("JOHAN W 8", { ocr: true, maskErased: true } as never).recipient_name === "JOHAN W", "inisial satu huruf dipertahankan, angka lepas dibuang");
const teks = parseLabelFields("Penerima: MAYA SHAFIRA ********3878\nBEKASI 17414\nPengirim: TREELOGY", 1);
cek(teks.recipient_phone_last4 === "3878" && teks.recipient_name === "MAYA SHAFIRA", "lapisan teks PDF: perilaku lama tidak berubah");
const tgl = parseLabelFields("Penerima: JOHAN W ********7412\nCILANDAK 20/04/2023, JAKARTA 12420\nPengirim: TREELOGY\nShip : 22-11-2026", 1);
cek(tgl.ship_date === "22-11-2026", "tanggal 'Ship' didahulukan dari deret mirip tanggal di alamat");

/* ── 5. nama mirip + HP persis ─────────────────────────────────────── */
const alamat = (name: string, zip: string, phone: string) => ({ name, address1: "Jl. Uji 1", city: "Kota", province: "Prov", zip, phone });
const orders = [
  { name: "#3001", legacyResourceId: "3001", createdAt: "2026-11-21T03:00:00Z", displayFulfillmentStatus: "UNFULFILLED", shippingAddress: alamat("Dewi Sartika", "12870", "081200009585") },
  { name: "#3002", legacyResourceId: "3002", createdAt: "2026-11-21T03:00:00Z", displayFulfillmentStatus: "UNFULFILLED", shippingAddress: alamat("Rini Bachtiar", "26131", "081200001526") },
  { name: "#3003", legacyResourceId: "3003", createdAt: "2026-11-21T03:00:00Z", displayFulfillmentStatus: "UNFULFILLED", shippingAddress: alamat("Anggraini J. Parengkuan", "12110", "081200001965") },
  { name: "#3004", legacyResourceId: "3004", createdAt: "2026-11-21T03:00:00Z", displayFulfillmentStatus: "UNFULFILLED", shippingAddress: alamat("Wanti Wanti", "13470", "081200000527") },
  { name: "#3005", legacyResourceId: "3005", createdAt: "2026-11-21T03:00:00Z", displayFulfillmentStatus: "UNFULFILLED", shippingAddress: alamat("Budi Santoso", "40111", "081200007777") },
  { name: "#3006", legacyResourceId: "3006", createdAt: "2026-11-21T03:00:00Z", displayFulfillmentStatus: "UNFULFILLED", shippingAddress: alamat("Sylvi Karyono", "55281", "081200004444") },
];
globalThis.fetch = (async (_url: string, init: { body: string }) => {
  const q = JSON.parse(init.body).variables.q as string;
  const [, from] = q.match(/created_at:>=(\S+)/)!;
  const [, to] = q.match(/created_at:<=(\S+)/)!;
  const edges = orders.filter((o) => o.createdAt.slice(0, 10) >= from && o.createdAt.slice(0, 10) <= to).map((node) => ({ node }));
  return new Response(JSON.stringify({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, edges } } }), { status: 200 });
}) as never;
const { matchAll } = await import("../src/lib/receipt/shopify.ts");
const label = (page: number, name: string, zip: string, phoneLast4: string, shipDate = "2026-11-22") => ({ page, name, zip, phoneLast4, shipDate, destCity: "", labelDate: "" });
const res = await matchAll([
  label(1, "DEW SARTIKA", "12870", "9585"),
  label(2, "RINI BACTHIAR", "26131", "1526"),
  label(3, "ANGGRAINI J.", "12110", "1965"),
  label(4, "WANT WANTI", "13470", "0527"),
  label(5, "BUDI SANTOSO", "40111", "7777", ""),
  label(6, "JOHAN W", "12420", "7412", "2023-04-20"),
  label(7, "ANDI WIJAYA", "40111", "7777"),
  label(8, "IBU SYLVI", "55281", ""),
  label(9, "DEW SARTIKA", "12870", "958"),
]);
const pasti = (page: number, order: string) => res.get(page)?.confidence === "certain" && res.get(page)?.orderName === order;
cek(pasti(1, "#3001"), "OCR menelan satu huruf (DEW↔Dewi) + HP persis → cocok");
cek(pasti(2, "#3002"), "dua huruf bertukar (BACTHIAR↔Bachtiar) + HP persis → cocok");
cek(pasti(3, "#3003"), "nama disingkat di label (ANGGRAINI J.) + HP persis → cocok");
cek(pasti(4, "#3004"), "kata nama rusak (WANT WANTI) + HP persis → cocok");
cek(pasti(5, "#3005"), "halaman tanpa tanggal tetap cocok walau ada halaman bertanggal 2023");
cek(res.get(7)?.confidence !== "certain", "HP + kode pos cocok tapi nama SAMA SEKALI beda → tetap ditolak");
cek(res.get(8)?.confidence !== "certain", "'IBU SYLVI' tanpa HP tidak mengambil 'Sylvi Karyono'");
cek(res.get(9)?.confidence !== "certain", "nama mirip dengan HP hanya 3 digit → tidak dilonggarkan");

/* ── 6. lapisan glyph ──────────────────────────────────────────────── */
// Halaman sintetis: tiap karakter = satu "gambar" ber-id tetap, seperti hasil Print to PDF.
const OPS = { save: 1, restore: 2, transform: 3, paintImageXObject: 4 } as Record<string, number>;
const fnArray: number[] = [], argsArray: unknown[] = [];
const tulis = (teks: string, x: number, y: number, font: string, lebar = 4, tinggi = 6) => {
  [...teks].forEach((ch, i) => {
    if (ch === " ") return;
    const kecil = ch === "*";
    fnArray.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
    argsArray.push(null, [lebar * 0.8, 0, 0, kecil ? tinggi * 0.4 : tinggi, x + i * lebar, y], [`${font}:${ch}`, 10, 10], null);
  });
};
// tepi kiri: teks tegak yang melintasi baris Penerima
[..."JD0604759811"].forEach((ch, i) => { fnArray.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore); argsArray.push(null, [3, 0, 0, 3, 2, 80 + i * 3.4], [`tepi:${ch}${i}`, 10, 10], null); });
tulis("JD0604759811", 80, 60, "awb", 6, 8);
tulis("Penerima: MAYA SHAFIRA", 15, 100, "tebal");
tulis("********3878", 160, 100, "tebal");
tulis("Pengirim: TREELOGY MORINGA", 15, 140, "biasa");
tulis("********3993", 160, 140, "biasa");
tulis("Penerima: MAYA SHAFIRA", 15, 300, "mini", 3, 4);
tulis("********3878", 160, 300, "mini", 3, 4);
tulis("----- 1234", 15, 200, "garis");
const glyphs = G.glyphBoxes({ fnArray, argsArray }, OPS, [1, 0, 0, 1, 0, 0]);
const masks = G.findMasks(glyphs);
cek(masks.length === 3 && masks.map((m) => m.role).join() === "recipient,sender,recipient", "masker dikenali berikut pemiliknya (teks tepi & deret garis tidak mengecoh)");
cek(masks.every((m) => m.digits.length === 4), "tiap masker: tepat 4 digit");
cek(G.findAwbRun(glyphs, "JD0604759811")?.length === 12 && G.findAwbRun(glyphs, "JD0604759812") === null, "deret nomor resi dikenali dari pola barcode-nya");
cek(G.findSideColumns(glyphs).length === 1, "teks tegak di tepi ditemukan untuk dihapus sebelum OCR");

// Pembacaan digit: bentuk "contoh" tiap angka + derau, harus terbaca; bentuk asing harus DITOLAK.
const bentuk = (benih: number, derau = 0): { v: Float32Array; ar: number } => {
  const v = new Float32Array(96);
  let s = benih * 7919 + 13;
  for (let i = 0; i < 96; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; v[i] = Math.min(1, Math.max(0, (s % 1000) / 1000 + (((s >> 8) % 100) / 100 - 0.5) * derau)); }
  return { v, ar: 0.6 };
};
const model = G.createDigitModel();
for (let d = 0; d <= 9; d++) for (let k = 0; k < 3; k++) model.learn(String(d), bentuk(d));
cek(model.read([bentuk(3, 0.08), bentuk(8, 0.08), bentuk(7, 0.08), bentuk(8, 0.08)])?.text === "3878", "digit berderau ringan tetap terbaca");
cek(model.read([bentuk(3), bentuk(42), bentuk(7), bentuk(8)]) === null, "satu glyph asing → seluruh nomor ditolak, bukan ditebak");
const m = (role: "recipient" | "sender", pola: string, benih: number[]) => ({ role, pattern: pola, shapes: benih.map((b) => bentuk(b)) });
cek(G.resolveRecipientPhone(model, [m("sender", "0,1,1,0", [3, 9, 9, 3]), m("recipient", "0,1,2,1", [3, 8, 7, 8])]) === "3878", "nomor PENERIMA yang diambil, bukan pengirim");
cek(G.resolveRecipientPhone(model, [m("recipient", "0,1,2,1", [3, 8, 7, 8]), m("recipient", "0,1,2,3", [3, 8, 7, 5])]) === null, "dua salinan masker tidak sepakat → tidak dipakai");
cek(G.resolveRecipientPhone(model, [m("recipient", "0,1,2,1", [3, 8, 7, 8]), m("recipient", "0,1,2,1", [41, 42, 43, 42])]) === "3878", "salinan kedua tak terbaca tapi polanya sama → salinan pertama dipakai");

console.log(gagal ? `\n${gagal} uji GAGAL` : "\nSemua uji lolos");
process.exit(gagal ? 1 : 0);

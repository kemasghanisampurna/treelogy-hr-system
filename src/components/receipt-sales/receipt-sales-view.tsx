"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2, ClipboardCopy, FileDown, FileSpreadsheet, FileText, Loader2, MessageCircleMore, PackageSearch, Plus,
  PackageCheck, RotateCcw, ScanBarcode, ScanText, ShieldCheck, Smartphone, Upload, X,
} from "lucide-react";
import type { LabelField, LabelRecord } from "@/lib/receipt/label-core";
import { flagDuplicateTracking, formatPhoneId, normalizeShipDate, poolAnchorDate, reconcile, type AltOrder } from "@/lib/receipt/label-core";
import { courierTracking } from "@/lib/receipt/courier-tracking";
import { extractZip } from "@/lib/receipt/local-extract";
import {
  ACCEPTED_TYPES, errorDetail, extractFromFiles, isSupportedLabelFile,
  type Diagnostic, type OcrProgress, type PageImageStore,
} from "@/lib/receipt/browser-ocr";
import { copyReceiptRows, exportReceiptCsv, exportReceiptXlsx, type ReceiptExportRow } from "@/lib/receipt/receipt-xlsx";
import type { Locale } from "@/lib/i18n";
import { apiErrorMessage } from "@/lib/api-error";
import { cn } from "@/lib/utils";
import { useLocale } from "@/components/layout/locale-context";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import { ALL_FIELDS, ReviewPanel, type Edits, type OrderLookup, type RematchState } from "./review-panel";
import { DiagnosticsPanel } from "./diagnostics-panel";
import { ResiBlastSheet, type ResiBlastItem } from "@/components/wa-blast/resi-blast-sheet";

interface MatchResult {
  phone: string | null;
  name: string | null;
  address: string | null;
  orderName: string | null;
  legacyId: string | null;
  confidence: "certain" | "high" | "low";
  reasons: string[];
  flag: string | null;
  alternates?: AltOrder[];
  twinPages?: number[];
}

/** Bukti satu halaman yang dikirim ke pencocok — disimpan supaya halaman itu
 *  bisa dicocokkan ulang saat nomor HP-nya diketik manual. */
interface MatchInputLite {
  page: number;
  name: string;
  zip: string;
  phoneLast4: string;
  shipDate: string;
  destCity: string;
  labelDate: string;
}

/** Minimal digit nomor HP Indonesia (08xx-xxxx-xx) sebelum dicari ulang. */
const MANUAL_PHONE_MIN_DIGITS = 10;

/** Hitungan ringkasan ikut berubah saat satu kartu dicocokkan ulang. */
function withRecords(prev: RunResult, records: LabelRecord[]): RunResult {
  return {
    ...prev,
    records,
    phoneMatched: records.filter((r) => Boolean(r.fields.phone?.value)).length,
    reviewCount: records.filter((r) => r.needsReview).length,
  };
}

const STR: Record<Locale, Record<string, string>> = {
  id: {
    drop: "Letakkan PDF atau foto label di sini",
    browse: "atau ketuk untuk memilih berkas — boleh beberapa sekaligus",
    hint: "PDF banyak halaman atau foto (JPG/PNG) label pengiriman",
    privacy: "Berkas dibaca langsung di perangkat ini — tidak diunggah ke mana pun.",
    remove: "Hapus berkas",
    removeAll: "Kosongkan daftar",
    addMore: "Tambah berkas",
    files: "berkas",
    fileCounter: "Berkas",
    skipped: "Ada berkas yang dilewati — hanya PDF/JPG/PNG/WebP yang bisa dibaca.",
    duplicate: "Berkas itu sudah ada di daftar.",
    run: "Baca & cocokkan",
    running: "Memproses…",
    stageCompress: "Menyiapkan gambar…",
    stageEngine: "Memuat mesin OCR…",
    stagePages: "Membaca label",
    stageOcr: "Mengubah gambar jadi teks",
    stageServer: "Perangkat ini tidak sanggup — dibacakan di server…",
    serverUsed:
      "Perangkat ini tidak bisa membaca PDF sendiri, jadi berkasnya dibacakan di server. Hasilnya sama; pratinjau labelnya saja yang tidak tersedia.",
    serverWhy: "Sebab di perangkat ini:",
    modeText: "halaman teks langsung",
    modeOcr: "halaman gambar (OCR)",
    stageMatch: "Mencocokkan order Shopify…",
    pages: "Halaman",
    awbOk: "AWB terkonfirmasi",
    phoneOk: "No. HP ketemu",
    review: "Perlu dicek",
    elapsed: "Waktu",
    xlsx: "Unduh Excel",
    csv: "Unduh CSV",
    copySheet: "Salin untuk Sheet",
    fulfill: "Tandai terkirim di Shopify",
    fulfilling: "Mengirim ke Shopify…",
    fulfillAlready: "sudah terkirim sebelumnya ✓",
    retryFailed: "Coba ulang yang gagal",
    checkingLabel: "Memeriksa di Shopify…",
    showBlocked: "Tampilkan & perbaiki yang ditahan",
    doneTitle: "Semua beres",
    doneSub: "Seluruh {n} halaman sudah pada tempatnya — tidak ada yang tertinggal.",
    doneSent: "resi terpasang di Shopify",
    doneSkipped: "sengaja dilewati — resinya dipakai dari halaman kembarannya",
    doneOutside: "pesanan di luar Shopify (masuk lewat WhatsApp) — tidak perlu di-fulfill",
    fulfillNone: "Belum ada baris yang siap — perlu order Shopify yang cocok, nomor resi, dan kurir yang dikenali (J&T, Lion Parcel, JNE).",
    fulfillConfirm: "Tandai terkirim di Shopify?",
    fulfillBody: "Ini menulis ke pesanan sungguhan: statusnya jadi terkirim, dan nomor resi serta tautan lacaknya terisi. Tidak bisa dibatalkan dari sini.",
    fulfillNotify: "Kirim email pemberitahuan ke pembeli",
    fulfillBlocked: "baris ditahan karena nomor resi atau ordernya kembar — perbaiki dulu di panel periksa.",
    fulfillGo: "Ya, tandai terkirim",
    fulfillDone: "order ditandai terkirim ✓",
    fulfillOk: "berhasil",
    fulfillFail: "gagal — lihat rinciannya di kartu masing-masing.",
    copied: "Tersalin ✓ Buka Google Sheet, klik sel A1, lalu tempel (⌘V).",
    copyFailed: "Tidak bisa menyalin otomatis. Coba Unduh CSV.",
    exported: "Berkas terunduh.",
    xlsxFailed: "Gagal membuat berkas Excel di perangkat ini — coba Unduh CSV.",
    nothingToExport: "Belum ada data untuk diunduh.",
    unsupported: "Pilih berkas PDF atau gambar (JPG/PNG/WebP).",
    failed: "Gagal membaca berkas. Pastikan berkasnya label pengiriman yang jelas.",
    failedFile: "Gagal membaca",
    noPages: "Tidak ada halaman yang bisa dibaca dari berkas itu.",
    connection: "Koneksi bermasalah. Coba lagi.",
    emptyTitle: "Belum ada label yang dibaca",
    emptyBody:
      "Unggah PDF label pengiriman (J&T / Lion Parcel) atau fotonya. Nomor resi dibaca dari barcode — bukan tebakan OCR — lalu penerimanya dicocokkan ke order Shopify untuk menarik nomor HP.",
    step1: "Resi dibaca dari barcode",
    step1s: "Nomor AWB diambil eksak dari barcode label, dibaca minimal dua kali.",
    step2: "No. HP dari Shopify",
    step2s: "Penerima dicocokkan lewat 4 digit HP, kodepos, dan nama.",
    step3: "Tidak ada yang diunggah",
    step3s: "Berkas tetap di perangkat; hanya potongan teks kecil dikirim ke server.",
    reviewTitle: "Periksa hasil",
    filterAll: "Semua",
    filterReview: "Perlu diperiksa",
    allClear: "Semua halaman sudah diperiksa.",
    allClearHint: "Tidak ada lagi yang menunggu diperiksa — hasilnya siap diunduh.",
    reviewLead: "Isian bertanda kuning perlu dilihat mata. Perubahan Anda ikut terbawa ke unduhan.",
  },
  en: {
    drop: "Drop label PDFs or photos here",
    browse: "or tap to choose files — several at once is fine",
    hint: "Multi-page PDF or a photo (JPG/PNG) of shipping labels",
    privacy: "Files are read on this device — nothing is uploaded anywhere.",
    remove: "Remove file",
    removeAll: "Clear the list",
    addMore: "Add files",
    files: "files",
    fileCounter: "File",
    skipped: "Some files were skipped — only PDF/JPG/PNG/WebP can be read.",
    duplicate: "That file is already in the list.",
    run: "Read & match",
    running: "Processing…",
    stageCompress: "Preparing the image…",
    stageEngine: "Loading the OCR engine…",
    stagePages: "Reading labels",
    stageOcr: "Converting images to text",
    stageServer: "This device can't read it — reading on the server…",
    serverUsed:
      "This device can't read PDFs on its own, so the file was read on the server. Same results; only the label previews are unavailable.",
    serverWhy: "Reason on this device:",
    modeText: "pages read as text",
    modeOcr: "image pages (OCR)",
    stageMatch: "Matching Shopify orders…",
    pages: "Pages",
    awbOk: "AWB confirmed",
    phoneOk: "Phone found",
    review: "Needs a look",
    elapsed: "Time",
    xlsx: "Download Excel",
    csv: "Download CSV",
    copySheet: "Copy for Sheets",
    fulfill: "Mark fulfilled in Shopify",
    fulfilling: "Sending to Shopify…",
    fulfillAlready: "was already fulfilled ✓",
    retryFailed: "Retry failed",
    checkingLabel: "Checking in Shopify…",
    showBlocked: "Show & fix the held rows",
    doneTitle: "All settled",
    doneSub: "All {n} pages are accounted for — nothing left behind.",
    doneSent: "tracking attached in Shopify",
    doneSkipped: "deliberately skipped — tracking came from its twin page",
    doneOutside: "orders outside Shopify (came via WhatsApp) — nothing to fulfill",
    fulfillNone: "No rows are ready yet — each needs a matched Shopify order, a tracking number, and a recognised courier (J&T, Lion Parcel, JNE).",
    fulfillConfirm: "Mark as fulfilled in Shopify?",
    fulfillBody: "This writes to real orders: their status becomes fulfilled, and the tracking number and link are filled in. It can't be undone from here.",
    fulfillNotify: "Send notification email to the customer",
    fulfillBlocked: "rows held back — duplicate tracking number or order. Fix them in the review panel first.",
    fulfillGo: "Yes, mark fulfilled",
    fulfillDone: "orders marked fulfilled ✓",
    fulfillOk: "succeeded",
    fulfillFail: "failed — see the details on each card.",
    copied: "Copied ✓ Open Google Sheets, click cell A1, then paste (⌘V).",
    copyFailed: "Couldn't copy automatically. Try Download CSV instead.",
    exported: "File downloaded.",
    xlsxFailed: "Couldn't build the Excel file on this device — try Download CSV.",
    nothingToExport: "Nothing to download yet.",
    unsupported: "Choose a PDF or an image (JPG/PNG/WebP).",
    failed: "Couldn't read that file. Make sure it's a clear shipping label.",
    failedFile: "Couldn't read",
    noPages: "No readable pages in that file.",
    connection: "Connection problem. Try again.",
    emptyTitle: "No labels read yet",
    emptyBody:
      "Upload a shipping-label PDF (J&T / Lion Parcel) or a photo of one. The tracking number is decoded from the barcode — never guessed by OCR — then the recipient is matched to a Shopify order to pull the phone number.",
    step1: "AWB from the barcode",
    step1s: "The tracking number is decoded exactly from the label barcode, read at least twice.",
    step2: "Phone from Shopify",
    step2s: "Recipients are matched by phone last-4, postcode, and name.",
    step3: "Nothing is uploaded",
    step3s: "The file stays on your device; only a few text fields go to the server.",
    reviewTitle: "Review the results",
    filterAll: "All",
    filterReview: "Needs a look",
    allClear: "Every page has been reviewed.",
    allClearHint: "Nothing is waiting on you — the results are ready to download.",
    reviewLead: "Amber fields want a human look. Your edits carry through to the download.",
  },
};

interface RunResult {
  records: LabelRecord[];
  /** Jumlah berkas yang menghasilkan halaman di batch ini. */
  fileCount: number;
  /** Halaman yang teksnya bisa dibaca langsung dari PDF. */
  textPages: number;
  /** Halaman gambar yang harus di-OCR dulu. */
  ocrPages: number;
  barcodeConfirmed: number;
  phoneMatched: number;
  reviewCount: number;
  elapsedMs: number;
}

function initialEdits(records: LabelRecord[]): Edits {
  const init: Edits = {};
  for (const r of records) {
    init[r.page] = {};
    for (const key of ALL_FIELDS) init[r.page][key] = r.fields[key]?.value ?? "";
  }
  return init;
}

export function ReceiptSalesView({ canFulfill = false }: { canFulfill?: boolean }) {
  const locale = useLocale();
  const t = STR[locale];
  const toast = useToast();

  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<OcrProgress | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [edits, setEdits] = useState<Edits>({});
  const [verified, setVerified] = useState<Record<number, boolean>>({});
  const [drag, setDrag] = useState(false);
  /** "review" hanya menampilkan kartu yang masih menunggu diperiksa. */
  const [filter, setFilter] = useState<"all" | "review">("all");
  /** Catatan kejadian teknis; tetap tampil setelah proses selesai supaya bisa
   *  dibaca dan disalin, bukan sekilas lewat sebagai notifikasi. */
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Dokumen PDF tetap terbuka selama hasilnya ditampilkan, supaya pratinjau
   *  bisa dirender saat kartunya dilihat. Dilepas saat batch diganti/ditutup. */
  const imagesRef = useRef<PageImageStore | null>(null);
  const [images, setImages] = useState<PageImageStore | null>(null);

  // ── Pencocokan ulang dari nomor HP manual ─────────────────────────
  /** Bukti tiap halaman yang dikirim ke pencocok (packing slip tidak ikut). */
  const matchInputsRef = useRef<Map<number, MatchInputLite>>(new Map());
  /** Tanggal acuan pool batch ini. */
  const poolDateRef = useRef("");
  /** Salinan kartu SEBELUM dicocokkan dari nomor manual — dipulihkan bila
   *  nomornya diubah lagi. */
  const manualSnapshots = useRef<Map<number, LabelRecord>>(new Map());
  /** Digit nomor yang menghasilkan kecocokan manual saat ini, per halaman. */
  const manualDigits = useRef<Map<number, string>>(new Map());
  const rematchTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  /** Nomor urut permintaan per halaman — jawaban yang sudah basi dibuang. */
  const rematchSeq = useRef<Map<number, number>>(new Map());
  /** Naik tiap batch baru — jawaban milik batch lama dibuang. */
  const runGen = useRef(0);
  const resultRef = useRef<RunResult | null>(null);
  const [rematch, setRematch] = useState<Record<number, RematchState>>({});

  const resetRematch = useCallback(() => {
    runGen.current++;
    for (const timer of rematchTimers.current.values()) clearTimeout(timer);
    rematchTimers.current.clear();
    rematchSeq.current.clear();
    manualSnapshots.current.clear();
    manualDigits.current.clear();
    matchInputsRef.current = new Map();
    setRematch({});
  }, []);

  useEffect(() => () => {
    for (const timer of rematchTimers.current.values()) clearTimeout(timer);
  }, []);

  useEffect(() => {
    resultRef.current = result;
  }, [result]);

  const releaseImages = useCallback(() => {
    const store = imagesRef.current;
    imagesRef.current = null;
    setImages(null);
    void store?.dispose();
  }, []);

  useEffect(() => releaseImages, [releaseImages]);

  /** Tambahkan berkas ke antrean — menjatuhkan berkas baru MENAMBAH, tidak
   *  menimpa, supaya batch bisa dikumpulkan sedikit demi sedikit. */
  const addFiles = useCallback(
    (picked: FileList | File[] | null) => {
      const list = Array.from(picked ?? []);
      if (!list.length) return;

      const ok = list.filter(isSupportedLabelFile);
      if (!ok.length) {
        toast.error(t.unsupported);
        return;
      }
      if (ok.length < list.length) toast.error(t.skipped);

      setFiles((cur) => {
        // Nama + ukuran + waktu ubah = tanda pengenal yang cukup; memilih
        // berkas yang sama dua kali akan menghasilkan halaman kembar yang
        // membingungkan saat dicocokkan ke order.
        const seen = new Set(cur.map((f) => `${f.name}|${f.size}|${f.lastModified}`));
        const fresh = ok.filter((f) => !seen.has(`${f.name}|${f.size}|${f.lastModified}`));
        if (!fresh.length) {
          toast.error(t.duplicate);
          return cur;
        }
        return [...cur, ...fresh];
      });
      setResult(null);
      setEdits({});
      setVerified({});
      resetRematch();
    },
    [resetRematch, t.duplicate, t.skipped, t.unsupported, toast],
  );

  const removeFile = useCallback((index: number) => {
    setFiles((cur) => cur.filter((_, i) => i !== index));
    setResult(null);
    resetRematch();
  }, [resetRematch]);

  const run = useCallback(async () => {
    if (!files.length) return;
    setBusy(true);
    setResult(null);
    setProgress(null);
    setDiagnostics([]);
    resetRematch();
    const started = Date.now();
    try {
      // 1) OCR sepenuhnya di browser — berkasnya tidak pernah meninggalkan perangkat.
      releaseImages();
      // Pool order Shopify dipanaskan BERSAMAAN dengan pembacaan label: begitu
      // tanggal kirim halaman pertama terbaca, permintaannya dilepas ke server
      // dan ongkos jaringannya habis di belakang layar, bukan setelahnya.
      let warmed: Promise<unknown> | null = null;
      const warm = (shipDate: string) => {
        if (warmed) return;
        warmed = fetch("/api/receipt-sales/match", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ warm: true, shipDate }),
        }).catch(() => null);
      };

      const { visuals, rows, failures, textPages, ocrPages, serverFallbacks, diagnostics: catatan, images: store } = await extractFromFiles(
        files,
        setProgress,
        (row) => warm(normalizeShipDate(row.ship_date) || new Date().toISOString().slice(0, 10)),
      );
      imagesRef.current = store;
      setImages(store);
      setDiagnostics(catatan);

      // Kegagalan per berkas dilaporkan lengkap dengan sebabnya — pesan umum
      // "berkasnya tidak jelas" pernah menyembunyikan kegagalan yang sebenarnya
      // berasal dari browser lama, dan tidak ada yang bisa menindaklanjutinya.
      for (const f of failures) {
        // Sebab bisa berupa kode mesin dari server ("needs_ocr") atau pesan
        // bebas dari pustaka. Yang pertama diterjemahkan jadi kalimat yang bisa
        // ditindaklanjuti; yang kedua ditampilkan apa adanya karena justru
        // isinya yang dibutuhkan untuk menelusuri masalah.
        const kode = /^[a-z0-9_]+$/.test(f.reason);
        toast.error(`${t.failedFile} ${f.file} — ${kode ? apiErrorMessage(f.reason, locale) : f.reason}`);
      }
      // Berkas yang terpaksa dibaca di server: pengguna berhak tahu, karena
      // janji "berkas tidak meninggalkan perangkat" tidak berlaku untuk itu.
      if (serverFallbacks.length) {
        toast.toast(t.serverUsed, "info");
        // Sebab lokalnya ikut ditampilkan. Sebelumnya ia ditelan diam-diam
        // begitu jalan kedua berhasil — dan kegagalan yang tidak meninggalkan
        // jejak mustahil ditelusuri dari perangkat orang lain.
        for (const f of serverFallbacks) toast.toast(`${t.serverWhy} ${f.reason}`, "info");
      }
      if (!visuals.length) {
        toast.error(t.noPages);
        return;
      }
      const records = reconcile(rows, visuals);

      // 2) Cocokkan penerima ke order Shopify (permintaan kecil & cepat).
      setProgress({ stage: "match" });
      // Packing slip pesanan website sudah memuat nama DAN nomor HP-nya sendiri.
      // Mengirimnya ke pencocok Shopify bukan cuma mubazir — kecocokan yang
      // "certain" tapi keliru akan MENIMPA nomor yang sudah pasti benar.
      const rowByPage = new Map(rows.map((r) => [r.page, r]));
      const isSlip = (page: number) => rowByPage.get(page)?.doc_type === "packing_slip";

      const inputs = records
        .filter((r) => !isSlip(r.page))
        .map((r) => ({
          page: r.page,
          name: r.fields.recipient_name?.value || "",
          zip: extractZip(r.fields.recipient_address?.value || "") || "",
          phoneLast4: r.phoneLast4 || "",
          // KOTA TUJUAN label — bukti geografis yang mendiskualifikasi order
          // dari kota lain.
          destCity: r.fields.dest_city?.value || "",
          // Tanggal DIBUAT milik HALAMAN INI, bukan tanggal batch. Satu unggahan
          // bisa memuat resi dari beberapa hari cetak, dan jendela 3 hari hanya
          // berarti kalau titik acuannya tanggal resinya sendiri.
          // Halaman tanpa tanggal dikirim KOSONG — jangan diwarisi tanggal
          // halaman lain: kosong itulah yang dihitung poolAnchorDate sebagai
          // suara "hari ini", dan server mengisinya dengan tanggal acuan batch.
          shipDate: normalizeShipDate(rowByPage.get(r.page)?.ship_date),
          // Penjaga jendela 3 hari hanya menerima tanggal dari lapisan teks PDF.
          // Tanggal hasil OCR bisa salah satu digit ("22-11" terbaca "22-17",
          // "27-11"), dan tanggal keliru yang masih tampak sah akan membuang
          // SEMUA kandidat order halaman itu tanpa jejak.
          labelDate: r.textMode === "text" ? normalizeShipDate(rowByPage.get(r.page)?.created_date) : "",
        }));
      // Disimpan untuk pencocokan ulang per halaman dari nomor HP manual.
      matchInputsRef.current = new Map(inputs.map((i) => [i.page, i]));
      // Cara yang SAMA dengan matchAll di server memilih tanggal acuan pool,
      // supaya pencocokan ulang memakai pool (dan cache) yang sama.
      poolDateRef.current = poolAnchorDate(inputs.map((i) => i.shipDate));

      let matches: Record<number, MatchResult> = {};
      // Pencocokan GAGAL total (izin/koneksi) ≠ order tidak ditemukan. Dibedakan
      // supaya barisnya tidak menuduh order tidak ada padahal kita tidak pernah
      // sempat mencarinya.
      let matchFailed = false;
      try {
        const res = await fetch("/api/receipt-sales/match", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ inputs }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          // Pencocokan gagal bukan alasan membuang hasil bacaan barcode/OCR —
          // tampilkan apa adanya, tandai semua barisnya manual.
          matchFailed = true;
          toast.error(apiErrorMessage(data?.error, locale, res.status));
        } else {
          matches = (data.matches ?? {}) as Record<number, MatchResult>;
        }
      } catch {
        matchFailed = true;
        toast.error(t.connection);
      }

      // 3) Gabungkan — data Shopify hanya dipakai kalau kecocokannya "certain".
      //    Lebih baik kosong daripada memasang nomor HP milik orang lain.
      for (const r of records) {
        if (isSlip(r.page)) {
          // Sumbernya "pdf", bukan "shopify": nomornya tercetak di halaman itu
          // sendiri, jadi tidak ada langkah tebak-menebak yang perlu diperiksa.
          const hp = rowByPage.get(r.page)?.recipient_phone ?? null;
          r.fields.phone = hp
            ? { value: hp, source: "pdf", confidence: "certain", flag: null }
            : {
                value: null,
                source: "none",
                confidence: "low",
                flag: locale === "en" ? "No phone printed on this page." : "Halaman ini tidak mencantumkan nomor HP.",
              };
          r.matchedOrder = null;
          r.matchReasons = [];
          r.matchStatus = "pdf";
          r.needsReview = Object.values(r.fields).some((f) => f.confidence === "low");
          continue;
        }
        const m = matches[r.page];
        if (m && m.confidence === "certain") {
          r.fields.phone = { value: m.phone, source: "shopify", confidence: "certain", flag: null };
          r.matchedOrder = m.orderName;
          r.matchReasons = m.reasons;
          r.matchStatus = "shopify";
          r.legacyId = m.legacyId;
          r.alternates = m.alternates ?? [];
          r.twinPages = m.twinPages ?? [];
          if (m.name) r.fields.recipient_name = { value: m.name, source: "shopify", confidence: "certain", flag: null };
          if (m.address) r.fields.recipient_address = { value: m.address, source: "shopify", confidence: "certain", flag: null };
        } else {
          r.fields.phone = {
            value: null,
            source: "none",
            confidence: "low",
            flag: matchFailed
              ? locale === "en"
                ? "Shopify matching didn't run — this does NOT mean the order is missing. Fix the connection, then read the file again."
                : "Pencocokan Shopify tidak jalan — ini BUKAN berarti ordernya tidak ada. Perbaiki sambungannya, lalu baca ulang berkasnya."
              : locale === "en"
                ? "Shopify order not found from the label. Type the full phone number — the order is looked up again, and if found it joins fulfill. WhatsApp orders: the number is just for the download."
                : "Order Shopify tidak ketemu dari label. Ketik nomor HP lengkap — ordernya dicari ulang, dan kalau ketemu ikut fulfill. Order WA: nomornya cukup untuk unduhan.",
          };
          r.matchedOrder = null;
          r.matchReasons = [];
          r.matchStatus = "manual";
          r.alternates = [];
          r.twinPages = [];
        }
        r.needsReview = Object.values(r.fields).some((f) => f.confidence === "low");
      }

      // 4) Satu batch bisa memuat label yang sama dua kali (mis. PDF-nya plus
      //    fotonya). Ditandai setelah needsReview dihitung ulang, kalau tidak
      //    penandanya langsung tertimpa.
      flagDuplicateTracking(records);

      setEdits(initialEdits(records));
      setVerified({});
      setFilter("all");
      setResult({
        records,
        fileCount: new Set(records.map((r) => r.origin.file)).size,
        textPages,
        ocrPages,
        barcodeConfirmed: records.filter((r) => r.fields.tracking_number?.confidence === "certain").length,
        phoneMatched: records.filter((r) => Boolean(r.fields.phone?.value)).length,
        reviewCount: records.filter((r) => r.needsReview).length,
        elapsedMs: Date.now() - started,
      });
    } catch (e) {
      // Sebabnya ikut ditampilkan DAN dicatat: notifikasi hilang dalam beberapa
      // detik, sementara kegagalan di perangkat orang lain baru bisa ditelusuri
      // kalau keterangannya masih ada saat orangnya sempat membacanya.
      const d = errorDetail(e);
      setDiagnostics((cur) => [...cur, { tahap: "proses", file: files.map((f) => f.name).join(", "), message: d.message, detail: d.detail }]);
      toast.error(`${t.failed} (${d.message})`);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }, [files, locale, t.connection, t.failed, toast]);

  const onEdit = useCallback((page: number, key: string, value: string) => {
    setEdits((e) => ({ ...e, [page]: { ...e[page], [key]: value } }));
  }, []);

  const onVerify = useCallback((page: number, value: boolean) => {
    setVerified((v) => ({ ...v, [page]: value }));
  }, []);

  /** Baris ekspor selalu mengikuti hasil edit, bukan nilai hasil baca awal. */
  const [fulfilling, setFulfilling] = useState(false);
  /** Progres antar-potongan — 57 order dikirim bertahap, layar menghitungnya. */
  const [fulfillProgress, setFulfillProgress] = useState<{ done: number; total: number } | null>(null);
  /** Halaman yang potongannya SEDANG ditanyakan ke Shopify — fase "memeriksa". */
  const [checkingPages, setCheckingPages] = useState<Set<number>>(new Set());
  /** Momen penutup: glow sekali jalan saat semua terverifikasi tanpa gagal. */
  const [runGlow, setRunGlow] = useState(false);
  /** Kartu yang sedang disorot oleh tombol "tampilkan yang ditahan". */
  const [spotlightPages, setSpotlightPages] = useState<Set<number>>(new Set());
  /** Untuk order yang tercocok ke DUA halaman: halaman mana yang resinya
   *  dipakai. Kunci = legacyId order. Dipilih dari kartu, bisa diganti kapan
   *  pun sebelum fulfill. */
  const [orderChoice, setOrderChoice] = useState<Record<string, number>>({});

  /** Lompat + sorot satu kartu — dipakai tombol "lihat kembarannya". */
  function lompatKe(page: number) {
    setFilter("all");
    setSpotlightPages(new Set([page]));
    setTimeout(() => {
      document.getElementById(`rs-page-${page}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 80);
    setTimeout(() => setSpotlightPages(new Set()), 4000);
  }
  const [askFulfill, setAskFulfill] = useState(false);
  /** Sheet blast WhatsApp resi. */
  const [askBlast, setAskBlast] = useState(false);
  const [notifyBuyer, setNotifyBuyer] = useState(false);
  /** Hasil fulfill per halaman — ditempel ke kartunya masing-masing. */
  const [fulfillResult, setFulfillResult] = useState<Record<number, { ok: boolean; text: string; seq?: number }>>({});

  /**
   * Pasang sebuah halaman ke order LAIN milik pembeli yang sama.
   *
   * Pembeli yang memesan dua kali menghasilkan dua label kembar; pembagian
   * otomatis menebak label mana untuk order mana, dan manusia yang melihat
   * kedua labelnya berhak membalik tebakan itu. Kalau order yang dipilih
   * sedang dipegang halaman lain DARI KELOMPOK YANG SAMA (hasil pembagian
   * otomatis), keduanya DITUKAR sekaligus — satu ketukan, bukan dua kartu
   * yang harus dibereskan bergantian. Di luar itu hanya halaman ini yang
   * pindah; bila jadi kembar, penjaga kembar-order yang biasa menahannya.
   */
  function pilihOrder(page: number, legacyId: string) {
    if (!result) return;
    const me = result.records.find((r) => r.page === page);
    const target = me?.alternates?.find((a) => a.legacyId === legacyId);
    if (!me || !target || !me.legacyId) return;
    const pindah = (r: LabelRecord, ke: AltOrder): LabelRecord => ({
      ...r,
      legacyId: ke.legacyId,
      matchedOrder: ke.orderName,
      matchReasons: ke.reasons,
      alternates: [
        {
          orderName: r.matchedOrder ?? "", legacyId: r.legacyId!, createdAt: "", fulfilled: false,
          phone: r.fields.phone?.value ?? null, name: r.fields.recipient_name?.value ?? null,
          address: r.fields.recipient_address?.value ?? null, reasons: r.matchReasons ?? [],
        },
        ...(r.alternates ?? []).filter((a) => a.legacyId !== ke.legacyId),
      ],
      fields: {
        ...r.fields,
        ...(ke.phone ? { phone: { value: ke.phone, source: "shopify", confidence: "certain", flag: null } } : {}),
        ...(ke.name ? { recipient_name: { value: ke.name, source: "shopify", confidence: "certain", flag: null } } : {}),
        ...(ke.address ? { recipient_address: { value: ke.address, source: "shopify", confidence: "certain", flag: null } } : {}),
      },
    });
    // Pemegang order tujuan saat ini — kalau ia sekelompok dan mengenal order kita, tukar.
    const lawan = result.records.find(
      (r) => r.page !== page && r.legacyId === legacyId && !fulfillResult[r.page]?.ok && me.twinPages?.includes(r.page),
    );
    const balik = lawan?.alternates?.find((a) => a.legacyId === me.legacyId);
    const gerak: [number, AltOrder][] = [[page, target]];
    if (lawan && balik) gerak.push([lawan.page, balik]);
    const byPage = new Map(gerak);
    const records = result.records.map((r) => (byPage.has(r.page) ? pindah(r, byPage.get(r.page)!) : r));
    setResult({ ...result, records });
    // Isian yang diekspor mengikuti order barunya juga.
    setEdits((e) => {
      const next = { ...e };
      for (const [pg, ke] of gerak) {
        next[pg] = {
          ...next[pg],
          ...(ke.phone ? { phone: ke.phone } : {}),
          ...(ke.name ? { recipient_name: ke.name } : {}),
          ...(ke.address ? { recipient_address: ke.address } : {}),
        };
      }
      return next;
    });
    // Pilihan "pakai resi halaman ini" untuk order yang bergerak tidak lagi berlaku.
    setOrderChoice((prev) => {
      const next = { ...prev };
      delete next[legacyId];
      delete next[me.legacyId!];
      return next;
    });
  }

  /**
   * PENCOCOKAN ULANG DARI NOMOR HP MANUAL.
   *
   * Kartu "Manual / WA" tidak punya order Shopify, jadi tidak pernah ikut
   * fulfill — dan dulu nomor yang diketik di kartunya hanya masuk ke unduhan.
   * Padahal sebagian besar kartu seperti itu ADALAH order Shopify yang 4 digit
   * HP-nya saja yang tidak terbaca dari label. Begitu nomor lengkapnya
   * diketik, halaman itu dicocokkan ulang dengan 4 digit terakhir nomor
   * tersebut, melewati semua penjaga keras yang sama (nama, tanggal, kodepos).
   *
   * Kecocokan manual DIBATALKAN begitu nomornya diubah — order hanya boleh
   * menempel selama nomor yang membuktikannya masih ada di kolomnya.
   */
  function revertManualMatch(page: number) {
    const snap = manualSnapshots.current.get(page);
    if (!snap) return;
    const cur = resultRef.current?.records.find((r) => r.page === page);
    manualSnapshots.current.delete(page);
    manualDigits.current.delete(page);
    setResult((prev) => (prev ? withRecords(prev, prev.records.map((r) => (r.page === page ? snap : r))) : prev));
    // Nama & alamat yang tadi diisi dari Shopify dikembalikan — kecuali sudah
    // diubah manusia sejak itu.
    setEdits((e) => {
      const mine = { ...(e[page] ?? {}) };
      for (const key of ["recipient_name", "recipient_address"] as const) {
        if (cur && (mine[key] ?? "") === (cur.fields[key]?.value ?? "")) mine[key] = snap.fields[key]?.value ?? "";
      }
      return { ...e, [page]: mine };
    });
    if (cur?.legacyId) {
      setOrderChoice((prev) => {
        if (prev[cur.legacyId!] !== page) return prev;
        const next = { ...prev };
        delete next[cur.legacyId!];
        return next;
      });
    }
    setFulfillResult((prev) => {
      if (!prev[page] || prev[page].ok) return prev;
      const next = { ...prev };
      delete next[page];
      return next;
    });
  }

  function applyManualMatch(page: number, m: MatchResult, phoneDigits: string) {
    const before = resultRef.current?.records.find((r) => r.page === page);
    if (!before || (before.legacyId && !before.manualMatch)) return;
    if (!manualSnapshots.current.has(page)) manualSnapshots.current.set(page, before);
    const snap = manualSnapshots.current.get(page)!;
    manualDigits.current.set(page, phoneDigits);

    const fields: Record<string, LabelField> = {
      ...snap.fields,
      phone: { value: m.phone, source: "shopify" as const, confidence: "certain" as const, flag: null },
      ...(m.name ? { recipient_name: { value: m.name, source: "shopify" as const, confidence: "certain" as const, flag: null } } : {}),
      ...(m.address ? { recipient_address: { value: m.address, source: "shopify" as const, confidence: "certain" as const, flag: null } } : {}),
    };
    const next: LabelRecord = {
      ...snap,
      fields,
      matchedOrder: m.orderName,
      matchReasons: [...m.reasons, locale === "en" ? "typed phone" : "HP diketik"],
      matchStatus: "shopify",
      legacyId: m.legacyId,
      alternates: m.alternates ?? [],
      twinPages: [],
      manualMatch: true,
      needsReview: Object.values(fields).some((f) => f.confidence === "low"),
    };
    setResult((prev) => (prev ? withRecords(prev, prev.records.map((r) => (r.page === page ? next : r))) : prev));
    // Nomor HP yang diketik dibiarkan apa adanya (jangan melawan orang yang
    // sedang mengetik); nama & alamat diisi dari order bila belum diubah.
    setEdits((e) => {
      const mine = { ...(e[page] ?? {}) };
      for (const key of ["recipient_name", "recipient_address"] as const) {
        const fromShopify = next.fields[key]?.value;
        if (fromShopify && (mine[key] ?? "") === (before.fields[key]?.value ?? "")) mine[key] = fromShopify;
      }
      return { ...e, [page]: mine };
    });
    setFulfillResult((prev) => {
      if (!prev[page] || prev[page].ok) return prev;
      const copy = { ...prev };
      delete copy[page];
      return copy;
    });
  }

  async function rematchPage(page: number, phoneDigits: string) {
    const inp = matchInputsRef.current.get(page);
    const cur = resultRef.current;
    if (!inp || !cur) return;
    const seq = (rematchSeq.current.get(page) ?? 0) + 1;
    rematchSeq.current.set(page, seq);
    const gen = runGen.current;
    const stale = () => gen !== runGen.current || rematchSeq.current.get(page) !== seq;
    // Order yang sudah dipegang halaman lain — supaya pembeli yang memesan dua
    // kali mendapat order satunya, bukan kembar dengan kartu lain.
    const claimed = cur.records.filter((r) => r.page !== page && r.legacyId).map((r) => r.legacyId!);

    setRematch((st) => ({ ...st, [page]: { status: "searching" } }));
    let match: MatchResult | null = null;
    let err: string | null = null;
    try {
      const res = await fetch("/api/receipt-sales/match", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          manual: { input: { ...inp, phoneLast4: phoneDigits.slice(-4) }, claimed, poolDate: poolDateRef.current },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) err = apiErrorMessage(data?.error, locale, res.status);
      else match = (data.match ?? null) as MatchResult | null;
    } catch {
      err = t.connection;
    }
    if (stale()) return;
    if (err) {
      setRematch((st) => ({ ...st, [page]: { status: "error", text: err! } }));
      return;
    }
    if (match?.confidence === "certain" && match.legacyId) {
      applyManualMatch(page, match, phoneDigits);
      setRematch((st) => ({ ...st, [page]: { status: "found", order: match!.orderName } }));
    } else {
      setRematch((st) => ({ ...st, [page]: { status: "none" } }));
    }
  }

  function clearRematchState(page: number) {
    setRematch((st) => {
      if (!(page in st)) return st;
      const next = { ...st };
      delete next[page];
      return next;
    });
  }

  /** Semua ketikan di kartu lewat sini; nomor HP memicu pencocokan ulang. */
  function handleEdit(page: number, key: string, value: string) {
    onEdit(page, key, value);
    if (key !== "phone") return;
    const r = result?.records.find((x) => x.page === page);
    // Hanya halaman label (bukan packing slip), belum terkirim, dan yang
    // order-nya TIDAK berasal dari pembacaan label — kecocokan dari label
    // tidak boleh digeser oleh ketikan.
    if (!r || !matchInputsRef.current.has(page) || fulfillResult[page]?.ok) return;
    if (r.legacyId && !r.manualMatch) return;

    const digitsNow = value.replace(/\D/g, "");
    if (r.manualMatch && manualDigits.current.get(page) === digitsNow) return;

    const pending = rematchTimers.current.get(page);
    if (pending) clearTimeout(pending);
    rematchTimers.current.delete(page);
    // Nomor berubah → jawaban yang sedang dalam perjalanan sudah basi.
    rematchSeq.current.set(page, (rematchSeq.current.get(page) ?? 0) + 1);
    if (r.manualMatch) revertManualMatch(page);

    if (digitsNow.length < MANUAL_PHONE_MIN_DIGITS) {
      clearRematchState(page);
      return;
    }
    rematchTimers.current.set(
      page,
      setTimeout(() => {
        rematchTimers.current.delete(page);
        void rematchPage(page, digitsNow);
      }, 700),
    );
  }

  /**
   * PASANG ORDER SECARA MANUAL.
   *
   * Label buatan kurir kadang salah tulis (nama disingkat, HP salah ketik),
   * sehingga order Shopify-nya tidak lolos pencocokan ketat dan kartunya jatuh
   * ke "Manual / WA". Pemakai yang tahu itu order Shopify memilih ordernya
   * sendiri dari rekomendasi atau kode order — dan sejak itu kartunya
   * berperilaku seperti kecocokan biasa: ikut tombol fulfill, dengan semua
   * penjaga kembar-resi/kembar-order yang sama.
   *
   * Rekomendasi memakai isian TERKINI di kartu (nama/alamat/HP yang mungkin
   * sudah dibetulkan), bukan hasil baca awal.
   */
  async function lookupOrders(page: number, q?: string): Promise<OrderLookup> {
    const inp = matchInputsRef.current.get(page);
    if (!inp) return { orders: [] };
    const e = edits[page] ?? {};
    const hp = (e.phone ?? "").replace(/\D/g, "");
    const body = q
      ? { search: { q } }
      : {
          suggest: {
            input: {
              ...inp,
              name: e.recipient_name || inp.name,
              zip: extractZip(e.recipient_address || "") || inp.zip,
              phoneLast4: hp.length >= 4 ? hp.slice(-4) : inp.phoneLast4,
            },
            poolDate: poolDateRef.current,
          },
        };
    try {
      const res = await fetch("/api/receipt-sales/match", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { orders: [], error: apiErrorMessage(data?.error, locale, res.status) };
      return { orders: (data.orders ?? []) as OrderLookup["orders"] };
    } catch {
      return { orders: [], error: t.connection };
    }
  }

  function linkOrder(page: number, o: AltOrder) {
    const before = resultRef.current?.records.find((r) => r.page === page);
    if (!before || fulfillResult[page]?.ok) return;
    // Kecocokan dari pembacaan label tidak boleh ditimpa dari sini.
    if (before.legacyId && !before.manualPick && !before.manualMatch) return;
    if (!manualSnapshots.current.has(page)) manualSnapshots.current.set(page, before);
    const snap = manualSnapshots.current.get(page)!;
    manualDigits.current.delete(page);
    const pending = rematchTimers.current.get(page);
    if (pending) clearTimeout(pending);
    rematchTimers.current.delete(page);
    rematchSeq.current.set(page, (rematchSeq.current.get(page) ?? 0) + 1);
    clearRematchState(page);

    const shop = (value: string | null) =>
      ({ value, source: "shopify" as const, confidence: "certain" as const, flag: null });
    const fields: Record<string, LabelField> = {
      ...snap.fields,
      // Tanpa HP di order, kolomnya tetap milik pemakai — bukan dikosongkan.
      phone: o.phone ? shop(o.phone) : { value: null, source: "none" as const, confidence: "high" as const, flag: null },
      ...(o.name ? { recipient_name: shop(o.name) } : {}),
      ...(o.address ? { recipient_address: shop(o.address) } : {}),
    };
    const next: LabelRecord = {
      ...snap,
      fields,
      matchedOrder: o.orderName,
      matchReasons: [...(o.reasons ?? []), locale === "en" ? "picked manually" : "dipilih manual"],
      matchStatus: "shopify",
      legacyId: o.legacyId,
      alternates: [],
      twinPages: [],
      manualMatch: false,
      manualPick: true,
      needsReview: Object.values(fields).some((f) => f.confidence === "low"),
    };
    setResult((prev) => (prev ? withRecords(prev, prev.records.map((r) => (r.page === page ? next : r))) : prev));
    // Data penerima mengikuti order yang dipilih: label kurirnya justru yang
    // diragukan, jadi isian Shopify yang dipakai untuk unduhan.
    setEdits((e) => ({
      ...e,
      [page]: {
        ...e[page],
        ...(o.phone ? { phone: o.phone } : {}),
        ...(o.name ? { recipient_name: o.name } : {}),
        ...(o.address ? { recipient_address: o.address } : {}),
      },
    }));
    if (before.legacyId) {
      setOrderChoice((prev) => {
        if (prev[before.legacyId!] !== page) return prev;
        const copy = { ...prev };
        delete copy[before.legacyId!];
        return copy;
      });
    }
    setFulfillResult((prev) => {
      if (!prev[page] || prev[page].ok) return prev;
      const copy = { ...prev };
      delete copy[page];
      return copy;
    });
    toast.success(
      locale === "en"
        ? `Page ${page} linked to ${o.orderName} — included in fulfill.`
        : `Halaman ${page} dipasang ke ${o.orderName} — ikut fulfill.`,
    );
  }

  /** Lepas order pilihan manual — kartu kembali seperti hasil baca awalnya. */
  function unlinkOrder(page: number) {
    const snap = manualSnapshots.current.get(page);
    const cur = resultRef.current?.records.find((r) => r.page === page);
    if (!snap || !cur?.manualPick || fulfillResult[page]?.ok) return;
    manualSnapshots.current.delete(page);
    setResult((prev) => (prev ? withRecords(prev, prev.records.map((r) => (r.page === page ? snap : r))) : prev));
    setEdits((e) => {
      const mine = { ...(e[page] ?? {}) };
      for (const key of ["phone", "recipient_name", "recipient_address"] as const) {
        const dariOrder = cur.fields[key]?.value ?? "";
        // Yang sudah diubah tangan sejak dipasang dibiarkan.
        if ((mine[key] ?? "") === dariOrder) mine[key] = snap.fields[key]?.value ?? "";
      }
      return { ...e, [page]: mine };
    });
    if (cur.legacyId) {
      setOrderChoice((prev) => {
        if (prev[cur.legacyId!] !== page) return prev;
        const copy = { ...prev };
        delete copy[cur.legacyId!];
        return copy;
      });
    }
    setFulfillResult((prev) => {
      if (!prev[page] || prev[page].ok) return prev;
      const copy = { ...prev };
      delete copy[page];
      return copy;
    });
  }

  /** Order → halaman yang sedang memegangnya, untuk menandai rekomendasi yang sudah terpakai. */
  const claimedBy = useMemo(() => {
    const m: Record<string, number> = {};
    for (const r of result?.records ?? []) if (r.legacyId) m[r.legacyId] = r.page;
    return m;
  }, [result]);

  /** Keterangan kelompok label kembar per halaman — nomor order TERKINI tiap
   *  halaman dalam kelompoknya, dihitung dari data hidup supaya tetap benar
   *  setelah ditukar. */
  const twinInfo = useMemo(() => {
    const recs = result?.records ?? [];
    const byPage = new Map(recs.map((r) => [r.page, r]));
    const info: Record<number, { page: number; orderName: string | null }[]> = {};
    for (const r of recs) {
      if (!r.twinPages?.length) continue;
      info[r.page] = r.twinPages.map((p) => ({ page: p, orderName: byPage.get(p)?.matchedOrder ?? null }));
    }
    return info;
  }, [result]);


  /**
   * Baris yang SIAP di-fulfill. Tiga syarat, semuanya wajib:
   * order Shopify yang cocok, nomor resi dari barcode, dan kurir yang dikenali.
   * Baris yang kurang salah satunya sengaja tidak ikut — menebaknya berarti
   * menulis ke pesanan orang lain.
   */
  const fulfillItems = useMemo(() => {
    const recs = result?.records ?? [];
    const kandidat = recs
      .map((r) => ({
        page: r.page,
        legacyId: r.legacyId ?? "",
        awb: (edits[r.page]?.tracking_number ?? r.fields.tracking_number?.value ?? "").trim(),
        courier: edits[r.page]?.courier ?? r.fields.courier?.value ?? null,
        trackingCertain: r.fields.tracking_number?.confidence === "certain",
      }))
      .filter((x) => x.legacyId && x.awb && courierTracking(x.courier) && !fulfillResult[x.page]?.ok)
      // Nomor resi yang MASIH TEBAKAN tidak boleh ditulis ke pesanan nyata.
      //
      // Yang berasal dari barcode atau lapisan teks PDF bernilai "certain" —
      // itu dibaca huruf demi huruf, bukan ditafsirkan. Yang berasal dari OCR
      // bisa keliru satu digit, dan satu digit keliru berarti pembeli melacak
      // nomor yang tidak ada sementara emailnya sudah terkirim.
      //
      // Jalan keluarnya bukan melarang, melainkan menuntut mata manusia:
      // begitu kartunya dicentang "sudah diperiksa", ia ikut. Orang yang
      // membaca sendiri labelnya adalah sumber yang lebih baik daripada OCR.
      .filter((x) => x.trackingCertain || verified[x.page]);

    // Dua penjaga terhadap penulisan ke pesanan yang SALAH. Keduanya menghitung
    // ulang dari data yang ada, bukan mengandalkan teks penanda — penanda bisa
    // berubah kalimatnya, kembaran tidak.
    //
    //  • Resi kembar: dua halaman dengan AWB sama berarti satu di antaranya
    //    salah baca. Memasang nomor yang sama ke dua pesanan berbeda membuat
    //    salah satu pembeli melacak paket milik orang lain.
    //  • Order kembar: dua halaman yang tercocokkan ke order yang sama berarti
    //    pencocokannya meleset di salah satunya.
    //
    // Yang kembar TIDAK dibuang diam-diam — ia keluar dari hitungan tombol,
    // dan kartunya tetap ada untuk diperbaiki manual di panel periksa.
    const hitung = (ambil: (x: (typeof kandidat)[number]) => string) => {
      const n = new Map<string, number>();
      for (const x of kandidat) n.set(ambil(x), (n.get(ambil(x)) ?? 0) + 1);
      return n;
    };
    const perAwb = hitung((x) => x.awb.toUpperCase());
    const perOrder = hitung((x) => x.legacyId);
    return kandidat.filter(
      (x) =>
        perAwb.get(x.awb.toUpperCase()) === 1 &&
        // Order kembar tidak lagi jalan buntu: kartu yang DIPILIH pemakai
        // ikut fulfill, kembarannya dilewati — keputusan manusia yang melihat
        // kedua labelnya, bukan tebakan sistem.
        (perOrder.get(x.legacyId) === 1 || orderChoice[x.legacyId] === x.page),
    );
  }, [result, edits, fulfillResult, verified, orderChoice]);

  /** Berapa baris yang ditahan karena kembar — disebut angka, bukan disembunyikan. */
  /** Halaman yang hasil terakhirnya GAGAL — sasaran tombol coba-ulang. */
  const fulfillFailed = useMemo(
    () => fulfillItems.filter((x) => fulfillResult[x.page] && !fulfillResult[x.page].ok),
    [fulfillItems, fulfillResult],
  );

  /** Halaman yang ditahan karena kembar — DAFTARNYA, supaya tombol di dialog
   *  bisa melompat ke kartunya, bukan cuma menyebut angka. */
  const fulfillBlockedPages = useMemo(() => {
    const recs = result?.records ?? [];
    const ikut = new Set(fulfillItems.map((x) => x.page));
    return recs
      .filter((r) => {
        const awb = (edits[r.page]?.tracking_number ?? r.fields.tracking_number?.value ?? "").trim();
        const kurir = edits[r.page]?.courier ?? r.fields.courier?.value ?? null;
        const pasti = r.fields.tracking_number?.confidence === "certain" || verified[r.page];
        return Boolean(r.legacyId && awb && courierTracking(kurir) && !fulfillResult[r.page]?.ok && pasti && !ikut.has(r.page));
      })
      .map((r) => r.page);
  }, [result, edits, fulfillResult, fulfillItems, verified]);
  const fulfillBlocked = fulfillBlockedPages.length;

  /**
   * ALASAN tiap kartu ditahan — kembar-resi atau kembar-order, plus halaman
   * pasangannya. Tanpa ini, sorotan menunjuk kartu yang tampak normal-normal
   * saja: masalahnya memang bukan di kartu itu sendiri, melainkan hubungannya
   * dengan kembarannya — dan hubungan tidak terlihat dari satu kartu.
   */
  const blockedInfo = useMemo(() => {
    const recs = result?.records ?? [];
    const info: Record<number, { kind: "awb" | "order"; partners: number[]; legacyId?: string; chosen?: number }> = {};
    const byAwb = new Map<string, number[]>();
    const byOrder = new Map<string, number[]>();
    for (const r of recs) {
      const awb = (edits[r.page]?.tracking_number ?? r.fields.tracking_number?.value ?? "").trim().toUpperCase();
      if (awb) byAwb.set(awb, [...(byAwb.get(awb) ?? []), r.page]);
      if (r.legacyId) byOrder.set(r.legacyId, [...(byOrder.get(r.legacyId) ?? []), r.page]);
    }
    for (const page of fulfillBlockedPages) {
      const r = recs.find((x) => x.page === page);
      if (!r) continue;
      const awb = (edits[page]?.tracking_number ?? r.fields.tracking_number?.value ?? "").trim().toUpperCase();
      const awbTwins = (byAwb.get(awb) ?? []).filter((x) => x !== page);
      const orderTwins = r.legacyId ? (byOrder.get(r.legacyId) ?? []).filter((x) => x !== page) : [];
      if (awbTwins.length) info[page] = { kind: "awb", partners: awbTwins };
      else if (orderTwins.length)
        info[page] = { kind: "order", partners: orderTwins, legacyId: r.legacyId ?? undefined, chosen: r.legacyId ? orderChoice[r.legacyId] : undefined };
    }
    return info;
  }, [result, edits, fulfillBlockedPages, orderChoice]);

  /**
   * NERACA PENUTUP — setiap halaman harus punya rumah.
   *
   * Rasa "belum beres" muncul bukan dari adanya sisa, melainkan dari sisa yang
   * TIDAK DIJELASKAN. Dua kategori di bawah ini bukan kekurangan: kembaran
   * memang sengaja dilewati, dan order WhatsApp memang tidak pernah ada di
   * Shopify untuk di-fulfill. Menghitung keduanya sebagai "beres" adalah
   * pernyataan yang jujur, bukan penghiburan.
   */
  const tally = useMemo(() => {
    const recs = result?.records ?? [];
    const ikut = new Set(fulfillItems.map((x) => x.page));
    let terkirim = 0, dilewati = 0, luarShopify = 0, sisa = 0;
    for (const r of recs) {
      if (fulfillResult[r.page]?.ok) { terkirim++; continue; }
      // Tanpa order Shopify sama sekali → pesanannya masuk lewat jalur lain
      // (WhatsApp). Bukan gagal: memang bukan wilayah tombol ini.
      if (!r.legacyId) { luarShopify++; continue; }
      // Kembaran yang kalah pilih: ordernya sudah terkirim dari halaman lain.
      if (blockedInfo[r.page]?.kind === "order" && blockedInfo[r.page]?.chosen != null) { dilewati++; continue; }
      if (fulfillResult[r.page] && !fulfillResult[r.page].ok) { sisa++; continue; }
      if (ikut.has(r.page)) sisa++;
      else dilewati++;
    }
    return { terkirim, dilewati, luarShopify, sisa, total: recs.length };
  }, [result, fulfillResult, fulfillItems, blockedInfo]);

  /** Panel penutup hanya muncul kalau memang TIDAK ADA lagi yang tertinggal. */
  const semuaBeres = tally.total > 0 && tally.sisa === 0 && tally.terkirim > 0;

  function tampilkanDitahan() {
    setAskFulfill(false);
    // Kartu ditahan bisa tersembunyi di saringan "Perlu diperiksa" bila
    // kembar-ordernya tidak berbendera — buka saringan penuh dulu.
    setFilter("all");
    setSpotlightPages(new Set(fulfillBlockedPages));
    const pertama = fulfillBlockedPages[0];
    // Tunggu dialog menutup & daftar ter-render sebelum menggulir.
    setTimeout(() => {
      document.getElementById(`rs-page-${pertama}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 120);
    setTimeout(() => setSpotlightPages(new Set()), 4000);
  }

  /** Berapa order per kiriman. Kecil supaya tiap kiriman selesai dalam
   *  hitungan detik dan hasilnya menetes ke kartu — bukan satu kiriman raksasa
   *  yang bertaruh melawan batas waktu platform. */
  const FULFILL_CHUNK = 20;

  async function kirimPotongan(items: typeof fulfillItems) {
    const res = await fetch("/api/receipt-sales/fulfill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items, notifyCustomer: notifyBuyer }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error("chunk_failed"), { code: data?.error, status: res.status });
    return (data.results ?? []) as {
      page: number; ok: boolean; reason?: string; detail?: string;
      orderName?: string | null; company?: string; already?: boolean;
    }[];
  }

  async function jalankanFulfill(subset?: typeof fulfillItems) {
    setAskFulfill(false);
    // HANYA array yang dianggap subset. onConfirm dialog memanggil handler
    // dengan EVENT KLIK sebagai argumen pertama — tanpa saringan ini, event
    // itu menyaru jadi subset, `.length`-nya undefined, dan 165 baris yang
    // siap dilaporkan "belum ada baris yang siap".
    const daftar = Array.isArray(subset) ? subset : fulfillItems;
    if (!daftar.length) {
      toast.error(t.fulfillNone);
      return;
    }
    setFulfilling(true);
    setFulfillProgress({ done: 0, total: daftar.length });
    let totalOk = 0;
    let totalGagal = 0;
    try {
      // Antrean berjalan: mulai dari semua yang siap; baris yang pulang sebagai
      // `out_of_time` dimasukkan kembali SEKALI — itu artinya "belum sempat",
      // bukan "ditolak", jadi mengulanginya aman (servernya idempoten: yang
      // sudah terkirim dijawab `already`, bukan dikirim dobel).
      let antrean = [...daftar];
      let urutan = 0;
      const sudahDiulang = new Set<number>();
      let selesai = 0;

      while (antrean.length) {
        const potongan = antrean.slice(0, FULFILL_CHUNK);
        antrean = antrean.slice(FULFILL_CHUNK);

        setCheckingPages(new Set(potongan.map((x) => x.page)));
        const results = await kirimPotongan(potongan);
        setCheckingPages(new Set());
        const peta: Record<number, { ok: boolean; text: string; seq?: number }> = {};
        for (const r of results) {
          // Yang layak diantrekan ulang sekali: belum sempat (out_of_time),
          // gangguan sesaat (shopify_error), dan yang paling penting —
          // verify_missing: Shopify mengaku sukses tapi pemeriksaan ulang
          // tidak menemukan resinya. Aman diulang karena servernya idempoten.
          const ULANGI = r.reason === "out_of_time" || r.reason === "shopify_error" || r.reason === "verify_missing";
          if (!r.ok && ULANGI && !sudahDiulang.has(r.page)) {
            sudahDiulang.add(r.page);
            const ulang = potongan.find((x) => x.page === r.page);
            if (ulang) antrean.push(ulang);
            continue; // belum dihitung selesai — masih dalam antrean
          }
          selesai++;
          if (r.ok) {
            totalOk++;
            peta[r.page] = {
              ok: true,
              seq: urutan++,
              text: r.already
                ? `${r.orderName ?? ""} · ${t.fulfillAlready}`.trim()
                : `${r.orderName ?? ""} · ${r.company ?? ""}`.trim(),
            };
          } else {
            totalGagal++;
            peta[r.page] = {
              ok: false,
              seq: urutan++,
              text: apiErrorMessage(r.reason, locale) + (r.detail ? ` (${r.detail})` : ""),
            };
          }
        }
        // Hasil menetes per potongan — kartu-kartu terisi selagi sisanya jalan.
        setFulfillResult((prev) => ({ ...prev, ...peta }));
        setFulfillProgress({ done: selesai, total: daftar.length });
      }

      if (totalGagal === 0 && totalOk > 0) {
        setRunGlow(true);
        setTimeout(() => setRunGlow(false), 1000);
      }
      if (totalGagal === 0) toast.success(`${totalOk} ${t.fulfillDone}`);
      else toast.toast(`${totalOk} ${t.fulfillOk}, ${totalGagal} ${t.fulfillFail}`, "info");
    } catch (e) {
      const err = e as { code?: string; status?: number };
      toast.error(err?.code ? apiErrorMessage(err.code, locale, err.status) : t.connection);
      if (totalOk || totalGagal) {
        toast.toast(`${totalOk} ${t.fulfillOk}, ${totalGagal} ${t.fulfillFail}`, "info");
      }
    } finally {
      setFulfilling(false);
      setFulfillProgress(null);
      setCheckingPages(new Set());
    }
  }

  /**
   * Bahan blast WhatsApp resi — nilai TERKINI tiap kartu (hasil edit menang
   * atas hasil baca), plus apakah nomor resinya sudah pasti. Aturan "pasti"
   * sama dengan fulfill: barcode/teks PDF, atau dicentang "sudah diperiksa".
   * Penyaringan & alasannya dikerjakan sheet-nya, supaya halaman yang tidak
   * ikut tetap DISEBUT, bukan hilang diam-diam.
   */
  const blastItems = useMemo<ResiBlastItem[]>(() => {
    if (!result) return [];
    return result.records.map((r) => {
      const e = edits[r.page] ?? {};
      return {
        page: r.page,
        name: (e.recipient_name ?? r.fields.recipient_name?.value ?? "").trim(),
        phone: (e.phone ?? r.fields.phone?.value ?? "").trim(),
        awb: (e.tracking_number ?? r.fields.tracking_number?.value ?? "").trim(),
        courier: e.courier ?? r.fields.courier?.value ?? null,
        awbConfirmed: r.fields.tracking_number?.confidence === "certain" || Boolean(verified[r.page]),
        // Tanpa order Shopify = order WA: resinya ikut dipasang ke omnichannel.
        shopify: Boolean(r.legacyId),
      };
    });
  }, [result, edits, verified]);
  const blastReady = blastItems.filter((x) => x.phone && x.awb).length;

  const exportRows = useMemo<ReceiptExportRow[]>(() => {
    if (!result) return [];
    return result.records.map((r) => {
      const e = edits[r.page] ?? {};
      return {
        awb: (e.tracking_number ?? "").trim(),
        recipientName: (e.recipient_name ?? "").trim(),
        // Diseragamkan ke +62 hanya di sini, bukan di layar: yang diketik
        // manusia biarkan apa adanya saat mengetik, yang keluar berkas rapi.
        phone: formatPhoneId(e.phone),
      };
    });
  }, [result, edits]);

  /**
   * Kartu yang masih menunggu diperiksa: ditandai perlu dicek DAN belum
   * dicentang. Mencentang sebuah kartu membuatnya langsung keluar dari daftar
   * ini, sehingga sisa pekerjaannya menyusut sambil dikerjakan.
   */
  const pendingPages = useMemo(() => {
    if (!result) return [];
    return result.records.filter((r) => r.needsReview && !verified[r.page]);
  }, [result, verified]);

  const shownRecords = useMemo(() => {
    if (!result) return [];
    return filter === "review" ? pendingPages : result.records;
  }, [result, filter, pendingPages]);

  /**
   * Salin ke papan klip, lalu tempel ke Google Sheet.
   *
   * Mengunggah berkas ke Google Drive lewat Safari kerap gagal — XLSX maupun
   * CSV sama saja, karena yang bermasalah pengunggahnya, bukan berkasnya.
   * Menempel tidak melewati pengunggah itu sama sekali.
   */
  async function salinUntukSheet() {
    if (!exportRows.length) {
      toast.error(t.nothingToExport);
      return;
    }
    // Teksnya disusun lebih dulu dan disalin tanpa menunggu apa pun: Safari
    // hanya mengizinkan papan klip ditulis selagi ketukan penggunanya masih
    // "hidup", dan penantian sekecil apa pun sudah cukup untuk membatalkannya.
    const teks = copyReceiptRows(exportRows, locale);
    try {
      await navigator.clipboard.writeText(teks);
      toast.success(t.copied);
    } catch {
      // Cara lama, untuk peramban yang menolak papan klip modern.
      try {
        const ta = document.createElement("textarea");
        ta.value = teks;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        if (!ok) throw new Error("gagal");
        toast.success(t.copied);
      } catch {
        toast.error(t.copyFailed);
      }
    }
  }

  async function unduh(kind: "xlsx" | "csv") {
    if (!exportRows.length) {
      toast.error(t.nothingToExport);
      return;
    }
    try {
      if (kind === "xlsx") await exportReceiptXlsx(exportRows, locale);
      else exportReceiptCsv(exportRows, locale);
      toast.success(t.exported);
    } catch (e) {
      // Pembuatan XLSX memuat pustaka tersendiri; CSV tidak butuh apa-apa.
      // Jadi kegagalan di sini selalu punya jalan keluar yang bisa disebutkan.
      toast.error(kind === "xlsx" ? t.xlsxFailed : errorDetail(e).message);
    }
  }

  const totalBytes = useMemo(() => files.reduce((n, f) => n + f.size, 0), [files]);

  const stageLabel = !progress
    ? t.running
    : progress.stage === "compress"
      ? t.stageCompress
      : progress.stage === "engine"
        ? t.stageEngine
        : progress.stage === "server"
          ? t.stageServer
          : progress.stage === "match"
            ? t.stageMatch
            : `${progress.fast === false ? t.stageOcr : t.stagePages} ${progress.page}/${progress.total}`;

  /**
   * Kemajuan keseluruhan 0–1. Jumlah halaman seluruh antrean baru diketahui
   * setelah tiap PDF dibuka, jadi bilah ini menghitung "berkas keberapa" plus
   * posisi halaman di dalamnya — cukup jujur dan tidak pernah mundur.
   */
  const overall = (() => {
    if (!progress) return 0;
    const count = progress.fileCount ?? files.length ?? 1;
    const done = Math.max(0, (progress.fileIndex ?? 1) - 1);
    const within =
      progress.stage === "pages" && progress.total ? (progress.page ?? 0) / progress.total : 0;
    if (progress.stage === "match") return 1;
    return Math.min(1, (done + within) / Math.max(1, count));
  })();

  return (
    <div className="space-y-4">
      {/* ── Unggah ── */}
      <section className="card p-4 sm:p-5">
        <div
          role="button"
          tabIndex={0}
          aria-label={t.drop}
          onClick={() => !busy && inputRef.current?.click()}
          onKeyDown={(e) => {
            if (!busy && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            addFiles(e.dataTransfer.files);
          }}
          className={cn(
            "flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-4 py-8 text-center transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-forest-400",
            drag ? "border-forest-400 bg-forest-50" : "border-line bg-cream/40 hover:border-forest-300 hover:bg-cream/70",
            busy && "pointer-events-none opacity-60",
          )}
        >
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-forest-100 text-forest-700">
            <Upload className="h-6 w-6" />
          </span>
          <p className="mt-3 text-sm font-semibold text-ink">{t.drop}</p>
          <p className="mt-0.5 text-xs text-muted">{t.browse}</p>
          <p className="mt-2 text-[11px] text-faint">{t.hint}</p>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={ACCEPTED_TYPES}
            className="hidden"
            onChange={(e) => {
              addFiles(e.target.files);
              // Dikosongkan supaya memilih berkas yang SAMA lagi setelah
              // dihapus dari daftar tetap memicu onChange.
              e.target.value = "";
            }}
          />
        </div>

        {files.length > 0 && (
          <div className="mt-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted">
                <span className="tabular-nums text-ink">{files.length}</span> {t.files} ·{" "}
                <span className="tabular-nums">{(totalBytes / 1024 / 1024).toFixed(2)} MB</span>
              </p>
              {!busy && (
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => inputRef.current?.click()}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-2 text-xs font-medium text-forest-700 transition-colors hover:bg-forest-50"
                  >
                    <Plus className="h-3.5 w-3.5" /> {t.addMore}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFiles([]);
                      setResult(null);
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-2 text-xs font-medium text-muted transition-colors hover:bg-clay-soft hover:text-clay"
                  >
                    <X className="h-3.5 w-3.5" /> {t.removeAll}
                  </button>
                </div>
              )}
            </div>

            {/* Daftar dibatasi tingginya: 20 berkas tidak boleh mendorong
                tombol prosesnya keluar layar ponsel. */}
            <ul className="max-h-52 space-y-1.5 overflow-y-auto rounded-xl border border-line bg-panel p-2">
              {files.map((f, i) => {
                const sedangDibaca = busy && progress?.file === f.name;
                return (
                  <li
                    key={`${f.name}-${f.size}-${f.lastModified}`}
                    className={cn(
                      "flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors",
                      sedangDibaca && "bg-forest-50",
                    )}
                  >
                    {sedangDibaca ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-forest-600" />
                    ) : (
                      <FileText className="h-4 w-4 shrink-0 text-forest-600" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-sm text-ink">{f.name}</span>
                    <span className="shrink-0 text-xs tabular-nums text-faint">
                      {(f.size / 1024 / 1024).toFixed(2)} MB
                    </span>
                    {!busy && (
                      <button
                        type="button"
                        onClick={() => removeFile(i)}
                        aria-label={`${t.remove}: ${f.name}`}
                        title={t.remove}
                        className="shrink-0 cursor-pointer rounded-lg p-2 text-faint transition-colors hover:bg-clay-soft hover:text-clay"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-center gap-1.5 text-xs text-faint">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-forest-600" />
            {t.privacy}
          </p>
          <Button size="lg" onClick={run} disabled={!files.length || busy} className="w-full sm:w-auto">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackageSearch className="h-4 w-4" />}
            {busy ? stageLabel : t.run}
          </Button>
        </div>

        {busy && (
          <div className="mt-3 space-y-1.5" aria-live="polite">
            <div className="flex items-center justify-between gap-2 text-xs text-muted">
              <span className="min-w-0 truncate">
                {progress?.file && files.length > 1 && (
                  <span className="text-faint">
                    {t.fileCounter} {progress.fileIndex}/{progress.fileCount} ·{" "}
                  </span>
                )}
                {stageLabel}
              </span>
              {progress?.total ? (
                <span className="shrink-0 tabular-nums">
                  {progress.page}/{progress.total}
                </span>
              ) : null}
            </div>
            <Progress
              value={overall * 100}
              className={cn(overall === 0 && "animate-pulse")}
            />
          </div>
        )}
      </section>

      <DiagnosticsPanel diagnostics={diagnostics} />

      {/* ── Sebelum ada hasil: penjelasan singkat cara kerjanya ── */}
      {!result && !busy && diagnostics.length === 0 && (
        <section className="rounded-2xl border border-dashed border-line bg-cream/40 px-5 py-8 text-center">
          <PackageSearch className="mx-auto h-8 w-8 text-faint" />
          <p className="mt-2 text-sm font-semibold text-ink">{t.emptyTitle}</p>
          <p className="mx-auto mt-1 max-w-xl text-xs leading-relaxed text-muted">{t.emptyBody}</p>
          <div className="mx-auto mt-5 grid max-w-3xl gap-3 text-left sm:grid-cols-3">
            {[
              { icon: ScanBarcode, title: t.step1, sub: t.step1s },
              { icon: Smartphone, title: t.step2, sub: t.step2s },
              { icon: ShieldCheck, title: t.step3, sub: t.step3s },
            ].map(({ icon: Icon, title, sub }) => (
              <div key={title} className="rounded-xl border border-line bg-panel p-3">
                <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-forest-100 text-forest-700">
                  <Icon className="h-4 w-4" />
                </span>
                <p className="mt-2 text-xs font-semibold text-ink">{title}</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-faint">{sub}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ── Hasil ── */}
      {result && (
        <>
          <section className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { label: t.pages, value: result.records.length, icon: FileText, tone: "sky" as const },
              { label: t.awbOk, value: result.barcodeConfirmed, icon: ScanBarcode, tone: "matcha" as const },
              { label: t.phoneOk, value: result.phoneMatched, icon: Smartphone, tone: "forest" as const },
              { label: t.review, value: result.reviewCount, icon: CheckCircle2, tone: result.reviewCount > 0 ? ("gold" as const) : ("matcha" as const) },
            ].map(({ label, value, icon: Icon, tone }) => (
              <div key={label} className="card flex items-center gap-3 p-3">
                <span
                  className={cn(
                    "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl",
                    tone === "sky" && "bg-sky-soft text-[#2c5775]",
                    tone === "matcha" && "bg-[#e9f0d8] text-forest-700",
                    tone === "forest" && "bg-forest-100 text-forest-700",
                    tone === "gold" && "bg-gold-soft text-[#8a6512]",
                  )}
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0">
                  <span className="block animate-count-up font-display text-xl font-bold tabular-nums text-ink">
                    {value}
                  </span>
                  <span className="block truncate text-[11px] text-muted">{label}</span>
                </span>
              </div>
            ))}
          </section>

          {/* Dua lapis, bukan satu baris: judul tidak pernah berebut lebar
              dengan tombol. Jumlah tombol berubah-ubah (coba ulang, izin
              receipt.fulfill), jadi bilah aksi dibiarkan membungkus sendiri. */}
          <section className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold text-ink">
                  {t.reviewTitle}
                  {result.fileCount > 1 && (
                    <span className="ml-1.5 font-normal text-faint">
                      · {result.records.length} {locale === "en" ? "pages from" : "halaman dari"}{" "}
                      {result.fileCount} {t.files}
                    </span>
                  )}
                </h2>
                <p className="mt-0.5 max-w-prose text-xs text-muted">{t.reviewLead}</p>
                {/* Cara tiap halaman dibaca menentukan seberapa perlu diperiksa:
                    teks PDF tidak bisa salah baca, hasil OCR bisa. */}
                <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint">
                  {result.textPages > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <FileText className="h-3 w-3 text-forest-600" />
                      {result.textPages} {t.modeText}
                    </span>
                  )}
                  {result.ocrPages > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <ScanText className="h-3 w-3 text-[#8a6512]" />
                      {result.ocrPages} {t.modeOcr}
                    </span>
                  )}
                </p>
              </div>
              {/* Dua keadaan saja: lihat semuanya, atau kerjakan yang tersisa. */}
              <div className="inline-flex shrink-0 self-start rounded-xl bg-sand p-1 sm:self-auto" role="tablist" aria-label={t.reviewTitle}>
                {(["all", "review"] as const).map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    role="tab"
                    aria-selected={filter === opt}
                    onClick={() => setFilter(opt)}
                    className={cn(
                      "cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                      filter === opt ? "bg-panel text-ink shadow-sm" : "text-muted hover:text-ink",
                    )}
                  >
                    {opt === "all" ? t.filterAll : t.filterReview}
                    <span className="ml-1 tabular-nums opacity-70">
                      {opt === "all" ? result.records.length : pendingPages.length}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="card flex flex-col gap-2 p-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
              {/* Aksi yang MENULIS ke pesanan sungguhan berdiri terpisah dari
                  tombol unduhan, dan hanya muncul untuk pemegang receipt.fulfill. */}
              {canFulfill && (
                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                  <Button
                    onClick={() => {
                      // Email ke pembeli WAJIB dicentang sadar SETIAP kali dialog
                      // dibuka. Tanpa reset ini, centang dari run sebelumnya
                      // menempel diam-diam — dan "Ya" berikutnya mengirim ratusan
                      // email yang tidak pernah diminta di run itu.
                      setNotifyBuyer(false);
                      setAskFulfill(true);
                    }}
                    disabled={fulfilling || fulfillItems.length === 0}
                    title={fulfillItems.length === 0 ? t.fulfillNone : undefined}
                    className={cn("whitespace-nowrap", runGlow && "hf-glow-done")}
                  >
                    {fulfilling ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackageCheck className="h-4 w-4" />}
                    {fulfilling
                      ? fulfillProgress
                        ? `${t.fulfilling} ${fulfillProgress.done}/${fulfillProgress.total}`
                        : t.fulfilling
                      : `${t.fulfill} (${fulfillItems.length})`}
                  </Button>
                  {/* Coba-ulang HANYA yang gagal — pengaman preventif, bukan jalur
                      utama: sistemnya sendiri sudah mengulang di dalam run dan
                      memverifikasi balik ke Shopify. Aman ditekan berulang karena
                      idempoten. */}
                  {!fulfilling && fulfillFailed.length > 0 && (
                    <Button variant="outline" onClick={() => void jalankanFulfill(fulfillFailed)}
                      className="whitespace-nowrap border-[#e6c9bd] bg-clay-soft/40 text-[#8c3c1f] hover:bg-clay-soft">
                      <RotateCcw className="h-4 w-4" /> {t.retryFailed}
                      <span className="rounded-full bg-[#8c3c1f] px-1.5 text-[11px] font-semibold tabular-nums text-white">
                        {fulfillFailed.length}
                      </span>
                    </Button>
                  )}
                </div>
              )}
              {/* Blast WhatsApp resi — menggantikan rutinitas ekspor Excel →
                  unggah CSV ke Qontak. Terbuka untuk semua pemegang
                  receipt.view (keputusan pemilik produk). */}
              <Button
                variant="secondary"
                onClick={() => setAskBlast(true)}
                disabled={blastReady === 0}
                className="whitespace-nowrap"
              >
                <MessageCircleMore className="h-4 w-4" />
                {locale === "en" ? "WhatsApp tracking" : "Blast WA resi"} ({blastReady})
              </Button>
              {/* Paling depan: satu-satunya jalur yang tidak melewati
                  pengunggah Google Drive, yang kerap gagal di Safari. */}
              <div className="flex flex-wrap items-center gap-1 sm:ml-auto">
                <Button variant="ghost" size="sm" onClick={salinUntukSheet} className="whitespace-nowrap">
                  <ClipboardCopy className="h-4 w-4" /> {t.copySheet}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => unduh("csv")} className="whitespace-nowrap">
                  <FileDown className="h-4 w-4" /> {t.csv}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => unduh("xlsx")} className="whitespace-nowrap">
                  <FileSpreadsheet className="h-4 w-4" /> {t.xlsx}
                </Button>
              </div>
            </div>
            {/* Bilah kemajuan: scaleX inline (GPU), muncul hanya selagi run. */}
            {fulfilling && fulfillProgress && (
              <div className="hf-progress-track h-1 rounded-full bg-forest-100" aria-hidden>
                <div
                  className="hf-progress-fill h-full rounded-full bg-forest-600"
                  style={{ transform: `scaleX(${fulfillProgress.total ? fulfillProgress.done / fulfillProgress.total : 0})` }}
                />
              </div>
            )}
          </section>

          {/* PANEL PENUTUP — muncul hanya bila setiap halaman sudah punya rumah.
              Nada bahasanya menyatakan SELESAI, dan dua kategori non-kirim
              disebut sebagai keterangan, bukan sebagai sisa pekerjaan. */}
          {semuaBeres && (
            <section className="hf-done-panel mb-4 overflow-hidden rounded-2xl border border-forest-300 bg-gradient-to-br from-forest-50 to-cream/40 p-5">
              <div className="flex items-start gap-4">
                <svg viewBox="0 0 48 48" className="hf-done-ring h-12 w-12 shrink-0" aria-hidden>
                  <circle cx="24" cy="24" r="20" fill="none" stroke="var(--forest-600, #3d5a2e)" strokeWidth="2.5" strokeLinecap="round" />
                  <path d="M15 24.5l6 6 12-12" fill="none" stroke="var(--forest-600, #3d5a2e)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <div className="min-w-0 flex-1">
                  <h3 className="text-lg font-bold text-forest-800">{t.doneTitle}</h3>
                  <p className="mt-0.5 text-sm text-ink-soft">
                    {t.doneSub.replace("{n}", String(tally.total))}
                  </p>

                  <dl className="mt-3 grid gap-1.5 sm:grid-cols-3">
                    {[
                      { n: tally.terkirim, label: t.doneSent, tone: "text-forest-700" },
                      ...(tally.dilewati ? [{ n: tally.dilewati, label: t.doneSkipped, tone: "text-ink-soft" }] : []),
                      ...(tally.luarShopify ? [{ n: tally.luarShopify, label: t.doneOutside, tone: "text-ink-soft" }] : []),
                    ].map((row, i) => (
                      <div
                        key={row.label}
                        className="hf-done-row rounded-xl bg-panel/70 px-3 py-2"
                        style={{ ["--i" as string]: i }}
                      >
                        <dt className={cn("text-xl font-bold tabular-nums", row.tone)}>{row.n}</dt>
                        <dd className="text-xs leading-snug text-ink-soft">{row.label}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              </div>
            </section>
          )}

          {shownRecords.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-forest-200 bg-forest-50/60 px-5 py-10 text-center">
              <CheckCircle2 className="mx-auto h-8 w-8 text-forest-600" />
              <p className="mt-2 text-sm font-semibold text-ink">{t.allClear}</p>
              <p className="mt-1 text-xs text-muted">{t.allClearHint}</p>
            </div>
          ) : (
          <ReviewPanel
            records={shownRecords}
            images={images}
            edits={edits}
            verified={verified}
            onEdit={handleEdit}
            onVerify={onVerify}
            rematch={rematch}
            fulfillResult={fulfillResult}
            checkingPages={checkingPages}
            spotlightPages={spotlightPages}
            blockedInfo={blockedInfo}
            onChooseOrder={(legacyId, page) => setOrderChoice((prev) => ({ ...prev, [legacyId]: page }))}
            onPickOrder={pilihOrder}
            twinInfo={twinInfo}
            onJumpTo={lompatKe}
            canLinkOrder={matchInputsRef.current.size > 0}
            onLookupOrders={lookupOrders}
            onLinkOrder={linkOrder}
            onUnlinkOrder={unlinkOrder}
            claimedBy={claimedBy}
          />
          )}

        </>
      )}

      <ResiBlastSheet open={askBlast} onClose={() => setAskBlast(false)} items={blastItems} />

      {/* Konfirmasi dengan bobot yang sepadan: ini menulis ke pesanan sungguhan
          dan bisa mengirim email ke pembeli. Pilihan emailnya BAWAANNYA MATI —
          mengirim ke puluhan orang tidak bisa ditarik kembali, jadi ia harus
          diminta secara sadar, bukan terjadi karena nilai bawaan. */}
      <ConfirmDialog
        open={askFulfill}
        title={t.fulfillConfirm}
        message={`${t.fulfillBody}\n\n${fulfillItems.length} order.` +
          (fulfillBlocked > 0 ? `\n${fulfillBlocked} ${t.fulfillBlocked}` : "")}
        confirmLabel={t.fulfillGo}
        busy={fulfilling}
        onCancel={() => setAskFulfill(false)}
        onConfirm={() => void jalankanFulfill()}
      >
        {fulfillBlocked > 0 && (
          <Button variant="outline" onClick={tampilkanDitahan} className="mt-3 w-full">
            <PackageSearch className="h-4 w-4" /> {t.showBlocked} ({fulfillBlocked})
          </Button>
        )}
        <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl bg-sand/60 px-3 py-2.5">
          <input
            type="checkbox"
            checked={notifyBuyer}
            onChange={(e) => setNotifyBuyer(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[#3d5a2e]"
          />
          <span className="text-sm text-ink">{t.fulfillNotify}</span>
        </label>
      </ConfirmDialog>
    </div>
  );
}

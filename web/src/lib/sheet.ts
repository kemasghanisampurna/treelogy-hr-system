/**
 * Membaca berkas tabel (CSV / XLSX) di browser menjadi baris sel teks.
 * Dipakai Blast WA untuk unggahan daftar penerima.
 */

// ── CSV ──────────────────────────────────────────────────────────────

/** Pemisah dideteksi dari baris pertama: koma, titik-koma (Excel ID), atau tab. */
function detectDelimiter(firstLine: string): string {
  const counts = [",", ";", "\t"].map((d) => ({ d, n: firstLine.split(d).length - 1 }));
  counts.sort((a, b) => b.n - a.n);
  return counts[0].n > 0 ? counts[0].d : ",";
}

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const delim = detectDelimiter(src.split(/\r?\n/)[0] ?? "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === delim) { row.push(cell); cell = ""; continue; }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      rows.push(row); row = [];
      continue;
    }
    cell += ch;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ── XLSX ─────────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */

function cellText(v: any): string {
  if (v == null) return "";
  if (typeof v === "object") {
    // ExcelJS: hyperlink {text, hyperlink}, rich text {richText:[{text}]}, formula {result}
    if ("richText" in v && Array.isArray(v.richText)) return v.richText.map((p: any) => p.text ?? "").join("");
    if ("text" in v) return cellText(v.text);
    if ("result" in v) return cellText(v.result);
    if (v instanceof Date) return v.toISOString().slice(0, 10);
  }
  return String(v);
}

export async function parseXlsx(buffer: ArrayBuffer): Promise<string[][]> {
  // ExcelJS dimuat saat dibutuhkan saja — bundel utama tidak menanggungnya.
  // Bentuk interop yang sama dengan attendance-xlsx: tergantung bundler, kelasnya
  // ada di `default` atau langsung di namespace — dan tanpa ini QA di Node
  // gagal "Workbook is not a constructor".
  const mod = await import("exceljs");
  const ExcelJS = mod.default ?? (mod as unknown as typeof mod.default);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    const vals: string[] = [];
    // row.values 1-based; kolom kosong di tengah tetap dijaga posisinya.
    const raw = row.values as any[];
    for (let c = 1; c < raw.length; c++) vals[c - 1] = cellText(raw[c]).trim();
    rows[n - 1] = vals;
  });
  // Baris kosong di tengah sheet dilewati ExcelJS dan meninggalkan lubang.
  // Lubangnya diisi [] (bukan dibuang) supaya nomor baris di pratinjau tetap
  // nomor baris yang dilihat orang di Excel.
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

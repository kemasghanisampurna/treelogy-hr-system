# 0002 · Siapa membuka Permintaan Barang, dan siapa melihat semua PR

Tanggal: 2026-12-16 · Status: diterima

## Konteks

Pemilik, 16 Des 2026, dua permintaan berurutan:
1. "untuk dashboard pr buka akses untuk semua orang factory juga", dengan pilihan: lihat semua PR perusahaan.
2. "karyawan farm gausah dibuka menu ini, dan karyawan office itu hanya vanya yg kebuka".

## Keputusan

Akses lewat dua izin RBAC, bukan nama tim atau orang di kode modul:
- `purchase.request`: menu Permintaan Barang, kirim dan batalkan PR sendiri. Tanpa izin ini, API menjawab 403 `purchase_forbidden`.
- `purchase.view_all`: lihat semua PR perusahaan, bukan hanya milik sendiri.

Pemegangnya:
- Tim factory, dari `employees.team` di op `me` (`backend/src/ops.rs`, satu `case` tim; cerminnya `web/src/lib/field-team.ts`),
  seperti `letters.view` untuk tim lapangan.
- Vanya (Purchasing), lewat peran "Karyawan + Purchasing" (migrasi 0113).
- Administrator, yang memegang semua izin.

HRIS meminta `all: true` ke Finance bila pemanggil memegang `purchase.view_all`; Finance tidak tahu soal tim dan mempercayai
server HRIS (ADR 0001).

## Akibat

- Farm dan karyawan office lain tidak melihat menu. Menambah orang cukup lewat Peran & Akses, tanpa mengubah kode.
- Pembatalan tetap hanya oleh pemilik; Finance memeriksa email pemohon.
- Daftar dibatasi 500 PR terbaru tanpa paging. Kalau PR sudah ratusan, perlu paging atau saringan tanggal.
- Asumsi yang belum dikonfirmasi pemilik: Vanya melihat semua PR (dia yang memproses), dan Administrator tetap punya akses.

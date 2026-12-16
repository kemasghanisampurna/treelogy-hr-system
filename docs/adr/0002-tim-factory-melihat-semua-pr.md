# 0002 · Tim factory melihat semua Permintaan Barang

Tanggal: 2026-12-16 · Status: diterima

## Konteks

Pemilik meminta "untuk dashboard pr buka akses untuk semua orang factory juga", dan memilih: lihat semua PR perusahaan.

## Keputusan

Karyawan dengan `employees.team = 'factory'` melihat semua PR perusahaan di `/purchase-requests`. Keputusan ini memakai tim,
bukan peran, sama seperti aturan field team lain (`web/src/lib/field-team.ts`). Satu-satunya tempat aturan ini di kode adalah
`SEES_ALL_TEAM` / `sees_all` di `backend/src/modules/purchasing.rs`. HRIS meminta `all: true` ke Finance; Finance tidak tahu
soal tim dan mempercayai server HRIS (lihat ADR 0001).

## Akibat

- Tim lain tetap hanya melihat PR miliknya. Pembatalan tetap hanya oleh pemilik; Finance memeriksa email pemohon.
- Daftar dibatasi 500 PR terbaru tanpa paging. Kalau PR sudah ratusan, perlu paging atau saringan tanggal.
- Mengganti atau menambah tim berarti mengubah `SEES_ALL_TEAM` dan teks petunjuk `allHint` di island.

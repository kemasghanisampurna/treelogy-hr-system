# Glossary

Istilah HRIS Treelogy seperti dipakai tim. Nama di kode dalam `backticks`.

## Permintaan Barang

- **Permintaan Barang (PR, purchase request)**: karyawan meminta barang ke tim Purchasing. Diisi di HRIS
  (`/purchase-requests`), tetapi **disimpan di Treelogy Finance** (dokumen `purchase_request`, nomor `PR-00001`).
  Status: menunggu Purchasing → sudah dipesan (dengan nomor PO `TRM-n/PO/…`) → atau ditolak (dengan alasan) /
  dibatalkan pemohon. Istilah PO, item, kategori: lihat `GLOSSARY.md` di repo Finance.
- **Pemohon**: karyawan yang masuk ke HRIS; nama, email, dan tim diambil dari sesi, bukan dari isian.
- **Lihat semua PR**: karyawan tim `factory` (dari `employees.team`, bukan peran) melihat semua PR perusahaan di halaman
  Permintaan Barang, dengan saringan Semua / Punya saya. Tim lain hanya melihat PR miliknya. Membatalkan tetap hanya milik sendiri.

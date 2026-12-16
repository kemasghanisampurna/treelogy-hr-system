# Glossary

Istilah HRIS Treelogy seperti dipakai tim. Nama di kode dalam `backticks`.

## Permintaan Barang

- **Permintaan Barang (PR, purchase request)**: karyawan meminta barang ke tim Purchasing. Diisi di HRIS
  (`/purchase-requests`), tetapi **disimpan di Treelogy Finance** (dokumen `purchase_request`, nomor `PR-00001`).
  Status: menunggu Purchasing → sudah dipesan (dengan nomor PO `TRM-n/PO/…`) → atau ditolak (dengan alasan) /
  dibatalkan pemohon. Istilah PO, item, kategori: lihat `GLOSSARY.md` di repo Finance.
- **Pemohon**: karyawan yang masuk ke HRIS; nama, email, dan tim diambil dari sesi, bukan dari isian.
- **Lihat semua PR**: izin `purchase.view_all`. Tim factory (dari `employees.team`) dan peran "Karyawan + Purchasing"
  (Vanya) memegangnya bersama `purchase.request` (menu Permintaan Barang). Farm dan karyawan office lain tidak mendapat menu.
  Membatalkan tetap hanya PR milik sendiri.

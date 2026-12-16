# Permintaan Barang (HRIS → Finance)

Spec lengkap alur PR → PO → jurnal ada di repo Finance: `~/code/Finance-treelogy/.scratch/purchasing/spec.md`
(jawaban Vanya, Desember 2026). Bagian HRIS:

- Karyawan dengan izin `purchase.request` (tim factory dan Vanya, lihat tambahan di bawah) bisa membuat Permintaan Barang (PR): barang dari master item Finance atau ditulis sendiri,
  jumlah, satuan, urgensi (wajib), tanggal dibutuhkan, catatan.
- PR disimpan **di Finance** (dokumen `purchase_request`), bukan di DB HRIS. HRIS hanya jembatan.
- Identitas pemohon (nama, email, tim) diambil dari sesi HRIS (`me`), tidak pernah dari browser.
- HRIS memanggil `POST {FINANCE_INTERNAL_URL}/api/internal/{op}` dengan header `x-internal-key: $HRIS_SHARED_SECRET`
  lewat loopback; nginx Finance menolak `/api/internal/` dari luar.
- Pemohon melihat status: menunggu Purchasing, sudah dipesan (nomor PO TRM-…), ditolak (dengan alasan), dibatalkan;
  dan bisa membatalkan PR yang masih menunggu.

Env baru di `/etc/treelogy-hris/api.env`: `HRIS_SHARED_SECRET` (sama dengan Finance), `FINANCE_INTERNAL_URL` (opsional,
default `http://127.0.0.1:3500`).

## Tambahan 2026-12-16: tim factory melihat semua PR

Permintaan pemilik: "untuk dashboard pr buka akses untuk semua orang factory juga", dengan pilihan **lihat semua PR perusahaan**.
- Karyawan tim `factory` (dari `employees.team`, bukan dari peran) melihat semua PR perusahaan di halaman Permintaan Barang: pemohon, tim, barang, status, nomor PO, alasan tolak.
- Tim lain tetap hanya melihat PR miliknya. (Digantikan tambahan berikut: akses lewat izin.)
- Membatalkan tetap hanya PR milik sendiri yang masih menunggu.
- Ada saringan "Semua / Punya saya" untuk yang melihat semua.

## Tambahan 2026-12-16 (2): akses lewat izin

Pemilik: "karyawan farm gausah dibuka menu ini, dan karyawan office itu hanya vanya yg kebuka".
- Menu dan API memerlukan `purchase.request`; melihat semua PR memerlukan `purchase.view_all`.
- Tim factory mendapat keduanya dari timnya; Vanya (Purchasing) lewat peran "Karyawan + Purchasing"; Administrator memegang semua izin.
- Farm dan karyawan office lain tidak mendapat menu.
- Asumsi, belum dikonfirmasi pemilik: Vanya melihat semua PR karena dia yang memprosesnya; Administrator tetap punya akses.

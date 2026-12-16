# 0001 · Permintaan Barang disimpan di Finance, HRIS hanya jembatan

Tanggal: 2026-12-16 · Status: diterima

## Konteks

Semua karyawan punya akun HRIS, tetapi PR diproses Purchasing dan Finance di aplikasi Finance (database Supabase lain),
tempat PR digabung jadi PO dan dijurnal.

## Keputusan

PR disimpan di Finance. Backend HRIS (`modules/purchasing.rs`) memanggil `POST {FINANCE_INTERNAL_URL}/api/internal/{op}`
lewat loopback dengan `x-internal-key: $HRIS_SHARED_SECRET`, membawa identitas pemohon dari sesi HRIS. Lihat ADR 0002 di
repo Finance.

## Akibat

- Tidak ada tabel PR di HRIS; statusnya selalu dibaca dari Finance.
- Bila Finance mati atau kunci belum dipasang, halaman menampilkan `purchase_finance_offline`; modul HRIS lain tidak terpengaruh.
- Kunci harus sama di `/etc/treelogy-hris/api.env` dan `/etc/treelogy-finance/api.env`.

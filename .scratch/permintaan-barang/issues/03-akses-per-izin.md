# 03: Menu Permintaan Barang lewat izin: factory dan Vanya saja

**What to build:** Pemilik (16 Des 2026): "karyawan farm gausah dibuka menu ini, dan karyawan office itu hanya vanya yg kebuka".
Akses jadi izin RBAC, bukan semua yang login: `purchase.request` (menu + kirim/batal PR) dan `purchase.view_all` (lihat semua PR).
Tim factory mendapat keduanya dari timnya (seperti `letters.view` untuk tim lapangan). Vanya mendapat peran turunan
"Karyawan + Purchasing". Administrator memegang semua izin seperti biasa. Tim farm dan karyawan office lain tidak.

**Blocked by:** 02

**Status:** done

- [x] Izin `purchase.request` dan `purchase.view_all` terdaftar; Administrator memegangnya
- [x] Tim factory mendapat keduanya dari `employees.team` di op `me`
- [x] Peran "Karyawan + Purchasing" = Karyawan + keduanya; Vanya memakainya
- [x] Menu memakai `purchase.request`; tanpa izin itu API menjawab 403 `purchase_forbidden`
- [x] Melihat semua PR ditentukan `purchase.view_all`, bukan nama tim di kode

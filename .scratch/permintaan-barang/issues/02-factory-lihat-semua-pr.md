# 02: Tim factory melihat semua PR perusahaan

**What to build:** Di halaman Permintaan Barang, karyawan tim factory melihat semua PR perusahaan (dengan nama dan tim pemohon), bisa menyaring ke "Punya saya", dan hanya bisa membatalkan PR miliknya. Tim lain tidak berubah. Butuh dukungan Finance (tiket purchasing 09).

**Blocked by:** 01, Finance purchasing 09

**Status:** done

- [x] Backend memakai tim dari sesi: factory meminta semua PR, tim lain hanya miliknya
- [x] Balasan menyertakan `scope` ("all" atau "mine")
- [x] Daftar menampilkan pemohon dan tim bila scope all; saringan Semua / Punya saya
- [x] Tombol Batalkan hanya untuk PR milik sendiri yang masih menunggu

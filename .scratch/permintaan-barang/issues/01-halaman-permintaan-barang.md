# 01 · Halaman Permintaan Barang

**Status:** done
**Label:** ready-for-agent

Irisan vertikal: menu "Permintaan Barang" → form + daftar permintaan saya → Rust `modules/purchasing.rs`
→ Finance `/api/internal/hris.*` → `fin_hris_*` (Finance).

- [x] Tes: pemohon diambil dari sesi, bukan dari body (`submit_args`)
- [x] GET/POST `/api/purchase-requests`, POST `/api/purchase-requests/{id}/cancel`
- [x] Pesan ramah bila Finance tidak tersambung (503), pesan aturan Finance diteruskan (422)
- [x] Halaman + menu (semua karyawan, `dashboard.view`)

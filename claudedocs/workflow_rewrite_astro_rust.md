# Workflow: port penuh HRIS ke Astro + Rust (VPS)

Branch: `rewrite/astro-rust` · Target: `hris.treelogy-services.my.id` · Dibuat 14 Des 2026
Strategi: sistematis, modul demi modul, app Next.js di Vercel tetap jalan sampai cutover.

---

## 0. Kondisi awal (terverifikasi)

| Hal | Kondisi |
|---|---|
| Halaman Next.js | 22 modul di `src/app/(dashboard)`, ±69 route API, 5 job terjadwal |
| Sudah diport | login, kerangka, dashboard (placeholder), Pengajuan Pembayaran |
| Service role | dipakai di ±25 berkas Next: semua cron, lupa sandi, buat akun (`auth.admin.*`), push, bulk absensi, WA blast, ingest Tokopedia |
| Integrasi eksternal | Qontak (WA), SMTP + OTP, VAPID (web push), Tokopedia ingest, Omnichannel, Combined Discount, AI ekstraksi struk |
| Fitur HR A1/A3 | memo Mutia 2 Des; 16 pertanyaan klarifikasi dikirim 4 Des, **jawaban belum masuk** |

Ukuran modul (baris komponen + route API), sebagai patokan beban:

| Modul | Komponen | API | Catatan |
|---|---|---|---|
| attendance | 4239 | 994 | GPS, geofence, selfie, approval, bulk (service role), ekspor |
| receipt-sales | 3103 | 419 | AI ekstraksi, omni tracking |
| wa-blast | 2507 | 308 | Qontak, worker cron |
| inventory | 2195 | 215 | foto (bucket) |
| travel | 1880 | 451 | berkas (bucket), persetujuan |
| employees | 1424 | 314 | buat akun (auth admin), KTP, kontrak |
| tokopedia-reviews | 1394 | 718 | ingest (secret), pull |
| leave | 1170 | 384 | bukti (bucket), saldo, tabungan libur |
| documents | 1066 | 173 | berkas |
| eligible-customers | 885 | 137 | |
| shifts | 878 | 191 | jadwal, template |
| overtime | 832 | 384 | bukti |
| letters | 770 | 170 | foto, admin |
| payroll | 727 (+217 hlm) | 94 | |
| access | 508 | — | peran & izin |
| holidays | 302 | 63 | |
| dashboard | 299 (+362 hlm) | — | |
| profile | 280 | — | |
| super-admin | 177 | 48 | |
| kpi, org-structure | halaman saja | — | |
| notifications | 86 | 17 | + push |

---

## 1. Keputusan arsitektur (harus diputuskan sebelum fase 3)

**D1. Service role key di VPS.** Hal yang tidak bisa lewat RLS: `auth.admin.*` (buat akun, reset
sandi), job lintas pengguna, push ke orang lain.
- Rekomendasi: semua pekerjaan *database* yang butuh hak lebih → fungsi `SECURITY DEFINER` di skema
  privat `hris` yang memeriksa `has_perm()/is_hr()` sendiri (pola `hris.notify`). Service key hanya
  untuk Auth Admin API dan job, disimpan di `/etc/treelogy-hris/api.env` (0600, user `thris`),
  tidak pernah dipakai untuk permintaan biasa.
- ✅ **Diputuskan 14 Des 2026 (pengguna): boleh, hanya untuk Auth Admin & job.** Belum dipasang;
  dipasang di fase 4 saat dibutuhkan.

**D2. Job terjadwal.** Dijalankan di Rust (`tokio` interval + `pg_try_advisory_lock` agar satu kali
jalan), di belakang `JOBS_ENABLED`. **Tetap mati sampai cutover**: kalau Vercel dan VPS sama-sama
jalan, pengingat dan WA terkirim dua kali.

**D3. Web push.** Langganan push terikat ke origin, jadi pengguna VPS butuh langganan sendiri. Tabel
`push_subscriptions` dipakai bersama (kolom endpoint sudah unik); pengirim memakai kunci VAPID yang
sama dengan Vercel supaya satu langganan bisa dikirimi dari server mana pun.

**D4. Sinkron dengan app lama.** Selama paralel, setiap perubahan ke modul yang **sudah** diport di
app Next harus ikut diterapkan di `web/` (contoh: kolom Pembayaran). `main` di-merge ke
`rewrite/astro-rust` tiap selesai satu modul.

**D5. A1/A3 menunggu jawaban HR.** Fondasi yang aman dibangun duluan (lihat fase 2); aturan bisnis
yang bergantung jawaban HR (siapa boleh koreksi, apakah alasan telat wajib, batas menit) dibuat
sebagai pengaturan, bukan kode keras.
- ✅ **Diputuskan 14 Des 2026 (pengguna): bangun fondasi sekarang.** Selesai di fase 2 (migrasi 0095/0096).

---

## 2. Fase & urutan kerja

Pola per modul (wajib untuk setiap fase 2–7):
1. Inventaris route API & query `lib/data.ts` milik modul.
2. Migrasi `hris.<modul>_*`: baca = `SECURITY INVOKER` (RLS), aksi berhak tinggi = `SECURITY DEFINER`
   dengan cek izin eksplisit; kode error = kunci `api-error.ts` yang sudah ada.
3. Daftarkan op di `backend/src/ops.rs`; bucket baru di `storage.rs::BUCKETS`.
4. Salin komponen dari `src/components/<modul>` ke `web/src/components/<modul>`; ganti hanya
   `fetch('/api/...')` → `writeOp/readOp`, `router.refresh()` → baca ulang, unggah → `/api/files`.
5. Halaman `web/src/pages/<modul>.astro`: satu `batch` untuk semua bacaan + cek izin sama dengan Next.
6. Tandai modul di `PORTED` (nav) → menu muncul.
7. Gerbang kualitas: `cargo clippy -D warnings`, `cargo test`, `astro check`, uji SQL sebagai pengguna
   (izin ditolak / data orang lain tidak terlihat), uji paritas di browser (login) terhadap Vercel.
8. `deploy/deploy.sh`, commit ke `rewrite/astro-rust`, perbarui tabel status.

### Fase 1 — Pengerasan kerangka (sekarang)
- [x] 1.1 Daftar `PORTED` di `nav-items.ts`: sidebar, bottom nav, dan redirect hanya untuk modul yang
      sudah ada. Halaman yang belum ada → halaman 404 berbahasa Indonesia dengan tautan ke versi lama.
- [x] 1.2 `web/src/pages/404.astro`.
- [ ] 1.3 Sinkron kit UI (card & scope-tabs ✅ bersama absensi): salin sisa `components/ui/*` (stat-card, progress,
      approval-status, change-decision, otp-input, language-toggle).
- [ ] 1.4 Lonceng notifikasi + halaman notifikasi (tabel `notifications`, RLS milik sendiri) —
      dipakai semua modul.
- Checkpoint: pengguna VPS tidak pernah melihat tautan rusak.

### Fase 2 — Absensi + A1 + A3 (prioritas HR)
- [x] 2.1 Ops baca: rekap hari ini, riwayat, kalender tim, pengaturan, geofence, permintaan approval.
- [x] 2.2 `hris.attendance_clock(p)`: port 1:1 `api/attendance/clock` (hari libur, geofence per tim,
      selfie → bucket `attendance-selfies` (diunggah Rust ke path pilihan DB, upsert, token pengguna),
      di luar area → `clock_approval_requests`). Rute Rust memakai **alamat & jawaban yang sama** dengan
      Next (`/api/attendance/*`, `_status` → HTTP status), jadi komponen & antrean offline tak diubah.
- [x] 2.3 Approval clock (`approvals`), pengaturan (`settings`), ekspor (`export`).
- [x] 2.4 `hris.attendance_bulk` SECURITY DEFINER + cek `has_perm('attendance.manage')` (menggantikan admin client).
- [x] 2.5 **A3 fondasi — riwayat koreksi tanpa menimpa data asli**: tabel `attendance_revisions`
      (append-only) diisi **trigger** `AFTER UPDATE OR DELETE` di `attendance`: menyimpan baris lama,
      pelaku (`auth.uid()`), waktu, alasan (`hris.reason` dari `set_config`). Karena trigger, perubahan
      dari app Vercel **juga** tercatat. UI: lencana "dikoreksi" + panel riwayat di detail absensi.
- [x] 2.6 **A1 — alasan telat**: kolom `attendance.late_reason`; diisi dari catatan approval saat
      disetujui (sekarang hilang setelah pending) dan dari input opsional saat clock-in telat.
      Ditampilkan di detail, riwayat, dan ekspor. Wajib/tidaknya = pengaturan (`attendance_settings`).
      Clock-in tidak pernah ditolak karena alasan kosong (antrean offline membuang balasan 4xx);
      kartu "Alasan telat" muncul setelahnya (`hris.attendance_set_late_reason`, ≤7 hari).
- [x] 2.7 Kamera, peta geofence, jam sinkron: komponen klien disalin apa adanya.
- Checkpoint: clock-in dari HP di VPS tercatat sama persis seperti di Vercel; koreksi HR muncul di riwayat.
- Menunggu HR: alur pengajuan koreksi oleh karyawan (A3 tahap 2), aturan batas menit.
- Status 14 Des 2026: dideploy; semua fungsi diuji di DB sebagai karyawan & HR (transaksi di-rollback);
  **uji login di browser belum** (butuh pengguna masuk). `GOOGLE_MAP_API_KEY` untuk peta geofence HR
  belum diisi di `/etc/treelogy-hris/web.env`.
- Perbaikan ikut: clock-out hari libur saat pengajuan masih menunggu HR kini menyimpan `clock_out_at`
  (di Next update itu ditolak RLS diam-diam).

### Fase 3 — Cuti, lembur, shift, hari libur, tabungan libur (+ B2)
- [x] leave (bukti → bucket), overtime (bukti), shifts & jadwal/template, holidays, tabungan. (0100, 0101)
- [x] B1 sudah ada (alasan tolak wajib) — pastikan ikut terport.
- [ ] (menunggu jawaban HR) B2 batas waktu persetujuan + eskalasi: kolom `due_at` + job eskalasi (aktif saat cutover, D2).

### Fase 4 — Orang & akses
- [x] profile, employees (buat akun → Auth Admin, KTP, kontrak + `contracts/doc`), org-structure,
      access (peran & izin), super-admin, users.
- [x] Lupa sandi (OTP via SMTP) di Rust: `auth/forgot/*`, rate limit nginx.
- [x] Push: `push/subscribe`, pengirim VAPID di Rust, `hris.notify` ikut mengirim push lewat antrean.

### Fase 5 — Payroll & KPI
- [x] payroll (217 baris halaman + komponen), kpi.

### Fase 6 — Dokumen & aset
- [x] travel, documents, letters, inventory — tiap bucket masuk `BUCKETS`.

### Fase 7 — Penjualan & integrasi
- [x] receipt-sales (ekstraksi AI, omni tracking), eligible-customers, tokopedia-reviews (ingest
      dengan secret), wa-blast (Qontak). Secret di `api.env`.

### Fase 8 — Job & dashboard
- [x] Job Rust: cleanup-storage, contract-reminders, clock-reminders, holiday-greetings,
      wa-blast-worker (eskalasi B2 menyusul). `JOBS_ENABLED=false` sampai cutover.
- [x] Dashboard sungguhan (362 baris halaman Next) + `nav-counts`.

### Fase 9 — Cutover
- [ ] Checklist di `claudedocs/cutover-checklist.md` (ganti `rewrite-astro-rust.md`); uji paritas semua modul; matikan cron Vercel, nyalakan
      `JOBS_ENABLED`; arahkan pengguna; Vercel jadi cadangan baca-saja 2 minggu.

---

## 3. Ketergantungan

```
F1 kerangka ─┬─> F2 absensi ──> F3 cuti/lembur/shift ──┐
             ├─> F4 orang & akses (D1) ─> push ────────┼─> F8 job & dashboard ─> F9 cutover
             ├─> F5 payroll/KPI                        │
             ├─> F6 dokumen & aset                     │
             └─> F7 integrasi (secret) ────────────────┘
```
F2–F7 tidak saling bergantung kecuali lewat F1 (kit UI, notifikasi); urutan mengikuti prioritas HR.

## 4. Risiko

| Risiko | Mitigasi |
|---|---|
| Kirim ganda (WA, pengingat) saat paralel | job mati sampai cutover (D2) |
| App lama berubah, port tertinggal | D4: merge `main` per modul, daftar modul ported |
| Aturan izin berbeda antara app | logika di SQL + RLS yang sama; uji "orang lain tidak terlihat" per modul |
| Service key bocor | hanya di `api.env` 0600, hanya Auth Admin & job |
| A1/A3 berubah setelah jawaban HR | fondasi berbasis trigger & pengaturan, aturan bisnis dapat diubah tanpa migrasi data |

# Rewrite HRIS: Next.js → Astro + Rust

Live (paralel): **https://hris.treelogy-services.my.id** · App lama tetap jalan di
https://treelogy-hr-system.vercel.app sampai cutover.

```
browser ──► nginx (TLS) ──► /api/*  ──► Rust API (Axum, 127.0.0.1:3450) ──► Supabase Postgres (pooler 6543, hris_app)
                       └──► lainnya ──► Astro SSR  (Node, 127.0.0.1:3460) ──► Rust API (loopback)
```

## Prinsip

- **Satu database.** Kedua app memakai Supabase `treelogy-hr-system` yang sama. Tidak ada migrasi data.
- **RLS yang sama.** Rust menjalankan setiap request sebagai user yang login lewat
  `public.hris__api(claims, sql, args)` (migration 0091): `SET LOCAL ROLE authenticated` +
  `request.jwt.claims`. Semua policy, `has_perm()`, `is_hr()` yang sudah ada tetap berlaku — tidak
  ada aturan akses yang ditulis ulang di Rust.
- **URL halaman sama** dengan app lama (`/dashboard`, `/attendance`, …) supaya bookmark & PWA aman.
- **Shell = HTML dari server.** Hanya bagian interaktif yang jadi React island. Komponen React lama
  dipakai ulang sebagai island (ganti `next/link` → `<a>`, `next/navigation` → `window.location`).
- **Operasi = SQL bernama** di `backend/src/ops.rs` (pola Finance): `GET/POST /api/q/{op}` baca,
  `POST /api/x/{op}` tulis, `POST /api/batch` beberapa baca sekaligus.
- **Job terjadwal mati** (`JOBS_ENABLED=false`) sampai cutover, supaya email/WA tidak terkirim dua kali.

## Status

| Bagian | Status |
|---|---|
| Fondasi Rust (auth cookie HttpOnly, gateway DB, batch, CSRF, kompresi) | ✅ |
| Fondasi Astro (layout, sidebar, drawer, bottom nav, login, gate) | ✅ |
| Deploy VPS (systemd, nginx, TLS, `deploy/deploy.sh`) | ✅ |
| Dashboard | ⏳ placeholder |
| Pengajuan Pembayaran (daftar, Excel view, ekspor xlsx, form + unggah lampiran, revisi, persetujuan dinas 2 tahap, tandai lunas + via) | ✅ 14 Des 2026, perlu uji login |
| Absensi (clock-in/out + selfie + geofence + antrean offline, di luar area & hari libur → approval HR, edit massal, pengaturan, ekspor xlsx) + **A1** alasan telat + **A3** riwayat koreksi | ✅ 14 Des 2026, perlu uji login |
| Proxy berkas privat `/api/files/{bucket}` (unggah ≤25 MB & buka via signed URL, token pengguna, tanpa service key) | ✅ bucket `payment-files` |

## Urutan port modul (usulan)

1. **Absensi** (clock-in GPS, riwayat, rekap, approval) — sekaligus fitur HR **A1** (alasan telat
   tersimpan & tampil) dan **A3** (koreksi absensi tanpa menimpa data asli)
2. Cuti & izin, lembur, jadwal/shift, hari libur, tukar libur — plus **A2**, **B1**, **B2**
3. Profil, karyawan, struktur organisasi, peran & akses, super admin, notifikasi + push
4. Payroll, KPI
5. Pengajuan pembayaran, perjalanan dinas, dokumen, surat keluar, inventaris
6. Receipt sales, pelanggan eligible, WA blast, review marketplace
7. Job terjadwal (reminder kontrak, clock reminder, holiday greetings, cleanup storage, WA worker)

Setiap modul: SQL ops + halaman Astro + island → deploy → uji paralel dengan app lama.

Catatan Pengajuan Pembayaran:
- Logika ada di fungsi `hris.payment_*` (migrasi 0094, skema privat `hris`, SECURITY INVOKER → RLS
  dan trigger `payment_paid_guard` tetap berlaku). Notifikasi lonceng lewat `hris.notify*`
  (SECURITY DEFINER). Kode error sama dengan app lama (`self_approval`, `not_payable_yet`, …).
- Belum: web push (menunggu modul notifikasi). Tautan lampiran di ekspor Excel butuh login
  (di Vercel memakai tautan HMAC tanpa login).
- nginx: blok `location /api/files/` dengan `client_max_body_size 26m` sudah dipasang manual di server.

Catatan Absensi:
- Rute Rust `backend/src/attendance.rs` menjawab di alamat Next (`/api/attendance/clock|approvals|bulk|
  settings|export|photo`) dengan body & status yang sama; logika di `hris.attendance_*` /
  `hris.clock_approval_decide` (migrasi 0095, 0096). Komponen disalin apa adanya; `useRouter` diganti
  shim `web/src/lib/router.tsx` (refresh = muat ulang `attendance.page`). `ClockSync` ada di layout.
- CSRF kini juga menerima `Sec-Fetch-Site: same-origin` (fetch bawaan komponen tanpa header khusus).
- A3: trigger `attendance_audit` mencatat setiap UPDATE/DELETE, **juga dari app Vercel**.

## Checklist cutover (setelah semua modul selesai)

- [ ] Isi secret yang tidak bisa ditarik dari Vercel (ditandai *sensitive*): `SUPABASE_SERVICE_ROLE_KEY`,
      `VAPID_PRIVATE_KEY`, `CLIENT_ID_QONTAK`, `CLIENT_SECRET_QONTAK`, `OMNICHANNEL_TRACKING_SECRET`
      → `/etc/treelogy-hris/api.env` di VPS
- [ ] Pindahkan URL pg_cron yang masih menunjuk `treelogy-hr-system.vercel.app`
      (wa-blast-worker di 0088, clock-reminders, holiday-greetings) ke domain baru
- [ ] Matikan cron Vercel (`vercel.json`), nyalakan `JOBS_ENABLED=true`
- [ ] Tambah domain baru ke Supabase Auth redirect URLs (lupa sandi)
- [ ] Umumkan ke karyawan: login ulang + pasang ulang PWA + izinkan notifikasi lagi (push terikat domain)
- [ ] Redirect `treelogy-hr-system.vercel.app` → domain baru, lalu matikan project Vercel

## Menjalankan lokal

```bash
node scripts/make-db-credentials.mjs     # sekali: password hris_app → backend/.env (lalu jalankan SQL yang dicetak)
cd backend && cargo run                  # API :8788  (COOKIE_SECURE=false di backend/.env)
cd web && npm run dev                    # web :4322, /api diproksikan ke :8788
```

Deploy: `deploy/deploy.sh` (pertama kali `--setup`). Rollback API ada di output skrip.

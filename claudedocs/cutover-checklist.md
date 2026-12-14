# Checklist cutover: Next.js (Vercel) → Astro + Rust (VPS)

Status per 14 Des 2026 (commit 32b653b, branch `rewrite/astro-rust`):
- **Port:** 20 halaman sudah diport dan live paralel di https://hris.treelogy-services.my.id.
  Menu Pelanggan Eligible dan Review Marketplace sengaja dihapus dari aplikasi VPS (14 Des 2026,
  migrasi `0110`). Tabel dan datanya tetap ada untuk aplikasi Next.
- **Data:** satu database Supabase dipakai oleh kedua aplikasi.
- **Job:** job terjadwal di VPS masih **mati** (`JOBS_ENABLED=false`), jadi Vercel dan pg_cron yang
  menjalankannya.

Cutover = memindahkan pengguna dan job ke VPS, lalu menghapus Vercel sepenuhnya. Kerjakan berurutan.

## A. Uji penerimaan (sebelum cutover, oleh pengguna)
- [ ] Login di VPS dengan akun HR dan akun karyawan biasa.
- [ ] Coba tiap menu: absensi (clock in/out + selfie), cuti, lembur, pembayaran, karyawan,
      payroll, perjalanan dinas, dokumen, surat, inventaris, receipt sales, WA blast.
- [ ] Bandingkan angka dashboard dan payroll dengan aplikasi Next untuk periode yang sama.
- [ ] Laporkan bug. Perbaikan di-deploy dengan `deploy/deploy.sh`.

## B. Rahasia di server (`/etc/treelogy-hris/api.env`, 0600)
Nama sama persis dengan environment Vercel. Nilainya disalin dari Vercel oleh pengguna.
Cara termudah, dari laptop:
1. `deploy/env.sh init` membuat `vps-api.env` dan `vps-web.env` di root project (di-gitignore), berisi link
   sumber tiap nilai.
2. Isi nilainya, lalu jalankan `deploy/env.sh push`. Hanya baris yang terisi yang dikirim, lalu
   kedua layanan di-restart.
3. `deploy/env.sh check` menampilkan variabel yang sudah dan belum ada di server (nama saja).

| Variabel | Dipakai untuk |
|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | buat akun karyawan, reset sandi (juga pengaman kode lupa sandi), bersih-bersih storage, hapus foto surat lama, berkas singgah receipt, lampiran pembayaran |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | web push. Kunci baru dari `deploy/env.sh keys` (domain berubah, jadi langganan lama tidak terbawa) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | e-mail lupa sandi, pengingat kontrak, ucapan libur |
| `STORE_NAME`, `ADMIN_API_KEY` | Shopify: receipt sales |
| `CLIENT_ID_QONTAK`, `CLIENT_SECRET_QONTAK` | WA blast |
| `OMNICHANNEL_TRACKING_SECRET` | pelacakan omnichannel |
| `FILE_LINK_SECRET` | tautan lampiran pembayaran tanpa login. Dibuat oleh `deploy/env.sh keys`; jangan diganti setelah dipakai |

Tidak dipakai di VPS: `OTP_SECRET`, `APP_ORIGIN`, `OMNICHANNEL_API_URL` (tidak ada di Vercel; nilai
bawaannya dipakai), `CRON_SECRET` (job berjalan di dalam API; pg_cron memakai `cron_secrets`).

Di `/etc/treelogy-hris/web.env`: `GOOGLE_MAP_API_KEY` dan `NEXT_PUBLIC_VAPID_PUBLIC_KEY`. Setelah
mengisi, jalankan `sudo systemctl restart treelogy-hris-web`.

## C. Lepas total dari Vercel
Target: https://hris.treelogy-services.my.id berdiri sendiri. Project Vercel dihapus di akhir.
Aplikasi VPS sendiri tidak memanggil Vercel. Yang masih bergantung ke Vercel (dicek 14 Des 2026):
- **pg_cron 1/3/4** (clock-reminders, holiday-greetings, wa-blast-worker) memanggil
  `treelogy-hr-system.vercel.app`.
- **Crons di `vercel.json`** (cleanup-storage, contract-reminders) berjalan di Vercel.
- **28 langganan push** di `push_subscriptions` dibuat di domain Vercel dengan kunci VAPID lama.
- **Mesin luar ingest ulasan Tokopedia** memanggil Vercel. Fitur ini tidak ada di VPS, jadi
  hentikan mesinnya.
- **Tautan lampiran di file Excel lama** mengarah ke domain Vercel dan ikut mati. Ekspor ulang
  dari VPS bila masih dibutuhkan.
- **Alamat yang dihafal pengguna / PWA terpasang:** `treelogy-hr-system.vercel.app` (tidak ada
  domain kustom).

### C1–C2. Dikerjakan 14 Des 2026 (08:00–08:25 UTC)
- [x] Env lengkap di `/etc/treelogy-hris/{api,web}.env`:
      - Kunci VAPID dan `FILE_LINK_SECRET` dibuat baru.
      - `OMNICHANNEL_TRACKING_SECRET` = `MANUAL_TRACKING_SECRET` milik layanan omnichannel
        (`/etc/treelogy/env`).
      - Service key diambil dari `.env.local` proyek Next.
- [x] Langganan push lama (28) dicadangkan ke `hris.cutover_backup_push_subscriptions`, lalu
      dihapus. Karyawan mengaktifkan notifikasi lagi di domain baru.
- [x] pg_cron 1/3/4 dihentikan; perintahnya dicadangkan di `hris.cutover_backup_cron`.
- [x] Migrasi `0107z_schema_push_outbox` diterapkan.
- [x] `JOBS_ENABLED=true`. Job pengingat absen sempat gagal karena statement tertukar di pooler;
      sudah diperbaiki (`Db::system` kini memakai protokol simple query).
- [x] Vercel:
      - Produksi diganti situs pengalih: semua alamat diarahkan (307) ke
        https://hris.treelogy-services.my.id.
      - `/sw.js` diganti service worker yang melepas dirinya sendiri, untuk PWA lama.
      - Cron Vercel tidak ada lagi di deployment ini.
      - Sambungan GitHub diputus, jadi push ke `main` tidak men-deploy apa pun.
- [x] Mesin ingest ulasan Tokopedia: tidak aktif sejak 24 Agu 2026, tidak ada yang perlu dimatikan.
- [ ] Supabase → Authentication → URL Configuration: ganti Site URL ke domain VPS (manual,
      lewat dashboard).

### C3. Setelah 1–2 minggu stabil
1. [ ] Hapus project Vercel. Ini juga memutus deploy otomatis dari GitHub `main`.
2. [ ] Opsional: gabungkan branch `rewrite/astro-rust` ke `main`, karena kode Next tidak dipakai lagi.

## D. Rollback (selama project Vercel belum dihapus)
- **App Next:**
  - Di Vercel → Deployments, *Promote to Production* deployment Next terakhir (sebelum 14 Des).
  - Sambungkan ulang Git (Settings → Git).
- **Job:**
  - `JOBS_ENABLED=false`.
  - Jadwalkan ulang dari `hris.cutover_backup_cron`
    (`select cron.schedule(jobname, schedule, command) from hris.cutover_backup_cron`).
- **Push:** isi ulang langganan dari `hris.cutover_backup_push_subscriptions`. Langganan ini hanya
  berguna dengan kunci VAPID lama di Vercel.
- **Binary API:** `deploy.sh` menyimpan `.prev`.

## E. Celah paritas
Ditutup 14 Des 2026:
- **Ekstraksi PDF di server** (`/api/receipt-sales/extract`): Rust meneruskan PDF ke
  `/internal/pdf-text` di layanan web (Node), yang menjalankan kode Next yang sama (pdf.js +
  `lib/receipt`). nginx menjawab 404 untuk `/internal/`.
- **Foto surat lama** yang diganti dihapus dengan service key, seperti Next.
- **URL `/api/cron/{job}`** tersedia (GET/POST) untuk tiga job yang dipanggil pg_cron:
  clock-reminders, holiday-greetings dan wa-blast-worker, dengan token `cron_secrets`
  (migrasi `0108_hris_cron`). contract-reminders dan cleanup-storage hanya dijalankan penjadwal. `holiday-greetings?dry=1&date=YYYY-MM-DD` bisa dipakai
  untuk uji. Saat cutover, pg_cron 1/3/4 boleh diarahkan ke URL VPS sebagai ganti dimatikan, asalkan
  `JOBS_ENABLED` tetap `false`; job yang sedang berjalan tidak dimulai dua kali.
- **Tautan lampiran pembayaran** bertanda tangan (`/api/payment-requests/file?path=&t=`), bisa
  dibuka tanpa login seperti Next, dengan kunci `FILE_LINK_SECRET` yang sama.
- **Kirim/ulang WA blast** langsung menguras antrean, seperti `after(() => runDrain())` di Next.
  Ini hanya berjalan bila kredensial Qontak terisi. Lease database mencegah tabrakan dengan worker
  Next.

- **Detail slip gaji** kini butuh `payroll.process` atau `payroll.salary` untuk slip orang lain, di
  kedua aplikasi (Next: commit b4261eb di `main`; VPS: migrasi `0109_hris_payslip_salary`).

Masih terbuka:
- **B2** (tenggat persetujuan + eskalasi) belum dibangun, menunggu jawaban HR.

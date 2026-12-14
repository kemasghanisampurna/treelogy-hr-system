# Checklist cutover: Next.js (Vercel) → Astro + Rust (VPS)

Status per 14 Des 2026 (commit 32b653b, branch `rewrite/astro-rust`):
- **Port:** 20 halaman sudah diport dan live paralel di https://hris.treelogy-services.my.id.
  Menu Pelanggan Eligible dan Review Marketplace sengaja dihapus dari aplikasi VPS (14 Des 2026,
  migrasi `0110`). Tabel dan datanya tetap ada untuk aplikasi Next.
- **Data:** satu database Supabase dipakai oleh kedua aplikasi.
- **Job:** job terjadwal di VPS masih **mati** (`JOBS_ENABLED=false`), jadi Vercel dan pg_cron yang
  menjalankannya.

Cutover = memindahkan pengguna dan job ke VPS, lalu mematikan Vercel. Kerjakan berurutan.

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
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | web push (kunci **sama** dengan Vercel agar langganan lama tetap berlaku) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | e-mail lupa sandi, pengingat kontrak, ucapan libur |
| `STORE_NAME`, `ADMIN_API_KEY` | Shopify: receipt sales |
| `CLIENT_ID_QONTAK`, `CLIENT_SECRET_QONTAK` | WA blast |
| `OMNICHANNEL_TRACKING_SECRET` | pelacakan omnichannel |
| `FILE_LINK_SECRET` | tautan lampiran pembayaran tanpa login (**sama** dengan Vercel agar tautan lama tetap berlaku) |

Tidak dipakai di VPS: `OTP_SECRET`, `APP_ORIGIN`, `OMNICHANNEL_API_URL` (tidak ada di Vercel; nilai
bawaannya dipakai), `CRON_SECRET` (job berjalan di dalam API; pg_cron memakai `cron_secrets`).

Di `/etc/treelogy-hris/web.env`: `GOOGLE_MAP_API_KEY` dan `NEXT_PUBLIC_VAPID_PUBLIC_KEY`. Setelah
mengisi, jalankan `sudo systemctl restart treelogy-hris-web`.

## C. Hari cutover (berurutan, ±15 menit)
1. [ ] Terapkan migrasi `supabase/migrations/0107z_schema_push_outbox.sql`. Isinya tabel
       `push_outbox` plus trigger di `notifications`; baris yang ditulis Next dilewati.
2. [ ] Matikan job pg_cron yang memanggil Vercel:
       ```sql
       select cron.alter_job(1, active := false); -- clock-reminders  (*/5 * * * *)
       select cron.alter_job(3, active := false); -- holiday-greetings (0 23 * * *)
       select cron.alter_job(4, active := false); -- wa-blast-worker  (* * * * *)
       ```
3. [ ] Hapus `crons` dari `vercel.json` di `main` (cleanup-storage, contract-reminders), atau
       matikan project Vercel. Langkah ini men-deploy main, jadi lakukan sengaja.
4. [ ] Di `/etc/treelogy-hris/api.env`, set `JOBS_ENABLED=true`, restart API, lalu periksa log
       `journalctl -u treelogy-hris-api -f`: job harus terjadwal tanpa error.
5. [ ] Arahkan pengguna ke domain VPS. Pilih salah satu:
       (a) bagikan URL baru dan pasang redirect dari Vercel, atau
       (b) pindahkan domain lama ke VPS (DNS + `certbot`).
       Untuk PWA yang sudah terpasang, pengguna perlu memasang ulang dari domain baru.
6. [ ] Pantau 1–2 hari: log API/web, notifikasi lonceng/push, absensi masuk, dan WA blast terkirim.

## D. Rollback
- **Job:** set `JOBS_ENABLED=false`, lalu aktifkan lagi pg_cron 1/3/4 (`active := true`) dan crons
  Vercel.
- **Pengguna:** kembalikan URL/DNS ke Vercel. Datanya sama, jadi tidak ada migrasi balik.
- **Binary API:** `deploy.sh` menyimpan `.prev` (lihat output health di akhir deploy).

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

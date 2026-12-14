# Panduan port modul Next.js → Astro + Rust

Brief bersama untuk setiap port modul di branch `rewrite/astro-rust`. Repo:
`/Users/kemasghani/orca/workspaces/treelogy-hr-system/HRIS-Treelogy`. Sumber kebenaran adalah
aplikasi Next.js yang masih live di Vercel (`src/`). Port harus **paritas penuh**: perilaku,
teks UI, kode error, status HTTP, notifikasi, dan izin yang sama.

## Arsitektur singkat

- **Rust API** (`backend/`, Axum). Semua akses DB lewat `public.hris__api(claims, sql, args)`:
  - Fungsi ini menyetel `request.jwt.claims` dan `SET LOCAL ROLE authenticated`, jadi setiap query
    berjalan **sebagai pengguna**, dan RLS serta `has_perm()`/`is_hr()` tetap berlaku.
  - Satu *operation* = nama + satu statement SQL yang menerima `$1 jsonb` dan mengembalikan satu
    jsonb (lihat `backend/src/ops.rs`: `read(...)`, `write(...)`).
- **Modul** = satu berkas `backend/src/modules/<m>.rs` berisi:
  - `pub static OPS: &[Op]`;
  - `pub fn routes() -> Router<AppState>` yang **mereplikasi route handler Next** di alamat yang
    sama (`/api/leave`, `/api/leave/proof`, …), dengan body, status, dan `{ "error": "<kode>" }`
    yang sama. Dengan begitu komponen yang disalin bekerja tanpa diubah.
  - Helper ada di `crate::compat`:
    - `run`/`answer`: menjalankan op; field `_status` di balasan SQL menjadi HTTP status lalu
      dibuang.
    - `reply`, `error`, `fail`, `query_args`.
    - `open_signed`: rute berkas `?path=` → redirect ke signed URL.
- **Contoh lengkap yang sudah jadi:** modul Absensi.
  - `supabase/migrations/0095_hris_attendance.sql` dan `0096_*`
  - `backend/src/modules/attendance.rs`
  - `web/src/islands/Attendance.tsx`
  - `web/src/pages/attendance.astro`
  - `web/src/components/attendance/*`

  Juga modul Pembayaran: `0094_hris_payment_ops.sql`, op `payment.*` di `ops.rs`,
  `web/src/islands/PaymentRequests.tsx`. **Baca contoh ini dulu.**
- **Web** (`web/`, Astro 5 SSR + React islands).
  - Halaman `web/src/pages/<route>.astro`: cek izin seperti halaman Next (redirect ke `/dashboard`),
    lalu ambil data dengan **satu** read op `<modul>.page` (atau `batch`) lewat
    `query(Astro.locals, op, args)` dari `@/lib/api`. `Astro.locals.me` bertipe `Me`; pakai
    `can(me, "<izin>")` dari `@/lib/types`.
  - Island `web/src/islands/<Nama>.tsx`: membungkus `LocaleProvider` + `ToastProvider` +
    `RefreshProvider` (`@/lib/router`). `refresh` = muat ulang op `.page` lewat `readOp` dari
    `@/lib/client`.
  - Komponen Next disalin **apa adanya** ke `web/src/components/<modul>/`. Hanya yang wajib yang
    diubah:
    - hapus `"use client"`;
    - `next/navigation` → `@/lib/router` (sudah ada `useRouter` dengan `refresh/push/replace`;
      kalau perlu `usePathname`/`useSearchParams`, buat helper lokal di berkas island atau
      komponen modul Anda);
    - `next/link` → `<a>`;
    - `next/image` → `<img>`.
  - Data dibentuk persis seperti mapper Next (`src/lib/data.ts`: `mapLeave`, `mapEmployee`, …):
    camelCase, tipe dari `@/lib/types` (sudah berisi **semua** tipe Next). SQL bisa membangunnya
    dengan `jsonb_build_object` (lihat `hris.attendance_json`).
  - Kit UI (`web/src/components/ui/*`) dan lib client-safe (`web/src/lib/*`) sudah disalin lengkap
    dari Next. Upload: `prepareFileForBucket(bucket, folder, file)` dari `@/lib/upload` →
    `POST /api/files/{bucket}?folder=`.
  - Bucket terdaftar di `backend/src/storage.rs` `BUCKETS`: payment-files, leave-proofs,
    overtime-proofs, travel-files, letter-files, contract-docs, ktp-photos, inventory-photos
    (`items`), company-documents (`files`).

## Database (Supabase project `xdeatdtzigbzfzksyxcm`, PRODUKSI)

- Migrasi Anda: `supabase/migrations/<NNNN>_hris_<modul>.sql`. Nomornya ditentukan di brief; kalau
  butuh lebih dari satu berkas, pakai `<NNNN>b_…`, `<NNNN>c_…`.
- Logika di fungsi skema privat `hris`:
  - `language plpgsql|sql`, `set search_path = ''`, semua nama ber-skema (`public.x`).
  - Default **SECURITY INVOKER** supaya RLS tetap berlaku.
  - **SECURITY DEFINER** hanya bila Next memakai admin client (`createAdminClient`/service role),
    dan fungsi itu **wajib** mengulang cek izin Next (`public.has_perm('x')`, `public.is_hr()`, …).
  - Akhiri dengan `revoke all on function … from public, anon; grant execute … to authenticated;`.
- Balasan non-200: `jsonb_build_object('_status', 4xx, 'error', '<kode sama dengan Next>', …)`.
  `raise exception` hanya untuk aturan bisnis yang di Next memang jadi 422/500.
- Notifikasi lonceng: `hris.notify(uuid[] employee_ids, type, tone, title, body, href)`,
  `hris.notify_perm(perm, type, title, body, href, exclude_employee)`,
  `hris.notify_hr(requester_employee, type, title, body, href)` (semuanya sudah ada). Teks harus
  sama dengan `src/lib/notify.ts` / pemanggil di Next. Push belum ada (modul platform); cukup
  lonceng.
- Helper yang sudah ada:
  - `hris.wita(ts)`, `hris.wita_minutes(ts)`, `hris.wita_hhmm(ts)`, `hris.fmt_date(date)`
    ("05 Des 2026"), `hris.clock_minutes(text)`, `hris.distance_m(...)`;
  - `hris.rupiah(numeric)`, `hris.my_name()`;
  - `hris.adjust_tabungan(emp, delta)` (DEFINER, khusus HR), `hris.record_off_day_overtime(...)`.

  Cek dulu dengan
  `select proname from pg_proc where pronamespace='hris'::regnamespace` sebelum membuat yang baru.
  Jangan `create or replace` fungsi milik modul lain.
- **Boleh diterapkan sendiri** (`mcp__claude_ai_Supabase__apply_migration`): migrasi yang **hanya**
  berisi `create or replace function hris.*`, grant/revoke, dan komentar.
- **DILARANG diterapkan sendiri**: perubahan tabel/kolom/index/policy/trigger/enum di `public`,
  dan `update/insert/delete` data. Tulis di berkas migrasi terpisah (`<NNNN>z_schema_….sql`), jangan
  diterapkan, dan laporkan.
- Uji fungsi sebagai pengguna nyata **tanpa meninggalkan data**. Pola wajib: blok `DO` yang diakhiri
  `raise exception 'RESULT %', out;`, sehingga semua di-rollback dan hasilnya terbaca di pesan error:

  ```sql
  do $$ declare out jsonb := '{}'; begin
    perform set_config('request.jwt.claims', json_build_object('sub','<profile id>','role','authenticated')::text, true);
    set local role authenticated;
    out := out || jsonb_build_object('x', hris.leave_create('{...}'));
    reset role;  -- ganti ke pengguna lain: set_config claims lagi + set local role authenticated
    raise exception 'RESULT %', out;
  end $$;
  ```

  Cari id pengguna uji dari `public.profiles` (peran admin/hr vs karyawan biasa, `employee_id`
  tidak null). Uji jalur sukses, jalur izin ditolak, dan validasi. Jangan pernah mengirim pesan/WA
  atau memanggil API eksternal saat menguji.

## Kepemilikan berkas (agen lain bekerja paralel di working tree yang sama)

**Hanya** sentuh berkas milik modul Anda:
- `backend/src/modules/<m>.rs`;
- `supabase/migrations/<NNNN>*`;
- `web/src/components/<modul>/**`, `web/src/islands/<Nama>*.tsx`, `web/src/pages/<route>*`;
- berkas **baru** di `web/src/lib/` (cek dulu belum ada).

**Jangan ubah** (laporkan kebutuhannya; integrator yang mengubah):
- `ops.rs`, `routes.rs`, `storage.rs`, `compat.rs`, `modules/mod.rs`, `admin.rs`, `db.rs`,
  `state.rs`, `error.rs`, `config.rs`, `main.rs`, `Cargo.toml`;
- `web/src/lib/types.ts` (tipe tambahan taruh lokal di berkas modul), `nav-items.ts`, `App.astro`,
  `middleware.ts`, `package.json` (jangan `npm install`);
- `api-error.ts` (kode error Next sudah lengkap di sana);
- komponen/lib milik modul lain.

Pengecualian disebut eksplisit di brief masing-masing.

Fitur yang butuh service-role (buat akun, set sandi): `state.admin.request(Method, "/users…",
Some(&json))` dari `crate::admin`, **setelah** cek izin di SQL sebagai pengguna. Tanpa kunci di
server, balasannya `AppError::AdminUnavailable` (503 `admin_unavailable`). Itu wajar; kuncinya akan
dipasang pengguna.

Akses DB tanpa sesi (job): `state.db.system("select hris.job_x($1)::text", &args)`, berjalan sebagai
role `hris_app`. Fungsi job harus DEFINER dan `grant execute … to hris_app`.

## Gerbang kualitas (wajib lulus untuk berkas Anda)

- `cd backend && cargo fmt && cargo clippy --all-targets -- -D warnings && cargo test`. Kalau gagal
  karena berkas modul lain yang sedang dikerjakan, itu bukan urusan Anda: tunggu sebentar lalu
  ulangi, atau pastikan error-nya tidak ada di berkas Anda.
- `cd web && npx astro check` → 0 error di berkas Anda.
- Gaya kode: doc comment `///` lengkap (`# Arguments`, `# Returns`, `# Errors`) seperti berkas yang
  sudah ada, komentar kode dalam bahasa Inggris, teks UI sama persis dengan Next. Tes unit kecil di
  modul Rust (contoh: `operations_exist`).
- **Jangan** deploy, commit, `git stash`, `git checkout`, atau `git reset`. Integrator yang commit dan
  deploy.

## Laporan akhir (ringkas, terstruktur)

1. Berkas dibuat/diubah.
2. Migrasi: diterapkan (nama) / belum diterapkan + alasan (perubahan skema).
3. Uji DB yang dijalankan dan hasilnya.
4. Path halaman yang siap ditambahkan ke `PORTED`.
5. Kebutuhan integrator: dependensi, perubahan berkas bersama, secret/env, tipe.
6. Celah paritas yang tersisa dan alasannya.

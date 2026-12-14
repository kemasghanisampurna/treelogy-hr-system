-- ============================================================
-- Rossa mendapat akses penuh ke menu Pengajuan Pembayaran:
-- melihat semua pengajuan, ekspor, kirim ulang ke Google Sheet,
-- dan memutuskan reimburse dinas.
--
-- Kenapa peran BARU, bukan menambah izin ke 'role-employee':
-- peran itu dipakai puluhan karyawan lain, yang akan ikut melihat
-- seluruh pengajuan pembayaran kantor.
--
-- Kenapa bukan 'role-finance': peran itu juga membawa travel.finalize
-- (finalisasi perjalanan dinas), yang tidak diminta.
--
-- Honest (role-finance-lead) sudah memegang payment.manage, jadi tidak
-- ada yang perlu diubah untuknya.
-- ============================================================

insert into roles (id, name, description, color, system, permissions)
select
  'role-employee-payment',
  'Karyawan + Pengajuan Pembayaran',
  'Seluruh hak Karyawan, plus mengelola & memproses semua pengajuan pembayaran.',
  '#b08a3e',
  false,
  (select array_agg(distinct p order by p)
     from unnest(permissions || array['payment.request', 'payment.manage']) p)
from roles where id = 'role-employee'
on conflict (id) do update
  set name        = excluded.name,
      description = excluded.description,
      color       = excluded.color,
      permissions = excluded.permissions;

-- Dicocokkan lewat email supaya terbaca; hanya bila perannya masih
-- Karyawan, supaya aman diulang dan tidak menimpa peran yang lebih baru.
update profiles p
   set role_id = 'role-employee-payment'
  from employees e
 where p.employee_id = e.id
   and lower(e.email) = 'rossa@treelogy.com'
   and p.role_id = 'role-employee';

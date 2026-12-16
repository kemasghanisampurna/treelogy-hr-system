-- Permintaan Barang: menu lewat izin, bukan untuk semua yang login.
--
-- Pemilik (16 Des 2026): "karyawan farm gausah dibuka menu ini, dan karyawan
-- office itu hanya vanya yg kebuka". Tiket .scratch/permintaan-barang/issues/03.
--
-- * purchase.request  : menu Permintaan Barang, kirim dan batalkan PR sendiri.
-- * purchase.view_all : lihat semua PR perusahaan, bukan hanya milik sendiri.
--
-- Tim factory mendapat keduanya dari TIMNYA di op `me` (backend/src/ops.rs),
-- seperti letters.view untuk tim lapangan, jadi tidak perlu peran baru untuk 24
-- orang. Vanya (Purchasing, tim office) mendapat peran turunan "Karyawan +
-- Purchasing". Administrator memegang semua izin, seperti biasa. HR dan peran
-- lain tidak.

insert into permissions (id, module, label) values
  ('purchase.request', 'purchase', 'Minta barang ke Purchasing (menu Permintaan Barang)'),
  ('purchase.view_all', 'purchase', 'Lihat semua permintaan barang perusahaan')
on conflict (id) do nothing;

update roles
   set permissions = (select array_agg(distinct p) from unnest(permissions || array['purchase.request', 'purchase.view_all']) p)
 where id = 'role-admin';

insert into roles (id, name, description, color, system, permissions)
select
  'role-employee-purchasing',
  'Karyawan + Purchasing',
  'Hak Karyawan, plus menu Permintaan Barang dengan semua permintaan perusahaan.',
  '#6b8f3a',
  false,
  (select array_agg(distinct p) from unnest(permissions || array['purchase.request', 'purchase.view_all']) p)
from roles where id = 'role-employee'
on conflict (id) do update
  set permissions = excluded.permissions,
      description = excluded.description;

-- Penugasan lewat email, seperti 0066; hanya bila dia masih memakai peran Karyawan.
update profiles p
   set role_id = 'role-employee-purchasing'
  from employees e
 where p.employee_id = e.id
   and lower(e.email) = 'ivanya@treelogy.com'
   and p.role_id = 'role-employee';

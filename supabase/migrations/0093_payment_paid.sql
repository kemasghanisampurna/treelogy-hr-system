-- Pengajuan pembayaran: tanda LUNAS menggantikan Google Sheet keuangan.
-- Finance dulu menulis "PAID VIA BLU PC" di kolom Finance Remarks sheet; kini
-- tanda itu hidup di sini. Kolom sheet_* lama dibiarkan sebagai arsip.

alter table public.payment_requests
  add column if not exists paid_at   timestamptz,
  add column if not exists paid_by   text,
  add column if not exists paid_note text;

comment on column public.payment_requests.paid_at   is 'Kapan ditandai lunas oleh Finance/HR; null = belum dibayar.';
comment on column public.payment_requests.paid_by   is 'Nama yang menandai lunas.';
comment on column public.payment_requests.paid_note is 'Dibayar lewat apa, mis. "BLU PC", "HANA", "BCA", "Petty cash".';

-- Kebijakan UPDATE yang ada juga mengizinkan penyetuju tahap 1 dan pengaju yang
-- sedang merevisi. Tanda lunas hanya milik Finance/HR (atau service role).
create or replace function public.guard_payment_paid()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if (new.paid_at   is distinct from old.paid_at
   or new.paid_by   is distinct from old.paid_by
   or new.paid_note is distinct from old.paid_note)
   and coalesce(auth.role(), '') <> 'service_role'
   and not (public.has_perm('payment.manage') or public.is_hr()) then
    raise exception 'Hanya Finance/HR yang boleh menandai pengajuan lunas'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists payment_paid_guard on public.payment_requests;
create trigger payment_paid_guard
  before update on public.payment_requests
  for each row execute function public.guard_payment_paid();

create index if not exists payment_requests_unpaid_idx
  on public.payment_requests (submitted_at desc)
  where paid_at is null;

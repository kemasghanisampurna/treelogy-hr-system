-- Jubelio tidak dipakai lagi (20 Nov 2026). Penggantinya omnichannel milik
-- Treelogy di VPS (api.treelogy-services.my.id), yang membaca resi langsung dari
-- fulfillment Shopify — Receipt Sales cukup menulis ke Shopify (`receipt.fulfill`).
-- Izin `receipt.sync` ("Tulis No. Resi ke Jubelio") tidak lagi memagari apa pun.
update public.roles
   set permissions = array_remove(permissions, 'receipt.sync')
 where 'receipt.sync' = any(permissions);

delete from public.permissions where id = 'receipt.sync';

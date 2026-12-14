/**
 * Unggah PDF resi ke bucket singgah, langsung dari browser.
 *
 * Dipakai HANYA pada jalur cadangan — saat perangkat tidak sanggup membaca PDF
 * sendiri dan berkasnya terlalu besar untuk dikirim lewat body API (platform
 * menolak di atas ±4,5MB). Mengunggah langsung ke bucket melewati batas itu,
 * dan RLS-nya tetap berlaku karena klien membawa sesi penggunanya sendiri.
 *
 * Berkasnya dihapus server begitu selesai dibaca; bucket ini bukan arsip.
 *
 * Port note (Astro + Rust): the Next.js version used supabase-js in the
 * browser. Here the file goes through the API's upload route,
 * `POST /api/files/receipt-temp?folder=<user id>`, which names it
 * `<user id>/<uuid>.pdf` — the folder the bucket policies (migration 0067) and
 * the extract route require. That route only accepts buckets registered in
 * `backend/src/storage.rs` (`BUCKETS`); until `receipt-temp` (folder rule:
 * UUID, type: application/pdf) is added there, the upload is refused and this
 * throws `upload_failed`, exactly as a failed upload did in the Next.js app.
 */

import { uploadFile } from "@/lib/client";

const BUCKET = "receipt-temp";

export async function uploadReceiptTemp(file: File): Promise<string> {
  // Folder = id pengguna. Kebijakan bucket mengikat ke folder itu, sehingga
  // berkas singgah satu orang tidak bisa disentuh orang lain.
  const session = await fetch("/api/auth/session", { credentials: "same-origin" })
    .then((res) => (res.ok ? (res.json() as Promise<{ id?: string | null }>) : null))
    .catch(() => null);
  const userId = session?.id;
  if (!userId) throw new Error("unauthorized");

  const res = await uploadFile(BUCKET, file, "application/pdf", userId).catch(() => null);
  if (!res?.ok || !res.data.path) throw new Error("upload_failed");
  return res.data.path;
}

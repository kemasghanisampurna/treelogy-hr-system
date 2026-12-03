import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Resi order WhatsApp → omnichannel VPS (api.treelogy-services.my.id, route
 * /api/manual-tracking di repo tokopedia-treelogy-dev).
 *
 * Order WA (DP-…) tidak punya platform, jadi satu-satunya catatan resinya
 * adalah label kurir yang dibaca Receipt Sales. Saat resinya di-blast ke
 * pembeli, resi yang sama dipasang ke order WA di omnichannel (dicocokkan
 * lewat nomor HP pembeli) → status jadi "Dikirim" dan ikut dilacak Klik Resi
 * setiap hari; sampai = "Terkirim". Keputusan pemilik 3 Des 2026.
 *
 * Omnichannel yang memutuskan order mana dan membaca balik tulisannya;
 * di sini hanya meneruskan dan melaporkan apa adanya.
 */

export interface OmniTrackingItem {
  ref: string;
  awb: string;
  courier: "lion" | "jnt" | "jne";
  phone: string;
  name: string;
}

export type OmniOutcome = "attached" | "already" | "not_found" | "invalid" | "failed" | "unconfirmed";

export interface OmniTrackingResult {
  ref: string;
  awb: string;
  outcome: OmniOutcome;
  orderId?: string;
  note?: string;
}

const BASE = () => (process.env.OMNICHANNEL_API_URL || "https://api.treelogy-services.my.id").replace(/\/+$/, "");
const SECRET = () => process.env.OMNICHANNEL_TRACKING_SECRET || "";

export const omniTrackingConfigured = () => SECRET().length >= 24;

export class OmniTrackingError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export async function pushManualTracking(items: OmniTrackingItem[], by: string): Promise<{ results: OmniTrackingResult[]; attached: number }> {
  let res: Response;
  try {
    res = await fetch(`${BASE()}/api/manual-tracking`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET()}` },
      body: JSON.stringify({ items, by }),
      signal: AbortSignal.timeout(25_000),
      cache: "no-store",
    });
  } catch (e) {
    throw new OmniTrackingError(e instanceof Error ? e.message : String(e), 504);
  }
  const json = (await res.json().catch(() => null)) as { results?: OmniTrackingResult[]; attached?: number; error?: string } | null;
  if (!res.ok || !json?.results) throw new OmniTrackingError(json?.error || `omnichannel menjawab ${res.status}`, res.status);
  return { results: json.results, attached: Number(json.attached ?? 0) };
}

/** Kode kurir dari bentuk nomor resi, lalu dari nama template blast. */
export function courierOf(awb: string, templateName: string): OmniTrackingItem["courier"] | null {
  const a = awb.toUpperCase();
  if (/^\d{2}LP\d{10,}$/.test(a)) return "lion";
  if (/^J[A-Z]\d{10}$/.test(a)) return "jnt";
  const t = templateName.toLowerCase();
  if (t.includes("lion")) return "lion";
  if (t.includes("jnt") || t.includes("j&t")) return "jnt";
  if (t.includes("jne")) return "jne";
  return null;
}

/**
 * Resi sebuah kampanye blast resi yang perlu dipasang ke omnichannel.
 *
 * Penerima bertanda `meta:order = shopify` dilewati (resinya sudah ke
 * Shopify lewat fulfill). Bertanda `wa` — atau TANPA tanda, yaitu kampanye
 * dari tab yang memuat kode lama — tetap dikirim: omnichannel yang memutuskan
 * (cocok lewat HP ke order WA terbuka, resi milik kanal lain ditolak).
 */
export async function campaignOmniItems(db: SupabaseClient, campaignId: string): Promise<OmniTrackingItem[]> {
  const { data: camp } = await db.from("wa_campaigns").select("source, template_name").eq("id", campaignId).maybeSingle();
  if (!camp || camp.source !== "receipt") return [];
  const { data: rows } = await db
    .from("wa_campaign_recipients")
    .select("phone, name, awb, vals")
    .eq("campaign_id", campaignId)
    .neq("awb", "");
  const out: OmniTrackingItem[] = [];
  for (const r of rows ?? []) {
    const kind = (r.vals as Record<string, string> | null)?.["meta:order"];
    if (kind === "shopify") continue;
    const courier = courierOf(String(r.awb), String(camp.template_name ?? ""));
    if (!courier) continue;
    // Disimpan sebagai digit berawalan kode negara; "+" supaya nomor luar negeri tetap terbaca.
    out.push({ ref: String(r.name ?? "").slice(0, 40), awb: String(r.awb), courier, phone: "+" + String(r.phone), name: String(r.name ?? "") });
  }
  return out;
}

/**
 * Pasang resi kampanye ke omnichannel. Tidak pernah melempar: blast tidak
 * boleh gagal karena omnichannel sedang tidak terjangkau.
 */
export async function attachCampaignToOmni(
  db: SupabaseClient,
  campaignId: string,
  by: string,
): Promise<{ ok: true; results: OmniTrackingResult[] } | { ok: false; error: string } | null> {
  if (!omniTrackingConfigured()) return { ok: false, error: "omni_not_configured" };
  const items = await campaignOmniItems(db, campaignId).catch(() => []);
  if (!items.length) return null;
  try {
    const r = await pushManualTracking(items, by);
    return { ok: true, results: r.results };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[wa-blast] resi WA ke omnichannel gagal (kampanye ${campaignId}): ${msg}`);
    return { ok: false, error: msg };
  }
}

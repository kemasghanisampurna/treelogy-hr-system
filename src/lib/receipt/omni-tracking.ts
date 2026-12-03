import "server-only";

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

import { NextResponse } from "next/server";
import { can, getSessionUser } from "@/lib/auth";
import { omniTrackingConfigured, pushManualTracking, type OmniTrackingItem } from "@/lib/receipt/omni-tracking";

export const runtime = "nodejs";
export const maxDuration = 30;

const COURIERS = new Set(["lion", "jnt", "jne"]);
const MAX = 500;

/**
 * Pasang resi order WhatsApp ke omnichannel — dipanggil sheet blast resi
 * sesudah blast dimulai. Akses = siapa pun yang boleh blast (receipt.view).
 */
export async function POST(req: Request) {
  const me = await getSessionUser();
  if (!me) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!can(me, "receipt.view")) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  if (!omniTrackingConfigured()) return NextResponse.json({ error: "omni_not_configured" }, { status: 503 });

  const body = (await req.json().catch(() => null)) as { items?: unknown } | null;
  const raw = Array.isArray(body?.items) ? (body!.items as Record<string, unknown>[]) : [];
  const items: OmniTrackingItem[] = raw.slice(0, MAX).flatMap((x) => {
    const courier = String(x?.courier ?? "").toLowerCase();
    const awb = String(x?.awb ?? "").trim().toUpperCase();
    const phone = String(x?.phone ?? "").trim();
    if (!awb || !phone || !COURIERS.has(courier)) return [];
    return [{ ref: String(x?.ref ?? "").slice(0, 40), awb, courier: courier as OmniTrackingItem["courier"], phone, name: String(x?.name ?? "").slice(0, 120) }];
  });
  if (!items.length) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  try {
    return NextResponse.json(await pushManualTracking(items, me.name || me.email || "Receipt Sales"));
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(`[receipt] omni-tracking gagal: ${detail}`);
    return NextResponse.json({ error: "omni_failed", detail }, { status: 502 });
  }
}

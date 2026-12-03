"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, Loader2, PackageCheck, RotateCw, Sparkles } from "lucide-react";
import { apiErrorMessage } from "@/lib/api-error";
import { displayWaPhone, normalizeWaPhone, PHONE_PROBLEM_TEXT } from "@/lib/qontak/phone";
import { courierKey, humanTemplateName, RESI_TEMPLATE_BY_COURIER, slotId, type WaTemplate } from "@/lib/qontak/template";
import { useLocale } from "@/components/layout/locale-context";
import { Sheet } from "@/components/ui/sheet";
import { useToast } from "@/components/ui/toast";
import { CampaignRunner, type RecipientRow } from "./campaign-runner";
import { slotValue, TemplateSwitcher, type SwitchSample } from "./template-switcher";

type Base = { phone: string; name: string; awb: string; kind: "wa" | "shopify" };

export interface ResiBlastItem {
  page: number;
  name: string;
  phone: string;
  awb: string;
  courier: string | null;
  /** Nomor resi dari barcode/teks PDF, atau sudah dicentang "diperiksa". */
  awbConfirmed: boolean;
  /** Tercocok ke order Shopify. Bukan = order WA → resinya dipasang ke omnichannel. */
  shopify?: boolean;
}

type OmniItem = { ref: string; awb: string; courier: string; phone: string; name: string };
type OmniResult = { ref: string; awb: string; outcome: string; orderId?: string; note?: string };
type OmniState =
  | { state: "idle" }
  | { state: "busy" }
  | { state: "done"; results: OmniResult[] }
  | { state: "error"; message: string };

/** "SITI AMINAH" → "Siti Aminah" — label kurir mencetak huruf besar semua,
 *  dan "Halo Kak SITI AMINAH!" terasa seperti dibentak. Nama yang sudah
 *  bercampur huruf besar-kecil dibiarkan apa adanya. */
export function tidyName(s: string): string {
  const v = s.trim().replace(/\s+/g, " ");
  if (!v || v !== v.toUpperCase()) return v;
  return v.toLowerCase().replace(/(^|[\s'.-])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase());
}

const T = {
  id: {
    title: "Blast WhatsApp resi",
    desc: "Template dipilih otomatis per kurir. Periksa pesannya, lalu kirim.",
    preparing: "Menyusun daftar penerima…",
    excluded: "tidak ikut dikirim",
    noPhone: "tanpa nomor HP",
    noName: "nama penerima kosong",
    noAwb: "nomor resi kosong",
    unconfirmed: "resi hasil OCR belum dicentang “sudah diperiksa”",
    noCourier: "kurir tidak dikenali (hanya J&T, Lion, JNE)",
    noTemplate: "template resi kurir ini tidak ada di Qontak",
    nothing: "Tidak ada halaman yang bisa dikirimi.",
    page: "hal.",
    autoFixed: "nomor dirapikan otomatis",
    switched: "Template diganti ke",
    omniBusy: "Memasang resi order WhatsApp ke omnichannel…",
    omniTitle: "Resi order WhatsApp di omnichannel",
    omniAttached: "terpasang, status jadi Dikirim & dilacak Klik Resi",
    omniAlready: "sudah terpasang sebelumnya",
    omniMissing: "tidak ketemu order WA-nya",
    omniFailed: "gagal tersimpan",
    omniRetry: "Coba lagi",
  },
  en: {
    title: "WhatsApp tracking blast",
    desc: "Templates are picked per courier automatically. Check the message, then send.",
    preparing: "Building the recipient list…",
    excluded: "not included",
    noPhone: "no phone number",
    noName: "recipient name is empty",
    noAwb: "tracking number is empty",
    unconfirmed: "OCR tracking number not marked “verified”",
    noCourier: "unknown courier (only J&T, Lion, JNE)",
    noTemplate: "this courier's tracking template isn't in Qontak",
    nothing: "No page can be messaged.",
    page: "p.",
    autoFixed: "numbers fixed automatically",
    switched: "Template changed to",
    omniBusy: "Attaching WhatsApp-order waybills in omnichannel…",
    omniTitle: "WhatsApp-order waybills in omnichannel",
    omniAttached: "attached, now Shipped & tracked by Klik Resi",
    omniAlready: "already attached",
    omniMissing: "no matching WhatsApp order",
    omniFailed: "not saved",
    omniRetry: "Retry",
  },
};

/**
 * Blast resi dari hasil Receipt Sales — tiga ketukan: buka, "Kirim N pesan",
 * konfirmasi. Draft dibuat otomatis saat sheet dibuka (draft tidak mengirim
 * apa pun; yang ditinggal dibersihkan server setelah sehari).
 */
export function ResiBlastSheet({ open, onClose, items }: { open: boolean; onClose: () => void; items: ResiBlastItem[] }) {
  const locale = useLocale();
  const t = T[locale];
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const [ids, setIds] = useState<string[] | null>(null);
  const [excluded, setExcluded] = useState<{ page: number; name: string; reason: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showExcluded, setShowExcluded] = useState(false);
  const [fixed, setFixed] = useState<{ page: number; from: string; to: string }[]>([]);
  const [templates, setTemplates] = useState<WaTemplate[]>([]);
  // Penerima dasar tiap kampanye draft — bahan menyusun ulang saat template diganti.
  const [bases, setBases] = useState<Record<string, { tpl: WaTemplate; recipients: Base[] }>>({});
  const [switching, setSwitching] = useState<{ id: string; sample: SwitchSample | null } | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  // Resi order WA (tanpa order Shopify) yang ikut di-blast → dipasang ke omnichannel saat blast dimulai.
  const [omniItems, setOmniItems] = useState<OmniItem[]>([]);
  const [omni, setOmni] = useState<OmniState>({ state: "idle" });
  // Satu batch draft per pembukaan sheet — bukan per render.
  const started = useRef(false);
  const snapshot = useMemo(() => (open ? items : []), [open, items]);

  useEffect(() => {
    if (!open) {
      started.current = false;
      setIds(null); setExcluded([]); setFixed([]); setError(null); setShowExcluded(false);
      setTemplates([]); setBases({}); setSwitching(null);
      setOmniItems([]); setOmni({ state: "idle" });
      return;
    }
    if (started.current) return;
    started.current = true;

    (async () => {
      try {
        const res = await fetch("/api/wa-blast/templates", { cache: "no-store" });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error("tpl"), { code: json?.error, status: res.status });
        setTemplates(json.templates as WaTemplate[]);
        const byName = new Map((json.templates as WaTemplate[]).map((x) => [x.name, x]));

        const out: { page: number; name: string; reason: string }[] = [];
        const rapi: { page: number; from: string; to: string }[] = [];
        const wa: OmniItem[] = [];
        const groups = new Map<string, { tpl: WaTemplate; recipients: { phone: string; name: string; awb: string; kind: "wa" | "shopify"; vals: Record<string, string> }[] }>();
        for (const it of snapshot) {
          const name = tidyName(it.name);
          const awb = it.awb.trim().toUpperCase();
          const skip = (reason: string) => out.push({ page: it.page, name, reason });
          const p = normalizeWaPhone(it.phone);
          if (!it.phone.trim()) { skip(t.noPhone); continue; }
          if (!p.ok) { skip(PHONE_PROBLEM_TEXT[p.problem][locale]); continue; }
          if (p.fixes.length) rapi.push({ page: it.page, from: it.phone, to: displayWaPhone(p.phone) });
          if (!awb) { skip(t.noAwb); continue; }
          if (!it.awbConfirmed) { skip(t.unconfirmed); continue; }
          const ck = courierKey(it.courier);
          if (!ck) { skip(t.noCourier); continue; }
          const tpl = byName.get(RESI_TEMPLATE_BY_COURIER[ck]);
          if (!tpl) { skip(t.noTemplate); continue; }
          if (!name && tpl.slots.some((s) => s.meaning === "name")) { skip(t.noName); continue; }
          // Variabel diisi menurut MAKNANYA — urutan {{1}}/{{2}} Lion
          // kebalikan J&T/JNE, dan menebak dari urutan pasti salah di satunya.
          const vals: Record<string, string> = {};
          for (const s of tpl.slots) vals[slotId(s)] = s.meaning === "name" ? name : s.meaning === "awb" ? awb : "";
          // Server memakai tanda ini untuk memasang resi order WA ke omnichannel.
          const kind = it.shopify ? "shopify" : "wa";
          vals["meta:order"] = kind;
          const g = groups.get(tpl.id) ?? { tpl, recipients: [] };
          // "+" wajib: server menormalisasi ulang, dan tanpa "+" nomor
          // luar negeri (65…, 60…) tak bisa dibedakan dari nomor lokal rusak.
          g.recipients.push({ phone: "+" + p.phone, name, awb, kind, vals });
          groups.set(tpl.id, g);
          if (!it.shopify) wa.push({ ref: `hal ${it.page}`, awb, courier: ck.toLowerCase(), phone: "+" + p.phone, name });
        }
        setOmniItems(wa);
        setExcluded(out);
        setFixed(rapi);
        if (!groups.size) { setIds([]); return; }

        const created: string[] = [];
        const made: Record<string, { tpl: WaTemplate; recipients: Base[] }> = {};
        for (const g of groups.values()) {
          const r = await fetch("/api/wa-blast/campaigns", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ source: "receipt", templateId: g.tpl.id, recipients: g.recipients }),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw Object.assign(new Error("create"), { code: j?.error, status: r.status });
          created.push(j.id);
          made[j.id] = { tpl: g.tpl, recipients: g.recipients.map(({ phone, name, awb, kind }) => ({ phone, name, awb, kind })) };
          // Penolakan server (mis. duplikat) ikut disebut, tidak disembunyikan.
          for (const rej of j.rejected ?? []) out.push({ page: 0, name: rej.name, reason: rej.reason });
        }
        setExcluded([...out]);
        setBases(made);
        setIds(created);
      } catch (e) {
        const err = e as { code?: string; status?: number };
        const msg = apiErrorMessage(err.code, locale, err.status);
        setError(msg);
        toastRef.current.error(msg);
      }
    })();
  }, [open, snapshot, locale, t]);

  /**
   * Ganti template satu kampanye: draft BARU dibuat dulu dengan penerima yang
   * sama (variabel diisi ulang menurut makna template baru), baru draft lama
   * dihapus. Gagal di tengah = draft lama tetap utuh; tidak ada yang terkirim.
   */
  async function switchTemplate(tpl: WaTemplate, consts: Record<string, string>, media: string | null) {
    if (!switching || !ids) return;
    const old = bases[switching.id];
    if (!old) return;
    setSwitchBusy(true);
    try {
      const recipients = old.recipients.map((b) => ({
        ...b,
        vals: { ...Object.fromEntries(tpl.slots.map((s) => [slotId(s), slotValue(s, b, consts)])), "meta:order": b.kind },
      }));
      const res = await fetch("/api/wa-blast/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "receipt",
          templateId: tpl.id,
          media: media ? { url: media, filename: media.split("/").pop() ?? "" } : null,
          recipients,
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error("switch"), { code: j?.error, status: res.status });
      await fetch(`/api/wa-blast/campaigns/${switching.id}`, { method: "DELETE" }).catch(() => undefined);
      setBases((b) => {
        const next: typeof b = { ...b, [String(j.id)]: { tpl, recipients: old.recipients } };
        delete next[switching.id];
        return next;
      });
      setIds((cur) => (cur ?? []).map((x) => (x === switching.id ? j.id : x)));
      if (j.rejected?.length) setExcluded((ex) => [...ex, ...j.rejected.map((rej: { name: string; reason: string }) => ({ page: 0, name: rej.name, reason: rej.reason }))]);
      setSwitching(null);
      toastRef.current.success(`${t.switched} ${humanTemplateName(tpl.name)}`);
    } catch (e) {
      const err = e as { code?: string; status?: number };
      toastRef.current.error(apiErrorMessage(err.code, locale, err.status));
    } finally {
      setSwitchBusy(false);
    }
  }

  function openSwitch(id: string, focus: RecipientRow | null) {
    const b = bases[id]?.recipients[0];
    const s = focus ?? null;
    setSwitching({
      id,
      sample: s ? { name: s.name, awb: s.awb, phone: displayWaPhone(s.phone) } : b ? { name: b.name, awb: b.awb, phone: displayWaPhone(b.phone.replace(/\D/g, "")) } : null,
    });
  }

  /** Hasil pemasangan resi WA dari server saat blast dimulai (send route). */
  function onBlastStarted(o: { results: unknown[] } | { error: string } | null) {
    if (!o || !omniItems.length) return;
    if ("results" in o) setOmni({ state: "done", results: o.results as OmniResult[] });
    else {
      const msg = apiErrorMessage(o.error === "omni_not_configured" ? o.error : "omni_failed", locale);
      setOmni({ state: "error", message: msg });
    }
  }

  /**
   * Coba lagi dari layar. Pemasangan utama dikerjakan server saat blast
   * dimulai (dan diulang otomatis bila omnichannel tak terjangkau).
   * Idempoten di sisi omnichannel: resi yang sudah terpasang dijawab "already".
   */
  async function attachOmni() {
    if (!omniItems.length) return;
    setOmni({ state: "busy" });
    try {
      const res = await fetch("/api/receipt-sales/omni-tracking", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: omniItems }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error("omni"), { code: j?.error, status: res.status });
      setOmni({ state: "done", results: j.results as OmniResult[] });
    } catch (e) {
      const err = e as { code?: string; status?: number };
      const msg = apiErrorMessage(err.code ?? "omni_failed", locale, err.status);
      setOmni({ state: "error", message: msg });
      toastRef.current.error(msg);
    }
  }

  const groupsExcluded = useMemo(() => {
    const m = new Map<string, typeof excluded>();
    for (const x of excluded) m.set(x.reason, [...(m.get(x.reason) ?? []), x]);
    return [...m];
  }, [excluded]);

  return (
    <Sheet open={open} onClose={onClose} title={t.title} description={t.desc} width="lg">
      <div className="space-y-4">
        {fixed.length > 0 && (
          <details className="rounded-2xl border border-line bg-matcha/10 px-4 py-3 text-sm text-forest-700">
            <summary className="flex cursor-pointer items-center gap-1.5 font-medium"><Sparkles className="h-4 w-4" /> {fixed.length} {t.autoFixed}</summary>
            <ul className="mt-2 space-y-1 text-xs">
              {fixed.slice(0, 30).map((f) => (
                <li key={f.page}>{t.page} {f.page}: <span className="font-mono">{f.from}</span> → <span className="font-mono font-medium">{f.to}</span></li>
              ))}
            </ul>
          </details>
        )}

        {excluded.length > 0 && (
          <div className="rounded-2xl border border-[#e8d9a8] bg-gold-soft/60 px-4 py-3 text-sm text-[#8a6512]">
            <button type="button" onClick={() => setShowExcluded((v) => !v)} className="flex w-full cursor-pointer items-center justify-between gap-2 text-left font-medium" aria-expanded={showExcluded}>
              <span className="flex items-center gap-1.5"><AlertTriangle className="h-4 w-4" /> {excluded.length} {t.excluded}</span>
              <ChevronDown className={`h-4 w-4 transition-transform ${showExcluded ? "rotate-180" : ""}`} />
            </button>
            {showExcluded && (
              <ul className="mt-2 space-y-1.5 text-xs">
                {groupsExcluded.map(([reason, rows]) => (
                  <li key={reason}>
                    <span className="font-semibold">{reason}</span> ({rows.length}):{" "}
                    {rows.slice(0, 30).map((r) => (r.page ? `${t.page} ${r.page}` : r.name || "—")).join(", ")}
                    {rows.length > 30 ? "…" : ""}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {error ? (
          <p className="rounded-2xl bg-clay-soft/50 px-4 py-6 text-center text-sm text-[#8c3c1f]">{error}</p>
        ) : ids === null ? (
          <div className="hf-checking flex items-center justify-center gap-2 rounded-2xl px-4 py-16 text-sm font-medium text-forest-700" role="status">
            <Loader2 className="h-4 w-4 animate-spin" /> {t.preparing}
          </div>
        ) : ids.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line px-4 py-10 text-center text-sm text-muted">{t.nothing}</p>
        ) : (
          <>
            {switching && bases[switching.id] && (
              <TemplateSwitcher
                templates={templates}
                currentId={bases[switching.id].tpl.id}
                count={bases[switching.id].recipients.length}
                sample={switching.sample}
                busy={switchBusy}
                onCancel={() => setSwitching(null)}
                onApply={switchTemplate}
              />
            )}
            {/* Tetap terpasang saat memilih template — kembali tanpa memuat ulang. */}
            <div className={switching ? "hidden" : undefined}>
              <CampaignRunner campaignIds={ids} onChangeTemplate={openSwitch} onStarted={onBlastStarted} />
            </div>
            <OmniPanel omni={omni} t={t} onRetry={attachOmni} />
          </>
        )}
      </div>
    </Sheet>
  );
}

function OmniPanel({ omni, t, onRetry }: { omni: OmniState; t: (typeof T)["id"]; onRetry: () => void }) {
  if (omni.state === "idle") return null;
  if (omni.state === "busy") {
    return (
      <p className="flex items-center gap-2 rounded-2xl border border-line px-4 py-3 text-sm text-forest-700" role="status">
        <Loader2 className="h-4 w-4 animate-spin" /> {t.omniBusy}
      </p>
    );
  }
  if (omni.state === "error") {
    return (
      <div className="flex items-center justify-between gap-3 rounded-2xl bg-clay-soft/50 px-4 py-3 text-sm text-[#8c3c1f]">
        <span>{omni.message}</span>
        <button type="button" onClick={onRetry} className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium underline">
          <RotateCw className="h-3.5 w-3.5" /> {t.omniRetry}
        </button>
      </div>
    );
  }
  const by = (o: string[]) => omni.results.filter((r) => o.includes(r.outcome));
  const attached = by(["attached"]);
  const already = by(["already"]);
  const missing = by(["not_found", "invalid"]);
  const failed = by(["failed", "unconfirmed"]);
  return (
    <div className="space-y-1.5 rounded-2xl border border-line px-4 py-3 text-sm">
      <p className="flex items-center gap-1.5 font-medium text-forest-700"><PackageCheck className="h-4 w-4" /> {t.omniTitle}</p>
      {attached.length > 0 && (
        <p className="text-xs text-forest-700">
          <span className="font-semibold">{attached.length}</span> {t.omniAttached}: {attached.slice(0, 20).map((r) => r.orderId).join(", ")}
          {attached.some((r) => r.note) && <span className="block text-muted">{attached.filter((r) => r.note).slice(0, 5).map((r) => `${r.orderId}: ${r.note}`).join(" · ")}</span>}
        </p>
      )}
      {already.length > 0 && <p className="text-xs text-muted"><span className="font-semibold">{already.length}</span> {t.omniAlready}</p>}
      {missing.length > 0 && (
        <p className="text-xs text-[#8a6512]">
          <span className="font-semibold">{missing.length}</span> {t.omniMissing}: {missing.slice(0, 10).map((r) => `${r.ref} (${r.note ?? r.awb})`).join(" · ")}
        </p>
      )}
      {failed.length > 0 && (
        <p className="text-xs text-[#8c3c1f]">
          <span className="font-semibold">{failed.length}</span> {t.omniFailed}: {failed.slice(0, 10).map((r) => `${r.orderId ?? r.ref} (${r.note ?? ""})`).join(" · ")}
          <button type="button" onClick={onRetry} className="ml-2 cursor-pointer font-medium underline">{t.omniRetry}</button>
        </p>
      )}
    </div>
  );
}

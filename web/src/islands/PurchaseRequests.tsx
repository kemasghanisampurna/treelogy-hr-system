/**
 * Permintaan Barang: any employee asks Purchasing for goods.
 *
 * The requests live in Treelogy Finance; the Rust API bridges to it with the
 * employee's identity from the session (backend/src/modules/purchasing.rs).
 * Purchasing merges requests into purchase orders there; the status here shows
 * waiting, ordered (with the PO number), rejected (with the reason) or cancelled.
 */
import { Loader2, PackagePlus, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import { LocaleProvider, useLocale } from "@/components/layout/locale-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { ToastProvider, useToast } from "@/components/ui/toast";
import { apiErrorMessage } from "@/lib/api-error";
import { type ApiResult, callApi } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { formatDate, witaToday } from "@/lib/utils";

type Item = { id: string; code: string; name: string; unit: string; category_code: string };
type Category = { code: string; name: string };
type Status = "waiting" | "ordered" | "rejected" | "cancelled";
type Urgency = "low" | "medium" | "high";
type RequestRow = {
  id: string; doc_no: string; date: string; due_date: string | null; urgency: Urgency | ""; note: string;
  requester: string; team: string; mine: boolean;
  status: Status; reason: string; po_numbers: string[];
  lines: { description: string; qty: number; unit: string }[];
};
/** `scope` "all": the factory team sees every request in the company. */
export type PurchaseRequestsData = { categories: Category[]; items: Item[]; requests: RequestRow[]; scope?: "all" | "mine"; error?: string };
type Line = { key: number; po_item_id: string; description: string; qty: string; unit: string };

const T = {
  id: {
    lead: "Minta barang ke tim Purchasing. Pilih dari daftar barang; kalau tidak ada, tulis sendiri namanya.",
    newRequest: "Permintaan baru", item: "Barang", other: "— Barang lain (tulis sendiri) —",
    otherPlaceholder: "Nama barang, ukuran, merek bila perlu", qty: "Jumlah", unit: "Satuan", removeLine: "Hapus baris",
    addLine: "Tambah barang", urgency: "Tingkat urgensi", due: "Dibutuhkan paling lambat", optional: "Boleh dikosongkan",
    note: "Catatan untuk Purchasing", noteHint: "Mis. untuk apa, spesifikasi, atau supplier yang biasa dipakai",
    send: "Kirim ke Purchasing", sent: (no: string) => `Permintaan ${no} terkirim ke Purchasing.`,
    mine: "Permintaan saya", all: "Semua permintaan", allHint: "Tim factory melihat semua permintaan barang perusahaan.",
    filterAll: "Semua", filterMine: "Punya saya", teams: { factory: "Pabrik", farm: "Kebun", office: "Kantor" } as Record<string, string>, none: "Belum ada permintaan.", cancel: "Batalkan", needed: "Dibutuhkan", poNo: "Nomor PO",
    reason: "Alasan", cancelTitle: (no: string) => `Batalkan ${no}?`, cancelMsg: "Purchasing tidak akan memprosesnya lagi.",
    cancelYes: "Ya, batalkan", cancelled: "Permintaan dibatalkan.", rule: "Finance menolak",
    badLine: (n: number) => `Barang ${n}: pilih barangnya atau tulis namanya, dan isi jumlah lebih dari 0.`,
    status: { waiting: "Menunggu Purchasing", ordered: "Sudah dipesan", rejected: "Ditolak", cancelled: "Dibatalkan" } as Record<Status, string>,
    urgencyLabel: { low: "Rendah", medium: "Sedang", high: "Mendesak" } as Record<Urgency, string>,
  },
  en: {
    lead: "Ask the Purchasing team for goods. Pick from the item list; if it isn't there, type its name.",
    newRequest: "New request", item: "Item", other: "— Another item (type it) —",
    otherPlaceholder: "Item name, size, brand if needed", qty: "Quantity", unit: "Unit", removeLine: "Remove line",
    addLine: "Add item", urgency: "Urgency", due: "Needed by", optional: "Optional",
    note: "Note for Purchasing", noteHint: "E.g. what it's for, specification, or the usual supplier",
    send: "Send to Purchasing", sent: (no: string) => `Request ${no} sent to Purchasing.`,
    mine: "My requests", all: "All requests", allHint: "The factory team sees every purchase request in the company.",
    filterAll: "All", filterMine: "Mine", teams: { factory: "Factory", farm: "Farm", office: "Office" } as Record<string, string>, none: "No requests yet.", cancel: "Cancel", needed: "Needed by", poNo: "PO number",
    reason: "Reason", cancelTitle: (no: string) => `Cancel ${no}?`, cancelMsg: "Purchasing will no longer process it.",
    cancelYes: "Yes, cancel", cancelled: "Request cancelled.", rule: "Finance refused",
    badLine: (n: number) => `Item ${n}: choose the item or type its name, and enter a quantity above 0.`,
    status: { waiting: "Waiting for Purchasing", ordered: "Ordered", rejected: "Rejected", cancelled: "Cancelled" } as Record<Status, string>,
    urgencyLabel: { low: "Low", medium: "Medium", high: "Urgent" } as Record<Urgency, string>,
  },
};
const TONE: Record<Status, "gold" | "matcha" | "clay" | "neutral"> = { waiting: "gold", ordered: "matcha", rejected: "clay", cancelled: "neutral" };

let seq = 0;
const blank = (): Line => ({ key: ++seq, po_item_id: "", description: "", qty: "1", unit: "" });
const toNumber = (text: string) => Number(text.replace(",", "."));

function View({ initial }: { initial: PurchaseRequestsData }) {
  const locale = useLocale();
  const t = T[locale] ?? T.id;
  const toast = useToast();
  const [data, setData] = useState(initial);
  const [lines, setLines] = useState<Line[]>([blank()]);
  const [urgency, setUrgency] = useState<Urgency>("medium");
  const [due, setDue] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState<RequestRow | null>(null);
  const [onlyMine, setOnlyMine] = useState(false);
  const seesAll = data.scope === "all";
  const shown = seesAll && onlyMine ? data.requests.filter((r) => r.mine) : data.requests;
  const items = useMemo(() => new Map(data.items.map((i) => [i.id, i])), [data.items]);
  const byCategory = useMemo(() => data.categories.map((c) => ({ ...c, items: data.items.filter((i) => i.category_code === c.code) })).filter((c) => c.items.length), [data]);

  /** The failure in the reader's language; a refused Finance rule carries Finance's own wording. */
  const failure = (res: ApiResult<{ message?: string }>) =>
    res.data.error === "purchase_rule" ? `${t.rule}: ${res.data.message ?? ""}` : apiErrorMessage(res.data.error, locale, res.status);

  const refresh = async () => {
    const res = await callApi<PurchaseRequestsData>("/api/purchase-requests");
    if (res.ok) setData(res.data as PurchaseRequestsData);
  };
  const set = (key: number, patch: Partial<Line>) => setLines((all) => all.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const bad = lines.findIndex((l) => !(l.po_item_id || l.description.trim()) || !(toNumber(l.qty) > 0));
    if (bad >= 0) return toast.error(t.badLine(bad + 1));
    setBusy(true);
    const res = await callApi<{ doc_no: string; message?: string }>("/api/purchase-requests", {
      urgency, due_date: due || null, note,
      lines: lines.map((l) => ({ po_item_id: l.po_item_id || null, description: l.po_item_id ? "" : l.description.trim(), qty: toNumber(l.qty), unit: l.unit })),
    });
    setBusy(false);
    if (!res.ok) return toast.error(failure(res));
    toast.success(t.sent(res.data.doc_no ?? ""));
    setLines([blank()]); setNote(""); setDue("");
    void refresh();
  };

  const cancel = async () => {
    if (!cancelling) return;
    setBusy(true);
    const res = await callApi<{ message?: string }>(`/api/purchase-requests/${cancelling.id}/cancel`, {});
    setBusy(false);
    setCancelling(null);
    if (!res.ok) return toast.error(failure(res));
    toast.success(t.cancelled);
    void refresh();
  };

  if (initial.error) {
    return <Card><CardContent className="p-6 text-sm text-muted">{apiErrorMessage(initial.error, locale)}</CardContent></Card>;
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted">{t.lead}</p>

      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><PackagePlus className="h-5 w-5" />{t.newRequest}</CardTitle></CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={submit}>
            <div className="space-y-3">
              {lines.map((l, i) => {
                const item = l.po_item_id ? items.get(l.po_item_id) : undefined;
                return (
                  <div key={l.key} className="grid gap-2 rounded-xl border border-line p-3 md:grid-cols-[2fr_6rem_6rem_auto] md:items-end">
                    <Field label={`${t.item} ${i + 1}`} required>
                      <Select value={l.po_item_id} aria-label={`${t.item} ${i + 1}`} onChange={(e) => { const it = items.get(e.target.value); set(l.key, { po_item_id: e.target.value, unit: it?.unit ?? l.unit }); }}>
                        <option value="">{t.other}</option>
                        {byCategory.map((c) => (
                          <optgroup key={c.code} label={c.name}>
                            {c.items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
                          </optgroup>
                        ))}
                      </Select>
                      {!item ? <Input className="mt-2" placeholder={t.otherPlaceholder} maxLength={300} required value={l.description} onChange={(e) => set(l.key, { description: e.target.value })} /> : null}
                    </Field>
                    <Field label={t.qty} required><Input inputMode="decimal" required value={l.qty} onChange={(e) => set(l.key, { qty: e.target.value })} /></Field>
                    <Field label={t.unit}><Input maxLength={20} placeholder="PCS" value={l.unit} onChange={(e) => set(l.key, { unit: e.target.value.toUpperCase() })} /></Field>
                    <Button type="button" variant="ghost" size="icon" aria-label={t.removeLine} onClick={() => setLines((all) => (all.length > 1 ? all.filter((x) => x.key !== l.key) : [blank()]))}><Trash2 className="h-4 w-4" /></Button>
                  </div>
                );
              })}
              <Button type="button" variant="outline" size="sm" onClick={() => setLines((all) => [...all, blank()])}><Plus className="h-4 w-4" />{t.addLine}</Button>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label={t.urgency} required>
                <Select value={urgency} onChange={(e) => setUrgency(e.target.value as Urgency)}>
                  {(["low", "medium", "high"] as const).map((u) => <option key={u} value={u}>{t.urgencyLabel[u]}</option>)}
                </Select>
              </Field>
              <Field label={t.due} hint={t.optional}>
                <Input type="date" min={witaToday()} value={due} onChange={(e) => setDue(e.target.value)} />
              </Field>
            </div>
            <Field label={t.note} hint={t.noteHint}>
              <Textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
            <div className="flex justify-end">
              <Button type="submit" disabled={busy}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}{t.send}</Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-3">
            <CardTitle>{seesAll ? t.all : t.mine}</CardTitle>
            {seesAll ? (
              <div className="ml-auto flex gap-1" role="group" aria-label={t.all}>
                {([false, true] as const).map((option) => (
                  <Button key={String(option)} type="button" size="sm" variant={onlyMine === option ? "primary" : "outline"}
                    aria-pressed={onlyMine === option} onClick={() => setOnlyMine(option)}>
                    {option ? t.filterMine : t.filterAll}
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
          {seesAll ? <p className="text-xs text-muted">{t.allHint}</p> : null}
        </CardHeader>
        <CardContent className="space-y-3">
          {shown.length === 0 ? <p className="text-sm text-muted">{t.none}</p> : shown.map((r) => (
            <div key={r.id} className="rounded-xl border border-line p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-ink">{r.doc_no}</span>
                <span className="text-xs text-muted">{formatDate(r.date)}</span>
                {seesAll ? <span className="text-xs text-muted">· {r.requester}{r.team ? ` (${t.teams[r.team] ?? r.team})` : ""}</span> : null}
                <Badge tone={TONE[r.status]} dot>{t.status[r.status]}</Badge>
                {r.urgency === "high" ? <Badge tone="clay">{t.urgencyLabel.high}</Badge> : null}
                {r.status === "waiting" && r.mine ? <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setCancelling(r)}>{t.cancel}</Button> : null}
              </div>
              <ul className="mt-2 text-sm text-ink">
                {r.lines.map((l, i) => <li key={i}>{l.description} × {Number(l.qty)} {l.unit}</li>)}
              </ul>
              <div className="mt-1 space-y-0.5 text-xs text-muted">
                {r.due_date ? <div>{t.needed}: {formatDate(r.due_date)}{r.urgency ? ` · ${t.urgency}: ${t.urgencyLabel[r.urgency]}` : ""}</div> : null}
                {r.po_numbers.length ? <div>{t.poNo}: {r.po_numbers.join(", ")}</div> : null}
                {r.status === "rejected" && r.reason ? <div className="text-clay">{t.reason}: {r.reason}</div> : null}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <ConfirmDialog open={Boolean(cancelling)} title={t.cancelTitle(cancelling?.doc_no ?? "")} message={t.cancelMsg} confirmLabel={t.cancelYes} cancelLabel={locale === "en" ? "Back" : "Kembali"} tone="danger" busy={busy}
        onConfirm={() => void cancel()} onCancel={() => setCancelling(null)} />
    </div>
  );
}

export default function PurchaseRequests({ locale, initial }: { locale: Locale; initial: PurchaseRequestsData }) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <View initial={initial} />
      </ToastProvider>
    </LocaleProvider>
  );
}

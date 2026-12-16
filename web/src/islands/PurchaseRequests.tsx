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

import { LocaleProvider } from "@/components/layout/locale-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { ToastProvider, useToast } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import { formatDate, witaToday } from "@/lib/utils";

type Item = { id: string; code: string; name: string; unit: string; category_code: string };
type Category = { code: string; name: string };
type RequestRow = {
  id: string; doc_no: string; date: string; due_date: string | null; urgency: string; note: string;
  status: "waiting" | "ordered" | "rejected" | "cancelled"; reason: string; po_numbers: string[];
  lines: { description: string; qty: number; unit: string }[];
};
export type PurchaseRequestsData = { categories: Category[]; items: Item[]; requests: RequestRow[]; error?: string };
type Line = { key: number; po_item_id: string; description: string; qty: string; unit: string };

const STATUS: Record<RequestRow["status"], { label: string; tone: "gold" | "matcha" | "clay" | "neutral" }> = {
  waiting: { label: "Menunggu Purchasing", tone: "gold" },
  ordered: { label: "Sudah dipesan", tone: "matcha" },
  rejected: { label: "Ditolak", tone: "clay" },
  cancelled: { label: "Dibatalkan", tone: "neutral" },
};
const URGENCY: Record<string, string> = { low: "Rendah", medium: "Sedang", high: "Mendesak" };

let seq = 0;
const blank = (): Line => ({ key: ++seq, po_item_id: "", description: "", qty: "1", unit: "" });

async function send<T>(path: string, body?: unknown): Promise<{ ok: boolean; data: T & { error?: string } }> {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers: { "x-requested-with": "hris", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  return { ok: res.ok, data };
}

function View({ initial }: { initial: PurchaseRequestsData }) {
  const toast = useToast();
  const [data, setData] = useState(initial);
  const [lines, setLines] = useState<Line[]>([blank()]);
  const [urgency, setUrgency] = useState("medium");
  const [due, setDue] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState<RequestRow | null>(null);
  const items = useMemo(() => new Map(data.items.map((i) => [i.id, i])), [data.items]);
  const byCategory = useMemo(() => data.categories.map((c) => ({ ...c, items: data.items.filter((i) => i.category_code === c.code) })).filter((c) => c.items.length), [data]);

  const refresh = async () => {
    const res = await send<PurchaseRequestsData>("/api/purchase-requests");
    if (res.ok) setData(res.data);
  };
  const set = (key: number, patch: Partial<Line>) => setLines((all) => all.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const res = await send<{ doc_no: string }>("/api/purchase-requests", {
      urgency, due_date: due || null, note,
      lines: lines.map((l) => ({ po_item_id: l.po_item_id || null, description: l.po_item_id ? "" : l.description, qty: Number(l.qty.replace(",", ".")), unit: l.unit })),
    });
    setBusy(false);
    if (!res.ok) return toast.error(res.data.error ?? "Permintaan belum terkirim.");
    toast.success(`Permintaan ${res.data.doc_no} terkirim ke Purchasing.`);
    setLines([blank()]); setNote(""); setDue("");
    void refresh();
  };

  const cancel = async () => {
    if (!cancelling) return;
    setBusy(true);
    const res = await send(`/api/purchase-requests/${cancelling.id}/cancel`, {});
    setBusy(false);
    setCancelling(null);
    if (!res.ok) return toast.error(res.data.error ?? "Permintaan tidak bisa dibatalkan.");
    toast.success("Permintaan dibatalkan.");
    void refresh();
  };

  if (initial.error) {
    return <Card><CardContent className="p-6 text-sm text-muted">{initial.error}</CardContent></Card>;
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-ink">Permintaan Barang</h1>
        <p className="text-sm text-muted">Minta barang ke tim Purchasing. Pilih dari daftar barang; kalau tidak ada, tulis sendiri namanya.</p>
      </div>

      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><PackagePlus className="h-5 w-5" />Permintaan baru</CardTitle></CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={submit}>
            <div className="space-y-3">
              {lines.map((l, i) => {
                const item = l.po_item_id ? items.get(l.po_item_id) : undefined;
                return (
                  <div key={l.key} className="grid gap-2 rounded-xl border border-line p-3 md:grid-cols-[2fr_6rem_6rem_auto] md:items-end">
                    <Field label={`Barang ${i + 1}`} required>
                      <Select value={l.po_item_id} aria-label={`Barang ${i + 1}`} onChange={(e) => { const it = items.get(e.target.value); set(l.key, { po_item_id: e.target.value, unit: it?.unit ?? l.unit }); }}>
                        <option value="">— Barang lain (tulis sendiri) —</option>
                        {byCategory.map((c) => (
                          <optgroup key={c.code} label={c.name}>
                            {c.items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
                          </optgroup>
                        ))}
                      </Select>
                      {!item ? <Input className="mt-2" placeholder="Nama barang, ukuran, merek bila perlu" maxLength={300} required value={l.description} onChange={(e) => set(l.key, { description: e.target.value })} /> : null}
                    </Field>
                    <Field label="Jumlah" required><Input inputMode="decimal" required value={l.qty} onChange={(e) => set(l.key, { qty: e.target.value })} /></Field>
                    <Field label="Satuan"><Input maxLength={20} placeholder="PCS" value={l.unit} onChange={(e) => set(l.key, { unit: e.target.value.toUpperCase() })} /></Field>
                    <Button type="button" variant="ghost" size="icon" aria-label="Hapus baris" onClick={() => setLines((all) => (all.length > 1 ? all.filter((x) => x.key !== l.key) : [blank()]))}><Trash2 className="h-4 w-4" /></Button>
                  </div>
                );
              })}
              <Button type="button" variant="outline" size="sm" onClick={() => setLines((all) => [...all, blank()])}><Plus className="h-4 w-4" />Tambah barang</Button>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Tingkat urgensi" required>
                <Select value={urgency} onChange={(e) => setUrgency(e.target.value)}>
                  <option value="low">Rendah</option>
                  <option value="medium">Sedang</option>
                  <option value="high">Mendesak</option>
                </Select>
              </Field>
              <Field label="Dibutuhkan paling lambat" hint="Boleh dikosongkan">
                <Input type="date" min={witaToday()} value={due} onChange={(e) => setDue(e.target.value)} />
              </Field>
            </div>
            <Field label="Catatan untuk Purchasing" hint="Mis. untuk apa, spesifikasi, atau supplier yang biasa dipakai">
              <Textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
            <div className="flex justify-end">
              <Button type="submit" disabled={busy}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}Kirim ke Purchasing</Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Permintaan saya</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {data.requests.length === 0 ? <p className="text-sm text-muted">Belum ada permintaan.</p> : data.requests.map((r) => (
            <div key={r.id} className="rounded-xl border border-line p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-ink">{r.doc_no}</span>
                <span className="text-xs text-muted">{formatDate(r.date)}</span>
                <Badge tone={STATUS[r.status].tone} dot>{STATUS[r.status].label}</Badge>
                {r.urgency === "high" ? <Badge tone="clay">Mendesak</Badge> : null}
                {r.status === "waiting" ? <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setCancelling(r)}>Batalkan</Button> : null}
              </div>
              <ul className="mt-2 text-sm text-ink">
                {r.lines.map((l, i) => <li key={i}>{l.description} × {Number(l.qty)} {l.unit}</li>)}
              </ul>
              <div className="mt-1 space-y-0.5 text-xs text-muted">
                {r.due_date ? <div>Dibutuhkan: {formatDate(r.due_date)} · Urgensi: {URGENCY[r.urgency] ?? "–"}</div> : null}
                {r.po_numbers.length ? <div>Nomor PO: {r.po_numbers.join(", ")}</div> : null}
                {r.status === "rejected" && r.reason ? <div className="text-clay">Alasan: {r.reason}</div> : null}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <ConfirmDialog open={Boolean(cancelling)} title={`Batalkan ${cancelling?.doc_no ?? ""}?`} message="Purchasing tidak akan memprosesnya lagi." confirmLabel="Ya, batalkan" tone="danger" busy={busy}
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

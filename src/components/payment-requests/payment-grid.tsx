"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown, ArrowUp, CheckCircle2, ChevronDown, ChevronRight, Columns3, Download, ExternalLink,
  Maximize2, Minimize2, Paperclip, RefreshCw, RotateCcw,
} from "lucide-react";
import type { PaymentRequest } from "@/lib/types";
import type { Locale } from "@/lib/i18n";
import { cn, formatDate, monthLabel, rupiah } from "@/lib/utils";
import { APPROVAL_LABEL, DEPT_LABEL, FLOW_LABEL, KIND_LABEL, eligibleForSheet } from "@/lib/payment-request";
import { useLocale } from "@/components/layout/locale-context";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import type { PaymentFileLinks } from "./payment-view";

/* ============================================================
   Excel view: the same filtered list as a spreadsheet, for organizing.
   - Gridlines, column letters, row numbers, frozen header and first columns.
   - Sort by any column, resize and hide columns, group rows with subtotals.
   - Select a cell or a range (click, shift-click, arrows); the status bar sums
     it like Excel does, and Cmd/Ctrl+C copies it as tab-separated text, so it
     pastes straight into Excel or Google Sheets.
   Layout preferences live in localStorage, per browser.
   ============================================================ */

const STR = {
  id: {
    group: "Kelompokkan", groupNone: "Tanpa kelompok",
    groupBy: { dept: "Departemen", kind: "Jenis", requester: "Pengaju", month: "Bulan pengajuan", flow: "Jalur", sheet: "Status sheet" },
    columns: "Kolom", reset: "Atur ulang tampilan",
    full: "Layar penuh", exitFull: "Keluar layar penuh",
    download: "Unduh .xlsx",
    rows: (n: number) => `${n} baris`, total: "Total",
    cells: (n: number) => `${n} sel dipilih`, sum: "Jumlah", avg: "Rata-rata", count: "Isi",
    copied: (n: number) => `${n} sel disalin, siap ditempel ke Excel`,
    hint: "Klik sel · Shift untuk blok · ⌘/Ctrl+C salin · Enter buka detail",
    open: "Buka detail", retry: "Kirim ulang ke sheet",
    synced: "Masuk sheet", failed: "Belum masuk sheet", noApproval: "Tanpa persetujuan",
    sortAsc: "Urutkan naik", sortDesc: "Urutkan turun",
    resize: "Ubah lebar kolom",
    grid: "Tabel pengajuan pembayaran",
    expand: "Buka kelompok", collapse: "Tutup kelompok",
    empty: "—",
  },
  en: {
    group: "Group", groupNone: "No grouping",
    groupBy: { dept: "Department", kind: "Type", requester: "Requester", month: "Month submitted", flow: "Flow", sheet: "Sheet status" },
    columns: "Columns", reset: "Reset layout",
    full: "Full screen", exitFull: "Exit full screen",
    download: "Download .xlsx",
    rows: (n: number) => `${n} rows`, total: "Total",
    cells: (n: number) => `${n} cells selected`, sum: "Sum", avg: "Average", count: "Count",
    copied: (n: number) => `${n} cells copied, ready to paste into Excel`,
    hint: "Click a cell · Shift for a range · ⌘/Ctrl+C copy · Enter opens details",
    open: "Open details", retry: "Resend to sheet",
    synced: "In sheet", failed: "Not in sheet", noApproval: "No approval",
    sortAsc: "Sort ascending", sortDesc: "Sort descending",
    resize: "Resize column",
    grid: "Payment requests table",
    expand: "Expand group", collapse: "Collapse group",
    empty: "—",
  },
} as const;

type GroupKey = "none" | keyof (typeof STR)["id"]["groupBy"];
type ColKey =
  | "submitted" | "invoiceDate" | "description" | "vendor" | "requester" | "dept" | "kind"
  | "flow" | "approval" | "amount" | "due" | "sheet" | "files" | "notes";

interface Ctx {
  locale: Locale;
  t: (typeof STR)[Locale];
  links: PaymentFileLinks;
}

interface Col {
  key: ColKey;
  label: Record<Locale, string>;
  width: number;
  align?: "right";
  /** Sort and sum value. */
  value: (r: PaymentRequest, c: Ctx) => string | number;
  /** What a copy puts on the clipboard. */
  text: (r: PaymentRequest, c: Ctx) => string;
}

const dmy = (d?: string | null) => (d ? d.slice(0, 10).split("-").reverse().join("/") : "");
const kindText = (r: PaymentRequest, l: Locale) =>
  KIND_LABEL[l][r.kind] + (r.kind === "other" && r.kindOther ? `: ${r.kindOther}` : "");
const approvalText = (r: PaymentRequest, c: Ctx) =>
  r.flow === "dinas" ? APPROVAL_LABEL[c.locale][r.approvalStatus] : c.t.noApproval;
const sheetText = (r: PaymentRequest, c: Ctx) =>
  !eligibleForSheet(r) ? "" : r.sheetStatus === "synced" ? c.t.synced : c.t.failed;
/** The WITA month (YYYY-MM) a request was submitted in. */
const witaMonth = (iso: string) => new Date(new Date(iso).getTime() + 8 * 3600_000).toISOString().slice(0, 7);

const COLS: Col[] = [
  { key: "submitted", label: { id: "Tgl pengajuan", en: "Submitted" }, width: 124,
    value: (r) => r.submittedAt, text: (r, c) => formatDate(r.submittedAt, "short", c.locale) },
  { key: "description", label: { id: "Deskripsi", en: "Description" }, width: 340,
    value: (r) => r.description.toLowerCase(), text: (r) => r.description },
  { key: "vendor", label: { id: "Vendor", en: "Vendor" }, width: 150,
    value: (r) => (r.vendorName ?? "").toLowerCase(), text: (r) => r.vendorName ?? "" },
  { key: "amount", label: { id: "Nominal", en: "Amount" }, width: 136, align: "right",
    value: (r) => r.totalAmount, text: (r) => String(r.totalAmount) },
  { key: "requester", label: { id: "Pengaju", en: "Requester" }, width: 170,
    value: (r) => r.requesterName.toLowerCase(), text: (r) => r.requesterName },
  { key: "dept", label: { id: "Departemen", en: "Department" }, width: 130,
    value: (r, c) => DEPT_LABEL[c.locale][r.department], text: (r, c) => DEPT_LABEL[c.locale][r.department] },
  { key: "kind", label: { id: "Jenis", en: "Type" }, width: 190,
    value: (r, c) => kindText(r, c.locale), text: (r, c) => kindText(r, c.locale) },
  { key: "invoiceDate", label: { id: "Tgl invoice", en: "Invoice date" }, width: 112,
    value: (r) => r.invoiceDate ?? "", text: (r) => dmy(r.invoiceDate) },
  { key: "flow", label: { id: "Jalur", en: "Flow" }, width: 150,
    value: (r, c) => FLOW_LABEL[c.locale][r.flow], text: (r, c) => FLOW_LABEL[c.locale][r.flow] },
  { key: "approval", label: { id: "Persetujuan", en: "Approval" }, width: 150,
    value: (r, c) => approvalText(r, c), text: (r, c) => approvalText(r, c) },
  { key: "sheet", label: { id: "Google Sheet", en: "Google Sheet" }, width: 160,
    value: (r, c) => sheetText(r, c), text: (r, c) => sheetText(r, c) },
  { key: "due", label: { id: "Jatuh tempo", en: "Due date" }, width: 112,
    value: (r) => r.dueDate ?? "", text: (r) => dmy(r.dueDate) },
  { key: "files", label: { id: "Lampiran", en: "Attachments" }, width: 104,
    value: (r) => (r.invoicePaths ?? []).length,
    text: (r, c) => (c.links[r.id]?.invoices ?? []).join(" ") },
  { key: "notes", label: { id: "Catatan", en: "Notes" }, width: 220,
    value: (r) => (r.moreDetails ?? "").toLowerCase(), text: (r) => r.moreDetails ?? "" },
];
const COL_BY_KEY = Object.fromEntries(COLS.map((c) => [c.key, c])) as Record<ColKey, Col>;

const ROWNUM_W = 52;
/** First data columns that stay put while scrolling sideways, on screens wide enough to spare them. */
const FROZEN_WIDE = 2;
const MIN_W = 64;
const PREFS_KEY = "payment-grid:v1";

interface Prefs {
  hidden: ColKey[];
  widths: Partial<Record<ColKey, number>>;
  group: GroupKey;
  sort: { key: ColKey; dir: "asc" | "desc" };
}
const DEFAULT_PREFS: Prefs = { hidden: ["notes"], widths: {}, group: "none", sort: { key: "submitted", dir: "desc" } };

function readPrefs(): Prefs {
  try {
    const raw = typeof window !== "undefined" ? localStorage.getItem(PREFS_KEY) : null;
    if (!raw) return DEFAULT_PREFS;
    const p = JSON.parse(raw) as Partial<Prefs>;
    return {
      hidden: (p.hidden ?? DEFAULT_PREFS.hidden).filter((k) => k in COL_BY_KEY),
      widths: p.widths ?? {},
      group: p.group ?? "none",
      sort: p.sort && p.sort.key in COL_BY_KEY ? p.sort : DEFAULT_PREFS.sort,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

const letter = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : letter(Math.floor(i / 26) - 1) + letter(i % 26));

type Item =
  | { type: "group"; key: string; label: string; count: number; sum: number; open: boolean }
  | { type: "row"; r: PaymentRequest; n: number; idx: number };

interface Pos { r: number; c: number }

export function PaymentGrid({
  rows,
  fileLinks,
  canManage,
  busyId,
  onOpen,
  onRetry,
  onDownload,
}: {
  rows: PaymentRequest[];
  fileLinks: PaymentFileLinks;
  canManage: boolean;
  busyId: string | null;
  onOpen: (id: string) => void;
  onRetry: (r: PaymentRequest) => void;
  onDownload: () => void;
}) {
  const locale = useLocale();
  const t = STR[locale];
  const toast = useToast();
  const ctx: Ctx = useMemo(() => ({ locale, t, links: fileLinks }), [locale, t, fileLinks]);

  // The grid only mounts after a click (or after the page has hydrated), so
  // reading localStorage here cannot cause a hydration mismatch.
  const [prefs, setPrefs] = useState<Prefs>(readPrefs);
  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* storage full or blocked: the layout just isn't remembered */
    }
  }, [prefs]);

  const [full, setFull] = useState(false);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const [anchor, setAnchor] = useState<Pos | null>(null);
  const [focus, setFocus] = useState<Pos | null>(null);
  const [colsOpen, setColsOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  const cols = useMemo(() => COLS.filter((c) => !prefs.hidden.includes(c.key)), [prefs.hidden]);
  // On a phone, two frozen columns would fill the screen; only the row numbers stay.
  const [frozenN, setFrozenN] = useState(FROZEN_WIDE);
  useEffect(() => {
    const mq = matchMedia("(min-width: 768px)");
    const sync = () => setFrozenN(mq.matches ? FROZEN_WIDE : 0);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const width = (k: ColKey) => prefs.widths[k] ?? COL_BY_KEY[k].width;
  const lefts = useMemo(() => {
    const out: number[] = [];
    let x = ROWNUM_W;
    cols.forEach((c, i) => {
      out.push(i < frozenN ? x : -1);
      x += prefs.widths[c.key] ?? c.width;
    });
    return out;
  }, [cols, prefs.widths, frozenN]);
  const tableW = ROWNUM_W + cols.reduce((s, c) => s + width(c.key), 0);

  /* ---- sort, then group ---- */
  const sorted = useMemo(() => {
    const col = COL_BY_KEY[prefs.sort.key];
    const dir = prefs.sort.dir === "asc" ? 1 : -1;
    const val = new Map(rows.map((r) => [r.id, col.value(r, ctx)]));
    return [...rows].sort((a, b) => {
      const x = val.get(a.id)!, y = val.get(b.id)!;
      const d = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "id");
      return d * dir || b.submittedAt.localeCompare(a.submittedAt);
    });
  }, [rows, prefs.sort, ctx]);

  const groupOf = useCallback(
    (r: PaymentRequest): [string, string] => {
      switch (prefs.group) {
        case "dept": return [r.department, DEPT_LABEL[locale][r.department]];
        case "kind": return [r.kind, KIND_LABEL[locale][r.kind]];
        case "requester": return [r.requesterName, r.requesterName];
        case "flow": return [r.flow, FLOW_LABEL[locale][r.flow]];
        case "sheet": {
          const s = sheetText(r, ctx) || t.noApproval;
          return [s, s];
        }
        case "month": {
          const m = witaMonth(r.submittedAt);
          return [m, monthLabel(m, locale)];
        }
        default: return ["", ""];
      }
    },
    [prefs.group, locale, ctx, t],
  );

  /** What the table draws, and the data rows the selection moves over. */
  const { items, data } = useMemo(() => {
    const items: Item[] = [];
    const data: PaymentRequest[] = [];
    const push = (r: PaymentRequest, n: number) => {
      items.push({ type: "row", r, n, idx: data.length });
      data.push(r);
    };
    if (prefs.group === "none") {
      sorted.forEach((r, i) => push(r, i + 1));
      return { items, data };
    }
    const groups = new Map<string, { label: string; rows: PaymentRequest[] }>();
    for (const r of sorted) {
      const [k, label] = groupOf(r);
      const g = groups.get(k) ?? { label, rows: [] };
      g.rows.push(r);
      groups.set(k, g);
    }
    const keys = [...groups.keys()].sort((a, b) =>
      prefs.group === "month" ? b.localeCompare(a) : groups.get(a)!.label.localeCompare(groups.get(b)!.label, "id"),
    );
    let n = 0;
    for (const k of keys) {
      const g = groups.get(k)!;
      const open = !closed.has(k);
      items.push({ type: "group", key: k, label: g.label, count: g.rows.length, sum: g.rows.reduce((s, r) => s + r.totalAmount, 0), open });
      for (const r of g.rows) {
        n++;
        if (open) push(r, n);
      }
    }
    return { items, data };
  }, [sorted, prefs.group, groupOf, closed]);

  // A new sort, filter or grouping invalidates any selection.
  useEffect(() => {
    setAnchor(null);
    setFocus(null);
  }, [rows, prefs.sort, prefs.group, prefs.hidden, closed]);

  const range = useMemo(() => {
    if (!anchor || !focus) return null;
    return {
      r0: Math.min(anchor.r, focus.r), r1: Math.max(anchor.r, focus.r),
      c0: Math.min(anchor.c, focus.c), c1: Math.max(anchor.c, focus.c),
    };
  }, [anchor, focus]);

  /* ---- status bar: Excel's count / sum / average of the selection ---- */
  const status = useMemo(() => {
    if (!range) return null;
    const cells = (range.r1 - range.r0 + 1) * (range.c1 - range.c0 + 1);
    const amountCol = cols.findIndex((c) => c.key === "amount");
    if (amountCol < range.c0 || amountCol > range.c1) return { cells, sum: null as number | null, n: 0 };
    let sum = 0, n = 0;
    for (let r = range.r0; r <= range.r1; r++) {
      sum += data[r].totalAmount;
      n++;
    }
    return { cells, sum, n };
  }, [range, cols, data]);
  const total = useMemo(() => rows.reduce((s, r) => s + r.totalAmount, 0), [rows]);

  /* ---- interaction ---- */
  const select = useCallback((p: Pos, extend: boolean) => {
    setFocus(p);
    if (!extend) setAnchor(p);
    else setAnchor((a) => a ?? p);
  }, []);

  useEffect(() => {
    if (!focus) return;
    scroller.current
      ?.querySelector<HTMLElement>(`[data-r="${focus.r}"][data-c="${focus.c}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [focus]);

  async function copy() {
    if (!range) return;
    const lines: string[] = [];
    for (let r = range.r0; r <= range.r1; r++) {
      const cells: string[] = [];
      for (let c = range.c0; c <= range.c1; c++) cells.push(cols[c].text(data[r], ctx).replace(/[\t\n]+/g, " "));
      lines.push(cells.join("\t"));
    }
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      toast.success(t.copied((range.r1 - range.r0 + 1) * (range.c1 - range.c0 + 1)));
    } catch {
      /* clipboard blocked: nothing to undo */
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copy();
      return;
    }
    if (e.key === "Escape") {
      if (range) { setAnchor(null); setFocus(null); }
      else if (full) setFull(false);
      return;
    }
    if (!data.length) return;
    const cur = focus ?? { r: 0, c: 0 };
    const lastR = data.length - 1, lastC = cols.length - 1;
    const page = 15;
    const moves: Record<string, Pos> = {
      ArrowUp: { r: Math.max(0, cur.r - 1), c: cur.c },
      ArrowDown: { r: Math.min(lastR, cur.r + 1), c: cur.c },
      ArrowLeft: { r: cur.r, c: Math.max(0, cur.c - 1) },
      ArrowRight: { r: cur.r, c: Math.min(lastC, cur.c + 1) },
      PageUp: { r: Math.max(0, cur.r - page), c: cur.c },
      PageDown: { r: Math.min(lastR, cur.r + page), c: cur.c },
      Home: { r: e.metaKey || e.ctrlKey ? 0 : cur.r, c: 0 },
      End: { r: e.metaKey || e.ctrlKey ? lastR : cur.r, c: lastC },
      Tab: { r: cur.r, c: e.shiftKey ? Math.max(0, cur.c - 1) : Math.min(lastC, cur.c + 1) },
    };
    if (e.key === "Enter" && focus) {
      e.preventDefault();
      onOpen(data[focus.r].id);
      return;
    }
    const next = moves[e.key];
    if (!next) return;
    if (e.key === "Tab" && ((e.shiftKey && cur.c === 0) || (!e.shiftKey && cur.c === lastC))) return; // let focus leave
    e.preventDefault();
    select(next, e.shiftKey && e.key !== "Tab");
  }

  function onCellPointer(e: React.MouseEvent) {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-r][data-c]");
    if (!el || (e.target as HTMLElement).closest("a,button")) return;
    select({ r: Number(el.dataset.r), c: Number(el.dataset.c) }, e.shiftKey);
  }

  function onCellDouble(e: React.MouseEvent) {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-r]");
    if (!el || (e.target as HTMLElement).closest("a,button")) return;
    onOpen(data[Number(el.dataset.r)].id);
  }

  function sortBy(k: ColKey) {
    setPrefs((p) => ({
      ...p,
      sort: p.sort.key === k ? { key: k, dir: p.sort.dir === "asc" ? "desc" : "asc" } : { key: k, dir: k === "amount" || k === "submitted" ? "desc" : "asc" },
    }));
  }

  function startResize(e: React.PointerEvent, k: ColKey) {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX, w0 = width(k);
    const move = (ev: PointerEvent) =>
      setPrefs((p) => ({ ...p, widths: { ...p.widths, [k]: Math.max(MIN_W, Math.round(w0 + ev.clientX - x0)) } }));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function toggleGroup(k: string) {
    setClosed((cur) => {
      const next = new Set(cur);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }

  // Full screen: lock the page behind it; Escape (handled above) leaves.
  useEffect(() => {
    if (!full) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [full]);

  const frozenStyle = (i: number): React.CSSProperties | undefined => (lefts[i] >= 0 ? { left: lefts[i] } : undefined);

  return (
    <div className={cn("flex flex-col gap-2", full && "fixed inset-0 z-50 bg-cream p-3 sm:p-4")}>
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-xs font-medium text-muted">
          <span className="hidden sm:inline">{t.group}</span>
          <Select
            value={prefs.group}
            onChange={(e) => {
              setClosed(new Set());
              setPrefs((p) => ({ ...p, group: e.target.value as GroupKey }));
            }}
            aria-label={t.group}
            className="h-9 w-auto min-w-40 text-xs"
          >
            <option value="none">{t.groupNone}</option>
            {(Object.keys(t.groupBy) as (keyof typeof t.groupBy)[]).map((k) => (
              <option key={k} value={k}>{t.groupBy[k]}</option>
            ))}
          </Select>
        </label>

        <div className="relative">
          <Button variant="outline" size="sm" className="h-9" aria-expanded={colsOpen} onClick={() => setColsOpen((o) => !o)}>
            <Columns3 className="h-4 w-4" aria-hidden /> {t.columns}
            <span className="rounded-md bg-sand px-1.5 py-0.5 text-[10px] tabular-nums text-faint">{cols.length}/{COLS.length}</span>
          </Button>
          {colsOpen && (
            <>
              <button type="button" aria-hidden tabIndex={-1} className="fixed inset-0 z-10 cursor-default" onClick={() => setColsOpen(false)} />
              <div className="absolute left-0 top-full z-20 mt-1.5 w-60 rounded-2xl border border-line bg-panel p-1.5 shadow-lg">
                {COLS.map((c) => {
                  const on = !prefs.hidden.includes(c.key);
                  const last = on && cols.length === 1;
                  return (
                    <label key={c.key} className={cn("flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm text-ink hover:bg-cream", last && "cursor-not-allowed opacity-50")}>
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-forest-600"
                        checked={on}
                        disabled={last}
                        onChange={() =>
                          setPrefs((p) => ({ ...p, hidden: on ? [...p.hidden, c.key] : p.hidden.filter((k) => k !== c.key) }))
                        }
                      />
                      {c.label[locale]}
                    </label>
                  );
                })}
                <button
                  type="button"
                  onClick={() => { setPrefs(DEFAULT_PREFS); setClosed(new Set()); setColsOpen(false); }}
                  className="mt-1 flex w-full cursor-pointer items-center gap-2 border-t border-line px-2.5 pb-1 pt-2 text-xs font-medium text-muted hover:text-ink"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden /> {t.reset}
                </button>
              </div>
            </>
          )}
        </div>

        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" className="h-9" onClick={() => setFull((f) => !f)} aria-pressed={full}>
            {full ? <Minimize2 className="h-4 w-4" aria-hidden /> : <Maximize2 className="h-4 w-4" aria-hidden />}
            <span className="hidden sm:inline">{full ? t.exitFull : t.full}</span>
          </Button>
          <Button variant="outline" size="sm" className="h-9" onClick={onDownload}>
            <Download className="h-4 w-4" aria-hidden /> <span className="hidden sm:inline">{t.download}</span>
          </Button>
        </div>
      </div>

      {/* the sheet */}
      <div className={cn("flex min-h-0 flex-col overflow-hidden rounded-2xl border border-line bg-panel", full ? "flex-1" : "h-[calc(100dvh-17rem)] min-h-[26rem]")}>
        <div
          ref={scroller}
          role="grid"
          aria-label={t.grid}
          aria-rowcount={data.length + 1}
          aria-colcount={cols.length + 1}
          aria-multiselectable
          tabIndex={0}
          onKeyDown={onKeyDown}
          onMouseDown={onCellPointer}
          onDoubleClick={onCellDouble}
          className="relative min-h-0 flex-1 overflow-auto overscroll-contain text-[13px] focus-visible:outline-none"
        >
          <table className="border-separate border-spacing-0" style={{ width: tableW, tableLayout: "fixed" }}>
            <colgroup>
              <col style={{ width: ROWNUM_W }} />
              {cols.map((c) => <col key={c.key} style={{ width: width(c.key) }} />)}
            </colgroup>
            <thead>
              {/* column letters, like a sheet */}
              <tr className="h-6">
                <th aria-hidden className="sticky left-0 top-0 z-30 border-b border-r border-line bg-[#efede2]" />
                {cols.map((c, i) => (
                  <th
                    key={c.key}
                    aria-hidden
                    style={frozenStyle(i)}
                    className={cn(
                      "sticky top-0 border-b border-r border-line text-center text-[10px] font-medium tracking-wide text-faint",
                      lefts[i] >= 0 ? "z-30" : "z-20",
                      range && i >= range.c0 && i <= range.c1 ? "bg-forest-100 text-forest-700" : "bg-[#efede2]",
                    )}
                  >
                    {letter(i)}
                  </th>
                ))}
              </tr>
              <tr className="h-9">
                <th className="sticky left-0 top-6 z-30 border-b-2 border-r border-b-forest-200 border-r-line bg-[#f7f6ef] text-[10px] font-medium text-faint">#</th>
                {cols.map((c, i) => {
                  const sorted = prefs.sort.key === c.key ? prefs.sort.dir : null;
                  return (
                    <th
                      key={c.key}
                      role="columnheader"
                      aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"}
                      style={frozenStyle(i)}
                      className={cn(
                        "group/h sticky top-6 border-b-2 border-r border-b-forest-200 border-r-line bg-[#f7f6ef] p-0 text-left text-xs font-semibold text-ink",
                        lefts[i] >= 0 ? "z-30" : "z-20",
                        i === frozenN - 1 && "shadow-[2px_0_0_0_var(--color-line)]",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => sortBy(c.key)}
                        title={sorted === "asc" ? t.sortDesc : t.sortAsc}
                        className={cn(
                          "flex h-9 w-full cursor-pointer items-center gap-1 px-2.5 transition-colors hover:bg-sand/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-forest-400",
                          c.align === "right" && "flex-row-reverse text-right",
                        )}
                      >
                        <span className="truncate">{c.label[locale]}</span>
                        {sorted === "asc" ? (
                          <ArrowUp className="h-3.5 w-3.5 shrink-0 text-forest-600" aria-hidden />
                        ) : sorted === "desc" ? (
                          <ArrowDown className="h-3.5 w-3.5 shrink-0 text-forest-600" aria-hidden />
                        ) : (
                          <ArrowDown className="h-3.5 w-3.5 shrink-0 text-faint opacity-0 transition-opacity group-hover/h:opacity-60" aria-hidden />
                        )}
                      </button>
                      <span
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={`${t.resize}: ${c.label[locale]}`}
                        onPointerDown={(e) => startResize(e, c.key)}
                        className="absolute right-0 top-0 z-10 h-full w-2.5 cursor-col-resize touch-none after:absolute after:inset-y-1.5 after:right-0 after:w-0.5 after:rounded after:bg-forest-400 after:opacity-0 hover:after:opacity-100"
                      />
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {items.map((it) =>
                it.type === "group" ? (
                  <GroupRow
                    key={`g:${it.key}`}
                    item={it}
                    cols={cols}
                    lefts={lefts}
                    frozenN={frozenN}
                    t={t}
                    onToggle={toggleGroup}
                  />
                ) : (
                  <GridRow
                    key={it.r.id}
                    r={it.r}
                    n={it.n}
                    idx={it.idx}
                    cols={cols}
                    lefts={lefts}
                    frozenN={frozenN}
                    ctx={ctx}
                    canManage={canManage}
                    busy={busyId === it.r.id}
                    sel={range && it.idx >= range.r0 && it.idx <= range.r1 ? range : null}
                    focusC={focus && focus.r === it.idx ? focus.c : -1}
                    onOpen={onOpen}
                    onRetry={onRetry}
                  />
                ),
              )}
            </tbody>
          </table>
        </div>

        {/* status bar */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line bg-[#f7f6ef] px-3 py-1.5 text-[11px] text-muted" aria-live="polite">
          <span className="font-medium text-ink tabular-nums">{t.rows(rows.length)}</span>
          <span className="tabular-nums">{t.total}: <span className="font-medium text-ink">{rupiah(total)}</span></span>
          {status && status.cells > 1 && (
            <>
              <span className="h-3 w-px bg-line" aria-hidden />
              <span className="tabular-nums">{t.cells(status.cells)}</span>
              {status.sum !== null && (
                <>
                  <span className="tabular-nums">{t.sum}: <span className="font-semibold text-forest-700">{rupiah(status.sum)}</span></span>
                  <span className="hidden tabular-nums sm:inline">{t.avg}: <span className="font-medium text-ink">{rupiah(Math.round(status.sum / status.n))}</span></span>
                </>
              )}
            </>
          )}
          <span className="ml-auto hidden text-faint lg:inline">{t.hint}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * A group header: name, count and subtotal in one cell frozen over the first
 * columns, so it stays readable however far the sheet is scrolled sideways.
 */
const GroupRow = memo(function GroupRow({
  item,
  cols,
  lefts,
  frozenN,
  t,
  onToggle,
}: {
  item: Extract<Item, { type: "group" }>;
  cols: Col[];
  lefts: number[];
  frozenN: number;
  t: (typeof STR)[Locale];
  onToggle: (k: string) => void;
}) {
  const Icon = item.open ? ChevronDown : ChevronRight;
  const frozen = Math.min(frozenN, cols.length);
  const cell = "h-8 border-b border-forest-200/70 bg-forest-50 p-0";
  return (
    <tr>
      <td className={cn(cell, "sticky left-0 z-10 border-r border-r-forest-200/60")} />
      <td
        colSpan={frozen || cols.length}
        style={frozen ? { left: lefts[0] } : undefined}
        className={cn(cell, frozen && "sticky z-10 shadow-[2px_0_0_0_var(--color-line)]")}
      >
        {/* Nothing frozen (phones): the label itself sticks beside the row numbers. */}
        <button
          style={frozen ? undefined : { left: ROWNUM_W, maxWidth: "calc(100vw - 7rem)" }}
          type="button"
          onClick={() => onToggle(item.key)}
          aria-expanded={item.open}
          aria-label={`${item.open ? t.collapse : t.expand}: ${item.label}`}
          className={cn(frozen ? "w-full" : "sticky w-[calc(100vw-7rem)]", "flex h-8 cursor-pointer items-center gap-2 px-2.5 text-left text-xs font-semibold text-forest-800 transition-colors hover:bg-forest-100/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-forest-400")}
        >
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="truncate">{item.label}</span>
          <span className="shrink-0 rounded-md bg-forest-100 px-1.5 py-0.5 text-[10px] tabular-nums text-forest-700">{item.count}</span>
          <span className="ml-auto shrink-0 tabular-nums">{rupiah(item.sum)}</span>
        </button>
      </td>
      {frozen > 0 && cols.length > frozen && <td colSpan={cols.length - frozen} className={cell} />}
    </tr>
  );
});

const GridRow = memo(function GridRow({
  r,
  n,
  idx,
  cols,
  lefts,
  frozenN,
  ctx,
  canManage,
  busy,
  sel,
  focusC,
  onOpen,
  onRetry,
}: {
  r: PaymentRequest;
  n: number;
  idx: number;
  cols: Col[];
  lefts: number[];
  frozenN: number;
  ctx: Ctx;
  canManage: boolean;
  busy: boolean;
  sel: { r0: number; r1: number; c0: number; c1: number } | null;
  focusC: number;
  onOpen: (id: string) => void;
  onRetry: (r: PaymentRequest) => void;
}) {
  const { t, locale } = ctx;
  return (
    <tr className="group/r h-9" aria-rowindex={idx + 2}>
      <td
        className={cn(
          "sticky left-0 z-10 border-b border-r border-line p-0 text-center text-[11px] tabular-nums",
          sel ? "bg-forest-100 font-semibold text-forest-700" : "bg-[#f7f6ef] text-faint",
        )}
      >
        <button
          type="button"
          onClick={() => onOpen(r.id)}
          aria-label={`${t.open}: ${r.description}`}
          title={t.open}
          className="relative flex h-9 w-full cursor-pointer items-center justify-center transition-colors hover:bg-forest-100 hover:text-forest-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-forest-400"
        >
          <span className="group-hover/r:hidden">{n}</span>
          <ExternalLink className="hidden h-3.5 w-3.5 group-hover/r:block" aria-hidden />
        </button>
      </td>
      {cols.map((c, i) => {
        const inSel = !!sel && i >= sel.c0 && i <= sel.c1;
        const isFocus = focusC === i;
        const frozen = lefts[i] >= 0;
        return (
          <td
            key={c.key}
            role="gridcell"
            aria-selected={inSel}
            data-r={idx}
            data-c={i}
            style={frozen ? { left: lefts[i] } : undefined}
            className={cn(
              "relative cursor-cell select-none truncate border-b border-r border-line px-2.5",
              c.align === "right" && "text-right tabular-nums",
              frozen && "sticky z-10",
              i === frozenN - 1 && "shadow-[2px_0_0_0_var(--color-line)]",
              inSel ? "bg-forest-50" : frozen ? "bg-panel group-hover/r:bg-[#fbfaf5]" : "group-hover/r:bg-[#fbfaf5]",
              isFocus && "outline outline-2 -outline-offset-2 outline-forest-600",
            )}
          >
            <CellBody col={c.key} r={r} ctx={ctx} canManage={canManage} busy={busy} onRetry={onRetry} locale={locale} />
          </td>
        );
      })}
    </tr>
  );
});

function CellBody({
  col,
  r,
  ctx,
  canManage,
  busy,
  onRetry,
  locale,
}: {
  col: ColKey;
  r: PaymentRequest;
  ctx: Ctx;
  canManage: boolean;
  busy: boolean;
  onRetry: (r: PaymentRequest) => void;
  locale: Locale;
}) {
  const { t } = ctx;
  switch (col) {
    case "amount":
      return <span className="font-medium text-ink">{rupiah(r.totalAmount)}</span>;
    case "description":
      return <span className="font-medium text-ink" title={r.description}>{r.description}</span>;
    case "approval":
      if (r.flow !== "dinas") return <span className="text-faint">{t.empty}</span>;
      return <Pill tone={r.approvalStatus}>{APPROVAL_LABEL[locale][r.approvalStatus]}</Pill>;
    case "flow":
      return <span className="text-muted">{FLOW_LABEL[locale][r.flow]}</span>;
    case "sheet":
      if (!eligibleForSheet(r)) return <span className="text-faint">{t.empty}</span>;
      if (r.sheetStatus === "synced")
        return (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-forest-700">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> {t.synced}
          </span>
        );
      return (
        <span className="inline-flex items-center gap-1.5">
          <span className="text-xs font-medium text-clay">{t.failed}</span>
          {canManage && (
            <button
              type="button"
              onClick={() => onRetry(r)}
              disabled={busy}
              title={r.sheetError ?? t.retry}
              aria-label={t.retry}
              className="cursor-pointer rounded-md p-0.5 text-muted transition-colors hover:bg-sand hover:text-ink disabled:opacity-50"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} aria-hidden />
            </button>
          )}
        </span>
      );
    case "files": {
      const links = ctx.links[r.id]?.invoices ?? [];
      if (!links.length) return <span className="text-faint">{t.empty}</span>;
      return (
        <a
          href={links[0]}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 rounded-md px-1 text-xs font-medium text-sky underline-offset-2 hover:underline"
        >
          <Paperclip className="h-3.5 w-3.5" aria-hidden /> {links.length}
        </a>
      );
    }
    default: {
      const v = COL_BY_KEY[col].text(r, ctx);
      return v ? <span className={col === "submitted" || col === "invoiceDate" || col === "due" ? "tabular-nums text-muted" : "text-ink"}>{v}</span> : <span className="text-faint">{t.empty}</span>;
    }
  }
}

const PILL: Record<PaymentRequest["approvalStatus"], string> = {
  waiting_ops: "bg-gold-soft text-[#8a6512]",
  waiting_finance: "bg-sky-soft text-sky",
  approved: "bg-forest-100 text-forest-700",
  rejected: "bg-clay-soft text-clay",
};

function Pill({ tone, children }: { tone: PaymentRequest["approvalStatus"]; children: React.ReactNode }) {
  return <span className={cn("inline-flex rounded-md px-1.5 py-0.5 text-[11px] font-medium", PILL[tone])}>{children}</span>;
}

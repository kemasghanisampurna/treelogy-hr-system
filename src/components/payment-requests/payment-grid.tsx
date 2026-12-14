"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown, ArrowUp, ChevronDown, ChevronRight, Columns3, Download, ExternalLink,
  FileCheck2, FileImage, FileText, Lock, Maximize2, Minimize2, RotateCcw,
} from "lucide-react";
import type { PaymentRequest } from "@/lib/types";
import type { Locale } from "@/lib/i18n";
import { cn, formatDate, monthLabel, rupiah } from "@/lib/utils";
import { APPROVAL_LABEL, DEPT_LABEL, FLOW_LABEL, KIND_LABEL, PAY_LABEL, payText, payable } from "@/lib/payment-request";
import { useLocale } from "@/components/layout/locale-context";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import type { PaymentFileLinks } from "./payment-view";
import { PaidStatus } from "./payment-paid";

/* ============================================================
   Excel view: the same filtered list as a spreadsheet, for organizing.
   - Gridlines, column letters, row numbers, frozen header and first columns.
   - Sort by any column, resize and hide columns, group rows with subtotals.
   - Selecting works like Excel: click a cell, drag or shift-click a block,
     click a column letter or row number for the whole column or row, arrows
     and shift-arrows, Cmd/Ctrl+A. The status bar sums the block, and Cmd/Ctrl+C
     copies it as tab-separated text (marked with a dashed border), so it pastes
     straight into Excel or Google Sheets.
   - Read-only: the formula bar shows the active cell in full, and a double-click
     (or F2) opens the cell like Excel's edit mode, with a caret and selectable
     text, but nothing typed, pasted or deleted changes it.
   Layout preferences live in localStorage, per browser.
   ============================================================ */

const STR = {
  id: {
    group: "Kelompokkan", groupNone: "Tanpa kelompok",
    groupBy: { pay: "Status bayar", dept: "Departemen", kind: "Jenis", requester: "Pengaju", month: "Bulan pengajuan", flow: "Jalur" },
    notPayable: "Menunggu persetujuan",
    columns: "Kolom", reset: "Atur ulang tampilan",
    full: "Layar penuh", exitFull: "Keluar layar penuh",
    download: "Unduh .xlsx",
    rows: (n: number) => `${n} baris`, total: "Total",
    cells: (n: number) => `${n} sel dipilih`, sum: "Jumlah", avg: "Rata-rata", count: "Isi",
    copied: (n: number) => `${n} sel disalin, siap ditempel ke Excel`,
    hint: "Seret untuk blok · Klik 2× lihat isi · ⌘/Ctrl+C salin · ⌘/Ctrl+Enter buka detail",
    open: "Buka detail", noApproval: "Tanpa persetujuan",
    readOnly: "Hanya baca", readOnlyHint: "Excel view hanya baca. Ubah data lewat detail pengajuan.",
    nameBox: "Sel aktif", cellValue: "Isi sel aktif", selectAll: "Pilih semua",
    attachment: (i: number, n: number) => `Buka lampiran faktur ${i} dari ${n}`,
    approvalFile: "Bukti", approvalFileOpen: "Buka bukti persetujuan atasan",
    sortAsc: "Urutkan naik", sortDesc: "Urutkan turun",
    resize: "Ubah lebar kolom",
    grid: "Tabel pengajuan pembayaran",
    expand: "Buka kelompok", collapse: "Tutup kelompok",
    empty: "—",
  },
  en: {
    group: "Group", groupNone: "No grouping",
    groupBy: { pay: "Payment status", dept: "Department", kind: "Type", requester: "Requester", month: "Month submitted", flow: "Flow" },
    notPayable: "Awaiting approval",
    columns: "Columns", reset: "Reset layout",
    full: "Full screen", exitFull: "Exit full screen",
    download: "Download .xlsx",
    rows: (n: number) => `${n} rows`, total: "Total",
    cells: (n: number) => `${n} cells selected`, sum: "Sum", avg: "Average", count: "Count",
    copied: (n: number) => `${n} cells copied, ready to paste into Excel`,
    hint: "Drag for a block · Double-click to read · ⌘/Ctrl+C copy · ⌘/Ctrl+Enter opens details",
    open: "Open details", noApproval: "No approval",
    readOnly: "Read only", readOnlyHint: "Excel view is read only. Change data from the request's details.",
    nameBox: "Active cell", cellValue: "Active cell contents", selectAll: "Select all",
    attachment: (i: number, n: number) => `Open invoice file ${i} of ${n}`,
    approvalFile: "Proof", approvalFileOpen: "Open the manager's approval",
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
  | "flow" | "approval" | "amount" | "pay" | "due" | "files" | "approvalFile" | "notes";

interface Ctx {
  locale: Locale;
  t: (typeof STR)[Locale];
  links: PaymentFileLinks;
  canManage: boolean;
  busyId: string | null;
  onMarkPaid: (r: PaymentRequest) => void;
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
  // Seperti "Finance Remarks" di sheet lama: lunas + lewat apa.
  { key: "pay", label: { id: "Pembayaran", en: "Payment" }, width: 190,
    value: (r) => (r.paidAt ? `2 ${(r.paidNote ?? "").toLowerCase()}` : payable(r) ? "1" : "0"),
    text: (r, c) => (payable(r) ? payText(r, c.locale) : "") },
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
  { key: "approval", label: { id: "Status persetujuan", en: "Approval status" }, width: 160,
    value: (r, c) => approvalText(r, c), text: (r, c) => approvalText(r, c) },
  { key: "due", label: { id: "Jatuh tempo", en: "Due date" }, width: 112,
    value: (r) => r.dueDate ?? "", text: (r) => dmy(r.dueDate) },
  { key: "files", label: { id: "Lampiran faktur", en: "Invoice files" }, width: 130,
    value: (r) => (r.invoicePaths ?? []).length,
    text: (r, c) => (c.links[r.id]?.invoices ?? []).join(" ") },
  { key: "approvalFile", label: { id: "Bukti persetujuan atasan", en: "Manager's approval" }, width: 184,
    value: (r) => (r.approvalPath ? 1 : 0),
    text: (r, c) => c.links[r.id]?.approval ?? "" },
  { key: "notes", label: { id: "Catatan", en: "Notes" }, width: 220,
    value: (r) => (r.moreDetails ?? "").toLowerCase(), text: (r) => r.moreDetails ?? "" },
];
const COL_BY_KEY = Object.fromEntries(COLS.map((c) => [c.key, c])) as Record<ColKey, Col>;

const ROWNUM_W = 60;
/** Height of the two header rows (column letters + field names). */
const HEAD_H = 60;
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
      group: p.group && (p.group === "none" || p.group in STR.id.groupBy) ? p.group : "none",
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
interface Range { r0: number; r1: number; c0: number; c1: number }
type DragMode = "cell" | "col" | "row";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const toRange = (a: Pos, b: Pos): Range => ({
  r0: Math.min(a.r, b.r), r1: Math.max(a.r, b.r), c0: Math.min(a.c, b.c), c1: Math.max(a.c, b.c),
});

export function PaymentGrid({
  rows,
  fileLinks,
  canManage,
  busyId,
  onOpen,
  onMarkPaid,
  onDownload,
}: {
  rows: PaymentRequest[];
  fileLinks: PaymentFileLinks;
  /** Finance/HR: tombol "Tandai lunas" di kolom Pembayaran. */
  canManage: boolean;
  busyId: string | null;
  onOpen: (id: string) => void;
  onMarkPaid: (r: PaymentRequest) => void;
  onDownload: () => void;
}) {
  const locale = useLocale();
  const t = STR[locale];
  const toast = useToast();
  const ctx: Ctx = useMemo(
    () => ({ locale, t, links: fileLinks, canManage, busyId, onMarkPaid }),
    [locale, t, fileLinks, canManage, busyId, onMarkPaid],
  );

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
  // Excel's model: the anchor is the active cell, the focus is the far corner
  // of the block. A plain click or arrow moves both; shift moves the focus.
  const [anchor, setAnchor] = useState<Pos | null>(null);
  const [focus, setFocus] = useState<Pos | null>(null);
  const [copied, setCopied] = useState<Range | null>(null);
  const [editing, setEditing] = useState<Pos | null>(null);
  const [nudge, setNudge] = useState(false);
  const dragging = useRef(false);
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
  // The attachments column starts wide enough for one button per file.
  const maxFiles = useMemo(
    () => rows.reduce((m, r) => Math.max(m, fileLinks[r.id]?.invoices.length ?? 0), 1),
    [rows, fileLinks],
  );
  const width = useCallback(
    (k: ColKey) =>
      prefs.widths[k] ?? (k === "files" ? clamp(20 + maxFiles * 42, COL_BY_KEY.files.width, 360) : COL_BY_KEY[k].width),
    [prefs.widths, maxFiles],
  );
  const lefts = useMemo(() => {
    const out: number[] = [];
    let x = ROWNUM_W;
    cols.forEach((c, i) => {
      out.push(i < frozenN ? x : -1);
      x += width(c.key);
    });
    return out;
  }, [cols, width, frozenN]);
  const frozenRight = ROWNUM_W + cols.slice(0, frozenN).reduce((s, c) => s + width(c.key), 0);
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
        case "pay":
          return r.paidAt ? ["2paid", PAY_LABEL[locale].paid]
            : payable(r) ? ["1unpaid", PAY_LABEL[locale].unpaid]
            : ["3na", t.notPayable];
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
  const { items, data, rowNo } = useMemo(() => {
    const items: Item[] = [];
    const data: PaymentRequest[] = [];
    const rowNo: number[] = [];
    const push = (r: PaymentRequest, n: number) => {
      items.push({ type: "row", r, n, idx: data.length });
      data.push(r);
      rowNo.push(n);
    };
    if (prefs.group === "none") {
      sorted.forEach((r, i) => push(r, i + 1));
      return { items, data, rowNo };
    }
    const groups = new Map<string, { label: string; rows: PaymentRequest[] }>();
    for (const r of sorted) {
      const [k, label] = groupOf(r);
      const g = groups.get(k) ?? { label, rows: [] };
      g.rows.push(r);
      groups.set(k, g);
    }
    const keys = [...groups.keys()].sort((a, b) =>
      prefs.group === "month" ? b.localeCompare(a)
        : prefs.group === "pay" ? a.localeCompare(b) // belum dibayar dulu
        : groups.get(a)!.label.localeCompare(groups.get(b)!.label, "id"),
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
    return { items, data, rowNo };
  }, [sorted, prefs.group, groupOf, closed]);

  // A new sort, filter or grouping invalidates any selection.
  useEffect(() => {
    setAnchor(null);
    setFocus(null);
    setCopied(null);
    setEditing(null);
  }, [rows, prefs.sort, prefs.group, prefs.hidden, closed]);

  const range = useMemo(() => (anchor && focus ? toRange(anchor, focus) : null), [anchor, focus]);

  // Latest sizes for listeners that outlive a render (dragging, the editor).
  const dims = useRef({ lastR: -1, lastC: -1, frozenRight: ROWNUM_W });
  useEffect(() => {
    dims.current = { lastR: data.length - 1, lastC: cols.length - 1, frozenRight };
  }, [data.length, cols.length, frozenRight]);
  const anchorRef = useRef<Pos | null>(null);
  useEffect(() => {
    anchorRef.current = anchor;
  }, [anchor]);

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

  /** Move the active cell (and collapse the block onto it), like Enter or Tab in Excel. */
  const moveActive = useCallback((dr: number, dc: number) => {
    const a = anchorRef.current;
    if (!a) return;
    const { lastR, lastC } = dims.current;
    const p = { r: clamp(a.r + dr, 0, lastR), c: clamp(a.c + dc, 0, lastC) };
    setAnchor(p);
    setFocus(p);
  }, []);

  /** Typing, deleting or pasting into a read-only sheet: say so, without nagging. */
  const lastHint = useRef(0);
  const blocked = useCallback(() => {
    setNudge(true);
    if (Date.now() - lastHint.current > 8000) {
      lastHint.current = Date.now();
      toast.toast(t.readOnlyHint, "info");
    }
  }, [toast, t]);
  useEffect(() => {
    if (!nudge) return;
    const id = setTimeout(() => setNudge(false), 1400);
    return () => clearTimeout(id);
  }, [nudge]);

  const endEdit = useCallback((move: "up" | "down" | "left" | "right" | null, refocus: boolean) => {
    setEditing(null);
    if (refocus) scroller.current?.focus({ preventScroll: true });
    if (move === "down") moveActive(1, 0);
    else if (move === "up") moveActive(-1, 0);
    else if (move === "right") moveActive(0, 1);
    else if (move === "left") moveActive(0, -1);
  }, [moveActive]);

  useEffect(() => {
    if (!focus || dragging.current) return;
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
      setCopied(range);
      toast.success(t.copied((range.r1 - range.r0 + 1) * (range.c1 - range.c0 + 1)));
    } catch {
      /* clipboard blocked: nothing to undo */
    }
  }

  function selectAll() {
    const { lastR, lastC } = dims.current;
    if (lastR < 0) return;
    setAnchor({ r: 0, c: 0 });
    setFocus({ r: lastR, c: lastC });
  }

  function onKeyDown(e: React.KeyboardEvent) {
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && k === "c") {
      e.preventDefault();
      copy();
      return;
    }
    if (mod && k === "a") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (e.key === "Escape") {
      if (copied) setCopied(null);
      else if (range) { setAnchor(null); setFocus(null); }
      else if (full) setFull(false);
      return;
    }
    if (!data.length) return;
    const { lastR, lastC } = dims.current;
    const act = anchor ?? { r: 0, c: 0 };
    if (mod && e.key === "Enter") {
      e.preventDefault();
      if (anchor) onOpen(data[anchor.r].id);
      return;
    }
    if (e.key === "F2" && anchor) {
      e.preventDefault();
      setEditing(anchor);
      return;
    }
    if (e.key === " " && e.shiftKey) { // whole row
      e.preventDefault();
      setAnchor({ r: act.r, c: 0 });
      setFocus({ r: (focus ?? act).r, c: lastC });
      return;
    }
    if (e.key === " " && e.ctrlKey) { // whole column
      e.preventDefault();
      setAnchor({ r: 0, c: act.c });
      setFocus({ r: lastR, c: (focus ?? act).c });
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      const dr = e.key === "Enter" ? (e.shiftKey ? -1 : 1) : 0;
      const dc = e.key === "Tab" ? (e.shiftKey ? -1 : 1) : 0;
      if (e.key === "Tab" && ((dc < 0 && act.c === 0) || (dc > 0 && act.c === lastC))) return; // let focus leave
      e.preventDefault();
      if (!anchor) select(act, false);
      else moveActive(dr, dc);
      return;
    }
    // Arrows move the active cell; with shift they stretch the block from its far corner.
    const from = e.shiftKey ? (focus ?? act) : act;
    const page = 15;
    const moves: Record<string, Pos> = {
      ArrowUp: { r: mod ? 0 : from.r - 1, c: from.c },
      ArrowDown: { r: mod ? lastR : from.r + 1, c: from.c },
      ArrowLeft: { r: from.r, c: mod ? 0 : from.c - 1 },
      ArrowRight: { r: from.r, c: mod ? lastC : from.c + 1 },
      PageUp: { r: from.r - page, c: from.c },
      PageDown: { r: from.r + page, c: from.c },
      Home: { r: mod ? 0 : from.r, c: 0 },
      End: { r: mod ? lastR : from.r, c: lastC },
    };
    const next = moves[e.key];
    if (next) {
      e.preventDefault();
      select({ r: clamp(next.r, 0, lastR), c: clamp(next.c, 0, lastC) }, e.shiftKey);
      return;
    }
    // Anything that would type, delete or paste in Excel.
    if ((!mod && !e.altKey && e.key.length === 1) || e.key === "Backspace" || e.key === "Delete" || (mod && (k === "v" || k === "x"))) {
      e.preventDefault();
      if (anchor) blocked();
    }
  }

  /** Mouse-drag a block, a run of columns or a run of rows, scrolling at the edges like Excel. */
  function startDrag(mode: DragMode, x0: number, y0: number) {
    const sc = scroller.current;
    if (!sc) return;
    dragging.current = true;
    let px = x0, py = y0, raf = 0;
    const apply = () => {
      const rect = sc.getBoundingClientRect();
      const x = clamp(px, rect.left + ROWNUM_W + 1, rect.left + sc.clientWidth - 2);
      const y = clamp(py, rect.top + HEAD_H + 1, rect.top + sc.clientHeight - 2);
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      const rEl = el?.closest<HTMLElement>("[data-r]");
      const cEl = el?.closest<HTMLElement>("[data-c]");
      const hr = rEl ? Number(rEl.dataset.r) : null;
      const hc = cEl ? Number(cEl.dataset.c) : null;
      const { lastR, lastC } = dims.current;
      setFocus((f) => {
        if (!f) return f;
        const n = mode === "col" ? { r: lastR, c: hc ?? f.c } : mode === "row" ? { r: hr ?? f.r, c: lastC } : { r: hr ?? f.r, c: hc ?? f.c };
        return n.r === f.r && n.c === f.c ? f : n;
      });
    };
    const tick = () => {
      const rect = sc.getBoundingClientRect();
      const top = rect.top + HEAD_H, bottom = rect.top + sc.clientHeight;
      const left = rect.left + dims.current.frozenRight, right = rect.left + sc.clientWidth;
      const speed = (d: number) => Math.sign(d) * Math.min(48, Math.ceil(Math.abs(d) / 3));
      const dy = mode === "col" ? 0 : py < top ? speed(py - top) : py > bottom - 8 ? speed(py - bottom + 8) : 0;
      const dx = mode === "row" ? 0 : px < left ? speed(px - left) : px > right - 8 ? speed(px - right + 8) : 0;
      if (dx || dy) {
        sc.scrollBy(dx, dy);
        apply();
      }
      raf = requestAnimationFrame(tick);
    };
    const move = (ev: MouseEvent) => {
      px = ev.clientX;
      py = ev.clientY;
      apply();
    };
    const up = () => {
      dragging.current = false;
      cancelAnimationFrame(raf);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    raf = requestAnimationFrame(tick);
  }

  function onMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    const tgt = e.target as HTMLElement;
    if (tgt.closest("a,button,textarea,input,[role=separator]")) return;
    const corner = tgt.closest("[data-corner]");
    const letterEl = tgt.closest<HTMLElement>("[data-letter]");
    const rowEl = tgt.closest<HTMLElement>("[data-rowhead]");
    const cell = tgt.closest<HTMLElement>("td[data-r][data-c]");
    if (!corner && !letterEl && !rowEl && !cell) return;
    e.preventDefault(); // no text selection while dragging; focus the sheet ourselves
    scroller.current?.focus({ preventScroll: true });
    setEditing(null);
    const { lastR, lastC } = dims.current;
    if (lastR < 0) return;
    if (corner) {
      selectAll();
    } else if (letterEl) {
      const c = Number(letterEl.dataset.letter);
      setAnchor(e.shiftKey && anchor ? { r: 0, c: anchor.c } : { r: 0, c });
      setFocus({ r: lastR, c });
      startDrag("col", e.clientX, e.clientY);
    } else if (rowEl) {
      const r = Number(rowEl.dataset.rowhead);
      setAnchor(e.shiftKey && anchor ? { r: anchor.r, c: 0 } : { r, c: 0 });
      setFocus({ r, c: lastC });
      startDrag("row", e.clientX, e.clientY);
    } else if (cell) {
      select({ r: Number(cell.dataset.r), c: Number(cell.dataset.c) }, e.shiftKey);
      startDrag("cell", e.clientX, e.clientY);
    }
  }

  /** Double-click: Excel's edit mode, but read-only. */
  function onDoubleClick(e: React.MouseEvent) {
    const tgt = e.target as HTMLElement;
    if (tgt.closest("a,button,textarea")) return;
    const cell = tgt.closest<HTMLElement>("td[data-r][data-c]");
    if (!cell) return;
    const p = { r: Number(cell.dataset.r), c: Number(cell.dataset.c) };
    setAnchor(p);
    setFocus(p);
    setEditing(p);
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
  const active = anchor && data[anchor.r] && cols[anchor.c] ? anchor : null;
  const activeText = active ? cols[active.c].text(data[active.r], ctx) : "";
  const address = active ? `${letter(active.c)}${rowNo[active.r]}` : "";

  return (
    // contain: inline-size keeps the wide table from stretching the app shell
    // (its content column has no min-width: 0); the grid scrolls sideways instead.
    <div className={cn("flex w-full min-w-0 flex-col gap-2 [contain:inline-size]", full && "fixed inset-0 z-50 bg-cream p-3 sm:p-4")}>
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
          <Button variant="outline" size="sm" className="h-9" onClick={() => setFull((f) => !f)} aria-pressed={full} aria-label={full ? t.exitFull : t.full}>
            {full ? <Minimize2 className="h-4 w-4" aria-hidden /> : <Maximize2 className="h-4 w-4" aria-hidden />}
            <span className="hidden sm:inline">{full ? t.exitFull : t.full}</span>
          </Button>
          <Button variant="outline" size="sm" className="h-9" onClick={onDownload} aria-label={t.download}>
            <Download className="h-4 w-4" aria-hidden /> <span className="hidden sm:inline">{t.download}</span>
          </Button>
        </div>
      </div>

      {/* the sheet */}
      <div className={cn("flex min-h-0 flex-col overflow-hidden rounded-2xl border border-line bg-panel", full ? "flex-1" : "h-[calc(100dvh-17rem)] min-h-[26rem]")}>
        {/* name box + formula bar: the active cell in full, read-only */}
        <div className="flex h-9 shrink-0 items-stretch border-b border-line bg-[#f7f6ef] text-[13px]">
          <output
            aria-label={t.nameBox}
            className="flex w-16 shrink-0 items-center justify-center border-r border-line font-mono text-xs font-semibold tabular-nums text-ink sm:w-20"
          >
            {address}
          </output>
          <span aria-hidden className="flex w-9 shrink-0 select-none items-center justify-center border-r border-line font-serif text-sm italic text-faint">
            fx
          </span>
          <input
            readOnly
            value={activeText}
            aria-label={t.cellValue}
            onKeyDown={(e) => {
              if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) blocked();
              if (e.key === "Escape") scroller.current?.focus({ preventScroll: true });
            }}
            className="min-w-0 flex-1 cursor-text bg-panel px-2.5 text-ink outline-none selection:bg-forest-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-forest-400"
          />
          <span
            className={cn(
              "hidden shrink-0 items-center gap-1.5 border-l border-line px-3 text-[11px] font-medium transition-colors duration-300 sm:flex",
              nudge ? "bg-gold-soft text-[#8a6512]" : "text-faint",
            )}
          >
            <Lock className="h-3 w-3" aria-hidden /> {t.readOnly}
          </span>
          <button
            type="button"
            disabled={!active}
            onClick={() => active && onOpen(data[active.r].id)}
            aria-label={t.open}
            title={`${t.open} (⌘/Ctrl+Enter)`}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 border-l border-line px-3 text-xs font-medium text-forest-700 transition-colors hover:bg-forest-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-forest-400 disabled:cursor-not-allowed disabled:text-faint disabled:hover:bg-transparent"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden /> <span className="hidden sm:inline">{t.open}</span>
          </button>
        </div>
        <div
          ref={scroller}
          role="grid"
          aria-label={t.grid}
          aria-rowcount={data.length + 1}
          aria-colcount={cols.length + 1}
          aria-multiselectable
          tabIndex={0}
          onKeyDown={onKeyDown}
          onMouseDown={onMouseDown}
          onDoubleClick={onDoubleClick}
          style={{ scrollPaddingTop: HEAD_H, scrollPaddingLeft: frozenRight }}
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
                <th
                  aria-hidden
                  data-corner
                  title={t.selectAll}
                  className="sticky left-0 top-0 z-30 cursor-pointer border-b border-r border-line bg-[#efede2] hover:bg-forest-100"
                >
                  <span className="absolute bottom-1 right-1 h-0 w-0 border-b-[7px] border-l-[7px] border-b-forest-300 border-l-transparent" />
                </th>
                {cols.map((c, i) => (
                  <th
                    key={c.key}
                    aria-hidden
                    data-letter={i}
                    data-c={i}
                    style={frozenStyle(i)}
                    className={cn(
                      "sticky top-0 cursor-pointer select-none border-b border-r border-line text-center text-[10px] font-medium tracking-wide text-faint",
                      lefts[i] >= 0 ? "z-30" : "z-20",
                      range && i >= range.c0 && i <= range.c1 ? "bg-forest-100 text-forest-700" : "bg-[#efede2] hover:bg-sand",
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
                      data-c={i}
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
                    sel={range && it.idx >= range.r0 && it.idx <= range.r1 ? range : null}
                    copied={copied && it.idx >= copied.r0 && it.idx <= copied.r1 ? copied : null}
                    activeC={active && active.r === it.idx ? active.c : -1}
                    edit={editing && editing.r === it.idx && cols[editing.c] ? {
                      c: editing.c,
                      text: cols[editing.c].text(it.r, ctx),
                      w: width(cols[editing.c].key),
                      label: `${letter(editing.c)}${it.n}`,
                    } : null}
                    onOpen={onOpen}
                    onEditEnd={endEdit}
                    onBlocked={blocked}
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

type EditMove = "up" | "down" | "left" | "right" | null;

const GridRow = memo(function GridRow({
  r,
  n,
  idx,
  cols,
  lefts,
  frozenN,
  ctx,
  sel,
  copied,
  activeC,
  edit,
  onOpen,
  onEditEnd,
  onBlocked,
}: {
  r: PaymentRequest;
  n: number;
  idx: number;
  cols: Col[];
  lefts: number[];
  frozenN: number;
  ctx: Ctx;
  sel: Range | null;
  copied: Range | null;
  activeC: number;
  edit: { c: number; text: string; w: number; label: string } | null;
  onOpen: (id: string) => void;
  onEditEnd: (move: EditMove, refocus: boolean) => void;
  onBlocked: () => void;
}) {
  const { t, locale } = ctx;
  const multi = !!sel && (sel.r0 !== sel.r1 || sel.c0 !== sel.c1);
  return (
    <tr className="group/r h-9" aria-rowindex={idx + 2}>
      <td
        data-rowhead={idx}
        data-r={idx}
        className={cn(
          "sticky left-0 z-10 cursor-pointer select-none border-b border-r border-line p-0 text-[11px] tabular-nums",
          sel ? "bg-forest-100 font-semibold text-forest-700" : "bg-[#f7f6ef] text-faint hover:bg-sand",
        )}
      >
        <div className="relative flex h-9 items-center">
          <span className="w-9 text-center">{n}</span>
          <button
            type="button"
            tabIndex={-1}
            onClick={() => onOpen(r.id)}
            aria-label={`${t.open}: ${r.description}`}
            title={t.open}
            className="absolute right-1 flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-forest-700 opacity-0 transition-opacity hover:bg-forest-100 focus-visible:opacity-100 group-hover/r:opacity-100"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      </td>
      {cols.map((c, i) => {
        const inSel = !!sel && i >= sel.c0 && i <= sel.c1;
        const isActive = activeC === i;
        const inCopy = !!copied && i >= copied.c0 && i <= copied.c1;
        const frozen = lefts[i] >= 0;
        // Edges of the block (solid) and of the copied block (dashed), drawn per cell
        // so they stay right on frozen columns too.
        const ants = inCopy && copied
          ? { t: idx === copied.r0, b: idx === copied.r1, l: i === copied.c0, r: i === copied.c1 }
          : null;
        const box = inSel && sel
          ? { t: idx === sel.r0 && !ants?.t, b: idx === sel.r1 && !ants?.b, l: i === sel.c0 && !ants?.l, r: i === sel.c1 && !ants?.r }
          : null;
        return (
          <td
            key={c.key}
            role="gridcell"
            aria-selected={inSel}
            data-r={idx}
            data-c={i}
            style={frozen ? { left: lefts[i] } : undefined}
            className={cn(
              "relative cursor-cell select-none border-b border-r border-line px-2.5",
              c.align === "right" && "text-right tabular-nums",
              frozen && "sticky z-10",
              // The open editor spills over the cells below and beside it.
              edit?.c === i && "z-[15]",
              i === frozenN - 1 && "shadow-[2px_0_0_0_var(--color-line)]",
              // Excel: the block is tinted, the active cell inside it stays white.
              inSel && multi && !isActive ? "bg-forest-50" : frozen || isActive ? "bg-panel" : "",
              !inSel && "group-hover/r:bg-[#fbfaf5]",
            )}
          >
            <div className="truncate">
              <CellBody col={c.key} r={r} ctx={ctx} locale={locale} />
            </div>
            {box && (box.t || box.b || box.l || box.r) && <Edges e={box} dashed={false} />}
            {ants && (ants.t || ants.b || ants.l || ants.r) && <Edges e={ants} dashed />}
            {isActive && multi && <span aria-hidden className="pointer-events-none absolute inset-0 border border-forest-600/50" />}
            {edit && edit.c === i && (
              <CellEditor text={edit.text} w={edit.w} label={edit.label} onEnd={onEditEnd} onBlocked={onBlocked} />
            )}
          </td>
        );
      })}
    </tr>
  );
});

function Edges({ e, dashed }: { e: { t: boolean; b: boolean; l: boolean; r: boolean }; dashed: boolean }) {
  const w = (on: boolean) => (on ? 2 : 0);
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-0 border-forest-600"
      style={{
        borderStyle: dashed ? "dashed" : "solid",
        borderTopWidth: w(e.t), borderBottomWidth: w(e.b), borderLeftWidth: w(e.l), borderRightWidth: w(e.r),
      }}
    />
  );
}

/**
 * Excel's in-cell edit mode, read-only: a caret, the whole value, text you can
 * select and copy. Typing, deleting, pasting and cutting are all refused.
 */
function CellEditor({
  text,
  w,
  label,
  onEnd,
  onBlocked,
}: {
  text: string;
  w: number;
  label: string;
  onEnd: (move: EditMove, refocus: boolean) => void;
  onBlocked: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const width = Math.max(w, Math.min(440, text.length * 7.6 + 30));
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Grow to fit the whole value (up to ~8 lines), like Excel's edit box.
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 4, 8 * 18 + 18)}px`;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    // Native beforeinput catches every kind of edit (typing, dictation, autocorrect…).
    const stop = (e: Event) => {
      e.preventDefault();
      onBlocked();
    };
    el.addEventListener("beforeinput", stop);
    return () => el.removeEventListener("beforeinput", stop);
  }, [onBlocked]);
  const refuse = (e: React.SyntheticEvent) => {
    e.preventDefault();
    onBlocked();
  };
  return (
    <textarea
      ref={ref}
      value={text}
      onChange={() => { /* read-only: React puts the value back */ }}
      onPaste={refuse}
      onCut={refuse}
      onDrop={refuse}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onBlur={() => onEnd(null, false)}
      onKeyDown={(e) => {
        e.stopPropagation(); // arrows move the caret here, not the selection
        if (e.key === "Escape") { e.preventDefault(); onEnd(null, true); }
        else if (e.key === "Enter") { e.preventDefault(); onEnd(e.shiftKey ? "up" : "down", true); }
        else if (e.key === "Tab") { e.preventDefault(); onEnd(e.shiftKey ? "left" : "right", true); }
        else if (e.key === "Backspace" || e.key === "Delete") refuse(e);
      }}
      aria-readonly
      aria-label={label}
      inputMode="none"
      spellCheck={false}
      rows={1}
      style={{ width }}
      className="absolute left-0 top-0 z-[5] min-h-full resize-none rounded-[3px] border-2 border-forest-600 bg-white px-2 py-[7px] text-[13px] leading-[18px] text-ink shadow-[0_8px_24px_-8px_rgba(31,46,30,0.35)] outline-none selection:bg-forest-200"
    />
  );
}

function CellBody({
  col,
  r,
  ctx,
  locale,
}: {
  col: ColKey;
  r: PaymentRequest;
  ctx: Ctx;
  locale: Locale;
}) {
  const { t } = ctx;
  switch (col) {
    case "amount":
      return <span className="font-medium text-ink">{rupiah(r.totalAmount)}</span>;
    case "description":
      return <span className="font-medium text-ink">{r.description}</span>;
    case "approval":
      if (r.flow !== "dinas") return <span className="text-faint">{t.empty}</span>;
      return <Pill tone={r.approvalStatus}>{APPROVAL_LABEL[locale][r.approvalStatus]}</Pill>;
    case "flow":
      return <span className="text-muted">{FLOW_LABEL[locale][r.flow]}</span>;
    case "files": {
      const links = ctx.links[r.id]?.invoices ?? [];
      if (!links.length) return <span className="text-faint">{t.empty}</span>;
      return (
        <span className="flex items-center gap-1">
          {links.map((href, i) => {
            const Icon = /\.(png|jpe?g|webp|gif|heic|heif)$/i.test(r.invoicePaths?.[i] ?? "") ? FileImage : FileText;
            return (
              <a
                key={href}
                href={href}
                target="_blank"
                rel="noreferrer"
                aria-label={t.attachment(i + 1, links.length)}
                title={t.attachment(i + 1, links.length)}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-sky/20 bg-sky-soft/50 px-1.5 text-[11px] font-semibold tabular-nums text-sky transition-colors hover:border-sky/45 hover:bg-sky-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-forest-400"
              >
                <Icon className="h-3 w-3" aria-hidden />
                {i + 1}
              </a>
            );
          })}
        </span>
      );
    }
    case "pay":
      if (!payable(r)) return <span className="text-faint">{t.empty}</span>;
      return (
        <PaidStatus
          r={r}
          compact
          canManage={ctx.canManage}
          busy={ctx.busyId === r.id}
          onMark={() => ctx.onMarkPaid(r)}
        />
      );
    case "approvalFile": {
      const href = ctx.links[r.id]?.approval;
      if (!href) return <span className="text-faint">{t.empty}</span>;
      // Green, not blue: tells it apart from the invoice files at a glance.
      return (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={t.approvalFileOpen}
          title={t.approvalFileOpen}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-forest-200 bg-forest-50 px-1.5 text-[11px] font-semibold text-forest-700 transition-colors hover:border-forest-300 hover:bg-forest-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-forest-400"
        >
          <FileCheck2 className="h-3 w-3" aria-hidden />
          {t.approvalFile}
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

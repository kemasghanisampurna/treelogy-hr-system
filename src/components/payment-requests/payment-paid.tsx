"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, CircleDollarSign, Loader2, X } from "lucide-react";
import type { PaymentRequest } from "@/lib/types";
import type { Locale } from "@/lib/i18n";
import { cn, formatDate, rupiah } from "@/lib/utils";
import { PAID_NOTE_MAX, PAID_VIA_DEFAULTS, PAY_LABEL, composeInvoiceLine, payable } from "@/lib/payment-request";
import { useLocale } from "@/components/layout/locale-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { lockBodyScroll } from "@/lib/scroll-lock";

/* ============================================================
   Status bayar: menggantikan kolom "Finance Remarks" di Google Sheet lama
   ("PAID", "PAID VIA BLU PC"…). Finance/HR menandai lunas + lewat apa.
   ============================================================ */

const STR = {
  id: {
    title: "Tandai lunas",
    via: "Dibayar via",
    viaPh: "cth. BLU PC",
    viaHint: "Opsional. Rekening, bank, atau kas yang dipakai membayar.",
    cancel: "Batal",
    confirm: "Tandai lunas",
    by: (who: string, when: string) => `Ditandai ${who} · ${when}`,
  },
  en: {
    title: "Mark as paid",
    via: "Paid via",
    viaPh: "e.g. BLU PC",
    viaHint: "Optional. The account, bank or cash box it was paid from.",
    cancel: "Cancel",
    confirm: "Mark as paid",
    by: (who: string, when: string) => `Marked by ${who} · ${when}`,
  },
} satisfies Record<Locale, unknown>;

/** Saran "via": yang paling sering dipakai dulu, lalu bawaan. */
export function paidViaSuggestions(list: PaymentRequest[], max = 6): string[] {
  const freq = new Map<string, { label: string; n: number }>();
  for (const r of list) {
    const v = r.paidNote?.trim();
    if (!v) continue;
    const k = v.toLowerCase();
    const cur = freq.get(k);
    freq.set(k, { label: cur?.label ?? v, n: (cur?.n ?? 0) + 1 });
  }
  const used = [...freq.values()].sort((a, b) => b.n - a.n).map((x) => x.label);
  const seen = new Set(used.map((x) => x.toLowerCase()));
  return [...used, ...PAID_VIA_DEFAULTS.filter((d) => !seen.has(d.toLowerCase()))].slice(0, max);
}

/**
 * Status bayar satu pengajuan: "Lunas · via BLU PC", atau tombol "Tandai lunas"
 * untuk Finance/HR, atau "Belum dibayar". Kosong selama dinas belum disetujui.
 */
export function PaidStatus({
  r,
  canManage,
  busy = false,
  onMark,
  compact = false,
}: {
  r: PaymentRequest;
  canManage: boolean;
  busy?: boolean;
  onMark?: () => void;
  /** Lebih rapat, untuk sel Excel view. */
  compact?: boolean;
}) {
  const locale = useLocale();
  const l = PAY_LABEL[locale];
  if (!payable(r)) return null;
  if (r.paidAt) {
    const when = formatDate(r.paidAt, "short", locale);
    return (
      <span
        className="inline-flex min-w-0 items-center gap-1.5"
        title={r.paidBy ? STR[locale].by(r.paidBy, when) : when}
      >
        <span className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-md bg-forest-100 font-semibold text-forest-700",
          compact ? "px-1.5 py-0.5 text-[11px]" : "px-2 py-0.5 text-[10px]",
        )}>
          <CheckCircle2 className="h-3 w-3" aria-hidden /> {l.paid}
        </span>
        {r.paidNote && (
          <span className={cn("min-w-0 truncate text-muted", compact ? "text-[12px]" : "text-[11px]")}>
            {l.via} <span className="font-medium text-ink">{r.paidNote}</span>
          </span>
        )}
      </span>
    );
  }
  if (canManage && onMark) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onMark();
        }}
        disabled={busy}
        className={cn(
          "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-dashed border-forest-300 bg-panel font-semibold text-forest-700 transition-colors hover:border-solid hover:bg-forest-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-forest-400 disabled:cursor-wait disabled:opacity-60",
          compact ? "h-6 px-1.5 text-[11px]" : "px-2 py-0.5 text-[10px]",
        )}
      >
        {busy ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <CircleDollarSign className="h-3 w-3" aria-hidden />}
        {l.markPaid}
      </button>
    );
  }
  return (
    <span className={cn("inline-flex shrink-0 rounded-md bg-sand font-medium text-muted", compact ? "px-1.5 py-0.5 text-[11px]" : "px-2 py-0.5 text-[10px]")}>
      {l.unpaid}
    </span>
  );
}

/** Dialog "Tandai lunas": satu isian "dibayar via" dengan pilihan cepat. */
export function MarkPaidDialog({
  request,
  suggestions,
  busy,
  onConfirm,
  onCancel,
}: {
  request: PaymentRequest | null;
  suggestions: string[];
  busy: boolean;
  onConfirm: (note: string) => void;
  onCancel: () => void;
}) {
  const locale = useLocale();
  const t = STR[locale];
  const [note, setNote] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const open = request !== null;

  useEffect(() => {
    if (open) setNote("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    const unlock = lockBodyScroll();
    return () => {
      window.removeEventListener("keydown", onKey);
      unlock();
    };
  }, [open, busy, onCancel]);

  if (!request || typeof document === "undefined") return null;
  const submit = () => !busy && onConfirm(note.trim());

  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-end justify-center p-0 sm:items-center sm:p-4">
      <div className="absolute inset-0 bg-bark/50 backdrop-blur-sm animate-overlay" onClick={busy ? undefined : onCancel} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="mark-paid-title"
        className="relative w-full max-w-md rounded-t-2xl bg-panel p-5 shadow-pop animate-sheet sm:rounded-2xl sm:p-6 sm:animate-dialog"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="mark-paid-title" className="font-display text-lg font-semibold text-ink">{t.title}</h2>
            <p className="mt-1 line-clamp-2 text-sm text-muted">{composeInvoiceLine(request)}</p>
            <p className="mt-1 text-base font-semibold tabular-nums text-ink">{rupiah(request.totalAmount)}</p>
          </div>
          <button
            type="button"
            onClick={busy ? undefined : onCancel}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-sand"
            aria-label={t.cancel}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label htmlFor="paid-via" className="mb-1.5 block text-sm font-medium text-ink">{t.via}</label>
          <Input
            ref={input}
            id="paid-via"
            autoFocus
            value={note}
            maxLength={PAID_NOTE_MAX}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t.viaPh}
            disabled={busy}
            autoComplete="off"
          />
          {suggestions.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {suggestions.map((s) => {
                const on = note.trim().toLowerCase() === s.toLowerCase();
                return (
                  <button
                    key={s}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setNote(on ? "" : s);
                      input.current?.focus();
                    }}
                    aria-pressed={on}
                    className={cn(
                      "cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-forest-400",
                      on
                        ? "border-forest-300 bg-forest-50 text-forest-700"
                        : "border-line bg-panel text-muted hover:border-forest-200 hover:text-ink",
                    )}
                  >
                    {s}
                  </button>
                );
              })}
            </div>
          )}
          <p className="mt-2 text-xs text-faint">{t.viaHint}</p>

          <div className="mt-5 flex gap-3">
            <Button type="button" variant="outline" className="flex-1" onClick={onCancel} disabled={busy}>
              {t.cancel}
            </Button>
            <Button type="submit" className="flex-1" disabled={busy}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />} {t.confirm}
            </Button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}


import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { lockBodyScroll } from "@/lib/scroll-lock";
import { Button } from "./button";

type Tone = "primary" | "danger";

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "Ya, lanjutkan",
  cancelLabel = "Batal",
  tone = "primary",
  icon,
  busy = false,
  onConfirm,
  onCancel,
  children,
}: {
  open: boolean;
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: Tone;
  icon?: React.ReactNode;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** Isian tambahan di dalam dialog (mis. centang pilihan) — dirender di
   *  antara pesan dan tombol, supaya keputusannya dibaca sebelum ditekan. */
  children?: React.ReactNode;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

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

  if (!open || !mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[85] flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-bark/50 backdrop-blur-sm animate-overlay"
        onClick={busy ? undefined : onCancel}
      />
      <div
        role="dialog"
        aria-modal="true"
        className="relative w-full max-w-xs rounded-2xl bg-panel p-6 shadow-pop animate-dialog"
      >
        {icon && (
          <div
            className={
              tone === "danger"
                ? "mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-clay-soft text-clay"
                : "mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-forest-100 text-forest-700"
            }
          >
            {icon}
          </div>
        )}
        <h2 className="text-center font-display text-lg font-semibold text-ink">{title}</h2>
        {message && <p className="mt-1.5 whitespace-pre-line text-center text-sm text-muted">{message}</p>}
        {children}

        <div className="mt-6 flex gap-3">
          <Button variant="outline" className="flex-1" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={tone} className="flex-1" onClick={onConfirm} disabled={busy}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

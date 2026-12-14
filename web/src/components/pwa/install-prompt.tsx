/**
 * The "Pasang Treelogy Workspace" banner on phones (as in the Next.js app):
 * floating above the bottom bar inside the app, inline under the form on the
 * sign-in pages so it never covers their submit button. Dismissal lasts until
 * the next page load, until the app is actually installed.
 */
import { useState } from "react";
import { Download, X } from "lucide-react";
import { Logo } from "@/components/layout/Logo";
import { useInstallAction } from "@/components/pwa/install-button";

export function InstallPrompt({ placement = "floating" }: { placement?: "floating" | "inline" }) {
  const { state, install, sheet } = useInstallAction();
  const [dismissed, setDismissed] = useState(false);

  const show = state.ready && !state.installed && state.platform !== "desktop" && !dismissed;
  if (!show) return sheet;

  const ios = state.platform === "ios";
  return (
    <>
      <div
        className={
          placement === "inline"
            ? "fade-up mt-4"
            : "fixed inset-x-3 bottom-20 z-50 mx-auto max-w-md lg:bottom-4 lg:left-auto lg:right-4 lg:mx-0"
        }
      >
        <div className={placement === "inline" ? "card flex items-start gap-3 p-4" : "card flex items-start gap-3 p-4 shadow-pop"}>
          <div className="shrink-0">
            <Logo mark />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-ink">Pasang Treelogy Workspace</p>
            <p className="mt-0.5 text-xs text-muted">
              {ios
                ? "Buka seperti aplikasi dari layar utama, layar penuh, dan terima notifikasi absen."
                : "Akses cepat dan layar penuh dari layar utama. Absensi tetap tersimpan saat sinyal hilang."}
            </p>
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                onClick={install}
                className="inline-flex h-9 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-forest-600 text-sm font-medium text-cream transition-colors hover:bg-forest-700"
              >
                <Download className="h-4 w-4" /> {ios ? "Lihat caranya" : "Pasang"}
              </button>
              <button
                type="button"
                onClick={() => setDismissed(true)}
                className="inline-flex h-9 cursor-pointer items-center justify-center rounded-xl px-3 text-sm font-medium text-muted transition-colors hover:bg-sand"
              >
                Nanti
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            aria-label="Tutup"
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-faint transition-colors hover:bg-sand hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
      {sheet}
    </>
  );
}

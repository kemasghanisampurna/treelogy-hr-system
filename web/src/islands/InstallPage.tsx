/**
 * /pasang: the link HR shares so people install the app. The big button opens
 * the phone's own install dialog where there is one; the steps for Android
 * and iPhone are always on the page.
 */
import { CircleCheck, Download } from "lucide-react";
import { InstallSteps } from "@/components/pwa/install-guide";
import { useInstallAction } from "@/components/pwa/install-button";

export default function InstallPage() {
  const { state, install, sheet } = useInstallAction();
  if (!state.ready) return <div className="h-40" />;

  if (state.installed) {
    return (
      <div className="card flex flex-col items-center p-6 text-center">
        <CircleCheck className="h-10 w-10 text-forest-600" />
        <p className="mt-3 font-semibold text-ink">Aplikasi sudah terpasang</p>
        <p className="mt-1 text-sm text-muted">Anda sedang membukanya sebagai aplikasi.</p>
        <a
          href="/dashboard"
          className="mt-5 inline-flex h-11 items-center rounded-xl bg-forest-600 px-5 text-sm font-medium text-cream transition-colors hover:bg-forest-700"
        >
          Buka beranda
        </a>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {state.canPrompt && (
        <button
          type="button"
          onClick={install}
          className="inline-flex h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-forest-600 text-base font-semibold text-cream shadow-sm transition-colors hover:bg-forest-700"
        >
          <Download className="h-5 w-5" /> Pasang sekarang
        </button>
      )}
      <div className="card p-5">
        {state.canPrompt && <p className="mb-4 text-xs text-muted">Tombol di atas tidak bekerja? Ikuti langkah ini:</p>}
        <InstallSteps platform={state.platform} browser={state.browser} />
      </div>
      {sheet}
    </div>
  );
}

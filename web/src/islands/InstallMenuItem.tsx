/** "Pasang aplikasi" in the account menu; absent once installed, and on computers without an install dialog. */
import { Download } from "lucide-react";
import { useInstallAction } from "@/components/pwa/install-button";

export default function InstallMenuItem() {
  const { state, install, sheet } = useInstallAction();
  if (!state.ready || state.installed) return null;
  if (state.platform === "desktop" && !state.canPrompt) return null;
  return (
    <>
      <button
        type="button"
        onClick={install}
        className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm font-medium text-ink transition-colors hover:bg-sand"
      >
        <Download className="h-4 w-4 text-muted" />
        Pasang aplikasi
      </button>
      {sheet}
    </>
  );
}

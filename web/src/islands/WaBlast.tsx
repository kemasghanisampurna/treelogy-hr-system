/**
 * Blast WhatsApp: the whole module as one island.
 *
 * The view is the Next.js component, unchanged; it loads templates and
 * campaigns itself from /api/wa-blast/* (now answered by the Rust API).
 */
import { WaBlastView } from "@/components/wa-blast/wa-blast-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";

export default function WaBlast({ locale }: { locale: Locale }) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <WaBlastView />
      </ToastProvider>
    </LocaleProvider>
  );
}

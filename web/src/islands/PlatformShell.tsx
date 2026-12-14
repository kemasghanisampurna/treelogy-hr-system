/**
 * Background pieces of the signed-in shell, as the Next.js layouts mounted them:
 *
 * - the sidebar/bottom-bar badges and the bell's unread dot, fetched from
 *   `/api/nav-counts` after first paint (app-shell.tsx) and written into the
 *   server-rendered placeholders (`data-nav-count`, `data-unread-dot`);
 * - the service worker (production only), the silent push re-subscription,
 *   the one-time "turn on notifications" prompt after sign-in and the
 *   "install the app" banner on phones.
 */
import { useEffect } from "react";
import { LocaleProvider } from "@/components/layout/locale-context";
import { InstallPrompt } from "@/components/pwa/install-prompt";
import { NotifyPrompt } from "@/components/pwa/notify-prompt";
import { PushAutoSync } from "@/components/pwa/push-auto-sync";
import { ServiceWorkerRegister } from "@/components/pwa/service-worker-register";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import { setVapidPublicKey } from "@/lib/push-key";

/** Answer of `GET /api/nav-counts`. */
interface NavCounts {
  unread: number;
  counts: Record<string, number>;
}

/**
 * Writes the counts into the badges rendered by the layout.
 *
 * @param data - Unread notifications and the per-menu counts.
 */
function paint(data: NavCounts) {
  document.querySelectorAll<HTMLElement>("[data-nav-count]").forEach((el) => {
    const count = data.counts[el.dataset.navCount ?? ""] ?? 0;
    const max = Number(el.dataset.navMax ?? "99");
    el.textContent = count > max ? `${max}+` : String(count);
    if (el.hasAttribute("aria-label")) el.setAttribute("aria-label", `${count} perlu aksi`);
    el.hidden = count <= 0;
  });
  document.querySelectorAll<HTMLElement>("[data-unread-dot]").forEach((el) => {
    el.hidden = !(data.unread > 0);
  });
}

/** Fetches the badge counts once per page, never blocking the first paint. */
function NavCountsLoader() {
  useEffect(() => {
    let live = true;
    fetch("/api/nav-counts", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<NavCounts>) : null))
      .then((d) => {
        if (live && d) paint({ unread: d.unread ?? 0, counts: d.counts ?? {} });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return null;
}

export default function PlatformShell({ locale, vapidPublicKey }: { locale: Locale; vapidPublicKey: string }) {
  setVapidPublicKey(vapidPublicKey);
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <NavCountsLoader />
        <ServiceWorkerRegister />
        <PushAutoSync />
        <NotifyPrompt />
        <InstallPrompt />
      </ToastProvider>
    </LocaleProvider>
  );
}

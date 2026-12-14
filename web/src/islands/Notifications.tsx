/**
 * Notifikasi: the Next.js notifications page as one island.
 *
 * The view is the Next.js component. Opening the page marks everything read
 * (`PATCH /api/notifications`, answered by the Rust API) and then calls
 * `router.refresh()`, which here reloads `notifications.page`.
 */
import { useCallback, useState } from "react";
import { LocaleProvider } from "@/components/layout/locale-context";
import { NotificationsView } from "@/components/notifications/notifications-view";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { AppNotification } from "@/lib/types";

/** Answer of the `notifications.page` operation (migration 0102): the newest 100, newest first. */
export interface NotificationsPageData {
  items: AppNotification[];
}

export interface NotificationsProps {
  locale: Locale;
  initial: NotificationsPageData;
}

/**
 * The list, reloaded on `router.refresh()`.
 *
 * @param initial - What the page loaded.
 */
function NotificationsPage({ initial }: { initial: NotificationsPageData }) {
  const [items, setItems] = useState(initial.items);
  const refresh = useCallback(() => {
    void readOp<NotificationsPageData>("notifications.page").then((res) => {
      if (res.ok && Array.isArray(res.data.items)) setItems(res.data.items);
    });
  }, []);
  return (
    <RefreshProvider refresh={refresh}>
      <NotificationsView items={items} />
    </RefreshProvider>
  );
}

export default function Notifications({ locale, initial }: NotificationsProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <NotificationsPage initial={initial} />
      </ToastProvider>
    </LocaleProvider>
  );
}

/**
 * Super Admin: the Next.js super-admin screen as one island.
 *
 * The view is the Next.js component; its toggle calls `PATCH /api/super-admin`,
 * answered by the Rust API.
 */
import { LocaleProvider } from "@/components/layout/locale-context";
import { SuperAdminView } from "@/components/super-admin/super-admin-view";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import type { SuperAdminAccount } from "@/lib/super-admin";

/** Answer of the `super_admin.page` operation (migration 0102). */
export interface SuperAdminPageData {
  accounts: SuperAdminAccount[];
}

export interface SuperAdminProps {
  locale: Locale;
  initial: SuperAdminPageData;
  currentUserId: string;
}

export default function SuperAdmin({ locale, initial, currentUserId }: SuperAdminProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <SuperAdminView accounts={initial.accounts} currentUserId={currentUserId} locale={locale} />
      </ToastProvider>
    </LocaleProvider>
  );
}

/**
 * Struktur Organisasi: the Next.js org chart as one island.
 *
 * The view is the Next.js component; it keeps its own working copy and saves
 * through `POST`/`PATCH /api/employees` (employees module). The employees it
 * receives carry no pay, bank or KTP data (see `hris.org_page`).
 */
import { LocaleProvider } from "@/components/layout/locale-context";
import { OrgView } from "@/components/org/org-view";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import type { Employee } from "@/lib/types";

/** Answer of the `org.page` operation (migration 0102): the active employees. */
export interface OrgPageData {
  employees: Employee[];
}

export interface OrgStructureProps {
  locale: Locale;
  initial: OrgPageData;
  canManage: boolean;
}

export default function OrgStructure({ locale, initial, canManage }: OrgStructureProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <div className="space-y-4">
          <OrgView initial={initial.employees} canManage={canManage} />
        </div>
      </ToastProvider>
    </LocaleProvider>
  );
}

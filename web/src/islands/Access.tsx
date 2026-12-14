/**
 * Peran & Akses: the Next.js roles and users screen as one island.
 *
 * Roles are the static catalog of `@/lib/rbac`, as in the Next.js app (editing
 * a role there only changes the screen). Role assignments are real: the users
 * tab calls `PATCH /api/users`, answered by the Rust API.
 */
import { AccessView } from "@/components/access/access-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import { roles, type SystemUser } from "@/lib/rbac";
import type { Employee } from "@/lib/types";

/** Answer of the `access.page` operation (migration 0102). */
export interface AccessPageData {
  users: SystemUser[];
  employees: Pick<Employee, "id" | "name" | "position" | "team">[];
}

export interface AccessProps {
  locale: Locale;
  initial: AccessPageData;
}

export default function Access({ locale, initial }: AccessProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <div className="space-y-4">
          <AccessView roles={roles} users={initial.users} employees={initial.employees} />
        </div>
      </ToastProvider>
    </LocaleProvider>
  );
}

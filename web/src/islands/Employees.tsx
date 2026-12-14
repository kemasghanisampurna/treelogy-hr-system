/**
 * Karyawan: the whole module as one island.
 *
 * The components are those of the Next.js app. Their requests go to the same
 * /api/employees, /api/contracts, /api/users and /api/ktp/photo addresses, now
 * answered by the Rust API, and `router.refresh()` reloads `employees.page`
 * (see {@link RefreshProvider}).
 */
import { useCallback, useState } from "react";
import { EmployeesView } from "@/components/employees/employees-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { Employee, EmployeeContract } from "@/lib/types";

/** Answer of the `employees.page` operation (migration 0103). */
export interface EmployeesPageData {
  /** Every employee, as mapEmployee() of the Next.js app. */
  employees: Employee[];
  /** Every contract the caller may read (HR: all), as mapContract(). */
  contracts: EmployeeContract[];
  /** Roles for the role picker. */
  roles: { id: string; name: string; color: string }[];
  /** Role of each employee that has a login account. */
  roleByEmployee: Record<string, string>;
}

export interface EmployeesProps {
  locale: Locale;
  initial: EmployeesPageData;
  canManage: boolean;
  canSeeSalary: boolean;
  canAssignRoles: boolean;
}

function EmployeesPage({ initial, canManage, canSeeSalary, canAssignRoles }: Omit<EmployeesProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<EmployeesPageData>("employees.page").then((res) => {
      if (res.ok && Array.isArray(res.data.employees)) setData(res.data as EmployeesPageData);
    });
  }, []);

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <EmployeesView
          initial={data.employees}
          canManage={canManage}
          canSeeSalary={canSeeSalary}
          canAssignRoles={canAssignRoles}
          roles={data.roles}
          roleByEmployee={data.roleByEmployee}
          contracts={data.contracts}
        />
      </div>
    </RefreshProvider>
  );
}

export default function Employees({ locale, ...props }: EmployeesProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <EmployeesPage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

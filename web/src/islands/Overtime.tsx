/**
 * Lembur: the whole module as one island.
 *
 * The view is the Next.js component, unchanged. Its requests go to the same
 * /api/overtime addresses, now answered by the Rust API, and `router.refresh()`
 * reloads `overtime.page` (see {@link RefreshProvider}). What this file adds is
 * the page itself, which was a server component.
 */
import { useCallback, useState } from "react";
import { LocaleProvider } from "@/components/layout/locale-context";
import { OvertimeView } from "@/components/overtime/overtime-view";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import { canDecideOwnRequest } from "@/lib/self-approval";
import type { ContractType, Employee, OvertimeRequest, Team } from "@/lib/types";

/** Answer of the `overtime.page` operation (migration 0101). */
export interface OvertimePageData {
  /** RLS-scoped, newest first. */
  requests: OvertimeRequest[];
  /** Every employee, inactive ones too, so old requests keep their name. */
  employees: Pick<Employee, "id" | "name" | "team" | "position" | "managerId" | "status">[];
  /** Hourly rate of the caller's own contract (0 without an employee record). */
  selfRatePerHour: number;
  selfContractType: ContractType;
  /** employee_requires_manager() for the caller; true without an employee record. */
  selfRequiresManager: boolean;
}

export interface OvertimeProps {
  locale: Locale;
  initial: OvertimePageData;
  employeeId: string | null;
  userName: string;
  /** `employees.manage`: HR decides for everyone. */
  canApproveAll: boolean;
  /** `leave.approve`: may file for others. */
  canRequestForOthers: boolean;
  /** The atasan's division when they hold `leave.approve` but not `employees.manage`. */
  approverTeam: Team | null;
}

function OvertimePage({
  initial,
  employeeId,
  userName,
  canApproveAll,
  canRequestForOthers,
  approverTeam,
}: Omit<OvertimeProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<OvertimePageData>("overtime.page").then((res) => {
      if (res.ok && res.data.requests) setData(res.data as OvertimePageData);
    });
  }, []);

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <OvertimeView
          requests={data.requests}
          employees={data.employees}
          currentUserName={userName || "HR"}
          currentEmployeeId={employeeId}
          canRequestForOthers={canRequestForOthers}
          canApproveAll={canApproveAll}
          canDecideOwn={canDecideOwnRequest({ isHR: canApproveAll, requiresManager: data.selfRequiresManager })}
          approverTeam={approverTeam}
          selfRatePerHour={data.selfRatePerHour}
          selfContractType={data.selfContractType}
        />
      </div>
    </RefreshProvider>
  );
}

export default function Overtime({ locale, ...props }: OvertimeProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <OvertimePage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

/**
 * Cuti & Izin: the whole module as one island.
 *
 * The component is that of the Next.js app. Its requests go to the same
 * /api/leave addresses, now answered by the Rust API, and `router.refresh()`
 * reloads `leave.page` (see {@link RefreshProvider}). What this file adds is
 * the page itself, which was a server component: the tenure rule on the
 * balances, the tenure anchors and the approval scope.
 */
import { useCallback, useMemo, useState } from "react";
import { LeaveView } from "@/components/leave/leave-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { applyTenureQuota, tenureStart } from "@/lib/leave-policy";
import { RefreshProvider } from "@/lib/router";
import type { Employee, EmployeeContract, LeaveBalance, LeaveRequest, TabunganEntry, Team } from "@/lib/types";

/** An employee as `leave.page` sends it: what the view needs plus the join date. */
type PageEmployee = Pick<Employee, "id" | "name" | "team" | "position" | "managerId" | "status" | "joinDate">;

/** Answer of the `leave.page` operation (migration 0100). */
export interface LeavePageData {
  /** Today on the WITA calendar (YYYY-MM-DD). */
  today: string;
  requests: LeaveRequest[];
  /** Raw balances; the tenure rule is applied here, as the Next.js page did. */
  balances: LeaveBalance[];
  tabungan: TabunganEntry[];
  /** Every employee the caller may see, inactive ones included (old requests keep their names). */
  employees: PageEmployee[];
  /** Earliest contract start per employee id. */
  contractStarts: Record<string, string>;
}

export interface LeaveProps {
  locale: Locale;
  initial: LeavePageData;
  employeeId: string | null;
  userName: string;
  /** `leave.approve`: may request for others. */
  canRequestForOthers: boolean;
  /** `employees.manage`: HR/admin, approves any request. */
  canApproveAll: boolean;
}

/**
 * The props the Next.js page computed on the server.
 *
 * @param data - The `leave.page` answer.
 * @param employeeId - The signed-in user's employee id.
 * @param canApproveAll - HR/admin.
 * @param canApprove - `leave.approve`.
 * @returns Balances with the tenure rule, tenure anchors, the employee list and the approver team.
 */
function derive(data: LeavePageData, employeeId: string | null, canApproveAll: boolean, canApprove: boolean) {
  // applyTenureQuota/earliestContractStart only read these fields of a contract.
  const contracts = Object.entries(data.contractStarts).map(
    ([id, startDate]) => ({ employeeId: id, startDate }) as EmployeeContract,
  );
  // Annual leave only accrues after 1 full year of service (from contract start).
  const balances = applyTenureQuota(data.balances, data.employees, contracts, new Date(`${data.today}T00:00:00Z`));
  // Tenure anchor per employee (earliest contract start → join date) for history.
  const tenureStarts: Record<string, string> = {};
  for (const e of data.employees) {
    const s = tenureStart(e.joinDate, data.contractStarts[e.id]);
    if (s) tenureStarts[e.id] = s;
  }
  const employees = data.employees.map((e) => ({
    id: e.id,
    name: e.name,
    team: e.team,
    position: e.position,
    managerId: e.managerId ?? null,
    status: e.status,
  }));
  // Approval scope: HR/admin act org-wide; a manager with leave.approve is
  // scoped to their own division (team). Plain staff: neither.
  const me = employeeId ? data.employees.find((e) => e.id === employeeId) : undefined;
  const approverTeam: Team | null = !canApproveAll && canApprove ? (me?.team ?? null) : null;
  return { balances, tenureStarts, employees, approverTeam };
}

function LeavePage({ initial, employeeId, userName, canRequestForOthers, canApproveAll }: Omit<LeaveProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<LeavePageData>("leave.page").then((res) => {
      if (res.ok && res.data.today) setData(res.data as LeavePageData);
    });
  }, []);
  const derived = useMemo(
    () => derive(data, employeeId, canApproveAll, canRequestForOthers),
    [data, employeeId, canApproveAll, canRequestForOthers],
  );

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <LeaveView
          requests={data.requests}
          balances={derived.balances}
          tabungan={data.tabungan}
          employees={derived.employees}
          tenureStarts={derived.tenureStarts}
          currentUserName={userName || "HR"}
          currentEmployeeId={employeeId}
          canRequestForOthers={canRequestForOthers}
          canApproveAll={canApproveAll}
          approverTeam={derived.approverTeam}
        />
      </div>
    </RefreshProvider>
  );
}

export default function Leave({ locale, ...props }: LeaveProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <LeavePage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

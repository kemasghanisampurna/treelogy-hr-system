/**
 * Jadwal: the whole module as one island.
 *
 * The view is the Next.js component; only the deep-link clean-up moved from
 * Next's router to `history.replaceState`. Its requests go to the same
 * /api/schedule/* addresses, now answered by the Rust API, and
 * `router.refresh()` reloads `schedule.page` (see {@link RefreshProvider}).
 */
import { useCallback, useState } from "react";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ShiftsView } from "@/components/shifts/shifts-view";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { Employee, ScheduleTemplate } from "@/lib/types";

/** Answer of the `schedule.page` operation (migration 0101). */
export interface SchedulePageData {
  templates: ScheduleTemplate[];
  /** Active employees only. */
  employees: Pick<
    Employee,
    "id" | "name" | "team" | "position" | "workDays" | "workStart" | "workEnd" | "scheduleTemplateId" | "scheduleSet"
  >[];
}

export interface ShiftsProps {
  locale: Locale;
  initial: SchedulePageData;
  employeeId: string | null;
  /** HR/admin or `shifts.manage`. */
  canManageShifts: boolean;
  /** `/shifts?employee=<id>`: opens that employee's schedule editor. */
  focusEmployeeId: string | null;
}

function ShiftsPage({ initial, employeeId, canManageShifts, focusEmployeeId }: Omit<ShiftsProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<SchedulePageData>("schedule.page").then((res) => {
      if (res.ok && res.data.templates) setData(res.data as SchedulePageData);
    });
  }, []);

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <ShiftsView
          templates={data.templates}
          employees={data.employees}
          currentEmployeeId={employeeId}
          canManageShifts={canManageShifts}
          focusEmployeeId={focusEmployeeId}
        />
      </div>
    </RefreshProvider>
  );
}

export default function Shifts({ locale, ...props }: ShiftsProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <ShiftsPage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

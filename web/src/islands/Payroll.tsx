/**
 * Payroll: the whole /payroll page as one island.
 *
 * The components are those of the Next.js app. Their requests go to the same
 * /api/payroll address, now answered by the Rust API, and `router.refresh()`
 * reloads `payroll.page` (see {@link RefreshProvider}). What this file adds is
 * the page itself, which was a server component: the payslips arrive already
 * computed by the database (`buildPayslip()` of the Next.js app, migration 0104).
 */
import { useCallback, useState } from "react";
import { PayrollView } from "@/components/payroll/payroll-view";
import { PayslipList } from "@/components/payroll/payslip-list";
import { LocaleProvider, useLocale } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { Employee, Payslip, PayrollRun } from "@/lib/types";

/**
 * The employee fields the payroll components read (list rows, transfer CSV,
 * payslip screen and PDF). `payroll.page` sends only these.
 */
export type PayrollEmployee = Pick<Employee, "id" | "nik" | "name" | "position" | "team" | "status" | "bankName" | "bankAccount">;

/** Answer of the `payroll.page` operation (migration 0104). */
export interface PayrollPageData {
  /** Current period (YYYY-MM, WITA). */
  period: string;
  /** Operational mode: `payroll.process` or `payroll.salary`. */
  isOps: boolean;
  /** Self-service without an employee record. */
  notLinked: boolean;
  employees?: PayrollEmployee[];
  slips?: Payslip[];
  runs?: PayrollRun[];
}

export interface PayrollProps {
  locale: Locale;
  initial: PayrollPageData;
}

const STR: Record<Locale, { notLinked: string; myPayslips: string }> = {
  id: {
    notLinked: "Akun Anda belum tertaut ke data karyawan. Hubungi HR.",
    myPayslips: "Slip Gaji Saya",
  },
  en: {
    notLinked: "Your account is not linked to an employee record. Contact HR.",
    myPayslips: "My Payslips",
  },
};

/**
 * The partial employee records as the components' prop type. They read only
 * the fields {@link PayrollEmployee} carries.
 *
 * @param employees - Employees as `payroll.page` sends them.
 * @returns The same objects, typed for the copied components.
 */
export function asEmployees(employees: PayrollEmployee[]): Employee[] {
  return employees as unknown as Employee[];
}

function PayrollPage({ initial }: { initial: PayrollPageData }) {
  const locale = useLocale();
  const t = STR[locale];
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<PayrollPageData>("payroll.page").then((res) => {
      if (res.ok && res.data.period) setData(res.data as PayrollPageData);
    });
  }, []);

  if (data.notLinked) {
    return <div className="card px-5 py-10 text-center text-sm text-faint">{t.notLinked}</div>;
  }

  const employees = asEmployees(data.employees ?? []);
  const slips = data.slips ?? [];

  return (
    <RefreshProvider refresh={refresh}>
      {data.isOps ? (
        <div className="space-y-4">
          <PayrollView slips={slips} employees={employees} runs={data.runs ?? []} period={data.period} />
        </div>
      ) : (
        <div className="space-y-4 fade-up">
          <PayslipList slips={slips} employees={employees} title={t.myPayslips} />
        </div>
      )}
    </RefreshProvider>
  );
}

export default function Payroll({ locale, initial }: PayrollProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <PayrollPage initial={initial} />
      </ToastProvider>
    </LocaleProvider>
  );
}

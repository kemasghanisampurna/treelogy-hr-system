/**
 * Detail Slip Gaji: the /payroll/{period}/{employeeId} page as one island.
 *
 * The page was a server component; the payslip arrives already computed by
 * `payroll.payslip` (migration 0104). Preview, download and print are those of
 * the Next.js component, which builds the PDF in the browser.
 */
import { ArrowLeft } from "lucide-react";
import { PayslipDetail } from "@/components/payroll/payslip-detail";
import { LocaleProvider, useLocale } from "@/components/layout/locale-context";
import { Card, CardContent } from "@/components/ui/card";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import type { Employee, Payslip } from "@/lib/types";
import type { PayrollEmployee } from "./Payroll";

/** Answer of the `payroll.payslip` operation (migration 0104). */
export interface PayslipPageData {
  slip: Payslip;
  employee: PayrollEmployee;
}

export interface PayrollPayslipProps {
  locale: Locale;
  data: PayslipPageData;
}

const STR: Record<Locale, { backToPayroll: string }> = {
  id: { backToPayroll: "Kembali ke Payroll" },
  en: { backToPayroll: "Back to Payroll" },
};

function PayslipPage({ data }: { data: PayslipPageData }) {
  const locale = useLocale();
  const t = STR[locale];
  // The component reads only the fields PayrollEmployee carries.
  const emp = data.employee as unknown as Employee;
  return (
    <div className="space-y-4 fade-up">
      <a
        href="/payroll"
        className="inline-flex items-center gap-1.5 text-sm font-medium text-muted transition-colors hover:text-ink"
      >
        <ArrowLeft className="h-4 w-4" /> {t.backToPayroll}
      </a>
      <Card>
        <CardContent>
          <PayslipDetail slip={data.slip} emp={emp} />
        </CardContent>
      </Card>
    </div>
  );
}

export default function PayrollPayslip({ locale, data }: PayrollPayslipProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <PayslipPage data={data} />
      </ToastProvider>
    </LocaleProvider>
  );
}

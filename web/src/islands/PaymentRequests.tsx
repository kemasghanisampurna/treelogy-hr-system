/**
 * Pengajuan Pembayaran: the whole module as one island.
 *
 * The components are those of the Next.js app, unchanged except where they
 * talked to Next.js (route handlers, router.refresh, direct Supabase upload):
 * they now call the Rust API (payment.* operations, /api/files).
 */
import { LocaleProvider } from "@/components/layout/locale-context";
import { PaymentView, type PaymentFileLinks } from "@/components/payment-requests/payment-view";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import type { PaymentRequest } from "@/lib/types";

export interface PaymentRequestsProps {
  locale: Locale;
  requests: PaymentRequest[];
  fileLinks: PaymentFileLinks;
  today: string;
  employeeId: string | null;
  name: string;
  email: string;
  canManage: boolean;
  canApproveOps: boolean;
}

export default function PaymentRequests({ locale, ...props }: PaymentRequestsProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <PaymentView {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

/**
 * Pelanggan Eligible: the whole module as one island.
 *
 * The view is the Next.js component, unchanged; it starts from the state the
 * page read from `GET /api/eligible-customers` and replaces it with the state
 * every grant/verify answer carries, as in the Next.js app.
 */
import { EligibleCustomersView } from "@/components/eligible-customers/eligible-customers-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import type { EligibleState } from "@/lib/eligible-customers/types";
import type { Locale } from "@/lib/i18n";

export interface EligibleCustomersProps {
  locale: Locale;
  initialState: EligibleState;
  /** `customers.grant`: may create customers and seed eligibility. */
  canGrant: boolean;
}

export default function EligibleCustomers({ locale, initialState, canGrant }: EligibleCustomersProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <EligibleCustomersView initialState={initialState} canGrant={canGrant} />
      </ToastProvider>
    </LocaleProvider>
  );
}

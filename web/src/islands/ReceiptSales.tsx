/**
 * Receipt Sales: the whole module as one island.
 *
 * The view is the Next.js component, unchanged. It reads labels in the
 * browser and calls /api/receipt-sales/* (now answered by the Rust API); it
 * keeps its own state, so no page data or refresh is needed.
 */
import { ReceiptSalesView } from "@/components/receipt-sales/receipt-sales-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";

export interface ReceiptSalesProps {
  locale: Locale;
  /** `receipt.fulfill`: may mark Shopify orders shipped. */
  canFulfill: boolean;
}

export default function ReceiptSales({ locale, canFulfill }: ReceiptSalesProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <ReceiptSalesView canFulfill={canFulfill} />
      </ToastProvider>
    </LocaleProvider>
  );
}

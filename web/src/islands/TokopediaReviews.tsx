/**
 * Review Marketplace (Tokopedia/Shopee → Judge.me): the whole module as one island.
 *
 * The view is the Next.js component, unchanged; it starts from the state the
 * page read from `GET /api/tokopedia-reviews` and reloads it from the same
 * route after a pull or a product-map change, as in the Next.js app.
 */
import { TokopediaReviewsView } from "@/components/tokopedia-reviews/tokopedia-reviews-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import type { TokopediaState } from "@/lib/tokopedia/types";

export interface TokopediaReviewsProps {
  locale: Locale;
  initialState: TokopediaState;
  /** `reviews.pull`: may start a pull. */
  canPull: boolean;
  /** `reviews.manage`: may edit the product map and force a pull. */
  canManage: boolean;
}

export default function TokopediaReviews({ locale, initialState, canPull, canManage }: TokopediaReviewsProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <TokopediaReviewsView initialState={initialState} canPull={canPull} canManage={canManage} />
      </ToastProvider>
    </LocaleProvider>
  );
}

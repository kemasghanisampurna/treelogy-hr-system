/**
 * Perjalanan Dinas: the whole module as one island.
 *
 * The view is the Next.js component, unchanged. Its requests go to the same
 * /api/travel address, now answered by the Rust API, and `router.refresh()`
 * reloads `travel.page` (see {@link RefreshProvider}).
 */
import { useCallback, useState } from "react";
import { LocaleProvider } from "@/components/layout/locale-context";
import { TravelView, type TravelEmployee } from "@/components/travel/travel-view";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { TravelRequest } from "@/lib/types";

/** Answer of the `travel.page` operation (migration 0105). */
export interface TravelPageData {
  /** Today in WITA (YYYY-MM-DD). */
  today: string;
  /** Newest departure first; RLS decides which ones the caller sees. */
  requests: TravelRequest[];
  /** Every employee, inactive ones too (so old trips keep a name), by name. */
  employees: TravelEmployee[];
}

export interface TravelProps {
  locale: Locale;
  initial: TravelPageData;
  currentEmployeeId: string | null;
  /** Step 1 approver (`travel.approve`, Ops/GA). */
  canApproveAll: boolean;
  /** Final approver (`travel.finalize`, or `employees.manage` as backup). */
  canFinalize: boolean;
  /** `employees.manage`: may request on behalf of others. */
  canRequestForOthers: boolean;
}

function TravelPage({ initial, ...props }: Omit<TravelProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<TravelPageData>("travel.page").then((res) => {
      if (res.ok && res.data.requests) setData(res.data as TravelPageData);
    });
  }, []);

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <TravelView requests={data.requests} employees={data.employees} today={data.today} {...props} />
      </div>
    </RefreshProvider>
  );
}

export default function Travel({ locale, ...props }: TravelProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <TravelPage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

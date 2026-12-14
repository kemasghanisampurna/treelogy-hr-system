/**
 * Hari Libur: the whole module as one island.
 *
 * The view is the Next.js component, unchanged. Its requests go to the same
 * /api/holidays address, now answered by the Rust API, and `router.refresh()`
 * reloads `holidays.page` (see {@link RefreshProvider}).
 */
import { useCallback, useState } from "react";
import { HolidaysView } from "@/components/holidays/holidays-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { Holiday } from "@/lib/types";

/** Answer of the `holidays.page` operation (migration 0101). */
export interface HolidaysPageData {
  /** Sorted by date. */
  holidays: Holiday[];
}

export interface HolidaysProps {
  locale: Locale;
  initial: HolidaysPageData;
  /** HR/admin or `shifts.manage`. */
  canManage: boolean;
}

function HolidaysPage({ initial, canManage }: Omit<HolidaysProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<HolidaysPageData>("holidays.page").then((res) => {
      if (res.ok && res.data.holidays) setData(res.data as HolidaysPageData);
    });
  }, []);

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <HolidaysView holidays={data.holidays} canManage={canManage} />
      </div>
    </RefreshProvider>
  );
}

export default function Holidays({ locale, ...props }: HolidaysProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <HolidaysPage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

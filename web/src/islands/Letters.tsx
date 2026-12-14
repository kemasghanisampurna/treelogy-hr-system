/**
 * Surat keluar: the whole module as one island.
 *
 * The view is the Next.js component, unchanged. Its requests go to the same
 * /api/letters addresses, now answered by the Rust API, and `router.refresh()`
 * reloads `letters.page` (see {@link RefreshProvider}).
 */
import { useCallback, useState } from "react";
import { LocaleProvider } from "@/components/layout/locale-context";
import { LettersView } from "@/components/letters/letters-view";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { OutgoingLetter } from "@/lib/types";

/** Answer of the `letters.page` operation (migration 0105). */
export interface LettersPageData {
  /** Newest first: year, then number, descending. */
  letters: OutgoingLetter[];
}

export interface LettersProps {
  locale: Locale;
  initial: LettersPageData;
  /** `letters.manage` or `employees.manage`. */
  canManage: boolean;
}

function LettersPage({ initial, canManage }: Omit<LettersProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<LettersPageData>("letters.page").then((res) => {
      if (res.ok && res.data.letters) setData(res.data as LettersPageData);
    });
  }, []);

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <LettersView letters={data.letters} canManage={canManage} />
      </div>
    </RefreshProvider>
  );
}

export default function Letters({ locale, ...props }: LettersProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <LettersPage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

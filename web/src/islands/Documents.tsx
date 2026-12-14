/**
 * Dokumen perusahaan: the whole module as one island.
 *
 * The view is the Next.js component, unchanged. Its requests go to the same
 * /api/documents addresses, now answered by the Rust API, and
 * `router.refresh()` reloads `documents.page` (see {@link RefreshProvider}).
 */
import { useCallback, useState } from "react";
import { DocumentsView } from "@/components/documents/documents-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { CompanyDocument } from "@/lib/types";

/** Answer of the `documents.page` operation (migration 0105). */
export interface DocumentsPageData {
  /** Newest code first. */
  docs: CompanyDocument[];
}

export interface DocumentsProps {
  locale: Locale;
  initial: DocumentsPageData;
  /** `documents.manage` or `employees.manage`. */
  canManage: boolean;
  /** `?doc=<code>` deep link (from a QR code or a shared link). */
  initialCode: string | null;
}

function DocumentsPage({ initial, canManage, initialCode }: Omit<DocumentsProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<DocumentsPageData>("documents.page").then((res) => {
      if (res.ok && res.data.docs) setData(res.data as DocumentsPageData);
    });
  }, []);

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <DocumentsView docs={data.docs} canManage={canManage} initialCode={initialCode} />
      </div>
    </RefreshProvider>
  );
}

export default function Documents({ locale, ...props }: DocumentsProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <DocumentsPage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

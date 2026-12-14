/**
 * Inventaris: the whole module as one island.
 *
 * The view is the Next.js component, unchanged. Its requests go to the same
 * /api/inventory addresses, now answered by the Rust API, and
 * `router.refresh()` reloads `inventory.page` (see {@link RefreshProvider}).
 */
import { useCallback, useState } from "react";
import { InventoryView } from "@/components/inventory/inventory-view";
import { LocaleProvider } from "@/components/layout/locale-context";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { InventoryItem } from "@/lib/types";

/** Answer of the `inventory.page` operation (migration 0105). */
export interface InventoryPageData {
  /** Newest first. */
  items: InventoryItem[];
  /** Active employees an item can be assigned to, by name. */
  employees: { id: string; name: string }[];
}

export interface InventoryProps {
  locale: Locale;
  initial: InventoryPageData;
  /** `inventory.manage` or `employees.manage`. */
  canManage: boolean;
  /** `?item=<code>` deep link (the QR label on an item). */
  initialCode: string | null;
}

function InventoryPage({ initial, canManage, initialCode }: Omit<InventoryProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<InventoryPageData>("inventory.page").then((res) => {
      if (res.ok && res.data.items) setData(res.data as InventoryPageData);
    });
  }, []);

  return (
    <RefreshProvider refresh={refresh}>
      <div className="space-y-4">
        <InventoryView items={data.items} employees={data.employees} canManage={canManage} initialCode={initialCode} />
      </div>
    </RefreshProvider>
  );
}

export default function Inventory({ locale, ...props }: InventoryProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <InventoryPage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

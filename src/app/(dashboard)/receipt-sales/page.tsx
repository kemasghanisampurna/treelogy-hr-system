import { redirect } from "next/navigation";
import { ReceiptSalesView } from "@/components/receipt-sales/receipt-sales-view";
import { can, getSessionUser } from "@/lib/auth";

export const metadata = { title: "Receipt Sales — Treelogy Workspace" };

export default async function ReceiptSalesPage() {
  const user = await getSessionUser();

  // Menu di-gate izin yang sama; guard ini menutup akses lewat URL langsung.
  if (!can(user, "receipt.view")) redirect("/dashboard");

  // Menandai order terkirim MENULIS ke pesanan Shopify sungguhan, jadi
  // dipagari izinnya sendiri — membaca resi (`receipt.view`) saja tidak cukup.
  // Resi yang terpasang di Shopify dibaca sendiri oleh omnichannel VPS
  // (api.treelogy-services.my.id); tidak ada sistem lain yang perlu ditulisi.
  return <ReceiptSalesView canFulfill={can(user, "receipt.fulfill")} />;
}

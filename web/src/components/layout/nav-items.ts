import {
  BadgePercent,
  CalendarClock,
  CalendarDays,
  CalendarOff,
  Crown,
  FolderOpen,
  LayoutDashboard,
  Layers,
  Mails,
  Network,
  Package,
  Plane,
  ReceiptText,
  ScanBarcode,
  Star,
  ShieldCheck,
  Timer,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";

import type { Locale } from "@/lib/i18n";
import { SUPERADMIN_PERM } from "@/lib/types";

export interface NavItem {
  href: string;
  label: string;
  /** English label — `label` stays Indonesian (default locale). */
  labelEn: string;
  icon: LucideIcon;
  /** Permission required to see this item. */
  perm: string;
}

export function navLabel(item: NavItem, locale: Locale): string {
  return locale === "en" ? item.labelEn : item.label;
}

const ITEMS: Record<string, NavItem> = {
  "/dashboard": { href: "/dashboard", label: "Beranda", labelEn: "Home", icon: LayoutDashboard, perm: "dashboard.view" },
  "/attendance": { href: "/attendance", label: "Absensi", labelEn: "Attendance", icon: CalendarClock, perm: "attendance.view" },
  "/leave": { href: "/leave", label: "Cuti & Izin", labelEn: "Leave", icon: CalendarDays, perm: "leave.view" },
  "/overtime": { href: "/overtime", label: "Lembur", labelEn: "Overtime", icon: Timer, perm: "attendance.view" },
  "/payroll": { href: "/payroll", label: "Payroll", labelEn: "Payroll", icon: Wallet, perm: "payroll.view" },
  "/employees": { href: "/employees", label: "Karyawan", labelEn: "Employees", icon: Users, perm: "employees.manage" },
  "/org-structure": { href: "/org-structure", label: "Struktur Organisasi", labelEn: "Org Structure", icon: Network, perm: "dashboard.view" },
  "/shifts": { href: "/shifts", label: "Jadwal", labelEn: "Schedule", icon: Layers, perm: "shifts.view" },
  "/holidays": { href: "/holidays", label: "Hari Libur", labelEn: "Holidays", icon: CalendarOff, perm: "dashboard.view" },
  "/inventory": { href: "/inventory", label: "Inventaris", labelEn: "Inventory", icon: Package, perm: "inventory.view" },
  "/documents": { href: "/documents", label: "Dokumen", labelEn: "Documents", icon: FolderOpen, perm: "documents.view" },
  "/letters": { href: "/letters", label: "Surat Keluar", labelEn: "Outgoing Letters", icon: Mails, perm: "letters.view" },
  "/payment-requests": { href: "/payment-requests", label: "Pengajuan Pembayaran", labelEn: "Payment Requests", icon: ReceiptText, perm: "payment.request" },
  "/travel": { href: "/travel", label: "Perjalanan Dinas", labelEn: "Business Travel", icon: Plane, perm: "travel.view" },
  "/receipt-sales": { href: "/receipt-sales", label: "Receipt Sales", labelEn: "Receipt Sales", icon: ScanBarcode, perm: "receipt.view" },
  // Blast WhatsApp sengaja TIDAK jadi menu: blast resi sudah ada di alur
  // Receipt Sales (ResiBlastSheet). Halaman /wa-blast tetap bisa dibuka lewat URL.
  "/tokopedia-reviews": { href: "/tokopedia-reviews", label: "Review Marketplace", labelEn: "Marketplace Reviews", icon: Star, perm: "reviews.view" },
  "/eligible-customers": { href: "/eligible-customers", label: "Pelanggan Eligible", labelEn: "Eligible Customers", icon: BadgePercent, perm: "customers.view" },
  "/access": { href: "/access", label: "Peran & Akses", labelEn: "Roles & Access", icon: ShieldCheck, perm: "access.roles" },
  // Super-admin-only menus (gated by the synthetic SUPERADMIN_PERM). Add future
  // special menus here with `perm: SUPERADMIN_PERM`.
  "/super-admin": { href: "/super-admin", label: "Super Admin", labelEn: "Super Admin", icon: Crown, perm: SUPERADMIN_PERM },
};

/**
 * Pages that exist in this app so far. A menu (or header link) appears only
 * once its page has been ported, so nobody lands on a missing page; anything
 * else is still on the Next.js app (see `LEGACY_ORIGIN`). Add a path here in
 * the same commit that adds its page.
 */
export const PORTED = new Set<string>([
  "/dashboard",
  "/attendance",
  "/payment-requests",
  "/leave",
  "/overtime",
  "/shifts",
  "/holidays",
  "/profile",
  "/notifications",
  "/org-structure",
  "/access",
  "/super-admin",
  "/employees",
  "/payroll",
  "/kpi",
  "/travel",
  "/documents",
  "/letters",
  "/inventory",
  "/receipt-sales",
  "/eligible-customers",
  "/tokopedia-reviews",
  "/wa-blast",
]);

/** Whether a page exists in this app. */
export function isPorted(href: string): boolean {
  return PORTED.has(href);
}

/** The Next.js app, which still serves every page not yet ported. */
export const LEGACY_ORIGIN = "https://treelogy-hr-system.vercel.app";

export type Audience = "ops" | "self";

/**
 * Ops = HR/admin/manager/payroll (run the company).
 * Self = front-line worker (clock-in, leave, payslip).
 * Decided by whether the user holds an operational permission.
 */
export function audienceFromPermissions(permissions: string[]): Audience {
  const set = new Set(permissions);
  const ops =
    set.has(SUPERADMIN_PERM) ||
    set.has("employees.manage") ||
    set.has("access.roles") ||
    set.has("access.users") ||
    set.has("payroll.process") ||
    set.has("leave.approve");
  return ops ? "ops" : "self";
}

// Order by real-world usage frequency for each audience (Hick's Law + Serial Position:
// most-used first = primacy; rarely-used config last).
const ORDER: Record<Audience, string[]> = {
  ops: ["/dashboard", "/attendance", "/leave", "/overtime", "/payroll", "/employees", "/org-structure", "/shifts", "/holidays", "/travel", "/payment-requests", "/receipt-sales", "/tokopedia-reviews", "/eligible-customers", "/inventory", "/documents", "/letters", "/access", "/super-admin"],
  self: ["/dashboard", "/attendance", "/leave", "/overtime", "/payroll", "/holidays", "/shifts", "/travel", "/payment-requests", "/receipt-sales", "/tokopedia-reviews", "/eligible-customers", "/inventory", "/documents", "/letters", "/employees", "/org-structure", "/access", "/super-admin"],
};

// Most-frequent destinations for the mobile thumb-zone bar (4 = sweet spot).
const BOTTOM: Record<Audience, string[]> = {
  ops: ["/dashboard", "/attendance", "/leave", "/payroll"],
  self: ["/dashboard", "/attendance", "/leave", "/payroll"],
};

function visibleFor(permissions: string[]): Set<string> {
  const set = new Set(permissions);
  const allowed = new Set<string>();
  for (const href of Object.keys(ITEMS)) {
    const item = ITEMS[href];
    // Peran & Akses: khusus admin (access.roles). HR yang hanya punya
    // access.users tidak melihat menu ini.
    const ok = href === "/access" ? set.has("access.roles") : set.has(item.perm);
    if (ok && PORTED.has(href)) allowed.add(href);
  }
  return allowed;
}

/** Visible nav, ordered by audience frequency. */
export function visibleNav(permissions: string[]): NavItem[] {
  const allowed = visibleFor(permissions);
  const aud = audienceFromPermissions(permissions);
  return ORDER[aud].filter((h) => allowed.has(h)).map((h) => ITEMS[h]);
}

/** Up to 4 highest-frequency items for the mobile bottom bar. */
export function bottomNav(permissions: string[]): NavItem[] {
  const allowed = visibleFor(permissions);
  const aud = audienceFromPermissions(permissions);
  const bar = BOTTOM[aud].filter((h) => allowed.has(h)).map((h) => ITEMS[h]);
  // Backfill from the ordered list if fewer than 4 primary items are visible.
  if (bar.length < 4) {
    for (const item of visibleNav(permissions)) {
      if (bar.length >= 4) break;
      if (!bar.some((b) => b.href === item.href)) bar.push(item);
    }
  }
  return bar.slice(0, 4);
}

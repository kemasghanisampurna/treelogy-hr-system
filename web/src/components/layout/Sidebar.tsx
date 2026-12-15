/**
 * The sidebar: logo, menu and the signed-in user.
 *
 * Rendered on the server as plain HTML (no JavaScript is shipped for it). The
 * logout button only announces `hris:logout`; the Topbar island listens and
 * asks for confirmation, so the sidebar itself needs no hydration.
 */
import { LogOut } from "lucide-react";

import { Avatar } from "@/components/ui/avatar";
import { shellDict, type Locale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { navLabel, type NavItem } from "./nav-items";
import { Logo } from "./Logo";

export interface ShellUser {
  name: string;
  roleName: string;
  avatarPath?: string | null;
}

/** Whether a menu item is the page being shown (or one of its sub-pages). */
export function isActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(href + "/");
}

export function Sidebar({
  items,
  user,
  locale,
  pathname,
  counts = {},
}: {
  items: NavItem[];
  user: ShellUser;
  locale: Locale;
  pathname: string;
  counts?: Record<string, number>;
}) {
  const dict = shellDict(locale);
  return (
    <div className="flex h-full flex-col bg-bark text-cream">
      <div className="flex h-16 items-center px-5">
        <Logo />
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-2">
        <p className="px-3 pb-2 pt-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-forest-100/40">
          {dict.menu}
        </p>
        <nav className="flex flex-col gap-1">
          {items.map((item) => {
            const active = isActive(pathname, item.href);
            const Icon = item.icon;
            const count = counts[item.href] ?? 0;
            return (
              <a
                key={item.href}
                href={item.href}
                data-nav-link
                aria-current={active ? "page" : undefined}
                className={cn(
                  "group flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors duration-200",
                  active ? "bg-forest-600 text-cream shadow-sm" : "text-forest-100/80 hover:bg-forest-700/60 hover:text-cream",
                )}
              >
                <Icon
                  className={cn("h-[18px] w-[18px] shrink-0", active ? "text-lime" : "text-forest-100/60 group-hover:text-lime")}
                />
                <span className="flex-1">{navLabel(item, locale)}</span>
                {/* Always rendered: the NavCounts island fills it in after first paint. */}
                <span
                  data-nav-count={item.href}
                  data-nav-max="99"
                  hidden={count <= 0}
                  className="flex h-5 min-w-[20px] items-center justify-center rounded-full bg-gold px-1.5 text-[11px] font-bold text-bark"
                  aria-label={`${count} perlu aksi`}
                >
                  {count > 99 ? "99+" : count}
                </span>
              </a>
            );
          })}
        </nav>
      </div>
      <div className="border-t border-forest-700/50 p-3">
        <div className="flex items-center gap-3 rounded-xl px-2 py-2">
          <Avatar name={user.name} photo={user.avatarPath} size="sm" me />
          <div className="min-w-0 flex-1 leading-tight">
            <p className="truncate text-sm font-medium text-cream">{user.name}</p>
            <p className="truncate text-xs text-forest-100/50">{user.roleName}</p>
          </div>
          <button
            type="button"
            data-logout
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-forest-100/60 transition-colors hover:bg-forest-700/60 hover:text-cream"
            aria-label={dict.logout}
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}

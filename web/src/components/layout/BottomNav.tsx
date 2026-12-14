/** Mobile thumb-zone bar. Server-rendered; the "more" button opens the drawer via `hris:drawer`. */
import { Menu } from "lucide-react";

import { shellDict, type Locale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { navLabel, type NavItem } from "./nav-items";
import { isActive } from "./Sidebar";

export function BottomNav({
  items,
  locale,
  pathname,
  counts = {},
}: {
  items: NavItem[];
  locale: Locale;
  pathname: string;
  counts?: Record<string, number>;
}) {
  const dict = shellDict(locale);
  return (
    <nav className="app-chrome fixed bottom-0 left-0 right-0 z-40 border-t border-line bg-cream/95 backdrop-blur-md lg:hidden">
      <div className="grid grid-cols-5">
        {items.map((item) => {
          const active = isActive(pathname, item.href);
          const Icon = item.icon;
          const count = counts[item.href] ?? 0;
          return (
            <a
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex flex-col items-center gap-0.5 py-2 text-[11px] transition-colors",
                active ? "font-semibold text-forest-700" : "font-medium text-faint",
              )}
            >
              <span
                className={cn(
                  "relative flex h-7 w-12 items-center justify-center rounded-full transition-colors",
                  active && "bg-forest-100",
                )}
              >
                {/* Always rendered: the NavCounts island fills it in after first paint. */}
                <span
                  data-nav-count={item.href}
                  data-nav-max="9"
                  hidden={count <= 0}
                  className="absolute right-1.5 top-0 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-gold px-1 text-[9px] font-bold text-bark ring-2 ring-cream"
                >
                  {count > 9 ? "9+" : count}
                </span>
                <Icon className={cn("h-5 w-5", active && "text-forest-700")} />
              </span>
              {navLabel(item, locale).split(" ")[0]}
            </a>
          );
        })}
        <button
          type="button"
          data-open-drawer
          className="flex cursor-pointer flex-col items-center gap-0.5 py-2 text-[11px] font-medium text-faint"
        >
          <span className="flex h-7 w-12 items-center justify-center">
            <Menu className="h-5 w-5" />
          </span>
          {dict.more}
        </button>
      </div>
    </nav>
  );
}

/**
 * `useRouter()` for components copied from the Next.js app.
 *
 * Those components call `router.refresh()` after a change, to have the server
 * send the page's data again. Here an island provides that through
 * {@link RefreshProvider}: it reloads its data from the API and re-renders, so
 * open dialogs, toasts and scroll position survive. Without a provider the
 * page is reloaded instead.
 */
import { createContext, useContext, useMemo, type ReactNode } from "react";

const RefreshContext = createContext<() => void>(() => window.location.reload());

/** Supplies what `router.refresh()` does inside an island. */
export function RefreshProvider({ refresh, children }: { refresh: () => void; children: ReactNode }) {
  return <RefreshContext.Provider value={refresh}>{children}</RefreshContext.Provider>;
}

/** The part of Next's router the copied components use. */
export function useRouter() {
  const refresh = useContext(RefreshContext);
  return useMemo(
    () => ({
      refresh,
      push: (href: string) => window.location.assign(href),
      replace: (href: string) => window.location.replace(href),
    }),
    [refresh],
  );
}

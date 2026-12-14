/**
 * The only JavaScript the app shell ships.
 *
 * Everything in the shell is server-rendered HTML. This island wires the few
 * interactive bits to it: the mobile drawer (`#app-drawer`, opened by any
 * `[data-open-drawer]`), the account menu (`#account-menu`, toggled by
 * `[data-account-toggle]`) and logout (`[data-logout]`), which asks for
 * confirmation first.
 */
import { Loader2, LogOut } from "lucide-react";
import { useEffect, useState } from "react";

import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { shellDict, type Locale } from "@/lib/i18n";

function setDrawer(open: boolean) {
  const drawer = document.getElementById("app-drawer");
  if (!drawer) return;
  drawer.hidden = !open;
  document.body.style.overflow = open ? "hidden" : "";
}

function setAccountMenu(open: boolean) {
  const menu = document.getElementById("account-menu");
  const toggle = document.querySelector<HTMLElement>("[data-account-toggle]");
  if (!menu) return;
  menu.hidden = !open;
  toggle?.setAttribute("aria-expanded", String(open));
}

export default function ShellControls({ locale = "id" }: { locale?: Locale }) {
  const dict = shellDict(locale);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (target.closest("[data-open-drawer]")) return setDrawer(true);
      if (target.closest("[data-close-drawer]")) return setDrawer(false);
      if (target.closest("[data-logout]")) {
        setDrawer(false);
        setAccountMenu(false);
        setConfirmLogout(true);
        return;
      }
      if (target.closest("[data-account-toggle]")) {
        const menu = document.getElementById("account-menu");
        return setAccountMenu(Boolean(menu?.hidden));
      }
      // A click anywhere else closes the account menu.
      if (!target.closest("#account-menu")) setAccountMenu(false);
      // Following a link inside the drawer closes it.
      if (target.closest("#app-drawer a")) setDrawer(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setAccountMenu(false);
      setDrawer(false);
    };
    document.addEventListener("click", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  async function logout() {
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST", headers: { "x-requested-with": "hris" } });
    } finally {
      // `replace` so Back doesn't return to an authenticated (now stale) page.
      window.location.replace("/login");
    }
  }

  return (
    <ConfirmDialog
      open={confirmLogout}
      tone="danger"
      icon={loggingOut ? <Loader2 className="h-5 w-5 animate-spin" /> : <LogOut className="h-5 w-5" />}
      title={dict.logoutTitle}
      message={dict.logoutMessage}
      confirmLabel={loggingOut ? dict.logoutBusy : dict.logoutConfirm}
      cancelLabel={dict.cancel}
      busy={loggingOut}
      onConfirm={logout}
      onCancel={() => setConfirmLogout(false)}
    />
  );
}

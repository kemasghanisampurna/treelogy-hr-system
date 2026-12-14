/**
 * The gate in front of every page.
 *
 * Asks the API who the visitor is (answered from memory when the API has seen
 * them in the last 30 seconds), relays any refreshed session cookies back to
 * the browser, and sends visitors who are not signed in to the login page.
 * The database repeats the access check on every query; this only decides
 * which page to show.
 */
import { defineMiddleware } from "astro:middleware";

import { backend } from "@/lib/api";
import type { Me } from "@/lib/types";

/** Pages for visitors who are not signed in. */
const PUBLIC = new Set(["/login", "/forgot-password"]);
/** Pages for everyone, signed in or not (the install link HR shares). */
const OPEN = new Set(["/pasang"]);

/** Applies the Set-Cookie headers the API sent to the cookie header we forward. */
function mergeCookies(header: string, setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const pair of header.split(";")) {
    const [name, ...rest] = pair.trim().split("=");
    if (name) jar.set(name, rest.join("="));
  }
  for (const line of setCookies) {
    const [pair] = line.split(";");
    const [name, ...rest] = pair.trim().split("=");
    const value = rest.join("=");
    if (!name) continue;
    if (value === "") jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** Only same-site paths may be used as the after-login destination. */
function safeNext(raw: string | null): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/dashboard";
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { pathname, search } = context.url;
  // Assets, the API itself (proxied in dev) and the API's own helpers on this
  // machine (/internal/, refused when it comes through nginx) are not pages.
  if (
    pathname.startsWith("/_") ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/internal/") ||
    /\.[a-z0-9]+$/i.test(pathname)
  ) {
    return next();
  }

  const incoming = context.request.headers.get("cookie") ?? "";
  let me: Me | null = null;
  let setCookies: string[] = [];
  let unavailable = false;

  if (incoming.includes("hris_at=") || incoming.includes("hris_rt=")) {
    try {
      const response = await backend(incoming, "/api/auth/session");
      setCookies = response.headers.getSetCookie();
      if (response.ok) me = (await response.json()) as Me;
      else if (response.status >= 500) unavailable = true;
    } catch {
      unavailable = true;
    }
  }

  context.locals.cookie = mergeCookies(incoming, setCookies);

  const finish = (response: Response) => {
    for (const cookie of setCookies) response.headers.append("set-cookie", cookie);
    // Per-user HTML: never stored by a shared cache.
    if (!response.headers.has("cache-control")) response.headers.set("cache-control", "private, no-store");
    return response;
  };
  const redirect = (to: string) => finish(context.redirect(to, 302));

  if (unavailable) {
    return finish(
      new Response("Layanan data sedang tidak bisa dihubungi. Muat ulang halaman sebentar lagi.", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "5" },
      }),
    );
  }

  const signedIn = Boolean(me?.id);
  if (OPEN.has(pathname)) return finish(await next());
  if (PUBLIC.has(pathname)) {
    return signedIn ? redirect(safeNext(context.url.searchParams.get("next"))) : finish(await next());
  }
  if (!signedIn) {
    const back = pathname === "/" || pathname === "/dashboard" ? "" : `?next=${encodeURIComponent(pathname + search)}`;
    return redirect(`/login${back}`);
  }

  context.locals.me = me!;
  if (pathname === "/") return redirect("/dashboard");
  return finish(await next());
});

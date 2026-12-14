/**
 * Installing Treelogy Workspace as an app, on every phone.
 *
 * How it works per platform (Dec 2026):
 *
 * - Android, Chromium browsers (Chrome, Edge, Samsung Internet, Opera): the
 *   browser fires `beforeinstallprompt` once the site is installable AND the
 *   person has engaged with it (a tap, ~30 s on the site). Calling `prompt()`
 *   on that event, from a tap, opens the native "Install app" dialog; it can be
 *   used once per event. Until it fires, or after a dismissal (Chrome then
 *   holds it back for a while), or in Firefox, which has no such event, the
 *   only way is the browser menu: we show those steps.
 * - iOS / iPadOS: no install API at all, in any browser (WebKit opposes one).
 *   The person uses Share → "Add to Home Screen"; since iOS 26 that opens as a
 *   web app by default ("Open as Web App"). Works from Safari, and since iOS
 *   16.4 also from Chrome, Edge and Firefox. Web push on iOS ONLY works in the
 *   app opened from the Home Screen, never in a browser tab.
 * - In-app browsers (Instagram, Facebook, TikTok, LINE, Android WebViews)
 *   cannot install anything: the person must open the link in the real browser.
 *
 * `beforeinstallprompt` often fires before an island hydrates, so Base.astro
 * catches it with an inline script into `window.__pwaInstall` and announces it
 * with a `pwa:installable` event; everything here reads from there.
 */
import { useCallback, useEffect, useState } from "react";

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

declare global {
  interface Window {
    __pwaInstall?: BeforeInstallPromptEvent | null;
  }
}

export type Platform = "ios" | "android" | "desktop";
/** The browser that matters for the install steps. */
export type Browser = "safari" | "chrome" | "samsung" | "firefox" | "edge" | "inapp" | "other";

/**
 * Whether this page is running as the installed app: the manifest's display
 * modes (standalone, minimal-ui fallback) or iOS's own flag. Not "fullscreen":
 * a normal browser window in macOS full screen matches that too.
 */
export function isStandalone(): boolean {
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    window.matchMedia?.("(display-mode: minimal-ui)").matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true
  );
}

/** iPhone/iPod, classic iPad, and iPadOS (which reports a desktop "Macintosh" user agent). */
function isIos(ua: string): boolean {
  if (/iphone|ipad|ipod/i.test(ua)) return true;
  return /Macintosh/.test(ua) && (window.navigator.maxTouchPoints ?? 0) > 1;
}

export function detectPlatform(): Platform {
  const ua = window.navigator.userAgent;
  if (isIos(ua)) return "ios";
  if (/android/i.test(ua)) return "android";
  return "desktop";
}

export function detectBrowser(): Browser {
  const ua = window.navigator.userAgent;
  // In-app browsers first: they also carry "Safari"/"Chrome" in their user agent.
  if (/FBAN|FBAV|FB_IAB|Instagram|Line\/|TikTok|musical_ly|Twitter|MicroMessenger|GSA\//i.test(ua)) return "inapp";
  if (/Android/i.test(ua) && /; wv\)/.test(ua)) return "inapp";
  if (/SamsungBrowser/i.test(ua)) return "samsung";
  if (/EdgiOS|EdgA|Edg\//i.test(ua)) return "edge";
  if (/FxiOS|Firefox/i.test(ua)) return "firefox";
  if (/CriOS|Chrome/i.test(ua)) return "chrome";
  if (/Safari/i.test(ua)) return "safari";
  return "other";
}

export interface InstallState {
  /** False until mounted in the browser (server render and first paint). */
  ready: boolean;
  installed: boolean;
  platform: Platform;
  browser: Browser;
  /** The native install dialog can be opened right now (Android/desktop Chromium). */
  canPrompt: boolean;
  /**
   * Opens the native dialog when there is one. Resolves "accepted",
   * "dismissed", or "unavailable" when the steps have to be shown instead.
   */
  prompt: () => Promise<"accepted" | "dismissed" | "unavailable">;
}

/** Live install state for a component. */
export function useInstall(): InstallState {
  const [ready, setReady] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [platform, setPlatform] = useState<Platform>("desktop");
  const [browser, setBrowser] = useState<Browser>("other");
  const [canPrompt, setCanPrompt] = useState(false);

  useEffect(() => {
    setPlatform(detectPlatform());
    setBrowser(detectBrowser());
    setInstalled(isStandalone());
    setCanPrompt(Boolean(window.__pwaInstall));
    setReady(true);
    const onInstallable = () => setCanPrompt(Boolean(window.__pwaInstall));
    const onInstalled = () => {
      setCanPrompt(false);
      setInstalled(true);
    };
    window.addEventListener("pwa:installable", onInstallable);
    window.addEventListener("pwa:installed", onInstalled);
    return () => {
      window.removeEventListener("pwa:installable", onInstallable);
      window.removeEventListener("pwa:installed", onInstalled);
    };
  }, []);

  const prompt = useCallback(async () => {
    const event = window.__pwaInstall;
    if (!event) return "unavailable" as const;
    // One use per event: Chrome fires a fresh one later if this is dismissed.
    window.__pwaInstall = null;
    setCanPrompt(false);
    try {
      await event.prompt();
      const { outcome } = await event.userChoice;
      return outcome;
    } catch {
      return "unavailable" as const;
    }
  }, []);

  return { ready, installed, platform, browser, canPrompt, prompt };
}

/** Inline script for <head>: catches the install event before any island hydrates. */
export const EARLY_INSTALL_SCRIPT = `(function(){window.__pwaInstall=null;addEventListener("beforeinstallprompt",function(e){e.preventDefault();window.__pwaInstall=e;dispatchEvent(new Event("pwa:installable"))});addEventListener("appinstalled",function(){window.__pwaInstall=null;dispatchEvent(new Event("pwa:installed"))})})();`;

/**
 * The VAPID public key for web push, on the client.
 *
 * The Next.js app read `process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY`, inlined at
 * build time. Astro does not expose that name to the browser, so the signed-in
 * layout renders the key (read on the server, same variable) into a
 * `data-vapid-public-key` attribute, and the push components read it here.
 */

let key: string | null = null;

/**
 * Sets the key explicitly (e.g. from an island prop).
 *
 * @param value - The base64url public key.
 */
export function setVapidPublicKey(value: string): void {
  key = value;
}

/**
 * The key, or "" when push is not configured.
 *
 * @returns The base64url public key.
 */
export function getVapidPublicKey(): string {
  if (key !== null) return key;
  if (typeof document === "undefined") return "";
  return document.querySelector<HTMLElement>("[data-vapid-public-key]")?.dataset.vapidPublicKey ?? "";
}

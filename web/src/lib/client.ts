/**
 * Browser-side access to the Rust API, for islands.
 *
 * Every call carries the CSRF marker header and the session cookie (same
 * origin). The answer is returned whole, never thrown, so a component can show
 * the API's error code through `apiErrorMessage` exactly as the Next.js app did.
 */

/** What a call came back with. `data.error` holds the error code on failure. */
export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: Partial<T> & { error?: string };
}

async function send<T>(path: string, init: RequestInit): Promise<ApiResult<T>> {
  const headers = new Headers(init.headers);
  headers.set("x-requested-with", "hris");
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  const data = (await res.json().catch(() => ({}))) as ApiResult<T>["data"];
  return { ok: res.ok, status: res.status, data };
}

/**
 * Calls one of the module routes by path (GET without a body, POST with one),
 * for routes that are not operations (e.g. `/api/purchase-requests`).
 */
export function callApi<T>(path: string, body?: unknown): Promise<ApiResult<T>> {
  return send<T>(path, body === undefined
    ? { method: "GET" }
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

/** Runs a read operation (`/api/q/{op}`). */
export function readOp<T>(op: string, args: Record<string, unknown> = {}): Promise<ApiResult<T>> {
  return send<T>(`/api/q/${op}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
}

/** Runs an operation that changes data (`/api/x/{op}`). */
export function writeOp<T>(op: string, args: Record<string, unknown>): Promise<ApiResult<T>> {
  return send<T>(`/api/x/${op}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
}

/**
 * Uploads one file to a private bucket; the API picks the stored name,
 * `<folder>/<uuid>.<ext>` (folder: the given one, else the caller's employee id).
 */
export function uploadFile(
  bucket: string,
  file: Blob,
  contentType: string,
  folder?: string,
): Promise<ApiResult<{ path: string }>> {
  const query = folder ? `?folder=${encodeURIComponent(folder)}` : "";
  return send<{ path: string }>(`/api/files/${bucket}${query}`, {
    method: "POST",
    headers: { "content-type": contentType },
    body: file,
  });
}

/** Address that opens a stored file (signed on demand, for those allowed to read it). */
export function fileHref(bucket: string, path: string): string {
  return `/api/files/${bucket}/${path}`;
}

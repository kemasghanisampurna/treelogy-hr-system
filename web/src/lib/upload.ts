/**
 * Upload from the browser to a private bucket, through the API.
 *
 * Same contract as the Next.js app's helper: images are compressed to
 * near-lossless WebP first, everything else is sent as is, and errors are
 * thrown as codes for `apiErrorMessage` ("file_too_large", "upload_failed", …).
 * The API stores the file as the signed-in user, so the bucket's storage
 * policies apply unchanged; it also chooses the path (`<employee>/<uuid>.<ext>`).
 */
import { uploadFile } from "@/lib/client";
import { compressImageBlob } from "@/lib/image";

/** Same ceiling as the Next.js app and the API. */
const MAX_BYTES = 25 * 1024 * 1024;

export interface PreparedFile {
  /** Storage path of the uploaded file. */
  path: string | null;
  /** Kept for signature compatibility with the Next.js helper; always null here. */
  dataUrl: string | null;
}

/**
 * Uploads a picked file. `folder` is accepted for compatibility; the API
 * derives the folder from the signed-in user's employee record.
 */
export async function prepareFileForBucket(bucket: string, _folder: string, file: File): Promise<PreparedFile> {
  const blob: Blob = file.type.startsWith("image/") ? await compressImageBlob(file) : file;
  if (blob.size > MAX_BYTES) throw new Error("file_too_large");
  const contentType = blob.type || file.type || (/\.heic$/i.test(file.name) ? "image/heic" : "application/octet-stream");
  const res = await uploadFile(bucket, blob, contentType);
  if (res.status === 413) throw new Error("file_too_large");
  if (!res.ok || !res.data.path) throw new Error(res.data.error ?? "upload_failed");
  return { path: res.data.path, dataUrl: null };
}

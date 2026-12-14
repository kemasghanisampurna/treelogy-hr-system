/**
 * Reads the text layer of a PDF for the API's `/api/receipt-sales/extract`.
 *
 * The Rust API checks the caller, takes the file (body or the receipt-temp
 * bucket) and forwards only the bytes here, because the reading is the
 * Next.js route's own code: pdf.js's legacy build plus the shared
 * `lib/receipt` parsers, so both apps read a label the same way.
 *
 * Only for the API on this machine: nginx answers 404 for /internal/, and a
 * request that came through nginx (it adds X-Forwarded-For / X-Real-IP) is
 * refused here too. Nothing is stored; the file lives in memory for the
 * request.
 */
import type { APIRoute } from "astro";

import { AWB_RE } from "@/lib/receipt/label-core";
import { parseLabelFields, type ParsedRow } from "@/lib/receipt/local-extract";
import { hasUsableTextLayer, isPackingSlip, linesFromTextContent, shipToLines } from "@/lib/receipt/pdf-text";

export const prerender = false;

const MAX_BYTES = 30 * 1024 * 1024;
const MAX_PAGES = 300;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/* eslint-disable @typescript-eslint/no-explicit-any */
async function openPdf(data: Uint8Array): Promise<any> {
  // The legacy build is the one made to run outside a modern browser, Node included.
  const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // Point at the worker explicitly; left to guess, pdf.js looks inside the
  // bundle folder and fails ("Cannot find module .../pdf.worker.mjs").
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    try {
      const { createRequire } = await import("node:module");
      const req = createRequire(import.meta.url);
      pdfjs.GlobalWorkerOptions.workerSrc = req.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs");
    } catch {
      /* let pdf.js use its default */
    }
  }
  return pdfjs.getDocument({
    data,
    // No DOM: no font loading into a page, no eval.
    disableFontFace: true,
    isEvalSupported: false,
    useSystemFonts: false,
  }).promise;
}

export const POST: APIRoute = async ({ request, url }) => {
  if (request.headers.has("x-forwarded-for") || request.headers.has("x-real-ip")) {
    return new Response(null, { status: 404 });
  }
  const buf = await request.arrayBuffer().catch(() => null);
  if (!buf || buf.byteLength === 0) return json({ error: "invalid_input" }, 400);
  if (buf.byteLength > MAX_BYTES) return json({ error: "file_too_large" }, 413);

  const startPage = Number(url.searchParams.get("start") || "1") || 1;

  let pdf: any;
  try {
    pdf = await openPdf(new Uint8Array(buf));
  } catch (e) {
    // The reason goes back: a damaged file, a password-locked one and a
    // library that failed to load need very different follow-ups.
    const sebab = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    console.error("[receipt/extract] gagal membuka PDF:", sebab);
    return json({ error: "pdf_unreadable", detail: sebab.slice(0, 300) }, 422);
  }

  const total: number = Math.min(pdf.numPages, MAX_PAGES);
  const rows: ParsedRow[] = [];
  const awbs: (string | null)[] = [];
  let textPages = 0;

  try {
    for (let n = 1; n <= total; n++) {
      let lines: string[] = [];
      let slipLines: string[] | null = null;
      try {
        const page = await pdf.getPage(n);
        const tc = await page.getTextContent();
        lines = linesFromTextContent(tc);
        // As on the device: the SHIP TO column only, so the recipient is not
        // mixed up with the payer.
        if (isPackingSlip(lines)) slipLines = shipToLines(tc);
        page.cleanup();
      } catch {
        // One broken page never fails the file; it comes out empty and lands
        // in the list to check.
      }
      const isSlip = slipLines !== null;
      const usable = isSlip || hasUsableTextLayer(lines);
      if (usable) textPages++;
      const text = (slipLines ?? lines).join("\n");
      rows.push(parseLabelFields(text, startPage + n - 1, isSlip ? "packing_slip" : "label"));
      // A packing slip carries no tracking number: do not hunt for one.
      awbs.push(usable && !isSlip ? (text.match(AWB_RE)?.[0]?.toUpperCase() ?? null) : null);
    }
  } finally {
    try {
      await pdf.destroy?.();
    } catch {
      /* ignore */
    }
  }

  // No page with a text layer: the file is pictures, and reading it needs the
  // OCR that only runs on the person's device.
  if (textPages === 0) return json({ error: "needs_ocr" }, 422);

  return json({ pages: total, textPages, rows, awbs });
};

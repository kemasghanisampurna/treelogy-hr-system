// Salin aset vendor yang harus di-host sendiri ke /public.
//
// pdf.js menolak jalan kalau versi worker di /public berbeda dari versi
// pdfjs-dist di node_modules, dan zxing bawaannya menarik binary wasm dari CDN
// jsDelivr. Menyalinnya di setiap `npm install` membuat keduanya selalu sinkron
// dan bebas dari jaringan pihak ketiga.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Paths are relative to web/, wherever the script is started from (deploy.sh,
// npm scripts). Run before every build: Astro copies public/ into dist/client.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * pdf.js memakai `Promise.withResolvers`, yang baru ada di Safari/iOS 17.4.
 * Di iPhone yang belum diperbarui, pustakanya gagal pada baris pertama dan
 * seluruh pembacaan label ikut mati. Tambalannya disisipkan ke DEPAN berkas
 * worker saat menyalin: worker adalah konteks JavaScript tersendiri, jadi
 * tambalan di halaman utama tidak sampai ke sana.
 */
const WITH_RESOLVERS_POLYFILL = `if(typeof Promise.withResolvers!=="function"){Promise.withResolvers=function(){let a,b;const p=new Promise((res,rej)=>{a=res;b=rej});return{promise:p,resolve:a,reject:b}}};`;

/**
 * Safari tidak mendukung iterasi async atas ReadableStream, dan pdf.js
 * memakainya (`for await (const x of stream)`) di kedua sisi — halaman DAN
 * worker. Worker adalah konteks JavaScript tersendiri, jadi tambalan di halaman
 * tidak sampai ke sana dan harus ikut disisipkan di sini.
 */
const STREAM_ITERATOR_POLYFILL = `if(typeof ReadableStream!=="undefined"&&!ReadableStream.prototype[Symbol.asyncIterator]){var __it=function(){var r=this.getReader();return{next:function(){return r.read()},return:function(v){return r.cancel().then(function(){return{done:true,value:v}})},[Symbol.asyncIterator]:function(){return this}}};ReadableStream.prototype[Symbol.asyncIterator]=__it;ReadableStream.prototype.values=__it};`;

const POLYFILLS = WITH_RESOLVERS_POLYFILL + STREAM_ITERATOR_POLYFILL + "\n";

const ASSETS = [
  {
    // Worker dari build "legacy" agar sepadan dengan pustaka yang di-import
    // halaman (lihat browser-ocr.ts): versi worker dan versi pustaka WAJIB sama.
    from: "node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
    to: "public/pdf.worker.min.mjs",
    prepend: POLYFILLS,
  },
  {
    from: "node_modules/zxing-wasm/dist/reader/zxing_reader.wasm",
    to: "public/zxing_reader.wasm",
  },
];

for (const asset of ASSETS) {
  const from = join(ROOT, asset.from);
  const to = join(ROOT, asset.to);
  const { prepend } = asset;
  // Dependensi opsional/berbeda platform tidak boleh menggagalkan install.
  if (!existsSync(from)) {
    console.warn(`[copy-vendor-assets] lewati: ${from} tidak ada`);
    continue;
  }
  if (prepend) {
    writeFileSync(to, prepend + readFileSync(from, "utf8"));
    console.log(`[copy-vendor-assets] ${from} → ${to} (+ tambalan kompatibilitas)`);
  } else {
    copyFileSync(from, to);
    console.log(`[copy-vendor-assets] ${from} → ${to}`);
  }
}

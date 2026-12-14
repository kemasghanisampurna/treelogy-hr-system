/**
 * Step-by-step "install the app" instructions for Android and iPhone, shown
 * when the browser cannot open its own install dialog (always on iPhone; on
 * Android before Chrome offers it, after a dismissal, or in Firefox/Samsung).
 * See lib/pwa-install.ts for how each platform installs.
 */
import { useState } from "react";
import {
  BellRing,
  Check,
  Copy,
  Ellipsis,
  EllipsisVertical,
  ExternalLink,
  Menu,
  Share,
  SquarePlus,
  ToggleRight,
} from "lucide-react";
import { Sheet } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import type { Browser, Platform } from "@/lib/pwa-install";

type Tab = "android" | "ios";

/** An icon drawn inline in a sentence, as it looks on the phone. */
function Key({ children }: { children: React.ReactNode }) {
  return (
    <span className="mx-0.5 inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-md border border-line bg-panel px-1.5 align-middle text-[12px] font-semibold text-ink">
      {children}
    </span>
  );
}

function Steps({ items }: { items: React.ReactNode[] }) {
  return (
    <ol className="space-y-3">
      {items.map((item, i) => (
        <li key={i} className="flex gap-3">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-forest-600 text-xs font-bold text-cream">
            {i + 1}
          </span>
          <div className="pt-0.5 text-sm leading-relaxed text-ink">{item}</div>
        </li>
      ))}
    </ol>
  );
}

function Note({ children, tone = "info" }: { children: React.ReactNode; tone?: "info" | "warn" }) {
  return (
    <div
      className={cn(
        "mt-4 rounded-xl px-3.5 py-3 text-xs leading-relaxed",
        tone === "warn" ? "bg-clay-soft text-ink" : "bg-forest-50 text-forest-800",
      )}
    >
      {children}
    </div>
  );
}

/** For in-app browsers: copy the link, then open it in the real browser. */
function OpenInBrowser({ platform }: { platform: Platform }) {
  const [copied, setCopied] = useState(false);
  const url = `${window.location.origin}/pasang`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      /* clipboard refused: the link is shown below for long-press copy */
    }
  }
  const browserName = platform === "ios" ? "Safari" : "Chrome";
  return (
    <div className="rounded-2xl border border-clay/30 bg-clay-soft p-4">
      <p className="text-sm font-semibold text-ink">Buka dulu di {browserName}</p>
      <p className="mt-1 text-xs leading-relaxed text-muted">
        Halaman ini terbuka di dalam aplikasi lain (Instagram, Facebook, TikTok, dll.), yang tidak bisa memasang
        aplikasi. Ketuk menu <Key><Ellipsis className="h-3.5 w-3.5" /></Key> di aplikasi itu lalu pilih{" "}
        <span className="font-medium text-ink">Buka di {browserName}</span>, atau salin tautan ini dan tempel di{" "}
        {browserName}.
      </p>
      <button
        type="button"
        onClick={copy}
        className="mt-3 inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl bg-panel px-3 text-sm font-medium text-ink ring-1 ring-line transition-colors hover:bg-sand"
      >
        {copied ? <Check className="h-4 w-4 text-forest-600" /> : <Copy className="h-4 w-4" />}
        {copied ? "Tautan disalin" : "Salin tautan"}
      </button>
      <p className="mt-2 select-all break-all text-[11px] text-faint">{url}</p>
    </div>
  );
}

function AndroidSteps({ browser }: { browser: Browser }) {
  if (browser === "samsung") {
    return (
      <Steps
        items={[
          <>Ketuk menu <Key><Menu className="h-3.5 w-3.5" /></Key> di kanan bawah.</>,
          <>Pilih <b>Tambahkan halaman ke</b> lalu <b>Layar Utama</b> (atau <b>Instal aplikasi</b> kalau muncul).</>,
          <>Ketuk <b>Tambahkan</b>. Ikon Treelogy muncul di layar utama.</>,
        ]}
      />
    );
  }
  return (
    <Steps
      items={[
        <>
          Ketuk menu <Key><EllipsisVertical className="h-3.5 w-3.5" /></Key> di kanan atas{" "}
          {browser === "firefox" ? "Firefox" : browser === "edge" ? "Edge" : "Chrome"}.
        </>,
        <>
          Pilih <b>Instal aplikasi</b> <span className="text-muted">(Install app)</span>. Kalau tidak ada, pilih{" "}
          <b>Tambahkan ke layar utama</b> lalu <b>Instal</b>.
        </>,
        <>Ketuk <b>Instal</b>. Ikon Treelogy muncul di layar utama dan daftar aplikasi.</>,
        <>
          Buka dari ikon itu, masuk, lalu aktifkan notifikasi <Key><BellRing className="h-3.5 w-3.5" /></Key>.
        </>,
      ]}
    />
  );
}

function IosSteps({ browser }: { browser: Browser }) {
  const where =
    browser === "chrome" || browser === "edge" || browser === "firefox" ? (
      <>di kanan atas, di sebelah kolom alamat</>
    ) : (
      <>
        di bar bawah Safari. Di iOS 26 ia ada di dalam menu <Key><Ellipsis className="h-3.5 w-3.5" /></Key> di pojok
        kanan bawah
      </>
    );
  return (
    <Steps
      items={[
        <>
          Ketuk <Key><Share className="h-3.5 w-3.5" /> Bagikan</Key> {where}.
        </>,
        <>
          Gulir ke bawah, pilih <Key><SquarePlus className="h-3.5 w-3.5" /> Tambah ke Layar Utama</Key>{" "}
          <span className="text-muted">(Add to Home Screen)</span>. Kalau tidak terlihat, ketuk <b>Lihat Lainnya</b>.
        </>,
        <>
          Pastikan <Key><ToggleRight className="h-3.5 w-3.5 text-forest-600" /> Buka sebagai App Web</Key> menyala, lalu
          ketuk <b>Tambah</b> di kanan atas.
        </>,
        <>
          Tutup browser, buka <b>Treelogy</b> dari layar utama, masuk, lalu aktifkan notifikasi{" "}
          <Key><BellRing className="h-3.5 w-3.5" /></Key>.
        </>,
      ]}
    />
  );
}

/** The instructions themselves, for a sheet or a page. */
export function InstallSteps({ platform, browser }: { platform: Platform; browser: Browser }) {
  const [tab, setTab] = useState<Tab>(platform === "ios" ? "ios" : "android");
  const inApp = browser === "inapp" && platform !== "desktop";
  // The browser only applies to the tab of the phone in hand.
  const androidBrowser: Browser = platform === "android" ? browser : "chrome";
  const iosBrowser: Browser = platform === "ios" ? browser : "safari";

  return (
    <div>
      {inApp && (
        <div className="mb-5">
          <OpenInBrowser platform={platform} />
        </div>
      )}

      <div role="tablist" aria-label="Jenis HP" className="mb-5 grid grid-cols-2 gap-1 rounded-xl bg-sand/70 p-1">
        {(
          [
            ["android", "Android"],
            ["ios", "iPhone / iPad"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            className={cn(
              "h-9 cursor-pointer rounded-lg text-sm font-medium transition-colors",
              tab === key ? "bg-panel text-ink shadow-sm" : "text-muted hover:text-ink",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "android" ? <AndroidSteps browser={androidBrowser} /> : <IosSteps browser={iosBrowser} />}

      {tab === "ios" ? (
        <Note>
          Di iPhone, notifikasi (pengingat absen, persetujuan) <b>hanya</b> bisa diterima dari aplikasi yang dibuka lewat
          ikon di layar utama, bukan dari tab Safari.
        </Note>
      ) : (
        <Note>
          Tidak menemukan <b>Instal aplikasi</b>? Buka halaman ini di <b>Chrome</b>, ketuk-ketuk halamannya sebentar,
          lalu coba lagi: Chrome baru menawarkan pemasangan setelah halaman dipakai sebentar.
        </Note>
      )}

      {platform === "desktop" && (
        <p className="mt-4 flex items-start gap-2 text-xs text-muted">
          <ExternalLink className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Buka {typeof window !== "undefined" ? window.location.host : ""}/pasang di HP untuk memasangnya di sana.
        </p>
      )}
    </div>
  );
}

/** The instructions in a side sheet. */
export function InstallGuideSheet({
  open,
  onClose,
  platform,
  browser,
}: {
  open: boolean;
  onClose: () => void;
  platform: Platform;
  browser: Browser;
}) {
  return (
    <Sheet open={open} onClose={onClose} title="Pasang aplikasi" description="Treelogy Workspace di layar utama HP">
      <InstallSteps platform={platform} browser={browser} />
    </Sheet>
  );
}

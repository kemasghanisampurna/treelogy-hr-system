import { useEffect, useState } from "react";
import { useRouter } from "@/lib/router";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock,
  Fingerprint,
  Loader2,
  LogIn,
  LogOut,
  MapPin,
  PartyPopper,
  PiggyBank,
  Timer,
} from "lucide-react";
import { createPortal } from "react-dom";
import { ClockStamp } from "@/components/attendance/clock-stamp";
import { postClock, isFinalClockResponse } from "@/lib/clock-post";
import { allClocks, enqueueClock, removeClock } from "@/lib/clock-queue";
import type { AttendanceRecord, TeamGeofence } from "@/lib/types";
import { distanceMeters, formatDistance } from "@/lib/geo";
import { Button } from "@/components/ui/button";
import { Field, Textarea } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { useLocale } from "@/components/layout/locale-context";
import type { Locale } from "@/lib/i18n";
import { CameraCapture } from "./camera-capture";

/** YYYY-MM-DD menurut WITA — dipakai membandingkan tanggal ketukan antrean
 *  dengan "hari ini", supaya sisa antrean kemarin tidak ikut terhitung. */
function witaDateOf(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Makassar", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
}

type Phase = "out" | "in" | "done";
type Flow = "idle" | "locating" | "camera" | "submitting";

const STR: Record<
  Locale,
  {
    loading: string;
    gpsInaccurate: (accuracy: number) => string;
    gpsLowAccuracy: (accuracy: number) => string;
    locationRequiredLong: string;
    gpsSearching: string;
    outOfRange: (distance: string, max: number) => string;
    locationRequired: string;
    photoRequired: string;
    recordFailed: string;
    pendingSent: (dir: "in" | "out") => string;
    clockInOk: string;
    alreadyIn: (hhmm: string) => string;
    clockOutOk: string;
    timeAdjusted: string;
    connectionProblem: string;
    clockQueued: string;
    status: string;
    working: string;
    notClockedIn: string;
    doneToday: string;
    clockedInAt: string;
    clockedOutAt: string;
    doneNote: string;
    workDuration: string;
    hm: (h: number, m: number) => string;
    geoChip: (distance: string, label: string, accuracy: number) => string;
    locationRule: (radius: number) => string;
    photoRule: string;
    checkingLocation: string;
    processing: string;
    clockOut: string;
    clockInNow: string;
    verifyNote: string;
    cameraTitle: (dir: "in" | "out") => string;
    oorTitle: string;
    oorBodyStart: string;
    oorBodyMid: (location: string, max: number) => string;
    oorBodyNeeds: string;
    oorHrConfirm: string;
    oorBodyEnd: string;
    oorNoteLabel: string;
    oorNotePlaceholder: string;
    cancel: string;
    sendToHr: string;
    offDayTitle: string;
    holidayTitle: (name: string) => string;
    offDayBody: string;
    offDaySwapTitle: string;
    offDaySwapDesc: string;
    offDayOtTitle: string;
    offDayOtDesc: string;
    offDayNoteLabel: string;
    offDayNotePlaceholder: string;
    swapSent: string;
    overtimeSent: string;
    offDayPending: string;
    awaitingHr: string;
    queuedNotice: string;
    queuedStatus: string;
  }
> = {
  id: {
    loading: "Memuat…",
    gpsInaccurate: (accuracy) =>
      `Sinyal GPS kurang akurat (±${accuracy} m). Pindah ke area terbuka lalu coba lagi.`,
    gpsLowAccuracy: (accuracy) =>
      `Lokasi kurang presisi (±${accuracy} m) — biasanya karena Wi-Fi/laptop. Aktifkan "Lokasi Tepat" & gunakan GPS HP, lalu coba lagi.`,
    locationRequiredLong: "Akses lokasi diblokir. Izinkan lokasi untuk aplikasi ini di pengaturan browser/HP.",
    gpsSearching: "Belum dapat sinyal GPS. Pastikan lokasi HP aktif, lalu coba lagi.",
    outOfRange: (distance, max) => `Di luar jangkauan (${distance} / maks ${max} m).`,
    locationRequired: "Lokasi wajib aktif.",
    photoRequired: "Foto wajah wajib diambil.",
    recordFailed: "Gagal merekam absensi. Coba lagi.",
    pendingSent: (dir) => `Pengajuan clock-${dir} di luar area terkirim — menunggu konfirmasi HR ✓`,
    clockInOk: "Clock-in berhasil terekam ✓",
    alreadyIn: (hhmm) => `Anda sudah clock-in hari ini pukul ${hhmm} — jam masuk tidak diubah.`,
    clockOutOk: "Clock-out berhasil terekam ✓",
    timeAdjusted: "Tercatat memakai jam server — ketukan Anda terlalu lama tertunda untuk dipakai jamnya. Minta HR mengoreksi bila perlu.",
    connectionProblem: "Koneksi bermasalah. Coba lagi.",
    clockQueued: "Sinyal lemah — absen disimpan & terkirim otomatis saat online.",
    status: "Status",
    working: "Sedang Bekerja",
    notClockedIn: "Belum Clock-In",
    doneToday: "Selesai Bekerja",
    clockedInAt: "Masuk pukul",
    clockedOutAt: "Pulang pukul",
    doneNote: "Absensi hari ini selesai. Sampai jumpa besok! 🌿",
    workDuration: "Durasi kerja",
    hm: (h, m) => `${h}j ${m}m`,
    geoChip: (distance, label, accuracy) => `${distance} dari ${label} · ±${accuracy} m`,
    locationRule: (radius) => `Wajib lokasi (≤ ${radius} m)`,
    photoRule: "Wajib foto wajah",
    checkingLocation: "Memeriksa lokasi…",
    processing: "Memproses…",
    clockOut: "Clock Out",
    clockInNow: "Clock In Sekarang",
    verifyNote: "Absensi memverifikasi lokasi & foto wajah Anda.",
    cameraTitle: (dir) => `Verifikasi Wajah · Clock ${dir === "in" ? "In" : "Out"}`,
    oorTitle: "Anda di luar area kantor",
    oorBodyStart: "Posisi Anda",
    oorBodyMid: (location, max) => ` dari ${location} (maksimal ${max} m). Clock-`,
    oorBodyNeeds: " perlu ",
    oorHrConfirm: "konfirmasi HR",
    oorBodyEnd: " terlebih dahulu — absensi tercatat setelah disetujui.",
    oorNoteLabel: "Catatan untuk HR (opsional)",
    oorNotePlaceholder: "cth. Kunjungan ke supplier / tugas luar kantor…",
    cancel: "Batal",
    sendToHr: "Kirim ke HR",
    offDayTitle: "Hari ini jadwal libur Anda 🎉",
    holidayTitle: (name) => `Hari ini libur: ${name} 🎉`,
    offDayBody: "Anda tetap masuk di hari libur. Mau dihitung sebagai apa?",
    offDaySwapTitle: "Tukar hari libur",
    offDaySwapDesc: "Disimpan jadi tabungan libur — bisa dicairkan jadi libur lain (perlu konfirmasi HR).",
    offDayOtTitle: "Hitung sebagai lembur",
    offDayOtDesc: "Seluruh jam kerja hari ini dicatat sebagai lembur (dibuat saat Anda clock-out).",
    offDayNoteLabel: "Catatan (opsional)",
    offDayNotePlaceholder: "cth. lembur kejar deadline ekspor",
    swapSent: "Tercatat — diajukan jadi tabungan libur ✓",
    overtimeSent: "Tercatat sebagai lembur — selesaikan dengan clock-out ✓",
    offDayPending: "Kerja di hari libur diajukan — menunggu konfirmasi HR ✓",
    awaitingHr: "Menunggu konfirmasi HR",
    queuedNotice: "Ketukanmu tadi belum terkirim — masih tersimpan di HP dan akan dikirim sendiri begitu jaringan pulih. Jangan diketuk lagi supaya tidak dobel.",
    queuedStatus: "Menunggu terkirim",
  },
  en: {
    loading: "Loading…",
    gpsInaccurate: (accuracy) =>
      `GPS signal is inaccurate (±${accuracy} m). Move to an open area and try again.`,
    gpsLowAccuracy: (accuracy) =>
      `Location is imprecise (±${accuracy} m) — usually Wi-Fi/desktop. Turn on "Precise Location" & use your phone's GPS, then try again.`,
    locationRequiredLong: "Location access is blocked. Allow location for this app in your browser/phone settings.",
    gpsSearching: "Couldn't get a GPS signal yet. Make sure location is on, then try again.",
    outOfRange: (distance, max) => `Out of range (${distance} / max ${max} m).`,
    locationRequired: "Location must be enabled.",
    photoRequired: "A face photo is required.",
    recordFailed: "Failed to record attendance. Try again.",
    pendingSent: (dir) => `Out-of-area clock-${dir} request sent — awaiting HR confirmation ✓`,
    clockInOk: "Clock-in recorded ✓",
    alreadyIn: (hhmm) => `You already clocked in today at ${hhmm} — your clock-in time is unchanged.`,
    clockOutOk: "Clock-out recorded ✓",
    timeAdjusted: "Recorded with the server clock — your tap was queued too long to use its original time. Ask HR to correct it if needed.",
    connectionProblem: "Connection problem. Try again.",
    clockQueued: "Weak signal — attendance saved & sent automatically once online.",
    status: "Status",
    working: "Currently Working",
    notClockedIn: "Not Clocked In",
    doneToday: "Done for Today",
    clockedInAt: "Clocked in at",
    clockedOutAt: "Clocked out at",
    doneNote: "You're done for today. See you tomorrow! 🌿",
    workDuration: "Work duration",
    hm: (h, m) => `${h}h ${m}m`,
    geoChip: (distance, label, accuracy) => `${distance} from ${label} · ±${accuracy} m`,
    locationRule: (radius) => `Location required (≤ ${radius} m)`,
    photoRule: "Face photo required",
    checkingLocation: "Checking location…",
    processing: "Processing…",
    clockOut: "Clock Out",
    clockInNow: "Clock In Now",
    verifyNote: "Attendance verifies your location & face photo.",
    cameraTitle: (dir) => `Face Verification · Clock ${dir === "in" ? "In" : "Out"}`,
    oorTitle: "You are outside the office area",
    oorBodyStart: "You are",
    oorBodyMid: (location, max) => ` from ${location} (max ${max} m). Clock-`,
    oorBodyNeeds: " needs ",
    oorHrConfirm: "HR confirmation",
    oorBodyEnd: " first — attendance is recorded once approved.",
    oorNoteLabel: "Note for HR (optional)",
    oorNotePlaceholder: "e.g. Supplier visit / off-site assignment…",
    cancel: "Cancel",
    sendToHr: "Send to HR",
    offDayTitle: "Today is your day off 🎉",
    holidayTitle: (name) => `Today is a holiday: ${name} 🎉`,
    offDayBody: "You're clocking in on a day off. How should it count?",
    offDaySwapTitle: "Swap a day off",
    offDaySwapDesc: "Saved as leave savings — withdraw it for another day off later (needs HR confirmation).",
    offDayOtTitle: "Count as overtime",
    offDayOtDesc: "Your whole day's work is recorded as overtime (created when you clock out).",
    offDayNoteLabel: "Note (optional)",
    offDayNotePlaceholder: "e.g. overtime to hit the export deadline",
    swapSent: "Recorded — submitted as leave savings ✓",
    overtimeSent: "Recorded as overtime — finish by clocking out ✓",
    offDayPending: "Holiday work submitted — awaiting HR confirmation ✓",
    awaitingHr: "Awaiting HR confirmation",
    queuedNotice: "Your earlier tap hasn\u2019t been sent yet — it\u2019s saved on this phone and will go out once the network recovers. Don\u2019t tap again, or it will double up.",
    queuedStatus: "Waiting to send",
  },
};

/**
 * Get the most accurate GPS fix we can within a short window. The first fix a
 * device returns is often coarse (Wi-Fi/cell based) before the GPS chip locks
 * on, so we watch for a few seconds, keep the reading with the smallest accuracy
 * radius, and stop early once it's good enough (≤ targetAccuracy metres).
 */
function getBestPosition(targetAccuracy = 30, maxWait = 18000): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!("geolocation" in navigator)) {
      reject(new Error("no_geo"));
      return;
    }
    let best: GeolocationPosition | null = null;
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      navigator.geolocation.clearWatch(id);
      if (best) resolve(best);
      else reject(err ?? new Error("no_fix"));
    };
    const timer = setTimeout(() => finish(), maxWait);
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        if (!best || pos.coords.accuracy < best.coords.accuracy) best = pos;
        if (pos.coords.accuracy <= targetAccuracy) finish(); // good enough — stop converging
      },
      (err) => {
        // Only a real permission denial is terminal. Transient "position
        // unavailable"/"timeout" errors are normal while the GPS chip cold-locks
        // — ignore them and let the timer keep waiting for a fix (no reload needed).
        if (err.code === err.PERMISSION_DENIED) finish(new Error("denied"));
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: maxWait },
    );
  });
}

/** Nomor hari (0=Min..6=Sab) sekarang menurut WITA. */
function witaDowNow(): number {
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Makassar", weekday: "short" }).format(new Date());
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd);
}

export function ClockWidget({
  geofence,
  requireLocation,
  requirePhoto,
  shiftLabel = "Office Reguler · 08:00–17:00",
  workDays = [1, 2, 3, 4, 5],
  holidayToday = false,
  holidayName = null,
  todayRecord = null,
  todayPending = null,
}: {
  geofence: TeamGeofence;
  requireLocation: boolean;
  requirePhoto: boolean;
  shiftLabel?: string;
  /** Hari kerja karyawan (0=Min..6=Sab); clock-in di luar ini → modal pilihan. */
  workDays?: number[];
  /** Hari ini libur nasional/keagamaan yang berlaku untuk karyawan ini →
   *  walau terjadwal kerja, clock-in tetap memunculkan pilihan tukar/lembur. */
  holidayToday?: boolean;
  holidayName?: string | null;
  /** Today's attendance record (WITA) so the widget survives a page refresh. */
  todayRecord?: Pick<AttendanceRecord, "clockIn" | "clockOut"> | null;
  /** Clock-in hari ini yang MENUNGGU konfirmasi HR (off-day / luar area) —
   *  belum ada baris attendance, tapi alur in→out harus tetap berjalan. */
  todayPending?: { clockIn: string | null; clockOut: string | null; kind: "off_day" | "out_of_area" } | null;
}) {
  const locale = useLocale();
  const t = STR[locale];
  // Libur = bukan hari kerja menurut jadwal, ATAU hari libur kalender yang cocok.
  const offDayToday = holidayToday || !workDays.includes(witaDowNow());
  const [now, setNow] = useState<Date | null>(null);
  // Drives the one-shot clock-in/out feedback animation (null = idle).
  // dir: "in"|"out"; flag: late (in) / overtime (out); minutes: the count.
  const [stamp, setStamp] = useState<{ dir: "in" | "out"; flag: boolean; minutes: number } | null>(null);
  const router = useRouter();

  useEffect(() => {
    let batal = false;
    const periksaAntrean = async () => {
      try {
        const items = await allClocks();
        if (batal) return;
        // Hanya ketukan hari ini yang relevan; yang lebih tua sudah dibuang
        // penguras antrean.
        const hariIni = witaDateOf(new Date());
        const relevan = items
          .filter((it) => witaDateOf(new Date(it.at)) === hariIni)
          .sort((a, b) => b.at - a.at)[0];
        setQueuedDir(relevan ? relevan.dir : null);
      } catch {
        setQueuedDir(null);
      }
    };
    void periksaAntrean();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void periksaAntrean();
      // Kembali ke aplikasi → ambil ulang state clock dari server; halaman yang
      // dipulihkan dari memori bisa membawa state yang sudah basi.
      router.refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      batal = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [todayRecord?.clockIn, todayRecord?.clockOut]);
  // Seed from today's server state so a refresh keeps the flow: clocked in (no
  // out yet) → "in"; clocked in AND out → "done"; nothing yet → "out". A clock
  // still PENDING HR (off-day / luar area) has no attendance row yet, so fall
  // back to the pending approval — otherwise the button wrongly reverts to
  // "Clock In" and the worker can't clock out.
  const seedIn = todayRecord?.clockIn ?? todayPending?.clockIn ?? null;
  const seedOut = todayRecord?.clockOut ?? todayPending?.clockOut ?? null;
  const initialPhase: Phase = seedIn ? (seedOut ? "done" : "in") : "out";
  const [phase, setPhase] = useState<Phase>(initialPhase);
  // True selama state hari ini masih bersandar pada pengajuan pending (belum
  // tertulis di attendance) → satu indikator "menunggu HR" yang menetap.
  const [pendingHr, setPendingHr] = useState<boolean>(!todayRecord?.clockIn && !!todayPending?.clockIn);
  const [clockInAt, setClockInAt] = useState<Date | null>(seedIn ? new Date(seedIn) : null);
  const [clockOutAt, setClockOutAt] = useState<Date | null>(seedOut ? new Date(seedOut) : null);
  // useState hanya memakai nilai awal. Saat data server berubah (router.refresh,
  // kembali ke aplikasi), state lokal harus ikut — kalau tidak, tombol bisa
  // tertinggal di fase lama.
  useEffect(() => {
    setPhase(seedIn ? (seedOut ? "done" : "in") : "out");
    setClockInAt(seedIn ? new Date(seedIn) : null);
    setClockOutAt(seedOut ? new Date(seedOut) : null);
    setPendingHr(!todayRecord?.clockIn && !!todayPending?.clockIn);
  }, [seedIn, seedOut, todayRecord?.clockIn, todayPending?.clockIn]);
  const [flow, setFlow] = useState<Flow>("idle");
  /**
   * Ketukan hari ini yang MASIH tersangkut di antrean offline.
   *
   * Ini yang dulu tidak pernah dilihat widget. Statusnya hanya dibaca dari
   * server, padahal ketukan yang gagal terkirim tersimpan di IndexedDB dan
   * belum tercermin di mana pun. Akibatnya saat aplikasi dibuka lagi, tombolnya
   * kembali berbunyi "Clock In" — dan orangnya menekan lagi, karena dari layar
   * memang terlihat seolah ketukan paginya tidak pernah terjadi.
   */
  const [queuedDir, setQueuedDir] = useState<"in" | "out" | null>(null);
  const [notice, setNotice] = useState<{ tone: "error" | "ok" | "warn"; text: string; retry?: () => void } | null>(null);
  const [geo, setGeo] = useState<{ lat: number; lng: number; distance: number; accuracy: number } | null>(null);
  // Alur "di luar area": modal danger → catatan opsional → kirim sebagai
  // pengajuan konfirmasi HR (absensi tidak langsung tercatat).
  const [oorPrompt, setOorPrompt] = useState<{ distance: number } | null>(null);
  const [oorNote, setOorNote] = useState("");
  const [oorMode, setOorMode] = useState(false);
  // Alur "hari libur": clock-in sukses verifikasi → modal pilih tukar libur / lembur.
  const [oodPending, setOodPending] = useState<{
    coords: { lat: number; lng: number; distance: number; accuracy: number } | null;
    photo: string | null;
  } | null>(null);
  const pendingDir = phase === "out" ? "in" : "out";

  useEffect(() => {
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const intlLocale = locale === "en" ? "en-GB" : "id-ID";
  // Pin the clock to WITA so it's correct on any device timezone (label says WITA).
  const time = now
    ? now.toLocaleTimeString(intlLocale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: "Asia/Makassar" })
    : "--:--:--";
  const dateStr = now
    ? now.toLocaleDateString(intlLocale, { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Makassar" })
    : "";

  async function start() {
    setNotice(null);
    let coords: { lat: number; lng: number; distance: number; accuracy: number } | null = null;

    if (requireLocation) {
      setFlow("locating");
      try {
        const pos = await getBestPosition();
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const accuracy = pos.coords.accuracy;
        const distance = distanceMeters(lat, lng, geofence.lat, geofence.lng);
        coords = { lat, lng, distance, accuracy };
        setGeo(coords);
        // A coarse fix (large uncertainty radius) can't be trusted for a geofence
        // check — Safari on a laptop, or iOS with "Precise Location" off, reports a
        // Wi-Fi/IP position that may be off by hundreds of metres to kilometres.
        // Guide the user instead of falsely flagging them "X km out of range".
        const accuracyLimit = Math.max(150, geofence.radiusM);
        if (accuracy > accuracyLimit) {
          setFlow("idle");
          setNotice({ tone: "error", text: t.gpsLowAccuracy(Math.round(accuracy)) });
          return;
        }
        if (distance > geofence.radiusM) {
          // If the gap is within the GPS uncertainty, it's likely a weak signal
          // rather than truly being away — ask to retry instead of hard-rejecting.
          const couldBeInside = distance - accuracy <= geofence.radiusM;
          setFlow("idle");
          if (couldBeInside) {
            setNotice({
              tone: "error",
              text: t.gpsInaccurate(Math.round(accuracy)),
            });
            return;
          }
          // Benar-benar di luar area → tawarkan jalur konfirmasi HR.
          setOorNote("");
          setOorPrompt({ distance });
          return;
        }
      } catch (err) {
        setFlow("idle");
        // Permission actually denied → tell them to allow it. Otherwise the GPS
        // just hasn't locked yet → encourage a retry (no reload needed).
        const denied = err instanceof Error && err.message === "denied";
        setNotice({ tone: "error", text: denied ? t.locationRequiredLong : t.gpsSearching });
        return;
      }
    }

    if (requirePhoto) {
      setFlow("camera");
    } else {
      await submit(coords, null);
    }
  }

  async function onCapture(dataUrl: string) {
    setFlow("submitting");
    await submit(geo, dataUrl, oorMode);
  }

  // Karyawan setuju mengajukan konfirmasi HR dari modal "di luar area".
  function confirmOutOfRange() {
    setOorPrompt(null);
    setOorMode(true);
    setNotice(null);
    if (requirePhoto) setFlow("camera");
    else submit(geo, null, true);
  }

  // Karyawan memilih perlakuan clock-in di hari libur (+ catatan opsional).
  function chooseOffDay(choice: "swap" | "overtime", note: string) {
    const p = oodPending;
    setOodPending(null);
    if (!p) return;
    submit(p.coords, p.photo, false, choice, note);
  }

  async function submit(
    coords: { lat: number; lng: number; distance: number; accuracy: number } | null,
    photo: string | null,
    asOutOfRange = false,
    offDayChoice?: "swap" | "overtime",
    offDayNote?: string,
  ) {
    // Clock-in di hari libur (dalam area) → minta pilihan dulu sebelum kirim.
    if (pendingDir === "in" && offDayToday && !asOutOfRange && !offDayChoice) {
      setFlow("idle");
      setOodPending({ coords, photo });
      return;
    }
    setFlow("submitting");
    // Real tap moment — the server records this (validated), so an offline
    // queued clock keeps its true time instead of the sync time.
    const clientTime = new Date().toISOString();
    const payload = {
      direction: pendingDir,
      lat: coords?.lat,
      lng: coords?.lng,
      photo,
      confirmOutOfRange: asOutOfRange || undefined,
      note: asOutOfRange ? oorNote.trim() || undefined : offDayNote?.trim() || undefined,
      offDayChoice,
      clientTime,
    };
    // Simpan ke antrean SEBELUM mengirim — dan benar-benar TUNGGU simpanannya.
    //
    // Dulu barisnya `void enqueueClock(...)`: komentarnya menjanjikan "persist
    // before sending", tapi tanpa await penulisan IndexedDB belum tentu selesai
    // saat permintaan jaringan dimulai. Kalau aplikasinya ditutup paksa selagi
    // server menggantung — persis yang terjadi 27 Agu — ketukannya tidak
    // tersimpan di mana pun dan hilang tanpa jejak. Menunggunya beberapa
    // milidetik jauh lebih murah daripada kehilangan absensi orang.
    const qid = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}`;
    await enqueueClock({ id: qid, dir: pendingDir, payload, at: Date.now() });
    setQueuedDir(pendingDir);
    try {
      const res = await postClock(payload);
      // Salinan antrean dibuang HANYA pada jawaban final; untuk galat sesaat
      // (401/408/429/5xx) dibiarkan supaya ClockSync mencobanya lagi.
      //
      // Ditunggu juga: penghapusan yang gagal berarti ClockSync kelak memutar
      // ulang clock-in yang sudah tercatat, dan jalur clock-in mengosongkan
      // clock_out — jam pulang orang bisa lenyap karenanya.
      if (isFinalClockResponse(res.status)) {
        await removeClock(qid);
        setQueuedDir(null);
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.error === "out_of_range") {
          setNotice({ tone: "error", text: t.outOfRange(formatDistance(data.distance), data.maxRadius) });
        } else if (data.error === "location_required") {
          setNotice({ tone: "error", text: t.locationRequired });
        } else if (data.error === "photo_required") {
          setNotice({ tone: "error", text: t.photoRequired });
        } else {
          setNotice({ tone: "error", text: t.recordFailed });
        }
        setFlow("idle");
        setOorMode(false);
        return;
      }
      // Pengajuan MENUNGGU konfirmasi HR (luar area / kerja hari libur).
      // Alurnya tetap linier in→out seperti clock biasa — cuma ditandai
      // "menunggu HR" yang menetap — supaya karyawan bisa clock-out (durasi
      // lembur off-day terhitung) dan state tak hilang saat refresh.
      if (data.pending) {
        setOorMode(false);
        setOorNote("");
        setPendingHr(true);
        if (pendingDir === "in") {
          setClockInAt(new Date());
          setPhase("in");
        } else {
          setClockOutAt(new Date());
          setPhase("done");
        }
        setNotice({ tone: "ok", text: data.offDay ? t.offDayPending : t.pendingSent(pendingDir) });
        router.refresh();
        return;
      }
      // Sudah clock-in sebelumnya → server TIDAK mencatat ulang; ikuti state
      // tersimpannya supaya tombol langsung menjadi "Clock Out".
      if (pendingDir === "in" && data.duplicate && data.clockIn) {
        const masuk = new Date(data.clockIn);
        setClockInAt(masuk);
        if (data.clockOut) {
          setClockOutAt(new Date(data.clockOut));
          setPhase("done");
        } else {
          setPhase("in");
        }
        setNotice({
          tone: "ok",
          text: t.alreadyIn(
            masuk.toLocaleTimeString(intlLocale, { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Makassar" }),
          ),
        });
        router.refresh();
        return;
      }
      if (pendingDir === "in") {
        setClockInAt(new Date());
        setPhase("in");
        // Jam yang diganti server TIDAK boleh lewat diam-diam: karyawan harus
        // tahu absensinya tercatat pada jam lain agar bisa minta koreksi.
        setNotice(
          data.timeAdjusted
            ? { tone: "warn", text: t.timeAdjusted }
            : {
                tone: "ok",
                text: offDayChoice === "swap" ? t.swapSent : offDayChoice === "overtime" ? t.overtimeSent : t.clockInOk,
              },
        );
        // Celebrate a normal clock-in (not the swap/overtime off-day flows) with a
        // color-psychology feedback stamp: green on-time vs gentle amber if late.
        if (data.recorded && typeof data.lateMinutes === "number") {
          setStamp({ dir: "in", flag: data.lateMinutes > 0, minutes: data.lateMinutes });
        }
      } else {
        setClockOutAt(new Date());
        setPhase("done");
        setNotice(data.timeAdjusted ? { tone: "warn", text: t.timeAdjusted } : { tone: "ok", text: t.clockOutOk });
        // Clock-out stamp: content green "good work" vs proud amber if overtime.
        if (data.recorded && typeof data.overtimeMinutes === "number") {
          setStamp({ dir: "out", flag: data.overtimeMinutes > 0, minutes: data.overtimeMinutes });
        }
      }
      // Sinkronkan ulang data server di latar belakang (riwayat absensi, dashboard)
      // tanpa memblokir UI — cache router diinvalidasi lalu di-prefetch ulang.
      router.refresh();
    } catch {
      // Fully offline — the clock is safely queued (persisted above); ClockSync
      // re-sends it on reconnect/reopen. Reflect the action optimistically for a
      // normal in-area clock so the worker sees it registered.
      const normalClock = !asOutOfRange && !offDayChoice && !offDayToday;
      if (normalClock) {
        if (pendingDir === "in") {
          setClockInAt(new Date(clientTime));
          setPhase("in");
        } else {
          setClockOutAt(new Date(clientTime));
          setPhase("done");
        }
      }
      setNotice({
        tone: "ok",
        text: t.clockQueued,
        retry: () => submit(coords, photo, asOutOfRange, offDayChoice, offDayNote),
      });
    } finally {
      setFlow("idle");
    }
  }

  const worked =
    clockInAt && now && phase === "in"
      ? Math.max(0, Math.floor((now.getTime() - clockInAt.getTime()) / 60000))
      : 0;
  const busy = flow === "locating" || flow === "submitting";

  return (
    <>
      <div className="card overflow-hidden">
        <div className="relative bg-bark px-5 py-6 text-cream">
          <div className="absolute -right-8 -top-8 h-32 w-32 rounded-full bg-forest-700/40 blur-2xl" />
          <div className="relative">
            <div className="flex items-center gap-2 text-forest-100/70">
              <Clock className="h-4 w-4" />
              <span className="text-sm">{dateStr || t.loading}</span>
            </div>
            <p className="mt-2 font-display text-5xl font-bold tabular-nums tracking-tight">{time}</p>
            <p className="mt-1 text-sm text-forest-100/70">WITA</p>
            <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-forest-100/80">
              <span className="flex items-center gap-1.5">
                <Fingerprint className="h-4 w-4 text-lime" /> {shiftLabel}
              </span>
              <span className="flex items-center gap-1.5">
                <MapPin className="h-4 w-4 text-lime" /> {geofence.label}
              </span>
            </div>
          </div>
        </div>

        <div className="p-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <p className="text-sm text-muted">{t.status}</p>
              <p className={cn("font-display text-lg font-semibold",
                queuedDir && phase === "out" ? "text-[#8a6512]" : phase === "out" ? "text-faint" : "text-forest-600")}>
                {queuedDir && phase === "out"
                  ? t.queuedStatus
                  : phase === "in" ? t.working : phase === "done" ? t.doneToday : t.notClockedIn}
              </p>
            </div>
            {(phase === "in" || phase === "done") && clockInAt && (
              <div className="text-right">
                <p className="text-sm text-muted">{phase === "done" ? t.clockedOutAt : t.clockedInAt}</p>
                <p className="font-display text-lg font-semibold text-ink">
                  {(phase === "done" && clockOutAt ? clockOutAt : clockInAt).toLocaleTimeString(intlLocale, { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Makassar" })}
                </p>
              </div>
            )}
          </div>

          {/* Ketukan yang masih tersangkut di HP. Ditampilkan SEBELUM tombol,
              karena inilah yang dulu membuat orang menekan clock-in dua kali:
              layarnya bilang "Belum Clock-In" padahal ketukannya ada, hanya
              belum terkirim. */}
          {queuedDir && (
            <div className="mb-4 flex items-start gap-2 rounded-xl bg-gold-soft px-4 py-2.5 text-sm font-medium text-[#8a6512]">
              <Clock className="mt-0.5 h-4 w-4 shrink-0" /> <span>{t.queuedNotice}</span>
            </div>
          )}

          {/* Satu indikator menetap: clock hari ini masih menunggu acc HR. */}
          {pendingHr && phase !== "out" && (
            <div className="mb-4 flex items-center gap-2 rounded-xl bg-gold-soft px-4 py-2.5 text-sm font-medium text-[#8a6512]">
              <Clock className="h-4 w-4 shrink-0" /> {t.awaitingHr}
            </div>
          )}

          {phase === "in" && (
            <div className="mb-4 rounded-xl bg-[#e9f0d8] px-4 py-2.5 text-sm text-forest-700">
              {t.workDuration}: <span className="font-semibold">{t.hm(Math.floor(worked / 60), worked % 60)}</span>
            </div>
          )}

          {/* Requirements row */}
          <div className="mb-3 flex flex-wrap gap-2 text-xs">
            {requireLocation && (
              <span className={cn("inline-flex items-center gap-1 rounded-full px-2.5 py-1", geo ? "bg-[#e9f0d8] text-forest-700" : "bg-sand text-muted")}>
                <MapPin className="h-3 w-3" />
                {geo
                  ? t.geoChip(formatDistance(geo.distance), geofence.label, Math.round(geo.accuracy))
                  : t.locationRule(geofence.radiusM)}
              </span>
            )}
            {requirePhoto && (
              <span className="inline-flex items-center gap-1 rounded-full bg-sand px-2.5 py-1 text-muted">
                <Fingerprint className="h-3 w-3" /> {t.photoRule}
              </span>
            )}
          </div>

          {notice && (
            <div
              className={cn(
                "mb-3 flex items-start gap-2 rounded-xl px-3 py-2.5 text-sm",
                notice.tone === "error"
                  ? "bg-clay-soft text-[#8c3c1f]"
                  : notice.tone === "warn"
                    ? "bg-gold-soft text-[#8a6512]"
                    : "bg-[#e9f0d8] text-forest-700",
              )}
            >
              {notice.tone === "ok" ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              ) : (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              )}
              <span className="flex-1">{notice.text}</span>
              {notice.retry && (
                <button
                  type="button"
                  onClick={notice.retry}
                  disabled={busy}
                  className="shrink-0 rounded-lg bg-[#8c3c1f] px-2.5 py-1 text-xs font-semibold text-cream active:scale-95 disabled:opacity-60"
                >
                  {locale === "en" ? "Try again" : "Coba lagi"}
                </button>
              )}
            </div>
          )}

          {phase === "done" ? (
            <div className="flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-[#e9f0d8] text-base font-semibold text-forest-700">
              <CheckCircle2 className="h-5 w-5" /> {t.doneToday}
            </div>
          ) : (
            <Button
              onClick={start}
              size="lg"
              variant={phase === "in" ? "danger" : "primary"}
              className="h-14 w-full text-base"
              // Selagi ketukan sebelumnya masih tersangkut di HP, tombolnya
              // dimatikan: menekannya lagi menghasilkan absensi dobel, dan
              // itulah yang membuat clock-in pagi berubah jadi clock-in sore.
              disabled={busy || (queuedDir !== null && phase === "out")}
            >
              {busy ? (
                <>
                  <Loader2 className="h-5 w-5 animate-spin" />
                  {flow === "locating" ? t.checkingLocation : t.processing}
                </>
              ) : phase === "in" ? (
                <>
                  <LogOut className="h-5 w-5" /> {t.clockOut}
                </>
              ) : (
                <>
                  <LogIn className="h-5 w-5" /> {t.clockInNow}
                </>
              )}
            </Button>
          )}
          <p className="mt-2.5 text-center text-xs text-faint">
            {phase === "done" ? t.doneNote : t.verifyNote}
          </p>
        </div>
      </div>

      <CameraCapture
        open={flow === "camera"}
        title={t.cameraTitle(pendingDir)}
        onCapture={onCapture}
        onCancel={() => {
          setFlow("idle");
          setOorMode(false);
        }}
      />

      <OutOfRangeModal
        open={oorPrompt != null}
        direction={pendingDir}
        distance={oorPrompt?.distance ?? 0}
        maxRadius={geofence.radiusM}
        locationLabel={geofence.label}
        note={oorNote}
        onNoteChange={setOorNote}
        onConfirm={confirmOutOfRange}
        onCancel={() => setOorPrompt(null)}
      />

      <OffDayModal open={oodPending != null} t={t} holidayName={holidayName} onChoose={chooseOffDay} onCancel={() => setOodPending(null)} />

      {stamp && (
        <ClockStamp
          dir={stamp.dir}
          flag={stamp.flag}
          minutes={stamp.minutes}
          locale={locale}
          onDone={() => setStamp(null)}
        />
      )}
    </>
  );
}

/**
 * Modal danger saat clock di luar area: jelaskan jaraknya, minta persetujuan
 * mengirim PENGAJUAN ke HR + catatan opsional. Portal ke body (transform pada
 * ancestor seperti .fade-up akan merusak position:fixed).
 */
function OutOfRangeModal({
  open,
  direction,
  distance,
  maxRadius,
  locationLabel,
  note,
  onNoteChange,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  direction: "in" | "out";
  distance: number;
  maxRadius: number;
  locationLabel: string;
  note: string;
  onNoteChange: (v: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const locale = useLocale();
  const t = STR[locale];
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!open || !mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[75] flex items-end justify-center sm:items-center">
      <div className="absolute inset-0 bg-bark/50 backdrop-blur-sm" onClick={onCancel} />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={t.oorTitle}
        className="relative w-full rounded-t-3xl bg-panel p-5 shadow-pop sm:max-w-md sm:rounded-3xl"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-clay-soft text-[#8c3c1f]">
            <AlertTriangle className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h2 className="font-display text-lg font-semibold text-ink">{t.oorTitle}</h2>
            <p className="mt-1 text-sm text-muted">
              {t.oorBodyStart} <span className="font-semibold text-[#8c3c1f]">{formatDistance(distance)}</span>
              {t.oorBodyMid(locationLabel, maxRadius)}
              {direction}
              {t.oorBodyNeeds}
              <span className="font-semibold">{t.oorHrConfirm}</span>
              {t.oorBodyEnd}
            </p>
          </div>
        </div>

        <div className="mt-4">
          <Field label={t.oorNoteLabel}>
            <Textarea
              value={note}
              onChange={(e) => onNoteChange(e.target.value)}
              placeholder={t.oorNotePlaceholder}
              rows={3}
            />
          </Field>
        </div>

        <div className="mt-4 flex gap-2">
          <Button type="button" variant="outline" className="flex-1" onClick={onCancel}>
            {t.cancel}
          </Button>
          <Button type="button" variant="danger" className="flex-1" onClick={onConfirm}>
            {t.sendToHr}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Modal pilihan saat clock-in di hari libur. Psikologi: hangat & apresiatif
 * (bukan error) — header emas + ikon perayaan, lalu dua kartu pilihan besar
 * (tukar libur = hijau/tabungan, lembur = biru/jam). Portal ke body.
 */
function OffDayModal({
  open,
  t,
  holidayName,
  onChoose,
  onCancel,
}: {
  open: boolean;
  t: (typeof STR)["id"];
  holidayName?: string | null;
  onChoose: (choice: "swap" | "overtime", note: string) => void;
  onCancel: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => setMounted(true), []);
  // Reset the note whenever the sheet (re)opens.
  useEffect(() => {
    if (open) setNote("");
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!open || !mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[75] flex items-end justify-center sm:items-center">
      <div className="absolute inset-0 bg-bark/50 backdrop-blur-sm" onClick={onCancel} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t.offDayTitle}
        className="relative w-full overflow-hidden rounded-t-3xl bg-panel shadow-pop sm:max-w-md sm:rounded-3xl"
      >
        <div className="flex items-center gap-3 bg-gradient-to-br from-gold to-[#c8941f] px-5 py-5 text-white">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-white/20">
            <PartyPopper className="h-6 w-6" />
          </span>
          <div className="min-w-0">
            <h2 className="font-display text-lg font-bold">{holidayName ? t.holidayTitle(holidayName) : t.offDayTitle}</h2>
            <p className="mt-0.5 text-sm text-white/90">{t.offDayBody}</p>
          </div>
        </div>

        <div className="space-y-2.5 p-5">
          <button
            type="button"
            onClick={() => onChoose("swap", note)}
            className="flex w-full items-center gap-3 rounded-2xl border border-forest-200 bg-[#e9f0d8] px-4 py-3.5 text-left transition-transform active:scale-[0.98]"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-forest-600 text-cream">
              <PiggyBank className="h-5 w-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold text-forest-700">{t.offDaySwapTitle}</span>
              <span className="block text-xs text-forest-700/80">{t.offDaySwapDesc}</span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-forest-600" />
          </button>

          <button
            type="button"
            onClick={() => onChoose("overtime", note)}
            className="flex w-full items-center gap-3 rounded-2xl border border-sky/30 bg-sky-soft px-4 py-3.5 text-left transition-transform active:scale-[0.98]"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky text-cream">
              <Timer className="h-5 w-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold text-[#2c5775]">{t.offDayOtTitle}</span>
              <span className="block text-xs text-[#2c5775]/80">{t.offDayOtDesc}</span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-sky" />
          </button>

          <Field label={t.offDayNoteLabel} className="pt-1">
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={t.offDayNotePlaceholder} rows={2} />
          </Field>

          <button
            type="button"
            onClick={onCancel}
            className="mt-1 w-full rounded-xl py-2 text-sm font-medium text-muted transition-colors hover:bg-sand"
          >
            {t.cancel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

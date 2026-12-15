/**
 * Kartu kenalan: opened by clicking a person in Struktur Organisasi, so
 * colleagues can put a face to a name.
 *
 * Shows the photo, position, division, manager, location, how long they have
 * been with the company, their birthday (day and month only) and how to reach
 * them. Pay, bank, KTP and other private fields are never sent to this page
 * (`hris.org_page` builds the rows with `p_private = false`).
 */
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Briefcase, Cake, CalendarDays, Crown, Mail, MapPin, MessageCircle, Phone, UserRound, Users2, X } from "lucide-react";
import type { Employee } from "@/lib/types";
import type { Locale } from "@/lib/i18n";
import { TEAM_META } from "@/lib/constants";
import { avatarTone, cn, formatDate, initials } from "@/lib/utils";
import { avatarUrl } from "@/components/ui/avatar";
import { lockBodyScroll } from "@/lib/scroll-lock";

const MONTHS: Record<Locale, string[]> = {
  id: ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};

const STR = {
  id: {
    close: "Tutup",
    head: "Kepala divisi",
    position: "Jabatan",
    division: "Divisi",
    manager: "Atasan langsung",
    noManager: "— (kepala divisi)",
    reports: (n: number) => `${n} orang`,
    team: "Bawahan langsung",
    location: "Lokasi",
    joined: "Bergabung",
    birthday: "Ulang tahun",
    birthdayToday: "hari ini!",
    contact: "Kontak",
    whatsapp: "WhatsApp",
    email: "Email",
    tenure: (y: number, m: number) =>
      y > 0 ? `${y} tahun${m > 0 ? ` ${m} bulan` : ""}` : m > 0 ? `${m} bulan` : "baru bergabung",
  },
  en: {
    close: "Close",
    head: "Division head",
    position: "Position",
    division: "Division",
    manager: "Reports to",
    noManager: "— (division head)",
    reports: (n: number) => `${n} ${n === 1 ? "person" : "people"}`,
    team: "Direct reports",
    location: "Location",
    joined: "Joined",
    birthday: "Birthday",
    birthdayToday: "today!",
    contact: "Contact",
    whatsapp: "WhatsApp",
    email: "Email",
    tenure: (y: number, m: number) =>
      y > 0 ? `${y} yr${y > 1 ? "s" : ""}${m > 0 ? ` ${m} mo` : ""}` : m > 0 ? `${m} mo` : "just joined",
  },
} as const;

/** Today's date in WITA as "YYYY-MM-DD". */
function todayWita(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

/** Whole years and months from `from` ("YYYY-MM-DD") to today. */
function tenure(from: string): [number, number] | null {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = todayWita().split("-").map(Number);
  if (!fy || !fm) return null;
  let months = (ty - fy) * 12 + (tm - fm) - (td < (fd || 1) ? 1 : 0);
  if (months < 0) months = 0;
  return [Math.floor(months / 12), months % 12];
}

/** Indonesian phone number as a wa.me number (08… → 628…). */
function waNumber(phone: string): string | null {
  let d = phone.replace(/\D/g, "");
  if (d.startsWith("0")) d = `62${d.slice(1)}`;
  else if (d.startsWith("8")) d = `62${d}`;
  return d.length >= 10 ? d : null;
}

function Row({ icon: Icon, label, children }: { icon: typeof UserRound; label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-2.5">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sand text-forest-600">
        <Icon className="h-4 w-4" />
      </span>
      <div className="min-w-0">
        <p className="text-xs text-faint">{label}</p>
        <div className="text-sm font-medium text-ink">{children}</div>
      </div>
    </div>
  );
}

export function PersonCard({
  emp,
  manager,
  reports,
  isHead,
  locale,
  onClose,
}: {
  emp: Employee | null;
  manager: Employee | null;
  reports: number;
  isHead: boolean;
  locale: Locale;
  onClose: () => void;
}) {
  const t = STR[locale];
  const [mounted, setMounted] = useState(false);
  const [photoFailed, setPhotoFailed] = useState(false);
  useEffect(() => setMounted(true), []);
  useEffect(() => setPhotoFailed(false), [emp?.id]);

  useEffect(() => {
    if (!emp) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const unlock = lockBodyScroll();
    return () => {
      window.removeEventListener("keydown", onKey);
      unlock();
    };
  }, [emp, onClose]);

  if (!emp || !mounted) return null;

  const team = TEAM_META[emp.team];
  const photo = photoFailed ? null : avatarUrl(emp.avatarPath);
  const wa = emp.phone ? waNumber(emp.phone) : null;
  const span = emp.joinDate ? tenure(emp.joinDate) : null;
  const [bm, bd] = (emp.birthDay ?? "").split("-").map(Number);
  const birthday = bm && bd ? `${bd} ${MONTHS[locale][bm - 1]}` : null;
  const birthdayToday = !!emp.birthDay && todayWita().slice(5) === emp.birthDay;

  return createPortal(
    <div className="fixed inset-0 z-[85] flex items-end justify-center p-0 sm:items-center sm:p-4">
      <div className="absolute inset-0 bg-bark/50 backdrop-blur-sm animate-overlay" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={emp.name}
        className="relative max-h-[92dvh] w-full overflow-y-auto rounded-t-3xl bg-panel shadow-pop animate-dialog sm:max-w-md sm:rounded-3xl"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t.close}
          className="absolute right-3 top-3 z-10 flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-bark/40 text-cream backdrop-blur transition-colors hover:bg-bark/60"
        >
          <X className="h-5 w-5" />
        </button>

        {/* Photo */}
        <div className="relative aspect-[4/3] w-full overflow-hidden bg-bark sm:aspect-square sm:max-h-80">
          {photo ? (
            <img
              src={photo}
              alt={emp.name}
              className="h-full w-full object-cover"
              onError={() => setPhotoFailed(true)}
            />
          ) : (
            <div className={cn("flex h-full w-full items-center justify-center", avatarTone(emp.name))}>
              <span className="font-display text-7xl font-bold text-cream/90">{initials(emp.name)}</span>
            </div>
          )}
          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-bark/85 via-bark/40 to-transparent px-5 pb-4 pt-16 text-cream">
            <h2 className="font-display text-2xl font-bold leading-tight">{emp.name}</h2>
            <p className="text-sm text-cream/85">{emp.position}</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <span className={cn("rounded-full px-2.5 py-0.5 text-xs font-semibold", team.chip)}>{team.label}</span>
              {isHead && (
                <span className="inline-flex items-center gap-1 rounded-full bg-gold-soft px-2.5 py-0.5 text-xs font-semibold text-[#8a6512]">
                  <Crown className="h-3 w-3" /> {t.head}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="divide-y divide-line px-5 py-2">
          <Row icon={Briefcase} label={t.manager}>
            {manager ? (
              <span>
                {manager.name} <span className="font-normal text-faint">· {manager.position}</span>
              </span>
            ) : (
              t.noManager
            )}
          </Row>
          {reports > 0 && (
            <Row icon={Users2} label={t.team}>
              {t.reports(reports)}
            </Row>
          )}
          {emp.location && (
            <Row icon={MapPin} label={t.location}>
              {emp.location}
            </Row>
          )}
          {emp.joinDate && (
            <Row icon={CalendarDays} label={t.joined}>
              {formatDate(emp.joinDate, "long", locale)}
              {span && <span className="font-normal text-faint"> · {t.tenure(span[0], span[1])}</span>}
            </Row>
          )}
          {birthday && (
            <Row icon={Cake} label={t.birthday}>
              {birthday}
              {birthdayToday && <span className="font-semibold text-forest-600"> · {t.birthdayToday}</span>}
            </Row>
          )}
          {(emp.phone || emp.email) && (
            <Row icon={Phone} label={t.contact}>
              <div className="space-y-0.5">
                {emp.phone && <p>{emp.phone}</p>}
                {emp.email && <p className="break-all font-normal text-muted">{emp.email}</p>}
              </div>
            </Row>
          )}
        </div>

        {(wa || emp.email) && (
          <div className="flex gap-2 px-5 pb-5 pt-1">
            {wa && (
              <a
                href={`https://wa.me/${wa}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-forest-600 px-4 py-2.5 text-sm font-semibold text-cream transition-colors hover:bg-forest-700"
              >
                <MessageCircle className="h-4 w-4" /> {t.whatsapp}
              </a>
            )}
            {emp.email && (
              <a
                href={`mailto:${emp.email}`}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl border border-line bg-panel px-4 py-2.5 text-sm font-semibold text-ink transition-colors hover:bg-sand"
              >
                <Mail className="h-4 w-4" /> {t.email}
              </a>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

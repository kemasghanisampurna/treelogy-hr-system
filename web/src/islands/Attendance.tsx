/**
 * Absensi: the whole module as one island.
 *
 * The components are those of the Next.js app. Their requests go to the same
 * /api/attendance/* addresses, now answered by the Rust API, and
 * `router.refresh()` reloads `attendance.page` (see {@link RefreshProvider}).
 * What this file adds is the page itself, which was a server component, and
 * the A1 late-reason card.
 */
import { useCallback, useMemo, useState } from "react";
import { MessageSquareText } from "lucide-react";
import { AttendanceSettingsCard } from "@/components/attendance/attendance-settings-card";
import { AttendanceView } from "@/components/attendance/attendance-view";
import { ClockWidget } from "@/components/attendance/clock-widget";
import { LocaleProvider, useLocale } from "@/components/layout/locale-context";
import { Button } from "@/components/ui/button";
import { ToastProvider, useToast } from "@/components/ui/toast";
import { apiErrorMessage } from "@/lib/api-error";
import { readOp, writeOp } from "@/lib/client";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { AttendanceRecord, AttendanceSettings, ClockApprovalRequest, Employee, Team } from "@/lib/types";

/** A holiday as `attendance.page` sends it. */
interface PageHoliday {
  id: string;
  date: string;
  name: string;
  type: "public" | "religious" | string;
  religion: string | null;
}

/** Answer of the `attendance.page` operation (migration 0095). */
export interface AttendancePageData {
  today: string;
  records: AttendanceRecord[];
  employees: (Pick<Employee, "id" | "nik" | "name" | "team" | "position" | "workStart" | "workEnd" | "workDays"> & {
    religion: string | null;
    status: string;
  })[];
  settings: AttendanceSettings;
  pendingApprovals: ClockApprovalRequest[];
  holidays: PageHoliday[];
  todayRecord: AttendanceRecord | null;
  todayApprovals: ClockApprovalRequest[];
  myReligion: string | null;
}

export interface AttendanceProps {
  locale: Locale;
  initial: AttendancePageData;
  employeeId: string | null;
  userName: string;
  canManage: boolean;
  googleMapsApiKey: string;
}

/**
 * Today's clock still waiting for HR (off day or out of area): todayPendingClock() of the Next.js app.
 *
 * @param approvals - The caller's pending requests of today.
 * @returns The pending clock-in (and clock-out), or `null`.
 */
function pendingClock(approvals: ClockApprovalRequest[]) {
  const inReq = approvals.find((a) => a.direction === "in");
  if (!inReq) return null;
  const kind: "off_day" | "out_of_area" = inReq.kind === "off_day" ? "off_day" : "out_of_area";
  const clockOut =
    kind === "off_day"
      ? (inReq.clockOutAt ?? null)
      : (approvals.find((a) => a.direction === "out")?.requestedAt ?? null);
  return { clockIn: inReq.requestedAt, clockOut, kind };
}

const LATE_STR: Record<Locale, Record<string, string>> = {
  id: {
    title: "Anda telat hari ini",
    required: "Isi alasannya supaya HR bisa menilai keterlambatan ini.",
    optional: "Ceritakan alasannya (opsional). Alasan disimpan bersama absensi Anda.",
    placeholder: "Contoh: ban motor bocor di jalan",
    save: "Simpan alasan",
    saved: "Alasan telat tersimpan.",
  },
  en: {
    title: "You were late today",
    required: "Give the reason so HR can assess this late arrival.",
    optional: "Tell HR why (optional). The reason is kept with your attendance.",
    placeholder: "E.g. flat tyre on the way",
    save: "Save reason",
    saved: "Late reason saved.",
  },
};

/**
 * A1: asks for the reason of today's late clock-in until one is given.
 *
 * The clock itself never waits for it (a queued offline clock must not fail on
 * a missing reason); the card appears once the clock is recorded.
 */
function LateReasonCard({ minutes, required, onSaved }: { minutes: number; required: boolean; onSaved: () => void }) {
  const locale = useLocale();
  const t = LATE_STR[locale];
  const toast = useToast();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  async function save() {
    if (!reason.trim() || busy) return;
    setBusy(true);
    const res = await writeOp("attendance.set_late_reason", { reason: reason.trim() });
    setBusy(false);
    if (!res.ok) {
      toast.error(apiErrorMessage(res.data.error, locale, res.status));
      return;
    }
    toast.success(t.saved);
    onSaved();
  }

  return (
    <div className="card space-y-2.5 border-gold/40 p-4">
      <p className="flex items-center gap-2 font-display text-sm font-semibold text-ink">
        <MessageSquareText className="h-4 w-4 text-[#8a6512]" />
        {t.title} · {minutes} {locale === "en" ? "min" : "menit"}
      </p>
      <p className="text-xs text-muted">{required ? t.required : t.optional}</p>
      <textarea
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        maxLength={500}
        rows={2}
        placeholder={t.placeholder}
        className="w-full rounded-xl border border-line bg-panel px-3 py-2 text-sm text-ink placeholder:text-faint focus:border-forest-500 focus:outline-none"
      />
      <Button size="sm" onClick={save} disabled={!reason.trim() || busy}>
        {t.save}
      </Button>
    </div>
  );
}

function AttendancePage({ initial, employeeId, userName, canManage, googleMapsApiKey }: Omit<AttendanceProps, "locale">) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<AttendancePageData>("attendance.page").then((res) => {
      if (res.ok && res.data.today) setData(res.data as AttendancePageData);
    });
  }, []);

  const { today, settings, pendingApprovals, todayRecord } = data;
  const derived = useMemo(() => {
    // Public holidays: the bulk-edit grid does not treat them as empty cells.
    const holidayDates = canManage ? data.holidays.filter((h) => h.type === "public").map((h) => h.date) : [];
    // RLS already limits an employee to their own records; kept as in the Next.js page.
    const records = data.records.filter((r) => canManage || (employeeId != null && r.employeeId === employeeId));
    const myPending = employeeId ? pendingApprovals.filter((a) => a.employeeId === employeeId) : [];
    const dates = Array.from(new Set([...records.map((r) => r.date), ...myPending.map((a) => a.date)])).sort();
    const me = employeeId ? data.employees.find((e) => e.id === employeeId) : undefined;
    const holidayToday =
      data.holidays.find(
        (h) => h.date === today && (h.type === "public" || (h.type === "religious" && h.religion === me?.religion)),
      ) ?? null;
    return { holidayDates, records, myPending, dates, me, holidayToday };
  }, [data, canManage, employeeId, pendingApprovals, today]);

  const view = (
    <AttendanceView
      records={derived.records}
      employees={data.employees}
      dates={derived.dates}
      defaultDate={derived.dates.includes(today) ? today : (derived.dates[derived.dates.length - 1] ?? today)}
      canReviewAll={canManage}
      approvals={canManage ? pendingApprovals : []}
      holidays={derived.holidayDates}
      currentUserName={userName || "HR"}
      currentEmployeeId={employeeId}
      myPending={derived.myPending}
    />
  );

  return (
    <RefreshProvider refresh={refresh}>
      {employeeId ? (
        <div className="grid gap-5 lg:grid-cols-[340px_minmax(0,1fr)]">
          <div className="space-y-4 lg:sticky lg:top-20 lg:self-start">
            <ClockWidget
              geofence={settings.geofences[(derived.me?.team ?? "office") as Team]}
              requireLocation={settings.requireLocation}
              requirePhoto={settings.requirePhoto}
              workDays={derived.me?.workDays}
              holidayToday={derived.holidayToday != null}
              holidayName={derived.holidayToday?.name ?? null}
              todayRecord={todayRecord}
              todayPending={pendingClock(data.todayApprovals)}
            />
            {todayRecord && todayRecord.lateMinutes > 0 && !todayRecord.lateReason && (
              <LateReasonCard
                minutes={todayRecord.lateMinutes}
                required={Boolean(settings.lateReasonRequired)}
                onSaved={refresh}
              />
            )}
          </div>
          <div className="space-y-4">
            {canManage && <AttendanceSettingsCard initial={settings} googleMapsApiKey={googleMapsApiKey} />}
            {view}
          </div>
        </div>
      ) : (
        <div className="space-y-4">{view}</div>
      )}
    </RefreshProvider>
  );
}

export default function Attendance({ locale, ...props }: AttendanceProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <AttendancePage {...props} />
      </ToastProvider>
    </LocaleProvider>
  );
}

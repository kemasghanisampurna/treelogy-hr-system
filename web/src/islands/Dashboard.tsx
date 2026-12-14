/**
 * Beranda (dashboard): the page of the Next.js app as one island.
 *
 * Front-line workers ("self" audience) get the clock-first home
 * (`platform.dashboard_self`); HR and ops get the action-first dashboard
 * (`platform.dashboard_ops`). The page loads one of the two on the server; a
 * clock tap refreshes the worker's home through `router.refresh()`.
 */
import { useCallback, useState } from "react";
import {
  ArrowRight,
  CalendarClock,
  CalendarDays,
  Clock,
  TrendingUp,
  UserCheck,
  UserPlus,
  Users,
  Wallet,
} from "lucide-react";
import { AttendanceTrendChart, TeamDonut } from "@/components/dashboard/charts";
import { SelfDashboard, type PendingItem } from "@/components/dashboard/self-dashboard";
import { LocaleProvider } from "@/components/layout/locale-context";
import { PushManager } from "@/components/pwa/push-manager";
import { Avatar } from "@/components/ui/avatar";
import { AttendanceBadge, Badge, RequestBadge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatCard } from "@/components/ui/stat-card";
import { ToastProvider } from "@/components/ui/toast";
import { readOp } from "@/lib/client";
import { TEAM_META } from "@/lib/constants";
import type { Locale } from "@/lib/i18n";
import { RefreshProvider } from "@/lib/router";
import type { AttendanceRecord, AttendanceSettings, ClockApprovalRequest, LeaveRequest, Team } from "@/lib/types";
import { formatDate, rupiah } from "@/lib/utils";

/** Answer of `platform.dashboard_self` (migration 0107). */
export interface DashboardSelfData {
  today: string;
  settings: AttendanceSettings;
  me: { team: Team | null; religion: string | null; workStart: string | null; workEnd: string | null; workDays: number[] | null } | null;
  todayRecord: AttendanceRecord | null;
  todayApprovals: ClockApprovalRequest[];
  holidayToday: { name: string } | null;
  pending: PendingItem[];
}

/** Answer of `platform.dashboard_ops` (migration 0107), as getDashboardData() of the Next.js app. */
export interface DashboardOpsData {
  date: string;
  stats: {
    totalEmployees: number;
    activeEmployees: number;
    presentToday: number;
    lateToday: number;
    onLeaveToday: number;
    absentToday: number;
    pendingLeave: number;
    pendingSwap: number;
    attendanceRate: number;
    overtimeHoursMonth: number;
    payrollNetMonth: number;
    byTeam: { team: Team; count: number }[];
  };
  trend: { date: string; present: number; late: number; absent: number }[];
  today: { record: AttendanceRecord; employee: { id: string; name: string; position: string; team: Team } }[];
  pending: {
    request: Pick<LeaveRequest, "id" | "employeeId" | "type" | "days" | "startDate" | "status">;
    employee: { name: string } | null;
  }[];
}

export type DashboardProps = {
  locale: Locale;
  firstName: string;
} & (
  | { mode: "self"; data: DashboardSelfData }
  | {
      mode: "ops";
      data: DashboardOpsData;
      /** can(user, …) of the Next.js page. */
      perms: { leaveApprove: boolean; payrollProcess: boolean; attendanceView: boolean; employeesManage: boolean };
    }
);

const LEAVE_LABEL: Record<Locale, Record<string, string>> = {
  id: {
    annual: "Cuti tahunan", sick: "Sakit", unpaid: "Tanpa gaji", "tukar-libur": "Tukar libur",
  },
  en: {
    annual: "Annual leave", sick: "Sick leave", unpaid: "Unpaid leave", "tukar-libur": "Day-off swap",
  },
};

const STR = {
  id: {
    scheduleLabel: (start: string, end: string) => `Jam kerja · ${start}–${end}`,
    welcome: (name: string) => `Selamat datang kembali, ${name} 🌿`,
    needsActionTitle: (n: number) => `${n} permintaan menunggu persetujuan Anda`,
    needsActionSub: "Cuti, izin, dan tukar libur perlu ditinjau.",
    presentToday: "Hadir hari ini",
    attendanceRate: (rate: number) => `Kehadiran ${rate}%`,
    activeEmployees: "Karyawan aktif",
    ofTotal: (total: number) => `dari ${total} total`,
    overtimeMonth: "Lembur bulan ini",
    hoursValue: (h: number) => `${h} jam`,
    overtimeSub: "Dibayar terpisah dari gaji",
    payrollNet: "Payroll bersih (Jun)",
    payrollSub: "Periode berjalan",
    qaLeave: "Approval Cuti",
    qaPayroll: "Proses Payroll",
    qaAttendance: "Absensi",
    qaEmployees: "Karyawan",
    todayAttendance: "Absensi Hari Ini",
    viewAll: "Lihat semua",
    clockInAt: (time: string) => `Masuk ${time}`,
    overtimeShort: (h: number) => `Lembur ${h}j`,
    noAttendance: "Belum ada absensi hari ini.",
    needsApproval: "Perlu Persetujuan",
    noPending: "Tidak ada permintaan tertunda.",
    pendingMeta: (label: string, days: number, date: string) => `${label} · ${days} hari · mulai ${date}`,
    manageApprovals: "Kelola persetujuan",
    trendTitle: "Tren Kehadiran",
    trendSub: "14 hari terakhir",
    legendPresent: "Hadir",
    legendLate: "Terlambat",
    legendAbsent: "Alpa",
    teamComposition: "Komposisi Tim",
  },
  en: {
    scheduleLabel: (start: string, end: string) => `Work hours · ${start}–${end}`,
    welcome: (name: string) => `Welcome back, ${name} 🌿`,
    needsActionTitle: (n: number) => `${n} request${n === 1 ? "" : "s"} awaiting your approval`,
    needsActionSub: "Leave, permits, and day-off swaps need review.",
    presentToday: "Present today",
    attendanceRate: (rate: number) => `Attendance ${rate}%`,
    activeEmployees: "Active employees",
    ofTotal: (total: number) => `of ${total} total`,
    overtimeMonth: "Overtime this month",
    hoursValue: (h: number) => `${h} hrs`,
    overtimeSub: "Paid separately from payroll",
    payrollNet: "Net payroll (Jun)",
    payrollSub: "Current period",
    qaLeave: "Leave Approvals",
    qaPayroll: "Run Payroll",
    qaAttendance: "Attendance",
    qaEmployees: "Employees",
    todayAttendance: "Today's Attendance",
    viewAll: "View all",
    clockInAt: (time: string) => `In ${time}`,
    overtimeShort: (h: number) => `Overtime ${h}h`,
    noAttendance: "No attendance records yet today.",
    needsApproval: "Needs Approval",
    noPending: "No pending requests.",
    pendingMeta: (label: string, days: number, date: string) => `${label} · ${days} day${days === 1 ? "" : "s"} · starts ${date}`,
    manageApprovals: "Manage approvals",
    trendTitle: "Attendance Trend",
    trendSub: "Last 14 days",
    legendPresent: "Present",
    legendLate: "Late",
    legendAbsent: "Absent",
    teamComposition: "Team Composition",
  },
} as const;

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

/** The worker's clock-first home, refreshed after a clock tap. */
function SelfHome({ locale, firstName, initial }: { locale: Locale; firstName: string; initial: DashboardSelfData }) {
  const [data, setData] = useState(initial);
  const refresh = useCallback(() => {
    void readOp<DashboardSelfData>("platform.dashboard_self").then((res) => {
      if (res.ok && res.data.today) setData(res.data as DashboardSelfData);
    });
  }, []);
  const t = STR[locale];
  const me = data.me;
  const pending = [...data.pending].sort((a, b) => (b.requestedAt || "").localeCompare(a.requestedAt || ""));
  return (
    <RefreshProvider refresh={refresh}>
      <SelfDashboard
        firstName={firstName}
        geofence={data.settings.geofences[me?.team ?? "office"]}
        requireLocation={data.settings.requireLocation}
        requirePhoto={data.settings.requirePhoto}
        scheduleLabel={t.scheduleLabel(me?.workStart ?? "08:00", me?.workEnd ?? "17:00")}
        workDays={me?.workDays ?? undefined}
        holidayToday={data.holidayToday != null}
        holidayName={data.holidayToday?.name ?? null}
        todayRecord={data.todayRecord}
        todayPending={pendingClock(data.todayApprovals)}
        pending={pending}
        locale={locale}
      />
    </RefreshProvider>
  );
}

/** HR / ops: the action-first operational dashboard. */
function OpsHome({
  locale,
  firstName,
  data,
  perms,
}: {
  locale: Locale;
  firstName: string;
  data: DashboardOpsData;
  perms: { leaveApprove: boolean; payrollProcess: boolean; attendanceView: boolean; employeesManage: boolean };
}) {
  const t = STR[locale];
  const { stats, trend, today, pending } = data;
  const needsAction = stats.pendingLeave + stats.pendingSwap;

  return (
    <div className="space-y-5 fade-up">
      <div className="flex flex-col gap-1">
        <p className="text-sm text-muted">{formatDate(data.date, "long", locale)}</p>
        <h2 className="font-display text-xl font-bold text-ink sm:text-2xl">{t.welcome(firstName)}</h2>
      </div>

      {/* Needs-action banner (Zeigarnik: surface unfinished tasks first) */}
      {needsAction > 0 && perms.leaveApprove && (
        <a
          href="/leave"
          className="flex items-center gap-3 rounded-2xl border border-gold/40 bg-gold-soft px-4 py-3 transition-colors hover:bg-[#f1dca8]"
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gold/20 text-[#8a6512]">
            <TrendingUp className="h-5 w-5" />
          </span>
          <div className="flex-1">
            <p className="text-sm font-semibold text-[#7a5a10]">{t.needsActionTitle(needsAction)}</p>
            <p className="text-xs text-[#8a6512]/80">{t.needsActionSub}</p>
          </div>
          <ArrowRight className="h-5 w-5 text-[#8a6512]" />
        </a>
      )}

      {/* KPI cards */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatCard label={t.presentToday} value={`${stats.presentToday}/${stats.activeEmployees}`} sub={t.attendanceRate(stats.attendanceRate)} icon={UserCheck} tone="matcha" trend={{ value: `${stats.attendanceRate}%`, up: stats.attendanceRate >= 85 }} />
        <StatCard label={t.activeEmployees} value={String(stats.activeEmployees)} sub={t.ofTotal(stats.totalEmployees)} icon={Users} tone="forest" />
        <StatCard label={t.overtimeMonth} value={t.hoursValue(stats.overtimeHoursMonth)} sub={t.overtimeSub} icon={Clock} tone="gold" />
        <StatCard label={t.payrollNet} value={rupiah(stats.payrollNetMonth, { compact: true })} sub={t.payrollSub} icon={Wallet} tone="olive" />
      </div>

      {/* Quick actions (recognition over recall; shortest path to top tasks) */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {perms.leaveApprove && <QuickAction href="/leave" icon={CalendarDays} label={t.qaLeave} badge={needsAction || undefined} />}
        {perms.payrollProcess && <QuickAction href="/payroll" icon={Wallet} label={t.qaPayroll} />}
        {perms.attendanceView && <QuickAction href="/attendance" icon={CalendarClock} label={t.qaAttendance} />}
        {perms.employeesManage && <QuickAction href="/employees" icon={UserPlus} label={t.qaEmployees} />}
      </div>

      {/* Actionable: today's attendance + approvals (before analytics) */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>{t.todayAttendance}</CardTitle>
            <a href="/attendance" className="text-sm font-medium text-forest-600 hover:underline">{t.viewAll}</a>
          </CardHeader>
          <CardContent className="p-0">
            <ul className="divide-y divide-line">
              {today.map(({ record: r, employee: emp }) => (
                <li key={r.id} className="flex items-center gap-3 px-5 py-3">
                  <Avatar name={emp.name} size="sm" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-ink">{emp.name}</p>
                    <p className="truncate text-xs text-faint">{emp.position} · <span className={TEAM_META[emp.team].tone}>{TEAM_META[emp.team].label}</span></p>
                  </div>
                  <div className="hidden text-right text-xs text-muted sm:block">
                    <p>{t.clockInAt(r.clockIn ? r.clockIn.slice(11, 16) : "—")}</p>
                    {r.overtimeMinutes > 0 && <p className="text-[#8a6512]">{t.overtimeShort(Math.round((r.overtimeMinutes / 60) * 10) / 10)}</p>}
                  </div>
                  <AttendanceBadge status={r.status} />
                </li>
              ))}
              {today.length === 0 && <li className="px-5 py-6 text-sm text-faint">{t.noAttendance}</li>}
            </ul>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t.needsApproval}</CardTitle>
            <Badge tone="gold">{needsAction}</Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            {pending.length === 0 && <p className="text-sm text-faint">{t.noPending}</p>}
            {pending.map(({ request: l, employee: emp }) => (
              <div key={l.id} className="rounded-xl border border-line bg-cream/40 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium text-ink">{emp?.name ?? "—"}</span>
                  <RequestBadge status={l.status} />
                </div>
                <p className="mt-1 text-xs text-muted">{t.pendingMeta(LEAVE_LABEL[locale][l.type], l.days, formatDate(l.startDate, "short", locale))}</p>
              </div>
            ))}
            <a href="/leave" className="block rounded-xl bg-forest-600 py-2.5 text-center text-sm font-medium text-cream transition-colors hover:bg-forest-700">{t.manageApprovals}</a>
          </CardContent>
        </Card>
      </div>

      {/* Analytics (monitoring — placed after action items) */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <div>
              <CardTitle>{t.trendTitle}</CardTitle>
              <p className="mt-0.5 text-sm text-muted">{t.trendSub}</p>
            </div>
            <div className="hidden items-center gap-3 text-xs text-muted sm:flex">
              <Legend color="#3d5a2e" label={t.legendPresent} />
              <Legend color="#e0a82e" label={t.legendLate} />
              <Legend color="#c2603f" label={t.legendAbsent} />
            </div>
          </CardHeader>
          <CardContent><AttendanceTrendChart data={trend} /></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>{t.teamComposition}</CardTitle></CardHeader>
          <CardContent><TeamDonut data={stats.byTeam} /></CardContent>
        </Card>
      </div>

      <PushManager />
    </div>
  );
}

function QuickAction({
  href, icon: Icon, label, badge,
}: {
  href: string; icon: typeof Clock; label: string; badge?: number;
}) {
  return (
    <a href={href} className="card relative flex flex-col items-center justify-center gap-2 px-3 py-4 text-center transition-colors hover:bg-cream/60">
      <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-forest-100 text-forest-700">
        <Icon className="h-5 w-5" />
      </span>
      <span className="text-xs font-medium text-ink">{label}</span>
      {badge ? (
        <span className="absolute right-3 top-3 flex h-5 min-w-5 items-center justify-center rounded-full bg-clay px-1.5 text-[11px] font-semibold text-white">{badge}</span>
      ) : null}
    </a>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-2.5 w-2.5 rounded-full" style={{ background: color }} />
      {label}
    </span>
  );
}

export default function Dashboard(props: DashboardProps) {
  return (
    <LocaleProvider locale={props.locale}>
      <ToastProvider>
        {props.mode === "self" ? (
          <SelfHome locale={props.locale} firstName={props.firstName} initial={props.data} />
        ) : (
          <OpsHome locale={props.locale} firstName={props.firstName} data={props.data} perms={props.perms} />
        )}
      </ToastProvider>
    </LocaleProvider>
  );
}

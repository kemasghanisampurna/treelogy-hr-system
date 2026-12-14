import { useMemo, useState } from "react";
import { useRouter } from "@/lib/router";
import { AlertTriangle, CalendarDays, Check, ChevronRight, Clock, Download, Hourglass, LayoutGrid, LogIn, LogOut, PartyPopper, X } from "lucide-react";
import type { AttendanceRecord, ClockApprovalRequest, Employee, RequestStatus, Team } from "@/lib/types";
import { TEAMS, TEAM_META } from "@/lib/constants";
import { exportAttendanceXlsx } from "@/lib/attendance-xlsx";
import { BulkEditAttendance } from "./bulk-edit";
import { cn, formatDate, formatTime, minutesToHM, witaToday } from "@/lib/utils";
import { formatDistance } from "@/lib/geo";
import { Avatar } from "@/components/ui/avatar";
import { AttendanceBadge, Badge, CorrectedBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { RejectDialog } from "@/components/ui/reject-dialog";
import { Sheet } from "@/components/ui/sheet";
import { ScopeTabs, defaultScopeFor, scopeOptionsFor, type Scope } from "@/components/ui/scope-tabs";
import { useStickyTab } from "@/lib/use-sticky-tab";
import { useToast } from "@/components/ui/toast";
import { useLocale } from "@/components/layout/locale-context";
import { apiErrorMessage } from "@/lib/api-error";
import type { Locale } from "@/lib/i18n";
import { AttendanceDetail } from "./attendance-detail";

const STR: Record<
  Locale,
  {
    myHistory: string;
    myHistoryHint: string;
    pickDate: string;
    allDates: string;
    showAll: string;
    exportRecap: string;
    bulkEdit: string;
    present: string;
    late: string;
    leaveSick: string;
    absent: string;
    totalOvertime: string;
    allTeams: string;
    all: string;
    onTime: string;
    thEmployee: string;
    thTeam: string;
    thDate: string;
    thIn: string;
    thOut: string;
    thLate: string;
    thOvertime: string;
    thDistance: string;
    thStatus: string;
    awaiting: string;
    awaitingOut: string;
    awaitingHint: string;
    processFailed: string;
    approvedOk: string;
    rejectedOk: string;
    connectionProblem: string;
    approvalsTitle: string;
    approvalsDesc: string;
    fromSite: (distance: string) => string;
    offDayWork: string;
    swapChoice: string;
    overtimeChoice: string;
    approve: string;
    reject: string;
    emptyTitle: string;
    emptyHint: string;
    exportTitle: string;
    exportDesc: string;
    exportFrom: string;
    exportTo: string;
    exportBtn: string;
    exportEmpty: string;
    cName: string;
    cTeam: string;
    cDate: string;
    cStatus: string;
    cLateMin: string;
    cOtMin: string;
    cDistance: string;
  }
> = {
  id: {
    myHistory: "Riwayat absensi saya",
    myHistoryHint: "Ketuk satu baris untuk melihat foto, jarak, dan detail jam.",
    pickDate: "Pilih tanggal",
    allDates: "Semua tanggal",
    showAll: "Tampilkan semua",
    exportRecap: "Ekspor rekap",
    bulkEdit: "Edit massal",
    present: "Hadir",
    late: "Terlambat",
    leaveSick: "Cuti/Sakit",
    absent: "Alpa",
    totalOvertime: "Total lembur",
    allTeams: "Semua tim",
    all: "Semua",
    onTime: "Tepat waktu",
    thEmployee: "Karyawan",
    thTeam: "Tim",
    thDate: "Tanggal",
    thIn: "Masuk",
    thOut: "Pulang",
    thLate: "Telat",
    thOvertime: "Lembur",
    thDistance: "Jarak",
    thStatus: "Status",
    awaiting: "Menunggu persetujuan",
    awaitingOut: "Clock-out menunggu HR",
    awaitingHint: "Dikirim di luar area / hari libur — tercatat setelah HR menyetujui.",
    processFailed: "Gagal memproses. Pastikan Anda HR/admin.",
    approvedOk: "Absensi dikonfirmasi ✓",
    rejectedOk: "Pengajuan ditolak ✓",
    connectionProblem: "Koneksi bermasalah. Coba lagi.",
    approvalsTitle: "Perlu Konfirmasi HR",
    approvalsDesc: "Clock di luar area atau kerja di hari libur. Setujui untuk mencatat absensinya.",
    fromSite: (distance) => `${distance} dari lokasi`,
    offDayWork: "Kerja hari libur",
    swapChoice: "Tukar libur",
    overtimeChoice: "Lembur",
    approve: "Setujui",
    reject: "Tolak",
    emptyTitle: "Tidak ada data absensi",
    emptyHint: "Pilih tanggal lain atau ubah filter tim / ketepatan waktu.",
    exportTitle: "Ekspor Rekap Absensi",
    exportDesc: "Pilih rentang tanggal. File Excel (.xlsx) berisi grid kalender berwarna, Daftar Lembur, dan sheet Ringkasan.",
    exportFrom: "Dari tanggal",
    exportTo: "Sampai tanggal",
    exportBtn: "Unduh Excel",
    exportEmpty: "Tidak ada data pada rentang ini.",
    cName: "Nama",
    cTeam: "Tim",
    cDate: "Tanggal",
    cStatus: "Status",
    cLateMin: "Telat (menit)",
    cOtMin: "Lembur (menit)",
    cDistance: "Jarak (m)",
  },
  en: {
    myHistory: "My attendance history",
    myHistoryHint: "Tap a row to see the photo, distance, and time details.",
    pickDate: "Choose a date",
    allDates: "All dates",
    showAll: "Show all",
    exportRecap: "Export summary",
    bulkEdit: "Bulk edit",
    present: "Present",
    late: "Late",
    leaveSick: "Leave/Sick",
    absent: "Absent",
    totalOvertime: "Total overtime",
    allTeams: "All teams",
    all: "All",
    onTime: "On time",
    thEmployee: "Employee",
    thTeam: "Team",
    thDate: "Date",
    thIn: "In",
    thOut: "Out",
    thLate: "Late",
    thOvertime: "Overtime",
    thDistance: "Distance",
    thStatus: "Status",
    awaiting: "Awaiting approval",
    awaitingOut: "Clock-out awaiting HR",
    awaitingHint: "Sent out of area / on a day off — recorded once HR approves.",
    processFailed: "Failed to process. Make sure you are HR/admin.",
    approvedOk: "Attendance confirmed ✓",
    rejectedOk: "Request rejected ✓",
    connectionProblem: "Connection problem. Try again.",
    approvalsTitle: "Needs HR Confirmation",
    approvalsDesc: "Out-of-area clock-ins or holiday work. Approve to record attendance.",
    fromSite: (distance) => `${distance} from the site`,
    offDayWork: "Holiday work",
    swapChoice: "Day-off swap",
    overtimeChoice: "Overtime",
    approve: "Approve",
    reject: "Reject",
    emptyTitle: "No attendance data",
    emptyHint: "Pick another date or change the team / punctuality filter.",
    exportTitle: "Export Attendance Summary",
    exportDesc: "Pick a date range. The Excel (.xlsx) file contains a colour-coded calendar grid, Overtime List, and a Summary sheet.",
    exportFrom: "From date",
    exportTo: "To date",
    exportBtn: "Download Excel",
    exportEmpty: "No data in this range.",
    cName: "Name",
    cTeam: "Team",
    cDate: "Date",
    cStatus: "Status",
    cLateMin: "Late (min)",
    cOtMin: "Overtime (min)",
    cDistance: "Distance (m)",
  },
};

type EmpLite = Pick<Employee, "id" | "nik" | "name" | "team" | "position" | "workStart" | "workEnd" | "workDays">;

interface Row extends AttendanceRecord {
  emp: EmpLite;
  /** Pengajuan clock milik baris ini yang masih menunggu HR. */
  awaiting?: ClockApprovalRequest[];
  /** True = belum ada rekaman absensi; baris disusun dari pengajuan pending. */
  virtual?: boolean;
}

export function AttendanceView({
  records,
  employees,
  dates,
  defaultDate,
  canReviewAll = true,
  approvals = [],
  holidays = [],
  currentUserName = "HR",
  currentEmployeeId = null,
  myPending = [],
}: {
  records: AttendanceRecord[];
  employees: EmpLite[];
  dates: string[];
  defaultDate: string;
  /** HR/admin see & review everyone; an employee sees only their own. */
  canReviewAll?: boolean;
  /** Pengajuan clock di luar area (pending) — panel konfirmasi HR. */
  approvals?: ClockApprovalRequest[];
  /** Tanggal libur nasional (publik) — dipakai grid edit-massal. */
  holidays?: string[];
  currentUserName?: string;
  currentEmployeeId?: string | null;
  /** Pengajuan clock milik pengguna sendiri yang belum diputuskan HR. */
  myPending?: ClockApprovalRequest[];
}) {
  const locale = useLocale();
  const t = STR[locale];
  // Empty = show ALL records; pick a date to filter to that day.
  const [date, setDate] = useState("");
  const [team, setTeam] = useState<"all" | Team>("all");
  // Filter ketepatan waktu: "ontime" = hadir tanpa telat, "late" = terlambat.
  const [punct, setPunct] = useState<"all" | "ontime" | "late">("all");
  const [selected, setSelected] = useState<Row | null>(null);
  // Ekspor rekap: rentang tanggal.
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFrom, setExportFrom] = useState(dates[0] ?? defaultDate);
  const [exportTo, setExportTo] = useState(dates[dates.length - 1] ?? defaultDate);
  const [bulkOpen, setBulkOpen] = useState(false);
  const period = useMemo(() => ((dates[dates.length - 1] ?? defaultDate) || "").slice(0, 7), [dates, defaultDate]);
  const toast = useToast();

  // Scope: HR → Semua/Data Saya (default Data Saya). Karyawan: hanya datanya.
  const scopeOpts = scopeOptionsFor(canReviewAll, false);
  const [scope, setScope] = useStickyTab<Scope>(
    "attendance.scope",
    defaultScopeFor(scopeOpts),
    scopeOpts.length ? scopeOpts : ["mine"],
  );
  // "reviewing" = tampilan HR (roster, ringkasan, kolom nama). Data Saya → tampilan mandiri.
  const reviewing = canReviewAll && scope !== "mine";

  const empMap = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);

  // Tampilan mandiri: pengajuan yang belum diputuskan tetap terlihat di
  // riwayat, supaya karyawan tidak mengira clock-in-nya hilang.
  const pendingByDate = useMemo(() => {
    const m = new Map<string, ClockApprovalRequest[]>();
    if (reviewing || !currentEmployeeId) return m;
    for (const a of myPending) {
      if (a.employeeId !== currentEmployeeId || a.status !== "pending") continue;
      m.set(a.date, [...(m.get(a.date) ?? []), a]);
    }
    return m;
  }, [myPending, reviewing, currentEmployeeId]);

  const rows: Row[] = useMemo(() => {
    const real: Row[] = records
      .filter((r) => reviewing || !currentEmployeeId || r.employeeId === currentEmployeeId)
      .map((r) => ({ ...r, emp: empMap.get(r.employeeId)!, awaiting: pendingByDate.get(r.date) }));
    const recorded = new Set(real.map((r) => r.date));
    const me = currentEmployeeId ? empMap.get(currentEmployeeId) : undefined;
    const virtual: Row[] = me
      ? [...pendingByDate]
          .filter(([d]) => !recorded.has(d))
          .map(([d, reqs]) => {
            const inReq = reqs.find((a) => a.direction === "in");
            const outReq = reqs.find((a) => a.direction === "out");
            return {
              id: `pending:${d}`,
              employeeId: me.id,
              date: d,
              clockIn: inReq?.requestedAt ?? null,
              clockOut: outReq?.requestedAt ?? inReq?.clockOutAt ?? null,
              status: "present",
              lateMinutes: 0,
              overtimeMinutes: 0,
              source: "mobile",
              clockInDistanceM: inReq?.distanceM ?? null,
              emp: me,
              awaiting: reqs,
              virtual: true,
            };
          })
      : [];
    return [...real, ...virtual]
      .filter((r) => !date || r.date === date)
      .filter((r) => r.emp && (team === "all" || r.emp.team === team))
      // Baris pending belum punya status hadir/telat — hanya ikut di "Semua".
      .filter((r) =>
        punct === "all" ? true : r.virtual ? false : punct === "late" ? r.status === "late" : r.status === "present",
      )
      // Newest day first, then by name within a day.
      .sort((a, b) => b.date.localeCompare(a.date) || a.emp.name.localeCompare(b.emp.name));
  }, [records, date, team, punct, empMap, reviewing, currentEmployeeId, pendingByDate]);

  const summary = useMemo(() => {
    const s = { present: 0, late: 0, absent: 0, leave: 0, off: 0, ot: 0 };
    for (const r of rows) {
      if (r.status === "present") s.present++;
      else if (r.status === "late") { s.present++; s.late++; }
      else if (r.status === "absent") s.absent++;
      else if (r.status === "leave" || r.status === "sick") s.leave++;
      else if (r.status === "off") s.off++;
      s.ot += r.overtimeMinutes;
    }
    return s;
  }, [rows]);

  const [exporting, setExporting] = useState(false);
  async function exportXlsx() {
    if (exporting) return;
    if (exportFrom > exportTo) {
      toast.error(apiErrorMessage("end_before_start", locale));
      return;
    }
    setExporting(true);
    try {
      // Halaman hanya memuat bulan berjalan. Ambil rentang yang diminta dari
      // server supaya ekspor bulan lampau berisi data, bukan file kosong.
      // Cakupannya ditentukan RLS: HR semua karyawan, karyawan hanya dirinya.
      const res = await fetch(
        `/api/attendance/export?from=${encodeURIComponent(exportFrom)}&to=${encodeURIComponent(exportTo)}`,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        toast.error(apiErrorMessage(data?.error, locale, res.status));
        return;
      }

      const count = await exportAttendanceXlsx({
        records: data.records as AttendanceRecord[],
        employees,
        overtime: data.overtime as { employeeId: string; date: string; hours: number }[],
        from: exportFrom,
        to: exportTo,
        team,
        locale,
      });
      if (count === 0) {
        toast.error(t.exportEmpty);
        return;
      }
      setExportOpen(false);
    } catch {
      toast.error(t.connectionProblem);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="space-y-4 fade-up">
      {/* Heading (employee self-view) */}
      {!reviewing && (
        <div>
          <h2 className="font-display text-lg font-semibold text-ink">{t.myHistory}</h2>
          <p className="text-sm text-muted">{t.myHistoryHint}</p>
        </div>
      )}

      {/* Scope + date + controls */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          {scopeOpts.length > 0 && <ScopeTabs options={scopeOpts} value={scope} onChange={setScope} />}
          <div className="flex items-center gap-2">
            <div className="relative sm:max-w-[220px]">
              <CalendarDays className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
              <Input
                type="date"
                value={date}
                min={dates[0]}
                max={dates[dates.length - 1]}
                onChange={(e) => setDate(e.target.value)}
                className="pl-9"
                aria-label={t.pickDate}
              />
            </div>
            {date ? (
              <button
                type="button"
                onClick={() => setDate("")}
                className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-line px-3 py-2 text-sm font-medium text-muted transition-colors hover:bg-sand"
              >
                <X className="h-3.5 w-3.5" /> {t.showAll}
              </button>
            ) : (
              <span className="shrink-0 text-xs font-medium text-faint">{t.allDates}</span>
            )}
          </div>
        </div>
        {reviewing && (
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="outline" onClick={() => setBulkOpen(true)}>
              <LayoutGrid className="h-4 w-4" /> {t.bulkEdit}
            </Button>
            <Button variant="outline" onClick={() => setExportOpen(true)}>
              <Download className="h-4 w-4" /> {t.exportRecap}
            </Button>
          </div>
        )}
      </div>

      {/* Konfirmasi clock di luar area (HR) */}
      {reviewing && approvals.length > 0 && (
        <ClockApprovalsCard approvals={approvals} employees={employees} currentUserName={currentUserName} />
      )}

      {/* Summary — per-day roster figures; only meaningful for a single date. */}
      {reviewing && date && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <SummaryChip label={t.present} value={summary.present} className="text-forest-600" />
          <SummaryChip label={t.late} value={summary.late} className="text-[#8a6512]" />
          <SummaryChip label={t.leaveSick} value={summary.leave} className="text-sky" />
          <SummaryChip label={t.absent} value={summary.absent} className="text-clay" />
          <SummaryChip label={t.totalOvertime} value={minutesToHM(summary.ot, locale)} className="text-olive" />
        </div>
      )}

      {/* Filters: tim (HR) + ketepatan waktu */}
      <div className="flex flex-wrap items-center gap-2">
        {reviewing && (
          <>
            <Chip active={team === "all"} onClick={() => setTeam("all")}>{t.allTeams}</Chip>
            {TEAMS.map((t) => (
              <Chip key={t} active={team === t} onClick={() => setTeam(t)}>
                {TEAM_META[t].label}
              </Chip>
            ))}
            <span className="mx-1 hidden h-5 w-px bg-line sm:block" aria-hidden />
          </>
        )}
        <Chip active={punct === "all"} onClick={() => setPunct("all")}>{t.all}</Chip>
        <Chip active={punct === "ontime"} onClick={() => setPunct("ontime")}>{t.onTime}</Chip>
        <Chip active={punct === "late"} onClick={() => setPunct("late")}>{t.late}</Chip>
      </div>

      {/* Desktop table */}
      <Card className="hidden overflow-hidden md:block">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line bg-cream/50 text-left text-xs font-semibold uppercase tracking-wide text-faint">
                <th className="px-5 py-3">{t.thDate}</th>
                {reviewing && (
                  <>
                    <th className="px-5 py-3">{t.thEmployee}</th>
                    <th className="px-5 py-3">{t.thTeam}</th>
                  </>
                )}
                <th className="px-5 py-3">{t.thIn}</th>
                <th className="px-5 py-3">{t.thOut}</th>
                <th className="px-5 py-3">{t.thLate}</th>
                <th className="px-5 py-3">{t.thOvertime}</th>
                <th className="px-5 py-3">{t.thDistance}</th>
                <th className="px-5 py-3">{t.thStatus}</th>
                <th className="px-5 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr
                  key={r.id}
                  onClick={r.virtual ? undefined : () => setSelected(r)}
                  title={r.virtual ? t.awaitingHint : undefined}
                  className={cn(
                    "transition-colors",
                    r.virtual ? "bg-gold-soft/25" : "cursor-pointer hover:bg-cream/60",
                  )}
                >
                  <td className="px-5 py-3 whitespace-nowrap font-medium text-ink">
                    {formatDate(r.date, "short", locale)}
                    {r.virtual && <p className="mt-0.5 text-xs font-normal text-[#8a6512]">{t.awaitingHint}</p>}
                  </td>
                  {reviewing && (
                    <>
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-3">
                          <Avatar name={r.emp.name} size="sm" />
                          <div>
                            <p className="font-medium text-ink">{r.emp.name}</p>
                            <p className="text-xs text-faint">{r.emp.position}</p>
                          </div>
                        </div>
                      </td>
                      <td className="px-5 py-3">
                        <span className={cn("rounded-full px-2.5 py-1 text-xs font-medium", TEAM_META[r.emp.team].chip)}>
                          {TEAM_META[r.emp.team].label}
                        </span>
                      </td>
                    </>
                  )}
                  <td className="px-5 py-3 tabular-nums text-muted">{formatTime(r.clockIn)}</td>
                  <td className="px-5 py-3 tabular-nums text-muted">{formatTime(r.clockOut)}</td>
                  <td className="px-5 py-3 tabular-nums">
                    {r.lateMinutes > 0 ? <span className="text-[#8a6512]">{r.lateMinutes}m</span> : <span className="text-faint">—</span>}
                  </td>
                  <td className="px-5 py-3 tabular-nums">
                    {r.overtimeMinutes > 0 ? <span className="text-olive">{minutesToHM(r.overtimeMinutes, locale)}</span> : <span className="text-faint">—</span>}
                  </td>
                  <td className="px-5 py-3 tabular-nums">
                    {r.clockInDistanceM != null ? (
                      <span className="text-muted">{r.clockInDistanceM} m</span>
                    ) : (
                      <span className="text-faint">—</span>
                    )}
                  </td>
                  <td className="px-5 py-3">
                    <StatusCell row={r} />
                  </td>
                  <td className="px-5 py-3 text-right">
                    {r.virtual ? (
                      <Hourglass className="ml-auto h-4 w-4 text-[#8a6512]" aria-hidden />
                    ) : (
                      <ChevronRight className="ml-auto h-4 w-4 text-faint" />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && <Empty />}
      </Card>

      {/* Mobile cards */}
      <div className="space-y-3 md:hidden">
        {rows.map((r) => (
          <button
            key={r.id}
            type="button"
            onClick={r.virtual ? undefined : () => setSelected(r)}
            aria-disabled={r.virtual || undefined}
            className={cn(
              "card w-full p-4 text-left transition-colors",
              r.virtual ? "cursor-default border-gold/40 bg-gold-soft/20" : "active:bg-cream/60",
            )}
          >
            <div className="flex items-center gap-3">
              {reviewing ? (
                <>
                  <Avatar name={r.emp.name} size="sm" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-ink">{r.emp.name}</p>
                    <p className="truncate text-xs text-faint">{r.emp.position}</p>
                  </div>
                </>
              ) : (
                <p className="min-w-0 flex-1 truncate font-medium text-ink">{formatDate(r.date, "short", locale)}</p>
              )}
              <div className="flex shrink-0 flex-col items-end gap-1">
                {reviewing && <span className="text-xs text-faint">{formatDate(r.date, "short", locale)}</span>}
                <StatusCell row={r} />
              </div>
            </div>
            {r.virtual && <p className="mt-2 text-xs text-[#8a6512]">{t.awaitingHint}</p>}
            <div className="mt-3 grid grid-cols-4 gap-2 text-center text-xs">
              <Mini label={t.thIn} value={formatTime(r.clockIn)} />
              <Mini label={t.thOut} value={formatTime(r.clockOut)} />
              <Mini label={t.thLate} value={r.lateMinutes ? `${r.lateMinutes}m` : "—"} />
              <Mini label={t.thDistance} value={r.clockInDistanceM != null ? `${r.clockInDistanceM}m` : "—"} />
            </div>
          </button>
        ))}
        {rows.length === 0 && <Empty />}
      </div>

      <AttendanceDetail
        open={selected != null}
        record={selected}
        employeeName={selected?.emp.name ?? ""}
        position={selected?.emp.position ?? ""}
        team={selected?.emp.team ?? null}
        scheduleStart={selected?.emp.workStart ?? "08:00"}
        scheduleEnd={selected?.emp.workEnd ?? "17:00"}
        onClose={() => setSelected(null)}
      />

      {reviewing && (
        <BulkEditAttendance
          open={bulkOpen}
          onClose={() => setBulkOpen(false)}
          employees={employees}
          records={records}
          period={period}
          holidays={holidays}
        />
      )}

      <Sheet open={exportOpen} onClose={() => setExportOpen(false)} title={t.exportTitle} description={t.exportDesc}>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            {/* TANPA `min`: rekap bulan-bulan lampau harus bisa dipilih. Data
                rentangnya diambil dari server saat ekspor, bukan dari yang
                kebetulan sedang dimuat di halaman. `max` = hari ini karena
                absensi masa depan belum ada. */}
            <Field label={t.exportFrom}>
              <Input
                type="date"
                value={exportFrom}
                max={witaToday()}
                onChange={(e) => setExportFrom(e.target.value)}
              />
            </Field>
            <Field label={t.exportTo}>
              <Input
                type="date"
                value={exportTo}
                min={exportFrom || undefined}
                max={witaToday()}
                onChange={(e) => setExportTo(e.target.value)}
              />
            </Field>
          </div>
          <Button className="w-full" onClick={exportXlsx} disabled={exporting}>
            <Download className="h-4 w-4" /> {exporting ? "…" : t.exportBtn}
          </Button>
        </div>
      </Sheet>
    </div>
  );
}

/** Panel HR: setujui/tolak clock-in/out yang dilakukan di luar area kantor. */
function ClockApprovalsCard({
  approvals,
  employees,
  currentUserName,
}: {
  approvals: ClockApprovalRequest[];
  employees: EmpLite[];
  currentUserName: string;
}) {
  const locale = useLocale();
  const t = STR[locale];
  const empMap = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);
  const [list, setList] = useState(approvals);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Id of the approval awaiting a rejection reason (drives the RejectDialog).
  const [rejectId, setRejectId] = useState<string | null>(null);
  const toast = useToast();
  const router = useRouter();

  async function decide(id: string, status: RequestStatus, reason?: string) {
    const prev = list.find((a) => a.id === id);
    if (!prev) return;
    setBusyId(id);
    try {
      const res = await fetch("/api/attendance/approvals", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, status, approver: currentUserName, ...(reason ? { reason } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.request) {
        toast.error(apiErrorMessage(data?.error, locale, res.status));
        return;
      }
      setList((cur) => cur.filter((a) => a.id !== id));
      toast.success(status === "approved" ? t.approvedOk : t.rejectedOk);
      setRejectId(null);
      router.refresh();
    } catch {
      toast.error(t.connectionProblem);
    } finally {
      setBusyId(null);
    }
  }

  if (list.length === 0) return null;

  return (
    <>
    <Card className="border-2 border-gold/40">
      <CardHeader className="flex-wrap">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-clay-soft text-[#8c3c1f]">
            <AlertTriangle className="h-4 w-4" />
          </span>
          <div>
            <CardTitle>{t.approvalsTitle}</CardTitle>
            <p className="mt-0.5 text-sm text-muted">{t.approvalsDesc}</p>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {list.map((a) => {
          const emp = empMap.get(a.employeeId);
          const isIn = a.direction === "in";
          const isOffDay = a.kind === "off_day";
          return (
            <div key={a.id} className="flex flex-col gap-3 rounded-2xl border border-line bg-cream/40 p-4 sm:flex-row sm:items-center">
              <div className="flex items-center gap-3 sm:w-52">
                <Avatar name={emp?.name ?? "?"} size="sm" />
                <div className="min-w-0">
                  <p className="truncate font-medium text-ink">{emp?.name}</p>
                  <p className="truncate text-xs text-faint">{emp?.position}</p>
                </div>
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  {isOffDay ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-[#8a6512]">
                      <PartyPopper className="h-4 w-4" /> {t.offDayWork}
                    </span>
                  ) : (
                    <span className={cn("inline-flex items-center gap-1.5 font-medium", isIn ? "text-forest-700" : "text-[#8c3c1f]")}>
                      {isIn ? <LogIn className="h-4 w-4" /> : <LogOut className="h-4 w-4" />}
                      Clock-{a.direction}
                    </span>
                  )}
                  <span className="text-ink">
                    {formatDate(a.date, "short", locale)} · {formatTime(a.requestedAt)}
                    {isOffDay && a.clockOutAt ? `–${formatTime(a.clockOutAt)}` : ""}
                  </span>
                  {isOffDay ? (
                    <Badge tone={a.offDayChoice === "overtime" ? "sky" : "matcha"}>
                      {a.offDayChoice === "overtime" ? t.overtimeChoice : t.swapChoice}
                    </Badge>
                  ) : (
                    a.distanceM != null && <span className="text-[#8c3c1f]">{t.fromSite(formatDistance(a.distanceM))}</span>
                  )}
                </div>
                {a.note && (
                  <p className="mt-1.5 rounded-lg bg-sand/70 px-2.5 py-1.5 text-sm text-muted">
                    &ldquo;{a.note}&rdquo;
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2 sm:w-auto">
                <Button size="sm" disabled={busyId === a.id} onClick={() => decide(a.id, "approved")} className="flex-1 sm:flex-none">
                  <Check className="h-4 w-4" /> {t.approve}
                </Button>
                <Button size="sm" variant="outline" disabled={busyId === a.id} onClick={() => setRejectId(a.id)} className="flex-1 sm:flex-none">
                  <X className="h-4 w-4" /> {t.reject}
                </Button>
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>

      <RejectDialog
        open={rejectId !== null}
        busy={busyId !== null && busyId === rejectId}
        onCancel={() => setRejectId(null)}
        onConfirm={(reason) => rejectId && decide(rejectId, "rejected", reason)}
      />
    </>
  );
}

/** Lencana "menunggu HR" — jam pasir + teks, tidak hanya warna. */
function AwaitingBadge({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-gold-soft px-2.5 py-1 text-xs font-medium text-[#8a6512] ring-1 ring-gold/30">
      <Hourglass className="h-3.5 w-3.5 motion-safe:animate-[pulse_2s_ease-in-out_infinite]" aria-hidden />
      {label}
    </span>
  );
}

function StatusCell({ row }: { row: Row }) {
  const locale = useLocale();
  const t = STR[locale];
  if (row.virtual) return <AwaitingBadge label={t.awaiting} />;
  // Rekaman sudah ada, tapi clock-out-nya masih menunggu HR.
  const outWaiting = row.awaiting?.some((a) => a.direction === "out");
  return (
    <div className="flex flex-col items-end gap-1 md:items-start">
      <AttendanceBadge status={row.status} />
      {row.corrected && <CorrectedBadge />}
      {outWaiting && <AwaitingBadge label={t.awaitingOut} />}
    </div>
  );
}

function SummaryChip({ label, value, className }: { label: string; value: number | string; className?: string }) {
  return (
    <div className="card p-3.5">
      <p className={cn("font-display text-xl font-bold tabular-nums", className)}>{value}</p>
      <p className="text-xs text-muted">{label}</p>
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "cursor-pointer rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
        active ? "bg-forest-600 text-cream" : "bg-panel text-muted ring-1 ring-line hover:bg-sand",
      )}
    >
      {children}
    </button>
  );
}

function Mini({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-cream/60 py-1.5">
      <p className="text-[10px] text-faint">{label}</p>
      <p className="font-medium tabular-nums text-ink">{value}</p>
    </div>
  );
}

function Empty() {
  const locale = useLocale();
  const t = STR[locale];
  return (
    <div className="flex flex-col items-center justify-center gap-1 py-12 text-center">
      <Clock className="h-6 w-6 text-faint" />
      <p className="text-sm font-medium text-ink">{t.emptyTitle}</p>
      <p className="text-sm text-faint">{t.emptyHint}</p>
    </div>
  );
}

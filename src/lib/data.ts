import {
  CURRENT_PERIOD,
  TODAY,
  attendance as seedAttendance,
  clockApprovals as seedClockApprovals,
  companyDocuments as seedDocuments,
  dayOffInLieu as seedDayOff,
  employeeContracts as seedContracts,
  holidays as seedHolidays,
  employees as seedEmployees,
  inventoryItems as seedInventory,
  kpis as seedKpis,
  leaveBalances as seedBalances,
  leaveRequests as seedLeave,
  outgoingLetters as seedLetters,
  overtimeRequests as seedOvertime,
  payrollRuns as seedRuns,
  scheduleTemplates as seedScheduleTemplates,
  shiftAssignments as seedAssignments,
  shifts as seedShifts,
  tabunganEntries as seedTabungan,
  travelRequests as seedTravel,
} from "./seed";
import { roles, systemUsers, type UserStatus } from "./rbac";
import { addDaysStr, witaToday } from "./utils";
import { isSupabaseConfigured } from "./supabase/config";
import { createClient } from "./supabase/server";
import { createAdminClient } from "./supabase/admin";
import { SUPER_ADMIN_EMAIL, type SuperAdminAccount } from "./super-admin";
import type {
  AttendanceRecord,
  AttendanceSettings,
  ClockApprovalRequest,
  CompanyDocument,
  DayOffInLieu,
  EmployeeContract,
  Holiday,
  Employee,
  InventoryItem,
  Kpi,
  OutgoingLetter,
  AppNotification,
  LeaveBalance,
  LeaveRequest,
  OvertimeRequest,
  PayrollRun,
  Payslip,
  ScheduleTemplate,
  Shift,
  ShiftAssignment,
  TabunganEntry,
  PaymentRequest,
  Team,
  TravelRequest,
  TeamGeofence,
} from "./types";

export { TODAY, CURRENT_PERIOD };
export { roles as _roles } from "./rbac";

/**
 * The app's "today" (YYYY-MM-DD). Live (Supabase) → real WITA date; seed/demo →
 * the frozen demo constant so the seed dataset stays internally coherent.
 * Use this everywhere instead of the raw TODAY constant on live-facing paths.
 */
export function liveToday(): string {
  return isSupabaseConfigured ? witaToday() : TODAY;
}
/** Current period (YYYY-MM) matching {@link liveToday}. */
export function livePeriod(): string {
  return liveToday().slice(0, 7);
}
/**
 * {@link liveToday} as a Date anchored at UTC midnight of the WITA calendar day.
 * For date-only APIs (e.g. tenure/anniversary math) that read Date components on
 * the UTC server — this keeps them on the WITA day, not the server's UTC day.
 */
export function liveAsOfDate(): Date {
  return new Date(`${liveToday()}T00:00:00Z`);
}

/* ============================================================
   Data API — reads from Supabase when configured, else seed.
   Every fetcher falls back to seed data on error so the app
   never hard-fails.
   ============================================================ */

type Row = Record<string, unknown>;
const n = (v: unknown) => Number(v ?? 0);
const hhmm = (t: unknown) => String(t ?? "").slice(0, 5);

/**
 * Batas baris per permintaan PostgREST (max_rows Supabase = 1000).
 *
 * `select("*")` TANPA paginasi diam-diam berhenti di baris ke-1000 — tanpa
 * galat. Tabel `attendance` melewatinya 16 Okt 2026, dan sejak itu baris hari
 * ini tidak ikut terbaca oleh HR (yang RLS-nya melihat semua): widget clock
 * kembali ke "Clock In" setelah aplikasi dibuka ulang, orang menekan lagi, dan
 * jam masuk aslinya tertimpa.
 */
const PAGE_SIZE = 1000;

/**
 * Baca SEMUA baris sebuah kueri, halaman demi halaman. `page(from, to)` harus
 * mengembalikan kueri yang sudah diurutkan pada kunci unik — tanpa urutan
 * tetap, halaman-halamannya bisa saling tumpang atau melompati baris.
 * `null` = galat (pemanggil yang memutuskan cadangannya).
 */
async function selectAllPages(
  page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>,
): Promise<Row[] | null> {
  const rows: Row[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error || !data) return null;
    rows.push(...(data as Row[]));
    if (data.length < PAGE_SIZE) return rows;
  }
}

async function fetchTable<T>(
  table: string,
  map: (r: Row) => T,
  fallback: T[],
  orderKey = "id",
): Promise<T[]> {
  if (!isSupabaseConfigured) return fallback;
  try {
    const supabase = await createClient();
    if (!supabase) return fallback;
    const rows = await selectAllPages((from, to) =>
      supabase.from(table).select("*").order(orderKey).range(from, to),
    );
    // Only fall back to seed on a genuine failure. An EMPTY result is a valid
    // answer (e.g. an employee with no records, RLS-scoped) — returning seed
    // here would leak demo rows with mismatched ids ("?" avatars).
    if (!rows) return fallback;
    return rows.map(map);
  } catch {
    return fallback;
  }
}

// ---- Mappers (snake_case → domain types) ----
export const mapEmployee = (r: Row): Employee => ({
  id: String(r.id),
  nik: String(r.nik),
  name: String(r.name),
  email: String(r.email ?? ""),
  phone: String(r.phone ?? ""),
  team: r.team as Employee["team"],
  position: String(r.position ?? ""),
  status: r.status as Employee["status"],
  joinDate: String(r.join_date),
  endDate: (r.end_date as string) ?? null,
  baseSalary: n(r.base_salary),
  allowance: n(r.allowance),
  religion: (r.religion as Employee["religion"]) ?? null,
  birthPlace: (r.birth_place as string) ?? null,
  dateOfBirth: (r.date_of_birth as string) ?? null,
  ktpAddress: (r.ktp_address as string) ?? null,
  ktpNik: (r.ktp_nik as string) ?? null,
  ktpPhotoPath: (r.ktp_photo_path as string) ?? null,
  npwp: (r.npwp as string) ?? null,
  bpjsKes: Boolean(r.bpjs_kes),
  bpjsTk: Boolean(r.bpjs_tk),
  bankName: String(r.bank_name ?? ""),
  bankAccount: String(r.bank_account ?? ""),
  location: r.location as Employee["location"],
  workStart: r.work_start ? hhmm(r.work_start) : "08:00",
  workEnd: r.work_end ? hhmm(r.work_end) : "17:00",
  workDays: Array.isArray(r.work_days) ? (r.work_days as number[]).map(Number) : [1, 2, 3, 4, 5],
  scheduleTemplateId: (r.schedule_template_id as string) ?? null,
  // Kolom baru — baris lama tanpa kolom dianggap sudah diatur (jangan menagih).
  scheduleSet: r.schedule_set == null ? true : Boolean(r.schedule_set),
  managerId: (r.manager_id as string) ?? null,
  contractType: (r.contract_type as Employee["contractType"]) ?? "pkwt",
  hourlyRate: n(r.hourly_rate),
});

export const mapHoliday = (r: Row): Holiday => ({
  id: String(r.id),
  date: String(r.date),
  name: String(r.name),
  type: r.type as Holiday["type"],
  religion: (r.religion as Holiday["religion"]) ?? null,
});

export const mapInventoryItem = (r: Row): InventoryItem => ({
  id: String(r.id),
  code: String(r.code),
  name: String(r.name),
  company: (r.company as InventoryItem["company"]) ?? "PMA",
  category: r.category as InventoryItem["category"],
  brand: (r.brand as string) ?? null,
  serialNo: (r.serial_no as string) ?? null,
  quantity: n(r.quantity),
  unit: String(r.unit ?? "unit"),
  condition: r.condition as InventoryItem["condition"],
  status: r.status as InventoryItem["status"],
  location: (r.location as string) ?? null,
  assignedTo: (r.assigned_to as string) ?? null,
  purchaseDate: (r.purchase_date as string) ?? null,
  purchasePrice: n(r.purchase_price),
  photoPath: (r.photo_path as string) ?? null,
  note: (r.note as string) ?? null,
  createdAt: String(r.created_at ?? ""),
  updatedAt: String(r.updated_at ?? ""),
});

export const mapCompanyDocument = (r: Row): CompanyDocument => ({
  id: String(r.id),
  code: String(r.code),
  name: String(r.name),
  category: r.category as CompanyDocument["category"],
  docNumber: (r.doc_number as string) ?? null,
  issueDate: (r.issue_date as string) ?? null,
  expiryDate: (r.expiry_date as string) ?? null,
  filePath: (r.file_path as string) ?? null,
  note: (r.note as string) ?? null,
  createdAt: String(r.created_at ?? ""),
  updatedAt: String(r.updated_at ?? ""),
});

export const mapOutgoingLetter = (r: Row): OutgoingLetter => ({
  id: String(r.id),
  code: String(r.code),
  department: r.department as OutgoingLetter["department"],
  seq: Number(r.seq ?? 0),
  year: Number(r.year ?? 0),
  month: Number(r.month ?? 0),
  createdByName: (r.created_by_name as string) ?? null,
  createdAt: String(r.created_at ?? ""),
  title: (r.title as string) ?? null,
  photoPath: (r.photo_path as string) ?? null,
});

export const mapPaymentRequest = (r: Row): PaymentRequest => ({
  id: String(r.id),
  employeeId: (r.employee_id as string) ?? null,
  department: r.department as PaymentRequest["department"],
  requesterName: String(r.requester_name ?? ""),
  email: String(r.email ?? ""),
  kind: r.kind as PaymentRequest["kind"],
  kindOther: (r.kind_other as string) ?? null,
  invoiceDate: String(r.invoice_date ?? ""),
  description: String(r.description ?? ""),
  vendorName: (r.vendor_name as string) ?? null,
  totalAmount: n(r.total_amount),
  invoicePaths: Array.isArray(r.invoice_paths) ? (r.invoice_paths as string[]) : [],
  approvalPath: String(r.approval_path ?? ""),
  dueDate: (r.due_date as string) ?? null,
  moreDetails: (r.more_details as string) ?? null,
  submittedAt: String(r.submitted_at ?? ""),
  flow: (r.flow as PaymentRequest["flow"]) ?? "biasa",
  revisionNote: (r.revision_note as string) ?? null,
  paidAt: (r.paid_at as string) ?? null,
  paidBy: (r.paid_by as string) ?? null,
  paidNote: (r.paid_note as string) ?? null,
  // Baris dari sebelum fitur persetujuan (atau mode demo) dianggap menunggu ops.
  approvalStatus: (r.approval_status as PaymentRequest["approvalStatus"]) ?? "waiting_ops",
  opsApprover: (r.ops_approver as string) ?? null,
  opsApprovedAt: (r.ops_approved_at as string) ?? null,
  financeApprover: (r.finance_approver as string) ?? null,
  financeApprovedAt: (r.finance_approved_at as string) ?? null,
  rejectedBy: (r.rejected_by as string) ?? null,
  rejectedAt: (r.rejected_at as string) ?? null,
  rejectionReason: (r.rejection_reason as string) ?? null,
});

export const mapTravelRequest = (r: Row): TravelRequest => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  jobTitle: String(r.job_title ?? ""),
  purpose: String(r.purpose ?? ""),
  destination: String(r.destination ?? ""),
  departureDate: String(r.departure_date),
  returnDate: String(r.return_date),
  durationDays: n(r.duration_days),
  transport: (r.transport as TravelRequest["transport"]) ?? "company_vehicle",
  transportOther: (r.transport_other as string) ?? null,
  accommodationRequired: Boolean(r.accommodation_required),
  accommodationDetails: (r.accommodation_details as string) ?? null,
  costTransport: n(r.cost_transport),
  costAccommodation: n(r.cost_accommodation),
  costPerDiem: n(r.cost_per_diem),
  costOther: n(r.cost_other),
  costTotal: n(r.cost_total),
  advanceRequired: Boolean(r.advance_required),
  advanceAmount: n(r.advance_amount),
  remarks: (r.remarks as string) ?? null,
  confirmed: Boolean(r.confirmed),
  approvalPath: (r.approval_path as string) ?? null,
  revisionNote: (r.revision_note as string) ?? null,
  status: r.status as TravelRequest["status"],
  approver: (r.approver as string) ?? null,
  rejectionReason: (r.rejection_reason as string) ?? null,
  managerApprover: (r.manager_approver as string) ?? null,
  managerApprovedAt: (r.manager_approved_at as string) ?? null,
  hrApprover: (r.hr_approver as string) ?? null,
  hrApprovedAt: (r.hr_approved_at as string) ?? null,
  requestedAt: String(r.requested_at ?? ""),
});

export const mapContract = (r: Row): EmployeeContract => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  type: r.type as EmployeeContract["type"],
  startDate: String(r.start_date),
  endDate: (r.end_date as string) ?? null,
  status: r.status as EmployeeContract["status"],
  note: (r.note as string) ?? null,
  docPath: (r.doc_path as string) ?? null,
});

export const mapScheduleTemplate = (r: Row): ScheduleTemplate => ({
  id: String(r.id),
  name: String(r.name),
  workDays: Array.isArray(r.work_days) ? (r.work_days as number[]).map(Number) : [1, 2, 3, 4, 5],
  workStart: hhmm(r.work_start),
  workEnd: hhmm(r.work_end),
});

/**
 * Clock-in yang MENUNGGU konfirmasi HR (di luar area / hari libur) belum menulis
 * baris `attendance`, jadi widget clock harus menyeimbangkan state darinya juga —
 * kalau tidak, tombol "balik" ke Clock In setelah refresh dan karyawan tak bisa
 * clock-out. Kembalikan clock-in/out efektif hari ini dari pengajuan pending.
 *
 * off_day  : satu baris (direction 'in') menampung clock-in (requested_at) &
 *            clock-out (clock_out_at).
 * out_of_area: dua baris terpisah (direction 'in' / 'out').
 */
export interface PendingClockState {
  clockIn: string | null;
  clockOut: string | null;
  kind: "off_day" | "out_of_area";
}
export function todayPendingClock(
  approvals: ClockApprovalRequest[],
  employeeId: string | null,
  today: string,
): PendingClockState | null {
  if (!employeeId) return null;
  const mine = approvals.filter(
    (a) => a.employeeId === employeeId && a.date === today && a.status === "pending",
  );
  const inReq = mine.find((a) => a.direction === "in");
  if (!inReq) return null;
  const kind = inReq.kind === "off_day" ? "off_day" : "out_of_area";
  const clockOut =
    kind === "off_day"
      ? inReq.clockOutAt ?? null
      : mine.find((a) => a.direction === "out")?.requestedAt ?? null;
  return { clockIn: inReq.requestedAt, clockOut, kind };
}

/** True jika `date` adalah hari kerja menurut jadwal (workDays: 0=Min..6=Sab). */
export function isWorkday(workDays: number[] | undefined, date: Date): boolean {
  return (workDays ?? [1, 2, 3, 4, 5]).includes(date.getDay());
}

const numOrNull = (v: unknown) => (v == null ? null : Number(v));

const mapAttendance = (r: Row): AttendanceRecord => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  date: String(r.date),
  shiftId: (r.shift_id as string) ?? null,
  clockIn: (r.clock_in as string) ?? null,
  clockOut: (r.clock_out as string) ?? null,
  status: r.status as AttendanceRecord["status"],
  lateMinutes: n(r.late_minutes),
  overtimeMinutes: n(r.overtime_minutes),
  source: r.source as AttendanceRecord["source"],
  clockInLat: numOrNull(r.clock_in_lat),
  clockInLng: numOrNull(r.clock_in_lng),
  clockInDistanceM: numOrNull(r.clock_in_distance_m),
  clockInPhoto: (r.clock_in_photo as string) ?? null,
  clockInAdjusted: Boolean(r.clock_in_adjusted),
  clockOutAdjusted: Boolean(r.clock_out_adjusted),
  clockOutLat: numOrNull(r.clock_out_lat),
  clockOutLng: numOrNull(r.clock_out_lng),
  clockOutDistanceM: numOrNull(r.clock_out_distance_m),
  clockOutPhoto: (r.clock_out_photo as string) ?? null,
  offDayChoice: (r.off_day_choice as AttendanceRecord["offDayChoice"]) ?? null,
});

export const mapShift = (r: Row): Shift => ({
  id: String(r.id),
  name: String(r.name),
  team: r.team as Shift["team"],
  startTime: hhmm(r.start_time),
  endTime: hhmm(r.end_time),
  breakMinutes: n(r.break_minutes),
  overtimeAfter: hhmm(r.overtime_after),
  color: String(r.color ?? "#3d5a2e"),
});

export const mapLeave = (r: Row): LeaveRequest => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  type: r.type as LeaveRequest["type"],
  startDate: String(r.start_date),
  endDate: String(r.end_date),
  days: n(r.days),
  reason: String(r.reason ?? ""),
  status: r.status as LeaveRequest["status"],
  approver: (r.approver as string) ?? null,
  rejectionReason: (r.rejection_reason as string) ?? null,
  managerApprover: (r.manager_approver as string) ?? null,
  managerApprovedAt: (r.manager_approved_at as string) ?? null,
  hrApprover: (r.hr_approver as string) ?? null,
  hrApprovedAt: (r.hr_approved_at as string) ?? null,
  requestedAt: String(r.requested_at),
  proofPath: (r.proof_path as string) ?? null,
  revisionNote: (r.revision_note as string) ?? null,
});

export const mapOvertime = (r: Row): OvertimeRequest => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  date: String(r.date),
  startTime: hhmm(r.start_time),
  endTime: hhmm(r.end_time),
  hours: n(r.hours),
  reason: String(r.reason ?? ""),
  ratePerHour: n(r.rate_per_hour),
  amount: n(r.amount),
  contractType: (r.contract_type as OvertimeRequest["contractType"]) ?? "pkwt",
  status: r.status as OvertimeRequest["status"],
  approver: (r.approver as string) ?? null,
  rejectionReason: (r.rejection_reason as string) ?? null,
  managerApprover: (r.manager_approver as string) ?? null,
  managerApprovedAt: (r.manager_approved_at as string) ?? null,
  hrApprover: (r.hr_approver as string) ?? null,
  hrApprovedAt: (r.hr_approved_at as string) ?? null,
  proofPath: (r.proof_path as string) ?? null,
  requestedAt: String(r.requested_at),
  revisionNote: (r.revision_note as string) ?? null,
});

const mapBalance = (r: Row): LeaveBalance => ({
  employeeId: String(r.employee_id),
  annualQuota: n(r.annual_quota),
  annualUsed: n(r.annual_used),
  sickUsed: n(r.sick_used),
  tabunganLibur: n(r.tabungan_libur),
});

const mapDayOff = (r: Row): DayOffInLieu => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  workedDate: String(r.worked_date),
  offDate: String(r.off_date),
  reason: String(r.reason ?? ""),
  status: r.status as DayOffInLieu["status"],
});

export const mapTabungan = (r: Row): TabunganEntry => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  kind: r.kind as TabunganEntry["kind"],
  days: n(r.days),
  eventDate: String(r.event_date),
  reason: String(r.reason ?? ""),
  source: (r.source as TabunganEntry["source"]) ?? "manual",
  sourceId: (r.source_id as string) ?? null,
  status: r.status as TabunganEntry["status"],
  approver: (r.approver as string) ?? null,
  rejectionReason: (r.rejection_reason as string) ?? null,
  proofPath: (r.proof_path as string) ?? null,
  requestedAt: String(r.requested_at),
  decidedAt: (r.decided_at as string) ?? null,
});

export const mapRun = (r: Row): PayrollRun => ({
  id: String(r.id),
  period: String(r.period),
  status: r.status as PayrollRun["status"],
  createdAt: String(r.created_at),
  paidAt: (r.paid_at as string) ?? null,
  employeeCount: n(r.employee_count),
});

const mapKpi = (r: Row): Kpi => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  metric: String(r.metric),
  period: String(r.period),
  target: n(r.target),
  actual: n(r.actual),
  unit: String(r.unit ?? ""),
  weight: n(r.weight),
});

// ---- Fetchers ----
export const mapAssignment = (r: Row): ShiftAssignment => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  shiftId: String(r.shift_id),
  date: String(r.date),
});

export const getEmployees = () => fetchTable("employees", mapEmployee, seedEmployees);
export const getShifts = () => fetchTable("shifts", mapShift, seedShifts);
export const getShiftAssignments = () => fetchTable("shift_assignments", mapAssignment, seedAssignments);
export const getScheduleTemplates = () => fetchTable("schedule_templates", mapScheduleTemplate, seedScheduleTemplates);

/** Pengajuan pembayaran, terbaru dulu. Cakupan ditentukan RLS. */
export async function getPaymentRequests(): Promise<PaymentRequest[]> {
  const rows = await fetchTable("payment_requests", mapPaymentRequest, []);
  return rows.slice().sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
}

/** Pengajuan perjalanan dinas, terbaru dulu. Cakupan ditentukan RLS. */
export async function getTravelRequests(): Promise<TravelRequest[]> {
  const rows = await fetchTable("travel_requests", mapTravelRequest, seedTravel);
  return rows.slice().sort((a, b) => b.departureDate.localeCompare(a.departureDate));
}

/** Inventaris kantor, barang terbaru dulu (kode menurun = urutan pendaftaran). */
export async function getInventoryItems(): Promise<InventoryItem[]> {
  const rows = await fetchTable("inventory_items", mapInventoryItem, seedInventory);
  // Terbaru dulu menurut waktu dibuat — kode tidak lagi satu deret (INV-…, PMA-OFC-…, PMDN-…).
  return rows.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.code.localeCompare(a.code));
}

/** Agenda surat keluar — surat terbaru dulu (tanggal surat menurun). */
export async function getOutgoingLetters(): Promise<OutgoingLetter[]> {
  const rows = await fetchTable("outgoing_letters", mapOutgoingLetter, seedLetters);
  // Terbaru dulu: tahun menurun, lalu nomor urut menurun — bukan menurut teks
  // kode, karena "0010/…" mendahului "0009/…" bila diurutkan sebagai huruf.
  return rows.slice().sort((a, b) => b.year - a.year || b.seq - a.seq);
}

/** Dokumen perusahaan, terbaru dulu (kode menurun = urutan pendaftaran). */
export async function getCompanyDocuments(): Promise<CompanyDocument[]> {
  const rows = await fetchTable("company_documents", mapCompanyDocument, seedDocuments);
  return rows.slice().sort((a, b) => b.code.localeCompare(a.code));
}

export async function getHolidays(): Promise<Holiday[]> {
  const rows = await fetchTable("holidays", mapHoliday, seedHolidays);
  return rows.slice().sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * The holiday that applies to a given employee TODAY (WITA), or null. A public
 * holiday applies to everyone; a religious holiday only to that religion. Drives
 * the clock-in "this is a holiday → swap/overtime?" prompt even on a scheduled
 * work day.
 */
export async function getHolidayToday(religion?: string | null): Promise<Holiday | null> {
  const witaToday = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Makassar",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const holidays = await getHolidays();
  return (
    holidays.find(
      (h) => h.date === witaToday && (h.type === "public" || (h.type === "religious" && h.religion === religion)),
    ) ?? null
  );
}

/** Semua kontrak (HR via RLS) untuk ditampilkan per karyawan di halaman Karyawan. */
export const getAllContracts = () => fetchTable("employee_contracts", mapContract, seedContracts);

/** Kontrak kerja satu karyawan (riwayat), terbaru dulu. */
export async function getContracts(employeeId: string): Promise<EmployeeContract[]> {
  if (!isSupabaseConfigured) {
    return seedContracts.filter((c) => c.employeeId === employeeId).sort((a, b) => b.startDate.localeCompare(a.startDate));
  }
  try {
    const supabase = await createClient();
    if (!supabase) return [];
    const { data, error } = await supabase.from("employee_contracts").select("*").eq("employee_id", employeeId);
    if (error || !data) return [];
    return data.map(mapContract).sort((a, b) => b.startDate.localeCompare(a.startDate));
  } catch {
    return [];
  }
}

/** Absensi sejak `fromDate` (YYYY-MM-DD) saja — payload jauh lebih kecil dari getAttendance(). */
export async function getAttendanceSince(fromDate: string): Promise<AttendanceRecord[]> {
  if (!isSupabaseConfigured) return seedAttendance.filter((a) => a.date >= fromDate);
  try {
    const supabase = await createClient();
    if (!supabase) return [];
    const rows = await selectAllPages((from, to) =>
      supabase.from("attendance").select("*").gte("date", fromDate).order("id").range(from, to),
    );
    return (rows ?? []).map(mapAttendance);
  } catch {
    return [];
  }
}

/**
 * Absensi pada rentang tanggal (inklusif) — dipakai Ekspor Rekap Absensi supaya
 * bulan-bulan lampau bisa diekspor tanpa memuat seluruh riwayat ke halaman.
 * RLS yang menentukan cakupannya: HR melihat semua, karyawan hanya dirinya.
 */
export async function getAttendanceBetween(from: string, to: string): Promise<AttendanceRecord[]> {
  if (!isSupabaseConfigured) {
    return seedAttendance.filter((a) => a.date >= from && a.date <= to);
  }
  try {
    const supabase = await createClient();
    if (!supabase) return [];
    const rows = await selectAllPages((a, b) =>
      supabase.from("attendance").select("*").gte("date", from).lte("date", to).order("id").range(a, b),
    );
    return (rows ?? []).map(mapAttendance);
  } catch {
    return [];
  }
}

/** Lembur DISETUJUI pada rentang tanggal — bagian "Daftar Lembur" pada ekspor. */
export async function getApprovedOvertimeBetween(
  from: string,
  to: string,
): Promise<OvertimeRequest[]> {
  if (!isSupabaseConfigured) {
    return seedOvertime.filter((o) => o.status === "approved" && o.date >= from && o.date <= to);
  }
  try {
    const supabase = await createClient();
    if (!supabase) return [];
    const { data, error } = await supabase
      .from("overtime_requests")
      .select("*")
      .eq("status", "approved")
      .gte("date", from)
      .lte("date", to);
    if (error || !data) return [];
    return (data as Row[]).map(mapOvertime);
  } catch {
    return [];
  }
}

/** Absensi SATU karyawan pada SATU periode (YYYY-MM) — untuk halaman detail slip. */
export async function getAttendanceForEmployee(
  employeeId: string,
  period: string,
): Promise<AttendanceRecord[]> {
  if (!isSupabaseConfigured) {
    return seedAttendance.filter((a) => a.employeeId === employeeId && a.date.startsWith(period));
  }
  try {
    const supabase = await createClient();
    if (!supabase) return [];
    const { data, error } = await supabase
      .from("attendance")
      .select("*")
      .eq("employee_id", employeeId)
      .gte("date", `${period}-01`)
      .lte("date", periodEnd(period));
    if (error || !data) return [];
    return (data as Row[]).map(mapAttendance);
  } catch {
    return [];
  }
}
export const getAttendance = () => fetchTable("attendance", mapAttendance, seedAttendance);

/**
 * Tanggal terakhir periode YYYY-MM. Jangan menulis `${period}-31`: Postgres
 * menolak "2026-11-31" (date out of range), kuerinya galat, dan hasilnya
 * diam-diam kosong untuk setiap bulan 30 hari dan Februari.
 */
export function periodEnd(period: string): string {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${period}-${String(last).padStart(2, "0")}`;
}

/** Absensi satu periode (YYYY-MM), cakupan sesuai RLS (HR semua, karyawan dirinya). */
export const getAttendanceForPeriod = (period: string) =>
  getAttendanceBetween(`${period}-01`, periodEnd(period));

/**
 * State clock HARI INI milik satu karyawan, untuk widget clock.
 *
 * Diambil dengan kueri bertarget (karyawan + tanggal), bukan dengan
 * menyaring seluruh tabel di aplikasi. Itulah yang dulu dilakukan, dan begitu
 * `attendance` melewati 1000 baris, baris hari ini tidak ikut terbaca: tombol
 * kembali ke "Clock In" dan jam masuk orang tertimpa ketukan berikutnya.
 */
export async function getTodayClockState(
  employeeId: string | null,
): Promise<{ todayRecord: AttendanceRecord | null; todayPending: PendingClockState | null }> {
  const empty = { todayRecord: null, todayPending: null };
  if (!employeeId) return empty;
  const today = liveToday();
  if (!isSupabaseConfigured) {
    return {
      todayRecord: seedAttendance.find((r) => r.employeeId === employeeId && r.date === today) ?? null,
      todayPending: todayPendingClock(seedClockApprovals, employeeId, today),
    };
  }
  try {
    const supabase = await createClient();
    if (!supabase) return empty;
    const [att, appr] = await Promise.all([
      supabase.from("attendance").select("*").eq("employee_id", employeeId).eq("date", today).maybeSingle(),
      supabase
        .from("clock_approval_requests")
        .select("*")
        .eq("employee_id", employeeId)
        .eq("date", today)
        .eq("status", "pending"),
    ]);
    return {
      todayRecord: att.data ? mapAttendance(att.data as Row) : null,
      todayPending: todayPendingClock(((appr.data ?? []) as Row[]).map(mapClockApproval), employeeId, today),
    };
  } catch {
    return empty;
  }
}
export const getLeaveRequestsRaw = () => fetchTable("leave_requests", mapLeave, seedLeave);
export const getLeaveBalances = () => fetchTable("leave_balances", mapBalance, seedBalances, "employee_id");
export const getDayOffInLieu = () => fetchTable("day_off_in_lieu", mapDayOff, seedDayOff);
export const getKpis = () => fetchTable("kpis", mapKpi, seedKpis);

export const mapClockApproval = (r: Row): ClockApprovalRequest => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  date: String(r.date),
  direction: r.direction as ClockApprovalRequest["direction"],
  requestedAt: String(r.requested_at),
  lat: numOrNull(r.lat),
  lng: numOrNull(r.lng),
  distanceM: numOrNull(r.distance_m),
  photoPath: (r.photo_path as string) ?? null,
  note: (r.note as string) ?? null,
  status: r.status as ClockApprovalRequest["status"],
  approver: (r.approver as string) ?? null,
  rejectionReason: (r.rejection_reason as string) ?? null,
  decidedAt: (r.decided_at as string) ?? null,
  kind: (r.kind as ClockApprovalRequest["kind"]) ?? "out_of_area",
  offDayChoice: (r.off_day_choice as ClockApprovalRequest["offDayChoice"]) ?? null,
  clockOutAt: (r.clock_out_at as string) ?? null,
});

/** Pengajuan clock di luar area, terbaru dulu (RLS: HR semua, karyawan miliknya). */
export async function getClockApprovals(): Promise<ClockApprovalRequest[]> {
  const rows = await fetchTable("clock_approval_requests", mapClockApproval, seedClockApprovals);
  return rows.slice().sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

/** Tabungan libur ledger entries, newest request first (RLS-scoped reads). */
export async function getTabunganEntries(): Promise<TabunganEntry[]> {
  const rows = await fetchTable("tabungan_libur_entries", mapTabungan, seedTabungan);
  return rows.slice().sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

export async function getLeaveRequests(): Promise<LeaveRequest[]> {
  const rows = await getLeaveRequestsRaw();
  return rows.slice().sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

export async function getOvertimeRequests(): Promise<OvertimeRequest[]> {
  const rows = await fetchTable("overtime_requests", mapOvertime, seedOvertime);
  return rows.slice().sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

/**
 * Hanya pengajuan berstatus `pending` (opsional: milik satu karyawan),
 * disaring di database. Untuk badge menu, daftar "perlu aksi", dan beranda
 * karyawan — yang tidak butuh riwayat lengkap yang terus bertambah.
 */
async function fetchPending<T extends { requestedAt: string }>(
  table: string,
  map: (r: Row) => T,
  seed: (T & { status: string; employeeId: string })[],
  employeeId?: string,
): Promise<T[]> {
  let rows: T[];
  if (!isSupabaseConfigured) {
    rows = seed.filter((r) => r.status === "pending" && (!employeeId || r.employeeId === employeeId));
  } else {
    try {
      const supabase = await createClient();
      if (!supabase) return [];
      // Builder Supabase bersifat mutable — dibuat baru untuk setiap halaman.
      const data = await selectAllPages((from, to) => {
        let q = supabase.from(table).select("*").eq("status", "pending");
        if (employeeId) q = q.eq("employee_id", employeeId);
        return q.order("id").range(from, to);
      });
      rows = (data ?? []).map(map);
    } catch {
      return [];
    }
  }
  return rows.slice().sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

export const getPendingLeaveRequests = (employeeId?: string) =>
  fetchPending("leave_requests", mapLeave, seedLeave, employeeId);
export const getPendingOvertimeRequests = (employeeId?: string) =>
  fetchPending("overtime_requests", mapOvertime, seedOvertime, employeeId);
export const getPendingClockApprovals = (employeeId?: string) =>
  fetchPending("clock_approval_requests", mapClockApproval, seedClockApprovals, employeeId);

const mapNotification = (r: Row): AppNotification => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  type: String(r.type),
  tone: (r.tone as AppNotification["tone"]) ?? "pending",
  title: String(r.title),
  body: String(r.body ?? ""),
  href: String(r.href ?? ""),
  read: Boolean(r.read),
  createdAt: String(r.created_at),
});

/** Current user's notifications (RLS-scoped to their own employee), newest first. */
export async function getNotifications(): Promise<AppNotification[]> {
  if (!isSupabaseConfigured) return [];
  try {
    const supabase = await createClient();
    if (!supabase) return [];
    const { data, error } = await supabase
      .from("notifications")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error || !data) return [];
    return data.map(mapNotification);
  } catch {
    return [];
  }
}

/**
 * Jumlah item "perlu aksi" per modul untuk pengguna ini (pending yang bisa
 * ia setujui). Dipakai untuk badge di menu navigasi. Karyawan biasa → nol.
 */
export async function getActionCounts(
  user: { permissions: string[]; employeeId: string | null } | null,
): Promise<{ leave: number; overtime: number; attendance: number }> {
  const none = { leave: 0, overtime: 0, attendance: 0 };
  if (!user) return none;
  const perms = new Set(user.permissions);
  const canApproveAll = perms.has("employees.manage");
  const canApproveLeave = canApproveAll || perms.has("leave.approve");
  const canManageAttendance = canApproveAll || perms.has("attendance.manage");
  if (!canApproveLeave && !canManageAttendance) return none;

  const t0 = performance.now();
  const [employees, leave, overtime, approvals] = await Promise.all([
    getEmployees(),
    canApproveLeave ? getPendingLeaveRequests() : Promise.resolve([]),
    canApproveLeave ? getPendingOvertimeRequests() : Promise.resolve([]),
    canManageAttendance ? getPendingClockApprovals() : Promise.resolve([]),
  ]);
  console.log(`[perf] getActionCounts ${Math.round(performance.now() - t0)}ms`);
  const me = user.employeeId ? employees.find((e) => e.id === user.employeeId) : undefined;
  const team = me?.team;
  const teamOf = new Map(employees.map((e) => [e.id, e.team]));
  // HR/admin: semua; manajer: hanya divisinya & bukan dirinya sendiri.
  const canDecide = (employeeId: string) => {
    if (canApproveAll) return true;
    if (!team) return false;
    if (employeeId === user.employeeId) return false;
    return teamOf.get(employeeId) === team;
  };

  return {
    leave: leave.filter((r) => r.status === "pending" && canDecide(r.employeeId)).length,
    overtime: overtime.filter((r) => r.status === "pending" && canDecide(r.employeeId)).length,
    attendance: approvals.filter((a) => a.status === "pending").length,
  };
}

export async function getUnreadNotifCount(): Promise<number> {
  if (!isSupabaseConfigured) return 0;
  try {
    const supabase = await createClient();
    if (!supabase) return 0;
    const { count } = await supabase
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .eq("read", false);
    return count ?? 0;
  } catch {
    return 0;
  }
}

export async function getPayrollRuns(): Promise<PayrollRun[]> {
  const rows = await fetchTable("payroll_runs", mapRun, seedRuns);
  return rows.slice().sort((a, b) => b.period.localeCompare(a.period));
}

export async function getEmployee(id: string): Promise<Employee | undefined> {
  return (await getEmployees()).find((e) => e.id === id);
}

const defaultGeofence = (label: string): TeamGeofence => ({
  label,
  lat: -8.409518,
  lng: 115.188919,
  radiusM: 50,
});

export const DEFAULT_ATTENDANCE_SETTINGS: AttendanceSettings = {
  requirePhoto: true,
  requireLocation: true,
  geofences: {
    factory: defaultGeofence("Pabrik · Bali"),
    farm: defaultGeofence("Kebun · Bali"),
    office: defaultGeofence("Kantor · Bali"),
  },
};

export async function getAttendanceSettings(): Promise<AttendanceSettings> {
  if (!isSupabaseConfigured) return DEFAULT_ATTENDANCE_SETTINGS;
  try {
    const supabase = await createClient();
    if (!supabase) return DEFAULT_ATTENDANCE_SETTINGS;
    const [{ data: s }, { data: g }] = await Promise.all([
      supabase.from("attendance_settings").select("*").eq("id", 1).maybeSingle(),
      supabase.from("team_geofences").select("*"),
    ]);
    const geofences: Record<Team, TeamGeofence> = {
      factory: defaultGeofence("Pabrik · Bali"),
      farm: defaultGeofence("Kebun · Bali"),
      office: defaultGeofence("Kantor · Bali"),
    };
    for (const row of g ?? []) {
      const team = String(row.team) as Team;
      if (team in geofences) {
        geofences[team] = {
          label: String(row.label),
          lat: n(row.lat),
          lng: n(row.lng),
          radiusM: n(row.radius_m),
        };
      }
    }
    return {
      requirePhoto: s ? Boolean(s.require_photo) : true,
      requireLocation: s ? Boolean(s.require_location) : true,
      geofences,
    };
  } catch {
    return DEFAULT_ATTENDANCE_SETTINGS;
  }
}

// Roles stay seed-backed (admin-config UI; mirrored in the `roles` table).
export function getRoles() {
  return roles;
}

// System users are seed-derived, but the *role assignment* is read live from
// `profiles.role_id` when Supabase is configured so reassignments persist.
export async function getSystemUsers() {
  if (!isSupabaseConfigured) return systemUsers;
  try {
    const supabase = await createClient();
    if (!supabase) return systemUsers;
    const [{ data: profs }, { data: emps }] = await Promise.all([
      supabase.from("profiles").select("employee_id, role_id"),
      supabase.from("employees").select("id, email, status"),
    ]);
    if (!profs || !emps) return systemUsers;
    const roleByEmp = new Map<string, string>();
    for (const r of profs as Row[]) {
      // A linked account always has at least the default "Karyawan" role.
      if (r.employee_id) roleByEmp.set(String(r.employee_id), r.role_id ? String(r.role_id) : "role-employee");
    }
    if (roleByEmp.size === 0) return systemUsers;
    // Build the user list straight from the real employees that have an account.
    return (emps as Row[])
      .filter((e) => roleByEmp.has(String(e.id)))
      .map((e) => ({
        id: `u-${String(e.id)}`,
        employeeId: String(e.id),
        email: String(e.email ?? ""),
        roleId: roleByEmp.get(String(e.id))!,
        status: (e.status === "inactive" ? "suspended" : "active") as UserStatus,
        lastActive: "",
      }));
  } catch {
    return systemUsers;
  }
}

/**
 * All login accounts + their super-admin flag, for the super-admin management
 * page. Uses the service-role client (server-only) so it can read auth emails
 * and every profile; callers MUST gate this behind a super-admin check.
 */
export async function getSuperAdminAccounts(): Promise<SuperAdminAccount[]> {
  if (!isSupabaseConfigured) {
    // Demo: show seed people; the root is a live-only concept.
    return seedEmployees
      .filter((e) => e.email)
      .map((e) => ({ id: `seed-${e.id}`, employeeId: e.id, name: e.name, email: e.email!, isSuperAdmin: false, isRoot: false }));
  }
  const admin = createAdminClient();
  if (!admin) return [];
  const [{ data: profs }, { data: emps }, usersRes] = await Promise.all([
    admin.from("profiles").select("id, employee_id, is_super_admin"),
    admin.from("employees").select("id, name"),
    admin.auth.admin.listUsers({ page: 1, perPage: 200 }),
  ]);
  const emailById = new Map<string, string>();
  for (const u of usersRes.data?.users ?? []) emailById.set(u.id, (u.email ?? "").toLowerCase());
  const nameByEmp = new Map<string, string>();
  for (const e of (emps ?? []) as Row[]) nameByEmp.set(String(e.id), String(e.name));
  return ((profs ?? []) as Row[])
    .map((p) => {
      const email = emailById.get(String(p.id)) ?? "";
      const employeeId = p.employee_id ? String(p.employee_id) : null;
      const name = (employeeId && nameByEmp.get(employeeId)) || email || "—";
      return {
        id: String(p.id),
        employeeId,
        name,
        email,
        isSuperAdmin: p.is_super_admin === true,
        isRoot: email === SUPER_ADMIN_EMAIL,
      };
    })
    .sort((a, b) => Number(b.isSuperAdmin) - Number(a.isSuperAdmin) || a.name.localeCompare(b.name));
}

// ---- Pure compute helpers ----
export interface AttendanceRecap {
  employeeId: string;
  workingDays: number;
  presentDays: number;
  lateDays: number;
  absentDays: number;
  leaveDays: number;
  sickDays: number;
  totalLateMinutes: number;
  totalOvertimeMinutes: number;
}

export function computeRecap(
  rows: AttendanceRecord[],
  employeeId: string,
  period: string,
): AttendanceRecap {
  const recap: AttendanceRecap = {
    employeeId, workingDays: 0, presentDays: 0, lateDays: 0, absentDays: 0,
    leaveDays: 0, sickDays: 0, totalLateMinutes: 0, totalOvertimeMinutes: 0,
  };
  for (const r of rows) {
    if (r.employeeId !== employeeId || !r.date.startsWith(period)) continue;
    if (r.status === "off" || r.status === "holiday") continue;
    recap.workingDays++;
    recap.totalLateMinutes += r.lateMinutes;
    recap.totalOvertimeMinutes += r.overtimeMinutes;
    switch (r.status) {
      case "present": recap.presentDays++; break;
      case "late": recap.presentDays++; recap.lateDays++; break;
      case "absent": recap.absentDays++; break;
      case "leave": recap.leaveDays++; break;
      case "sick": recap.sickDays++; break;
    }
  }
  return recap;
}

/** Jam kerja terjadwal per hari dari range jam (workStart–workEnd). */
function scheduledHoursPerDay(employee: Employee): number {
  const toMin = (t?: string) => {
    const m = /^(\d{2}):(\d{2})$/.exec(t ?? "");
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const start = toMin(employee.workStart);
  const end = toMin(employee.workEnd);
  if (start == null || end == null || end <= start) return 8;
  return (end - start) / 60;
}

/**
 * Gaji bersih sederhana: pokok + tunjangan + lembur (dari modul Lembur yang
 * DISETUJUI pada periode itu) − potongan ketidakhadiran. Tanpa BPJS/PPh.
 *
 * Part-time: pokok = upah/jam × jam terjadwal (range jam) × hari hadir.
 * Tidak ada potongan absen/cuti tanpa gaji — tidak kerja = tidak dibayar.
 */
export function buildPayslip(
  employee: Employee,
  period: string,
  runId: string,
  periodRows: AttendanceRecord[],
  overtime: OvertimeRequest[] = [],
  leave: LeaveRequest[] = [],
): Payslip {
  const recap = computeRecap(periodRows, employee.id, period);
  const ot = overtime.filter((o) => o.employeeId === employee.id && o.status === "approved" && o.date.startsWith(period));
  const overtimePay = ot.reduce((s, o) => s + o.amount, 0);
  const overtimeHours = Math.round(ot.reduce((s, o) => s + o.hours, 0) * 10) / 10;

  if (employee.contractType === "parttime") {
    const hourlyRate = employee.hourlyRate ?? 0;
    const paidHours = Math.round(scheduledHoursPerDay(employee) * recap.presentDays * 10) / 10;
    const basePay = Math.round(hourlyRate * paidHours);
    const grossPay = basePay + employee.allowance + overtimePay;
    return {
      id: `${runId}-${employee.id}`, runId, employeeId: employee.id, period,
      workingDays: recap.workingDays, presentDays: recap.presentDays,
      baseSalary: basePay, allowance: employee.allowance,
      hourlyRate, paidHours,
      overtimePay, overtimeHours, absenceDeduction: 0,
      unpaidLeaveDays: 0, unpaidLeaveDeduction: 0, grossPay, netPay: grossPay,
    };
  }

  const dailyRate = recap.workingDays > 0 ? employee.baseSalary / recap.workingDays : 0;
  const absenceDeduction = Math.round(dailyRate * recap.absentDays);
  // Unpaid leave: approved 'unpaid' requests in this period, docked at the
  // standard daily rate of baseSalary / 21 (avg. working days per month).
  const unpaidLeaveDays = leave
    .filter((l) => l.employeeId === employee.id && l.type === "unpaid" && l.status === "approved" && l.startDate.startsWith(period))
    .reduce((s, l) => s + l.days, 0);
  const unpaidLeaveDeduction = Math.round((employee.baseSalary / 21) * unpaidLeaveDays);
  const grossPay = employee.baseSalary + employee.allowance + overtimePay;
  const netPay = grossPay - absenceDeduction - unpaidLeaveDeduction;
  return {
    id: `${runId}-${employee.id}`, runId, employeeId: employee.id, period,
    workingDays: recap.workingDays, presentDays: recap.presentDays,
    baseSalary: employee.baseSalary, allowance: employee.allowance,
    overtimePay, overtimeHours, absenceDeduction, unpaidLeaveDays, unpaidLeaveDeduction, grossPay, netPay,
  };
}

export async function getPayslipsForRun(runId: string, period: string): Promise<Payslip[]> {
  const [emps, periodRows, overtime, leave] = await Promise.all([
    getEmployees(),
    getAttendanceForPeriod(period),
    getOvertimeRequests(),
    getLeaveRequests(),
  ]);
  return emps.filter((e) => e.status === "active").map((e) => buildPayslip(e, period, runId, periodRows, overtime, leave));
}

// ---- Dashboard aggregate ----
export interface DashboardStats {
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
  byTeam: { team: string; count: number }[];
}

export interface DashboardData {
  stats: DashboardStats;
  trend: { date: string; present: number; late: number; absent: number }[];
  today: { record: AttendanceRecord; employee: Employee }[];
  pending: { request: LeaveRequest; employee?: Employee }[];
}

export async function getDashboardData(): Promise<DashboardData> {
  const t0 = performance.now();
  // Live (Supabase) → tanggal WITA nyata; seed/demo → konstanta beku. Tanpa ini,
  // dashboard live selalu menampilkan "hari ini" versi demo dan absensi hari
  // berjalan tak pernah muncul.
  const todayStr = liveToday();
  const period = livePeriod();
  // Jendela fetch = yang paling awal dari (awal bulan berjalan) atau (13 hari lalu),
  // supaya tren 14-hari tetap utuh saat melintasi batas bulan (mis. awal Juli masih
  // menampilkan ekor akhir Juni). Statistik "hari ini"/"bulan ini" tetap difilter
  // ketat di bawah, jadi jendela yang lebih lebar tidak mencemari angka bulanan.
  const monthStart = `${period}-01`;
  const trendStart = addDaysStr(todayStr, -13);
  const fetchFrom = trendStart < monthStart ? trendStart : monthStart;
  const [employees, attendanceRows, leave, dayOff, overtime] = await Promise.all([
    getEmployees(),
    getAttendanceSince(fetchFrom),
    getLeaveRequests(),
    getDayOffInLieu(),
    getOvertimeRequests(),
  ]);
  const tFetch = performance.now();
  const empMap = new Map(employees.map((e) => [e.id, e]));
  const active = employees.filter((e) => e.status === "active");
  const todayRows = attendanceRows.filter((r) => r.date === todayStr);
  const monthRows = attendanceRows.filter((r) => r.date.startsWith(period));

  const presentToday = todayRows.filter((r) => r.status === "present" || r.status === "late").length;
  const lateToday = todayRows.filter((r) => r.status === "late").length;
  const onLeaveToday = todayRows.filter((r) => r.status === "leave" || r.status === "sick").length;
  const absentToday = todayRows.filter((r) => r.status === "absent").length;
  const scheduledToday = todayRows.filter((r) => r.status !== "off" && r.status !== "holiday").length;
  const overtimeMin = monthRows.reduce((s, r) => s + r.overtimeMinutes, 0);

  const periodRows = monthRows;
  const payrollNet = active.reduce(
    (s, e) => s + buildPayslip(e, period, "pr-" + period, periodRows, overtime, leave).netPay,
    0,
  );

  const teams = ["factory", "farm", "office"] as const;
  const byTeam = teams.map((t) => ({ team: t, count: active.filter((e) => e.team === t).length }));

  const stats: DashboardStats = {
    totalEmployees: employees.length,
    activeEmployees: active.length,
    presentToday, lateToday, onLeaveToday, absentToday,
    pendingLeave: leave.filter((l) => l.status === "pending").length,
    pendingSwap: dayOff.filter((d) => d.status === "pending").length,
    attendanceRate: scheduledToday > 0 ? Math.round((presentToday / scheduledToday) * 100) : 0,
    overtimeHoursMonth: Math.round(overtimeMin / 60),
    payrollNetMonth: payrollNet,
    byTeam,
  };

  // 14-day trend
  const map = new Map<string, { present: number; late: number; absent: number }>();
  for (const r of attendanceRows) {
    if (r.status === "off") continue;
    const cur = map.get(r.date) ?? { present: 0, late: 0, absent: 0 };
    if (r.status === "present") cur.present++;
    else if (r.status === "late") { cur.present++; cur.late++; }
    else if (r.status === "absent") cur.absent++;
    map.set(r.date, cur);
  }
  const trend = Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-14)
    .map(([date, v]) => ({ date, ...v }));

  const today = todayRows
    .filter((r) => r.status !== "off" && empMap.has(r.employeeId))
    .slice(0, 6)
    .map((record) => ({ record, employee: empMap.get(record.employeeId)! }));

  const pending = leave
    .filter((l) => l.status === "pending")
    .slice(0, 4)
    .map((request) => ({ request, employee: empMap.get(request.employeeId) }));

  console.log(`[perf] getDashboardData fetch=${Math.round(tFetch - t0)}ms total=${Math.round(performance.now() - t0)}ms attRows=${attendanceRows.length}`);
  return { stats, trend, today, pending };
}

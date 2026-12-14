/** The signed-in user, as the API's `me` operation returns it. */
export interface Me {
  id: string;
  email: string;
  name: string;
  roleId: string | null;
  roleName: string;
  permissions: string[];
  employeeId: string | null;
  team: string | null;
  isSuperAdmin: boolean;
}

/** Synthetic permission carried by super admins. */
export const SUPERADMIN_PERM = "superadmin";

/**
 * Whether the user holds a permission. A super admin passes every check, as in
 * the database (`has_perm()` also reads `profiles.is_super_admin`).
 */
export function can(me: Me | null | undefined, permission: string): boolean {
  if (!me) return false;
  if (me.isSuperAdmin || me.permissions.includes(SUPERADMIN_PERM)) return true;
  return me.permissions.includes(permission);
}


// ---- Shared with the Next.js app (src/lib/types.ts) ----

export type EmployeeStatus = "active" | "inactive";

export type AttendanceStatus =
  | "present"
  | "late"
  | "absent"
  | "leave"
  | "sick"
  | "off"
  | "holiday";

export type RequestStatus = "pending" | "approved" | "rejected";

export type PayrollStatus = "draft" | "processing" | "approved" | "paid";

export type PaymentDept =
  | "finance" | "hr_ga" | "sales" | "farm" | "factory"
  | "it_creative" | "purchasing" | "ceo" | "marketing";

export type PaymentKind =
  | "petty_cash" | "office_general" | "production" | "farm_maintenance" | "marketing"
  | "transportation" | "meals_entertainment" | "popup_market" | "other";

/**
 * Jalur pengajuan pembayaran, dipilih SEBELUM mengisi form:
 *  · biasa — langsung tercatat, siap dibayar Finance.
 *  · dinas — persetujuan dua tahap (Ops/GA → Finance) dulu, baru siap dibayar.
 * Isian formulirnya sama persis untuk keduanya.
 */
export type PaymentFlow = "biasa" | "dinas";

/**
 * Status persetujuan. Pengajuan pembayaran TIDAK memakai antrean persetujuan
 * (selalu `approved`); kolom ini disimpan untuk arsip riwayat.
 */
export type PaymentApprovalStatus = "waiting_ops" | "waiting_finance" | "approved" | "rejected";

export interface PaymentRequest {
  id: string;
  employeeId: string | null;
  department: PaymentDept;
  requesterName: string;
  email: string;
  kind: PaymentKind;
  /** Diisi hanya saat kind = 'other'. */
  kindOther?: string | null;
  /** Tanggal invoice (YYYY-MM-DD). Default hari ini saat form dibuka. */
  invoiceDate: string;
  /** Deskripsi saja — bukan lagi gabungan tiga bagian. */
  description: string;
  /** Nama vendor / penerima pembayaran. */
  vendorName?: string | null;
  totalAmount: number;
  /** Path faktur di bucket privat `payment-files` (maks 10). */
  invoicePaths: string[];
  /** Bukti persetujuan atasan — wajib, seperti form aslinya. */
  approvalPath: string;
  dueDate?: string | null;
  moreDetails?: string | null;
  submittedAt: string;
  flow: PaymentFlow;
  /** Alasan penolakan yang memicu revisi (jalur dinas). */
  revisionNote?: string | null;
  /** Ditandai lunas oleh Finance/HR (menggantikan "Finance Remarks" di sheet lama). */
  paidAt?: string | null;
  paidBy?: string | null;
  /** Dibayar lewat apa, mis. "BLU PC", "HANA", "BCA". */
  paidNote?: string | null;
  approvalStatus: PaymentApprovalStatus;
  opsApprover?: string | null;
  opsApprovedAt?: string | null;
  financeApprover?: string | null;
  financeApprovedAt?: string | null;
  rejectedBy?: string | null;
  rejectedAt?: string | null;
  rejectionReason?: string | null;
}

// ---- Attendance (copied from src/lib/types.ts) ----

export interface AttendanceRecord {
  id: string;
  employeeId: string;
  date: string; // YYYY-MM-DD
  shiftId?: string | null;
  clockIn?: string | null; // ISO
  clockOut?: string | null; // ISO
  status: AttendanceStatus;
  lateMinutes: number;
  overtimeMinutes: number;
  source: "biometric" | "mobile" | "manual" | "web";
  // Geofence + selfie evidence (mobile self clock-in/out)
  clockInLat?: number | null;
  clockInLng?: number | null;
  clockInDistanceM?: number | null;
  clockInPhoto?: string | null; // storage path in `attendance-selfies`
  clockOutLat?: number | null;
  clockOutLng?: number | null;
  clockOutDistanceM?: number | null;
  clockOutPhoto?: string | null;
  /** Saat clock-in di hari libur: 'swap' (tukar→tabungan) / 'overtime' (lembur). */
  offDayChoice?: "swap" | "overtime" | null;
  /** True = waktu ketukan perangkat ditolak; jam ini memakai jam server. */
  clockInAdjusted?: boolean;
  clockOutAdjusted?: boolean;
  /** A1: why the employee was late (the approved out-of-area note, or given after a late clock-in). */
  lateReason?: string | null;
  /** A3: changed after it was first written (status or times); the originals are kept in the trail. */
  corrected?: boolean;
}

export type Team = "factory" | "farm" | "office";

/** A clock-in geofence for one division (team). */
export interface TeamGeofence {
  label: string;
  lat: number;
  lng: number;
  radiusM: number;
}

export interface AttendanceSettings {
  requirePhoto: boolean;
  requireLocation: boolean;
  /** Per-division geofences — clock-in/out is validated against the employee's team. */
  geofences: Record<Team, TeamGeofence>;
  /** A1: a late clock-in asks the employee for a reason. */
  lateReasonRequired?: boolean;
}

/* ============================================================
   Pengajuan Pembayaran / Reimbursement
   ============================================================ */

/**
 * Pengajuan clock-in/out di LUAR area kantor — butuh konfirmasi HR.
 * Saat disetujui, absensi ditulis memakai requested_at (momen clock asli).
 */
export interface ClockApprovalRequest {
  id: string;
  employeeId: string;
  date: string; // YYYY-MM-DD
  direction: "in" | "out";
  requestedAt: string; // ISO — momen clock sebenarnya
  lat?: number | null;
  lng?: number | null;
  distanceM?: number | null;
  photoPath?: string | null;
  note?: string | null; // catatan opsional dari karyawan untuk HR
  status: RequestStatus;
  approver?: string | null;
  /** Alasan penolakan dari HR — ditampilkan ke karyawan pengaju. */
  rejectionReason?: string | null;
  decidedAt?: string | null;
  /** 'out_of_area' = clock di luar geofence; 'off_day' = kerja di hari libur. */
  kind: "out_of_area" | "off_day";
  /** Untuk off_day: 'swap' (→tabungan) / 'overtime' (→lembur). */
  offDayChoice?: "swap" | "overtime" | null;
  /** Jam pulang yang dikirim selagi pengajuan off_day masih menunggu. */
  clockOutAt?: string | null;
}

export type Religion = "islam" | "kristen" | "katolik" | "hindu" | "buddha" | "konghucu";

/** Employment contract type: PKWT (fixed-term), PKWTT (permanent), part-time (paid hourly). */
export type ContractType = "pkwt" | "pkwtt" | "parttime";

export interface Employee {
  id: string;
  nik: string; // employee number
  name: string;
  email: string;
  phone: string;
  team: Team;
  position: string;
  status: EmployeeStatus;
  joinDate: string;
  endDate?: string | null;
  baseSalary: number; // monthly gross base
  allowance: number; // fixed monthly allowances
  religion?: Religion | null;
  birthPlace?: string | null; // tempat lahir (from KTP)
  dateOfBirth?: string | null; // YYYY-MM-DD — tanggal lahir (from KTP)
  ktpAddress?: string | null; // alamat sesuai KTP
  ktpNik?: string | null; // 16-digit national ID (KTP), distinct from `nik` (employee number)
  ktpPhotoPath?: string | null; // KTP scan in the private `ktp-photos` bucket
  npwp?: string | null;
  bpjsKes: boolean;
  bpjsTk: boolean;
  bankName: string;
  bankAccount: string;
  location: "Factory · Bali" | "Farm · Bali" | "Office · Bali" | "Field";
  workStart?: string; // "HH:MM" — scheduled clock-in (WITA), set by HR
  workEnd?: string; // "HH:MM" — scheduled clock-out (WITA)
  /** Hari kerja (0=Min..6=Sab). Default Senin–Jumat. Menentukan hadir/alpa & hari libur. */
  workDays: number[];
  /** Template jadwal yang sedang diikuti (null = jadwal kustom). */
  scheduleTemplateId?: string | null;
  /** False = jadwal belum pernah diatur HR (masih default) → tampil badge di menu Jadwal. */
  scheduleSet?: boolean;
  /** Direct supervisor (employee id); null = top of their division. Drives the org tree. */
  managerId?: string | null;
  /** Employment contract type — governs overtime pay (PKWT/part-time flat, PKWTT 1.5×/2×). */
  contractType?: ContractType;
  /** Upah per jam (Rp) — hanya dipakai saat contractType = 'parttime'. */
  hourlyRate?: number;
}

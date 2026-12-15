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
  /** Profile photo in the `avatars` bucket. */
  avatarPath?: string | null;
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
  /** Foto profil di bucket `avatars` (migration 0112). */
  avatarPath?: string | null;
  /** Ulang tahun "MM-DD" (tanpa tahun), untuk kartu kenalan di Struktur Organisasi. */
  birthDay?: string | null;
}

// ---- Rest of the Next.js app's types (src/lib/types.ts), for the remaining modules ----

export type Role = "admin" | "hr" | "manager" | "employee";

/** Hari libur: 'public' = semua off; 'religious' = hanya karyawan seagama off. */
export interface Holiday {
  id: string;
  date: string; // YYYY-MM-DD
  name: string;
  type: "public" | "religious";
  religion?: Religion | null; // diisi saat type='religious'
}

/** Satu kontrak kerja dalam riwayat karyawan. */
export interface EmployeeContract {
  id: string;
  employeeId: string;
  type: "probation" | "pkwt" | "pkwtt" | "magang" | "harian" | "parttime";
  startDate: string;
  endDate?: string | null; // null = berkelanjutan
  status: "active" | "ended";
  note?: string | null;
  docPath?: string | null; // signed contract document in the private `contract-docs` bucket
}

/** Pola jadwal kerja yang bisa diterapkan ke banyak karyawan sekaligus. */
export interface ScheduleTemplate {
  id: string;
  name: string;
  workDays: number[]; // 0=Min..6=Sab
  workStart: string; // "HH:MM"
  workEnd: string; // "HH:MM"
}

export interface Shift {
  id: string;
  name: string;
  team: Team;
  startTime: string; // "07:00"
  endTime: string; // "15:00"
  breakMinutes: number;
  overtimeAfter: string; // "15:00"
  color: string;
}

export interface ShiftAssignment {
  id: string;
  employeeId: string;
  shiftId: string;
  date: string;
}

export type LeaveType = "annual" | "sick" | "unpaid" | "tukar-libur" | "company";

export interface LeaveRequest {
  id: string;
  employeeId: string;
  type: LeaveType;
  startDate: string;
  endDate: string;
  days: number;
  reason: string;
  status: RequestStatus;
  approver?: string | null;
  /** Why the request was rejected — written by the approver, shown to the requester. */
  rejectionReason?: string | null;
  /** Dual approval: manager (atasan) approves first, then HR finalises. */
  managerApprover?: string | null;
  managerApprovedAt?: string | null;
  hrApprover?: string | null;
  hrApprovedAt?: string | null;
  requestedAt: string;
  /** Storage path of the optional proof file (image/PDF); null when none. */
  proofPath?: string | null;
  /** Alasan penolakan yang memicu revisi ini — konteks bagi penyetuju saat
   *  pengajuan dikirim ulang. Kosong pada kiriman pertama. */
  revisionNote?: string | null;
}

export interface OvertimeRequest {
  id: string;
  employeeId: string;
  date: string; // YYYY-MM-DD
  startTime: string; // "HH:MM"
  endTime: string; // "HH:MM"
  hours: number; // duration in hours (decimal)
  reason: string;
  ratePerHour: number; // baseSalary / 20 / 8, snapshotted at request time
  amount: number; // total pay per contract type (PKWT/part-time flat; PKWTT 1.5×/2×)
  /** Contract type snapshotted at request time, so `amount` stays explainable. */
  contractType?: ContractType;
  status: RequestStatus; // approval flow
  approver?: string | null;
  /** Why the request was rejected — written by the approver, shown to the requester. */
  rejectionReason?: string | null;
  /** Dual approval: manager (atasan) approves first, then HR finalises. */
  managerApprover?: string | null;
  managerApprovedAt?: string | null;
  hrApprover?: string | null;
  hrApprovedAt?: string | null;
  proofPath?: string | null;
  requestedAt: string;
  /** Alasan penolakan yang memicu revisi ini (lihat LeaveRequest). */
  revisionNote?: string | null;
}

export type NotifTone = "approved" | "rejected" | "paid" | "pending";

export interface AppNotification {
  id: string;
  employeeId: string;
  type: string;
  tone: NotifTone;
  title: string;
  body: string;
  href: string;
  read: boolean;
  createdAt: string;
}

export interface LeaveBalance {
  employeeId: string;
  annualQuota: number;
  annualUsed: number;
  sickUsed: number;
  /** Tabungan libur — saved leave/day-off bank (in days). */
  tabunganLibur: number;
}

/** Day-off in lieu / swap day for the factory. @deprecated — superseded by TabunganEntry. */
export interface DayOffInLieu {
  id: string;
  employeeId: string;
  workedDate: string; // worked on a rest day / holiday
  offDate: string; // taking the day off instead
  reason: string;
  status: RequestStatus;
}

/** Direction of a tabungan libur ledger entry. */
export type TabunganKind = "deposit" | "withdrawal";

/**
 * One movement in an employee's tabungan libur (saved day-off bank).
 * `deposit` adds days (earned by working a rest day / outside hours),
 * `withdrawal` spends them (taking a saved day off). The cached balance on
 * LeaveBalance.tabunganLibur is the sum of all approved entries.
 */
export interface TabunganEntry {
  id: string;
  employeeId: string;
  kind: TabunganKind;
  days: number; // magnitude in days (always > 0)
  eventDate: string; // worked_date (deposit) or off_date (withdrawal)
  reason: string;
  source: "manual" | "attendance"; // 'attendance' = auto-created from a rest-day clock-in
  sourceId?: string | null; // attendance record id when source='attendance'
  status: RequestStatus;
  approver?: string | null;
  /** Alasan penolakan dari HR — ditampilkan ke karyawan pengaju. */
  rejectionReason?: string | null;
  proofPath?: string | null;
  requestedAt: string;
  decidedAt?: string | null;
}

export interface PayrollRun {
  id: string;
  period: string; // YYYY-MM
  status: PayrollStatus;
  createdAt: string;
  paidAt?: string | null;
  employeeCount: number;
}

// Payroll sederhana: net = pokok + tunjangan + lembur − potongan absen.
// Lembur (dari modul Lembur yang disetujui) DISATUKAN ke gaji. Tanpa BPJS/PPh.
export interface Payslip {
  id: string;
  runId: string;
  employeeId: string;
  period: string;
  workingDays: number;
  presentDays: number;
  baseSalary: number;
  allowance: number;
  /** Part-time saja: upah per jam yang dipakai (snapshot saat slip dihitung). */
  hourlyRate?: number;
  /** Part-time saja: total jam dibayar = jam terjadwal (range jam) × hari hadir. */
  paidHours?: number;
  overtimePay: number;
  overtimeHours: number;
  absenceDeduction: number;
  /** Days of approved unpaid leave in the period. */
  unpaidLeaveDays: number;
  /** Deduction for unpaid leave = round(baseSalary / 21 × unpaidLeaveDays). */
  unpaidLeaveDeduction: number;
  grossPay: number; // pokok + tunjangan + lembur
  netPay: number; // grossPay − potongan absen − potongan cuti tanpa gaji
}

export type TravelTransport = "company_vehicle" | "flight" | "train" | "other";

export interface TravelRequest {
  id: string;
  employeeId: string;
  /** Jabatan saat pengajuan (snapshot) — riwayat tetap benar setelah promosi. */
  jobTitle: string;

  purpose: string;
  destination: string;
  departureDate: string; // YYYY-MM-DD
  returnDate: string; // YYYY-MM-DD
  /** Dihitung server dari kedua tanggal (inklusif) — bukan diketik pengaju. */
  durationDays: number;
  transport: TravelTransport;
  /** Diisi hanya saat transport = 'other'. */
  transportOther?: string | null;
  accommodationRequired: boolean;
  accommodationDetails?: string | null;

  costTransport: number;
  costAccommodation: number;
  costPerDiem: number;
  costOther: number;
  /** Dihitung server = jumlah keempat komponen di atas. */
  costTotal: number;

  advanceRequired: boolean;
  advanceAmount: number;

  remarks?: string | null;
  /** Bukti persetujuan atasan di bucket privat `travel-files` — wajib untuk
   *  pengajuan baru; baris lama (sebelum fitur ini) boleh kosong. */
  approvalPath?: string | null;
  /** Pernyataan karyawan — wajib dicentang sebelum bisa dikirim. */
  confirmed: boolean;
  /** Catatan penyetuju saat pengajuan DIKEMBALIKAN untuk diperbaiki. Kosong
   *  begitu pengaju mengirim ulang. Berbeda dari rejectionReason (final). */
  revisionNote?: string | null;

  status: RequestStatus;
  approver?: string | null;
  rejectionReason?: string | null;
  managerApprover?: string | null;
  managerApprovedAt?: string | null;
  hrApprover?: string | null;
  hrApprovedAt?: string | null;
  requestedAt: string;
}

/* ============================================================
   Inventaris kantor
   ============================================================ */

/** Entitas pemilik aset (sesuai register aset keuangan). */
export type InventoryCompany = "PMA" | "PMDN";

/** Kode kategori aset baku — ikut sheet register aset. */
export type InventoryCategory =
  | "LND"
  | "VEH"
  | "FMT"
  | "MCH"
  | "OFC"
  | "FUR"
  | "ELC"
  | "LVS"
  | "BIO"
  | "OTH";

/** Kondisi fisik barang. */
export type InventoryCondition = "baik" | "perlu_servis" | "rusak" | "hilang";

/** Status pemakaian barang. */
export type InventoryStatus = "tersedia" | "dipakai" | "perawatan" | "pensiun";

export interface InventoryItem {
  id: string;
  /** Kode aset unik yang dibuat database (PMA-OFC-0001; data lama INV-0001). Inilah isi QR-nya. */
  code: string;
  name: string;
  company: InventoryCompany;
  category: InventoryCategory;
  brand?: string | null;
  serialNo?: string | null;
  quantity: number;
  unit: string; // unit, pcs, box, set, rim…
  condition: InventoryCondition;
  status: InventoryStatus;
  location?: string | null;
  /** Penanggung jawab barang (employee id); null = belum dipegang siapa pun. */
  assignedTo?: string | null;
  purchaseDate?: string | null; // YYYY-MM-DD
  purchasePrice: number;
  /** Foto barang di bucket privat `inventory-photos`. */
  photoPath?: string | null;
  note?: string | null;
  createdAt: string;
  updatedAt: string;
}

/* ============================================================
   Dokumen perusahaan
   ============================================================ */

export type DocumentCategory =
  | "legal"
  | "perizinan"
  | "kontrak"
  | "keuangan"
  | "pajak"
  | "sdm"
  | "sop"
  | "sertifikat"
  | "lainnya";

export interface CompanyDocument {
  id: string;
  /** Kode dokumen unik yang dibuat database (DOC-0001). */
  code: string;
  name: string;
  category: DocumentCategory;
  /** Nomor resmi dokumen (nomor akta, nomor izin, nomor kontrak…). */
  docNumber?: string | null;
  issueDate?: string | null; // YYYY-MM-DD
  /** Kosong = berlaku selamanya (mis. akta pendirian). */
  expiryDate?: string | null; // YYYY-MM-DD
  /** Berkas di bucket privat `company-documents`. */
  filePath?: string | null;
  note?: string | null;
  createdAt: string;
  updatedAt: string;
}

/* ============================================================
   Surat Keluar (agenda surat keluar)
   ============================================================ */

/** Departemen tujuan surat — menentukan singkatan pada nomornya. */
export type LetterDept = "hr_ga" | "sales" | "finance" | "farm" | "factory";

export interface OutgoingLetter {
  id: string;
  /** Nomor surat resmi utuh, mis. "0001/HRD-TRM/VIII/2026". Dibuat database. */
  code: string;
  department: LetterDept;
  /** Bagian penyusun kode — dipakai untuk menyaring & mengurutkan. */
  seq: number;
  year: number;
  month: number;
  /** Nama penerbit nomor; kosong bila akunnya sudah dihapus. */
  createdByName?: string | null;
  createdAt: string;
  /** Judul surat yang diisi saat diarsipkan. */
  title?: string | null;
  /** Foto surat fisik di bucket privat `letter-files` (`<id>/<uuid>.<ext>`). */
  photoPath?: string | null;
}

export interface Kpi {
  id: string;
  employeeId: string;
  metric: string;
  period: string;
  target: number;
  actual: number;
  unit: string;
  weight: number; // %
}

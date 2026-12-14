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

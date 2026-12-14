import { useMemo, useState } from "react";
import { useRouter } from "@/lib/router";
import { ArrowDownToLine, ArrowUpFromLine, Check, ExternalLink, FileText, History, Loader2, Paperclip, Pencil, PiggyBank, Plus, X } from "lucide-react";
import type { Employee, LeaveBalance, LeaveRequest, LeaveType, RequestStatus, TabunganEntry, Team } from "@/lib/types";
import { TEAM_META } from "@/lib/constants";
import { leaveHistory, type LeavePeriod } from "@/lib/leave-policy";
import type { ApprovalAction } from "@/lib/approval";
import { activeOptions } from "@/lib/directory";
import { ApprovalStatus } from "@/components/ui/approval-status";
import { RejectDialog } from "@/components/ui/reject-dialog";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RevisionBanner } from "@/components/ui/revision-banner";
import { prepareFileForBucket } from "@/lib/upload";
import { apiErrorMessage } from "@/lib/api-error";
import { cn, formatDate, formatTime } from "@/lib/utils";
import { useLocale } from "@/components/layout/locale-context";
import type { Locale } from "@/lib/i18n";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";
import { ScopeTabs, defaultScopeFor, scopeOptionsFor, inScope, type Scope } from "@/components/ui/scope-tabs";
import { useStickyTab } from "@/lib/use-sticky-tab";
import { useToast } from "@/components/ui/toast";

const LEAVE_LABEL: Record<Locale, Record<LeaveType, string>> = {
  id: {
    annual: "Cuti tahunan",
    sick: "Sakit",
    unpaid: "Tanpa gaji",
    "tukar-libur": "Tukar libur",
    company: "Cuti perusahaan",
  },
  en: {
    annual: "Annual leave",
    sick: "Sick",
    unpaid: "Unpaid",
    "tukar-libur": "Day-off swap",
    company: "Company leave",
  },
};

const STR: Record<
  Locale,
  {
    decideFailed: string;
    approvedToast: string;
    rejectedToast: string;
    partialApproved: string;
    connectionError: string;
    requestSent: string;
    tabRequests: string;
    tabBalances: string;
    requestLeave: string;
    emptyRequests: string;
    days: (n: number) => string;
    viewProof: string;
    approve: string;
    reject: string;
    sheetTitle: string;
    sheetDesc: string;
    totalSavedAll: string;
    yourSaved: string;
    balancePerEmployee: string;
    myBalance: string;
    annualLeave: string;
    remainingOf: (remaining: number, quota: number) => string;
    notEligibleYet: string;
    viewHistory: string;
    historyTitle: string;
    myHistoryDesc: string;
    noHistory: string;
    yearLabel: (n: number) => string;
    currentPeriod: string;
    usedOf: (used: number, quota: number) => string;
    remainingDays: (n: number) => string;
    sickUsed: string;
    tabunganLibur: string;
    companyUsed: string;
    unpaidUsed: string;
    ledgerTitle: string;
    deposit: string;
    withdraw: string;
    close: string;
    viewAll: (n: number) => string;
    onlyImageOrPdf: string;
    maxFileSize: string;
    readFileFailed: string;
    pickEmployeeFirst: string;
    datesRequired: string;
    endBeforeStart: string;
    invalidProofType: string;
    proofTooLarge: string;
    proofUploadFailed: string;
    submitFailed: string;
    employee: string;
    type: string;
    start: string;
    end: string;
    reason: string;
    reasonPlaceholder: string;
    proofOptional: string;
    removeAttachment: string;
    attachImageOrPdf: string;
    proofNote: string;
    cancel: string;
    submit: string;
    detailTitle: string;
    statusLabel: string;
    requestedAtLabel: string;
    decidedByLabel: string;
    proofLabel: string;
    noProof: string;
    openInNewTab: string;
    changeDecision: string;
    setApproved: string;
    setRejected: string;
    setPending: string;
    confirmApproveTitle: string;
    confirmApproveMsg: string;
    confirmResetTitle: string;
    confirmResetMsg: string;
    reviseTitle: string;
    reviseShort: string;
    reviseDesc: string;
    revisedToast: string;
  }
> = {
  id: {
    decideFailed: "Gagal memproses. Anda hanya bisa menyetujui karyawan di divisi Anda.",
    approvedToast: "Pengajuan disetujui ✓",
    rejectedToast: "Pengajuan ditolak ✓",
    partialApproved: "Disetujui — menunggu persetujuan HR ✓",
    connectionError: "Koneksi bermasalah. Coba lagi.",
    requestSent: "Pengajuan cuti/izin terkirim ✓",
    tabRequests: "Permintaan",
    tabBalances: "Saldo & Tabungan Libur",
    requestLeave: "Ajukan Cuti/Izin",
    emptyRequests: "Belum ada pengajuan cuti/izin.",
    days: (n: number) => `${n} hari`,
    viewProof: "Lihat bukti",
    approve: "Setujui",
    reject: "Tolak",
    sheetTitle: "Ajukan Cuti / Izin",
    sheetDesc: "Buat permintaan baru",
    totalSavedAll: "Total Tabungan Libur (semua karyawan)",
    yourSaved: "Tabungan Libur Anda",
    balancePerEmployee: "Saldo Cuti per Karyawan",
    myBalance: "Saldo Cuti Saya",
    annualLeave: "Cuti tahunan",
    remainingOf: (remaining: number, quota: number) => `${remaining}/${quota} sisa`,
    notEligibleYet: "Belum berhak (< 1 thn)",
    viewHistory: "Lihat riwayat",
    historyTitle: "Riwayat Saldo Cuti",
    myHistoryDesc: "Per periode masa kerja Anda",
    noHistory: "Belum ada periode masa kerja.",
    yearLabel: (n) => `Tahun ke-${n}`,
    currentPeriod: "Berjalan",
    usedOf: (used, quota) => `${used}/${quota} terpakai`,
    remainingDays: (n) => `${n} sisa`,
    sickUsed: "Cuti sakit terpakai",
    tabunganLibur: "Tabungan libur",
    companyUsed: "Cuti perusahaan",
    unpaidUsed: "Cuti tanpa gaji",
    ledgerTitle: "Riwayat tabungan libur",
    deposit: "Setor",
    withdraw: "Cairkan",
    close: "Tutup",
    viewAll: (n: number) => `Lihat semua (${n})`,
    onlyImageOrPdf: "Hanya file gambar atau PDF yang didukung.",
    maxFileSize: "Ukuran file maksimal 5 MB.",
    readFileFailed: "Gagal membaca file.",
    pickEmployeeFirst: "Pilih karyawan dulu.",
    datesRequired: "Tanggal mulai & selesai wajib diisi.",
    endBeforeStart: "Tanggal selesai tidak boleh sebelum tanggal mulai.",
    invalidProofType: "Bukti harus berupa gambar atau PDF.",
    proofTooLarge: "Ukuran file bukti maksimal 5 MB.",
    proofUploadFailed: "Gagal mengunggah file bukti. Coba lagi.",
    submitFailed: "Gagal mengajukan. Pastikan Anda HR/admin.",
    employee: "Karyawan",
    type: "Jenis",
    start: "Mulai",
    end: "Selesai",
    reason: "Alasan",
    reasonPlaceholder: "cth. Acara keluarga…",
    proofOptional: "Bukti (opsional)",
    removeAttachment: "Hapus lampiran",
    attachImageOrPdf: "Lampirkan gambar atau PDF",
    proofNote: "Maks. 5 MB. Tidak wajib.",
    cancel: "Batal",
    submit: "Ajukan",
    detailTitle: "Detail Pengajuan",
    statusLabel: "Status",
    requestedAtLabel: "Diajukan",
    decidedByLabel: "Diputuskan oleh",
    proofLabel: "Bukti lampiran",
    noProof: "Tidak ada lampiran.",
    openInNewTab: "Buka di tab baru",
    changeDecision: "Ubah keputusan",
    setApproved: "Jadikan Disetujui",
    setRejected: "Jadikan Ditolak",
    setPending: "Kembalikan ke Menunggu",
    confirmApproveTitle: "Setujui pengajuan ini?",
    confirmApproveMsg: "Pengajuan ditandai disetujui dan saldo karyawan ikut diperbarui.",
    reviseTitle: "Revisi Pengajuan",
    reviseShort: "Revisi",
    reviseDesc: "Perbaiki datanya, lalu kirim ulang untuk ditinjau.",
    revisedToast: "Pengajuan diperbaiki & dikirim ulang ✓",
    confirmResetTitle: "Ubah keputusan?",
    confirmResetMsg: "Keputusan sebelumnya dibatalkan dan pengajuan kembali ke status menunggu.",
  },
  en: {
    decideFailed: "Failed to process. You can only approve employees in your own division.",
    approvedToast: "Request approved ✓",
    rejectedToast: "Request rejected ✓",
    partialApproved: "Approved — awaiting HR ✓",
    connectionError: "Connection problem. Please try again.",
    requestSent: "Leave request submitted ✓",
    tabRequests: "Requests",
    tabBalances: "Balance & Day-Off Savings",
    requestLeave: "Request Leave",
    emptyRequests: "No leave requests yet.",
    days: (n: number) => `${n} day${n === 1 ? "" : "s"}`,
    viewProof: "View proof",
    approve: "Approve",
    reject: "Reject",
    sheetTitle: "Request Leave",
    sheetDesc: "Create a new request",
    totalSavedAll: "Total Day-Off Savings (all employees)",
    yourSaved: "Your Day-Off Savings",
    balancePerEmployee: "Leave Balance per Employee",
    myBalance: "My Leave Balance",
    annualLeave: "Annual leave",
    remainingOf: (remaining: number, quota: number) => `${remaining}/${quota} left`,
    notEligibleYet: "Not eligible yet (< 1 yr)",
    viewHistory: "View history",
    historyTitle: "Leave Balance History",
    myHistoryDesc: "By your service-year period",
    noHistory: "No service periods yet.",
    yearLabel: (n) => `Year ${n}`,
    currentPeriod: "Current",
    usedOf: (used, quota) => `${used}/${quota} used`,
    remainingDays: (n) => `${n} left`,
    sickUsed: "Sick leave used",
    tabunganLibur: "Day-off savings",
    companyUsed: "Company leave",
    unpaidUsed: "Unpaid leave",
    ledgerTitle: "Day-off savings history",
    deposit: "Deposit",
    withdraw: "Withdraw",
    close: "Close",
    viewAll: (n: number) => `View all (${n})`,
    onlyImageOrPdf: "Only image or PDF files are supported.",
    maxFileSize: "Maximum file size is 5 MB.",
    readFileFailed: "Failed to read the file.",
    pickEmployeeFirst: "Select an employee first.",
    datesRequired: "Start & end dates are required.",
    endBeforeStart: "End date cannot be before the start date.",
    invalidProofType: "Proof must be an image or PDF.",
    proofTooLarge: "Proof file size must be at most 5 MB.",
    proofUploadFailed: "Failed to upload the proof file. Please try again.",
    submitFailed: "Failed to submit. Make sure you are HR/admin.",
    employee: "Employee",
    type: "Type",
    start: "Start",
    end: "End",
    reason: "Reason",
    reasonPlaceholder: "e.g. Family event…",
    proofOptional: "Proof (optional)",
    removeAttachment: "Remove attachment",
    attachImageOrPdf: "Attach an image or PDF",
    proofNote: "Max 5 MB. Optional.",
    cancel: "Cancel",
    submit: "Submit",
    detailTitle: "Request Details",
    statusLabel: "Status",
    requestedAtLabel: "Submitted",
    decidedByLabel: "Decided by",
    proofLabel: "Attached proof",
    noProof: "No attachment.",
    openInNewTab: "Open in new tab",
    changeDecision: "Change decision",
    setApproved: "Set Approved",
    setRejected: "Set Rejected",
    setPending: "Back to Pending",
    confirmApproveTitle: "Approve this request?",
    confirmApproveMsg: "The request is marked approved and the employee's balance is updated.",
    reviseTitle: "Revise Request",
    reviseShort: "Revise",
    reviseDesc: "Fix the details, then resubmit for review.",
    revisedToast: "Request revised & resubmitted ✓",
    confirmResetTitle: "Change decision?",
    confirmResetMsg: "The previous decision is undone and the request returns to pending.",
  },
};

type Tab = "requests" | "balances";

export function LeaveView({
  requests,
  balances,
  tabungan = [],
  employees,
  currentUserName = "HR",
  currentEmployeeId = null,
  canRequestForOthers = true,
  canApproveAll = false,
  approverTeam = null,
  tenureStarts = {},
}: {
  requests: LeaveRequest[];
  balances: LeaveBalance[];
  tabungan?: TabunganEntry[];
  /** SEMUA karyawan, termasuk nonaktif — riwayat lama tetap bernama. */
  employees: Pick<Employee, "id" | "name" | "team" | "position" | "managerId" | "status">[];
  currentUserName?: string;
  currentEmployeeId?: string | null;
  /** employeeId → tenure-anchor ISO date (earliest contract start / join date). */
  tenureStarts?: Record<string, string>;
  canRequestForOthers?: boolean;
  /** HR/admin: may approve any request, any division. */
  canApproveAll?: boolean;
  /** Non-HR approver flag: set (to the manager's own team) when the user is an
   *  atasan. Visibility/authority is by DIRECT report (manager_id), not team. */
  approverTeam?: Team | null;
}) {
  const [tab, setTab] = useStickyTab<Tab>("leave.primary", "requests", ["requests", "balances"]);
  const [list, setList] = useState(requests);
  const [adding, setAdding] = useState(false);
  /** Pengajuan yang sedang diperbaiki pengaju (setelah ditolak / masih menunggu). */
  const [revising, setRevising] = useState<LeaveRequest | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [selected, setSelected] = useState<LeaveRequest | null>(null);
  // Id of the request awaiting a rejection reason (drives the RejectDialog).
  const [rejectId, setRejectId] = useState<string | null>(null);
  // Approve / reset go through a confirm step so an accidental tap can't decide.
  const [confirmDecide, setConfirmDecide] = useState<{ id: string; action: Exclude<ApprovalAction, "reject"> } | null>(null);

  const empMap = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);
  // Formulir hanya boleh mengajukan untuk karyawan aktif (diri sendiri tetap
  // masuk, apa pun statusnya) — daftar di atas sengaja memuat yang nonaktif.
  const pickable = useMemo(() => activeOptions(employees, currentEmployeeId), [employees, currentEmployeeId]);
  const toast = useToast();
  const router = useRouter();
  const locale = useLocale();
  const t = STR[locale];

  // Scope: HR → Semua/Data Saya; manajer → Data Tim/Data Saya; default Data Saya.
  const scopeOpts = scopeOptionsFor(canApproveAll, approverTeam != null);
  const [scope, setScope] = useStickyTab<Scope>(
    "leave.scope",
    defaultScopeFor(scopeOpts),
    scopeOpts.length ? scopeOpts : ["mine"],
  );
  const matchScope = (employeeId: string) =>
    scopeOpts.length === 0 || inScope(scope, employeeId, empMap.get(employeeId)?.managerId, currentEmployeeId);
  // Tampilkan nama/identitas hanya saat melihat data lebih dari diri sendiri.
  const showEmployee = scope !== "mine" && (canApproveAll || approverTeam != null);

  // Dual approval: manager (atasan) approves first, then HR. Nobody approves
  // their own request. `amManagerOf` = the requester's DIRECT atasan.
  const amHR = canApproveAll;
  const amManagerOf = (r: LeaveRequest) =>
    !canApproveAll && approverTeam != null && r.employeeId !== currentEmployeeId && empMap.get(r.employeeId)?.managerId === currentEmployeeId;
  // Can the current user act on this PENDING request right now?
  const canDecide = useMemo(
    () => (r: LeaveRequest) => {
      if (r.status !== "pending" || r.employeeId === currentEmployeeId) return false;
      if (amHR) return true; // HR can reject anytime; approve is gated server-side (atasan first)
      return amManagerOf(r) && !r.managerApprover; // manager's slot still open
    },
    [amHR, approverTeam, currentEmployeeId, empMap],
  );
  // HR may reset a decided request back to pending (correction).
  const canReset = (r: LeaveRequest) => amHR && r.status !== "pending";

  async function decide(id: string, action: ApprovalAction, reason?: string) {
    const prev = list.find((r) => r.id === id);
    if (!prev) return;
    setDecidingId(id);
    try {
      const res = await fetch("/api/leave", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, action, ...(reason ? { reason } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.request) {
        toast.error(apiErrorMessage(data?.error, locale, res.status));
        return;
      }
      setList((cur) => cur.map((r) => (r.id === id ? (data.request as LeaveRequest) : r)));
      const st = (data.request as LeaveRequest).status;
      toast.success(action === "reject" ? t.rejectedToast : st === "approved" ? t.approvedToast : t.partialApproved);
      setRejectId(null);
      router.refresh(); // sinkronkan saldo & halaman lain di latar belakang
    } catch {
      toast.error(t.connectionError);
    } finally {
      setDecidingId(null);
    }
  }

  function addRequest(r: LeaveRequest) {
    setList((prev) => [r, ...prev]);
    setAdding(false);
    toast.success(t.requestSent);
    router.refresh();
  }

  // Only count requests the current user can actually act on.
  const pending = list.filter((r) => r.status === "pending" && canDecide(r)).length;
  const scopedList = list.filter((r) => matchScope(r.employeeId));
  const scopedBalances = balances.filter((b) => matchScope(b.employeeId));
  const scopedTabungan = tabungan.filter((e) => matchScope(e.employeeId));

  return (
    <div className="space-y-4 fade-up">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="inline-flex rounded-xl bg-sand p-1">
          <TabBtn active={tab === "requests"} onClick={() => setTab("requests")}>
            {t.tabRequests} {pending > 0 && <span className="ml-1 rounded-full bg-gold px-1.5 text-[10px] text-white">{pending}</span>}
          </TabBtn>
          <TabBtn active={tab === "balances"} onClick={() => setTab("balances")}>
            {t.tabBalances}
          </TabBtn>
        </div>
        <Button onClick={() => setAdding(true)} className="shrink-0">
          <Plus className="h-4 w-4" /> {t.requestLeave}
        </Button>
      </div>

      {scopeOpts.length > 0 && <ScopeTabs options={scopeOpts} value={scope} onChange={setScope} />}

      {tab === "requests" ? (
        <div className="space-y-3">
          {scopedList.length === 0 && (
            <div className="card px-5 py-10 text-center text-sm text-faint">{t.emptyRequests}</div>
          )}
          {scopedList.map((r) => {
            const emp = empMap.get(r.employeeId);
            return (
              <div
                key={r.id}
                onClick={() => setSelected(r)}
                className="card flex cursor-pointer flex-col gap-3 p-4 transition-colors hover:bg-cream/60 sm:flex-row sm:items-center"
              >
                {showEmployee && (
                  <div className="flex items-center gap-3 sm:w-52">
                    <Avatar name={emp?.name ?? "?"} size="sm" />
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">{emp?.name}</p>
                      <p className="truncate text-xs text-faint">
                        {emp && <span className={TEAM_META[emp.team].tone}>{TEAM_META[emp.team].label}</span>}
                      </p>
                    </div>
                  </div>
                )}
                <div className="flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={r.type === "sick" ? "olive" : r.type === "tukar-libur" ? "matcha" : r.type === "company" ? "forest" : "sky"}>
                      {LEAVE_LABEL[locale][r.type]}
                    </Badge>
                    <span className="text-sm font-medium text-ink">{t.days(r.days)}</span>
                    <span className="text-sm text-muted">
                      {formatDate(r.startDate, "short", locale)} – {formatDate(r.endDate, "short", locale)}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-1 text-sm text-faint">{r.reason}</p>
                  {r.proofPath && (
                    <span className="mt-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-sky">
                      <Paperclip className="h-3.5 w-3.5" /> {t.viewProof}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 sm:w-auto" onClick={(e) => e.stopPropagation()}>
                  {/* Ditolak & milik sendiri → jalan keluarnya langsung di baris. */}
                  {r.status === "rejected" && r.employeeId === currentEmployeeId && (
                    <Button size="sm" onClick={() => setRevising(r)}>
                      <Pencil className="h-4 w-4" /> {t.reviseShort}
                    </Button>
                  )}
                  {canDecide(r) ? (
                    <>
                      <Button size="sm" disabled={decidingId === r.id} onClick={() => setConfirmDecide({ id: r.id, action: "approve" })} className="flex-1 sm:flex-none">
                        <Check className="h-4 w-4" /> {t.approve}
                      </Button>
                      <Button size="sm" variant="outline" disabled={decidingId === r.id} onClick={() => setRejectId(r.id)} className="flex-1 sm:flex-none">
                        <X className="h-4 w-4" /> {t.reject}
                      </Button>
                    </>
                  ) : (
                    <ApprovalStatus request={r} />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <BalancesView
          balances={scopedBalances}
          tabungan={scopedTabungan}
          employees={employees}
          showEmployee={showEmployee}
          requests={list}
          tenureStarts={tenureStarts}
        />
      )}

      <Sheet open={adding} onClose={() => setAdding(false)} title={t.sheetTitle} description={t.sheetDesc}>
        <LeaveForm
          employees={pickable}
          currentEmployeeId={currentEmployeeId}
          canRequestForOthers={canRequestForOthers}
          onSubmit={addRequest}
          onCancel={() => setAdding(false)}
        />
      </Sheet>

      {/* Revisi oleh pengaju — form yang sama, terisi data lama. */}
      <Sheet
        open={revising !== null}
        onClose={() => setRevising(null)}
        title={t.reviseTitle}
        description={t.reviseDesc}
      >
        {revising && (
          <LeaveForm
            item={revising}
            employees={activeOptions(employees, revising.employeeId)}
            currentEmployeeId={currentEmployeeId}
            canRequestForOthers={false}
            onSubmit={(saved) => {
              setRevising(null);
              setList((cur) => cur.map((r) => (r.id === saved.id ? saved : r)));
              toast.success(t.revisedToast);
              router.refresh();
            }}
            onCancel={() => setRevising(null)}
          />
        )}
      </Sheet>

      <Sheet
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={t.detailTitle}
        description={selected ? empMap.get(selected.employeeId)?.name : ""}
        width="lg"
      >
        {selected && (() => {
          const live = list.find((r) => r.id === selected.id) ?? selected;
          return (
            <LeaveDetail
              request={live}
              emp={empMap.get(live.employeeId)}
              t={t}
              locale={locale}
              canDecide={canDecide(live)}
              canReset={canReset(live)}
              canRevise={live.employeeId === currentEmployeeId && live.status !== "approved"}
              deciding={decidingId === live.id}
              onDecide={(action) => (action === "reject" ? setRejectId(live.id) : setConfirmDecide({ id: live.id, action }))}
              onRevise={() => {
                setSelected(null);
                setRevising(live);
              }}
            />
          );
        })()}
      </Sheet>

      <RejectDialog
        open={rejectId !== null}
        busy={decidingId !== null && decidingId === rejectId}
        onCancel={() => setRejectId(null)}
        onConfirm={(reason) => rejectId && decide(rejectId, "reject", reason)}
      />

      <ConfirmDialog
        open={confirmDecide !== null}
        title={confirmDecide?.action === "reset" ? t.confirmResetTitle : t.confirmApproveTitle}
        message={confirmDecide?.action === "reset" ? t.confirmResetMsg : t.confirmApproveMsg}
        confirmLabel={confirmDecide?.action === "reset" ? t.changeDecision : t.approve}
        tone={confirmDecide?.action === "reset" ? "danger" : "primary"}
        busy={confirmDecide !== null && decidingId === confirmDecide.id}
        onCancel={() => setConfirmDecide(null)}
        onConfirm={async () => {
          if (!confirmDecide) return;
          const { id, action } = confirmDecide;
          await decide(id, action);
          setConfirmDecide(null);
        }}
      />
    </div>
  );
}

/** Detail satu pengajuan + pratinjau bukti (gambar/PDF) tanpa unduh. */
function LeaveDetail({
  request: r,
  emp,
  t,
  locale,
  canDecide,
  canReset,
  canRevise,
  deciding,
  onDecide,
  onRevise,
}: {
  request: LeaveRequest;
  emp?: Pick<Employee, "id" | "name" | "team" | "position">;
  t: (typeof STR)["id"];
  locale: Locale;
  canDecide: boolean;
  canReset: boolean;
  /** Pengaju sendiri & pengajuan masih bisa diperbaiki (menunggu / ditolak). */
  canRevise: boolean;
  deciding: boolean;
  onDecide: (action: ApprovalAction) => void;
  onRevise: () => void;
}) {
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <Avatar name={emp?.name ?? "?"} />
        <div className="min-w-0">
          <p className="font-semibold text-ink">{emp?.name ?? "?"}</p>
          <p className="truncate text-xs text-faint">
            {emp && <span className={TEAM_META[emp.team].tone}>{TEAM_META[emp.team].label}</span>}
            {emp?.position ? ` · ${emp.position}` : ""}
          </p>
        </div>
        <span className="ml-auto"><ApprovalStatus request={r} /></span>
      </div>

      <RevisionBanner
        rejectionReason={r.status === "rejected" ? r.rejectionReason : null}
        rejectedBy={r.approver}
        revisionNote={r.revisionNote}
        canRevise={canRevise}
        onRevise={onRevise}
      />

      <div className="grid grid-cols-2 gap-3">
        <Info label={t.type}>
          <Badge tone={r.type === "sick" ? "olive" : r.type === "tukar-libur" ? "matcha" : r.type === "company" ? "forest" : "sky"}>
            {LEAVE_LABEL[locale][r.type]}
          </Badge>
        </Info>
        <Info label={t.days(r.days)}>
          <span className="text-sm font-medium text-ink">
            {formatDate(r.startDate, "short", locale)} – {formatDate(r.endDate, "short", locale)}
          </span>
        </Info>
        <Info label={t.requestedAtLabel}>
          <span className="text-sm text-ink">{formatDate(r.requestedAt, "short", locale)} · {formatTime(r.requestedAt)}</span>
        </Info>
      </div>

      <Info label={t.reason}>
        <p className="whitespace-pre-wrap text-sm text-ink">{r.reason || "—"}</p>
      </Info>

      <div>
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-faint">{t.proofLabel}</p>
        {r.proofPath ? <ProofPreview path={r.proofPath} t={t} /> : <p className="text-sm text-faint">{t.noProof}</p>}
      </div>

      {canDecide && (
        <div className="flex gap-2 border-t border-line pt-4">
          <Button className="flex-1" disabled={deciding} onClick={() => onDecide("approve")}>
            {deciding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t.approve}
          </Button>
          <Button variant="outline" className="flex-1" disabled={deciding} onClick={() => onDecide("reject")}>
            <X className="h-4 w-4" /> {t.reject}
          </Button>
        </div>
      )}

      {canReset && (
        <div className="border-t border-line pt-4">
          <Button variant="outline" className="w-full" disabled={deciding} onClick={() => onDecide("reset")}>
            {deciding ? <Loader2 className="h-4 w-4 animate-spin" /> : null} {t.changeDecision}
          </Button>
        </div>
      )}
    </div>
  );
}

function Info({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-sand/40 px-3 py-2">
      <p className="text-[11px] font-medium uppercase tracking-wide text-faint">{label}</p>
      <div className="mt-1">{children}</div>
    </div>
  );
}

/** Pratinjau bukti inline: gambar via <img>, PDF via <iframe> (endpoint redirect ke signed URL). */
function ProofPreview({ path, t }: { path: string; t: (typeof STR)["id"] }) {
  const url = `/api/leave/proof?path=${encodeURIComponent(path)}`;
  const isPdf = path.toLowerCase().endsWith(".pdf");
  return (
    <div className="overflow-hidden rounded-2xl border border-line bg-cream/40">
      {isPdf ? (
        <iframe src={url} title={t.proofLabel} className="h-[58vh] w-full border-0 bg-white" />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt={t.proofLabel} className="max-h-[58vh] w-full bg-white object-contain" />
      )}
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center justify-center gap-1.5 border-t border-line py-2 text-xs font-medium text-sky hover:bg-sand"
      >
        {isPdf ? <FileText className="h-3.5 w-3.5" /> : <ExternalLink className="h-3.5 w-3.5" />} {t.openInNewTab}
      </a>
    </div>
  );
}

function BalancesView({
  balances,
  tabungan,
  employees,
  showEmployee = true,
  requests = [],
  tenureStarts = {},
}: {
  balances: LeaveBalance[];
  tabungan: TabunganEntry[];
  employees: Pick<Employee, "id" | "name" | "team" | "position" | "status">[];
  /** false = tampilan mandiri karyawan: tanpa framing org-wide & tanpa identitas per baris. */
  showEmployee?: boolean;
  requests?: LeaveRequest[];
  tenureStarts?: Record<string, string>;
}) {
  const locale = useLocale();
  const t = STR[locale];
  const empMap = new Map(employees.map((e) => [e.id, e]));
  // Approved company- & unpaid-leave days per employee (not tracked in the
  // balance table — computed from requests).
  const companyByEmp = new Map<string, number>();
  const unpaidByEmp = new Map<string, number>();
  for (const r of requests) {
    if (r.status !== "approved") continue;
    const bucket = r.type === "company" ? companyByEmp : r.type === "unpaid" ? unpaidByEmp : null;
    if (bucket) bucket.set(r.employeeId, (bucket.get(r.employeeId) ?? 0) + r.days);
  }
  // Per-employee leave-balance history (by service-year period).
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const historyPeriods = useMemo(
    () =>
      historyFor
        ? leaveHistory(
            tenureStarts[historyFor],
            requests.filter((r) => r.employeeId === historyFor),
          )
        : [],
    [historyFor, tenureStarts, requests],
  );
  const totalSaved = balances.reduce((s, b) => s + b.tabunganLibur, 0);
  // Group ledger entries by employee, newest first, for the per-row history.
  const ledgerByEmp = new Map<string, TabunganEntry[]>();
  for (const e of tabungan) {
    const arr = ledgerByEmp.get(e.employeeId) ?? [];
    arr.push(e);
    ledgerByEmp.set(e.employeeId, arr);
  }
  for (const arr of ledgerByEmp.values()) {
    arr.sort((a, b) => b.eventDate.localeCompare(a.eventDate));
  }

  return (
    <div className="space-y-4">
      <Card className="overflow-hidden">
        <CardContent className="flex items-center gap-4 bg-bark text-cream">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-forest-700">
            <PiggyBank className="h-6 w-6 text-lime" />
          </span>
          <div>
            <p className="text-sm text-forest-100/70">
              {showEmployee ? t.totalSavedAll : t.yourSaved}
            </p>
            <p className="font-display text-3xl font-bold">{t.days(totalSaved)}</p>
          </div>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle>{showEmployee ? t.balancePerEmployee : t.myBalance}</CardTitle>
        </CardHeader>
        <div className="divide-y divide-line">
          {balances.map((b) => {
            const emp = empMap.get(b.employeeId);
            if (!emp) return null;
            const remaining = b.annualQuota - b.annualUsed;
            return (
              <div key={b.employeeId} className="px-5 py-4">
                {showEmployee && (
                  <div className="flex items-center gap-3">
                    <Avatar name={emp.name} size="sm" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-ink">{emp.name}</p>
                      <p className="truncate text-xs text-faint">{emp.position}</p>
                    </div>
                    {b.tabunganLibur > 0 && (
                      <Badge tone="matcha">
                        <PiggyBank className="h-3.5 w-3.5" /> {t.days(b.tabunganLibur)}
                      </Badge>
                    )}
                  </div>
                )}
                <div className={cn("grid grid-cols-2 gap-3 sm:grid-cols-3", showEmployee && "mt-3")}>
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted">{t.annualLeave}</span>
                      <span className="font-medium text-ink">
                        {b.annualQuota === 0 ? t.notEligibleYet : t.remainingOf(remaining, b.annualQuota)}
                      </span>
                    </div>
                    <Progress value={b.annualUsed} max={Math.max(b.annualQuota, 1)} className="mt-1.5" />
                  </div>
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted">{t.sickUsed}</span>
                      <span className="font-medium text-ink">{t.days(b.sickUsed)}</span>
                    </div>
                    <Progress value={b.sickUsed} max={12} className="mt-1.5" barClassName="bg-olive" />
                  </div>
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted">{t.companyUsed}</span>
                      <span className="font-medium text-ink">{t.days(companyByEmp.get(b.employeeId) ?? 0)}</span>
                    </div>
                    <Progress value={companyByEmp.get(b.employeeId) ?? 0} max={12} className="mt-1.5" barClassName="bg-forest-600" />
                  </div>
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted">{t.unpaidUsed}</span>
                      <span className="font-medium text-ink">{t.days(unpaidByEmp.get(b.employeeId) ?? 0)}</span>
                    </div>
                    <Progress value={unpaidByEmp.get(b.employeeId) ?? 0} max={12} className="mt-1.5" barClassName="bg-[#c0612f]" />
                  </div>
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted">{t.tabunganLibur}</span>
                      <span className="font-medium text-ink">{t.days(b.tabunganLibur)}</span>
                    </div>
                    <Progress value={b.tabunganLibur} max={12} className="mt-1.5" barClassName="bg-gold" />
                  </div>
                </div>
                <div className="mt-3 flex justify-end">
                  <button
                    type="button"
                    onClick={() => setHistoryFor(b.employeeId)}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-forest-700 transition-colors hover:bg-[#e9f0d8] active:scale-95"
                  >
                    <History className="h-3.5 w-3.5" /> {t.viewHistory}
                  </button>
                </div>
                <TabunganLedger entries={ledgerByEmp.get(b.employeeId) ?? []} />
              </div>
            );
          })}
        </div>
      </Card>

      <Sheet
        open={historyFor !== null}
        onClose={() => setHistoryFor(null)}
        title={t.historyTitle}
        description={showEmployee ? empMap.get(historyFor ?? "")?.name : t.myHistoryDesc}
      >
        <LeaveHistory periods={historyPeriods} t={t} locale={locale} />
      </Sheet>
    </div>
  );
}

/** Per-period annual-leave history list (newest period first). Mobile-first cards. */
function LeaveHistory({
  periods,
  t,
  locale,
}: {
  periods: LeavePeriod[];
  t: (typeof STR)["id"];
  locale: Locale;
}) {
  if (periods.length === 0) {
    return <p className="py-8 text-center text-sm text-faint">{t.noHistory}</p>;
  }
  return (
    <div className="space-y-3">
      {periods.map((p) => {
        const remaining = Math.max(0, p.quota - p.used);
        return (
          <div key={p.index} className="rounded-2xl border border-line bg-panel p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium text-ink">{t.yearLabel(p.index)}</p>
                <p className="truncate text-xs text-faint">
                  {formatDate(p.startISO, "short", locale)} – {formatDate(p.endISO, "short", locale)}
                </p>
              </div>
              {p.current && <Badge tone="matcha">{t.currentPeriod}</Badge>}
            </div>
            {p.quota === 0 ? (
              <p className="mt-3 text-sm text-muted">{t.notEligibleYet}</p>
            ) : (
              <>
                <div className="mt-3 flex items-center justify-between text-xs">
                  <span className="text-muted">{t.usedOf(p.used, p.quota)}</span>
                  <span className="font-medium text-ink">{t.remainingDays(remaining)}</span>
                </div>
                <Progress value={p.used} max={p.quota} className="mt-1.5" />
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

const LEDGER_STATUS: Record<Locale, Record<RequestStatus, string>> = {
  id: {
    pending: "menunggu",
    approved: "disetujui",
    rejected: "ditolak",
  },
  en: {
    pending: "pending",
    approved: "approved",
    rejected: "rejected",
  },
};

/** Per-employee tabungan libur history (deposits in / withdrawals out). */
function TabunganLedger({ entries }: { entries: TabunganEntry[] }) {
  const locale = useLocale();
  const t = STR[locale];
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  const shown = open ? entries : entries.slice(0, 3);
  return (
    <div className="mt-3 rounded-xl bg-sand/60 px-3 py-2.5">
      <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint">{t.ledgerTitle}</p>
      <ul className="space-y-1">
        {shown.map((e) => {
          const isDeposit = e.kind === "deposit";
          return (
            <li key={e.id} className="flex items-center gap-2 text-xs">
              <span className={cn("flex h-5 w-5 items-center justify-center rounded-full", isDeposit ? "bg-[#e9f0d8] text-forest-600" : "bg-clay-soft text-[#8c3c1f]")}>
                {isDeposit ? <ArrowDownToLine className="h-3 w-3" /> : <ArrowUpFromLine className="h-3 w-3" />}
              </span>
              <span className={cn("font-semibold tabular-nums", isDeposit ? "text-forest-700" : "text-[#8c3c1f]")}>
                {isDeposit ? "+" : "−"}{e.days}
              </span>
              <span className="text-muted">{formatDate(e.eventDate, "short", locale)}</span>
              <span className="min-w-0 flex-1 truncate text-faint">{e.reason || (isDeposit ? t.deposit : t.withdraw)}</span>
              <span
                className={cn(
                  "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                  e.status === "approved" ? "bg-[#e9f0d8] text-forest-600" : e.status === "rejected" ? "bg-clay-soft text-[#8c3c1f]" : "bg-gold/15 text-[#8a6d1f]",
                )}
              >
                {LEDGER_STATUS[locale][e.status]}
              </span>
            </li>
          );
        })}
      </ul>
      {entries.length > 3 && (
        <button onClick={() => setOpen((v) => !v)} className="mt-1.5 cursor-pointer text-[11px] font-medium text-sky hover:underline">
          {open ? t.close : t.viewAll(entries.length)}
        </button>
      )}
    </div>
  );
}

function TabBtn({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "cursor-pointer rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
        active ? "bg-panel text-ink shadow-sm" : "text-muted hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

function LeaveForm({
  item,
  employees,
  currentEmployeeId = null,
  canRequestForOthers = true,
  onSubmit,
  onCancel,
}: {
  /** Diisi saat pengaju MEMPERBAIKI pengajuannya (ditolak / masih menunggu). */
  item?: LeaveRequest;
  employees: Pick<Employee, "id" | "name" | "team" | "position" | "status">[];
  currentEmployeeId?: string | null;
  canRequestForOthers?: boolean;
  onSubmit: (r: LeaveRequest) => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const locale = useLocale();
  const t = STR[locale];
  const [saving, setSaving] = useState(false);
  // Non-managers can only file for themselves — lock the employee to their own record.
  const selfEmployee = currentEmployeeId ? employees.find((e) => e.id === currentEmployeeId) : undefined;
  const lockToSelf = !canRequestForOthers && !!selfEmployee;
  const [form, setForm] = useState({
    employeeId: item?.employeeId ?? (lockToSelf ? selfEmployee!.id : employees[0]?.id ?? ""),
    type: (item?.type ?? "annual") as LeaveType,
    startDate: item?.startDate ?? "",
    endDate: item?.endDate ?? "",
    reason: item?.reason ?? "",
  });
  // Optional proof attachment (image or PDF). Kept as a File and uploaded
  // straight to storage on submit (no request-body size limit).
  const [proof, setProof] = useState<{ file: File; name: string } | null>(null);

  function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file after removal
    if (!file) return;
    if (!file.type.startsWith("image/") && file.type !== "application/pdf") {
      toast.error(t.onlyImageOrPdf);
      return;
    }
    setProof({ file, name: file.name });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    // Validation — surfaces a real "tidak berhasil" path via toast.
    if (!form.employeeId) {
      toast.error(t.pickEmployeeFirst);
      return;
    }
    if (!form.startDate || !form.endDate) {
      toast.error(t.datesRequired);
      return;
    }
    if (form.endDate < form.startDate) {
      toast.error(t.endBeforeStart);
      return;
    }
    setSaving(true);
    try {
      // Upload proof straight to storage (no body-size limit); send the path.
      let attach: { proofPath?: string; proofFile?: string } = {};
      if (proof) {
        const up = await prepareFileForBucket("leave-proofs", form.employeeId, proof.file);
        attach = up.path ? { proofPath: up.path } : { proofFile: up.dataUrl ?? undefined };
      }
      const res = await fetch("/api/leave", {
        // PUT = pengaju memperbaiki & mengirim ulang (status kembali menunggu).
        method: item ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(item ? { id: item.id } : {}),
          employeeId: form.employeeId,
          type: form.type,
          startDate: form.startDate,
          endDate: form.endDate,
          reason: form.reason,
          ...attach,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.request) {
        toast.error(apiErrorMessage(data?.error, locale, res.status));
        return;
      }
      onSubmit(data.request as LeaveRequest);
    } catch (err) {
      toast.error(apiErrorMessage(err instanceof Error ? err.message : undefined, locale));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {lockToSelf ? (
        <Field label={t.employee}>
          <div className="flex items-center gap-3 rounded-xl border border-line bg-sand px-3 py-2.5">
            <Avatar name={selfEmployee!.name} size="sm" />
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-ink">{selfEmployee!.name}</p>
              <p className="truncate text-xs text-faint">{TEAM_META[selfEmployee!.team as Team].label}</p>
            </div>
          </div>
        </Field>
      ) : (
        <Field label={t.employee}>
          <Select value={form.employeeId} onChange={(e) => setForm((f) => ({ ...f, employeeId: e.target.value }))}>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>{e.name} — {TEAM_META[e.team as Team].label}</option>
            ))}
          </Select>
        </Field>
      )}
      <Field label={t.type}>
        <Select value={form.type} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value as LeaveType }))}>
          {(["annual", "sick", "unpaid", "tukar-libur", "company"] as LeaveType[]).map((lt) => (
            <option key={lt} value={lt}>{LEAVE_LABEL[locale][lt]}</option>
          ))}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t.start}>
          <Input type="date" value={form.startDate} onChange={(e) => setForm((f) => ({ ...f, startDate: e.target.value }))} required />
        </Field>
        <Field label={t.end}>
          <Input type="date" value={form.endDate} onChange={(e) => setForm((f) => ({ ...f, endDate: e.target.value }))} required />
        </Field>
      </div>
      <Field label={t.reason}>
        <Textarea value={form.reason} onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))} placeholder={t.reasonPlaceholder} />
      </Field>
      <Field label={t.proofOptional}>
        {proof ? (
          <div className="flex items-center gap-3 rounded-xl border border-line bg-sand px-3 py-2.5">
            <Paperclip className="h-4 w-4 shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate text-sm text-ink">{proof.name}</span>
            <button type="button" onClick={() => setProof(null)} className="shrink-0 text-faint transition-colors hover:text-ink" aria-label={t.removeAttachment}>
              <X className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-dashed border-line bg-sand/40 px-3 py-2.5 text-sm text-muted transition-colors hover:bg-sand">
            <Paperclip className="h-4 w-4" />
            {t.attachImageOrPdf}
            <input type="file" accept="image/*,application/pdf" className="hidden" onChange={pickFile} />
          </label>
        )}
        <p className="mt-1 text-xs text-faint">{t.proofNote}</p>
      </Field>
      <div className="flex gap-2 pt-2">
        <Button type="button" variant="outline" className="flex-1" onClick={onCancel} disabled={saving}>{t.cancel}</Button>
        <Button type="submit" className="flex-1" disabled={saving}>
          {saving && <Loader2 className="h-4 w-4 animate-spin" />}
          {t.submit}
        </Button>
      </div>
    </form>
  );
}

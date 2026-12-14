import { useMemo, useState } from "react";
import { useRouter } from "@/lib/router";
import { Check, ExternalLink, FileText, Loader2, Paperclip, Pencil, Plus, ShieldCheck, Wallet, X } from "lucide-react";
import type { ContractType, Employee, OvertimeRequest, Team } from "@/lib/types";
import { overtimePayEstimate } from "@/lib/overtime";
import { TEAM_META } from "@/lib/constants";
import { prepareFileForBucket } from "@/lib/upload";
import { apiErrorMessage } from "@/lib/api-error";
import type { ApprovalAction } from "@/lib/approval";
import { ApprovalStatus } from "@/components/ui/approval-status";
import { RejectDialog } from "@/components/ui/reject-dialog";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RevisionBanner } from "@/components/ui/revision-banner";
import { formatDate, formatTime, rupiah } from "@/lib/utils";
import { useLocale } from "@/components/layout/locale-context";
import type { Locale } from "@/lib/i18n";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";
import { ScopeTabs, defaultScopeFor, scopeOptionsFor, inScope, type Scope } from "@/components/ui/scope-tabs";
import { useStickyTab } from "@/lib/use-sticky-tab";
import { useToast } from "@/components/ui/toast";
import { activeOptions } from "@/lib/directory";

/** SEMUA karyawan, termasuk nonaktif — lembur lama tetap bernama. */
type Emp = Pick<Employee, "id" | "name" | "team" | "position" | "managerId" | "status">;

const STR: Record<
  Locale,
  {
    processFailed: string;
    connectionError: string;
    approvedToast: string;
    rejectedToast: string;
    partialApproved: string;
    needApproval: (n: number) => string;
    requestOvertime: string;
    emptyRequests: string;
    hours: (n: number) => string;
    viewProof: string;
    approve: string;
    reject: string;
    viaPayroll: string;
    selfDecide: string;
    sheetTitle: string;
    sheetDesc: string;
    requestSent: string;
    onlyImageOrPdf: string;
    maxFileSize: string;
    readFileFailed: string;
    pickEmployeeFirst: string;
    dateRequired: string;
    timesRequired: string;
    endAfterStart: string;
    invalidTime: string;
    invalidProofType: string;
    proofTooLarge: string;
    proofUploadFailed: string;
    submitFailed: string;
    employee: string;
    overtimeDate: string;
    startTime: string;
    endTime: string;
    duration: string;
    estimatedPay: string;
    reasonLabel: string;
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
    changeDecision: string;
    paymentLabel: string;
    amountLabel: string;
    proofLabel: string;
    noProof: string;
    openInNewTab: string;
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
    processFailed: "Gagal memproses. Pastikan Anda berhak.",
    connectionError: "Koneksi bermasalah. Coba lagi.",
    approvedToast: "Lembur disetujui ✓",
    rejectedToast: "Lembur ditolak ✓",
    partialApproved: "Disetujui — menunggu persetujuan HR ✓",
    needApproval: (n: number) => `${n} perlu persetujuan`,
    requestOvertime: "Ajukan Lembur",
    emptyRequests: "Belum ada pengajuan lembur.",
    hours: (n: number) => `${n} jam`,
    viewProof: "Lihat bukti",
    approve: "Setujui",
    reject: "Tolak",
    viaPayroll: "Lewat payroll",
    selfDecide: "Tanpa atasan — putusanmu sendiri",
    sheetTitle: "Ajukan Lembur",
    sheetDesc: "Buat pengajuan lembur baru",
    requestSent: "Pengajuan lembur terkirim ✓",
    onlyImageOrPdf: "Hanya file gambar atau PDF yang didukung.",
    maxFileSize: "Ukuran file maksimal 5 MB.",
    readFileFailed: "Gagal membaca file.",
    pickEmployeeFirst: "Pilih karyawan dulu.",
    dateRequired: "Tanggal lembur wajib diisi.",
    timesRequired: "Jam mulai & selesai wajib diisi.",
    endAfterStart: "Jam selesai harus setelah jam mulai.",
    invalidTime: "Format jam tidak valid.",
    invalidProofType: "Bukti harus berupa gambar atau PDF.",
    proofTooLarge: "Ukuran file bukti maksimal 5 MB.",
    proofUploadFailed: "Gagal mengunggah file bukti. Coba lagi.",
    submitFailed: "Gagal mengajukan lembur.",
    employee: "Karyawan",
    overtimeDate: "Tanggal lembur",
    startTime: "Jam mulai",
    endTime: "Jam selesai",
    duration: "Durasi",
    estimatedPay: "Perkiraan upah lembur",
    reasonLabel: "Alasan / uraian pekerjaan",
    reasonPlaceholder: "cth. Kejar target produksi…",
    proofOptional: "Bukti (opsional)",
    removeAttachment: "Hapus lampiran",
    attachImageOrPdf: "Lampirkan gambar atau PDF",
    proofNote: "Maks. 5 MB. Tidak wajib.",
    cancel: "Batal",
    submit: "Ajukan",
    detailTitle: "Detail Lembur",
    statusLabel: "Status",
    requestedAtLabel: "Diajukan",
    decidedByLabel: "Diputuskan oleh",
    changeDecision: "Ubah keputusan",
    paymentLabel: "Pembayaran",
    amountLabel: "Upah lembur",
    proofLabel: "Bukti lampiran",
    noProof: "Tidak ada lampiran.",
    openInNewTab: "Buka di tab baru",
    confirmApproveTitle: "Setujui lembur ini?",
    confirmApproveMsg: "Pengajuan lembur ditandai disetujui.",
    reviseTitle: "Revisi Pengajuan Lembur",
    reviseShort: "Revisi",
    reviseDesc: "Perbaiki datanya, lalu kirim ulang untuk ditinjau.",
    revisedToast: "Pengajuan diperbaiki & dikirim ulang ✓",
    confirmResetTitle: "Ubah keputusan?",
    confirmResetMsg: "Keputusan sebelumnya dibatalkan dan pengajuan kembali ke status menunggu.",
  },
  en: {
    processFailed: "Failed to process. Make sure you are authorized.",
    connectionError: "Connection problem. Please try again.",
    approvedToast: "Overtime approved ✓",
    rejectedToast: "Overtime rejected ✓",
    partialApproved: "Approved — awaiting HR ✓",
    needApproval: (n: number) => `${n} awaiting approval`,
    requestOvertime: "Request Overtime",
    emptyRequests: "No overtime requests yet.",
    hours: (n: number) => `${n} hour${n === 1 ? "" : "s"}`,
    viewProof: "View proof",
    approve: "Approve",
    reject: "Reject",
    viaPayroll: "Via payroll",
    selfDecide: "No supervisor — yours to decide",
    sheetTitle: "Request Overtime",
    sheetDesc: "Create a new overtime request",
    requestSent: "Overtime request submitted ✓",
    onlyImageOrPdf: "Only image or PDF files are supported.",
    maxFileSize: "Maximum file size is 5 MB.",
    readFileFailed: "Failed to read the file.",
    pickEmployeeFirst: "Select an employee first.",
    dateRequired: "Overtime date is required.",
    timesRequired: "Start & end times are required.",
    endAfterStart: "End time must be after the start time.",
    invalidTime: "Invalid time format.",
    invalidProofType: "Proof must be an image or PDF.",
    proofTooLarge: "Proof file size must be at most 5 MB.",
    proofUploadFailed: "Failed to upload the proof file. Please try again.",
    submitFailed: "Failed to submit overtime request.",
    employee: "Employee",
    overtimeDate: "Overtime date",
    startTime: "Start time",
    endTime: "End time",
    duration: "Duration",
    estimatedPay: "Estimated overtime pay",
    reasonLabel: "Reason / work description",
    reasonPlaceholder: "e.g. Meeting production targets…",
    proofOptional: "Proof (optional)",
    removeAttachment: "Remove attachment",
    attachImageOrPdf: "Attach an image or PDF",
    proofNote: "Max 5 MB. Optional.",
    cancel: "Cancel",
    submit: "Submit",
    detailTitle: "Overtime Details",
    statusLabel: "Status",
    requestedAtLabel: "Submitted",
    decidedByLabel: "Decided by",
    changeDecision: "Change decision",
    paymentLabel: "Payment",
    amountLabel: "Overtime pay",
    proofLabel: "Attached proof",
    noProof: "No attachment.",
    openInNewTab: "Open in new tab",
    confirmApproveTitle: "Approve this overtime?",
    confirmApproveMsg: "The overtime request is marked approved.",
    reviseTitle: "Revise Overtime Request",
    reviseShort: "Revise",
    reviseDesc: "Fix the details, then resubmit for review.",
    revisedToast: "Request revised & resubmitted ✓",
    confirmResetTitle: "Change decision?",
    confirmResetMsg: "The previous decision is undone and the request returns to pending.",
  },
};

export function OvertimeView({
  requests,
  employees,
  currentUserName = "HR",
  currentEmployeeId = null,
  canRequestForOthers = true,
  canApproveAll = false,
  canDecideOwn = false,
  approverTeam = null,
  selfRatePerHour = 0,
  selfContractType = "pkwt",
}: {
  requests: OvertimeRequest[];
  employees: Emp[];
  currentUserName?: string;
  currentEmployeeId?: string | null;
  canRequestForOthers?: boolean;
  canApproveAll?: boolean;
  /** Boleh memutus pengajuan sendiri — hanya bila tak ada atasan di atasnya. */
  canDecideOwn?: boolean;
  approverTeam?: Team | null;
  /** Hourly rate of the logged-in user (own salary only) for the live estimate. */
  selfRatePerHour?: number;
  /** Contract type of the logged-in user — drives the live estimate formula. */
  selfContractType?: ContractType;
}) {
  const [list, setList] = useState(requests);
  const [adding, setAdding] = useState(false);
  /** Pengajuan yang sedang diperbaiki pengaju (setelah ditolak / masih menunggu). */
  const [revising, setRevising] = useState<OvertimeRequest | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selected, setSelected] = useState<OvertimeRequest | null>(null);
  // Id of the request awaiting a rejection reason (drives the RejectDialog).
  const [rejectId, setRejectId] = useState<string | null>(null);
  // Approve / reset go through a confirm step so an accidental tap can't decide.
  const [confirmDecide, setConfirmDecide] = useState<{ id: string; action: Exclude<ApprovalAction, "reject"> } | null>(null);
  const empMap = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);
  // Pengajuan baru hanya untuk karyawan aktif (diri sendiri selalu ikut).
  const pickable = useMemo(() => activeOptions(employees, currentEmployeeId), [employees, currentEmployeeId]);
  const toast = useToast();
  const router = useRouter();
  const locale = useLocale();
  const t = STR[locale];

  const scopeOpts = scopeOptionsFor(canApproveAll, approverTeam != null);
  const [scope, setScope] = useStickyTab<Scope>(
    "overtime.scope",
    defaultScopeFor(scopeOpts),
    scopeOpts.length ? scopeOpts : ["mine"],
  );
  const matchScope = (employeeId: string) =>
    scopeOpts.length === 0 || inScope(scope, employeeId, empMap.get(employeeId)?.managerId, currentEmployeeId);
  const showEmployee = scope !== "mine" && (canApproveAll || approverTeam != null);

  // Dual approval: manager (atasan) first, then HR. Nobody decides their own.
  const amHR = canApproveAll;
  const amManagerOf = (r: OvertimeRequest) =>
    !canApproveAll && approverTeam != null && r.employeeId !== currentEmployeeId && empMap.get(r.employeeId)?.managerId === currentEmployeeId;
  const canDecide = useMemo(
    () => (r: OvertimeRequest) => {
      if (r.status !== "pending") return false;
      // Pengajuan sendiri hanya boleh diputus kalau memang tidak ada siapa pun
      // di atasnya. Kalau tidak, pengajuannya akan menggantung selamanya —
      // bukan berpindah ke orang lain.
      if (r.employeeId === currentEmployeeId) return canDecideOwn;
      if (amHR) return true;
      return amManagerOf(r) && !r.managerApprover;
    },
    [amHR, approverTeam, currentEmployeeId, empMap, canDecideOwn],
  );
  const canReset = (r: OvertimeRequest) => amHR && r.status !== "pending";

  async function decide(id: string, action: ApprovalAction, reason?: string) {
    const prev = list.find((r) => r.id === id);
    if (!prev) return;
    setBusyId(id);
    try {
      const res = await fetch("/api/overtime", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, action, ...(reason ? { reason } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.request) {
        toast.error(apiErrorMessage(data?.error, locale, res.status));
        return;
      }
      setList((cur) => cur.map((r) => (r.id === id ? (data.request as OvertimeRequest) : r)));
      const st = (data.request as OvertimeRequest).status;
      toast.success(action === "reject" ? t.rejectedToast : st === "approved" ? t.approvedToast : t.partialApproved);
      setRejectId(null);
      router.refresh(); // sinkronkan dashboard & halaman lain di latar belakang
    } catch {
      toast.error(t.connectionError);
    } finally {
      setBusyId(null);
    }
  }

  const pending = list.filter((r) => r.status === "pending" && canDecide(r)).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {pending > 0 && (
            <Badge tone="gold" className="shrink-0 whitespace-nowrap">
              {t.needApproval(pending)}
            </Badge>
          )}
        </div>
        <Button onClick={() => setAdding(true)} className="shrink-0">
          <Plus className="h-4 w-4" /> {t.requestOvertime}
        </Button>
      </div>

      {scopeOpts.length > 0 && <ScopeTabs options={scopeOpts} value={scope} onChange={setScope} />}

      <div className="space-y-3">
        {list.filter((r) => matchScope(r.employeeId)).length === 0 && (
          <div className="card px-5 py-10 text-center text-sm text-faint">{t.emptyRequests}</div>
        )}
        {list.filter((r) => matchScope(r.employeeId)).map((r) => {
          const emp = empMap.get(r.employeeId);
          return (
            <div
              key={r.id}
              onClick={() => setSelected(r)}
              className="card flex cursor-pointer flex-col gap-3 p-4 transition-colors hover:bg-cream/60 sm:flex-row sm:items-center"
            >
              {showEmployee && (
                <div className="flex items-center gap-3 sm:w-44">
                  <Avatar name={emp?.name ?? "?"} size="sm" />
                  <div className="min-w-0">
                    <p className="truncate font-medium text-ink">{emp?.name ?? "?"}</p>
                    <p className="truncate text-xs text-faint">
                      {emp && <span className={TEAM_META[emp.team].tone}>{TEAM_META[emp.team].label}</span>}
                    </p>
                  </div>
                </div>
              )}

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="text-sm font-medium text-ink">
                    {formatDate(r.date, "short", locale)} · {r.startTime}–{r.endTime}
                  </span>
                  <span className="text-sm text-muted">{t.hours(r.hours)}</span>
                  <span className="text-sm font-semibold text-forest-700">{rupiah(r.amount)}</span>
                </div>
                {r.reason && <p className="mt-1 line-clamp-1 text-sm text-faint">{r.reason}</p>}
                {r.proofPath && (
                  <span className="mt-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-sky">
                    <Paperclip className="h-3.5 w-3.5" /> {t.viewProof}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 sm:w-auto" onClick={(e) => e.stopPropagation()}>
                {/* Ditolak & milik sendiri → jalan keluarnya langsung di baris. */}
                {r.status === "rejected" && r.employeeId === currentEmployeeId && (
                  <Button size="sm" onClick={() => setRevising(r)}>
                    <Pencil className="h-4 w-4" /> {t.reviseShort}
                  </Button>
                )}
                {/* Memutus pengajuan sendiri menyangkut pembayaran diri sendiri —
                    sebutkan alasannya di layar supaya tidak terbaca seperti celah. */}
                {canDecide(r) && r.employeeId === currentEmployeeId && (
                  <Badge tone="gold" className="whitespace-nowrap">
                    <ShieldCheck className="h-3.5 w-3.5" /> {t.selfDecide}
                  </Badge>
                )}
                {canDecide(r) ? (
                  <>
                    <Button size="sm" disabled={busyId === r.id} onClick={() => setConfirmDecide({ id: r.id, action: "approve" })} className="flex-1 sm:flex-none">
                      <Check className="h-4 w-4" /> {t.approve}
                    </Button>
                    <Button size="sm" variant="outline" disabled={busyId === r.id} onClick={() => setRejectId(r.id)} className="flex-1 sm:flex-none">
                      <X className="h-4 w-4" /> {t.reject}
                    </Button>
                  </>
                ) : (
                  <ApprovalStatus request={r} />
                )}

                {r.status === "approved" && (
                  <Badge tone="sky" className="whitespace-nowrap">
                    <Wallet className="h-3.5 w-3.5" /> {t.viaPayroll}
                  </Badge>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <Sheet open={adding} onClose={() => setAdding(false)} title={t.sheetTitle} description={t.sheetDesc}>
        <OvertimeForm
          employees={pickable}
          currentEmployeeId={currentEmployeeId}
          canRequestForOthers={canRequestForOthers}
          selfRatePerHour={selfRatePerHour}
          selfContractType={selfContractType}
          onSubmit={(r) => {
            setList((prev) => [r, ...prev]);
            setAdding(false);
            toast.success(t.requestSent);
            router.refresh();
          }}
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
          <OvertimeForm
            item={revising}
            employees={activeOptions(employees, revising.employeeId)}
            currentEmployeeId={currentEmployeeId}
            canRequestForOthers={false}
            selfRatePerHour={selfRatePerHour}
            selfContractType={selfContractType}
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
            <OvertimeDetail
              request={live}
              emp={empMap.get(live.employeeId)}
              t={t}
              locale={locale}
              canDecide={canDecide(live)}
              canReset={canReset(live)}
              canRevise={live.employeeId === currentEmployeeId && live.status !== "approved"}
              busy={busyId === live.id}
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
        busy={busyId !== null && busyId === rejectId}
        onCancel={() => setRejectId(null)}
        onConfirm={(reason) => rejectId && decide(rejectId, "reject", reason)}
      />

      <ConfirmDialog
        open={confirmDecide !== null}
        title={confirmDecide?.action === "reset" ? t.confirmResetTitle : t.confirmApproveTitle}
        message={confirmDecide?.action === "reset" ? t.confirmResetMsg : t.confirmApproveMsg}
        confirmLabel={confirmDecide?.action === "reset" ? t.changeDecision : t.approve}
        tone={confirmDecide?.action === "reset" ? "danger" : "primary"}
        busy={confirmDecide !== null && busyId === confirmDecide.id}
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

/** Detail satu pengajuan lembur + pratinjau bukti (gambar/PDF) tanpa unduh. */
function OvertimeDetail({
  request: r,
  emp,
  t,
  locale,
  canDecide,
  canReset,
  canRevise,
  busy,
  onDecide,
  onRevise,
}: {
  request: OvertimeRequest;
  emp?: Emp;
  t: (typeof STR)["id"];
  locale: Locale;
  canDecide: boolean;
  canReset: boolean;
  /** Pengaju sendiri & pengajuan masih bisa diperbaiki (menunggu / ditolak). */
  canRevise: boolean;
  busy: boolean;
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
        <OtInfo label={`${formatDate(r.date, "short", locale)}`}>
          <span className="text-sm font-medium text-ink">{r.startTime}–{r.endTime} · {t.hours(r.hours)}</span>
        </OtInfo>
        <OtInfo label={t.amountLabel}>
          <span className="text-sm font-semibold text-forest-700">{rupiah(r.amount)}</span>
        </OtInfo>
        <OtInfo label={t.requestedAtLabel}>
          <span className="text-sm text-ink">{formatDate(r.requestedAt, "short", locale)} · {formatTime(r.requestedAt)}</span>
        </OtInfo>
        {r.status === "approved" && (
          <OtInfo label={t.paymentLabel}>
            <Badge tone="sky"><Wallet className="h-3.5 w-3.5" /> {t.viaPayroll}</Badge>
          </OtInfo>
        )}
      </div>

      <OtInfo label={t.reasonLabel}>
        <p className="whitespace-pre-wrap text-sm text-ink">{r.reason || "—"}</p>
      </OtInfo>

      <div>
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-faint">{t.proofLabel}</p>
        {r.proofPath ? <OtProofPreview path={r.proofPath} t={t} /> : <p className="text-sm text-faint">{t.noProof}</p>}
      </div>

      {canDecide ? (
        <div className="flex gap-2 border-t border-line pt-4">
          <Button className="flex-1" disabled={busy} onClick={() => onDecide("approve")}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t.approve}
          </Button>
          <Button variant="outline" className="flex-1" disabled={busy} onClick={() => onDecide("reject")}>
            <X className="h-4 w-4" /> {t.reject}
          </Button>
        </div>
      ) : null}

      {canReset && (
        <div className="border-t border-line pt-4">
          <Button variant="outline" className="w-full" disabled={busy} onClick={() => onDecide("reset")}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} {t.changeDecision}
          </Button>
        </div>
      )}
    </div>
  );
}

function OtInfo({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-sand/40 px-3 py-2">
      <p className="text-[11px] font-medium uppercase tracking-wide text-faint">{label}</p>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function OtProofPreview({ path, t }: { path: string; t: (typeof STR)["id"] }) {
  const url = `/api/overtime/proof?path=${encodeURIComponent(path)}`;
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

/** Minutes since midnight for an "HH:MM" string (empty/invalid → null). */
function toMin(t: string): number | null {
  if (!/^\d{2}:\d{2}$/.test(t)) return null;
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

function OvertimeForm({
  item,
  employees,
  currentEmployeeId = null,
  canRequestForOthers = true,
  selfRatePerHour = 0,
  selfContractType = "pkwt",
  onSubmit,
  onCancel,
}: {
  /** Diisi saat pengaju MEMPERBAIKI pengajuannya (ditolak / masih menunggu). */
  item?: OvertimeRequest;
  employees: Emp[];
  currentEmployeeId?: string | null;
  canRequestForOthers?: boolean;
  selfRatePerHour?: number;
  selfContractType?: ContractType;
  onSubmit: (r: OvertimeRequest) => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const locale = useLocale();
  const t = STR[locale];
  const [saving, setSaving] = useState(false);
  const selfEmployee = currentEmployeeId ? employees.find((e) => e.id === currentEmployeeId) : undefined;
  const lockToSelf = !canRequestForOthers && !!selfEmployee;
  const [form, setForm] = useState({
    employeeId: item?.employeeId ?? (lockToSelf ? selfEmployee!.id : employees[0]?.id ?? ""),
    date: item?.date ?? "",
    startTime: item?.startTime ?? "",
    endTime: item?.endTime ?? "",
    reason: item?.reason ?? "",
  });
  const [proof, setProof] = useState<{ file: File; name: string } | null>(null);

  // Live duration + estimated pay (own salary only).
  const startMin = toMin(form.startTime);
  const endMin = toMin(form.endTime);
  const hours = startMin != null && endMin != null && endMin > startMin ? (endMin - startMin) / 60 : 0;
  const showEstimate = form.employeeId === currentEmployeeId && selfRatePerHour > 0 && hours > 0;

  function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/") && file.type !== "application/pdf") {
      toast.error(t.onlyImageOrPdf);
      return;
    }
    // Kept as a File; compressed + uploaded straight to storage on submit.
    setProof({ file, name: file.name });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.employeeId) return toast.error(t.pickEmployeeFirst);
    if (!form.date) return toast.error(t.dateRequired);
    if (!form.startTime || !form.endTime) return toast.error(t.timesRequired);
    if (endMin == null || startMin == null || endMin <= startMin) {
      return toast.error(t.endAfterStart);
    }
    setSaving(true);
    try {
      // Upload proof straight to storage (no body-size limit); send the path.
      let attach: { proofPath?: string; proofFile?: string } = {};
      if (proof) {
        const up = await prepareFileForBucket("overtime-proofs", form.employeeId, proof.file);
        attach = up.path ? { proofPath: up.path } : { proofFile: up.dataUrl ?? undefined };
      }
      const res = await fetch("/api/overtime", {
        // PUT = pengaju memperbaiki & mengirim ulang (status kembali menunggu).
        method: item ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(item ? { id: item.id } : {}),
          employeeId: form.employeeId,
          date: form.date,
          startTime: form.startTime,
          endTime: form.endTime,
          reason: form.reason,
          ...attach,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.request) {
        toast.error(apiErrorMessage(data?.error, locale, res.status));
        return;
      }
      onSubmit(data.request as OvertimeRequest);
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
              <p className="truncate text-xs text-faint">{TEAM_META[selfEmployee!.team].label}</p>
            </div>
          </div>
        </Field>
      ) : (
        <Field label={t.employee}>
          <Select value={form.employeeId} onChange={(e) => setForm((f) => ({ ...f, employeeId: e.target.value }))}>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name} — {TEAM_META[e.team].label}
              </option>
            ))}
          </Select>
        </Field>
      )}

      <Field label={t.overtimeDate}>
        <Input type="date" value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))} required />
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field label={t.startTime}>
          <Input type="time" value={form.startTime} onChange={(e) => setForm((f) => ({ ...f, startTime: e.target.value }))} required />
        </Field>
        <Field label={t.endTime}>
          <Input type="time" value={form.endTime} onChange={(e) => setForm((f) => ({ ...f, endTime: e.target.value }))} required />
        </Field>
      </div>

      <div className="flex items-center justify-between rounded-xl bg-sand px-3 py-2.5 text-sm">
        <span className="text-muted">{t.duration}</span>
        <span className="font-semibold text-ink">{hours > 0 ? t.hours(hours) : "—"}</span>
      </div>
      {showEstimate && (
        <div className="flex items-center justify-between rounded-xl bg-[#e9f0d8] px-3 py-2.5 text-sm">
          <span className="text-forest-700">{t.estimatedPay}</span>
          <span className="font-semibold text-forest-700">{rupiah(overtimePayEstimate(selfRatePerHour, hours, selfContractType))}</span>
        </div>
      )}

      <Field label={t.reasonLabel}>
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
        <Button type="button" variant="outline" className="flex-1" onClick={onCancel} disabled={saving}>
          {t.cancel}
        </Button>
        <Button type="submit" className="flex-1" disabled={saving}>
          {saving && <Loader2 className="h-4 w-4 animate-spin" />}
          {t.submit}
        </Button>
      </div>
    </form>
  );
}

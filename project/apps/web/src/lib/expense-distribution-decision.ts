// D4 — Masraf DAĞITIM UYGUNLUĞU kararı (onay / ret): okuma durumunun ve sunucu yanıtlarının saf sınıflandırması.
//
// Bu karar ödeme, müvekkile gönderim ya da finalize DEĞİLDİR. Yalnız masrafın tahsilat dağıtımında büroya geri
// ödenebilecek ve müvekkil alacağından mahsup edilebilecek masraf sayılıp sayılmayacağını belirler (API: dağıtım
// kesinleştirmesinde geri ödeme satırı ve mahsup yalnız `expenseApprovalStatus = APPROVED` masrafı kabul eder; F07 K8). Karar yalnız PENDING_APPROVAL'dan verilir; sonra değişmez.
//
// Yetki (genel onaycı: PARTNER ya da onay yetkisi verilmiş avukat) ve kişi düzeyi öz-onay kararını SUNUCU verir
// (#3072, O-7). Web rol, rütbe ya da hesap kimliği karşılaştırmasıyla kural ÜRETMEZ; yalnız sunucunun yanıtını açıklar.
// Okuma alanları eksik ya da tanınmazsa durum TAHMİN EDİLMEZ ve karar düğmesi sunulmaz.
import type { ActionErrorContract } from './action-error';

export type DistributionApprovalStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';

/**
 * F06 R03 PR-5 — sunucunun `distributionDecision` alanından okunan salt okunur karar bilgisi. Her alan AYRI AYRI
 * doğrulanır; alan yoksa / tanınmazsa `null` = BİLİNMİYOR (eski yanıt). `null` hiçbir yerde sıfır ya da "yok" sayılmaz.
 */
export interface DistributionDecisionInfo {
  /** Kararı verebilecek bağımsız kişi sayısı; sunucu yalnız kararı bekleyen ve iptal edilmemiş talepte üretir. */
  independentApproverCount: number | null;
  /** Talep edenin kişi kimliği kanıtsız: kartı tamamlanana dek kimse karar veremez (R06 / S34). */
  requesterIdentityUnproven?: true;
  /** İkinci mali yetkili belirlenmedi: kimse onaylayamaz (owner kararı 27.12.2026, soru 51). */
  secondFinanceApproverMissing?: true;
  /** Sunucu "bu kullanıcı bu kararı verebilir" dedi. Alan yoksa / tanınmazsa `false`: düğme çizilmez (FINAL R03 D06-3). */
  canDecide: boolean;
  decidedByName: string | null;
  /** Karar zamanı (ISO 8601; ayrıştırılabilir olduğu doğrulanmıştır). */
  decidedAt: string | null;
  rejectionNote: string | null;
  /** Gerekçe kayıtlı; metin bu kullanıcıya gönderilmemiş olabilir (FINAL R03 D06-2). */
  rejectionNoteRecorded: boolean;
  /** Sunucu ret gerekçesinin kaydını bu kurulumda okuyamıyor (FINAL R03 Y-38 eki). */
  auditInfoUnavailable?: true;
}

/** `GET /expense-requests/pending-distribution-decisions` satırı: kullanıcının görebildiği, dağıtım kararı bekleyen talep (FINAL R03 F06R03-S9-172). */
export interface PendingDistributionItem {
  id: string;
  caseId: string;
  fileNumber: string | null;
  executionFileNumber: string | null;
  clientName: string | null;
  totalAmount: string | number;
  currency: string;
  createdAt: string;
  canDecide?: boolean;
  independentApproverCount: number | null;
  requesterIdentityUnproven?: true;
  /** İkinci mali yetkili belirlenmedi: kimse onaylayamaz (owner kararı 27.12.2026, soru 51). */
  secondFinanceApproverMissing?: true;
}

export interface PendingDistributionPage {
  items: PendingDistributionItem[];
  total: number;
  page: number;
  limit: number;
}

export const UNKNOWN_DISTRIBUTION_DECISION_INFO: DistributionDecisionInfo = {
  independentApproverCount: null,
  canDecide: false,
  decidedByName: null,
  decidedAt: null,
  rejectionNote: null,
  rejectionNoteRecorded: false,
};

export type ExpenseDistributionState =
  | { kind: 'KNOWN'; approvalStatus: DistributionApprovalStatus; cancelled: boolean; decision: DistributionDecisionInfo }
  | { kind: 'UNKNOWN' };

const APPROVAL_STATUSES: ReadonlySet<string> = new Set(['PENDING_APPROVAL', 'APPROVED', 'REJECTED']);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** Satırdaki `distributionDecision` alanı. Alan yoksa (eski yanıt) ya da biçimi tanınmıyorsa bütün değerler bilinmiyor. */
export function readDistributionDecisionInfo(row: unknown): DistributionDecisionInfo {
  const d = record(record(row)?.distributionDecision);
  if (!d) return UNKNOWN_DISTRIBUTION_DECISION_INFO;
  const count = d.independentApproverCount;
  const decidedAt = text(d.decidedAt);
  return {
    independentApproverCount: typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null,
    ...(d.requesterIdentityUnproven === true ? { requesterIdentityUnproven: true as const } : {}),
    ...(d.secondFinanceApproverMissing === true ? { secondFinanceApproverMissing: true as const } : {}),
    canDecide: d.canDecide === true,
    decidedByName: text(d.decidedByName),
    decidedAt: decidedAt !== null && Number.isFinite(Date.parse(decidedAt)) ? decidedAt : null,
    rejectionNote: text(d.rejectionNote),
    rejectionNoteRecorded: d.rejectionNoteRecorded === true,
    ...(d.auditInfoUnavailable === true ? { auditInfoUnavailable: true as const } : {}),
  };
}

/**
 * `GET /expense-requests/by-case/:caseId` satırından dağıtım durumu. İki alan da sunucudan gelmelidir:
 * `expenseApprovalStatus` (dağıtım ekseni) ve `status` (yaşam döngüsü; CANCELLED karar engelidir).
 */
export function readDistributionState(row: unknown): ExpenseDistributionState {
  const r = record(row);
  const approval = r?.expenseApprovalStatus;
  const status = r?.status;
  if (typeof approval !== 'string' || !APPROVAL_STATUSES.has(approval)) return { kind: 'UNKNOWN' };
  if (typeof status !== 'string' || status.trim() === '') return { kind: 'UNKNOWN' };
  return {
    kind: 'KNOWN',
    approvalStatus: approval as DistributionApprovalStatus,
    cancelled: status === 'CANCELLED',
    decision: readDistributionDecisionInfo(r),
  };
}

type KnownDistributionState = Extract<ExpenseDistributionState, { kind: 'KNOWN' }>;

/** Karar bekleyen ve iptal edilmemiş talep. */
function isAwaitingDecision(state: ExpenseDistributionState | undefined): state is KnownDistributionState {
  return state?.kind === 'KNOWN' && state.approvalStatus === 'PENDING_APPROVAL' && !state.cancelled;
}

/**
 * Karar düğmeleri yalnız bekleyen, iptal edilmemiş ve SUNUCUNUN "bu kullanıcı karar verebilir" dediği talepte sunulur
 * (FINAL R03 D06-3). Karar isteğini sunucu yine doğrular.
 */
export function canOfferDistributionDecision(state: ExpenseDistributionState | undefined): boolean {
  return isAwaitingDecision(state) && state.decision.canDecide;
}

/**
 * Kararı bekleyen talepte sunucu bağımsız onaycı sayısını SIFIR bildirdi. Sayı bilinmiyorsa (`null`: eski yanıt, alan
 * okunamadı) ya da durum bilinmiyorsa false: bilinmeyen, "onaycı yok" olarak gösterilmez.
 */
export function hasNoIndependentDistributionApprover(state: ExpenseDistributionState | undefined): boolean {
  return isAwaitingDecision(state) && state.decision.independentApproverCount === 0;
}

/** Kararı bekleyen talep, talep edenin kişi kimliği kanıtsız olduğu için karara kapalı. */
export function isDistributionRequesterUnproven(state: ExpenseDistributionState | undefined): boolean {
  return isAwaitingDecision(state) && state.decision.requesterIdentityUnproven === true;
}

/** Kararı bekleyen talep, ikinci mali yetkili belirlenmediği için onaya kapalı. */
export function isSecondFinanceApproverMissing(state: ExpenseDistributionState | undefined): boolean {
  return isAwaitingDecision(state) && state.decision.secondFinanceApproverMissing === true;
}

export const DISTRIBUTION_SECOND_APPROVER_MISSING_TEXT =
  'İkinci mali yetkili henüz belirlenmedi. Belirlenene kadar dağıtım kararı verilemez; talep bekliyor.';

export const DISTRIBUTION_REQUESTER_UNPROVEN_TEXT =
  'Karar verilemiyor: talebi oluşturanın kişi kartı ya da kartında geçerli TCKN yok. Büro yöneticisi kartı tamamlayınca karar verilebilir; talep bekliyor.';

export const DISTRIBUTION_NO_APPROVER_TITLE = 'Uygun bağımsız onaycı yok';

export const DISTRIBUTION_NO_APPROVER_EXPLANATION =
  'Büroda bu talep için dağıtım kararı verebilecek, talebi oluşturan kişiden bağımsız bir büro ortağı (PARTNER) ya da onay yetkisi verilmiş avukat bulunmuyor. Karar verilemediği sürece bu talebe bağlı masraf iadesi satırı dağıtımda kesinleşemez: iade satırı yalnız dağıtım onayı verilmiş talebe bağlanabilir. Aynı nedenle bu masraf mahsup edilemez. Çözüm: kararı yalnız büronun mali yetki sahibi ya da ikinci mali yetkilisi verebilir; bu kişi talebi oluşturandan farklı olmalı ve dosyanın masraflarını görebilmelidir.';

/** Ret gerekçesi kayıtlı ama metni bu kullanıcıya gönderilmedi (FINAL R03 D06-2). */
export const DISTRIBUTION_NOTE_RESTRICTED = 'kayıtlı; metni yalnız talebi oluşturan ve dağıtım kararı yetkisi olanlar görür.';

/** Kısıtlı kurulum (FINAL R03 Y-38 eki). */
export const DISTRIBUTION_NOTE_UNAVAILABLE = 'bu kurulumda okunamıyor.';

export const DISTRIBUTION_STATUS_LABEL: Record<DistributionApprovalStatus, string> = {
  PENDING_APPROVAL: 'Onay bekliyor: dağıtımda geri ödenmez, mahsup edilemez',
  APPROVED: 'Onaylandı: dağıtımda geri ödemeye ve mahsuba uygun',
  REJECTED: 'Reddedildi: dağıtımda geri ödemeye ve mahsuba alınmaz',
};

export const DISTRIBUTION_APPROVE_EXPLANATION =
  'Onay, bu masrafın tahsilat dağıtımında büroya geri ödenebilecek ve müvekkil alacağından mahsup edilebilecek masraf sayılmasını sağlar. Ödeme ya da mahsup yapmaz, müvekkile bir şey göndermez ve talebi sonlandırmaz. Karar verildikten sonra bu ekrandan değiştirilemez.';

export const DISTRIBUTION_REJECT_EXPLANATION =
  'Ret, bu masrafın tahsilat dağıtımında geri ödemeye alınmamasını ve mahsup edilememesini sağlar. Talebi iptal etmez; ödeme ya da müvekkile bildirim değildir. Karar verildikten sonra bu ekrandan değiştirilemez.';

export const DISTRIBUTION_DECISION_FALLBACK = 'Dağıtım kararı kaydedilemedi.';

export const DISTRIBUTION_MESSAGES = {
  NOT_ELIGIBLE:
    'Bu kararı verme yetkiniz yok. Masraf dağıtım kararını büro ortağı (PARTNER) ya da onay yetkisi verilmiş avukat verebilir. Hiçbir değişiklik yapılmadı.',
  SELF_APPROVAL:
    'Bu masraf talebini siz ya da aynı kişiye ait başka bir hesap oluşturdu; dağıtım kararını başka bir yetkili vermeli. Hiçbir değişiklik yapılmadı.',
  VIEWER: 'Görüntüleyici rolüyle dağıtım kararı verilemez. Hiçbir değişiklik yapılmadı.',
  CASE_CLOSED: 'Dosya kapalı olduğu için dağıtım kararı verilemez. Hiçbir değişiklik yapılmadı.',
  CASE_ARCHIVED: 'Dosya arşivde olduğu için dağıtım kararı verilemez. Hiçbir değişiklik yapılmadı.',
  NOTE_REQUIRED: 'Ret gerekçesi zorunludur; boş ya da yalnız boşluktan oluşan gerekçe kabul edilmez.',
  CONFLICT: 'Talep aynı anda başka bir işlemle değiştirildi; kararınız uygulanmadı.',
  NOT_PENDING: 'Talep artık onay beklemiyor; kararınız uygulanmadı.',
  CANCELLED: 'Talep iptal edilmiş; dağıtım kararı verilemez.',
} as const;

export type DistributionDecisionFailureKind =
  | 'NOT_ELIGIBLE'
  | 'SELF_APPROVAL'
  | 'VIEWER'
  | 'CASE_GATE'
  | 'NOTE_REQUIRED'
  | 'CONFLICT'
  | 'NOT_PENDING'
  | 'CANCELLED'
  | 'OTHER';

export interface DistributionDecisionFailure {
  kind: DistributionDecisionFailureKind;
  message: string;
  /** Sunucu talebin durumunun değiştiğini bildirdi: talep yeniden okunmalı (karar YENİDEN GÖNDERİLMEZ). */
  reread: boolean;
}

/**
 * `raw`: istemcinin fırlattığı ham hata (`body` + `status`). `actionError`: aynı hatanın `toActionError` ile güvenli
 * kullanıcı yüzeyi; sınıflanamayan her durumda mesaj BUNDAN gelir (bilinmeyen hata gizlenmez).
 *
 * Sunucu sözleşmesi (expense-request.service.ts `decideDistribution`, CPE kapısı, VIEWER kapısı):
 *  - 403 `EXPENSE_APPROVER_NOT_ELIGIBLE` · 400 `SELF_APPROVAL_FORBIDDEN` · 403 `VIEWER_WRITE_DENIED`
 *  - 403 `GATE_BLOCKED` + `blockedBy.gateCode` (CASE_CLOSED / CASE_ARCHIVED)
 *  - 409 (eşzamanlı değişti)
 *  - 400 KODSUZ: "İptal edilmiş masraf talebi …", "Yalnız PENDING_APPROVAL masraf …", "Reddetme gerekçesi (note) zorunludur."
 * Kodsuz üç yanıt yalnız metinle tanınır; metin değişirse yanıt OTHER olarak aynen gösterilir (güvenli taraf).
 */
export function classifyDistributionDecisionFailure(
  raw: unknown,
  actionError: ActionErrorContract,
): DistributionDecisionFailure {
  const e = record(raw);
  const body = record(e?.body) ?? record(record(e?.response)?.data);
  const status = typeof e?.status === 'number' ? e.status : undefined;
  const code = typeof body?.code === 'string' ? body.code : undefined;
  const message = typeof body?.message === 'string' ? body.message : '';

  if (code === 'EXPENSE_APPROVER_NOT_ELIGIBLE') return { kind: 'NOT_ELIGIBLE', message: DISTRIBUTION_MESSAGES.NOT_ELIGIBLE, reread: false };
  if (code === 'SELF_APPROVAL_FORBIDDEN') return { kind: 'SELF_APPROVAL', message: DISTRIBUTION_MESSAGES.SELF_APPROVAL, reread: false };
  if (code === 'VIEWER_WRITE_DENIED') return { kind: 'VIEWER', message: DISTRIBUTION_MESSAGES.VIEWER, reread: false };
  if (code === 'GATE_BLOCKED') {
    const gateCode = record(body?.blockedBy)?.gateCode;
    if (gateCode === 'CASE_CLOSED') return { kind: 'CASE_GATE', message: DISTRIBUTION_MESSAGES.CASE_CLOSED, reread: false };
    if (gateCode === 'CASE_ARCHIVED') return { kind: 'CASE_GATE', message: DISTRIBUTION_MESSAGES.CASE_ARCHIVED, reread: false };
  }
  if (status === 409) return { kind: 'CONFLICT', message: DISTRIBUTION_MESSAGES.CONFLICT, reread: true };
  if (status === 400 && code === undefined) {
    if (message.startsWith('İptal edilmiş masraf talebi')) return { kind: 'CANCELLED', message: DISTRIBUTION_MESSAGES.CANCELLED, reread: true };
    if (message.startsWith('Yalnız PENDING_APPROVAL masraf')) return { kind: 'NOT_PENDING', message: DISTRIBUTION_MESSAGES.NOT_PENDING, reread: true };
    if (message.includes('gerekçesi (note) zorunlu')) return { kind: 'NOTE_REQUIRED', message: DISTRIBUTION_MESSAGES.NOTE_REQUIRED, reread: false };
  }
  return { kind: 'OTHER', message: actionError.message, reread: false };
}

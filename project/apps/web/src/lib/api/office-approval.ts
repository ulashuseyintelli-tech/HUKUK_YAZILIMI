/**
 * Office Approval API Client — inbox/detail okuma + karar aksiyonları (P4 Decision UI).
 *
 * Backend: office-approval.controller.ts
 *  - GET  /office-approvals/inbox · GET /office-approvals/mine · GET /office-approvals/:id
 *  - POST /office-approvals/:id/{approve,reject,request-revision,approve-with-changes,cancel}
 * Karar uçları DECISION-ONLY: yalnız status geçişi yapar, execution TETİKLEMEZ (deferred, P4-5).
 * Yetki backend'de (self-approval yasağı, approver-eligibility, requester-only cancel) — FE taklit etmez.
 */
import { apiClient } from "./client";

export type OfficeApprovalStatusValue =
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "APPROVED_WITH_CHANGES"
  | "REVISION_REQUESTED"
  | "REJECTED"
  | "CANCELLED"
  | "EXPIRED";

/** LIST (inbox) özet — backend toSummaryDto ile birebir (ham savedIntent İÇERMEZ). */
export interface OfficeApprovalSummary {
  id: string;
  actionCode: string;
  targetType: string;
  targetRef: string;
  status: OfficeApprovalStatusValue;
  executionStatus: string;
  requesterUserId: string;
  approverUserId: string | null;
  hasReplacement: boolean;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
  expiresAt: string | null;
  /** Talep edenin görünen adı (sunucu, talebin kiracısından çözer); bulunamazsa / eski sunucuda yok. */
  requesterName?: string | null;
  /**
   * Bekleyen taleplerde sunucunun güncel eylem ve kullanıcı değerlendirmesi.
   * `independentApproverCount`: 0 = uygun bağımsız onaycı gerçekten yok; null = sayılamadı (talep edenin kişi kimliği
   * çözülemedi ya da masraf gönderim talebinin hedef masraf kaydı okunamadı). null hiçbir yerde 0 gibi ele alınmaz ve
   * karar yetkisi üretmez (`canDecide` sunucudan gelir).
   */
  independentApproverCount?: number | null;
  canDecide?: boolean;
  viaDelegation?: true;
  canCancel?: boolean;
  /** Talebi şu an hiç kimsenin karara bağlayamamasının neden kodu (B03-b, K-EK-03); metni `approval-blocked-reason` verir. Eski sunucuda yok. */
  blockedReason?: string | null;
}

/**
 * Onay Kutusu görünüm bağlamı — sunucu ekler (kişi adları + GÜNCEL dosya). Dosya numarası ve kalem adı yalnız aktörün dosya
 * görme kapsamındaysa (VISIBLE) gelir. Kayıtlı niyet (savedIntent) talep anındaki kayıttır; bu bağlam güncel kayıttır.
 */
export interface OfficeApprovalDisplayContext {
  requesterName: string | null;
  approverName: string | null;
  case: {
    status: "VISIBLE" | "NOT_VISIBLE" | "NOT_FOUND" | "NOT_APPLICABLE";
    caseId: string | null;
    fileNumber: string | null;
    claimItemLabel: string | null;
    intentCaseMatches: boolean | null;
  };
  /** İptali istenen tahsilatın güncel kaydı; dosya ya da mali içerik kişiye kapalıysa sunucu hiç göndermez. */
  collection?: { amount: string; currency: string; date: string; clientNames: string[] };
}

/** DETAIL — backend toDetailDtoForViewer ile birebir. savedIntent bazı durumlarda sunucu tarafında maskelenmiş olabilir. */
export interface OfficeApprovalDetail extends OfficeApprovalSummary {
  savedIntent: unknown;
  /** Mali içerik kişiye kapalıysa null (özet, bilinen alanlarla tutarı deneyerek buldururdu). */
  payloadHash: string | null;
  replacementSavedIntent: unknown | null;
  replacementPayloadHash: string | null;
  decisionNote: string | null;
  executedAt: string | null;
  payoutExecution?: {
    validUntil: string | null;
    approvalExpired: boolean;
    canFinalize: boolean;
    canRequestRenewal: boolean;
    recordedPayoutId: string | null;
  };
  financeVisibility?: {
    applied: boolean;
    level: "LEGACY_FULL" | "CONTROLLED_FULL" | "MASKED";
    contractVersion: string | null;
    maskedFields: string[];
  };
  displayContext?: OfficeApprovalDisplayContext;
}

interface OfficeApprovalListResponse {
  success: boolean;
  data: OfficeApprovalSummary[];
}

interface OfficeApprovalDetailResponse {
  success: boolean;
  data: OfficeApprovalDetail;
}

export const officeApprovalApi = {
  /**
   * GET /office-approvals/inbox — approver'ın eyleme geçebileceği bekleyenler (kendi talepleri hariç).
   * Kutu izni yoksa 403 iletilir. Boş liste, yetkili kullanıcıya ait sonuç bulunmadığını belirtir.
   */
  getInbox: async (status?: OfficeApprovalStatusValue | ""): Promise<OfficeApprovalSummary[]> => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    const { data } = await apiClient.get<OfficeApprovalListResponse>(`/office-approvals/inbox${qs}`);
    return data.data;
  },

  /**
   * GET /office-approvals/mine — çağıranın KENDİ oluşturduğu talepler (tüm statüler, requester=self).
   * PAYOUT-APPROVAL-2 PR-2b: payout talebi sahibinin "onay bekliyor/onaylandı, kesinleştir" akışı
   * bunu kullanır — inbox() bunun tersini yapar (kendi talebini HARİÇ tutar), mine() tam tersi.
   */
  getMine: async (status?: OfficeApprovalStatusValue | ""): Promise<OfficeApprovalSummary[]> => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    const { data } = await apiClient.get<OfficeApprovalListResponse>(`/office-approvals/mine${qs}`);
    return data.data;
  },

  /** GET /office-approvals/:id — tenant-scoped + görünürlük (requester ∨ eligible-approver); aksi 404. */
  getDetail: async (id: string): Promise<OfficeApprovalDetail> => {
    const { data } = await apiClient.get<OfficeApprovalDetailResponse>(`/office-approvals/${encodeURIComponent(id)}`);
    return data.data;
  },

  /** POST /office-approvals/:id/approve — status→APPROVED; not opsiyonel. Execution tetiklemez. */
  approve: async (id: string, note?: string): Promise<OfficeApprovalDetail> => {
    const { data } = await apiClient.post<OfficeApprovalDetailResponse>(
      `/office-approvals/${encodeURIComponent(id)}/approve`,
      note && note.trim() ? { note: note.trim() } : {},
    );
    return data.data;
  },

  /** POST /office-approvals/:id/reject — gerekçe (note) ZORUNLU (backend @MinLength). */
  reject: async (id: string, note: string): Promise<OfficeApprovalDetail> => {
    const { data } = await apiClient.post<OfficeApprovalDetailResponse>(
      `/office-approvals/${encodeURIComponent(id)}/reject`,
      { note },
    );
    return data.data;
  },

  /** POST /office-approvals/:id/request-revision — revizyon notu ZORUNLU; REVISION_REQUESTED ≠ REJECTED. */
  requestRevision: async (id: string, note: string): Promise<OfficeApprovalDetail> => {
    const { data } = await apiClient.post<OfficeApprovalDetailResponse>(
      `/office-approvals/${encodeURIComponent(id)}/request-revision`,
      { note },
    );
    return data.data;
  },

  /**
   * POST /office-approvals/:id/approve-with-changes — replacementSavedIntent ZORUNLU (opaque obje);
   * orijinal savedIntent backend'de ASLA ezilmez, değişiklik ayrı iz bırakır.
   */
  approveWithChanges: async (
    id: string,
    replacementSavedIntent: Record<string, unknown>,
    note?: string,
  ): Promise<OfficeApprovalDetail> => {
    const { data } = await apiClient.post<OfficeApprovalDetailResponse>(
      `/office-approvals/${encodeURIComponent(id)}/approve-with-changes`,
      note && note.trim() ? { replacementSavedIntent, note: note.trim() } : { replacementSavedIntent },
    );
    return data.data;
  },

  /** POST /office-approvals/:id/cancel — YALNIZ talep sahibi (backend enforce); PENDING dışında 409. */
  cancel: async (id: string): Promise<OfficeApprovalDetail> => {
    const { data } = await apiClient.post<OfficeApprovalDetailResponse>(
      `/office-approvals/${encodeURIComponent(id)}/cancel`,
      {},
    );
    return data.data;
  },
};

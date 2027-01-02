import { api } from "@/lib/api";
import { apiClient } from "./client";

/** Büronun faiz oranı tablosu. Satır doğrudan yazılmaz: aday hazırlanır, mali yetki sahibi onaylar (S3-B, S29). */
export interface RateListRow {
  id: string;
  /** ISO gün, dahil. */
  validFrom: string;
  /** ISO gün, dahil; eski satırda boş olabilir. */
  validTo: string | null;
  /** Kesir: 0.31 = yıllık %31. */
  annualRate: number;
  status: "KULLANILIR" | "DOGRULANMAMIS" | "YERINE_GECILDI";
  current: boolean;
  source: string | null;
  sourceUrl: string | null;
  gazetteDate: string | null;
  gazetteNumber: string | null;
  verifiedAt: string | null;
  verificationMethod: string | null;
  calculationMethod: string | null;
  sourceDocumentId: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  recordedAt: string;
  previousRateId: string | null;
  changeReason: string | null;
}

export interface RateHistoryRow {
  at: string;
  action: "EKLENDI" | "YERINE_GECILDI";
  validFrom: string;
  validTo: string | null;
  annualRate: number;
  reason: string | null;
}

export interface RateListType {
  interestType: string;
  name: string;
  rows: RateListRow[];
  /** Hesapta kullanılan ilk satırın başlangıcı; yoksa null. */
  startsOn: string | null;
  warnings: string[];
  history: RateHistoryRow[];
}

export interface RateList {
  today: string;
  /** Kullanıcı büronun mali yetki sahibi mi? */
  canChange: boolean;
  types: RateListType[];
}

export const getInterestRates = async (): Promise<RateList> => (await apiClient.get<RateList>("/interest-rates")).data;

/** TTK m.1530/7 asgari giderim tutarı (TL); faiz oranından ayrı onaylanır. */
export interface MinimumRecoveryRow {
  id: string;
  validFrom: string;
  validTo: string;
  amount: number;
  active: boolean;
  current: boolean;
  source: string;
  sourceUrl: string;
  sourceDocumentId: string | null;
  approvedBy: string;
  approvedAt: string;
  recordedAt: string;
  previousVersionId: string | null;
  changeReason: string;
}

export interface MinimumRecovery {
  rows: MinimumRecoveryRow[];
  warnings: string[];
}

export type OfficialValueKind = "LEGAL_3095" | "COMMERCIAL_AVANS_3095_2_2" | "TTK_1530" | "TTK_1530_ASGARI_GIDERIM";

export interface RateProposal {
  id: string;
  kind: OfficialValueKind;
  name: string;
  validFrom: string;
  validTo: string;
  annualRate: number | null;
  amount: number | null;
  source: string;
  sourceUrl: string;
  gazetteDate: string | null;
  gazetteNumber: string | null;
  verifiedAt: string;
  calculationMethod: string;
  origin: "ELLE" | "KAYITLI_TARIHCE" | "RESMI_KAYNAK_DENETIMI";
  document: { id: string; fileName: string; sha256: string } | null;
  /** Yerine geçeceği sürüm; metin olarak. */
  previousVersion: string | null;
  preparedBy: string;
  preparedReason: string;
  preparedAt: string;
  status: "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI" | "GECERSIZ" | "YERINE_GECILDI";
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
}

export interface RateProposals {
  pending: RateProposal[];
  decided: RateProposal[];
  /** Otomatik resmî kaynak denetimi açık mı? */
  automaticCheck: boolean;
}

export interface ManualRateEntry {
  kind: OfficialValueKind;
  year: number;
  half?: 1 | 2;
  decemberPercent?: number;
  junePercent?: number;
  percent?: number;
  amount?: number;
  seenOn: string;
  sourceUrl: string;
  gazetteDate?: string;
  gazetteNumber?: string;
  reason: string;
  documentId: string;
}

export const getMinimumRecovery = async (): Promise<MinimumRecovery> => (await apiClient.get<MinimumRecovery>("/interest-rates/minimum-recovery")).data;

/** Yalnız mali yetki sahibi; başkasına sunucu 403 verir. */
export const rateProposals = {
  list: async (): Promise<RateProposals> => (await apiClient.get<RateProposals>("/interest-rates/proposals")).data,
  prepare: async (entry: ManualRateEntry) => (await api.post<{ prepared: number }>("/interest-rates/proposals", entry)).data,
  prepareCatalog: async (kind: OfficialValueKind) => (await api.post<{ prepared: number }>("/interest-rates/proposals/catalog", { kind })).data,
  attachDocument: async (ids: string[], documentId: string) => (await api.post<{ updated: number }>("/interest-rates/proposals/attach-document", { ids, documentId })).data,
  approve: async (ids: string[], reason: string) => (await api.post<{ approved: number }>("/interest-rates/proposals/approve", { ids, reason })).data,
  reject: async (ids: string[], reason: string) => (await api.post<{ rejected: number }>("/interest-rates/proposals/reject", { ids, reason })).data,
  uploadDocument: async (file: File) => {
    const body = new FormData();
    body.append("file", file);
    return (await api.post<{ id: string; fileName: string; sha256: string }>("/interest-rates/documents", body)).data;
  },
};

export const getRateDocument = async (id: string): Promise<Blob> => (await apiClient.get<Blob>(`/interest-rates/documents/${encodeURIComponent(id)}`, { responseType: "blob" })).data;

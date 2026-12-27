import { apiClient } from "./client";

/** Büronun faiz oranı tablosu — salt okuma. Sunucuda yazma ucu yoktur. */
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
  canChange: boolean;
  types: RateListType[];
}

export const getInterestRates = async (): Promise<RateList> => (await apiClient.get<RateList>("/interest-rates")).data;

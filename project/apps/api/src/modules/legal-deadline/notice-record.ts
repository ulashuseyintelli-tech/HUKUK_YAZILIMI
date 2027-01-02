import type { Prisma, ServiceCompletionMode } from "@prisma/client";

/**
 * `Tebligat.metadata.service`: tebliğin kendi sütunu olmayan bilgileri (owner kararı 27.12.2026, soru 57 ve 71). Başka anahtarlara dokunulmaz.
 * - `tk20`: TK 20'nin nasıl ve hangi gün tamamlandığı,
 * - `irregular`: usulsüz tebliğ (TK 32); muhatabın beyan ettiği öğrenme günü, beyan yoksa null,
 * - `publication`: ilanen tebliğde merciin belirlediği, yedi günden uzun süre ve kararı (TK 31); kayıt yoksa süre yedi gündür,
 * - `electronicResults`: görevli avukatın yazdığı elektronik tebligat sonuçları (soru 26/A); günü, dayanak belgesi, gerekçesi. Üstüne yazılmaz,
 * - `corrections`: tarih düzeltmelerinin eski ve yeni değerleri, gerekçesi, yapanı ve zamanı.
 */
export interface NoticeCorrection {
  at: string;
  by: string;
  reason: string;
  from: Record<string, string | null>;
  to: Record<string, string | null>;
}
export interface ElectronicResult {
  at: string;
  by: string;
  outcome: "DELIVERED" | "NOT_DELIVERED";
  day: string;
  evidence: string;
  reason: string;
}
export interface NoticeRecord {
  tk20?: { mode: Extract<ServiceCompletionMode, "NOTICE_POSTED" | "DELIVERED_TO_AUTHORIZED_PERSON">; day: string; basis?: string | null };
  irregular?: { declaredDay: string | null };
  publication?: { days: number; evidence: string };
  electronicResults?: ElectronicResult[];
  corrections?: NoticeCorrection[];
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export const noticeRecordOf = (metadata: unknown): NoticeRecord => (isObject(metadata) && isObject(metadata.service) ? (metadata.service as NoticeRecord) : {});

export const withNoticeRecord = (metadata: unknown, record: NoticeRecord): Prisma.InputJsonObject =>
  ({ ...(isObject(metadata) ? metadata : {}), service: JSON.parse(JSON.stringify(record)) }) as Prisma.InputJsonObject;

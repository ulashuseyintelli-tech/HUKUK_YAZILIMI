import { nafakaClaimProblem } from '@/lib/nafaka-months';
import { turkeyToday } from '@/lib/turkey-calendar';
import { claimPresentmentProblem } from '@/lib/presentment-day';
import { INSTRUMENT_TYPE_LABELS, type InstrumentType } from '@/components/debtor/ocr-instrument';

export interface CreateCaseDueInput {
  type: string;
  description?: string;
  amount?: string | number;
  dueDate: string;
  interestType?: string | null;
  interestTypeCode?: string | null;
  interestRate?: number | null;
  interestAccrualStatus?: 'NO_INTEREST' | 'UNKNOWN';
  noInterestReason?: string;
  interestAmount?: number;
  interestStartDate?: string;
  interestEndDate?: string;
  // FATURA (G2b): belge/KDV metadata → backend DueDto (G2a) → kanonik ClaimItem.referenceNo/sourceDocumentType/metadata.kdv
  sourceDocumentNo?: string;
  sourceDocumentType?: string;
  hasKdv?: boolean;
  kdvRate?: number;
  kdvAmount?: number;
  // PR-2c-2: belge-özel alanlar → backend DueDto (PR-2c-1) → ClaimItem.referenceNo/issueDate/metadata.ilam|kira
  issueDate?: string;
  ilamMahkeme?: string;
  ilamEsasNo?: string;
  ilamKararNo?: string;
  kiraDonemBaslangic?: string;
  kiraDonemBitis?: string;
  // Açılış beyanları: vekâlet ücreti kaynağı ve ilam kesinleşme tarihi açılışta kaleme yazılır (yalnız açık girdi).
  attorneyFeeBasis?: 'JUDGMENT_AWARDED' | 'ENFORCEMENT_TARIFF';
  /** Komisyonun hukuki dayanağı (S25); yalnız KOMISYON. */
  commissionBasis?: 'KAMBIYO_SENEDI' | 'DIGER';
  /** Aylık nafaka anahtarı (S27). */
  nafakaPeriodKey?: string;
  ilamKesinlesmeTarihi?: string;
  // GEÇİCİ: "faiz işler" beyanı + sorumluluk seçimi. Due gövdesiyle GÖNDERİLMEZ; `buildOpeningClaimRequests`
  // (case-opening-claims) bunları `openingClaimRequests` bloğuna, gönderilen sıra numarasıyla taşır.
  opening?: import('./case-opening-claims').OpeningDueDeclaration;
}

export interface CreateCaseDuePayload {
  type: string;
  description?: string;
  amount: number;
  dueDate: string;
  interestType?: string | null;
  interestTypeCode?: string | null;
  interestRate?: number | null;
  interestAccrualStatus?: 'NO_INTEREST' | 'UNKNOWN';
  noInterestReason?: string;
  interestAmount?: number;
  interestStartDate?: string;
  interestEndDate?: string;
  sourceDocumentNo?: string;
  sourceDocumentType?: string;
  hasKdv?: boolean;
  kdvRate?: number;
  kdvAmount?: number;
  // PR-2c-2: belge-özel alanlar (passthrough)
  issueDate?: string;
  ilamMahkeme?: string;
  ilamEsasNo?: string;
  ilamKararNo?: string;
  kiraDonemBaslangic?: string;
  kiraDonemBitis?: string;
  attorneyFeeBasis?: 'JUDGMENT_AWARDED' | 'ENFORCEMENT_TARIFF';
  /** Komisyonun hukuki dayanağı (S25); yalnız KOMISYON. */
  commissionBasis?: 'KAMBIYO_SENEDI' | 'DIGER';
  /** Aylık nafaka anahtarı (S27). */
  nafakaPeriodKey?: string;
  ilamKesinlesmeTarihi?: string;
}

// NOT: tutarı sıfır / boş satırı düşüren süzgeç `buildOpeningClaimRequests` (case-opening-claims) ile AYNI olmalıdır;
// açılış beyanları kalemi bu fonksiyonun ÜRETTİĞİ sıra numarasıyla gösterir.
export function buildCreateCaseDuesPayload(dues: CreateCaseDueInput[]): CreateCaseDuePayload[] {
  return dues
    .filter((due) => due.amount && Number.parseFloat(String(due.amount)) > 0)
    .map((due) => ({
      type: due.type,
      description: claimDescriptionOrUndefined(due.description),
      amount: Number.parseFloat(String(due.amount)),
      dueDate: due.dueDate,
      interestType: due.interestType,
      interestTypeCode: due.interestTypeCode,
      interestRate: due.interestRate,
      interestAccrualStatus: due.interestAccrualStatus,
      noInterestReason: due.noInterestReason,
      interestAmount: due.interestAmount,
      interestStartDate: due.interestStartDate,
      interestEndDate: due.interestEndDate,
      // FATURA (G2b): belge/KDV alanlarını payload'a taşı (yoksa undefined)
      sourceDocumentNo: due.sourceDocumentNo,
      sourceDocumentType: due.sourceDocumentType,
      hasKdv: due.hasKdv,
      kdvRate: due.kdvRate,
      kdvAmount: due.kdvAmount,
      // PR-2c-2: belge-özel alanlar (İLAM/KİRA/issueDate) → payload (yoksa undefined)
      issueDate: due.issueDate,
      ilamMahkeme: due.ilamMahkeme,
      ilamEsasNo: due.ilamEsasNo,
      ilamKararNo: due.ilamKararNo,
      kiraDonemBaslangic: due.kiraDonemBaslangic,
      kiraDonemBitis: due.kiraDonemBitis,
      // Açılış beyanları: kaleme açılışta yazılan iki alan (yoksa undefined). `opening` bilinçli olarak TAŞINMAZ.
      attorneyFeeBasis: due.attorneyFeeBasis,
      commissionBasis: due.commissionBasis,
      nafakaPeriodKey: due.nafakaPeriodKey,
      ilamKesinlesmeTarihi: due.ilamKesinlesmeTarihi,
    }));
}

const DUE_INTEREST_VALIDATION_PATH = /^dues\.(\d+)\.(interestType|interestTypeCode|interestRate)\b/;

export function formatCaseDueValidationError(error: unknown): string | null {
  const body = (error as { body?: { message?: unknown } } | null)?.body;
  const messages = Array.isArray(body?.message)
    ? body!.message.filter((value): value is string => typeof value === 'string')
    : typeof body?.message === 'string'
      ? [body.message]
      : [];
  for (const message of messages) {
    const match = DUE_INTEREST_VALIDATION_PATH.exec(message);
    if (!match) continue;
    const index = Number(match[1]) + 1;
    const field = match[2];
    return field === 'interestRate'
      ? `${index}. alacak kalemindeki sabit faiz oranı geçersiz veya eksik.`
      : `${index}. alacak kalemindeki faiz türü geçersiz.`;
  }
  return null;
}

/**
 * POST /cases evrak kabul reddi — API kararlı kodları (dosya HİÇ oluşmaz). Web evrak kaydını dues[]'a
 * koymadan instruments[]'a taşır (manuel çek/senet `source: MANUAL`; çoklu OCR evrakı); API eskiden
 * kapalı kaynaktaki ya da işlenemeyen kaydı sessizce atlıyor, dosya evrak/anapara olmadan açılıyordu.
 */
export const MANUAL_CASE_INSTRUMENTS_DISABLED = 'MANUAL_CASE_INSTRUMENTS_DISABLED';
export const OCR_CASE_INSTRUMENTS_DISABLED = 'OCR_CASE_INSTRUMENTS_DISABLED';
export const CASE_INSTRUMENT_SOURCES_DISABLED = 'CASE_INSTRUMENT_SOURCES_DISABLED';
export const CASE_INSTRUMENT_UNPROCESSABLE = 'CASE_INSTRUMENT_UNPROCESSABLE';

const INSTRUMENT_REJECTION_REASON_LABELS: Record<string, string> = {
  NOT_KAMBIYO: 'kambiyo senedi (çek/senet/poliçe) değil',
  DOCUMENT_NO_MISSING: 'belge/seri numarası eksik',
  AMOUNT_NOT_POSITIVE: 'tutar sıfır veya negatif',
  CURRENCY_MISSING: 'para birimi eksik',
  ISSUE_DATE_MISSING: 'düzenleme/keşide tarihi eksik',
  PRESENTMENT_SOURCE_MISSING: 'ibraz gününün dayanağı yazılmamış; dayanağı yazın ya da ibraz gününü boş bırakın',
  PRESENTMENT_DAY_MISSING: 'ibraz gününün dayanağı yazılmış ama günü boş; ibraz gününü yazın',
  PRESENTMENT_ONLY_FOR_CHECK: 'ibraz günü yalnız çeke yazılır; ibraz gününü silin',
  PRESENTMENT_DAY_INVALID: 'ibraz günü geçerli bir tarih değil; ibraz gününü düzeltin',
  PRESENTMENT_DAY_IN_FUTURE: 'ibraz günü bugünden sonra yazılmış; ibraz gününü düzeltin',
};

const positiveInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;

const ADMISSION_STOPPED = 'dosyaya yazılamayacağı için işlem durduruldu (anapara eksik kalmasın diye).';
const CONTACT_ADMIN = 'lütfen sistem yöneticinize başvurun.';

/**
 * POST /cases evrak kabul reddini (kararlı `body.code`) kaynak türüne uygun okunur Türkçe mesaja çevirir;
 * tanınmayan hata → null (çağıran mevcut biçimleyicilere düşer). Sunucu metnine değil KODA bağlıdır.
 * Kaynak (MANUAL/OCR) yeniden sınıflandırılmaz; taslak ve tarama sonucu çağıran tarafından korunur.
 */
export function formatCaseCreateAdmissionError(error: unknown): string | null {
  const body = (error as { body?: Record<string, unknown> } | null)?.body;
  if (!body || typeof body !== 'object') return null;
  const manual = positiveInt(body.manualInstrumentCount);
  const ocr = positiveInt(body.ocrInstrumentCount);

  switch (body.code) {
    case MANUAL_CASE_INSTRUMENTS_DISABLED:
      return (
        'Takip oluşturulmadı: manuel çek/senet kaydı sunucuda kapalı. ' +
        `${manual ? `${manual} çek/senet kalemi` : 'Çek/senet kalemleri'} ${ADMISSION_STOPPED} ` +
        `Girdiğiniz bilgiler silinmedi; ${CONTACT_ADMIN}`
      );
    case OCR_CASE_INSTRUMENTS_DISABLED:
      return (
        'Takip oluşturulmadı: taranan (OCR) evrak kaydı sunucuda kapalı. ' +
        `${ocr ? `${ocr} taranan evrak` : 'Taranan evraklar'} ${ADMISSION_STOPPED} ` +
        `Girdiğiniz bilgiler ve tarama sonucu silinmedi; ${CONTACT_ADMIN}`
      );
    case CASE_INSTRUMENT_SOURCES_DISABLED:
      return (
        'Takip oluşturulmadı: manuel çek/senet ve taranan (OCR) evrak kaydı sunucuda kapalı. ' +
        `${manual && ocr ? `${manual} manuel ve ${ocr} taranan evrak` : 'Evraklar'} ${ADMISSION_STOPPED} ` +
        `Girdiğiniz bilgiler ve tarama sonucu silinmedi; ${CONTACT_ADMIN}`
      );
    case CASE_INSTRUMENT_UNPROCESSABLE: {
      const items = (Array.isArray(body.items) ? body.items : []).filter(
        (i): i is { index: number; type?: string; reason?: string } =>
          !!i && typeof i === 'object' && Number.isInteger((i as { index?: unknown }).index),
      );
      const detail = items
        .slice(0, 5)
        .map((i) => {
          const label = INSTRUMENT_TYPE_LABELS[i.type as InstrumentType] ?? 'Belge';
          return `${i.index + 1}. evrak (${label}): ${INSTRUMENT_REJECTION_REASON_LABELS[i.reason ?? ''] ?? 'işlenemiyor'}`;
        })
        .join('; ');
      return (
        `Takip oluşturulmadı: ${items.length > 0 ? `${items.length} evrak kaydı` : 'Bazı evrak kayıtları'} dosyaya işlenemiyor` +
        `${detail ? ` — ${detail}` : ''}. Anapara eksik kalmasın diye işlem durduruldu. ` +
        `${items.length === 0 || items.some((i) => !i.reason || i.reason === 'NOT_KAMBIYO') ? 'Kambiyo senedi olmayan belgeler (fatura vb.) evrak olarak değil alacak kalemi olarak girilmelidir; diğer' : 'Diğer'} bilgileriniz silinmedi.`
      );
    }
    default:
      return null;
  }
}

/** G2b — OCR debtInfo (FATURA) için Due'ya gidecek belge/KDV alanları (SAF). */
export interface FaturaDueFields {
  sourceDocumentNo?: string;
  sourceDocumentType?: string;
  hasKdv?: boolean;
  kdvRate?: number;
  kdvAmount?: number;
}

/**
 * G2b (scan-only fatura) — OCR tek-belge tarama sonucundan (debtInfo + documentType) Due'nun belge/KDV
 * alanlarını çıkarır. YALNIZ documentType==="FATURA" iken doldurur (aksi → {}). amount=KDV-dahil genel
 * toplam zaten debtInfo.amount'ta (G1 prompt). PRINCIPAL üzerinde gömülü bilgi (O-1=A); ayrı TAX_KDV YOK.
 */
export function faturaDueFieldsFromDebtInfo(
  debtInfo: { documentNo?: string; kdvRate?: number; kdvAmount?: number },
  documentType?: string,
): FaturaDueFields {
  if (documentType !== "FATURA") return {};
  return {
    sourceDocumentNo: debtInfo.documentNo || undefined,
    sourceDocumentType: "FATURA",
    hasKdv: debtInfo.kdvRate != null,
    kdvRate: debtInfo.kdvRate,
    kdvAmount: debtInfo.kdvAmount,
  };
}

/**
 * PR-2c-2 — manuel sihirbaz kalemi (AlacakKalemi) için Due'ya gidecek belge-özel alanlar (SAF, test edilebilir).
 * Backend PR-2c-1 kontratı: sourceDocumentNo/issueDate → ClaimItem.referenceNo/issueDate;
 * ilam* → metadata.ilam + referenceNo (esas/karar birleşik); kira* → metadata.kira.
 * davaTarihi KAPSAM DIŞI (faiz semantiği; PR-2c-2'de UI'a sokulmaz). CEK/SENET/diğer → {} (instruments track / dokunulmaz).
 */
export interface ClaimDocumentFields {
  sourceDocumentNo?: string;
  sourceDocumentType?: string;
  issueDate?: string;
  ilamMahkeme?: string;
  ilamEsasNo?: string;
  ilamKararNo?: string;
  kiraDonemBaslangic?: string;
  kiraDonemBitis?: string;
}

export function buildClaimDocumentFields(item: {
  kalemTuru?: string;
  faturaBilgileri?: { faturaNo?: string; faturaTarihi?: string };
  ilamBilgileri?: { mahkemeAdi?: string; esasNo?: string; kararNo?: string; ilamTarihi?: string };
  kiraBilgileri?: { donemBaslangic?: string; donemBitis?: string };
}): ClaimDocumentFields {
  switch (item?.kalemTuru) {
    case "FATURA": {
      const f = item.faturaBilgileri;
      const out: ClaimDocumentFields = { sourceDocumentType: "FATURA" };
      if (f?.faturaNo) out.sourceDocumentNo = f.faturaNo;
      if (f?.faturaTarihi) out.issueDate = f.faturaTarihi;
      return out;
    }
    case "ILAM": {
      const i = item.ilamBilgileri;
      const out: ClaimDocumentFields = { sourceDocumentType: "ILAM" };
      if (i?.mahkemeAdi) out.ilamMahkeme = i.mahkemeAdi;
      if (i?.esasNo) out.ilamEsasNo = i.esasNo;
      if (i?.kararNo) out.ilamKararNo = i.kararNo;
      if (i?.ilamTarihi) out.issueDate = i.ilamTarihi;
      return out;
    }
    case "KIRA": {
      const k = item.kiraBilgileri;
      const out: ClaimDocumentFields = { sourceDocumentType: "KIRA" };
      if (k?.donemBaslangic) out.kiraDonemBaslangic = k.donemBaslangic;
      if (k?.donemBitis) out.kiraDonemBitis = k.donemBitis;
      return out;
    }
    default:
      return {};
  }
}

/**
 * PR-i1 (İLAM çoklu-kalem cila — genel fer'i/masraf foundation) — sihirbaz kalem tipini (kalemTuru)
 * doğru DueType'a eşler; standalone girilen fer'i/masraf kalemi motorda yanlışlıkla PRINCIPAL'a
 * DÜŞMESİN. Backend DUE_TO_CLAIM_ITEM köprüsü bu DueType'ları kanonik ClaimItemType'a çevirir
 * (EXPENSE→EXPENSE · VEKALET_UCRETI→ATTORNEY_FEE · INTEREST→INTEREST · CEZAI_SART→CONTRACTUAL_PENALTY
 * · HARC→FEE · OTHER→OTHER · YARGILAMA_GIDERI→YARGILAMA_GIDERI).
 *
 * Yargılama gideri kendi türüne gider (owner 12.11.2026): EXPENSE olarak yazılırsa motor onu tebligat masrafı sayar.
 * Tür seçimi faiz kararı DEĞİLDİR; faiz durumu ayrıca ve açıkça gönderilir.
 *
 * Yalnız aşağıdaki explicit canonical/compatibility değerleri kabul edilir. Blank veya
 * bilinmeyen bir değerin PRINCIPAL'a dönüştürülmesi hukuki sınıflandırma üretir; bu nedenle
 * mapper deterministik validation error ile fail-closed davranır.
 */
export type ClaimDueType =
  | 'PRINCIPAL' | 'INTEREST' | 'EXPENSE' | 'VEKALET_UCRETI' | 'HARC' | 'TAZMINAT'
  | 'CEZAI_SART' | 'NAFAKA' | 'KIRA' | 'AIDAT' | 'KOMISYON' | 'PRIM' | 'OTHER' | 'YARGILAMA_GIDERI';

const CLAIM_KALEM_DUE_TYPE: Record<string, ClaimDueType> = {
  // Canonical ana alacak kalemleri. PRINCIPAL yalnız bu explicit değerlerle üretilir.
  CEK: 'PRINCIPAL',
  SENET: 'PRINCIPAL',
  FATURA: 'PRINCIPAL',
  KIRA: 'PRINCIPAL',
  AIDAT: 'PRINCIPAL',
  ASIL_ALACAK: 'PRINCIPAL',
  KREDI: 'PRINCIPAL',
  BANKA: 'PRINCIPAL',
  IPOTEK: 'PRINCIPAL',
  REHIN: 'PRINCIPAL',
  ILAM: 'PRINCIPAL',
  NAFAKA: 'PRINCIPAL',
  NAFAKA_BIRIKIMIS: 'PRINCIPAL',
  NAFAKA_ISLEYECEK: 'PRINCIPAL',
  // Genel fer'i/masraf (prefixsiz jenerik; PR-i2 dropdown'u bunları açacak)
  MASRAF: 'EXPENSE',
  YARGILAMA_GIDERI: 'YARGILAMA_GIDERI', // backend → ClaimItemType.YARGILAMA_GIDERI (tebligat masrafı / EXPENSE DEĞİL)
  VEKALET_UCRETI: 'VEKALET_UCRETI',
  ISLEMIS_FAIZ: 'INTEREST',
  CEZAI_SART: 'CEZAI_SART', // M2: backend → CONTRACTUAL_PENALTY (TAZMINAT/PENALTY DEĞİL)
  HARC: 'HARC',
  DIGER_FERI: 'OTHER',
  // Mevcut nested ILAM_* yan-alacak kalemTuru'ları (gerçek; güvenlik için de eşlenir)
  ILAM_YARGILAMA_GIDERI: 'YARGILAMA_GIDERI',
  ILAM_VEKALET_UCRETI: 'VEKALET_UCRETI',
  ILAM_ISLEMIS_FAIZ: 'INTEREST',
};

export const CLAIM_KALEM_TURU_VALIDATION_MESSAGE = 'Alacak kalemi türü seçilmelidir.';

/** Kalem türünün listede, `Due.description`'da ve oradan takip talebinde görünen adı; metinler formdaki adlarla aynıdır. */
const CLAIM_KALEM_LABEL: Record<string, string> = {
  CEK: 'Çek Bedeli',
  SENET: 'Senet Bedeli',
  FATURA: 'Fatura Alacağı',
  KIRA: 'Kira Alacağı',
  AIDAT: 'Aidat / Site Gideri',
  ASIL_ALACAK: 'Genel Alacak',
  KREDI: 'Kredi Alacağı',
  BANKA: 'Banka Alacağı (İİK 68)',
  IPOTEK: 'İpotek Alacağı',
  REHIN: 'Rehin Alacağı',
  ILAM: 'İlam Asıl Alacağı',
  NAFAKA: 'Nafaka Alacağı',
  NAFAKA_BIRIKIMIS: 'Birikmiş Nafaka',
  NAFAKA_ISLEYECEK: 'İşleyecek Nafaka',
  MASRAF: 'Masraf',
  YARGILAMA_GIDERI: 'Yargılama Gideri',
  VEKALET_UCRETI: 'Vekalet Ücreti',
  ISLEMIS_FAIZ: 'İşlemiş Faiz',
  CEZAI_SART: 'Cezai Şart',
  HARC: 'Harç',
  DIGER_FERI: "Diğer Fer'i Alacak",
  ILAM_YARGILAMA_GIDERI: 'Yargılama Giderleri',
  ILAM_VEKALET_UCRETI: 'Karşı Taraf Vekalet Ücreti',
  ILAM_ISLEMIS_FAIZ: 'İşlemiş Faiz (Dava-İlam Arası)',
};

/** Kalem türünün adı. Tanınmayan / boş tür ad ALMAZ, reddedilir: doğrulama iletisi kalem adı yerine geçemez. */
export function claimKalemTuruLabel(kalemTuru?: unknown): string {
  mapClaimKalemTuruToDueType(kalemTuru);
  return CLAIM_KALEM_LABEL[kalemTuru as string];
}

/**
 * Kaydedilecek kalem açıklaması. Eski taslakta açıklama yerine doğrulama iletisi durabilir; o metin gönderilmez
 * (açıklama boş gidince belge kalem türünün adını yazar).
 */
export function claimDescriptionOrUndefined(description?: string | null): string | undefined {
  const text = description?.trim().replace(/\.$/, '');
  return !text || text === CLAIM_KALEM_TURU_VALIDATION_MESSAGE.slice(0, -1) ? undefined : (description as string);
}

/** Çekin ibraz günü faizi başlatır: gelecekteki ya da dayanağı yazılmamış gün kabul edilmez (sunucudaki evrak kuralıyla aynı). */
export class ClaimPresentmentDayError extends Error {
  constructor(problem: string) {
    super(`${problem} Kalem eklenmedi.`);
    this.name = 'ClaimPresentmentDayError';
  }
}

/// <remarks>
/// Çağrıldığı yerler:
///  - buildDuesFromClaimItem() → takip açılış sihirbazı (kalem ekleme ve gönderim)
/// </remarks>
export function assertPresentmentDay(item: Parameters<typeof claimPresentmentProblem>[0], today: string = turkeyToday()): void {
  const problem = claimPresentmentProblem(item, today);
  if (problem) throw new ClaimPresentmentDayError(problem);
}

/// <summary>
/// Nafaka tek toplam olarak yazılmaz; her ayın faizi kendi vadesinden önce başlamaz (S27).
/// </summary>
/// <remarks>
/// Çağrıldığı yerler:
///  - buildDuesFromClaimItem() → takip açılış sihirbazı (kalem ekleme ve gönderim)
/// </remarks>
export function assertNafakaMonth(item: Parameters<typeof nafakaClaimProblem>[0]): void {
  const problem = nafakaClaimProblem(item);
  if (problem) throw new ClaimPresentmentDayError(problem);
}

export class ClaimKalemTuruValidationError extends Error {
  readonly code = 'CLAIM_KALEM_TURU_INVALID';

  constructor() {
    super(CLAIM_KALEM_TURU_VALIDATION_MESSAGE);
    this.name = 'ClaimKalemTuruValidationError';
  }
}

/**
 * Kalem asıl alacak sınıfında mı: sunucuya GÖNDERİLEN tür PRINCIPAL ise evet. Tanınmayan / boş türde `true` döner —
 * böyle bir kalem zaten gönderilemez; taslak hesap mevcut davranışını korur (sihirbazın "Hesap Özeti" faiz hükmü).
 */
export function isPrincipalClaimKalemTuru(kalemTuru?: unknown): boolean {
  if (typeof kalemTuru !== 'string') return true;
  const mapped = CLAIM_KALEM_DUE_TYPE[kalemTuru];
  return mapped === undefined || mapped === 'PRINCIPAL';
}

export function mapClaimKalemTuruToDueType(kalemTuru?: unknown): ClaimDueType {
  if (typeof kalemTuru !== 'string' || kalemTuru.trim().length === 0) {
    throw new ClaimKalemTuruValidationError();
  }
  const mapped = Object.prototype.hasOwnProperty.call(CLAIM_KALEM_DUE_TYPE, kalemTuru) ? CLAIM_KALEM_DUE_TYPE[kalemTuru] : undefined;
  if (!mapped) {
    throw new ClaimKalemTuruValidationError();
  }
  return mapped;
}

/**
 * PR-i3 (nested emekli) — eski draft/item'lardaki nested `ilamYanAlacaklar[]`'ı AYRI standalone
 * fer'i kalemlere düzleştirir (göç; veri kaybı YOK). Her raw → parent (ilamYanAlacaklar TEMİZLENİR
 * → buildDuesFromClaimItem'daki defansif nested dal fire ETMEZ, çift-sayım yok) + her yan-alacak için
 * ayrı fer'i raw (yan.tur → genel fer'i kalemTuru; bilinmeyen → DIGER_FERI). SAF + idempotent
 * (nested yoksa parent passthrough). Üretilen fer'i kalemler buildDues'da ESKİ nested expansion ile
 * birebir aynı Due'yu verir (mapClaimKalemTuruToDueType + aktif rich interest admission).
 */
const NESTED_YAN_TO_KALEM_TURU: Record<string, string> = {
  ILAM_YARGILAMA_GIDERI: 'YARGILAMA_GIDERI',
  ILAM_VEKALET_UCRETI: 'VEKALET_UCRETI',
  ILAM_ISLEMIS_FAIZ: 'ISLEMIS_FAIZ',
};

export function flattenNestedYanAlacaklarRaws(raws: any[]): any[] {
  const out: any[] = [];
  for (const raw of raws ?? []) {
    const yanlar = Array.isArray(raw?.ilamYanAlacaklar) ? raw.ilamYanAlacaklar : [];
    out.push({ ...raw, ilamYanAlacaklar: [] });
    for (const yan of yanlar) {
      const tutar = Number(yan?.tutar);
      if (!(tutar > 0)) continue;
      out.push({
        kalemTuru: NESTED_YAN_TO_KALEM_TURU[yan.tur] ?? 'DIGER_FERI',
        bakiyeTutar: tutar,
        toplamTutar: tutar,
        currency: raw?.currency || 'TRY',
        vadeTarihi: raw?.vadeTarihi || '',
        aciklama: yan?.aciklama || '',
      });
    }
  }
  return out;
}

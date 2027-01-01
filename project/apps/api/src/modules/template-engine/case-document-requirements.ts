import { BadRequestException } from '@nestjs/common';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { BASIS_DOCUMENTS, COURT_JUDGMENT_KIND, basisLines, isBasisKind, readStoredBasis, type BasisField } from './ilam-basis-document';
import { assertMortgageOrder, mortgageDeedNature, mortgageNatureUnclear, PLEDGE_MISSING_CODE, pledgeMissing, pledgePathOfRows, resolvePledgeInfo, type PledgeInfo, type PledgeRow } from '../case-collateral/pledge-record';
import { filingExecutionPath, pledgePathOf, resolveExecutionOrderPath, resolvePaymentOrderPath, type PaymentOrderSource } from './payment-order-notice';
import {
  hasRentMark,
  isTemplateEligibleClaimItem,
  resolveProceedingSelectionFromLabels,
  type ProceedingClassificationSource,
  type ProceedingKind,
  type ProceedingSelection,
} from './template-case-classification';

/**
 * Dosya belgesi için zorunlu bilgi denetimi (YR-1 ilam, YR-1b kira, S18-e belge türü). Talimat tercihi (26.12.2026),
 * kesin onay ayrıca alınacak. SAF yardımcılar: veritabanına erişmez, eksik bilgiyi tahmin etmez, kaynaklar arasında
 * üstünlük kurmaz. Hukuki yeterlilik değerlendirmesi değildir; yalnız belgede basılan alanların dolu ve tek anlamlı
 * olduğunu denetler.
 */

export type CaseDocumentType = 'takip-talebi' | 'odeme-emri' | 'icra-emri';

export const ILAM_MISSING_CODE = 'ILAM_BILGISI_EKSIK';
export const ILAM_CONFLICT_CODE = 'ILAM_BILGISI_CELISKILI';
export const NAFAKA_JUDGMENT_CODE = 'NAFAKA_ILAM_GEREKLI';
/** İİK m. 32: ilama dayanan takipte borçluya ödeme emri değil icra emri gönderilir. */
export const ICRA_ORDER_REQUIRED_CODE = 'ILAMLI_TAKIPTE_ICRA_EMRI';
export const RENT_MISSING_CODE = 'KIRA_BILGISI_EKSIK';
export const DOCUMENT_KIND_UNCLEAR_CODE = 'BELGE_TURU_BELIRSIZ';
export const PROCEEDING_PATH_REQUIRED_CODE = 'TAKIP_YOLU_SECILMELI';

export interface CourtInfo {
  name: string;
  caseNumber: string;
  decisionNumber: string;
  /** YYYY-AA-GG */
  decisionDate: string;
  summary?: string;
  /** Yalnız mahkeme ilamı DIŞINDAKİ belgede: belgeye yukarıdaki alanlar yerine `lines` basılır. */
  basis?: { kind: string; label: string; lines: string[] };
}

/** CaseJudgment satırının okunan alanları (şema adlarıyla). */
export interface JudgmentRow {
  readonly courtName?: string | null;
  readonly caseNo?: string | null;
  readonly decisionNo?: string | null;
  readonly decisionDate?: Date | string | null;
  readonly judgmentSummary?: string | null;
  readonly metadata?: unknown;
}

/** İlam bilgisi taşıyabilen alacak kalemi: ekran açılışı ilamı `metadata.ilam` + `issueDate` (ilam tarihi) olarak yazar. */
export interface IlamClaimItemRow {
  readonly metadata?: unknown;
  readonly sourceDocumentType?: string | null;
  readonly issueDate?: Date | string | null;
  readonly status?: string | null;
  readonly isVirtual?: boolean | null;
}

const COURT_FIELDS = BASIS_DOCUMENTS[COURT_JUDGMENT_KIND].required;
const KIND_LABEL = 'belge türü';

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');

function dayOf(value: Date | string | null | undefined): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : turkeyCalendarDate(date);
}

/** Karşılaştırma biçimi: boşluk, büyük / küçük harf ve sondaki "E." / "K." eki fark sayılmaz. */
export function comparable(field: BasisField, value: string): string {
  const folded = value.toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ').trim();
  if (field === 'caseNumber') return folded.replace(/\s*(e\.?|esas)$/, '').replace(/\s/g, '');
  if (field === 'decisionNumber') return folded.replace(/\s*(k\.?|karar)$/, '').replace(/\s/g, '');
  return folded;
}

export interface CourtInfoResolution {
  /** Yalnız en az bir kaynak tek başına tamsa ve kaynaklar çelişmiyorsa dolu. */
  readonly courtInfo?: CourtInfo;
  readonly missing: readonly string[];
  readonly conflicting: readonly string[];
  /** Mahkeme ilamı dışındaki belgede tür adı (ret iletisi için). */
  readonly documentLabel?: string;
}

/**
 * Takibin dayanağı belge: CaseJudgment satırları ve etkin alacak kalemlerindeki `metadata.ilam`. Zorunlu alanlar belge türüne
 * göredir (`BASIS_DOCUMENTS`); türsüz kayıt ve kalemdeki ilam mahkeme ilamıdır. Kaynaklar birbirini TAMAMLAMAZ (iki ayrı
 * belgenin yarım bilgileri tek belge gibi birleşmesin); en az biri tek başına tam olmalı. Türler ya da dolu alanlar farklıysa
 * çelişki sayılır.
 *
 * /// <remarks>
 * /// Çağrıldığı yerler:
 * ///  - TemplateEngineService.getCaseData() (dosya belgeleri)
 * /// </remarks>
 */
export function resolveCourtInfo(
  judgments: readonly JudgmentRow[],
  claimItems: readonly IlamClaimItemRow[],
): CourtInfoResolution {
  type Source = Record<BasisField, string> & { kind: string; summary?: string };
  const sources: Source[] = judgments.map((j) => {
    const stored = readStoredBasis(j.metadata);
    return {
      kind: text(stored.tur) || COURT_JUDGMENT_KIND,
      name: text(j.courtName),
      caseNumber: text(j.caseNo),
      decisionNumber: text(j.decisionNo),
      decisionDate: dayOf(j.decisionDate),
      journalNo: text(stored.yevmiyeNo),
      parties: text(stored.taraflar),
      annotation: text(stored.serh),
      ...(text(j.judgmentSummary) ? { summary: text(j.judgmentSummary) } : {}),
    };
  });
  for (const item of claimItems) {
    if (!isTemplateEligibleClaimItem(item)) continue;
    const ilam = (item.metadata as { ilam?: Record<string, unknown> } | null | undefined)?.ilam;
    if (!ilam || typeof ilam !== 'object') continue;
    // Mahkeme, esas ve karar no'dan hiçbiri yazılmamışsa kalem, kayıtlı belgenin türüyle çelişen bir ilam göstermez
    if (judgments.length > 0 && !text(ilam.mahkemeAdi) && !text(ilam.esasNo) && !text(ilam.kararNo)) continue;
    sources.push({
      kind: COURT_JUDGMENT_KIND,
      name: text(ilam.mahkemeAdi),
      caseNumber: text(ilam.esasNo),
      decisionNumber: text(ilam.kararNo),
      decisionDate: dayOf(item.issueDate),
      journalNo: '',
      parties: '',
      annotation: '',
    });
  }

  const kinds = new Set(sources.map((s) => s.kind));
  if (kinds.size > 1) return { missing: [], conflicting: [KIND_LABEL] };
  const [kind = COURT_JUDGMENT_KIND] = kinds;
  if (!isBasisKind(kind)) return { missing: [KIND_LABEL], conflicting: [] };
  const { required, label } = BASIS_DOCUMENTS[kind];
  const isCourt = kind === COURT_JUDGMENT_KIND;

  const conflicting = required.filter(
    ([field]) => new Set(sources.map((s) => comparable(field, s[field])).filter(Boolean)).size > 1,
  ).map(([, name]) => name);
  const missingOf = (source?: Source) => required.filter(([field]) => !source?.[field]).map(([, name]) => name);
  const best = sources.reduce<Source | undefined>(
    (current, source) => (!current || missingOf(source).length < missingOf(current).length ? source : current),
    undefined,
  );
  const missing = missingOf(best);
  const result = { missing, conflicting, ...(isCourt ? {} : { documentLabel: label }) };
  if (!best || missing.length > 0 || conflicting.length > 0) return result;
  const { name, caseNumber, decisionNumber, decisionDate, summary } = best;
  return {
    ...result,
    courtInfo: {
      name, caseNumber, decisionNumber, decisionDate, ...(summary ? { summary } : {}),
      ...(isCourt ? {} : { basis: { kind, label, lines: basisLines(kind, best) } }),
    },
  };
}

/** Belge ilam bilgisi basar mı: takip yolu ilamlı / nafaka ya da istenen belge icra emri. */
export function requiresCourtInfo(kind: ProceedingKind, subCategory: string | null | undefined, documentType: CaseDocumentType): boolean {
  return documentType === 'icra-emri' || kind === 'ILAMLI' || kind === 'NAFAKA' || String(subCategory ?? '').toUpperCase() === 'NAFAKA';
}

/** Belge kira bilgisi basar mı: dosyanın herhangi bir alanı kira / tahliye diyor (icra emri kira maddesi taşımaz). */
export function requiresRentInfo(source: ProceedingClassificationSource, documentType: CaseDocumentType): boolean {
  return documentType !== 'icra-emri' && hasRentMark(source);
}

/** Takip yolu seçilmemiş dosyada takip yolunu sorduran kayıt. */
export interface PathEvidence {
  readonly judgments?: readonly unknown[] | null;
  readonly claimItems?: readonly IlamClaimItemRow[] | null;
  readonly leaseCount?: number;
}

/** Etkin kalemlerden biri bu bilgiyi ya da belge türünü taşıyor mu. */
function hasItemRecord(evidence: PathEvidence, key: 'ilam' | 'kira', sourceTypes: readonly string[]): boolean {
  return (evidence.claimItems ?? []).filter(isTemplateEligibleClaimItem).some((item) =>
    sourceTypes.includes(String(item.sourceDocumentType)) ||
    Object.values((item.metadata as Record<string, object> | null | undefined)?.[key] ?? {}).some((value) => text(value)));
}

/** Dosyada ilam kaydı var mı (karar kaydı ya da etkin kalemdeki ilam bilgisi). */
export function hasIlamRecord(evidence: PathEvidence): boolean {
  return Boolean(evidence.judgments?.length) || hasItemRecord(evidence, 'ilam', ['ILAM', 'KARAR']);
}

/**
 * Takip yolu SEÇİLMEMİŞ dosyada ilam ya da kira kaydı varsa neden (yoksa null). Bu dosya ilamsız sayılır ve ilgili madde
 * boş basılırdı. Yol kayıttan tahmin edilmez. Yolu açıkça seçilmiş dosyada (ilamsız dahil) kayıt tek başına ret DEĞİLDİR.
 *
 * /// <remarks>
 * /// Çağrıldığı yerler:
 * ///  - assertCaseDocumentRequirements() (takip talebi / ödeme emri), findCaseOutputBlock() (ortak kapı dışındaki çıktılar)
 * /// </remarks>
 */
export function unselectedPathReason(selection: ProceedingSelection, evidence: PathEvidence): string | null {
  if (selection.explicit) return null;
  const ilam = hasIlamRecord(evidence);
  const kira = Boolean(evidence.leaseCount) || hasItemRecord(evidence, 'kira', ['KIRA']);
  if (!ilam && !kira) return null;
  return `Dosyada ${ilam ? 'ilam' : 'kira'} kaydı var ama takip yolu seçilmemiş; belge üretilmedi. Dosyada takip türünü seçip yeniden deneyin.`;
}

export const DOCUMENT_KIND_UNCLEAR_MESSAGE =
  'Kambiyo takibinde belge türü (çek / senet) belirlenemedi; belge üretilmedi. Dosyaya kambiyo senedi kaydı ekleyin ya da takip türünü (Kambiyo - Çek / Kambiyo - Senet) seçin.';

export function documentKindUnclearError(warnings: readonly string[]): BadRequestException {
  return new BadRequestException({ code: DOCUMENT_KIND_UNCLEAR_CODE, message: DOCUMENT_KIND_UNCLEAR_MESSAGE, warnings });
}

/** Kira belgesinde basılan ama kaydedilecek yeri olmayan alanlar (CaseLease sütunu yok). */
const RENT_FIELDS = ['kira türü', 'sözleşme şekli', 'yıllık kira bedeli'] as const;

export function rentInfoError(): BadRequestException {
  return new BadRequestException({
    code: RENT_MISSING_CODE,
    message: `Kira bilgisi eksik olduğu için belge üretilmedi. Eksik alanlar: ${RENT_FIELDS.join(', ')}. Bu bilgiler henüz kaydedilemediğinden kira takibinde takip talebi ve ödeme emri şimdilik üretilemez.`,
    eksikAlanlar: [...RENT_FIELDS],
  });
}

export function courtInfoError(resolution: Pick<CourtInfoResolution, 'missing' | 'conflicting' | 'documentLabel'>): BadRequestException {
  const label = resolution.documentLabel ? `${resolution.documentLabel} bilgisi` : 'İlam bilgisi';
  const labels = resolution.documentLabel ? 'Belge bilgilerini' : 'İlam bilgilerini';
  if (resolution.conflicting.length > 0) {
    return new BadRequestException({
      code: ILAM_CONFLICT_CODE,
      message: `Dosyadaki ilam kayıtları birbiriyle çelişiyor; belge üretilmedi. Farklı olan alanlar: ${resolution.conflicting.join(', ')}. ${labels} düzeltip yeniden deneyin.`,
      celisenAlanlar: [...resolution.conflicting],
    });
  }
  return new BadRequestException({
    code: ILAM_MISSING_CODE,
    message: `${label} eksik olduğu için belge üretilmedi. Eksik alanlar: ${resolution.missing.join(', ')}. ${labels} tamamlayıp yeniden deneyin.`,
    eksikAlanlar: [...resolution.missing],
  });
}

/**
 * Belgeye yazılacak rehin bilgisi; rehin yolunda olmayan dosyada null. Eksik bilgi ve istenen emre uymayan ipotek belgeyi durdurur.
 * Takip talebinde türü yazılmamış rehin yolu, kayıtların hepsi aynı türdense o türle yazılır (m. 145).
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - assertCaseDocumentRequirements(), TemplateEngineService.getCaseData(), readPaymentOrderPledge()
/// </remarks>
export function casePledgeInfo(source: PaymentOrderSource, rows: readonly PledgeRow[], documentType: CaseDocumentType): PledgeInfo | null {
  const marked = pledgePathOf(source);
  if (!marked) return null;
  const path = marked === 'REHIN' ? pledgePathOfRows(rows) : marked;
  if (!path) throw pledgeMissing(['rehin kaydı (tek türde: taşınır rehni ya da ipotek)']);
  if (path === 'IPOTEK' && documentType !== 'takip-talebi') assertMortgageOrder(rows, documentType);
  return resolvePledgeInfo(rows, path, documentType);
}

/** ORTAK BELGE KAPISI: dosya kaydından üretilen her takip talebi / ödeme emri / icra emri, biçim seçilmeden önce. */
export function assertCaseDocumentRequirements(input: {
  readonly selection: ProceedingSelection;
  readonly source: PaymentOrderSource;
  readonly documentType: CaseDocumentType;
  readonly court: CourtInfoResolution;
  readonly evidence?: PathEvidence;
  /** Rehin yolundaki dosyanın rehin kayıtları. */
  readonly pledges?: readonly PledgeRow[];
}): void {
  const { selection, source, documentType, court, evidence, pledges = [] } = input;
  if (selection.kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ') throw documentKindUnclearError(selection.warnings);
  if (requiresRentInfo(source, documentType)) throw rentInfoError();
  // İcra emri ilamlı belgedir; kendi ilam denetimi aşağıdadır
  const pathReason = documentType === 'icra-emri' ? null : unselectedPathReason(selection, evidence ?? {});
  if (pathReason) throw new BadRequestException({ code: PROCEEDING_PATH_REQUIRED_CODE, message: pathReason });
  // İpotekte takibin dayanağı akit tablosudur (İİK m. 148, 149); ilam aranmaz, tablonun niteliği aranır
  const mortgageNature = mortgageDeedNature(pledges);
  const isMortgage = pledgePathOf(source) === 'IPOTEK' && selection.kind !== 'NAFAKA' && String(source.subCategory ?? '').toUpperCase() !== 'NAFAKA';
  if (isMortgage && selection.kind === 'ILAMLI' && !court.courtInfo && court.conflicting.length === 0 && !mortgageNature) throw mortgageNatureUnclear();
  const needsCourt = requiresCourtInfo(selection.kind, source.subCategory, documentType);
  if (needsCourt && !(isMortgage && court.conflicting.length === 0 && (documentType === 'icra-emri' || !court.courtInfo))) {
    if (!court.courtInfo) throw courtInfoError(court);
    // Nafaka metinleri nafaka ilamına göre yazılıdır; başka belgeyle basılmaz
    if (court.courtInfo.basis && (selection.kind === 'NAFAKA' || String(source.subCategory ?? '').toUpperCase() === 'NAFAKA')) {
      throw new BadRequestException({
        code: NAFAKA_JUDGMENT_CODE,
        message: `Nafaka belgeleri yalnız mahkeme ilamı için hazırlanabiliyor; dosyada ${court.courtInfo.basis.label.toLocaleLowerCase('tr-TR')} kayıtlı. Belge üretilmedi.`,
      });
    }
    if (documentType === 'odeme-emri') {
      throw new BadRequestException({
        code: ICRA_ORDER_REQUIRED_CODE,
        message: 'İlamlı takipte borçluya ödeme emri değil icra emri gönderilir (İİK m. 32); ödeme emri üretilmedi. Bu dosya için icra emri alın.',
      });
    }
  }
  // Yasal süresi bilinmeyen yolda ödeme / icra emri çıkmaz
  if (documentType === 'odeme-emri') resolvePaymentOrderPath(source, selection);
  if (documentType === 'icra-emri') resolveExecutionOrderPath(source, selection);
  if (documentType === 'takip-talebi') filingExecutionPath(source);
  casePledgeInfo(source, pledges, documentType);
  if (documentType === 'odeme-emri' && isMortgage && selection.kind === 'ILAMLI') {
    throw new BadRequestException({
      code: ICRA_ORDER_REQUIRED_CODE,
      message: 'Dosya ilamlı ipotek takibi olarak kayıtlı, ama akit tablosunun niteliği ödeme emri gerektiriyor (İİK m. 149/b). Takip türünü ya da ipotek bilgisini düzeltin; ödeme emri üretilmedi.',
    });
  }
}

/** Dosyasız taslağın ödeme emri yolu, istemcinin gönderdiği etiketlerden. Çağrıldığı yerler: assertClientDraftRequirements(), TemplateEngineService.generateOdemeEmri(). */
export const draftPaymentOrderSource = (data: { readonly caseType?: string | null; readonly subCategory?: string | null; readonly executionPath?: string | null }): PaymentOrderSource =>
  ({ takipTuruCode: data.caseType, subType: data.subCategory, executionPath: data.executionPath });

/**
 * Dosyasız taslak (istemci gövdesi) kapısı. Gövdede ilam ve kira alanı YOK; bu bilgileri basması gereken taslak eksik
 * çıkardı. Etiketlerin İKİSİNE de ayrı ayrı bakılır: ilamlı etiketi öteki alandaki genel etiketle gizlenemez.
 *
 * /// <remarks>
 * /// Çağrıldığı yerler:
 * ///  - TemplateEngineController: POST takip-talebi, /preview, /download, /pdf, /word, /udf, /xml, odeme-emri, icra-emri
 * /// </remarks>
 */
export function assertClientDraftRequirements(
  data: { readonly caseType?: string | null; readonly subCategory?: string | null; readonly executionPath?: string | null },
  documentType: CaseDocumentType,
): void {
  const selections = [
    resolveProceedingSelectionFromLabels(data.caseType, data.subCategory),
    resolveProceedingSelectionFromLabels(data.caseType, null),
    resolveProceedingSelectionFromLabels(null, data.subCategory),
  ];
  // Kalem türü etiketi 'ILAM' (yeni dosya formu) de ilam bilgisi gerektirir
  const labels = [data.caseType, data.subCategory].map((l) => String(l ?? '').trim().toUpperCase());
  const court = selections.some((s) => requiresCourtInfo(s.kind, null, documentType)) || labels.some((l) => l === 'ILAM' || l.startsWith('ILAMLI') || l.startsWith('NAFAKA'));
  if (court) {
    throw new BadRequestException({
      code: ILAM_MISSING_CODE,
      message:
        'Bu ekrandaki taslakta ilam bilgisi (mahkeme adı, esas no, karar no, karar tarihi) yer almadığı için belge üretilmedi. Dosyayı ilam bilgileriyle kaydedip belgeyi dosya sayfasından alın.',
      eksikAlanlar: COURT_FIELDS.map(([, label]) => label),
    });
  }
  if (requiresRentInfo({ type: data.caseType, subCategory: data.subCategory, executionPath: data.executionPath }, documentType)) throw rentInfoError();
  if (selections[0].kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ') throw documentKindUnclearError(selections[0].warnings);
  if (documentType === 'odeme-emri') resolvePaymentOrderPath(draftPaymentOrderSource(data), selections[0]);
  // Gövdede rehin bilgisi yoktur: rehnedilen, malik ve ipoteğin niteliği yazılmadan belge çıkmaz (S45)
  if (pledgePathOf(draftPaymentOrderSource(data))) {
    throw new BadRequestException({
      code: PLEDGE_MISSING_CODE,
      message: 'Bu ekrandaki taslakta rehin bilgisi (rehnedilen, maliki, ipotekte akit tablosunun niteliği) yer almadığı için belge üretilmedi. Dosyayı kaydedip rehin bilgisini girin ve belgeyi dosya sayfasından alın.',
    });
  }
}

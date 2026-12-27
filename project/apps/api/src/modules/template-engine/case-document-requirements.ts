import { BadRequestException } from '@nestjs/common';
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
}

/** CaseJudgment satırının okunan alanları (şema adlarıyla). */
export interface JudgmentRow {
  readonly courtName?: string | null;
  readonly caseNo?: string | null;
  readonly decisionNo?: string | null;
  readonly decisionDate?: Date | string | null;
  readonly judgmentSummary?: string | null;
}

/** İlam bilgisi taşıyabilen alacak kalemi: ekran açılışı ilamı `metadata.ilam` + `issueDate` (ilam tarihi) olarak yazar. */
export interface IlamClaimItemRow {
  readonly metadata?: unknown;
  readonly sourceDocumentType?: string | null;
  readonly issueDate?: Date | string | null;
  readonly status?: string | null;
  readonly isVirtual?: boolean | null;
}

type RequiredField = 'name' | 'caseNumber' | 'decisionNumber' | 'decisionDate';

const REQUIRED_FIELDS: ReadonlyArray<readonly [RequiredField, string]> = [
  ['name', 'mahkeme adı'],
  ['caseNumber', 'esas no'],
  ['decisionNumber', 'karar no'],
  ['decisionDate', 'karar tarihi'],
];

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');

function dayOf(value: Date | string | null | undefined): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().split('T')[0];
}

/** Karşılaştırma biçimi: boşluk, büyük / küçük harf ve sondaki "E." / "K." eki fark sayılmaz. */
function comparable(field: RequiredField, value: string): string {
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
}

/**
 * İlam bilgisi: CaseJudgment satırları ve etkin alacak kalemlerindeki `metadata.ilam`. Kaynaklar birbirini
 * TAMAMLAMAZ (iki ayrı ilamın yarım bilgileri tek ilam gibi birleşmesin); en az biri tek başına tam olmalı. Dolu
 * alanlarda iki kaynak ya da iki kalem farklıysa çelişki sayılır.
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
  const sources: CourtInfo[] = judgments.map((j) => ({
    name: text(j.courtName),
    caseNumber: text(j.caseNo),
    decisionNumber: text(j.decisionNo),
    decisionDate: dayOf(j.decisionDate),
    ...(text(j.judgmentSummary) ? { summary: text(j.judgmentSummary) } : {}),
  }));
  for (const item of claimItems) {
    if (!isTemplateEligibleClaimItem(item)) continue;
    const ilam = (item.metadata as { ilam?: Record<string, unknown> } | null | undefined)?.ilam;
    if (!ilam || typeof ilam !== 'object') continue;
    sources.push({
      name: text(ilam.mahkemeAdi),
      caseNumber: text(ilam.esasNo),
      decisionNumber: text(ilam.kararNo),
      decisionDate: dayOf(item.issueDate),
    });
  }

  const conflicting = REQUIRED_FIELDS.filter(
    ([field]) => new Set(sources.map((s) => comparable(field, s[field])).filter(Boolean)).size > 1,
  ).map(([, label]) => label);
  const missingOf = (source?: CourtInfo) => REQUIRED_FIELDS.filter(([field]) => !source?.[field]).map(([, label]) => label);
  const best = sources.reduce<CourtInfo | undefined>(
    (current, source) => (!current || missingOf(source).length < missingOf(current).length ? source : current),
    undefined,
  );
  const missing = missingOf(best);
  return { missing, conflicting, ...(missing.length === 0 && conflicting.length === 0 ? { courtInfo: best } : {}) };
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

export function courtInfoError(resolution: Pick<CourtInfoResolution, 'missing' | 'conflicting'>): BadRequestException {
  if (resolution.conflicting.length > 0) {
    return new BadRequestException({
      code: ILAM_CONFLICT_CODE,
      message: `Dosyadaki ilam kayıtları birbiriyle çelişiyor; belge üretilmedi. Farklı olan alanlar: ${resolution.conflicting.join(', ')}. İlam bilgilerini düzeltip yeniden deneyin.`,
      celisenAlanlar: [...resolution.conflicting],
    });
  }
  return new BadRequestException({
    code: ILAM_MISSING_CODE,
    message: `İlam bilgisi eksik olduğu için belge üretilmedi. Eksik alanlar: ${resolution.missing.join(', ')}. İlam bilgilerini tamamlayıp yeniden deneyin.`,
    eksikAlanlar: [...resolution.missing],
  });
}

/** ORTAK BELGE KAPISI: dosya kaydından üretilen her takip talebi / ödeme emri / icra emri, biçim seçilmeden önce. */
export function assertCaseDocumentRequirements(input: {
  readonly selection: ProceedingSelection;
  readonly source: ProceedingClassificationSource;
  readonly documentType: CaseDocumentType;
  readonly court: CourtInfoResolution;
  readonly evidence?: PathEvidence;
}): void {
  const { selection, source, documentType, court, evidence } = input;
  if (selection.kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ') throw documentKindUnclearError(selection.warnings);
  if (requiresRentInfo(source, documentType)) throw rentInfoError();
  // İcra emri ilamlı belgedir; kendi ilam denetimi aşağıdadır
  const pathReason = documentType === 'icra-emri' ? null : unselectedPathReason(selection, evidence ?? {});
  if (pathReason) throw new BadRequestException({ code: PROCEEDING_PATH_REQUIRED_CODE, message: pathReason });
  if (requiresCourtInfo(selection.kind, source.subCategory, documentType) && !court.courtInfo) throw courtInfoError(court);
}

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
      eksikAlanlar: REQUIRED_FIELDS.map(([, label]) => label),
    });
  }
  if (requiresRentInfo({ type: data.caseType, subCategory: data.subCategory, executionPath: data.executionPath }, documentType)) throw rentInfoError();
  if (selections[0].kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ') throw documentKindUnclearError(selections[0].warnings);
}

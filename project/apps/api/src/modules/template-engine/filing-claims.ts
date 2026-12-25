/**
 * Dosyanın takip talebinde istenen alacak: kalemler, toplamlar ve faiz. Takip talebi, ödeme emri (İİK 60/1: talepteki
 * kayıtlar) ve UYAP XML aynı tutarları buradan okur; ikinci bir toplama kuralı yazılmaz.
 */
import { BadRequestException } from '@nestjs/common';
import { DEFAULT_CASE_INTEREST_DESCRIPTION } from '../../common/case-interest-type-source';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ClaimItemInput, PrincipalInterestResolution } from '../interest-engine/assembler/claim-bucket-assembler';
import { classifyClaimItemType } from '../interest-engine/classification/claim-item-classifier';
import { casePrincipalInterest, dueToClaimItemInput } from '../interest-engine/orchestration/case-principal-interest';
import { readPolicyHoldClaimItemIds } from '../interest-engine/orchestration/claim-formation-policy-hold.reader';
import { filingDayOf, toClaimItemInput, toISO } from '../interest-engine/orchestration/claim-item-input';
import { InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import type { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import {
  computeTemplateTotals,
  getClaimItemTypeLabel,
  isKambiyoKind,
  isTemplateEligibleClaimItem,
  resolveProceedingSelection,
  templateTotalsBucket,
  type ProceedingKind,
  type ProceedingSelection,
  type TemplateTotals,
} from './template-case-classification';
import { claimedInterestStart, ownInterestStart, resolveTemplateInterest, type TemplateInterestInfo } from './template-interest-info';

export interface FilingClaimItem {
  type: string;
  description: string;
  amount: number;
  currency: string;
  dueDate?: string;
  interestType?: string;
  interestAmount?: number;
  interestStartDate?: string;
}

export interface FilingClaims {
  /** Takip günü (Türkiye takvimi); bilinmiyorsa boş. */
  filingDate: string;
  claimItems: FilingClaimItem[];
  totals: TemplateTotals;
}

/**
 * Takip talebine giren kalemler ve toplamları. `caseRecord`: `claimItems` ve `dues` ile yüklenmiş dosya.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() → takip talebi / ödeme emri / icra emri (bütün biçimler)
 * - readCaseDocumentAmounts() → /documents belgeleri ve eski şablon ucu
 * </remarks>
 */
export function filingClaimsOf(caseRecord: any): FilingClaims {
  // Takip tarihi hesap motorunun alanından okunur (Case.caseDate); belge ile ekran ayrı günlerin oranını basmaz
  const filingDate = filingDayOf(caseRecord.caseDate ?? caseRecord.startDate) ?? '';
  // Alacak kalemleri - önce claimItems, yoksa dues, yoksa boş array
  // K3-L Faz 2: belgeye TALEP EDİLEN kalemler girer (iptal/feragat ve sanal hariç; tahsil edilmiş kalem talep
  // tutarıyla kalır). Dosyada ClaimItem KAYDI varsa kaynak odur: hepsi elenmiş olsa bile eski Due kayıtlarına ya da
  // principalAmount'a DÜŞÜLMEZ
  // (iptal edilen alacak belgeye geri gelmesin). Due/principalAmount yalnız hiç ClaimItem yokken (eski dosya).
  const hasClaimItemRecords = (caseRecord.claimItems?.length ?? 0) > 0;
  const eligibleClaimItems = (caseRecord.claimItems || []).filter((item: any) => isTemplateEligibleClaimItem(item));
  const rawClaimItems = hasClaimItemRecords ? eligibleClaimItems : (caseRecord.dues?.length > 0 ? caseRecord.dues : []);
  const claimItems: FilingClaimItem[] = rawClaimItems.map((item: any) => ({
    // G1: kaynak ClaimItem ise alan `itemType`, Due ise `type`. İkisini de tanı,
    // yoksa tüm kalemler PRINCIPAL'a yığılır (faiz/masraf 0 → yanlış belge).
    type: item.type || item.itemType || 'PRINCIPAL',
    description: item.description || getClaimItemTypeLabel(item.type || item.itemType || 'PRINCIPAL'),
    // Kanonik tutar demandedAmount (amount uyumluluk aynası); Due kaynağında yalnız amount
    // İç (ofis) sorumluluk ve durum alanları DIŞ belge verisine TAŞINMAZ (UDF/XML ve hash'e sızmasın; borçlu
    // sorumluluğundan borçlu başına farklı tutar üretilmez).
    amount: Number(item.demandedAmount ?? item.amount) || 0,
    currency: item.currency || 'TRY',
    dueDate: item.dueDate?.toISOString().split('T')[0],
    interestType: item.interestType || 'YASAL',
    interestAmount: item.interestAmount ? Number(item.interestAmount) : undefined,
    interestStartDate: item.interestStartDate?.toISOString().split('T')[0],
  }));

  // Eğer alacak kalemi yoksa, principalAmount'tan oluştur
  if (!hasClaimItemRecords && claimItems.length === 0 && caseRecord.principalAmount) {
    claimItems.push({
      type: 'PRINCIPAL',
      description: 'Asıl Alacak',
      amount: Number(caseRecord.principalAmount),
      currency: caseRecord.currency || 'TRY',
      dueDate: filingDate || undefined,
      interestType: caseRecord.interestType || 'YASAL',
    });
  }

  // K3-L Faz 2: listelenen HER kalem toplama girer (çek tazminatı, vekalet ücreti, vergiler dahil) → satırlar ile toplam tutar
  return { filingDate, claimItems, totals: computeTemplateTotals(claimItems, caseRecord.currency || 'TRY') };
}

/**
 * Dosyanın takip yolu seçimi ve kambiyo senedi kayıtları. `caseRecord`: `formType` ve `takipTuru` ile yüklenmiş dosya.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() → şablon seçimi ve madde 8 metni
 * - readCaseDocumentAmounts() → takip öncesi faizin istenip istenmediği
 * </remarks>
 */
export async function readFilingSelection(prisma: PrismaService, caseRecord: any): Promise<{ selection: ProceedingSelection; instruments: any[] }> {
  // Seçilen form: ilişki yoksa Case.subType form kodundan (sihirbaz form kodunu subType'a yazar)
  const formType =
    caseRecord.formType ??
    (caseRecord.subType
      ? ((await prisma.formType?.findUnique?.({ where: { code: String(caseRecord.subType) } })) ?? null)
      : null);
  const source = {
    type: caseRecord.type,
    subCategory: caseRecord.subCategory,
    subType: caseRecord.subType,
    proceedingType: caseRecord.proceedingType,
    takipTuruCode: caseRecord.takipTuru?.code ?? null,
    executionPath: caseRecord.executionPath ?? null,
    formType,
  };
  const selection = resolveProceedingSelection(source, []);
  // Kambiyo senedi kayıtları (madde 8 metni) takip yolundan BAĞIMSIZ yüklenir: senet ilamsız takipte de
  // "borcun sebebi"dir. Yükleme, takip yolu seçimi DEĞİLDİR.
  const readsInstruments =
    isKambiyoKind(selection.kind) || ['CHECK', 'BOND'].includes(caseRecord.type) || ['CEK', 'SENET', 'KAMBIYO_CEK', 'KAMBIYO_SENET'].includes(caseRecord.subCategory);
  if (!readsInstruments) return { selection, instruments: [] };
  const instruments = await prisma.caseInstrument.findMany({
    where: { caseId: caseRecord.id },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return { selection: resolveProceedingSelection(source, instruments.map((i) => String(i.instrumentType || 'CEK'))), instruments };
}

/**
 * Takip talebi takip öncesi faizi tutar yazmadan mı istiyor? Yalnız kambiyo senet talebi faizi vadeden ister. Takip öncesi
 * faiz ayrıca kaydedilmişse o kayıt belirleyicidir: tutarı talepte yazılıdır, iptal ya da feragat edilmişse istenmez; iki
 * durumda da cümle takip tarihinden başlar (aynı dönem iki kez istenmez, vazgeçilen faiz geri gelmez).
 * `records`: dosyanın bütün kalemleri (iptal / feragat dahil); kalem kaydı yoksa Due satırları.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - filingInterestOf() ve TemplateEngineService.resolveDraftInterest() → talep cümlesinin başlangıcı
 * - readCaseDocumentAmounts() → belge gününe kadar hesaplanan tutar
 * - readFilingInterestStart() → iki UYAP XML'inin ve eski şablonun faiz başlangıcı
 * </remarks>
 */
export function claimsInterestBeforeFiling(kind: ProceedingKind, records: readonly any[]): boolean {
  return kind === 'KAMBIYO_SENET' && !hasRecordedInterestBeforeFiling(records);
}

/** Takip talebinin okuduğu kayıtlar (`filingClaimsOf` ile aynı öncelik). */
export const filingRecordsOf = (caseRecord: any): any[] => (caseRecord.claimItems?.length > 0 ? caseRecord.claimItems : caseRecord.dues ?? []);

export const hasRecordedInterestBeforeFiling = (records: readonly any[]): boolean =>
  records.some((item) => {
    const type = String(item.type || item.itemType || '');
    return type !== 'POST_INTEREST' && templateTotalsBucket(type) === 'interest' && item.isVirtual !== true && Number(item.demandedAmount ?? item.amount) > 0;
  });

/** Satır → talepte istenen faiz başlangıcı (YYYY-AA-GG); takip günü de kayıtlı gün de yoksa null. */
export type FilingInterestStart = (row: { interestStartDate?: Date | null; dueDate?: Date | null }) => string | null;

export const DOCUMENT_KIND_UNKNOWN =
  'Takip öncesi faizin istenip istenmediği belirlenemedi: kambiyo takibinde belge türü (çek / senet) belli değil. Dosyaya kambiyo senedi kaydı ekleyin ya da takip türünü (Kambiyo - Çek / Kambiyo - Senet) seçin.';

/**
 * UYAP çıktılarındaki ve eski şablondaki alacak satırının faiz başlangıcı: satırın onaylı günü (owner 19.11.2026). Yalnız takip
 * öncesi faiz AYRICA kayıtlıysa (iptal / feragat dahil) takipten önceki gün takip gününe çekilir: kayıtlı dönem ikinci kez
 * istenmez, feragat edilen faiz geri gelmez. Takipten sonra başlayan faiz hiçbir durumda öne alınmaz.
 * AÇIK OWNER KARARI: kaydı olmayan takip öncesi faizde takip talebinin cümlesi (kambiyo senet dışında) "takip tarihinden" der.
 * `caseRecord`: `claimItems`, `formType` ve `takipTuru` ile (varsa `dues`) yüklenmiş dosya.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - UyapXmlService.getCaseDataForExchange() → GET /uyap/xml/case/:caseId ve gönderim
 * - readExportedClaims() → /uyap-export çıktıları ve ön doğrulaması
 * - DocumentTemplateService.prepareVariablesFromCase() → GET /documents/case/:caseId/generate/:templateCode
 * </remarks>
 */
export async function readFilingInterestStart(prisma: PrismaService, caseRecord: any): Promise<FilingInterestStart> {
  const filingDate = filingDayOf(caseRecord.caseDate ?? caseRecord.startDate);
  if (!filingDate) return (row) => toISO(row.interestStartDate); // takip günü bilinmiyor: kayıtlı gün değiştirilmez
  const records = filingRecordsOf(caseRecord);
  const { kind } = (await readFilingSelection(prisma, caseRecord)).selection;
  if (claimsInterestBeforeFiling(kind, records)) {
    return (row) => ownInterestStart({ startDate: toISO(row.interestStartDate), dueDate: toISO(row.dueDate) }, filingDate);
  }
  const recorded = hasRecordedInterestBeforeFiling(records);
  return (row) => {
    const own = toISO(row.interestStartDate) ?? filingDate;
    if (own >= filingDate) return own;
    if (recorded) return filingDate;
    if (kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ') {
      throw new BadRequestException({ code: 'BELGE_TURU_BELIRSIZ', message: `Belge üretilmedi: ${DOCUMENT_KIND_UNKNOWN}` });
    }
    return own;
  };
}

/**
 * Takip talebinde üzerine faiz istenen kalemler ve faiz ayarları. Boş ya da hepsi NO_INTEREST: dosyada işleyecek faiz yok.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - filingInterestOf()
 * - readCaseDocumentAmounts() → asıl alacağı olmayan dosyada belge gününe kadar faiz istenip istenmediği
 * </remarks>
 */
export async function filingInterestItems(
  prisma: PrismaService,
  tenantId: string,
  caseRecord: any,
  totals: TemplateTotals,
): Promise<PrincipalInterestResolution[]> {
  let items: ClaimItemInput[];
  if (caseRecord.claimItems?.length > 0) {
    const holds = await readPolicyHoldClaimItemIds(prisma, tenantId, caseRecord.id);
    items = caseRecord.claimItems.filter((item: any) => isTemplateEligibleClaimItem(item)).map((item: any) => toClaimItemInput(item, holds));
    if (!items.some((item) => classifyClaimItemType(item.itemType).category === 'PRINCIPAL')) {
      // Asıl alacak kalemi olmayan dosyada (ör. yalnız vekâlet ücreti) faiz, faiz dışı kalemlere istenir
      items = items.filter((item) => classifyClaimItemType(item.itemType).category !== 'INTEREST').map((item) => ({ ...item, itemType: 'PRINCIPAL' }));
    }
  } else if (caseRecord.dues?.length > 0) {
    // Eski dosya (kalem kaydı yok): Due satırında yazılı tür / sözleşme oranı; yoksa dosya düzeyi tür
    items = caseRecord.dues.flatMap((due: any) => {
      const bucket = templateTotalsBucket(due.type || 'PRINCIPAL');
      return bucket === 'fees' ? [] : [dueToClaimItemInput(due, bucket === 'principal' ? 'PRINCIPAL' : 'INTEREST')];
    });
  } else {
    items = [{ id: caseRecord.id, itemType: 'PRINCIPAL', amount: totals.principal, currency: totals.currency, status: 'ACTIVE' }];
  }
  return casePrincipalInterest(caseRecord, items);
}

/**
 * Dosya belgesinin faizi: kalemler hesap motoruyla aynı eşlemeden, oran takip günü için `rate_schedule`'dan. Oran yoksa
 * `InterestRateUnavailableError` (çağıran belgeyi üretmez); varsayılan oran yoktur. `kind`: talep cümlesinin başlangıcı için;
 * cümle basmayan çağıran vermez.
 *
 * <remarks>Çağrıldığı yerler: filingClaimsOf() ile aynı.</remarks>
 */
export async function filingInterestOf(
  prisma: PrismaService,
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
  tenantId: string,
  caseRecord: any,
  { filingDate, totals }: Pick<FilingClaims, 'filingDate' | 'totals'>,
  kind?: ProceedingKind,
): Promise<TemplateInterestInfo> {
  const requested = caseRecord.interestDescription;
  const statement = (totals.currency || 'TRY') === 'TRY' || requested === DEFAULT_CASE_INTEREST_DESCRIPTION ? null : requested;
  if (!filingDate) throw new InterestRateUnavailableError('INVALID_DATE');
  const items = await filingInterestItems(prisma, tenantId, caseRecord, totals);
  const info = await resolveTemplateInterest(items, { tenantId, date: filingDate, statement }, rates);
  const records = filingRecordsOf(caseRecord);
  if (!kind || info.accrual !== 'ACCRUES') return info;
  const dueDates = new Map(records.map((item) => [item.id, toISO(item.dueDate) ?? undefined]));
  const own = items.map((item) => ({ ...item, dueDate: dueDates.get(item.claimItemId) }));
  return { ...info, ...claimedInterestStart(own, filingDate, claimsInterestBeforeFiling(kind, records)) };
}

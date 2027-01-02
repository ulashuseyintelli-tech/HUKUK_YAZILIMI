/**
 * Dosyanın takip talebinde istenen alacak: kalemler, toplamlar ve faiz. Takip talebi, ödeme emri (İİK 60/1: talepteki
 * kayıtlar) ve UYAP XML aynı tutarları buradan okur; ikinci bir toplama kuralı yazılmaz.
 */
import { BadRequestException } from '@nestjs/common';
import { isExplicitCaseInterestType } from '../../common/case-interest-type-source';
import type { PrismaService } from '../../prisma/prisma.service';
import { isItemLiableForDebtor } from '../claim-item/payer-liability-scope';
import { recordedInterestStart, type ClaimItemInput, type PrincipalInterestResolution } from '../interest-engine/assembler/claim-bucket-assembler';
import { classifyClaimItemType } from '../interest-engine/classification/claim-item-classifier';
import { tryMapInterestTypeString } from '../interest-engine/mapping/interest-type-bridge';
import { caseInterestTypeChoiceRequired, casePrincipalInterest, dueToClaimItemInput } from '../interest-engine/orchestration/case-principal-interest';
import { readPolicyHoldClaimItemIds } from '../interest-engine/orchestration/claim-formation-policy-hold.reader';
import { filingDayOf, toClaimItemInput, toISO } from '../interest-engine/orchestration/claim-item-input';
import { toTry } from '../interest-engine/orchestration/fx-claim-conversion';
import { InterestRateUnavailableError, stopWithoutRate } from '../interest-engine/rates/interest-rate-unavailable';
import type { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { InterestTypeCode } from '../interest-engine/types/domain.types';
import { EXPECTED_LEGACY_MIRROR } from '../uyap/numeric-interest-projection.adapter';
import {
  computeTemplateTotals,
  getClaimItemTypeLabel,
  isInterestClaimType,
  isKambiyoKind,
  isTemplateEligibleClaimItem,
  resolveProceedingSelection,
  templateTotalsBucket,
  type ProceedingKind,
  type ProceedingSelection,
  type TemplateTotals,
} from './template-case-classification';
import type { FilingEngine } from './filing-output-gates';
import { fxStatementOf, isConvertingForm, isForeignCurrency } from './fx-claim-output';
import { itemDemandsInterest } from './interest-rate-gate';
import { withRecordedInterestPeriod } from './recorded-interest-period';
import { claimedInterestStart, everyInterestDemand, itemInterestDemands, resolveTemplateInterest, type ItemInterestDemand, type TemplateInterestInfo } from './template-interest-info';

export interface FilingClaimItem {
  type: string;
  description: string;
  amount: number;
  currency: string;
  dueDate?: string;
  interestType?: string;
  interestAmount?: number;
  interestStartDate?: string;
  /** Yalnız işlemiş faiz satırında: tutarın ait olduğu dönemin sonu. */
  interestEndDate?: string;
}

export interface FilingClaims {
  /** Takip günü (Türkiye takvimi); bilinmiyorsa boş. */
  filingDate: string;
  claimItems: FilingClaimItem[];
  totals: TemplateTotals;
}

/** Kalemde yazılı faiz türünün adı; yazılmamışsa boş (tür uydurulmaz, K-36). */
const recordedTypeName = (item: { interestType?: string | null; interestTypeCode?: string | null }): string | undefined =>
  item.interestType || (item.interestTypeCode ? EXPECTED_LEGACY_MIRROR[item.interestTypeCode as InterestTypeCode] ?? item.interestTypeCode : undefined);

/**
 * Seçilen borçlunun sorumlu olduğu talep kalemleri; borcun tamamından sorumluysa null. Birden çok borçlu verilirse
 * içlerinden en az birinin sorumlu olduğu kalemler sayılır. Haciz, satış, 89 yazıları ve dilekçeler seçilen borçluya ilişkindir:
 * cirantadan istenmeyen çek tazminatı onun borcu diye yazılmaz. Paylı ya da tutarla sınırlı kalemde kişi listesi boştur; işleyen faizin
 * borçluya düşen bölümü hesaplanmadığından belge durur.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - readCaseDocumentAmounts() → belge gününün kalan borcu
 * - TemplateEngineService.petitionClaimTotal() → üç dilekçenin talep tutarı
 * </remarks>
 */
export function claimItemsOfDebtors(items: readonly any[], debtorIds: readonly string[]): any[] | BadRequestException | null {
  const claimed = items.filter((item) => isTemplateEligibleClaimItem(item));
  if (claimed.some((item) => item.isAllDebtorsLiable === false && !(item.liableDebtorIds?.length > 0))) {
    return new BadRequestException({
      code: 'BORCLU_SORUMLULUGU_BELIRSIZ',
      message: 'Belge üretilmedi: bir alacak kaleminde borçluların sorumluluğu paylı ya da tutarla sınırlı; seçilen borçludan istenebilecek tutar faiziyle birlikte hesaplanamıyor.',
    });
  }
  const own = claimed.filter((item) => item.isAllDebtorsLiable !== false || debtorIds.some((id) => isItemLiableForDebtor(item, id)));
  if (own.length === claimed.length) return null;
  if (own.length === 0) {
    return new BadRequestException({
      code: 'BORCLU_SORUMLU_DEGIL',
      message: 'Belge üretilmedi: seçilen borçlunun sorumlu olduğu alacak kalemi kayıtlı değil. Alacak kalemlerinin sorumlularını kontrol edin.',
    });
  }
  return own;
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
  // Kaleme yazılmamış tür yalnız dosyada açıkça seçilmişse dosyanınkidir; hesap motorunun kuralıyla aynı
  const chosen = isExplicitCaseInterestType(caseRecord.metadata) && !caseInterestTypeChoiceRequired(caseRecord) ? caseRecord.interestType || undefined : undefined;
  // Günler Türkiye takviminden (`toISO`): saatli eski kayıtta belge, UYAP çıktısı ve hesap aynı günü yazar
  const claimItems: FilingClaimItem[] = rawClaimItems.map((item: any) => withRecordedInterestPeriod({
    // G1: kaynak ClaimItem ise alan `itemType`, Due ise `type`. İkisini de tanı,
    // yoksa tüm kalemler PRINCIPAL'a yığılır (faiz/masraf 0 → yanlış belge).
    type: item.type || item.itemType || 'PRINCIPAL',
    description: item.description || getClaimItemTypeLabel(item.type || item.itemType || 'PRINCIPAL'),
    // Kanonik tutar demandedAmount (amount uyumluluk aynası); Due kaynağında yalnız amount
    // İç (ofis) sorumluluk ve durum alanları DIŞ belge verisine TAŞINMAZ (UDF/XML ve hash'e sızmasın; borçlu
    // sorumluluğundan borçlu başına farklı tutar üretilmez).
    amount: Number(item.demandedAmount ?? item.amount) || 0,
    currency: item.currency || 'TRY',
    dueDate: toISO(item.dueDate) ?? undefined,
    interestType: recordedTypeName(item) ?? chosen,
    interestAmount: item.interestAmount ? Number(item.interestAmount) : undefined,
    interestStartDate: toISO(item.interestStartDate) ?? undefined,
    interestEndDate: isInterestClaimType(item.type || item.itemType) ? toISO(item.interestEndDate) ?? undefined : undefined,
  }, filingDate));

  // Eğer alacak kalemi yoksa, principalAmount'tan oluştur
  if (!hasClaimItemRecords && claimItems.length === 0 && caseRecord.principalAmount) {
    claimItems.push({
      type: 'PRINCIPAL',
      description: 'Asıl Alacak',
      amount: Number(caseRecord.principalAmount),
      currency: caseRecord.currency || 'TRY',
      dueDate: filingDate || undefined,
      interestType: caseRecord.interestType || undefined,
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
    isKambiyoKind(selection.kind) || (caseRecord.proceedingType === 'BANKRUPTCY' && caseRecord.bankruptcyType === 'CAMBIO') || ['CHECK', 'BOND'].includes(caseRecord.type) || ['CEK', 'SENET', 'KAMBIYO_CEK', 'KAMBIYO_SENET'].includes(caseRecord.subCategory);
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
 * - filingInterestStartDays() → eski şablonda günü yazılı olmayan kalem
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

/** Satır → talepte istenen faiz başlangıcı (YYYY-AA-GG); günü de, takip tarihi dayanağı da kayıtlı değilse null. */
export type FilingInterestStart = (row: { interestStartDate?: Date | null; interestStartDateProvenance?: string | null }) => string | null;

export const DOCUMENT_KIND_UNKNOWN =
  'Takip öncesi faizin istenip istenmediği belirlenemedi: kambiyo takibinde belge türü (çek / senet) belli değil. Dosyaya kambiyo senedi kaydı ekleyin ya da takip türünü (Kambiyo - Çek / Kambiyo - Senet) seçin.';

/**
 * UYAP çıktılarındaki ve eski şablondaki alacak satırının faiz başlangıcı: satırın onaylı günü (owner 19.11.2026); dayanağı
 * takip tarihiyse takip günü. Yalnız takip öncesi faiz AYRICA kayıtlıysa (iptal / feragat dahil) takipten önceki gün takip
 * gününe çekilir: kayıtlı dönem ikinci kez istenmez, feragat edilen faiz geri gelmez. Takipten sonra başlayan faiz hiçbir
 * durumda öne alınmaz. Belge türü (çek / senet) sonucu değiştirmez.
 * Takip talebinin cümlesi de aynı günü yazar; dayanağı seçilmemiş takip öncesi gün belgeyi durdurur (assertEarlyStartConfirmed).
 * `caseRecord`: `claimItems` ile (varsa `dues`) yüklenmiş dosya.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - UyapXmlService.getCaseDataForExchange() → GET /uyap/xml/case/:caseId ve gönderim
 * - exportedClaims() → /uyap-export çıktıları ve ön doğrulaması
 * - filingInterestStartDays() → eski şablon
 * </remarks>
 */
export function filingInterestStartOf(caseRecord: any): FilingInterestStart {
  const filingDate = filingDayOf(caseRecord.caseDate ?? caseRecord.startDate);
  const recorded = hasRecordedInterestBeforeFiling(filingRecordsOf(caseRecord));
  return (row) => {
    const own = recordedInterestStart(toISO(row.interestStartDate), row.interestStartDateProvenance, filingDate);
    return own && filingDate && recorded && own < filingDate ? filingDate : own;
  };
}

/**
 * Faiz istenen kalemlerin farklı başlangıç günleri. Kalemin faizi takip talebi ve hesap motoruyla aynı çözümden okunur (dosya
 * düzeyi gün yalnız türü de günü de yazılı olmayan kalemde). Hiç gün yoksa takip talebinin cümlesi geçerlidir: kambiyo senette
 * vade, ötekinde takip günü; belge türü belirsizse ikisinden biri seçilmez, durur.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - DocumentTemplateService.prepareVariablesFromCase() → GET /documents/case/:caseId/generate/:templateCode
 * </remarks>
 */
export async function filingInterestStartDays(
  prisma: PrismaService,
  tenantId: string,
  caseRecord: any,
  { filingDate, totals }: Pick<FilingClaims, 'filingDate' | 'totals'>,
): Promise<string[]> {
  const records = filingRecordsOf(caseRecord);
  const startOf = filingInterestStartOf(caseRecord);
  const days = new Set<string>();
  for (const item of await filingInterestItems(prisma, tenantId, caseRecord, totals)) {
    if (item.kind === 'NO_INTEREST') continue;
    const record = records.find(({ id }) => id === item.claimItemId);
    const own = startOf({ ...record, ...(item.startDate ? { interestStartDate: new Date(item.startDate) } : {}) });
    const dueDate = toISO(record?.dueDate);
    if (own || !dueDate || dueDate === filingDate) {
      days.add(own ?? filingDate);
      continue;
    }
    const { kind } = (await readFilingSelection(prisma, caseRecord)).selection;
    if (kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ' && !hasRecordedInterestBeforeFiling(records)) {
      throw new BadRequestException({ code: 'BELGE_TURU_BELIRSIZ', message: `Belge üretilmedi: ${DOCUMENT_KIND_UNKNOWN}` });
    }
    days.add(claimsInterestBeforeFiling(kind, records) ? dueDate : filingDate);
  }
  return [...days];
}

/**
 * Takip talebinde üzerine faiz istenen kalemler ve faiz ayarları. Boş ya da hepsi NO_INTEREST: dosyada işleyecek faiz yok.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - filingInterestOf()
 * - readCaseDocumentAmounts() → asıl alacağı olmayan dosyada belge gününe kadar faiz istenip istenmediği
 * - filingInterestStartDays() → eski şablonun başlangıç günü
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
    const principals = items.filter((item) => classifyClaimItemType(item.itemType).category === 'PRINCIPAL');
    if (principals.length === 0) {
      // Asıl alacak kalemi olmayan dosyada (ör. yalnız vekâlet ücreti) faiz, faiz dışı kalemlere istenir
      items = items.filter((item) => classifyClaimItemType(item.itemType).category !== 'INTEREST').map((item) => ({ ...item, itemType: 'PRINCIPAL' }));
    } else if (principals.every((item) => item.interestAccrualStatus === 'NO_INTEREST')) {
      // Asıl alacak faizsiz: faizi yazılı yan kalemin (ör. cezai şart) faizi düşmez, türü ve oranı o kalemden okunur
      const demands = (item: ClaimItemInput) => classifyClaimItemType(item.itemType).category !== 'INTEREST' && itemDemandsInterest({ ...item, type: item.itemType });
      items = items.map((item) => (demands(item) ? { ...item, itemType: 'PRINCIPAL' } : item));
    }
  } else if (caseRecord.dues?.length > 0) {
    // Eski dosya (kalem kaydı yok): Due satırında yazılı tür / sözleşme oranı; yoksa dosya düzeyi tür
    const bucketOf = (due: any) => templateTotalsBucket(due.type || 'PRINCIPAL');
    const written = (due: any) => Boolean(due.interestType || due.interestTypeCode);
    // Asıl alacak yoksa ya da faizsizse, üzerinde faiz türü yazılı yan satırın (ör. cezai şart) faizi düşmez
    const sideInterest = !caseRecord.dues.some((due: any) => bucketOf(due) === 'principal' && (due.accruesInterest !== false || written(due)));
    items = caseRecord.dues.flatMap((due: any) => {
      const bucket = bucketOf(due);
      if (bucket === 'fees' && !(sideInterest && written(due))) return [];
      return [dueToClaimItemInput(due, bucket === 'interest' ? 'INTEREST' : 'PRINCIPAL')];
    });
  } else {
    items = [{ id: caseRecord.id, itemType: 'PRINCIPAL', amount: totals.principal, currency: totals.currency, status: 'ACTIVE' }];
  }
  return casePrincipalInterest(caseRecord, items);
}

/**
 * Dosya belgesinin faizi: kalemler hesap motoruyla aynı eşlemeden, oran takip günü için `rate_schedule`'dan. Oran yoksa
 * `InterestRateUnavailableError` (çağıran belgeyi üretmez); varsayılan oran yoktur. `kind`: talep cümlesinin başlangıcı için;
 * cümle basmayan çağıran vermez. `engine`: hesap motorunun takip günü sonucu; verilirse oran motorun kullandığı satırdan yazılır.
 *
 * <remarks>Çağrıldığı yerler: filingClaimsOf() ile aynı; ayrıca requireFilingInterest() → UYAP çıktıları.</remarks>
 */
export async function filingInterestOf(
  prisma: PrismaService,
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
  tenantId: string,
  caseRecord: any,
  { filingDate, totals }: Pick<FilingClaims, 'filingDate' | 'totals'>,
  kind?: ProceedingKind,
  engine?: FilingEngine | null,
): Promise<TemplateInterestInfo> {
  const statement = fxStatementOf(caseRecord, totals.currency);
  if (!filingDate) throw new InterestRateUnavailableError('INVALID_DATE');
  const requested = await filingInterestItems(prisma, tenantId, caseRecord, totals);
  const inTry = convertsToTry(caseRecord, totals.currency);
  const items = tryItemsOf(requested, caseRecord, totals.currency);
  const resolved = await resolveTemplateInterest(items, { tenantId, date: filingDate, statement, rateOf: (item) => engine?.rates.get(item.claimItemId) }, rates);
  const info: TemplateInterestInfo = inTry && resolved.accrual === 'ACCRUES' ? { ...resolved, onTlEquivalent: true } : resolved;
  const records = filingRecordsOf(caseRecord);
  if (info.accrual !== 'ACCRUES') return info;
  const recorded = hasRecordedInterestBeforeFiling(records);
  const converted = inTry && caseRecord.fxClaimForm === 'TAKIP_TARIHI_KURU' && !recorded;
  const early = converted ? items.flatMap((item) => (item.kind !== 'NO_INTEREST' && item.startDate && item.startDate < filingDate ? [item.startDate] : [])).sort()[0] : undefined;
  if (early) return { ...info, fxInterestBeforeFiling: early };
  if (!kind) return info;
  const dueDates = new Map(records.map((item) => [item.id, toISO(item.dueDate) ?? undefined]));
  const own = items.map((item) => ({ ...item, dueDate: dueDates.get(item.claimItemId) }));
  const started = { ...info, ...claimedInterestStart(own, filingDate, claimsInterestBeforeFiling(kind, records), !recorded) };
  // Günü yazılı olmayan senette faiz vadeden istenir; vade takipten önceyse o süre de döviz faizidir. Kalemlerin günü ayrı ayrı
  // yazılıyorsa (DATES) cümlenin yazacağı en erken güne bakılır
  if (converted) {
    const claimed = started.startsFrom === 'DATES' ? started.startDates!.map(({ date }) => date) : started.startsFrom === 'VADE' ? own.map(({ dueDate }) => dueDate) : [];
    const first = claimed.flatMap((day) => (day && day < filingDate ? [day] : [])).sort()[0];
    if (first) return { ...started, fxInterestBeforeFiling: first };
  }
  return { ...started, itemDemands: itemInterestDemands(started, own, filingDate) };
}

/** Faizi istenen asıl alacak kaleminin tutarı, türü, takip günü oranı ve istenen başlangıcı (takipten önceki gün dahil, ham). */
export interface FilingInterestLine extends ItemInterestDemand {
  amount: number;
  currency: string;
  variableRate: boolean;
}

/**
 * Belgeye kalem kalem yazılacak faiz isteği. `info`: `filingInterestOf` sonucu; tür ve oran yeniden çözülmez, oradan okunur.
 *
 * <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), readCaseDocumentAmounts() → çevrilen döviz alacağının dönemleri.</remarks>
 */
export async function filingInterestLines(
  prisma: PrismaService,
  tenantId: string,
  caseRecord: any,
  { filingDate, totals }: Pick<FilingClaims, 'filingDate' | 'totals'>,
  kind: ProceedingKind,
  info: TemplateInterestInfo,
): Promise<FilingInterestLine[]> {
  if (info.accrual !== 'ACCRUES') return [];
  const items = tryItemsOf(await filingInterestItems(prisma, tenantId, caseRecord, totals), caseRecord, totals.currency);
  const records = filingRecordsOf(caseRecord);
  const own = items.map((item) => ({ ...item, dueDate: toISO(records.find(({ id }) => id === item.claimItemId)?.dueDate) ?? undefined }));
  const start = claimedInterestStart(own, filingDate, claimsInterestBeforeFiling(kind, records), !hasRecordedInterestBeforeFiling(records));
  return everyInterestDemand({ ...info, startsFrom: undefined, startDates: undefined, ...start }, own, filingDate).map((demand) => {
    const item = items.find(({ claimItemId }) => claimItemId === demand.claimItemId)!;
    return { ...demand, amount: item.amount, currency: item.currency, variableRate: item.kind !== 'FIXED' };
  });
}

/** Takipte Türk Lirasına çevrilen talepte faiz TL karşılığına ve TL türüyle istenir. */
function tryItemsOf(requested: PrincipalInterestResolution[], caseRecord: any, currency: string): PrincipalInterestResolution[] {
  return convertsToTry(caseRecord, currency) ? requested.map((item) => toTryResolution(item, caseRecord)) : requested;
}

export const convertsToTry = (caseRecord: any, currency: string): boolean =>
  isForeignCurrency(currency) && isConvertingForm(caseRecord.fxClaimForm) && Number(caseRecord.fxRate) > 0;

const TL_TYPES: ReadonlySet<InterestTypeCode> = new Set([InterestTypeCode.LEGAL_3095, InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.TTK_1530]);

/**
 * Türk Lirasına çevrilen alacağın TL faiz türü: kalemin kendi TL türü, yoksa dosyada açıkça seçilmiş TL türü; ikisi de yoksa boş.
 *
 * <remarks>Çağrıldığı yerler: toTryResolution() → takip belgeleri; comparableLines() → UYAP satırlarıyla karşılaştırma.</remarks>
 */
export function tryInterestCodeOf(code: InterestTypeCode | null | undefined, caseRecord: any): InterestTypeCode | undefined {
  const mapped = caseInterestTypeChoiceRequired(caseRecord) || !isExplicitCaseInterestType(caseRecord.metadata) ? null : tryMapInterestTypeString(String(caseRecord.interestType ?? ''));
  return [code, mapped?.ok ? mapped.code : undefined].find((own): own is InterestTypeCode => Boolean(own && TL_TYPES.has(own)));
}

/**
 * Takip ya da vade günündeki kurla Türk Lirasına çevrilen kalemin faizi; hesap motorunun kuralıyla aynı (`decideFxClaims`): kalemin
 * kendi TL türü, yoksa dosyada açıkça seçilmiş tür. İkisi de yoksa tür tahmin edilmez.
 */
function toTryResolution(item: PrincipalInterestResolution, caseRecord: any): PrincipalInterestResolution {
  if (item.kind === 'NO_INTEREST' || !isForeignCurrency(item.currency)) return item;
  const own = tryInterestCodeOf(item.interestTypeCode, caseRecord);
  const row = { claimItemId: item.claimItemId, amount: toTry(item.amount, Number(caseRecord.fxRate)), currency: 'TRY', startDate: item.startDate };
  return own ? { ...row, kind: 'VARIABLE', interestTypeCode: own } : { ...row, kind: 'UNRESOLVED', reasonCode: 'MISSING_INTEREST_CONFIG' };
}

/**
 * UYAP çıktısının kapısı: takip talebi faiz oranı yüzünden üretilemiyorsa çıktı da aynı 400 ile durur (owner 25.12.2026,
 * 4. madde). Faiz istenmeyen ve elle sabit oranlı kalem oran aramaz. `caseRecord`: `claimItems` ve `dues` ile yüklenmiş dosya.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - UyapXmlService.getCaseDataForExchange() → GET /uyap/xml/case/:caseId, indirme ve gönderim
 * - UyapExportService.validateCaseForExport() → /uyap-export ön doğrulaması ve çıktıları
 * </remarks>
 */
export async function requireFilingInterest(
  prisma: PrismaService,
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
  tenantId: string,
  caseRecord: any,
): Promise<void> {
  await stopWithoutRate(() => filingInterestOf(prisma, rates, tenantId, caseRecord, filingClaimsOf(caseRecord)));
}

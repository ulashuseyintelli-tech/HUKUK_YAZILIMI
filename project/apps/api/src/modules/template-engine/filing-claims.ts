/**
 * Dosyanın takip talebinde istenen alacak: kalemler, toplamlar ve faiz. Takip talebi, ödeme emri (İİK 60/1: talepteki
 * kayıtlar) ve UYAP XML aynı tutarları buradan okur; ikinci bir toplama kuralı yazılmaz.
 */
import { DEFAULT_CASE_INTEREST_DESCRIPTION } from '../../common/case-interest-type-source';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ClaimItemInput, PrincipalInterestResolution } from '../interest-engine/assembler/claim-bucket-assembler';
import { classifyClaimItemType } from '../interest-engine/classification/claim-item-classifier';
import { casePrincipalInterest, dueToClaimItemInput } from '../interest-engine/orchestration/case-principal-interest';
import { readPolicyHoldClaimItemIds } from '../interest-engine/orchestration/claim-formation-policy-hold.reader';
import { filingDayOf, toClaimItemInput } from '../interest-engine/orchestration/claim-item-input';
import { InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import type { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import {
  computeTemplateTotals,
  getClaimItemTypeLabel,
  isTemplateEligibleClaimItem,
  templateTotalsBucket,
  type TemplateTotals,
} from './template-case-classification';
import { resolveTemplateInterest, type TemplateInterestInfo } from './template-interest-info';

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
 * `InterestRateUnavailableError` (çağıran belgeyi üretmez); varsayılan oran yoktur.
 *
 * <remarks>Çağrıldığı yerler: filingClaimsOf() ile aynı.</remarks>
 */
export async function filingInterestOf(
  prisma: PrismaService,
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
  tenantId: string,
  caseRecord: any,
  { filingDate, totals }: Pick<FilingClaims, 'filingDate' | 'totals'>,
): Promise<TemplateInterestInfo> {
  const requested = caseRecord.interestDescription;
  const statement = (totals.currency || 'TRY') === 'TRY' || requested === DEFAULT_CASE_INTEREST_DESCRIPTION ? null : requested;
  if (!filingDate) throw new InterestRateUnavailableError('INVALID_DATE');
  return resolveTemplateInterest(await filingInterestItems(prisma, tenantId, caseRecord, totals), { tenantId, date: filingDate, statement }, rates);
}

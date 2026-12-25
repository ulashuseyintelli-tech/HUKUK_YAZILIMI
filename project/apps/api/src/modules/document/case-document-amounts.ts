/**
 * Dosya belgelerinin (`/documents`) tutarları. Kalemler ve kayıtlı işlemiş faiz takip talebinin okuduğu kaynaktan gelir
 * (`filingClaimsOf`); belge türü yalnız faizin hangi güne kadar yazılacağını belirler.
 */
import { BadRequestException, type HttpException } from '@nestjs/common';
import { roleRefusal } from '../../common/f03-role-refusal';
import { turkeyToday } from '../../common/turkey-calendar';
import type { PrismaService } from '../../prisma/prisma.service';
import { overlayDuesWithCanonicalItems } from '../case/due-canonical-overlay';
import type { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { INTEREST_RATE_UNAVAILABLE_CODE, InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import type { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { readCaseInterest, readPrincipalFreeInterest } from '../report/report-interest';
import {
  claimsInterestBeforeFiling,
  filingClaimsOf,
  filingInterestItems,
  filingInterestOf,
  filingRecordsOf,
  hasRecordedInterestBeforeFiling,
  readFilingSelection,
  type FilingClaims,
} from '../template-engine/filing-claims';
import type { TemplateInterestInfo } from '../template-engine/template-interest-info';
import { buildTemplateTotalsCurrencyStatus, templateTotalsCurrencyRejection } from '../template-engine/template-totals-currency';

/**
 * Faizin kesim günü.
 * - TAKIP_GUNU: ödeme emri ve takip XML'i. İİK 60/1 gereği takip talebindeki tutarı taşır; basıldığı günle değişmez.
 * - BELGE_GUNU: haciz müzekkeresi, satış talebi, 89 ihbarnameleri. Takipten sonra işleyen faiz belge gününe kadar eklenir.
 */
export type InterestCutoff = 'TAKIP_GUNU' | 'BELGE_GUNU';

export interface CaseDocumentAmounts {
  claims: FilingClaims;
  principal: number;
  expenses: number;
  /** null: hesaplanamadı (0 değildir). */
  interest: number | null;
  total: number | null;
  /** Faizin yazıldığı son gün (YYYY-AA-GG). */
  interestUntil: string;
  /** Takip gününün faiz türü ve oranı; yalnız TAKIP_GUNU belgesinde okunur. */
  interestInfo?: TemplateInterestInfo;
  /** Tutar basan belge bu hatayla durur. */
  stop?: { error: HttpException; reason: string };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const stopOf = (error: HttpException): NonNullable<CaseDocumentAmounts['stop']> => ({ error, reason: error.message.replace(/^Belge üretilmedi: /, '') });

/**
 * `caseRecord`: `dues`, `formType`, `takipTuru` ve bütün alanlarıyla `claimItems` yüklenmiş dosya. Faiz ya da toplam bilinemiyorsa atmaz, `stop`
 * döner: önizleme açık kalır, belge üreten çağıran durur.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - DocumentService.prepareDocumentData() → /documents belgeleri ve önizleme
 * - DocumentTemplateService.prepareVariablesFromCase() → GET /documents/case/:caseId/generate/:templateCode
 * </remarks>
 */
export async function readCaseDocumentAmounts(
  deps: { prisma: PrismaService; rates?: Pick<RateProviderService, 'requireRateOnDate'>; caseBalance?: CaseBalanceService },
  tenantId: string,
  caseRecord: any,
  cutoff: InterestCutoff,
): Promise<CaseDocumentAmounts> {
  // Bağlı Due ile kalemin para birimi ayrışmışsa burada 409 ile durulur (owner 19.11.2026)
  overlayDuesWithCanonicalItems(caseRecord.dues ?? [], caseRecord.claimItems, { caseId: caseRecord.id });
  const claims = filingClaimsOf(caseRecord);
  const { principal, interest: recordedInterest, fees: expenses, currency } = claims.totals;
  const today = turkeyToday();
  const base = { claims, principal, expenses, interestUntil: cutoff === 'TAKIP_GUNU' ? claims.filingDate || today : today };
  const known = (interest: number, interestInfo?: TemplateInterestInfo): CaseDocumentAmounts => ({
    ...base, interest: round2(interest), total: round2(principal + interest + expenses), ...(interestInfo ? { interestInfo } : {}),
  });
  const unknown = (error: HttpException): CaseDocumentAmounts => ({ ...base, interest: null, total: null, stop: stopOf(error) });

  const status = buildTemplateTotalsCurrencyStatus(claims.claimItems, { paraBirimi: currency, kaynak: 'DOSYA_PARA_BIRIMI' });
  if (!status.toplamGosterilebilir) return unknown(templateTotalsCurrencyRejection(status));

  try {
    if (cutoff === 'TAKIP_GUNU') {
      // Oran yoksa takip talebi de üretilmez; ödeme emri tek başına çıkmaz. Asıl alacağı olmayan dosyada (ör. ilam vekâlet
      // ücreti) faiz öteki kalemlere istenir; aynı denetim geçerlidir.
      if (!deps.rates) throw new InterestRateUnavailableError('SOURCE_UNREADABLE');
      return known(recordedInterest, await filingInterestOf(deps.prisma, deps.rates, tenantId, caseRecord, claims));
    }
    let accrued: Awaited<ReturnType<typeof readCaseInterest | typeof readPrincipalFreeInterest>>;
    if (principal > 0) {
      accrued = await readCaseInterest(deps.caseBalance, tenantId, caseRecord.id, currency, today);
    } else {
      const requested = (await filingInterestItems(deps.prisma, tenantId, caseRecord, claims.totals)).filter((item) => item.kind !== 'NO_INTEREST');
      if (requested.length === 0) return known(recordedInterest); // faiz istenmiyor: oran da motor da aranmaz
      accrued = await readPrincipalFreeInterest(deps.caseBalance, tenantId, caseRecord.id, currency, today, requested.map((item) => item.claimItemId));
    }
    if (!accrued.available) return unknown(interestUnavailable(accrued.reason));
    // Takip öncesi faiz yalnız takip talebinde istendiği kadardır: kayıtlı tutar; kayıt yoksa ve talep faizi vadeden
    // istiyorsa (kambiyo senet) motorun hesabı. İstenmemiş, iptal ya da feragat edilmiş kısım motordan geri alınmaz.
    let beforeFiling = accrued.total - accrued.sinceFiling;
    const records = filingRecordsOf(caseRecord);
    if (round2(beforeFiling) > 0 && !hasRecordedInterestBeforeFiling(records)) {
      const { kind } = (await readFilingSelection(deps.prisma, caseRecord)).selection;
      if (kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ') return unknown(interestUnavailable(DOCUMENT_KIND_UNKNOWN));
      if (!claimsInterestBeforeFiling(kind, records)) beforeFiling = 0;
    } else {
      beforeFiling = 0;
    }
    // Kayıtlı takip sonrası faiz kalemi (POST_INTEREST) motorun işlettiği faizin kendisidir, ikinci kez yazılmaz.
    const postRecorded = claims.claimItems.reduce((sum, item) => sum + (item.type === 'POST_INTEREST' ? item.amount : 0), 0);
    return known(recordedInterest - postRecorded + beforeFiling + accrued.sinceFiling);
  } catch (error) {
    if (error instanceof InterestRateUnavailableError) return unknown(error.toHttp('Belge üretilmedi'));
    if (roleRefusal(error)) return unknown(interestUnavailable('Faiz hesaplanamadı: faiz oranı tablosu bu kullanım kipinde kapalı.'));
    throw error;
  }
}

const DOCUMENT_KIND_UNKNOWN =
  'Takip öncesi faizin istenip istenmediği belirlenemedi: kambiyo takibinde belge türü (çek / senet) belli değil. Dosyaya kambiyo senedi kaydı ekleyin ya da takip türünü (Kambiyo - Çek / Kambiyo - Senet) seçin.';

const interestUnavailable = (reason: string): BadRequestException =>
  new BadRequestException({ code: INTEREST_RATE_UNAVAILABLE_CODE, reason: 'CASE_INTEREST_UNAVAILABLE', message: `Belge üretilmedi: ${reason}` });

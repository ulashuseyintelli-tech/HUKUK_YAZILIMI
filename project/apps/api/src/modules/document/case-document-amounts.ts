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
import { toCents } from '../interest-engine/allocation/minor-unit';
import { caseAllocationVerified, hasUnallocatedPayment } from '../interest-engine/orchestration/collection-split-check';
import { addDays } from '../interest-engine/segments/day-count-calculator';
import type { CalculationRecordService, RecordCalculationInput } from '../interest-engine/calculation-record/calculation-record.service';
import { debtUnavailableReason, readPrincipalFreeInterest, remainingByItem, reportInterestOf, UNVERIFIED_SPLIT_REASON, type ReportInterest } from '../report/report-interest';
import { keepDocumentCalculation } from '../template-engine/document-calculation-record';
import {
  claimItemsOfDebtors,
  DOCUMENT_KIND_UNKNOWN,
  filingClaimsOf,
  filingInterestItems,
  filingInterestLines,
  filingInterestOf,
  filingRecordsOf,
  hasRecordedInterestBeforeFiling,
  readFilingSelection,
  type FilingClaims,
} from '../template-engine/filing-claims';
import { readApprovedTexts } from '../template-engine/document-text-approval';
import { feePartsOf, type FeeParts } from '../template-engine/enforcement-letter-texts';
import { filedRowsOf, interestLinesOf, withFiledInterest } from '../template-engine/filing-interest-text';
import { isInterestClaimType, isTemplateEligibleClaimItem } from '../template-engine/template-case-classification';
import { splitInterestDemand } from '../template-engine/split-interest-sentence';
import { assertEarlyStartConfirmed, assertFilingOutput, assertNoFxInterestBeforeFiling, assertWrittenRatesMatchTable, engineStopError, readFilingEngine, unledgeredCollectionStop, withoutHiddenFxAmounts } from '../template-engine/filing-output-gates';
import { isConvertingForm, isForeignCurrency, type FxClaimOutput } from '../template-engine/fx-claim-output';
import type { TemplateInterestInfo } from '../template-engine/template-interest-info';
import { buildTemplateTotalsCurrencyStatus, templateTotalsCurrencyRejection } from '../template-engine/template-totals-currency';

/**
 * Faizin kesim günü.
 * - TAKIP_GUNU: ödeme emri ve takip XML'i. İİK 60/1 gereği takip talebindeki tutarı taşır; basıldığı günle değişmez.
 * - BELGE_GUNU: haciz müzekkeresi, satış talebi, 89 ihbarnameleri. Hesap motorunun belge günündeki kalan borcu: takipten sonra işleyen
 *   faiz eklenir, tahsilat düşülür.
 */
export type InterestCutoff = 'TAKIP_GUNU' | 'BELGE_GUNU';

export interface CaseDocumentAmounts {
  claims: FilingClaims;
  /** Tutarların para birimi; Türk Lirasına çevrilen talepte belge günü borcu TRY'dir. */
  currency: string;
  principal: number;
  expenses: number;
  /** `expenses` içindeki gider ve öteki alacak; BELGE_GUNU belgesinde kalan tutarlarıyla. */
  feeParts?: FeeParts;
  /** null: hesaplanamadı (0 değildir). */
  interest: number | null;
  total: number | null;
  /** Faizin yazıldığı son gün (YYYY-AA-GG). */
  interestUntil: string;
  /** Takip gününün faiz türü ve oranı; yalnız TAKIP_GUNU belgesinde okunur. */
  interestInfo?: TemplateInterestInfo;
  /** Dövizli talepte basılacak kur bilgisi; yalnız TAKIP_GUNU belgesinde. */
  fx?: FxClaimOutput;
  /** Saklanacak hesap: günü ve (belge günü belgesinde) motorun kalan borcu; motor bakiye çıkarmadıysa null. */
  calculation?: { hesapGunu: string; currency?: string; remainingDebt?: number | null; belge?: object };
  /** Tutar basan belge bu hatayla durur. */
  stop?: { error: HttpException; reason: string };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const stopOf = (error: HttpException): NonNullable<CaseDocumentAmounts['stop']> => ({ error, reason: error.message.replace(/^Belge üretilmedi: /, '') });

/**
 * `debtorId`: belge günü belgesinin borçlusu (kişi kaydı); verilirse yalnız onun sorumlu olduğu kalemlerin borcu döner.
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
  actorUserId?: string | null,
  debtorId?: string,
): Promise<CaseDocumentAmounts> {
  // Bağlı Due ile kalemin para birimi ayrışmışsa burada 409 ile durulur (owner 19.11.2026)
  overlayDuesWithCanonicalItems(caseRecord.dues ?? [], caseRecord.claimItems, { caseId: caseRecord.id });
  const claims = filingClaimsOf(caseRecord);
  const { principal, interest: recordedInterest, fees: expenses, currency } = claims.totals;
  const today = turkeyToday();
  const base = { claims, currency, principal, expenses, interestUntil: cutoff === 'TAKIP_GUNU' ? claims.filingDate || today : today };
  const known = (interest: number, interestInfo?: TemplateInterestInfo): CaseDocumentAmounts => ({
    ...base, interest: round2(interest), total: round2(principal + interest + expenses), ...(interestInfo ? { interestInfo } : {}),
  });
  const unknown = (error: HttpException): CaseDocumentAmounts => ({ ...base, interest: null, total: null, stop: stopOf(error) });

  const status = buildTemplateTotalsCurrencyStatus(claims.claimItems, { paraBirimi: currency, kaynak: 'DOSYA_PARA_BIRIMI' });
  if (!status.toplamGosterilebilir) return unknown(templateTotalsCurrencyRejection(status));

  try {
    const collectionStop = await unledgeredCollectionStop({ prisma: deps.prisma, actorUserId }, tenantId, caseRecord.id);
    if (collectionStop) return unknown(engineStopError(collectionStop));
    if (cutoff === 'TAKIP_GUNU') {
      // Oran yoksa takip talebi de üretilmez; ödeme emri tek başına çıkmaz. Asıl alacağı olmayan dosyada (ör. ilam vekâlet
      // ücreti) faiz öteki kalemlere istenir; aynı denetim geçerlidir.
      if (!deps.rates) throw new InterestRateUnavailableError('SOURCE_UNREADABLE');
      const engine = await readFilingEngine(deps.caseBalance, tenantId, caseRecord, claims, { prisma: deps.prisma, actorUserId });
      const { kind } = (await readFilingSelection(deps.prisma, caseRecord)).selection;
      const raw = await filingInterestOf(deps.prisma, deps.rates, tenantId, caseRecord, claims, kind, engine);
      const accrues = raw.accrual === 'ACCRUES';
      const texts = accrues ? await readApprovedTexts(deps.prisma, tenantId) : undefined;
      if (accrues) assertNoFxInterestBeforeFiling(raw, texts);
      const splits = Boolean(texts?.has('FAIZ_KARMA') || texts?.has('FAIZ_KALEM_KALEM')); // karma istem yalnız bu metinlerle yazılır
      // Soru 13-A: takip gününe kadar işlemiş faiz takip talebindeki gibi ayrı tutardır; okunamıyorsa tutar yazılmaz
      const written = async () => {
        const rows = filedRowsOf(caseRecord);
        const split = splitInterestDemand(rows.map(({ demand }, index) => ({ ...demand, amount: claims.claimItems[index].amount })));
        const principals = await filingInterestLines(deps.prisma, tenantId, caseRecord, claims, kind, raw);
        const lines = split && splits ? await interestLinesOf(deps.rates!, tenantId, caseRecord, rows, principals, engine, claims.filingDate) : principals;
        return withFiledInterest({ claims, interestInfo: raw }, lines, engine, splits ? split : null);
      };
      const { claims: filed, interestInfo } = accrues && !engine?.stop ? await written() : { claims, interestInfo: raw };
      const amounts: CaseDocumentAmounts = { ...known(filed.totals.interest, interestInfo), claims: filed, feeParts: feePartsOf(claims.claimItems) };
      try {
        if (accrues) assertEarlyStartConfirmed(caseRecord, claims.filingDate, kind);
        const fx = assertFilingOutput({ caseRecord, claims: filed, interestInfo, demanded: interestInfo.accrual !== 'NO_INTEREST', printsInterest: false, engine, texts });
        if (accrues) assertWrittenRatesMatchTable(caseRecord, currency, interestInfo, engine);
        return { ...amounts, ...(fx ? { fx } : {}), ...(claims.filingDate ? { calculation: { hesapGunu: addDays(claims.filingDate, 1) } } : {}) };
      } catch (error) {
        // Takip günündeki tutarlar bilinir; önizleme onları ve nedeni gösterir, belge durur
        const shown = await withoutHiddenFxAmounts(error, { prisma: deps.prisma, actorUserId }, tenantId, caseRecord.id);
        if (shown instanceof BadRequestException) return { ...amounts, stop: stopOf(shown) };
        throw error;
      }
    }
    return await readOnDocumentDay();
  } catch (error) {
    if (error instanceof InterestRateUnavailableError) return unknown(error.toHttp('Belge üretilmedi'));
    if (error instanceof BadRequestException) return unknown(error);
    if (roleRefusal(error)) return unknown(interestUnavailable('Faiz hesaplanamadı: faiz oranı tablosu bu kullanım kipinde kapalı.'));
    throw error;
  }

  /** Belge gününün kalan borcu: bütün tutarlar tek motor hesabından gelir, belge kendisi toplama ya da çıkarma kurmaz. */
  async function readOnDocumentDay(): Promise<CaseDocumentAmounts> {
    const own = debtorId ? claimItemsOfDebtors(caseRecord.claimItems ?? [], [debtorId]) : null;
    if (own instanceof BadRequestException) return unknown(own);
    /** Motorun bakiye çıkarmadığı dosyada borç talebin kendisidir; kayıtlı takip sonrası faiz motorun işlettiği faizdir, ikinci kez yazılmaz. */
    const claimedDebt = (withoutPost: boolean, accrued: number): CaseDocumentAmounts => {
      const { claimItems, totals } = own ? filingClaimsOf({ ...caseRecord, claimItems: own }) : claims;
      const post = withoutPost ? claimItems.reduce((sum, item) => sum + (item.type === 'POST_INTEREST' ? item.amount : 0), 0) : 0;
      const interest = round2(totals.interest - post + accrued);
      return { ...base, principal: totals.principal, expenses: totals.fees, interest, total: round2(totals.principal + interest + totals.fees), feeParts: feePartsOf(claimItems) };
    };
    /** Saklanan hesap dosyanındır; yalnız bir borçlunun borcunu basan yazıda kimin hangi borcunun yazıldığı da saklanır. */
    function ownDebtRecord(debt: Pick<CaseDocumentAmounts, 'principal' | 'interest' | 'expenses' | 'total'>) {
      return own ? { belge: { borcluId: debtorId, asilAlacak: debt.principal, faiz: debt.interest, masrafVeFeri: debt.expenses, toplam: debt.total } } : {};
    }
    const requested = principal > 0 ? [] : (await filingInterestItems(deps.prisma, tenantId, caseRecord, claims.totals)).filter((item) => item.kind !== 'NO_INTEREST');
    const { caseBalance } = deps;
    if (!caseBalance) {
      if (principal > 0 || requested.length > 0) return unknown(interestUnavailable('Faiz hesabı şu anda yapılamıyor.'));
      return claimedDebt(false, 0); // faiz istenmiyor: oran da motor da aranmaz
    }
    const balance = await caseBalance.computeCaseBalance(tenantId, caseRecord.id, today);
    if ((balance.allocationHolds ?? []).length > 0) {
      return unknown(interestUnavailable('Kalan borç yazılamadı: dosyada mahsubu bekleyen tahsilat var. Tahsilatın mahsubu tamamlanınca belge üretilebilir.'));
    }
    const unresolved = (balance.unsimulatedPrincipals ?? []).some((item) => item.currency === currency && item.kind === 'UNRESOLVED');
    // Takip ya da vade kuruyla Türk Lirasına çevrilen talebin borcu Türk Lirasıdır
    const printed = !unresolved && isForeignCurrency(currency) && isConvertingForm(caseRecord.fxClaimForm) && principal > 0 ? 'TRY' : currency;
    const paid = (balance.paymentsInScope ?? []).length > 0;
    let interest: ReportInterest | Awaited<ReturnType<typeof readPrincipalFreeInterest>>;
    if (principal > 0) interest = reportInterestOf(balance, printed);
    else if (requested.length === 0) interest = { available: true, total: 0, sinceFiling: 0 };
    else {
      const sameBalance = { computeCaseBalance: async () => balance } as unknown as CaseBalanceService;
      interest = await readPrincipalFreeInterest(sameBalance, tenantId, caseRecord.id, currency, today, requested.map((item) => item.claimItemId));
      // Takibe kadarki dönemin faizi kalem olarak kayıtlıysa (ya da feragat / iptal edildiyse) aynı dönem ikinci kez yazılmaz
      if (interest.available && hasRecordedInterestBeforeFiling(filingRecordsOf(caseRecord))) interest = { ...interest, total: interest.sinceFiling };
    }
    if (!interest.available) return unknown(interestUnavailable(interest.reason));
    await assertStartIsClaimed(interest.total - interest.sinceFiling);

    // Motorun hesaba katmadığı (deftere girmemiş) ödeme de aranır: hesapta ödeme görünmemesi ödeme olmadığını göstermez
    const splitVerified = () => caseAllocationVerified(deps.prisma, caseBalance, { tenantId, caseId: caseRecord.id });
    const calculation = { hesapGunu: today, currency: printed };
    const engine = 'totals' in interest ? interest.totals : undefined;
    if (!engine) {
      // Faiz istenmiyor ya da henüz başlamadı: motor bakiye çıkarmaz; ödeme yoksa borç talebin kendisidir
      if (paid || printed !== currency) return unknown(interestUnavailable('Kalan borç yazılamadı: dosyada tahsilat var; hesap motoru bu dosyanın kalan borcunu hesaplamıyor.'));
      if (!(await splitVerified())) return unknown(interestUnavailable(UNVERIFIED_SPLIT_REASON));
      if (own && interest.total > 0) return unknown(interestUnavailable(DEBTOR_SHARE_UNKNOWN));
      const debt = claimedDebt(true, interest.total);
      return { ...debt, calculation: { ...calculation, remainingDebt: null, ...ownDebtRecord(debt) } };
    }
    const { remainingDebt, remainingPrincipal, remainingInterest, totalClaim, remaining } = engine;
    if (remainingDebt === null || remainingPrincipal === null || remainingInterest === null || totalClaim === null) {
      return unknown(interestUnavailable(debtUnavailableReason(interest as ReportInterest) ?? UNVERIFIED_SPLIT_REASON));
    }
    // Belgeye giren kalemlerden biri motorun hesabında yoksa kalan borç eksik yazılırdı
    if (printed === currency && Math.abs(round2(totalClaim - interest.total) - round2(principal + expenses)) > 0.01) {
      return unknown(interestUnavailable('Kalan borç yazılamadı: dosyanın alacak kalemleri ile hesap motorunun toplamı uyuşmuyor. Alacak kalemlerini kontrol edin.'));
    }
    if (!(await splitVerified())) return unknown(interestUnavailable(UNVERIFIED_SPLIT_REASON));
    // Dosyada borç kalmadıysa borçlunun payı da sıfırdır; ayrılamadığı için değil, borç kalmadığı için belge üretilmez
    if (own && remainingDebt > 0) {
      const states = balance.currencyResults.find((row) => row.currency === printed)?.result?.finalDebtStates ?? [];
      // Kaleme yazılmamış eski ödemeyi kimin yaptığı bilinmez; başkasından istenen kalem varsa borçlunun payı ödeyene göre değişir
      const ownIds = new Set(own.map((item) => item.id));
      const payerUnknown = states.some((state) => !ownIds.has(state.claimId)) && (await hasUnallocatedPayment(deps.prisma, { tenantId, caseId: caseRecord.id }));
      const share = payerUnknown ? null : debtorShareOf(own, states, { remainingDebt, paid, converted: printed !== currency });
      if (!share) return unknown(interestUnavailable(DEBTOR_SHARE_UNKNOWN));
      const { principal: ownPrincipal, interest: ownInterest, parts, total } = share;
      const debt = {
        ...base, currency: printed, principal: ownPrincipal, interest: ownInterest, expenses: round2(total - ownPrincipal - ownInterest) + 0,
        feeParts: { costs: parts.expense + parts.fee + parts.attorneyFee, others: parts.other }, total,
      };
      return { ...debt, calculation: { ...calculation, remainingDebt, ...ownDebtRecord(debt) } };
    }
    return {
      ...base, currency: printed, principal: remainingPrincipal, interest: remainingInterest, expenses: round2(remainingDebt - remainingPrincipal - remainingInterest) + 0,
      feeParts: { costs: remaining.expense + remaining.fee + remaining.attorneyFee, others: remaining.other }, total: remainingDebt, calculation: { ...calculation, remainingDebt },
    };
  }

  /**
   * Borçlunun kalemlerinde motorun kalan borcu. Kalemlerin toplamı dosyanın kalan borcunu vermiyorsa ya da ödemenin masraf, fer'i ve kayıtlı
   * faiz kalemlerine ya da asıl alacağa dağılımı defterden doğrulanamıyorsa null.
   */
  function debtorShareOf(own: readonly any[], states: NonNullable<Parameters<typeof remainingByItem>[0]>, file: { remainingDebt: number; paid: boolean; converted: boolean }) {
    const known = new Set((caseRecord.claimItems ?? []).map((item: any) => item.id));
    if (!states.every((state) => known.has(state.claimId)) || toCents(remainingByItem(states).total) !== toCents(file.remainingDebt)) return null;
    const ids = new Set(own.map((item) => item.id));
    const share = remainingByItem(states.filter((state) => ids.has(state.claimId)));
    if (!file.paid) return share;
    if (file.converted) return null;
    const openInLedger = (item: any) => toCents(Math.max(0, Number(item.demandedAmount ?? item.amount ?? 0) - Number(item.collectedAmount ?? 0)));
    // Kayıtlı takip öncesi faizin motorda da kendi kovası vardır; karşılaştırılır. Öteki faiz kaydı hangi alacağın faizinden düştüğünü söylemez.
    const recordedDiffers = (item: any) => toCents(states.find((state) => state.claimId === item.id)?.accruedInterest ?? 0) !== openInLedger(item);
    const isRecorded = (item: any) => ['INTEREST', 'PRE_INTEREST'].includes(item.itemType);
    const othersInterest = (caseRecord.claimItems ?? []).some((item: any) => !ids.has(item.id) && isInterestClaimType(item.itemType) && Number(item.collectedAmount ?? 0) > 0 && (!isRecorded(item) || recordedDiffers(item)));
    if (othersInterest) return null;
    // Motor ödemeyi borçlunun asıl alacağı yerine başkasının kalemine saymış olabilir; toplam tutsa da borçlunun payı tutmaz
    const ledgerPrincipal = own.filter((item) => item.itemType === 'PRINCIPAL').reduce((sum, item) => sum + openInLedger(item), 0n);
    if (ledgerPrincipal !== toCents(share.principal)) return null;
    // Yalnız öteki borçludan istenen asıl alacağın ya da kayıtlı faizin yerine ortak kayıtlı faiz kapanmış görünebilir (ya da tersi); faizin toplamı tutar, borçlununki tutmaz
    const foreignDebt = (caseRecord.claimItems ?? []).some((item: any) => !ids.has(item.id) && (item.itemType === 'PRINCIPAL' || isRecorded(item)));
    if (foreignDebt && own.some((item) => isRecorded(item) && recordedDiffers(item))) return null;
    const ledgerFees = own.filter((item) => item.itemType !== 'PRINCIPAL' && !isInterestClaimType(item.itemType))
      .reduce((sum, item) => sum + openInLedger(item), 0n);
    return ledgerFees === toCents(round2(share.total - share.principal - share.interest)) ? share : null;
  }

  /** Takip öncesi işleyen faiz takip talebinde de aynı günden isteniyor olmalı; dayanaksız gün tahmin edilmez. */
  async function assertStartIsClaimed(beforeFiling: number): Promise<void> {
    if (round2(beforeFiling) <= 0 || hasRecordedInterestBeforeFiling(filingRecordsOf(caseRecord))) return;
    const { kind } = (await readFilingSelection(deps.prisma, caseRecord)).selection;
    if (kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ') throw interestUnavailable(DOCUMENT_KIND_UNKNOWN);
    assertEarlyStartConfirmed(caseRecord, claims.filingDate, kind);
  }
}

/**
 * Belgenin dayandığı hesabı saklar; belge günündeki kalan borç saklanan hesapla aynı değilse belge üretilmez.
 *
 * <remarks>Çağrıldığı yerler: DocumentService.prepareDocumentData(), DocumentTemplateService.prepareVariablesFromCase().</remarks>
 */
export async function keepAmountsCalculation(
  deps: { prisma: PrismaService; records?: CalculationRecordService },
  input: Omit<RecordCalculationInput, 'hesapGunu'>,
  { calculation, claims }: CaseDocumentAmounts,
): Promise<string | undefined> {
  if (!calculation || !(claims.claimItems.length > 0)) return undefined;
  return keepDocumentCalculation(deps.prisma, deps.records, { ...input, hesapGunu: calculation.hesapGunu, ...(calculation.belge ? { belge: calculation.belge } : {}) }, (account) =>
    calculation.remainingDebt === undefined || (account.paraBirimleri.find((row) => row.paraBirimi === calculation.currency)?.kalanBorc ?? null) === calculation.remainingDebt);
}

const DEBTOR_SHARE_UNKNOWN = 'Seçilen borçlunun sorumlu olduğu borç, dosyanın toplam borcundan ayrılamadı. Alacak kalemlerinin sorumlularını ve tahsilatların mahsubunu kontrol edin.';
const interestUnavailable = (reason: string): BadRequestException =>
  new BadRequestException({ code: INTEREST_RATE_UNAVAILABLE_CODE, reason: 'CASE_INTEREST_UNAVAILABLE', message: `Belge üretilmedi: ${reason}` });

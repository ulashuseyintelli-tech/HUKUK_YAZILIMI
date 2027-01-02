import { assertStoredPeriodsMatch, paymentOrderPeriodVariables, PERIOD_PLACEHOLDER } from '../template-engine/payment-order-notice';
import { CaseTypeLabels } from '@shared/types';
import { PREVIEW_NOTICE } from '../template-engine/approval-preview';
import { assertTextsApproved } from '../template-engine/document-text-approval';
import { officialTextNotice, type OfficialTextNotice } from '../template-engine/official-notice-texts';
import { assertCaseOutputAllowed, findIlamRecordWarning, hasPendingInterestDeclaration, readPaymentOrderPath, readPaymentOrderPledge } from '../template-engine/case-output-boundary';
import { BadRequestException, ForbiddenException, HttpException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { assertActiveClaim, assertRemainingDebt, resolveDocumentAmounts } from './document-amounts';
import { CalculationRecordService } from '../interest-engine/calculation-record/calculation-record.service';
import { keepAmountsCalculation, readCaseDocumentAmounts, type CaseDocumentAmounts } from './case-document-amounts';
import { resolveClientAddress } from '../client/client-address-resolver';
import { effectiveClientIdentityNo } from '../client/client-effective-identity';
import { protectCaseDocumentClients, type CaseDocumentIdentityAccess } from '../client/client-document-identity';
import { AuditService } from '../audit/audit.service';
import { TemplateEngineService, type PrintedNafaka } from '../template-engine/template-engine.service';
import { interestDeclarationPendingError, interestUndecidedError, itemDemandsInterest } from '../template-engine/interest-rate-gate';
import { carriesInterestDemand, isTakipTalebiTemplate, storedTemplateInterestError, withoutStoredInterestWording } from './stored-template-interest';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { filingInterestStartDays } from '../template-engine/filing-claims';
import { assertNoFxInterestBeforeFiling } from '../template-engine/filing-output-gates';
import { isForeignCurrency } from '../template-engine/fx-claim-output';

import { addressRows } from '../../common/f03-read-fields';
import { BLANK_EXECUTION_NUMBER, MISSING_LAWYER, pickDocumentDebtor, practisingCaseLawyers } from '../template-engine/document-party';
import { hasCheckPenaltyItem, needsPenaltyNote } from '../template-engine/kambiyo-text-gate';
import { printableText } from '../template-engine/structured-output';
import { isTemplateEligibleClaimItem, orderLawyersForSignature } from '../template-engine/template-case-classification';
import { debtorDocumentParty, repeatPartyBlocks, type PartyKey } from './document-parties';

export interface TemplateVariables {
  // Dosya Bilgileri
  fileNumber?: string;
  date?: string;
  caseType?: string;
  /** Ödeme emrinin yasal süreleri (gün); yalnız ödeme emri şablonunda dolar. */
  paymentDays?: string;
  objectionDays?: string;
  /** Takip yolunun hazır ihtar paragrafı; yalnız ödeme emri şablonunda dolar. */
  paymentOrderNotice?: string;
  /** Rehin yolundaki ödeme emrinde rehnedilen, maliki ve sonra gelen rehin hakkı sahibi (S45). */
  pledgeInfo?: string;
  
  // İcra Dairesi
  executionOffice?: {
    name?: string;
    uyapCode?: string;
    bankName?: string;
    branchName?: string;
    iban?: string;
    taxNumber?: string;
  };
  
  // Alacaklı
  creditor?: {
    name?: string;
    identityNo?: string;
    address?: string;
  };
  
  // Borçlu
  debtor?: {
    name?: string;
    identityNo?: string;
    address?: string;
  };
  
  // Avukat
  lawyer?: {
    name?: string;
    barNumber?: string;
  };
  
  // Tutarlar
  principal?: string;
  interest?: string;
  expenses?: string;
  total?: string;
  currency?: string;
  
  // Faiz
  interestStartDate?: string;
  interestRate?: string;
  
  // Nafaka
  nafakaPeriod?: string;
  monthlyAmount?: string;
  
  // Döviz
  dueDate?: string;
  exchangeRate?: string;
  
  // Diğer
  [key: string]: any;
}

/** Takip talebi / ödeme emri / icra emri şablonu mu? Callers: generateDocument(), prepareVariablesFromCase(), DocumentController.previewTemplate(). */
export function isCaseProceedingTemplate({ code, category }: { code: string; category: unknown }): boolean {
  return ['TAKIP_TALEBI', 'ODEME_EMRI'].includes(String(category)) || /TAKIP_TALEBI|ODEME_EMRI|ICRA_EMRI/.test(code);
}

const isEnforcementCategory = (category: unknown): boolean => ['HACIZ_MUZEKKERESI', 'SATIS_ILANI'].includes(String(category));
/** Ayrı türü olmadığı için başka türde saklanabilen borç belgeleri: 89 ihbarnamesi, alacak haczi, haciz müzekkeresi, satış talebi. */
const DEBT_DOCUMENT_NAME = / 89 [123] | (haciz|ihbarname\w*|madde) 89 | 89 ihbarname| haciz ihbarname| alaca(k|gin) hacz| haciz muzekkere| satis taleb/;
/** Aynı adı taşıyan ama borç bitince de gereken yazılar: haczin kaldırılması, geri alma, feragat, iade. */
const RELEASE_DOCUMENT_NAME = /fek|kaldir| serbest| terkin| feragat| vazgec| iade(si)? | iptal| geri al/;
/** Borç isteyen haciz, 89 ya da satış şablonu: türü, kodu ya da başlığı öyle söyleyen. */
const demandsRemainingDebt = ({ code, title, category }: StoredTemplate): boolean => {
  const folded = `${code} ${title ?? ''}`.toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').normalize('NFD').replace(/\p{M}/gu, '');
  const name = ` ${folded.replace(/[^a-z0-9]+/g, ' ').replace(/itiraz\w* (kaldir|iptal)\w*/g, '').trim()} `; // itirazın kaldırılması haczin kaldırılması değildir
  return (isEnforcementCategory(category) || DEBT_DOCUMENT_NAME.test(name)) && !RELEASE_DOCUMENT_NAME.test(name);
};

/**
 * Kayıtlı haciz ve satış şablonunun metni onay listesinde değildir; içeriği kesin belge sayılmasın diye taslak ibaresiyle verilir
 * (S5-A, S44-A). Öteki şablonda null.
 */
/// <remarks>Çağrıldığı yerler: DocumentTemplateService.generateDocument(), DocumentController.previewTemplate().</remarks>
export const storedTemplateDraftNotice = (category: unknown): string | null => (isEnforcementCategory(category) ? PREVIEW_NOTICE : null);

/** Üretilecek kayıtlı şablon. */
interface StoredTemplate {
  readonly code: string;
  readonly title?: string | null;
  readonly category: unknown;
  readonly templateContent: string;
}

const PRINTS_OFFICIAL_NOTICE = /\{\{\s*paymentOrderNotice\s*\}\}/;

/** Kayıtlı ödeme / icra emri şablonunda elle yazılmış ihtar: metni onay kaydında yoktur, onaylı sayılamaz. */
/// <remarks>Çağrıldığı yerler: DocumentTemplateService.generateDocument().</remarks>
const storedNoticeUnapprovedError = (): BadRequestException =>
  new BadRequestException({
    code: 'SABLON_IHTARI_ONAYSIZ',
    message: 'Belge üretilmedi: kayıtlı şablonun yasal ihtarı elle yazılmış; bu metin onaylı belge metinleri arasında değil. Belgeyi dosya sayfasından alın ya da ödeme emri şablonunda elle yazılmış ihtarın yerine {{paymentOrderNotice}} alanını kullanın.',
  });

/** Şablonun bastığı nafaka alanları (soru 12-A); dönemin başı ya da başlangıç günü aynı bilgidir. */
/// <remarks>Çağrıldığı yerler: DocumentTemplateService.generateDocument(), prepareVariablesFromCase().</remarks>
const printedNafaka = (content: string): PrintedNafaka | undefined => {
  const [monthly, start] = [/\{\{\s*monthlyAmount\b/, /\{\{\s*nafaka(?:Period|StartDate)\b/].map((field) => field.test(content));
  return monthly || start ? { monthly, start } : undefined;
};

const printsAmounts = (content: string): boolean => /\{\{(?:principal|interest|expenses|total)\b/.test(content);

/** Şablon faiz isteği taşıyor mu? Takip talebi ve ödeme emri (İİK m.60/2-1), faizden hiç söz etmese de istek belgesidir. */
const printsInterestDemand = (template: StoredTemplate): boolean => {
  const isRequest = isTakipTalebiTemplate(template);
  return isRequest || String(template.category) === 'ODEME_EMRI' || template.code.includes('ODEME_EMRI') || carriesInterestDemand(template.templateContent, isRequest);
};

const templateNotSuitable = (reason: string): BadRequestException =>
  new BadRequestException({
    code: 'DOCUMENT_TEMPLATE_NOT_SUITABLE',
    message: `Belge üretilmedi: ${reason} Bu eski şablon yerine dosyadan üretilen güncel takip talebi belgesini (ya da güncel ödeme emrini) kullanın.`,
  });

/**
 * Eski şablon ancak dosyayla uyuşuyorsa basılır: tutar basan şablon faiz / toplam bilinmiyorsa öteki belgeler gibi durur;
 * sabit "TL" gerçek para birimine uymuyorsa belge üretilmez. Sabit faiz cümlesinin kuralı: `stored-template-interest.ts`.
 */
function assertAmountsFit(content: string, amounts: CaseDocumentAmounts): void {
  if (!printsAmounts(content)) return;
  if (amounts.stop) throw amounts.stop.error;
  const { currency } = amounts;
  if (currency !== 'TRY' && /\{\{(principal|interest|expenses|total)\}\}\s*TL\b/.test(content)) {
    throw templateNotSuitable(`şablon tutarı "TL" olarak yazıyor, dosyanın para birimi ${currency}.`);
  }
}

/** Kur bilgisi basan şablon ancak bilgi kayıtlıysa basılır; varsayılan kur türü yazılmaz, yeri boş bırakılmaz (K-20). */
function assertFxValuesKnown(content: string, { fx, stop }: CaseDocumentAmounts): void {
  if (fx || !/\{\{(?:exchangeDate|exchangeRateType|exchangeRate)\b/.test(content)) return;
  throw stop?.error ?? templateNotSuitable('şablon kur bilgisi yazıyor; bu belge için dosyada kullanılabilecek kur bilgisi yok.');
}

@Injectable()
export class DocumentTemplateService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly auditService: AuditService = new AuditService(prisma),
    @Optional() private readonly caseBalance?: CaseBalanceService,
    @Optional() private readonly rateProvider?: RateProviderService,
    // Soru 23-A: takip talebi / UYAP farkı kapısı; servis yoksa takip talebi şablonu basılmaz (fail-closed)
    @Optional() private readonly templateEngine?: TemplateEngineService,
    @Optional() private readonly calculationRecords?: CalculationRecordService,
  ) {}

  // Tüm şablonları listele
  async findAll(category?: string, subCategory?: string) {
    const where: any = { isActive: true };
    if (category) where.category = category;
    if (subCategory) where.subCategory = subCategory;

    return this.prisma.documentTemplate.findMany({
      where,
      orderBy: [{ category: 'asc' }, { sortOrder: 'asc' }],
    });
  }

  // Tek şablon getir
  async findByCode(code: string) {
    const template = await this.prisma.documentTemplate.findUnique({
      where: { code },
    });

    if (!template) {
      throw new NotFoundException(`Şablon bulunamadı: ${code}`);
    }

    return template;
  }

  // Alt kategoriye göre uygun şablon bul
  async findBySubCategory(category: string, subCategory: string, currency?: string) {
    const where: any = {
      category,
      subCategory,
      isActive: true,
    };

    // Döviz için currency kontrolü
    if (currency && currency !== 'TRY') {
      where.OR = [
        { currency: null }, // Tüm dövizler için geçerli
        { currency },
      ];
    }

    return this.prisma.documentTemplate.findFirst({
      where,
      orderBy: { sortOrder: 'asc' },
    });
  }


  // Şablon içeriğini değişkenlerle doldur
  renderTemplate(templateContent: string, variables: TemplateVariables): string {
    let result = templateContent;

    // Nested değişkenleri düzleştir (executionOffice.name -> value)
    const flatVariables = this.flattenVariables(variables);

    // Koşullu ifadeleri işle: {{variable ? 'text' : 'alt'}}
    result = result.replace(
      /\{\{(\w+(?:\.\w+)?)\s*\?\s*['"]([^'"]*)['"]\s*:\s*['"]([^'"]*)['"]\}\}/g,
      (match, varName, trueVal, falseVal) => {
        const value = flatVariables[varName];
        return value ? trueVal.replace(varName, value) : falseVal;
      }
    );

    // Koşullu ifadeleri işle: {{variable ? 'text' + variable : ''}}
    result = result.replace(
      /\{\{(\w+(?:\.\w+)?)\s*\?\s*['"]([^'"]*)['"]\s*\+\s*(\w+(?:\.\w+)?)\s*:\s*['"]([^'"]*)['"]\}\}/g,
      (match, condVar, prefix, valueVar, falseVal) => {
        const condValue = flatVariables[condVar];
        const value = flatVariables[valueVar];
        return condValue ? `${prefix}${value || ''}` : falseVal;
      }
    );

    // Basit değişkenleri değiştir: {{variable}}
    result = result.replace(/\{\{(\w+(?:\.\w+)?)\}\}/g, (match, varName) => {
      return flatVariables[varName] || '';
    });

    return printableText(result); // görünmeyen denetim karakteri belgeye geçmez
  }

  // Nested objeleri düzleştir
  private flattenVariables(obj: any, prefix = ''): Record<string, string> {
    const result: Record<string, string> = {};

    for (const key in obj) {
      const value = obj[key];
      const newKey = prefix ? `${prefix}.${key}` : key;

      if (value && typeof value === 'object' && !Array.isArray(value)) {
        Object.assign(result, this.flattenVariables(value, newKey));
      } else if (value !== null && value !== undefined) {
        result[newKey] = String(value);
      }
    }

    return result;
  }

  // Case'den değişkenleri hazırla
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentTemplateService.generateDocument() → /documents/case/:caseId/generate/:templateCode şablon verisi
  /// </remarks>
  // Y-60 (16-A): `identityAccess` yalnız alacaklı numarasını basan şablonda verilir; verilmezse numara maskeli kalır.
  // `template` verilirse tutarlar o belgenin kesim gününe göredir ve şablon dosyaya uymuyorsa durulur.
  async prepareVariablesFromCase(
    caseId: string,
    tenantId?: string,
    identityAccess?: CaseDocumentIdentityAccess,
    template?: StoredTemplate,
    actorUserId?: string,
    caseDebtorId?: string,
    /** Belgenin kalan ret kapıları; hesap kaydından ÖNCE çalışır ki üretilmeyen takip talebi son talep sayılmasın. */
    gate?: (fields: { currency: string; partyCounts: Record<PartyKey, number> }) => void,
  ): Promise<TemplateVariables> {
    // CLIENT-SEC-H2B: fail-closed (CLIENT-SEC-H1 S2 / template-engine.service.ts::getCaseData'nın
    // aynı deseni, document.service.ts::prepareDocumentData ile tutarlı). Opsiyonel-tenantId
    // fail-open fallback KALDIRILDI; tüm production çağıranlar zaten zorunlu tenantId geçiriyor.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    const where = { id: caseId, tenantId };
    const caseData = await this.prisma.case.findFirst({
      where,
      include: {
        // C2-I08 E2: adres kanonik resolver'dan — I01/I03 sözleşmesi (isCurrent + sıralama).
        client: {
          include: {
            addresses: {
              where: { isCurrent: true },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
            },
          },
        },
        // Takip belgesi dosyanın bütün alacaklılarını yazar (İİK m. 58/2-1)
        caseClients: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { client: { include: { addresses: { where: { isCurrent: true }, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] } } } },
        },
        executionOffice: true,
        debtors: {
          where: { lifecycleStatus: 'ACTIVE' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { debtor: { include: { debtorAddresses: addressRows(true) } }, selectedAddress: addressRows(true) },
        },
        lawyers: { include: { lawyer: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        formType: true,
        takipTuru: { select: { code: true } },
        dues: true,
      },
    });

    if (!caseData) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    // Soru 61-A: belge gününün borcu tahsilattan hesaplanır; izin hesaptan ÖNCE aranır ki ret, tahsilat olsun olmasın aynı kalsın
    const cutoff = !template || isCaseProceedingTemplate(template) ? 'TAKIP_GUNU' : 'BELGE_GUNU';
    if (template && cutoff === 'BELGE_GUNU' && printsAmounts(template.templateContent)) {
      await assertClientFinanceVisible(this.prisma, tenantId, actorUserId, { cases: { id: caseId } });
    }

    if (caseData.debtors.length === 0) {
      throw new BadRequestException('Operasyonel çıktı için aktif borçlu bulunmuyor');
    }
    // Takip belgesi bütün borçluları yazar; öteki şablon (haciz müzekkeresi) tek borçluya ilişkindir, ilki tahmin edilmez (D04-Y01)
    const isProceeding = !!template && isCaseProceedingTemplate(template);
    const caseDebtor = !template || isProceeding ? caseData.debtors[0] : pickDocumentDebtor(caseData.debtors, caseDebtorId);
    const lawyer = orderLawyersForSignature(practisingCaseLawyers(caseData.lawyers))[0]?.lawyer;
    const claimItems = await this.prisma.claimItem.findMany({ where: { caseId, tenantId } });
    // Üretilmeyecek belge kimlik erişim izi bırakmasın diye kapılar alacaklı numarasından ÖNCE
    if (template) await this.assertClaimsPrintable(tenantId, caseData, claimItems, template);
    if (isProceeding) await this.assertPartiesPrintable(caseId, caseData.debtors, claimItems);
    const caseRecord = { ...caseData, claimItems };
    // Takip talebi ve ödeme emri takip gününün tutarını, öteki belgeler belge gününün tutarını basar (bkz. InterestCutoff)
    const amounts = await readCaseDocumentAmounts(
      { prisma: this.prisma, rates: this.rateProvider, caseBalance: this.caseBalance },
      tenantId,
      caseRecord,
      cutoff,
      actorUserId,
      template && !isProceeding ? caseDebtor.debtorId : undefined,
    );
    if (template) {
      assertAmountsFit(template.templateContent, amounts);
      assertFxValuesKnown(template.templateContent, amounts);
      if (printsAmounts(template.templateContent) && demandsRemainingDebt(template)) assertRemainingDebt(amounts);
    }
    // Yalnız başlangıç günü basan şablonda okunur: belge türü belirsiz dosya öteki şablonları durdurmaz
    const startDays = !template || template.templateContent.includes('interestStartDate')
      ? await filingInterestStartDays(this.prisma, tenantId, caseRecord, amounts.claims)
      : [];
    if (template && startDays.length > 1) {
      throw templateNotSuitable('şablon tek faiz başlangıç günü yazıyor, dosyada kalemlerin faizi farklı günlerde başlıyor.');
    }
    // Takip kuruyla Türk Lirasına çevrilen alacakta takipten önceki süre döviz faizidir; tek gün yazan şablon onu da TL faizi gibi gösterir
    if (template && caseRecord.fxClaimForm === 'TAKIP_TARIHI_KURU' && isForeignCurrency(amounts.claims.totals.currency)) {
      assertNoFxInterestBeforeFiling({ fxInterestBeforeFiling: startDays.find((day) => day < amounts.claims.filingDate) });
    }
    const linked = (caseData.caseClients ?? []).flatMap(({ client }) => (client ? [client] : []));
    const creditorRows = linked.length > 0 ? linked : caseData.client ? [caseData.client] : [];
    const printedDebtors = isProceeding ? caseData.debtors : [caseDebtor];
    const partyCounts = { creditor: creditorRows.length, debtor: printedDebtors.length };
    gate?.({ currency: amounts.currency, partyCounts });
    const nafaka = template && isTakipTalebiTemplate(template) ? printedNafaka(template.templateContent) : undefined;
    if (template && (printsAmounts(template.templateContent) || nafaka)) {
      const actor = actorUserId ?? identityAccess?.actorUserId ?? undefined;
      // Soru 12-A: kayıtlı şablonla üretilen takip talebi de sonraki emrin karşılaştırıldığı son taleptir
      const talep = isTakipTalebiTemplate(template) ? await this.templateEngine?.readFilingRequest(caseId, tenantId, actor, nafaka) : undefined;
      await keepAmountsCalculation({ prisma: this.prisma, records: this.calculationRecords }, { tenantId, caseId, amac: `SABLON:${template.code}`, actorUserId: actor, ...(talep ? { talep: { istek: talep } } : {}) }, amounts);
    }
    const interestStart = startDays.length === 1 ? startDays[0] : undefined;
    const { clients: creditorClients, notice: identityNotice } = await protectCaseDocumentClients(
      this.prisma, this.auditService, tenantId, caseId, creditorRows,
      (client) => [effectiveClientIdentityNo(client)], identityAccess,
    );

    const creditors = creditorRows.map((client, index) => ({
      name: client.name || client.displayName || undefined,
      identityNo: effectiveClientIdentityNo(creditorClients[index]) || undefined, // K-EK-20: etkin tür
      // C2-I08 E2: doğrudan flat okuma kaldırıldı — kanonik resolveClientAddress.
      address: resolveClientAddress(client).line || undefined,
    }));
    const debtors = printedDebtors.map(debtorDocumentParty);
    const names = (parties: ReadonlyArray<{ name?: string }>) => parties.map(({ name }) => name).filter(Boolean).join(', ') || undefined;

    return {
      ...(identityNotice ? { identityNotice } : {}),
      fileNumber: caseData.executionFileNumber || BLANK_EXECUTION_NUMBER, // büro numarası icra dosya numarası diye yazılmaz
      date: new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' }),
      caseType: CaseTypeLabels[caseData.type],

      executionOffice: caseData.executionOffice ? {
        name: caseData.executionOffice.name,
        uyapCode: caseData.executionOffice.uyapCode || undefined,
        bankName: caseData.executionOffice.bankName || undefined,
        branchName: caseData.executionOffice.branchName || undefined,
        iban: caseData.executionOffice.iban || undefined,
        taxNumber: caseData.executionOffice.taxNumber || undefined,
      } : undefined,

      // Tek satırda bütün adlar; taraf bölümü yinelenen şablonda numaralı alanlar (bkz. repeatPartyBlocks)
      creditor: creditors.length > 0 ? { ...creditors[0], name: names(creditors) } : undefined,
      debtor: { ...debtors[0], name: names(debtors) },
      ...Object.fromEntries([...creditors.map((party, index) => [`creditor${index + 1}`, party]), ...debtors.map((party, index) => [`debtor${index + 1}`, party])]),
      partyCounts,

      lawyer: lawyer ? {
        name: `${lawyer.name} ${lawyer.surname}`,
        barNumber: lawyer.barNumber || undefined,
      } : { name: MISSING_LAWYER.name },

      principal: this.formatCurrency(amounts.principal),
      interest: amounts.interest === null ? undefined : this.formatCurrency(amounts.interest),
      expenses: this.formatCurrency(amounts.expenses),
      total: amounts.total === null ? undefined : this.formatCurrency(amounts.total),
      currency: amounts.currency,

      // Faiz bilgileri
      interestStartDate: interestStart ? interestStart.split('-').reverse().join('.') : undefined,

      // Nafaka bilgileri
      monthlyAmount: (caseData as any).monthlyNafakaAmount 
        ? this.formatCurrency(Number((caseData as any).monthlyNafakaAmount))
        : undefined,
      nafakaPeriod: (caseData as any).nafakaStartDate
        ? this.calculateNafakaPeriod((caseData as any).nafakaStartDate)
        : undefined,
      nafakaStartDate: (caseData as any).nafakaStartDate
        ? new Date((caseData as any).nafakaStartDate).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' })
        : undefined,

      // Döviz bilgileri
      exchangeDate: amounts.fx?.rateDay.split('-').reverse().join('.'),
      exchangeRateType: amounts.fx?.rateTypeName,
      exchangeRate: amounts.fx?.rate.toLocaleString('tr-TR', { minimumFractionDigits: 4, maximumFractionDigits: 6 }),

      // Alt kategori
      subCategory: (caseData as any).subCategory || 'GENEL',
    };
  }

  /** Eski takip şablonunun yazamadığı taraf bilgisi: mirasçılar ve çek tazminatının yalnız kimden istendiği. */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentTemplateService.prepareVariablesFromCase() (yalnız takip belgesi üretilirken)
  /// </remarks>
  private async assertPartiesPrintable(caseId: string, debtors: ReadonlyArray<any>, claimItems: ReadonlyArray<any>): Promise<void> {
    if (debtors.some(({ debtor }) => debtor?.type === 'ESTATE')) {
      throw templateNotSuitable('takip terekeye karşı; bu şablon mirasçıların adını ve adresini yazamıyor.');
    }
    const items = claimItems.filter(isTemplateEligibleClaimItem).map(({ itemType }) => ({ type: String(itemType) }));
    if (!hasCheckPenaltyItem(items)) return;
    const instruments = await this.prisma.caseInstrument.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    if (needsPenaltyNote(items, debtors, instruments.filter(({ instrumentType }) => (instrumentType || 'CEK') === 'CEK'))) {
      throw templateNotSuitable('çek tazminatı yalnız keşideci ile onun avalistinden istenebilir; bu şablon borçlular arasındaki ayrımı yazamıyor.');
    }
  }

  /** Şablonun basacağı alacağın ve faiz isteğinin kapısı; kimlik erişim izninden ÖNCE çalışır. */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentTemplateService.prepareVariablesFromCase() (yalnız belge üretilirken)
  /// </remarks>
  private async assertClaimsPrintable(
    tenantId: string,
    caseData: Parameters<typeof resolveDocumentAmounts>[0],
    claimItems: Parameters<typeof resolveDocumentAmounts>[1],
    template: StoredTemplate,
  ): Promise<void> {
    const withAmounts = printsAmounts(template.templateContent);
    const withInterestDemand = printsInterestDemand(template);
    const isProceeding = isCaseProceedingTemplate(template);
    if (!withAmounts && !withInterestDemand && !isProceeding) return;
    const resolved = resolveDocumentAmounts(caseData, claimItems);
    if (withAmounts || isProceeding) assertActiveClaim(resolved);
    // Soru 55-A: şablon faizi dosyadan yazamaz; faiz isteği ne sabit sözle yanlış yazılır ne sessizce düşer
    if (withInterestDemand && resolved.interestDemanded) throw storedTemplateInterestError(true);
    if (withAmounts || withInterestDemand) {
      const eligible = new Set(resolved.eligibleClaimItemIds);
      const withoutDemand = claimItems.filter((item) => eligible.has(item.id) && !itemDemandsInterest({ ...item, type: item.itemType })).map((item) => item.id);
      if (await hasPendingInterestDeclaration(this.prisma, tenantId, withoutDemand)) throw interestDeclarationPendingError();
    }
    if (withInterestDemand && resolved.undecidedInterest.length > 0) throw interestUndecidedError(resolved.undecidedInterest);
  }

  // Nafaka dönemini hesapla
  private calculateNafakaPeriod(startDate: Date): string {
    const start = new Date(startDate);
    const now = new Date();
    const months: string[] = [];
    
    const current = new Date(start);
    while (current <= now) {
      months.push(current.toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul', month: 'long', year: 'numeric' }));
      current.setMonth(current.getMonth() + 1);
    }
    
    if (months.length === 0) return '';
    if (months.length === 1) return months[0];
    return `${months[0]} - ${months[months.length - 1]} (${months.length} ay)`;
  }

  private formatCurrency(amount: number): string {
    return new Intl.NumberFormat('tr-TR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  }

  /** Takip belgesi şablonunda takip yolu uyarısı (öteki şablonda null). */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.generateFromTemplate()
  /// </remarks>
  async findPathWarning(caseId: string, tenantId: string, template: { code: string; category: unknown }): Promise<string | null> {
    return isCaseProceedingTemplate(template) ? findIlamRecordWarning(this.prisma, caseId, tenantId) : null;
  }

  /** Hazır ihtar paragrafını basan ödeme emri şablonunda metnin sürümü ve onay durumu (öteki şablonda null). */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.generateFromTemplate()
  /// </remarks>
  async findOfficialTextNotice(caseId: string, tenantId: string, template: { templateContent: string }): Promise<OfficialTextNotice | null> {
    if (!PRINTS_OFFICIAL_NOTICE.test(template.templateContent)) return null;
    const path = await readPaymentOrderPath(this.prisma, caseId, tenantId);
    return path && officialTextNotice(`ODEME_EMRI_${path}`, true); // belge üretildi: onay generateDocument() içinde arandı
  }

  // Belge üret
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.generateFromTemplate() → GET /documents/case/:caseId/generate/:templateCode (şablondan belge üretimi)
  /// </remarks>
  async generateDocument(caseId: string, templateCode: string, tenantId?: string, actorUserId?: string, caseDebtorId?: string): Promise<string> {
    const stored = await this.findByCode(templateCode);
    const template: StoredTemplate = { code: templateCode, title: stored.title, category: stored.category, templateContent: stored.templateContent };
    // YR-1: takip talebi / ödeme emri / icra emri şablonları ilam bölümü taşımaz; öteki şablonlar etkilenmez
    const isProceeding = isCaseProceedingTemplate(template);
    let outputStop: { code: string; message: string } | null = null;
    let orderStop: HttpException | null = null;
    let periods: Pick<TemplateVariables, 'paymentDays' | 'objectionDays' | 'paymentOrderNotice' | 'pledgeInfo'> | undefined;
    let officialText: Parameters<typeof assertTextsApproved>[2] = [];
    if (isProceeding) {
      await assertCaseOutputAllowed(this.prisma, caseId, tenantId);
      if (String(template.category) === 'ODEME_EMRI' || template.code.includes('ODEME_EMRI')) {
        const path = await readPaymentOrderPath(this.prisma, caseId, tenantId);
        if (path) {
          assertStoredPeriodsMatch(template.templateContent, path);
          periods = paymentOrderPeriodVariables(path);
          officialText = [`ODEME_EMRI_${path}`];
          const pledge = await readPaymentOrderPledge(this.prisma, caseId, tenantId);
          if (pledge) {
            if (!/\{\{\s*pledgeInfo\s*\}\}/.test(template.templateContent)) {
              throw new BadRequestException({ code: 'SABLONDA_REHIN_BILGISI_YOK', message: 'Kayıtlı ödeme emri şablonunda rehnedileni ve malikini yazacak {{pledgeInfo}} alanı yok; rehin ve ipotek takibinde bu bilgi olmadan belge üretilmez. Ödeme emrini dosya sayfasından alın ya da şablona bu alanı ekleyin.' });
            }
            periods = { ...periods, pledgeInfo: `\nREHİN BİLGİSİ:\n${pledge.lines.join('\n')}\n` };
          }
        }
      }
      // Soru 23-A ve 12-A: kayıtlı takip talebi, ödeme emri ve icra emri şablonu da dosyanın takip belgeleriyle birlikte durur
      if (tenantId) {
        if (!this.templateEngine) throw new BadRequestException('Takip talebi ve UYAP dosyasıyla karşılaştırma yapılamadı; belge oluşturulmadı.');
        outputStop = await this.templateEngine.readTakipOutputStop(caseId, tenantId, actorUserId);
        if (!isTakipTalebiTemplate(template)) orderStop = await this.templateEngine.readOrderOutputStop(caseId, tenantId, /ICRA_EMRI/.test(template.code) ? 'icra-emri' : 'odeme-emri', actorUserId, printedNafaka(template.templateContent));
      }
    }
    if (!periods && PERIOD_PLACEHOLDER.test(template.templateContent)) throw templateNotSuitable('ödeme ve itiraz süresi alanları yalnız ödeme emri şablonunda kullanılabilir.');
    if (isProceeding && !isTakipTalebiTemplate(template)) {
      if (!PRINTS_OFFICIAL_NOTICE.test(template.templateContent)) throw storedNoticeUnapprovedError();
      await assertTextsApproved(this.prisma, tenantId, officialText);
    }
    const printsIdentity = template.templateContent.includes('creditor.identityNo');
    let content: string | undefined;
    const gate: Parameters<typeof this.prepareVariablesFromCase>[6] = ({ currency, partyCounts }) => {
      if (outputStop) throw new BadRequestException(outputStop);
      // Buraya yalnız faiz istenmeyen dosya gelir: şablondaki sabit faiz sözü çıkar (soru 55-A)
      const storedContent = printsInterestDemand(template) ? withoutStoredInterestWording(template.templateContent) : template.templateContent;
      if (carriesInterestDemand(storedContent, isTakipTalebiTemplate(template))) throw storedTemplateInterestError(false);
      if (orderStop) throw orderStop; // şablonun kendi eksiği, emrin engelinden önce söylenir
      // Alacak tutarı dışındaki sabit "TL" (ör. nafaka) da yalnız TL dosyada doğrudur; alacak tutarında belge yukarıda durdu
      const templateContent = currency === 'TRY' ? storedContent : storedContent.replace(/(\{\{\w+\}\}) TL\b/g, '$1 {{currency}}');
      const withCreditors = repeatPartyBlocks(templateContent, 'creditor', partyCounts.creditor);
      const withParties = withCreditors && repeatPartyBlocks(withCreditors, 'debtor', partyCounts.debtor);
      if (!withParties) throw templateNotSuitable('dosyada birden çok taraf var; şablon kimlik ya da adresi taraf adının altında yazmadığı için hepsini yazamıyor.');
      content = withParties;
    };
    const variables: TemplateVariables = {
      ...(await this.prepareVariablesFromCase(
        caseId, tenantId, printsIdentity ? { actorUserId, document: templateCode, format: 'TEXT' } : undefined, template, actorUserId, caseDebtorId, gate,
      )),
      ...periods,
    };
    return [storedTemplateDraftNotice(template.category), variables.identityNotice, this.renderTemplate(content!, variables)].filter(Boolean).join('\n\n');
  }
}

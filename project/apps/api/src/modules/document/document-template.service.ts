import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { readCaseDocumentAmounts, type CaseDocumentAmounts, type InterestCutoff } from './case-document-amounts';
import { resolveClientAddress } from '../client/client-address-resolver';
import { effectiveClientIdentityNo } from '../client/client-effective-identity';
import { protectCaseDocumentClients, type CaseDocumentIdentityAccess } from '../client/client-document-identity';
import { AuditService } from '../audit/audit.service';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { readFilingInterestStart, type FilingInterestStart } from '../template-engine/filing-claims';
import { templateTotalsBucket } from '../template-engine/template-case-classification';

export interface TemplateVariables {
  // Dosya Bilgileri
  fileNumber?: string;
  date?: string;
  caseType?: string;
  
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

/** Takip talebi ve ödeme emri takip gününün tutarını, öteki belgeler belge gününün tutarını basar (bkz. InterestCutoff). */
const cutoffOfCategory = (category: string): InterestCutoff =>
  category === 'TAKIP_TALEBI' || category === 'ODEME_EMRI' ? 'TAKIP_GUNU' : 'BELGE_GUNU';

/** Kayıtlı şablon metninde sabit yazılı faiz cümlesi. */
const printsLegalInterestSentence = (content: string): boolean => content.toLocaleLowerCase('tr-TR').includes('değişen oranlarda yasal faiz');

const templateNotSuitable = (reason: string): BadRequestException =>
  new BadRequestException({
    code: 'DOCUMENT_TEMPLATE_NOT_SUITABLE',
    message: `Belge üretilmedi: ${reason} Bu eski şablon yerine dosyadan üretilen güncel takip talebi belgesini (ya da güncel ödeme emrini) kullanın.`,
  });

/**
 * Asıl alacak kalemlerinin ortak faiz başlangıcı (YYYY-AA-GG), UYAP çıktılarıyla aynı kuraldan; kalemde yazılı değilse
 * dosyanınki okunur. Kalemlerin günü farklıysa `null`.
 */
function interestStartOf(startOf: FilingInterestStart, caseStart: Date | null, { claimItems, filingDate }: CaseDocumentAmounts['claims']): string | null {
  const dateOf = (iso?: string) => (iso ? new Date(iso) : null);
  const principal = claimItems.filter((i) => templateTotalsBucket(i.type) === 'principal');
  const starts = new Set(principal.map((i) => startOf({ interestStartDate: dateOf(i.interestStartDate) ?? caseStart, dueDate: dateOf(i.dueDate) }) ?? filingDate));
  return starts.size > 1 ? null : [...starts][0] ?? filingDate;
}

/**
 * Eski şablon ancak dosyayla uyuşuyorsa basılır: tutar basan şablon faiz / toplam bilinmiyorsa öteki belgeler gibi durur;
 * sabit "TL" ve sabit yasal faiz cümlesi gerçek para birimine ve faize uymuyorsa belge üretilmez.
 */
function assertTemplateFits(content: string, amounts: CaseDocumentAmounts, interestStart: string | null | undefined): void {
  const legalSentence = printsLegalInterestSentence(content);
  if (amounts.stop && (legalSentence || /\{\{(principal|interest|expenses|total)\b/.test(content))) throw amounts.stop.error;
  const { currency } = amounts.claims.totals;
  if (currency !== 'TRY' && /\{\{(principal|interest|expenses|total)\}\}\s*TL\b/.test(content)) {
    throw templateNotSuitable(`şablon tutarı "TL" olarak yazıyor, dosyanın para birimi ${currency}.`);
  }
  if (!legalSentence) return;
  const info = amounts.interestInfo;
  // Cümle faizi "asıl alacak" tutarına ister; asıl alacağı olmayan dosyada (ör. ilam vekâlet ücreti) yazılamaz
  if (amounts.principal <= 0 || info?.accrual !== 'ACCRUES' || info.type !== 'YASAL' || !info.variableRate) {
    throw templateNotSuitable('şablondaki "değişen oranlarda yasal faiz" cümlesi dosyanın faizine uymuyor.');
  }
  if (interestStart === null) throw templateNotSuitable('şablon tek faiz başlangıç günü yazıyor, dosyada kalemlerin faizi farklı günlerde başlıyor.');
}

@Injectable()
export class DocumentTemplateService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly auditService: AuditService = new AuditService(prisma),
    @Optional() private readonly caseBalance?: CaseBalanceService,
    @Optional() private readonly rateProvider?: RateProviderService,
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

    return result;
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
    template?: { category: string; templateContent: string },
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
        executionOffice: true,
        debtors: {
          where: { lifecycleStatus: 'ACTIVE' },
          include: { debtor: true },
        },
        lawyers: { include: { lawyer: true } },
        formType: true,
        takipTuru: { select: { code: true } },
        dues: true,
      },
    });

    if (!caseData) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    const debtor = caseData.debtors[0]?.debtor;
    if (!debtor) {
      throw new BadRequestException('Operasyonel çıktı için aktif borçlu bulunmuyor');
    }
    const lawyer = caseData.lawyers[0]?.lawyer;
    const caseRecord = { ...caseData, claimItems: await this.prisma.claimItem.findMany({ where: { caseId, tenantId } }) };
    const amounts = await readCaseDocumentAmounts(
      { prisma: this.prisma, rates: this.rateProvider, caseBalance: this.caseBalance },
      tenantId,
      caseRecord,
      template ? cutoffOfCategory(template.category) : 'TAKIP_GUNU',
    );
    // Belge türü belirsiz kambiyo dosyası yalnız başlangıç günü basan şablonda durur
    const interestStart = !template || template.templateContent.includes('interestStartDate')
      ? interestStartOf(await readFilingInterestStart(this.prisma, caseRecord), caseData.interestStartDate, amounts.claims)
      : undefined;
    // Üretilmeyecek belge kimlik erişim izi bırakmasın diye alacaklı numarasından ÖNCE
    if (template) assertTemplateFits(template.templateContent, amounts, interestStart);
    const { clients: [creditorClient], notice: identityNotice } = await protectCaseDocumentClients(
      this.prisma, this.auditService, tenantId, caseId, caseData.client ? [caseData.client] : [],
      (client) => [effectiveClientIdentityNo(client)], identityAccess,
    );

    return {
      ...(identityNotice ? { identityNotice } : {}),
      fileNumber: caseData.fileNumber,
      date: new Date().toLocaleDateString('tr-TR'),
      caseType: caseData.type,

      executionOffice: caseData.executionOffice ? {
        name: caseData.executionOffice.name,
        uyapCode: caseData.executionOffice.uyapCode || undefined,
        bankName: caseData.executionOffice.bankName || undefined,
        branchName: caseData.executionOffice.branchName || undefined,
        iban: caseData.executionOffice.iban || undefined,
        taxNumber: caseData.executionOffice.taxNumber || undefined,
      } : undefined,

      creditor: caseData.client ? {
        name: caseData.client.name || undefined,
        identityNo: effectiveClientIdentityNo(creditorClient) || undefined, // K-EK-20: etkin tür
        // C2-I08 E2: doğrudan flat okuma kaldırıldı — kanonik resolveClientAddress.
        address: resolveClientAddress({
          address: caseData.client.address,
          city: caseData.client.city,
          district: caseData.client.district,
          region: caseData.client.region,
          postalCode: caseData.client.postalCode,
          addresses: (caseData.client as any).addresses,
        }).line || undefined,
      } : undefined,

      debtor: debtor ? {
        name: debtor.name,
        identityNo: debtor.identityNo || undefined,
        address: (debtor.addresses as any)?.primary || undefined,
      } : undefined,

      lawyer: lawyer ? {
        name: `${lawyer.name} ${lawyer.surname}`,
        barNumber: lawyer.barNumber || undefined,
      } : undefined,

      principal: this.formatCurrency(amounts.principal),
      interest: amounts.interest === null ? undefined : this.formatCurrency(amounts.interest),
      expenses: this.formatCurrency(amounts.expenses),
      total: amounts.total === null ? undefined : this.formatCurrency(amounts.total),
      currency: (caseData as any).currency || 'TRY',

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
        ? new Date((caseData as any).nafakaStartDate).toLocaleDateString('tr-TR')
        : undefined,

      // Döviz bilgileri
      exchangeDate: (caseData as any).exchangeDate
        ? new Date((caseData as any).exchangeDate).toLocaleDateString('tr-TR')
        : undefined,
      exchangeRateType: (caseData as any).exchangeRateType || 'ODEME_TARIHI',

      // Alt kategori
      subCategory: (caseData as any).subCategory || 'GENEL',
    };
  }

  // Nafaka dönemini hesapla
  private calculateNafakaPeriod(startDate: Date): string {
    const start = new Date(startDate);
    const now = new Date();
    const months: string[] = [];
    
    const current = new Date(start);
    while (current <= now) {
      months.push(current.toLocaleDateString('tr-TR', { month: 'long', year: 'numeric' }));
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

  // Belge üret
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.generateFromTemplate() → GET /documents/case/:caseId/generate/:templateCode (şablondan belge üretimi)
  /// </remarks>
  async generateDocument(caseId: string, templateCode: string, tenantId?: string, actorUserId?: string): Promise<string> {
    const template = await this.findByCode(templateCode);
    const printsIdentity = template.templateContent.includes('creditor.identityNo');
    const variables = await this.prepareVariablesFromCase(
      caseId, tenantId, printsIdentity ? { actorUserId, document: templateCode, format: 'TEXT' } : undefined, template,
    );
    const content = this.renderTemplate(template.templateContent, variables);
    return variables.identityNotice ? `${variables.identityNotice}\n\n${content}` : content;
  }
}

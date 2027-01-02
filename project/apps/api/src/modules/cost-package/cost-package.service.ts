import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '@/modules/audit/audit.service';
import { ExpenseCalculatorService } from '@/modules/expense-request/expense-calculator.service';
import { loadCasePrincipal, type CasePrincipal } from '@/modules/expense-request/case-principal';
import { feeCaseTypeOfCase } from '@/modules/fee-engine/fee-case-type';
import { Decimal } from '@prisma/client/runtime/library';
import {
  CostPackageIncompleteSuggestion,
  incompleteSuggestionConflictBody,
  loadIncompleteSuggestion,
} from './cost-package-basis';
import { assertCostPackageInput } from './cost-package-input';
import { applicablePackageItems, isOfficialRateItem, isOfficialTariffItem, officialItemAmount, packageNotices, withoutStoredOfficialAmounts, type CostPackageNotice } from './cost-package-official-items';

export interface ComputedExpenseItem {
  itemCode: string;
  label: string;
  suggestedAmount: number;
  finalAmount: number;
  isEditable: boolean;
  calcParams?: Record<string, any>;
  sortOrder: number;
}

export interface ComputeExpenseParams {
  caseId: string;
  packageCode: string;
  debtorCount?: number;
  tebligatCount?: number;
  principalAmount?: number;
  /**
   * Çağıran, hesaplanamayan kalem içeren (EKSİK) öneriyi işleyebildiğini beyan eder. Beyan yoksa eksik öneri dönmez:
   * gerekçesiyle reddedilir (409) — eksik toplam, haberi olmayan çağırana paket toplamı gibi verilmez.
   */
  acceptIncomplete?: boolean;
}

@Injectable()
export class CostPackageService {
  constructor(
    private prisma: PrismaService,
    private readonly expenseCalculator: ExpenseCalculatorService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Tüm aktif masraf paketlerini listele. Resmî kalemin kayıtlı eski tutarı verilmez (cost-package-official-items.ts).
   *
   * <remarks>Çağrıldığı yerler: CostPackageController.findAll() → GET /cost-packages</remarks>
   */
  async findAll(tenantId?: string) {
    const packages = await this.prisma.costPackage.findMany({
      where: {
        isActive: true,
        OR: [
          { tenantId: null }, // Sistem paketleri
          { tenantId },       // Tenant'a özel paketler
        ],
      },
      include: {
        items: {
          orderBy: { sortOrder: 'asc' },
        },
      },
      orderBy: { sortOrder: 'asc' },
    });
    return packages.map(withoutStoredOfficialAmounts);
  }

  /**
   * Tek bir paketi getir. Resmî kalemin kayıtlı eski tutarı verilmez.
   *
   * <remarks>Çağrıldığı yerler: CostPackageController.findByCode() → GET /cost-packages/:code; computeExpenseRequest()</remarks>
   */
  async findByCode(code: string, tenantId?: string) {
    const pkg = await this.prisma.costPackage.findFirst({
      where: {
        code,
        isActive: true,
        OR: [
          { tenantId: null },
          { tenantId },
        ],
      },
      include: {
        items: {
          orderBy: { sortOrder: 'asc' },
        },
      },
    });

    if (!pkg) {
      throw new NotFoundException(`Masraf paketi bulunamadı: ${code}`);
    }

    return withoutStoredOfficialAmounts(pkg);
  }

  /**
   * Masraf talebini hesapla (computeExpenseRequest)
   * Case parametrelerine göre kalemleri hesaplar. SALT HESAP: kayıt yazmaz.
   *
   * Resmî harç, pul ve tebligat kalemleri işlem gününün onaylı yıl tarifesindendir; paketteki kayıtlı tutar yalnız büro tahmini
   * kalemde kullanılır. Tarife yoksa tutar üretilmez, öneri eksiktir (COST_PACKAGE_TARIFF_MISSING).
   *
   * Matraha bağlı (oranlı) kalemin önerisi yalnız matrah TL iken hesaplanır (bkz. cost-package-basis.ts). Dövizli / karma
   * dosyada bu kalemler için tutar ÜRETİLMEZ (0 da yazılmaz): `items` ve `totalSuggested` yalnız hesaplanabilen kalemleri
   * taşır, eksik kalan `incompleteSuggestion` ile bildirilir. Bu alan yalnız eksik öneride vardır; TL dosyada yanıt aynen.
   * Dosyada asıl alacak kayıtlı değilse oranlı kalem yine hesaplanmaz (COST_PACKAGE_PRINCIPAL_MISSING). `notices`: yıl
   * tarifesinden gelmeyen tutar ve satış paketinde olmayan satış harcı gibi, kullanıcıya söylenecek sınırlar.
   *
   * Cagrildigi yerler:
   * - CostPackageController.computeExpenseRequest() -> POST /cost-packages/compute (masraf talebi penceresi, paket modu)
   * - StageTriggerService.handleUyapPrepare() -> POST /cases/:caseId/uyap/prepare, .../stage-trigger, .../operations
   *   (bakiye ↔ paket toplamı; eksik öneriyi kabul ettiğini beyan ETMEZ → dövizli / karma dosyada ya da tarife yokken 409)
   */
  async computeExpenseRequest(tenantId: string, params: ComputeExpenseParams): Promise<{
    packageCode: string;
    packageName: string;
    items: ComputedExpenseItem[];
    totalSuggested: number;
    messageTemplateCode: string | null;
    incompleteSuggestion?: CostPackageIncompleteSuggestion;
    notices?: CostPackageNotice[];
  }> {
    const { caseId, packageCode, debtorCount, tebligatCount, principalAmount } = params;

    // Case bilgilerini al — büro (tenant) sınırı: dosya çağıranın bürosunda aranır; başka büronun dosyası, var olmayan
    // dosyayla AYNI "bulunamadı" yanıtını alır (anapara / borçlu sayısı / büroya özel paket sızmaz). `tenantId` yalnız
    // doğrulanmış oturumdan gelir, istek gövdesinden DEĞİL. Çağıranlar: CostPackageController.computeExpenseRequest()
    // (POST /cost-packages/compute) ve StageTriggerService.handleUyapPrepare() (POST /cases/:caseId/uyap/prepare,
    // .../stage-trigger, .../operations). Kimlik metin değilse ya da boşsa sorguya gidilmez: Prisma tanımsız süzgeci yok
    // sayar, gövdeden gelen nesne de süzgeç işleci gibi yorumlanırdı.
    const caseData =
      typeof caseId === 'string' && caseId && typeof tenantId === 'string' && tenantId
        ? await this.prisma.case.findFirst({
            where: { id: caseId, tenantId },
            include: {
              debtors: true,
              executionOffice: true,
            },
          })
        : null;

    if (!caseData) {
      throw new NotFoundException('Takip bulunamadı');
    }

    // Paketi al (çağıranın bürosu = dosyanın bürosu)
    const pkg = await this.findByCode(packageCode, tenantId);

    // Matrah açılış setiyle aynı ölçüdendir; istekte verilen tutar yalnız bu önerinin girdisidir, kayda geçmez
    const recorded = await loadCasePrincipal(this.prisma, caseData);
    const principal: CasePrincipal = typeof principalAmount === 'number' && principalAmount > 0 ? { ...recorded, state: 'RECORDED', principal: principalAmount } : recorded;

    // Hesaplama parametreleri
    const calcContext = {
      debtorCount: debtorCount ?? caseData.debtors.length,
      tebligatCount: tebligatCount ?? caseData.debtors.length, // Varsayılan: borçlu sayısı kadar
      principalAmount: principal.principal,
    };

    // Matraha bağlı (oranlı) kalemin önerisi yalnız matrah TL iken hesaplanır. Eksik öneri, onu işleyebildiğini beyan
    // etmeyen çağırana verilmez: eksik toplam paket toplamı gibi kullanılamasın diye gerekçesiyle reddedilir.
    const incompleteSuggestion = loadIncompleteSuggestion(caseData, pkg, this.expenseCalculator, principal);
    if (incompleteSuggestion && params.acceptIncomplete !== true) {
      throw new ConflictException(incompleteSuggestionConflictBody(incompleteSuggestion));
    }

    // Kalemleri hesapla
    const items: ComputedExpenseItem[] = [];
    let totalSuggested = 0;

    const notCalculable = new Set(incompleteSuggestion?.notCalculableItems.map((item) => item.itemCode));

    for (const item of applicablePackageItems(caseData, pkg.items)) {
      // Önerisi hesaplanamayan kalem: tutar üretilmez, 0 yazılmaz; eksik kalan `incompleteSuggestion` ile bildirilir
      if (notCalculable.has(item.itemCode)) {
        continue;
      }

      let suggestedAmount = Number(item.defaultAmount);
      const calcParams: Record<string, any> = {};

      if (isOfficialTariffItem(item.itemCode)) {
        suggestedAmount = officialItemAmount(this.expenseCalculator, item.itemCode, { ...calcContext, feeCaseType: feeCaseTypeOfCase(caseData) });
        calcParams.source = 'YIL_TARIFESI';
        if (isOfficialRateItem(item.itemCode)) {
          calcParams.base = 'principalAmount';
          calcParams.baseValue = calcContext.principalAmount;
        }
      } else if (item.calcRule) {
        // Büro tahmini kalemde hesaplama kuralı varsa uygula
        const rule = item.calcRule as any;
        
        if (rule.type === 'per_unit') {
          // Birim başına hesaplama (örn: tebligat gideri)
          const multiplier = calcContext[rule.multiplier as keyof typeof calcContext] || 1;
          suggestedAmount = rule.unitAmount * multiplier;
          calcParams.unitAmount = rule.unitAmount;
          calcParams.multiplier = rule.multiplier;
          calcParams.multiplierValue = multiplier;
        } else if (rule.type === 'percentage') {
          // Yüzde hesaplama (örn: peşin harç)
          const base = calcContext[rule.base as keyof typeof calcContext] || 0;
          suggestedAmount = base * rule.rate;
          if (rule.min && suggestedAmount < rule.min) {
            suggestedAmount = rule.min;
          }
          if (rule.max && suggestedAmount > rule.max) {
            suggestedAmount = rule.max;
          }
          calcParams.rate = rule.rate;
          calcParams.base = rule.base;
          calcParams.baseValue = base;
        }
      }

      // Tutarı yuvarla (2 ondalık)
      suggestedAmount = Math.round(suggestedAmount * 100) / 100;
      totalSuggested += suggestedAmount;

      items.push({
        itemCode: item.itemCode,
        label: item.label,
        suggestedAmount,
        finalAmount: suggestedAmount, // Başlangıçta aynı
        isEditable: item.isEditable,
        calcParams: Object.keys(calcParams).length > 0 ? calcParams : undefined,
        sortOrder: item.sortOrder,
      });
    }

    const notices = packageNotices(pkg.code, items);

    return {
      packageCode: pkg.code,
      packageName: pkg.name,
      items,
      totalSuggested: Math.round(totalSuggested * 100) / 100,
      messageTemplateCode: pkg.messageTemplateCode,
      ...(incompleteSuggestion ? { incompleteSuggestion } : {}),
      ...(notices.length > 0 ? { notices } : {}),
    };
  }

  /**
   * Paket oluştur (tenant'a özel). Kim, hangi paketi, hangi kalem ve tutarlarla tanımladı: denetim kaydı aynı işlemde yazılır.
   *
   * <remarks>Çağrıldığı yerler: CostPackageController.create() → POST /cost-packages</remarks>
   */
  async create(tenantId: string, data: {
    code: string;
    name: string;
    description?: string;
    caseTypes?: string[];
    items: Array<{
      itemCode: string;
      label: string;
      defaultAmount: number;
      isEditable?: boolean;
      isRequired?: boolean;
      calcRule?: any;
    }>;
  }, actorUserId: string) {
    assertCostPackageInput(data);
    return this.prisma.$transaction(async (tx) => {
      const created = await tx.costPackage.create({
        data: {
          tenantId,
          code: data.code,
          name: data.name,
          description: data.description,
          caseTypes: data.caseTypes || undefined,
          isSystem: false,
          items: {
            create: data.items.map((item, index) => ({
              itemCode: item.itemCode,
              label: item.label,
              defaultAmount: item.defaultAmount,
              isEditable: item.isEditable ?? true,
              isRequired: item.isRequired ?? true,
              calcRule: item.calcRule || undefined,
              sortOrder: index,
            })),
          },
        },
        include: {
          items: true,
        },
      });
      await this.audit.logInTransaction(tx, {
        tenantId, userId: actorUserId, action: 'COST_PACKAGE_CREATE', entityType: 'CostPackage', entityId: created.id,
        description: 'Büroya özel masraf paketi tanımlandı',
        newValues: {
          code: created.code, name: created.name, description: data.description, caseTypes: data.caseTypes,
          items: created.items.map(({ itemCode, label, defaultAmount, calcRule }) => ({ itemCode, label, defaultAmount: defaultAmount.toString(), ...(calcRule ? { calcRule } : {}) })),
        },
      });
      return created;
    });
  }

  /**
   * Paket güncelle; değişen alanların eski ve yeni değeri denetim kaydına aynı işlemde yazılır.
   *
   * <remarks>Çağrıldığı yerler: yok (HTTP ucu tanımlı değildir)</remarks>
   */
  async update(id: string, tenantId: string, data: {
    name?: string;
    description?: string;
    isActive?: boolean;
  }, actorUserId: string) {
    const pkg = await this.prisma.costPackage.findFirst({
      where: { id, tenantId, isSystem: false },
    });

    if (!pkg) {
      throw new NotFoundException('Paket bulunamadı veya sistem paketi');
    }

    const changed = (['name', 'description', 'isActive'] as const).filter((key) => data[key] !== undefined && data[key] !== pkg[key]);
    const pick = (source: typeof data | typeof pkg) => Object.fromEntries(changed.map((key) => [key, source[key]]));
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.costPackage.update({ where: { id }, data });
      if (changed.length) {
        await this.audit.logInTransaction(tx, {
          tenantId, userId: actorUserId, action: 'COST_PACKAGE_UPDATE', entityType: 'CostPackage', entityId: id,
          description: 'Büroya özel masraf paketi güncellendi', oldValues: pick(pkg), newValues: pick(data),
        });
      }
      return updated;
    });
  }
}

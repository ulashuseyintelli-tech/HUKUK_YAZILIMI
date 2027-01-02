import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Currency, PrecautionaryCostType, Prisma, type PrecautionaryCost } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { lockCaseOrderForChange, writeCaseInOrder } from '@/common/case-task-order';
import { assertCaseRecordRemovable } from '../case/case-permanent-delete';
import { lockClaimItemCaseBeforeWrite } from '../claim-item/claim-item-lifecycle-contract';
import { ClaimItemWriterRouterService } from '../claim-item/claim-item-writer-router.service';
import { dayInput, requiredDayInput } from '../../common/calendar-day.validator';
import { fitsMoneyColumn } from '../../common/money-column';

export interface CreatePrecautionaryOrderDto {
  caseId: string;
  orderType?: string;
  courtName: string;
  courtCity?: string;
  decisionDate: string;
  decisionNo?: string;
  scopeNote?: string;
  coveredDebtorIds?: string[];
  securedAmount: number;
  currency?: string;
  requiresSecurityDeposit?: boolean;
  securityDepositAmount?: number;
  securityDepositType?: 'NAKIT' | 'TEMINAT_MEKTUBU' | 'GAYRIMENKUL' | 'KEFALET' | 'DIGER';
  securityDepositNote?: string;
  notes?: string;
}

export interface CreatePrecautionaryCostDto {
  precautionaryOrderId: string;
  costType: 'HARC' | 'POSTA' | 'VEKALET' | 'TEMINAT' | 'YEDIEMIN' | 'BILIRKISI' | 'MUHAFAZA' | 'DIGER';
  amount: number;
  currency?: string;
  description?: string;
  label?: string;
  isClaimedInEnforcement?: boolean;
}

const CLAIMED_COST_TYPE_TO_CLAIM_ITEM_TYPE = {
  HARC: 'FEE',
  POSTA: 'EXPENSE',
  VEKALET: 'ATTORNEY_FEE',
  TEMINAT: 'EXPENSE',
  YEDIEMIN: 'EXPENSE',
  BILIRKISI: 'EXPENSE',
  MUHAFAZA: 'EXPENSE',
} as const;

type SupportedClaimedCostType = keyof typeof CLAIMED_COST_TYPE_TO_CLAIM_ITEM_TYPE;

@Injectable()
export class PrecautionaryOrderService {
  private readonly logger = new Logger(PrecautionaryOrderService.name);

  constructor(
    private prisma: PrismaService,
    @Optional() private claimItemWriterRouter?: ClaimItemWriterRouterService,
  ) {}

  private requireClaimItemWriterRouter(): ClaimItemWriterRouterService {
    if (!this.claimItemWriterRouter) {
      throw new ConflictException('ClaimItem writer router kullanıma hazır değil');
    }
    return this.claimItemWriterRouter;
  }

  /**
   * İhtiyati haciz kararı oluştur
   */
  async create(tenantId: string, dto: CreatePrecautionaryOrderDto, userId?: string) {
    // Y-47: kimlik verilmezse Prisma süzgeci düşer ve büronun rastgele bir dosyası bulunurdu; sorgudan önce reddedilir.
    if (typeof dto?.caseId !== 'string' || dto.caseId.trim() === '') {
      throw new BadRequestException('İhtiyati haciz kararı için dosya seçilmelidir.');
    }

    // Case'i kontrol et
    const caseRecord = await this.prisma.case.findFirst({
      where: { id: dto.caseId, tenantId },
    });

    if (!caseRecord) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    // İhtiyati haciz kararı oluştur
    const order = await (this.prisma as any).precautionaryOrder.create({
      data: {
        tenantId,
        caseId: dto.caseId,
        orderType: dto.orderType || 'IHTIYATI_HACIZ',
        courtName: dto.courtName,
        courtCity: dto.courtCity,
        decisionDate: requiredDayInput(dto.decisionDate, 'Karar tarihi'),
        decisionNo: dto.decisionNo,
        scopeNote: dto.scopeNote,
        coveredDebtorIds: dto.coveredDebtorIds || [],
        securedAmount: dto.securedAmount,
        currency: dto.currency || 'TRY',
        requiresSecurityDeposit: dto.requiresSecurityDeposit || false,
        securityDepositAmount: dto.securityDepositAmount,
        securityDepositType: dto.securityDepositType,
        securityDepositNote: dto.securityDepositNote,
        status: 'DECIDED',
        notes: dto.notes,
        createdById: userId,
      },
    });

    // Case'de flag'i güncelle
    await writeCaseInOrder(this.prisma, [dto.caseId], this.prisma.case.update({
      where: { id: dto.caseId },
      data: { hasPrecautionaryOrder: true } as any,
    }));

    this.logger.log(`İhtiyati haciz kararı oluşturuldu: ${order.id}`);
    return order;
  }

  /**
   * İhtiyati haciz kararını getir
   */
  async findOne(tenantId: string, id: string) {
    const order = await (this.prisma as any).precautionaryOrder.findFirst({
      where: { id, tenantId },
      include: {
        costs: {
          orderBy: { sortOrder: 'asc' },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('İhtiyati haciz kararı bulunamadı');
    }

    return order;
  }

  /**
   * Dosyaya ait ihtiyati haciz kararlarını getir
   */
  async findByCase(tenantId: string, caseId: string) {
    return (this.prisma as any).precautionaryOrder.findMany({
      where: { tenantId, caseId },
      include: {
        costs: {
          orderBy: { sortOrder: 'asc' },
        },
      },
      orderBy: { decisionDate: 'desc' },
    });
  }


  /**
   * İhtiyati haciz kararını güncelle
   */
  async update(tenantId: string, id: string, dto: Partial<CreatePrecautionaryOrderDto>) {
    const order = await this.findOne(tenantId, id);

    const updateData: any = {};

    if (dto.courtName) updateData.courtName = dto.courtName;
    if (dto.courtCity !== undefined) updateData.courtCity = dto.courtCity;
    if (dto.decisionDate) updateData.decisionDate = dayInput(dto.decisionDate, 'Karar tarihi');
    if (dto.decisionNo !== undefined) updateData.decisionNo = dto.decisionNo;
    if (dto.scopeNote !== undefined) updateData.scopeNote = dto.scopeNote;
    if (dto.coveredDebtorIds) updateData.coveredDebtorIds = dto.coveredDebtorIds;
    if (dto.securedAmount !== undefined) updateData.securedAmount = dto.securedAmount;
    if (dto.currency) updateData.currency = dto.currency;
    if (dto.requiresSecurityDeposit !== undefined) updateData.requiresSecurityDeposit = dto.requiresSecurityDeposit;
    if (dto.securityDepositAmount !== undefined) updateData.securityDepositAmount = dto.securityDepositAmount;
    if (dto.securityDepositType !== undefined) updateData.securityDepositType = dto.securityDepositType;
    if (dto.securityDepositNote !== undefined) updateData.securityDepositNote = dto.securityDepositNote;
    if (dto.notes !== undefined) updateData.notes = dto.notes;

    return (this.prisma as any).precautionaryOrder.update({
      where: { id },
      data: updateData,
    });
  }

  /**
   * İhtiyati haciz kararını uygula
   */
  async apply(tenantId: string, id: string) {
    const order = await this.findOne(tenantId, id);

    if (order.status !== 'DECIDED') {
      throw new Error('Sadece "Karar Alındı" durumundaki kararlar uygulanabilir');
    }

    return (this.prisma as any).precautionaryOrder.update({
      where: { id },
      data: {
        status: 'APPLIED',
        appliedAt: new Date(),
      },
    });
  }

  /**
   * İhtiyati haciz kararını kaldır
   */
  async lift(tenantId: string, id: string, reason?: string) {
    const order = await this.findOne(tenantId, id);

    if (order.status !== 'APPLIED') {
      throw new Error('Sadece "Uygulandı" durumundaki kararlar kaldırılabilir');
    }

    return (this.prisma as any).precautionaryOrder.update({
      where: { id },
      data: {
        status: 'LIFTED',
        liftedAt: new Date(),
        liftReason: reason,
      },
    });
  }

  /**
   * İhtiyati haciz kararını sil
   */
  async delete(tenantId: string, id: string, actorUserId?: string) {
    const { caseId } = await this.findOne(tenantId, id);
    return this.prisma.$transaction(async (tx) => {
      await lockCaseOrderForChange(tx, [caseId]);
      await assertCaseRecordRemovable(tx, { tenantId, actorUserId, caseId, instead: 'Karar geçersizse "kaldırıldı" olarak işaretleyin ve nedenini yazın.' });
      // Takipte istenen masrafın alacak kalemi sessizce sahipsiz kalmaz: önce alacak kalemi iptal edilir ve masraf kalemi kaldırılır.
      if (await tx.precautionaryCost.count({ where: { tenantId, precautionaryOrderId: id, claimItemId: { not: null } } })) {
        throw new ConflictException({
          code: 'PRECAUTIONARY_ORDER_HAS_CLAIMED_COST',
          message: 'Bu kararın takipte istenen masraf kalemi var. Önce alacak kalemini iptal edip masraf kalemini kaldırın ya da kararı "kaldırıldı" olarak işaretleyin.',
        });
      }
      await tx.precautionaryCost.deleteMany({ where: { tenantId, precautionaryOrderId: id } });
      if (!(await tx.precautionaryOrder.deleteMany({ where: { id, tenantId } })).count) throw new NotFoundException('İhtiyati haciz kararı bulunamadı');
      // Dosyada başka ihtiyati haciz kalmadıysa işareti kaldır (dosya kilidi yukarıda alındı).
      if (!(await tx.precautionaryOrder.count({ where: { caseId, tenantId } }))) {
        await tx.case.updateMany({ where: { id: caseId, tenantId }, data: { hasPrecautionaryOrder: false } });
      }
      return { success: true };
    });
  }

  // ==================== MASRAF KALEMLERİ ====================

  /**
   * Masraf tutarı sütuna (Decimal(15,2)) sığan bir sayı, talep işareti evet / hayır olmalıdır; değilse yazılmadan 400.
   *
   * <remarks>Çağrıldığı yerler: PrecautionaryOrderService.addCost(), updateCost()</remarks>
   */
  private assertCostValues(amount: unknown, isClaimedInEnforcement: unknown): void {
    if (!fitsMoneyColumn(amount)) {
      throw new BadRequestException('Masraf tutarı geçerli bir sayı olmalıdır.');
    }
    if (isClaimedInEnforcement !== undefined && typeof isClaimedInEnforcement !== 'boolean') {
      throw new BadRequestException('Masrafın takipte istenip istenmediği evet ya da hayır olarak belirtilmelidir.');
    }
  }

  /**
   * Masrafın türü, para birimi, açıklaması ve etiketi kaydedilebilir olmalıdır; değilse yazılmadan 400. Boş bırakılan para birimi TRY'dir.
   *
   * <remarks>Çağrıldığı yerler: PrecautionaryOrderService.addCost(), updateCost()</remarks>
   */
  private assertCostFields({ costType, currency, description, label }: { costType?: unknown; currency?: unknown; description?: unknown; label?: unknown }, typeRequired: boolean): void {
    if ((typeRequired || costType) && !Object.values<unknown>(PrecautionaryCostType).includes(costType)) throw new BadRequestException('Masraf türü geçerli değil.');
    if (currency && !(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency))) {
      throw new BadRequestException('Masrafın para birimi üç harfli kod olmalıdır (örneğin TRY).');
    }
    if (currency && !Object.values<unknown>(Currency).includes(currency)) throw new BadRequestException('Masrafın para birimi TRY, USD, EUR, GBP ya da CHF olmalıdır.');
    if ([description, label].some((text) => text !== undefined && text !== null && typeof text !== 'string')) {
      throw new BadRequestException('Masrafın açıklaması ve etiketi metin olmalıdır.');
    }
  }

  /**
   * İhtiyati haciz masraf kalemi ekle. Yazılmamış ya da sayı olmayan tutar ve evet / hayır olmayan talep işareti reddedilir (400);
   * işaret hiç gönderilmezse masraf takipte istenir.
   *
   * <remarks>Çağrıldığı yerler: PrecautionaryOrderController.addCost() → POST /precautionary-orders/:id/costs</remarks>
   */
  async addCost(tenantId: string, dto: CreatePrecautionaryCostDto, userId: string) {
    this.assertCostValues(dto.amount, dto.isClaimedInEnforcement);
    if (dto.isClaimedInEnforcement !== false) {
      this.assertSupportedClaimedCostType(dto.costType);
    }
    this.assertCostFields(dto, true);

    // Kararı kontrol et
    const order = await this.findOne(tenantId, dto.precautionaryOrderId);

    return this.prisma.$transaction(async (tx) => {
      // Sıralama için mevcut kalem sayısını al
      const existingCount = await (tx as any).precautionaryCost.count({
        where: { precautionaryOrderId: dto.precautionaryOrderId },
      });

      // Masraf kalemi oluştur
      const cost = await (tx as any).precautionaryCost.create({
        data: {
          tenantId,
          precautionaryOrderId: dto.precautionaryOrderId,
          costType: dto.costType,
          amount: dto.amount,
          currency: dto.currency || 'TRY',
          description: dto.description,
          label: dto.label || this.getCostLabel(dto.costType),
          isClaimedInEnforcement: dto.isClaimedInEnforcement ?? true,
          sortOrder: existingCount,
        },
      });

      // Ana takipte talep ediliyorsa ClaimItem oluştur
      if (dto.isClaimedInEnforcement !== false) {
        await this.createClaimItemFromCost(
          tx,
          tenantId,
          order.caseId,
          cost.id,
          dto,
          userId,
        );
      }

      return cost;
    });
  }

  /**
   * İhtiyati haciz masraf kalemini güncelle. Takipte istenen masrafın borcu bağlı alacak kalemindedir ve yalnız iki kişi onayıyla
   * değişir: tutar, tür, para birimi ve talep işareti burada ancak alacak kaleminin kayıtlı hâline uyuyorsa yazılır (U-MALI-3).
   * Sayı olmayan tutar ve evet / hayır olmayan talep işareti yazılmadan reddedilir (400).
   *
   * <remarks>Çağrıldığı yerler: PrecautionaryOrderController.updateCost() → PUT /precautionary-orders/costs/:costId</remarks>
   */
  async updateCost(tenantId: string, costId: string, dto: Partial<CreatePrecautionaryCostDto>) {
    this.assertCostValues(dto.amount === undefined ? 0 : dto.amount, dto.isClaimedInEnforcement);
    this.assertCostFields(dto, false);
    const updateData: any = {};

    if (dto.costType) updateData.costType = dto.costType;
    if (dto.amount !== undefined) updateData.amount = dto.amount;
    if (dto.currency) updateData.currency = dto.currency;
    if (dto.description !== undefined) updateData.description = dto.description;
    if (dto.label !== undefined) updateData.label = dto.label;
    if (dto.isClaimedInEnforcement !== undefined) updateData.isClaimedInEnforcement = dto.isClaimedInEnforcement;

    return this.prisma.$transaction(async (tx) => {
      const found = await tx.precautionaryCost.findFirst({ where: { id: costId, tenantId }, select: { precautionaryOrder: { select: { caseId: true } } } });
      if (!found) throw new NotFoundException('Masraf kalemi bulunamadı');
      // Alacak kaleminin onaylı değişikliği de bu kilidi alır; masraf, değişen kalemin eski hâline göre yazılmaz.
      await lockClaimItemCaseBeforeWrite(tx, found.precautionaryOrder.caseId);
      const cost = await tx.precautionaryCost.findFirst({ where: { id: costId, tenantId } });
      if (!cost) throw new NotFoundException('Masraf kalemi bulunamadı');
      await this.assertCostMatchesClaim(tx, cost, updateData);
      return tx.precautionaryCost.update({ where: { id: costId }, data: updateData });
    });
  }

  /** Masrafın bağlı ve hâlâ istenen alacak kalemi; iptal ya da feragat edilmişse, bağ yoksa null. */
  private async claimedItemOf(tx: Prisma.TransactionClient, cost: { tenantId: string; claimItemId: string | null }) {
    if (!cost.claimItemId) return null;
    const item = await tx.claimItem.findFirst({
      where: { id: cost.claimItemId, tenantId: cost.tenantId },
      select: { status: true, itemType: true, currency: true, amount: true, demandedAmount: true },
    });
    return item && item.status !== 'CANCELLED' && item.status !== 'WAIVED' ? item : null;
  }

  private async assertCostMatchesClaim(tx: Prisma.TransactionClient, cost: PrecautionaryCost, change: Partial<CreatePrecautionaryCostDto>): Promise<void> {
    const next = {
      costType: change.costType ?? cost.costType,
      amount: Number(change.amount ?? cost.amount),
      currency: change.currency ?? cost.currency,
      claimed: change.isClaimedInEnforcement ?? cost.isClaimedInEnforcement,
    };
    if (next.costType === cost.costType && next.amount === Number(cost.amount) && next.currency === cost.currency && next.claimed === cost.isClaimedInEnforcement) return;
    const item = await this.claimedItemOf(tx, cost);
    if (!next.claimed && !item) return;
    if (next.claimed && item && item.itemType === this.mapCostTypeToClaimItemType(next.costType)
      && item.currency === next.currency && Number(item.demandedAmount ?? item.amount) === next.amount) return;
    throw new ConflictException({
      code: 'PRECAUTIONARY_COST_CLAIM_MISMATCH',
      message: item
        ? 'Bu masraf takipte isteniyor ve borca bağlı alacak kalemiyle giriyor; yalnız masraf kaydını değiştirmek borcu değiştirmez. Önce dosyanın alacak kalemini düzeltin ya da iptal edin (iki kişi onayı), sonra masrafı alacak kalemiyle aynı değerlerle kaydedin.'
        : 'Bu masrafın takipte istenen bir alacak kalemi yok. Masraf istenmeyecekse talep işaretini kaldırın; istenecekse masrafı yeni kalem olarak ekleyin ki alacak kalemini de oluştursun.',
    });
  }

  /**
   * İhtiyati haciz masraf kalemini sil. Takipte istenen masrafın alacak kalemi yalnız iki kişi onayıyla iptal edilir; masraf ondan
   * sonra silinir, iptal edilmiş alacak kalemi iz olarak kalır.
   *
   * <remarks>Çağrıldığı yerler: PrecautionaryOrderController.deleteCost() → DELETE /precautionary-orders/costs/:costId</remarks>
   */
  async deleteCost(tenantId: string, costId: string, actorUserId: string) {
    return this.prisma.$transaction(async (tx) => {
      const cost = await tx.precautionaryCost.findFirst({
        where: { id: costId, tenantId },
        include: {
          precautionaryOrder: {
            select: { id: true, tenantId: true, caseId: true },
          },
        },
      });

      if (!cost) {
        throw new NotFoundException('Masraf kalemi bulunamadı');
      }

      // Kalem iptali mahsup kilidini alır; tahsilatla aynı sıra için dosya satırından ÖNCE alınır (D02-13 ile aynı kural).
      if (cost.claimItemId) await lockClaimItemCaseBeforeWrite(tx, cost.precautionaryOrder.caseId);
      await assertCaseRecordRemovable(tx, {
        tenantId, actorUserId, caseId: cost.precautionaryOrder.caseId, instead: 'Masraf yanlış yazıldıysa ya da takipte istenmeyecekse önce dosyanın alacak kalemini düzeltin ya da iptal edin (iki kişi onayı), sonra masraf kaydını aynı hâle getirin.',
      });

      if (await this.claimedItemOf(tx, cost)) {
        throw new ConflictException({
          code: 'PRECAUTIONARY_COST_CLAIM_ACTIVE',
          message: 'Bu masraf takipte isteniyor. Önce dosyanın alacak kalemini iptal edin (iki kişi onayı), sonra masraf kaydını silin.',
        });
      }

      await tx.precautionaryCost.delete({ where: { id: costId } });
      return { success: true };
    });
  }

  /**
   * İhtiyati haciz masraflarının toplamını hesapla
   */
  async calculateTotalCosts(tenantId: string, precautionaryOrderId: string) {
    const costs = await (this.prisma as any).precautionaryCost.findMany({
      where: { tenantId, precautionaryOrderId },
    });

    const total = costs.reduce((sum: number, cost: any) => sum + Number(cost.amount), 0);
    const claimedTotal = costs
      .filter((c: any) => c.isClaimedInEnforcement)
      .reduce((sum: number, cost: any) => sum + Number(cost.amount), 0);

    return {
      total,
      claimedTotal,
      count: costs.length,
      claimedCount: costs.filter((c: any) => c.isClaimedInEnforcement).length,
    };
  }

  // ==================== YARDIMCI FONKSİYONLAR ====================

  /**
   * Masraf türüne göre varsayılan etiket
   */
  private getCostLabel(costType: string): string {
    const labels: Record<string, string> = {
      HARC: 'İhtiyati Haciz Harcı',
      POSTA: 'İhtiyati Haciz Tebligat/Posta',
      VEKALET: 'İhtiyati Haciz Vekalet Ücreti',
      TEMINAT: 'Teminat Masrafı',
      YEDIEMIN: 'Yediemin Ücreti',
      BILIRKISI: 'Bilirkişi Ücreti',
      MUHAFAZA: 'Muhafaza Gideri',
      DIGER: 'Diğer Masraf',
    };
    return labels[costType] || 'İhtiyati Haciz Masrafı';
  }

  /**
   * Masraf kaleminden ClaimItem oluştur
   */
  private async createClaimItemFromCost(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    costId: string,
    dto: CreatePrecautionaryCostDto,
    initiatedByUserId: string,
  ) {
    const itemType = this.mapCostTypeToClaimItemType(dto.costType);

    const claimItem = await this.requireClaimItemWriterRouter().createSystemClaimItem<any>(
      {
        route: 'PRECAUTIONARY_COST_WRITER',
        tenantId,
        caseId,
        sourceId: costId,
        initiatedByUserId,
        currency: dto.currency || 'TRY',
        data: {
          tenantId,
          caseId,
          itemType: itemType as any,
          sourceProcess: 'PRECAUTIONARY',
          sourceProcessId: dto.precautionaryOrderId,
          originalAmount: dto.amount,
          demandedAmount: dto.amount,
          collectedAmount: 0,
          amount: dto.amount,
          currency: dto.currency || 'TRY',
          description: dto.description,
          label: dto.label || this.getCostLabel(dto.costType),
          bucket: 'precautionary_bucket',
        },
      },
      tx,
    );

    // Cost'a claimItemId'yi bağla
    await (tx as any).precautionaryCost.update({
      where: { id: costId },
      data: { claimItemId: claimItem.id },
    });

    return claimItem;
  }

  /**
   * Masraf türünü ClaimItemType'a dönüştür
   */
  private mapCostTypeToClaimItemType(costType: unknown): string {
    this.assertSupportedClaimedCostType(costType);
    return CLAIMED_COST_TYPE_TO_CLAIM_ITEM_TYPE[costType];
  }

  private assertSupportedClaimedCostType(
    costType: unknown,
  ): asserts costType is SupportedClaimedCostType {
    if (
      typeof costType !== 'string'
      || costType.trim().length === 0
      || !Object.prototype.hasOwnProperty.call(CLAIMED_COST_TYPE_TO_CLAIM_ITEM_TYPE, costType)
    ) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_COMPONENT',
        message: 'Precautionary cost component is not supported.',
      });
    }
  }
}

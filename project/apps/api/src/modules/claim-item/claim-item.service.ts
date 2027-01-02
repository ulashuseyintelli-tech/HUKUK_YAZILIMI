import { isPaymentRatePending } from '../collection/collection-allocation-hold';
import { assertNafakaClaimChange } from '../case/nafaka-period';
import { assertMinimumRecoveryReferenceKept } from '../case/minimum-recovery-claim';
import { assertCommissionBasisMatchesItemType } from './commission-basis';
import { Injectable, NotFoundException, BadRequestException, Optional, ForbiddenException, ConflictException } from '@nestjs/common';
import { OfficeApprovalStatus, type Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { assertStoredCaseClaimCurrency } from './case-claim-currency-policy';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import {
  CreateClaimItemDto,
  UpdateClaimItemDto,
  AutoGenerateClaimItemsDto,
  CalculateInterestDto,
  ClaimItemType,
  DocumentSourceType,
  InterestType,
  ClaimSummary,
  InterestCalculationResult,
} from './dto/claim-item.dto';
import { ClaimEngineService, penaltyRuleMissing } from '../claim-engine/claim-engine.service';
import { assertKurusAmount } from './claim-amount.validator';
import { defaultInterestAccrualStatusForItemType, validateInterestAccrualState } from './interest-accrual-policy';
import { assertAttorneyFeeBasisMatchesItemType, effectiveField } from './attorney-fee-basis';
import {
  CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
  CLAIM_ITEM_HIGH_IMPACT_USER_FIELDS,
  CLAIM_ITEM_INTENT_VERSION,
  CLAIM_ITEM_LOW_IMPACT_USER_FIELDS,
  CLAIM_ITEM_TARGET_TYPE,
  type ClaimItemHighImpactSavedIntent,
  type ClaimItemPatch,
} from './claim-item-approval.constants';
import {
  claimItemCreationAmounts,
  claimItemNormalUpdateAmounts,
} from './claim-item-amount-contract';
import {
  assertInvoiceClaimItemCreateAllowed,
  assertInvoiceClaimItemTypeTransitionAllowed,
} from './invoice-claim-item.policy';
import { interestWriteData, normalizeInterestWriteIntent } from './interest-write-admission';
import { ClaimRateRecordError, parseClaimRateSchedule, parsePaymentConversions, reference } from '../interest-engine/calc-prep/claim-rate-records';
import { isTlDeposit } from '../interest-engine/calc-prep/rate-coverage';
import type { InterestTypeCode } from '../interest-engine/types/domain.types';
import { parseTtk1530Terms } from '../interest-engine/calc-prep/ttk1530-terms';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { issueDateSourceOf, normalizeFeeDay } from './claim-item-fee-day';
import { type ClaimItemWriteGateResult } from './claim-item-write-gate.service';
import { ClaimItemWriterRouterService } from './claim-item-writer-router.service';
import { buildCanonicalWriteEnvelopeV1 } from '../../common/canonical-write-envelope';
import { DomainEventIngestService } from '../icrabot/domain-event-ingest';
import { CLAIM_ITEM_HUMAN_WRITE_POLICY_REF } from './claim-item-writer-routes';
import {
  appendClaimItemContinuity,
  assertClaimItemHardDeleteForbidden,
  assertCollectedStatusIsBacked,
  assertClaimItemLifecycleMutation,
  lockClaimItemCaseBeforeWrite,
  type ClaimItemLifecycleRecord,
} from './claim-item-lifecycle-contract';
import { assertPaidItemCaseOpen } from '../collection/collection-case-status';
import { throwClaimItemFormationContextRequired } from './claim-item-formation-containment';
import { buildClaimSummaryCurrencyStatus, sumClaimSummaryTotals } from './claim-summary-currency';
import { ClaimInterestChoiceService } from './claim-interest-choice.service';
import { CekAutoGenerateFormationService } from './formation-cek/cek-auto-generate-formation.service';
import { caseRecoveryHidden, DEMANDED_CLAIM_STATUSES, hideClaimRecovery, isDemandedClaim } from '../work-scope-permission/case-recovery-scope';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import {
  CLAIM_ITEM_ADD_INTEREST_REMOVED_MESSAGE,
  CLAIM_ITEM_RECALCULATE_INTEREST_REMOVED_MESSAGE,
  throwClaimItemEndpointRemoved,
} from './claim-item-removed-endpoints';

export interface ClaimItemMutationResult {
  applied: boolean;
  approvalRequired: boolean;
  approvalRequestId?: string;
  data?: unknown;
}

/** Tahsilatı göremeyen kişiye "tahsil edildi" kalem de takipteki kalem olarak sayılır; yokluğu tahsilatı ele verirdi (soru 61-A). */
const claimStatusFilter = (recoveryHidden: boolean) => (recoveryHidden ? { in: [...DEMANDED_CLAIM_STATUSES] } : 'ACTIVE');

@Injectable()
export class ClaimItemService {
  constructor(
    private prisma: PrismaService,
    @Optional() private claimEngineService?: ClaimEngineService,
    @Optional() _audit?: AuditService,
    @Optional() private officeApproval?: OfficeApprovalService,
    @Optional() private claimItemWriterRouter?: ClaimItemWriterRouterService,
    @Optional() private domainEventIngest?: DomainEventIngestService,
    @Optional() private cekFormation?: CekAutoGenerateFormationService,
    @Optional() private interestChoice?: ClaimInterestChoiceService,
  ) {}

  // ==================== CRUD İŞLEMLERİ ====================

  // Alacak kalemi oluştur
  async create(tenantId: string, dto: CreateClaimItemDto, actorUserId?: string) {
    assertInvoiceClaimItemCreateAllowed(dto);
    assertAttorneyFeeBasisMatchesItemType(dto.itemType, dto.attorneyFeeBasis);
    assertCommissionBasisMatchesItemType(dto.itemType, dto.commissionBasis);

    // Dosya kontrolü
    const caseExists = await this.prisma.case.findFirst({
      where: { id: dto.caseId, tenantId },
    });
    if (!caseExists) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    // TBK100 Interest Accrual Contract v1: caller hiç değer göndermediyse itemType-bazlı mekanik
    // varsayım (hukuki tahmin DEĞİL — bkz. interest-accrual-policy.ts); caller açıkça NO_INTEREST
    // yazdıysa audit zorunlu.
    const normalizedPatch = this.normalizeInterestPatch(
      this.stripUndefined({ ...dto }),
      null,
      actorUserId,
    );
    const interestAccrualStatus =
      (normalizedPatch.interestAccrualStatus as string | undefined) ?? defaultInterestAccrualStatusForItemType(dto.itemType, dto.attorneyFeeBasis);
    const noInterestExplicitlyRequested = dto.interestAccrualStatus === ('NO_INTEREST' as any);
    validateInterestAccrualState(
      {
        interestAccrualStatus,
        interestType: normalizedPatch.interestType as string | null | undefined,
        interestTypeCode: normalizedPatch.interestTypeCode as string | null | undefined,
        interestRate: normalizedPatch.interestRate as number | null | undefined,
        interestStartDate: dto.interestStartDate,
        interestStartDateProvenance: dto.interestStartDateProvenance,
        noInterestReason: normalizedPatch.noInterestReason as string | null | undefined,
        noInterestConfirmedById: normalizedPatch.noInterestConfirmedById as string | null | undefined,
      },
      noInterestExplicitlyRequested,
    );

    return (this.prisma as any).claimItem.create({
      data: {
        tenantId,
        caseId: dto.caseId,
        itemType: dto.itemType,
        ...claimItemCreationAmounts(dto.amount),
        currency: dto.currency || 'TRY',
        sourceDocumentId: dto.sourceDocumentId,
        sourceDocumentType: dto.sourceDocumentType,
        interestType: normalizedPatch.interestType,
        interestTypeCode: normalizedPatch.interestTypeCode,
        interestRate: normalizedPatch.interestRate,
        interestStartDate: dto.interestStartDate ? new Date(dto.interestStartDate) : null,
        interestEndDate: dto.interestEndDate ? new Date(dto.interestEndDate) : null,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
        issueDate: dto.issueDate ? new Date(dto.issueDate) : null,
        interestAccrualStatus,
        interestStartDateProvenance: dto.interestStartDateProvenance ?? null,
        attorneyFeeBasis: dto.attorneyFeeBasis ?? null,
        commissionBasis: dto.commissionBasis ?? null,
        noInterestReason: noInterestExplicitlyRequested ? normalizedPatch.noInterestReason : null,
        noInterestConfirmedById: noInterestExplicitlyRequested ? normalizedPatch.noInterestConfirmedById : null,
        noInterestConfirmedAt: noInterestExplicitlyRequested ? new Date() : null,
        description: dto.description,
        referenceNo: dto.referenceNo,
        isAllDebtorsLiable: dto.isAllDebtorsLiable ?? true,
        liableDebtorIds: dto.liableDebtorIds || [],
        sortOrder: dto.sortOrder || 0,
      },
    });
  }

  async createFromUser(tenantId: string, actorUserId: string, dto: CreateClaimItemDto): Promise<ClaimItemMutationResult> {
    assertKurusAmount(dto.amount);
    assertInvoiceClaimItemCreateAllowed(dto);
    assertAttorneyFeeBasisMatchesItemType(dto.itemType, dto.attorneyFeeBasis);
    assertCommissionBasisMatchesItemType(dto.itemType, dto.commissionBasis);

    const caseExists = await this.prisma.case.findFirst({
      where: { id: dto.caseId, tenantId },
      select: { id: true },
    });
    if (!caseExists) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    const proposedPatch = this.buildCreatePatch(dto, actorUserId);
    const gateResult = await this.requireClaimItemWriterRouter().evaluateHuman({
      operation: 'CREATE',
      tenantId,
      caseId: dto.caseId,
      actorUserId,
      payload: proposedPatch,
      currency: dto.currency ?? 'TRY',
    });
    this.assertApprovalRequired(gateResult);
    throwClaimItemFormationContextRequired();
  }


  // Dosyanın alacak kalemlerini getir
  async findByCaseId(tenantId: string, caseId: string, recoveryHidden = false) {
    return (this.prisma as any).claimItem.findMany({
      where: { tenantId, caseId, status: claimStatusFilter(recoveryHidden) },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  // Tek alacak kalemi getir
  async findOne(tenantId: string, id: string) {
    return this.findOneIn(this.prisma, tenantId, id);
  }

  /** `findOne` ile aynı okuma; çağıranın transaction'ı içinde de kullanılabilir. */
  private async findOneIn(database: Prisma.TransactionClient | PrismaService, tenantId: string, id: string) {
    const item = await (database as any).claimItem.findFirst({
      where: { id, tenantId },
    });
    if (!item) {
      throw new NotFoundException('Alacak kalemi bulunamadı');
    }
    return item;
  }

  // Alacak kalemi güncelle
  async update(tenantId: string, id: string, dto: UpdateClaimItemDto, actorUserId?: string) {
    const existing = await this.findOne(tenantId, id);
    this.assertNoNewOtherAdmission(existing, dto.itemType);
    this.assertAttorneyFeeBasisInvariant(existing, dto);
    const normalizedPatch = this.normalizeInterestPatch(
      this.stripUndefined({ ...dto }),
      existing,
      actorUserId,
    );

    // PR-5b — tahsilat invariant'ları (PR-5c edit açılmadan ÖNCE backend guard).
    const collected = Number(existing.collectedAmount) || 0;
    // G-A: tahsil edilen tutarın ALTINA düşürmek yasak (eşitleme/artırma serbest).
    if (dto.amount !== undefined && Number(dto.amount) < collected) {
      throw new BadRequestException(`Tutar tahsil edilen tutardan (${collected}) düşük olamaz.`);
    }
    // G-B: tahsilat başlamışsa kalem tipi değişemez (TBK100 dağıtım kategorisi bozulmasın).
    if (collected > 0 && dto.itemType && dto.itemType !== existing.itemType) {
      throw new BadRequestException('Tahsilat yapılmış kalemde kalem tipi (itemType) değiştirilemez.');
    }

    if (existing.interestChoice && this.interestChoice) {
      await this.interestChoice.assertMandatoryLimit(tenantId, existing, this.stripUndefined({ ...dto }), normalizedPatch);
    }

    const updateData: any = {};
    if (dto.itemType) updateData.itemType = dto.itemType;
    if (dto.amount !== undefined) Object.assign(updateData, claimItemNormalUpdateAmounts(dto.amount));
    if (dto.currency) updateData.currency = dto.currency;
    if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'interestType')) updateData.interestType = normalizedPatch.interestType;
    if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'interestTypeCode')) updateData.interestTypeCode = normalizedPatch.interestTypeCode;
    if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'interestRate')) updateData.interestRate = normalizedPatch.interestRate;
    if (dto.interestStartDate) updateData.interestStartDate = new Date(dto.interestStartDate);
    if (dto.interestEndDate) updateData.interestEndDate = new Date(dto.interestEndDate);
    if (dto.dueDate !== undefined) updateData.dueDate = dto.dueDate === null ? null : new Date(dto.dueDate);
    if (normalizedPatch.interestAccrualStatus) updateData.interestAccrualStatus = normalizedPatch.interestAccrualStatus;
    if (dto.interestStartDateProvenance) updateData.interestStartDateProvenance = dto.interestStartDateProvenance;
    if (Object.prototype.hasOwnProperty.call(dto, 'attorneyFeeBasis') && dto.attorneyFeeBasis !== undefined) {
      updateData.attorneyFeeBasis = dto.attorneyFeeBasis ?? null;
    }
    if (dto.commissionBasis !== undefined) updateData.commissionBasis = dto.commissionBasis;
    if (normalizedPatch.interestAccrualStatus === 'NO_INTEREST') {
      updateData.noInterestReason = normalizedPatch.noInterestReason;
      updateData.noInterestConfirmedById = normalizedPatch.noInterestConfirmedById;
      updateData.noInterestConfirmedAt = new Date();
    } else if (normalizedPatch.interestAccrualStatus === 'UNKNOWN') {
      updateData.noInterestReason = null;
      updateData.noInterestConfirmedById = null;
      updateData.noInterestConfirmedAt = null;
    } else if (normalizedPatch.interestAccrualStatus === 'ACCRUES' && this.hasNoInterestDeclaration(existing)) {
      // Owner kararı 2026-09-28 (5-A): ACCRUES aktif kayıtta faizsizlik beyanı taşımaz; önceki beyan
      // tarihsel onay kaydında korunur. Bu sistem yolunun onay/denetim kaydı yok: beyanı sessizce silmek
      // veya ACCRUES yanında bırakmak yerine fail-closed reddedilir (geçiş onaylı kullanıcı yolundadır).
      throw new ConflictException({
        code: 'NO_INTEREST_DECLARATION_REQUIRES_APPROVED_TRANSITION',
        message: 'Faizsizlik beyanı olan kalem yalnız onaylı kullanıcı yolundan ACCRUES yapılabilir.',
      });
    }
    if (dto.description !== undefined) updateData.description = dto.description;
    if (dto.referenceNo !== undefined) updateData.referenceNo = dto.referenceNo;
    if (dto.isAllDebtorsLiable !== undefined) updateData.isAllDebtorsLiable = dto.isAllDebtorsLiable;
    if (dto.liableDebtorIds) updateData.liableDebtorIds = dto.liableDebtorIds;
    if (dto.status) updateData.status = dto.status;
    if (dto.sortOrder !== undefined) updateData.sortOrder = dto.sortOrder;

    assertClaimItemLifecycleMutation(existing.status, updateData);
    await assertCollectedStatusIsBacked(this.prisma, existing, updateData);

    return (this.prisma as any).claimItem.update({
      where: { id },
      data: updateData,
    });
  }

  /**
   * `database` verilirse AYNI yol çağıranın transaction'ı içinde çalışır (dosya açılışında kalem beyanı talebi: dosya,
   * kalem ve onay talebi tek işlemde oluşur). Yalnız yüksek etkili değişiklik (onay talebi) bu biçimde çağrılabilir; yazma
   * kapısı, değişmezler ve talep içeriği aynıdır — yalnız okuma / yazma istemcisi değişir.
   */
  async updateFromUser(
    tenantId: string,
    actorUserId: string,
    id: string,
    dto: UpdateClaimItemDto,
    database?: Prisma.TransactionClient,
  ): Promise<ClaimItemMutationResult> {
    const patch = this.stripUndefined(dto as Record<string, unknown>);
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('Güncellenecek alan yok.');
    }

    const highImpact = this.hasHighImpactField(patch);
    const unknownFields = Object.keys(patch).filter(
      (field) => !this.isLowImpactField(field) && !this.isHighImpactField(field),
    );
    if (unknownFields.length > 0) {
      throw new BadRequestException(`ClaimItem update için desteklenmeyen alan(lar): ${unknownFields.join(', ')}`);
    }

    if (!highImpact) {
      if (database) {
        throw new ConflictException('ClaimItem low-impact update is not supported inside a caller transaction.');
      }
      const data = await this.applyLowImpactMetadataUpdate(tenantId, actorUserId, id, patch);
      // Soru 61 (A): değişiklik mali izinle yapılır; izin yazımdan sonra kapandıysa yanıt yine tahsilat taşımaz.
      const hidden = await caseRecoveryHidden(this.prisma, tenantId, actorUserId, data.caseId);
      return { applied: true, approvalRequired: false, data: hidden ? hideClaimRecovery(data) : data };
    }

    const existing = database ? await this.findOneIn(database, tenantId, id) : await this.findOne(tenantId, id);
    // Soru 61 (A): tutarı etkileyen değişiklik tahsil edilenle karşılaştırılır; yanıtı ve onay talebi tahsilatı ele verirdi.
    // Dosya açılışı (`database`) yeni kalemi yazar; orada tahsilat yoktur.
    if (!database) await assertClientFinanceVisible(this.prisma, tenantId, actorUserId, { cases: { id: existing.caseId } });
    assertInvoiceClaimItemTypeTransitionAllowed(existing, dto.itemType);
    this.assertUpdateInvariants(existing, dto);
    if ('interestChoice' in patch) {
      if (database || !this.interestChoice) throw new BadRequestException('Faiz seçimi yalnız açılmış dosyanın alacak kaleminde yapılır.');
      // Tür, oran ve karşılaştırılan tutarlar sunucuda türetilir; emredici sınırı aşan seçim burada reddedilir.
      const derived = await this.interestChoice.derivePatch(tenantId, actorUserId, existing, patch);
      for (const key of Object.keys(patch)) delete patch[key];
      Object.assign(patch, derived);
    }
    await this.normalizeRateRecords(tenantId, existing, patch, database);
    normalizeFeeDay(patch, patch.itemType ?? existing.itemType, turkeyCalendarDate(new Date()));
    await this.assertNoActiveLiabilitySelectionForLegacyPatch(tenantId, id, patch, database);
    const currentSnapshot = this.snapshotClaimItem(existing);
    const proposedPatch = this.omitServerDerivedInterestFields(
      patch,
      this.normalizePatchForIntent(this.normalizeInterestPatch(patch, existing, actorUserId)),
    );
    // Denetim, sunucunun türettiği tür ve oranla (ör. yalnız eski tür adı gönderildiğinde), yazılacak son hâl üzerinde yapılır
    if (!('interestChoice' in patch) && existing.interestChoice && this.interestChoice) {
      await this.interestChoice.assertMandatoryLimit(tenantId, existing, patch, proposedPatch);
    }
    const gateResult = await this.requireClaimItemWriterRouter().evaluateHuman(
      {
        operation: 'UPDATE',
        tenantId,
        caseId: existing.caseId,
        actorUserId,
        claimItemId: id,
        payload: proposedPatch,
        currency: String(proposedPatch.currency ?? existing.currency),
      },
      ...(database ? [database] : []),
    );
    this.assertApprovalRequired(gateResult);
    assertMinimumRecoveryReferenceKept(existing.referenceNo, patch);
    // Soru 41-A: karşılıksız "tahsil edildi" isteği onaya da gönderilmez (yetki denetiminden sonra).
    await assertCollectedStatusIsBacked(database ?? this.prisma, existing, proposedPatch);
    const request = await this.createHighImpactApprovalRequest(
      {
        tenantId,
        actorUserId,
        targetType: CLAIM_ITEM_TARGET_TYPE,
        targetRef: id,
        intent: {
          version: CLAIM_ITEM_INTENT_VERSION,
          operation: 'UPDATE',
          caseId: existing.caseId,
          claimItemId: id,
          proposedPatch,
          currentSnapshot,
          currentSnapshotHash: stableJsonHash(currentSnapshot),
          reason: 'ClaimItem high-impact update requires K4 four-eyes approval.',
        },
        idempotencyKey: `claim-item-high-impact:${id}`,
      },
      database,
    );
    return {
      applied: false,
      approvalRequired: true,
      approvalRequestId: request.id,
      data: request,
    };
  }

  // Alacak kalemi sil (soft delete - status değiştir)
  async remove(tenantId: string, id: string) {
    const existing = await this.findOne(tenantId, id);
    const lifecycle = assertClaimItemLifecycleMutation(existing.status, { status: 'CANCELLED' });
    if (lifecycle.noOp) return existing;
    return (this.prisma as any).claimItem.update({
      where: { id },
      data: { status: 'CANCELLED' },
    });
  }

  async removeFromUser(tenantId: string, actorUserId: string, id: string): Promise<ClaimItemMutationResult> {
    const existing = await this.findOne(tenantId, id);
    const gateResult = await this.requireClaimItemWriterRouter().evaluateHuman({
      operation: 'CANCEL',
      tenantId,
      caseId: existing.caseId,
      actorUserId,
      claimItemId: id,
      payload: {},
      currency: existing.currency,
    });
    this.assertApprovalRequired(gateResult);
    const currentSnapshot = this.snapshotClaimItem(existing);
    const proposedPatch = { status: 'CANCELLED' };
    const request = await this.createHighImpactApprovalRequest({
      tenantId,
      actorUserId,
      targetType: CLAIM_ITEM_TARGET_TYPE,
      targetRef: id,
      intent: {
        version: CLAIM_ITEM_INTENT_VERSION,
        operation: 'DELETE',
        caseId: existing.caseId,
        claimItemId: id,
        proposedPatch,
        currentSnapshot,
        currentSnapshotHash: stableJsonHash(currentSnapshot),
        reason: 'ClaimItem delete/cancel requires K4 four-eyes approval.',
      },
      idempotencyKey: `claim-item-high-impact:${id}`,
    });
    return {
      applied: false,
      approvalRequired: true,
      approvalRequestId: request.id,
      data: request,
    };
  }

  // Alacak kalemi kalıcı sil
  async hardDelete(tenantId: string, id: string) {
    await this.findOne(tenantId, id);
    return assertClaimItemHardDeleteForbidden();
  }

  // ==================== OTOMATİK ALACAK KALEMİ OLUŞTURMA ====================

  // Evraktan otomatik alacak kalemleri oluştur
  async autoGenerateFromDocument(
    tenantId: string,
    actorUserId: string,
    dto: AutoGenerateClaimItemsDto,
  ) {
    const items = this.buildDocumentGeneratedItems(tenantId, dto);

    // Toplu oluştur
    const createdItems = [];
    for (const [sourceIndex, item] of items.entries()) {
      const data = {
        ...item,
        ...claimItemCreationAmounts(item.amount),
      };
      const created = await this.requireClaimItemWriterRouter().createSystemClaimItem<any>({
        route: 'DOCUMENT_AUTO_GENERATOR',
        tenantId,
        caseId: dto.caseId,
        sourceId: dto.documentId,
        sourceSlot: `${dto.documentType}:${sourceIndex}:${item.itemType}`,
        initiatedByUserId: actorUserId,
        data,
        currency: item.currency,
      });
      createdItems.push(created);
    }

    return createdItems;
  }

  /**
   * K3 (owner kararı 2026-09-28) — İNSAN tarafından çağrılan belge üretimi (POST /claim-items/auto-generate).
   * SYSTEM_ROUTE etiketi insan isteğine sistem yetkisi KAZANDIRMAZ: üretilecek her kalem, `createFromUser` ile
   * AYNI insan yazma kapısından (aktör profili, tenant/dosya/yük kapsamı, dosyada mali düzenleme nesne yetkisi)
   * geçer; hepsi YAZMADAN ÖNCE değerlendirilir. İnsan CREATE'i mevcut politikada onay + oluşum (formation)
   * bağlamı gerektirdiği için doğrudan kalem YAZILMAZ — dört-göz gereksinimi korunur, çoklu üretimde kısmi
   * yazma oluşmaz. Sistem yazıcısı `autoGenerateFromDocument` değişmez.
   *
   * K3 PR-3: belge türü CEK ve `RECEIVABLE_CEK_AUTO_GENERATE_FORMATION_ENABLED=true` iken istek
   * CekAutoGenerateFormationService'e (formation talebi + ikinci avukat onayı) gider; diğer türler ve bayrak kapalıyken
   * davranış aynıdır.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - ClaimItemController.autoGenerate() → POST /claim-items/auto-generate
   * /// </remarks>
   */
  async autoGenerateFromUser(
    tenantId: string,
    actorUserId: string,
    dto: AutoGenerateClaimItemsDto,
  ): Promise<ClaimItemMutationResult> {
    // K3 PR-3: çek için formation akışı YALNIZ bayrak açıkken (varsayılan kapalı → aşağıdaki mevcut davranış).
    if (dto.documentType === DocumentSourceType.CEK && this.cekFormation?.isEnabled()) {
      return this.cekFormation.request(tenantId, actorUserId, dto);
    }
    const items = this.buildDocumentGeneratedItems(tenantId, dto).map((item) => ({
      ...item,
      ...claimItemCreationAmounts(item.amount),
    }));
    return this.assertHumanGeneratedCreatesAdmissible(tenantId, actorUserId, dto.caseId, items);
  }

  private buildDocumentGeneratedItems(tenantId: string, dto: AutoGenerateClaimItemsDto): any[] {
    if (dto.documentType === DocumentSourceType.FATURA) {
      throw new BadRequestException(
        'Fatura alacağı auto-generate ile oluşturulamaz; kanonik Due -> ClaimItem yolu kullanılmalıdır.',
      );
    }

    const items: any[] = [];

    // Belge türüne göre alacak kalemleri oluştur
    switch (dto.documentType) {
      case DocumentSourceType.CEK:
        items.push(...this.generateFromCek(tenantId, dto));
        break;
      case DocumentSourceType.SENET:
        items.push(...this.generateFromSenet(tenantId, dto));
        break;
      case DocumentSourceType.KIRA:
        items.push(...this.generateFromKira(tenantId, dto));
        break;
      case DocumentSourceType.ILAM:
      case DocumentSourceType.KARAR:
        items.push(...this.generateFromIlam(tenantId, dto));
        break;
      default:
        throw new BadRequestException({
          code: 'UNSUPPORTED_COMPONENT',
          message: 'Document component is not supported.',
        });
    }

    return items;
  }

  // Çekten alacak kalemleri
  private generateFromCek(tenantId: string, dto: AutoGenerateClaimItemsDto): any[] {
    const items: any[] = [];
    const amount = dto.totalAmount || 0;

    // Ana para (çek bedeli)
    items.push({
      tenantId,
      caseId: dto.caseId,
      itemType: ClaimItemType.PRINCIPAL,
      amount,
      currency: dto.currency || 'TRY',
      sourceDocumentId: dto.documentId,
      sourceDocumentType: DocumentSourceType.CEK,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      issueDate: dto.issueDate ? new Date(dto.issueDate) : null,
      referenceNo: dto.referenceNo,
      description: 'Çek bedeli',
      isCalculated: true,
      calculatedAt: new Date(),
      sortOrder: 1,
    });

    // Karşılıksız çek tazminatı (%10 veya %20)
    const penaltyRate = dto.checkPenaltyRate || 10;
    const penaltyAmount = (amount * penaltyRate) / 100;
    items.push({
      tenantId,
      caseId: dto.caseId,
      itemType: ClaimItemType.CHECK_PENALTY,
      amount: penaltyAmount,
      currency: dto.currency || 'TRY',
      sourceDocumentId: dto.documentId,
      sourceDocumentType: DocumentSourceType.CEK,
      referenceNo: dto.referenceNo,
      description: `Karşılıksız çek tazminatı (%${penaltyRate})`,
      isCalculated: true,
      calculatedAt: new Date(),
      sortOrder: 2,
    });

    return items;
  }

  // Senetten alacak kalemleri
  private generateFromSenet(tenantId: string, dto: AutoGenerateClaimItemsDto): any[] {
    const items: any[] = [];

    items.push({
      tenantId,
      caseId: dto.caseId,
      itemType: ClaimItemType.PRINCIPAL,
      amount: dto.totalAmount || 0,
      currency: dto.currency || 'TRY',
      sourceDocumentId: dto.documentId,
      sourceDocumentType: DocumentSourceType.SENET,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      issueDate: dto.issueDate ? new Date(dto.issueDate) : null,
      referenceNo: dto.referenceNo,
      description: 'Senet/Bono bedeli',
      isCalculated: true,
      calculatedAt: new Date(),
      sortOrder: 1,
    });

    return items;
  }

  // Kira sözleşmesinden alacak kalemleri
  private generateFromKira(tenantId: string, dto: AutoGenerateClaimItemsDto): any[] {
    const items: any[] = [];

    items.push({
      tenantId,
      caseId: dto.caseId,
      itemType: ClaimItemType.PRINCIPAL,
      amount: dto.totalAmount || 0,
      currency: dto.currency || 'TRY',
      sourceDocumentId: dto.documentId,
      sourceDocumentType: DocumentSourceType.KIRA,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      referenceNo: dto.referenceNo,
      description: 'Kira alacağı',
      isCalculated: true,
      calculatedAt: new Date(),
      sortOrder: 1,
    });

    return items;
  }


  // İlamdan alacak kalemleri
  private generateFromIlam(tenantId: string, dto: AutoGenerateClaimItemsDto): any[] {
    const items: any[] = [];

    items.push({
      tenantId,
      caseId: dto.caseId,
      itemType: ClaimItemType.PRINCIPAL,
      amount: dto.totalAmount || 0,
      currency: dto.currency || 'TRY',
      sourceDocumentId: dto.documentId,
      sourceDocumentType: dto.documentType,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      issueDate: dto.issueDate ? new Date(dto.issueDate) : null,
      referenceNo: dto.referenceNo,
      description: 'İlam alacağı',
      isCalculated: true,
      calculatedAt: new Date(),
      sortOrder: 1,
    });

    return items;
  }

  // ==================== FAİZ HESAPLAMA ====================
  // ⚠️ HESAP YASAĞI: Bu modül faiz hesabı YAPMAZ
  // Tüm faiz hesaplamaları interest-engine üzerinden yapılmalı
  // @see ARCHITECTURE.md - Source of Truth Matrix

  /**
   * @deprecated KALDIRILDI - interest-engine kullanın
   * 
   * Bu metod artık hesap YAPMAZ, sadece hata fırlatır.
   * Doğru kullanım:
   * ```typescript
   * import { InterestEngineService } from '@/modules/interest-engine';
   * const result = await interestEngine.calculate({
   *   caseId,
   *   asOfDate: new Date().toISOString(),
   * });
   * ```
   * 
   * @throws Error - Her zaman hata fırlatır
   * @see ARCHITECTURE.md - Source of Truth Matrix
   */
  async calculateInterest(_dto: CalculateInterestDto): Promise<InterestCalculationResult> {
    throw new Error(
      '🚫 claim-item.calculateInterest() KALDIRILDI. ' +
      'Faiz hesabı için interest-engine kullanın: interestEngine.calculate(request). ' +
      '@see ARCHITECTURE.md'
    );
  }

  /**
   * @deprecated KALDIRILDI - interest-engine/RateProviderService kullanın
   * @throws Error - Her zaman hata fırlatır
   */
  private async getInterestRate(_type: InterestType, _currency: string, _date: Date): Promise<number> {
    throw new Error(
      '🚫 claim-item.getInterestRate() KALDIRILDI. ' +
      'Faiz oranı için RateProviderService kullanın. ' +
      '@see ARCHITECTURE.md'
    );
  }


  // ==================== ALACAK ÖZETİ ====================

  // Dosyanın alacak özetini hesapla
  /**
   * `currency` / `items` / `totals` etkin kalemleri para birimine bakmadan toplar (mevcut sözleşme; değeri değişmez).
   * Bu tek toplamların geçerli olup olmadığını ve para birimi bazında toplamları `paraBirimiDurumu` bildirir
   * (REC-ALLOC-008: çapraz para birimi toplamı geçerli tutar değildir; çevirme yapılmaz).
   *
   * Cagrildigi yerler:
   * - ClaimItemController.getClaimSummary() -> GET /claim-items/case/:caseId/summary (web: ClaimItemPanel)
   */
  async getClaimSummary(tenantId: string, caseId: string, calculationDate?: string, recoveryHidden = false): Promise<ClaimSummary> {
    const calcDate = calculationDate ? new Date(calculationDate) : new Date();

    // Aktif alacak kalemlerini getir.
    // Sıra BELİRLEYİCİDİR: dosya açılışında kalemlerin hepsi sortOrder=0 taşır; tek anahtarlı sıralama eşitlikte
    // plana / yığın yerleşimine bağlı kalır (aynı veri, farklı plan → farklı sıra). `items` (türün ilk görünme sırası) ve
    // `currency` (son kalemin para birimi) bu sırayı izler. Emsal: template-engine.service.ts (sortOrder, createdAt, id).
    const items = await (this.prisma as any).claimItem.findMany({
      where: { tenantId, caseId, status: claimStatusFilter(recoveryHidden) },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });

    // Türlere göre grupla
    const typeLabels: Record<string, string> = {
      PRINCIPAL: 'Asıl Alacak',
      INTEREST: 'Faiz',
      PRE_INTEREST: 'Takip Öncesi Faiz',
      POST_INTEREST: 'Takip Sonrası Faiz',
      EXPENSE: 'Masraf',
      FEE: 'Harç',
      ATTORNEY_FEE: 'Vekalet Ücreti',
      PENALTY: 'Tazminat',
      CHECK_PENALTY: 'Çek Tazminatı',
      CONTRACTUAL_PENALTY: 'Cezai Şart',
      TAX_KDV: 'KDV',
      TAX_BSMV: 'BSMV',
      TAX_KKDF: 'KKDF',
      OTHER: 'Diğer',
      YARGILAMA_GIDERI: 'Yargılama Gideri',
    };

    const groupedItems: Record<string, { amount: number; count: number }> = {};
    let currency = 'TRY';

    for (const item of items) {
      const type = item.itemType;
      if (!groupedItems[type]) {
        groupedItems[type] = { amount: 0, count: 0 };
      }
      groupedItems[type].amount += Number(item.amount || 0);
      groupedItems[type].count += 1;
      currency = item.currency || currency;
    }

    return {
      caseId,
      currency,
      items: Object.entries(groupedItems).map(([type, data]) => ({
        type: type as ClaimItemType,
        label: typeLabels[type] || type,
        amount: Math.round(data.amount * 100) / 100,
        count: data.count,
      })),
      // Toplamları hesapla (etkin kalemlerin tümü; para birimi ayrımı yok)
      totals: sumClaimSummaryTotals(items),
      calculationDate: calcDate.toISOString(),
      // Eklemeli: tek toplamların geçerliliği + para birimi bazında toplamlar (çevirme ve çapraz toplam YOK)
      paraBirimiDurumu: buildClaimSummaryCurrencyStatus(items),
    };
  }


  // ==================== TOPLU İŞLEMLER ====================

  // Kaldırılmış faiz kalemi ekleme işlevi
  /**
   * KALDIRILDI (2026-01-15, 51f704c9) — kontrollü 410 Gone + sabit kod (owner GO 2026-09-28, seçenek B).
   * Dosyaya veya ClaimItem'a dokunmaz; onay/oluşum akışı YOKTUR. Faiz hesabı interest-engine üzerindedir.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - ClaimItemController.addInterest() → POST /claim-items/case/:caseId/add-interest
   * /// </remarks>
   */
  async addInterestItem(
    _tenantId: string,
    _caseId: string,
    _interestType: InterestType,
    _isPreInterest: boolean = true,
  ): Promise<never> {
    throwClaimItemEndpointRemoved(CLAIM_ITEM_ADD_INTEREST_REMOVED_MESSAGE);
  }

  // Kaldırılmış toplu faiz yeniden hesaplama işlevi
  /**
   * KALDIRILDI (2026-01-15, 51f704c9) — kontrollü 410 Gone + sabit kod (owner GO 2026-09-28, seçenek B).
   * Dosyaya veya ClaimItem'a dokunmaz. Faiz hesabı interest-engine üzerindedir.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - ClaimItemController.recalculateInterest() → POST /claim-items/case/:caseId/recalculate-interest
   * /// </remarks>
   */
  async recalculateAllInterest(_tenantId: string, _caseId: string): Promise<never> {
    throwClaimItemEndpointRemoved(CLAIM_ITEM_RECALCULATE_INTEREST_REMOVED_MESSAGE);
  }

  // ==================== CLAIM ENGINE ENTEGRASYONU ====================

  // Kural motorundan alacak kalemleri oluştur
  async generateFromRuleEngine(
    tenantId: string,
    actorUserId: string,
    caseId: string,
    subCategory: string,
    extractedData: Record<string, any>,
    wizardData: Record<string, any> = {},
  ) {
    const prepared = await this.buildRuleEngineGeneratedItems(tenantId, caseId, subCategory, extractedData, wizardData);
    const createdItems: any[] = [];

    for (const { data, sourceIndex, sourceType } of prepared) {
      const createdItem = await this.requireClaimItemWriterRouter().createSystemClaimItem<any>({
        route: 'RULE_ENGINE_GENERATOR',
        tenantId,
        caseId,
        sourceId: caseId,
        sourceSlot: `${subCategory}:${sourceIndex}:${sourceType}`,
        initiatedByUserId: actorUserId,
        data,
        currency: data.currency,
      });

      createdItems.push(createdItem);
    }

    return createdItems;
  }

  /**
   * K3 (owner kararı 2026-09-28) — İNSAN tarafından çağrılan kural motoru üretimi
   * (POST /claim-items/case/:caseId/generate-from-rules). `autoGenerateFromUser` ile aynı ilke: her kalem insan
   * yazma kapısından YAZMADAN ÖNCE geçer; onay + oluşum bağlamı gerektiği için doğrudan kalem YAZILMAZ.
   * Sistem yazıcısı `generateFromRuleEngine` değişmez.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - ClaimItemController.generateFromRules() → POST /claim-items/case/:caseId/generate-from-rules
   * /// </remarks>
   */
  async generateFromRuleEngineForUser(
    tenantId: string,
    actorUserId: string,
    caseId: string,
    subCategory: string,
    extractedData: Record<string, any>,
    wizardData: Record<string, any> = {},
  ): Promise<ClaimItemMutationResult> {
    const prepared = await this.buildRuleEngineGeneratedItems(tenantId, caseId, subCategory, extractedData, wizardData);
    return this.assertHumanGeneratedCreatesAdmissible(
      tenantId,
      actorUserId,
      caseId,
      prepared.map((p) => p.data),
    );
  }

  private async buildRuleEngineGeneratedItems(
    tenantId: string,
    caseId: string,
    subCategory: string,
    extractedData: Record<string, any>,
    wizardData: Record<string, any>,
  ): Promise<Array<{ data: Record<string, any>; sourceIndex: number; sourceType: unknown }>> {
    if (!this.claimEngineService) {
      throw new BadRequestException('Claim Engine servisi mevcut değil');
    }

    // Dosya kontrolü
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    // Kural motorundan şablonları al
    const generatedItems = this.claimEngineService.generateClaimItems(
      subCategory,
      extractedData,
      wizardData,
    );

    const preflightedItems = generatedItems.map((item, sourceIndex) => ({
      item,
      sourceIndex,
      itemType: this.mapItemType(item.type),
    }));
    const prepared: Array<{ data: Record<string, any>; sourceIndex: number; sourceType: unknown }> = [];

    for (const { item, sourceIndex, itemType } of preflightedItems) {
      // Sadece zorunlu veya tutarı olan kalemleri oluştur
      if (!item.required && !item.amount) continue;

      const amount = item.amount ?? 0;

      prepared.push({
        sourceIndex,
        sourceType: item.type,
        data: {
          tenantId,
          caseId,
          itemType,
          ...claimItemCreationAmounts(amount),
          currency: item.currency || 'TRY',
          dueDate: item.dueDate ? new Date(item.dueDate) : null,
          description: item.label,
          isCalculated: item.isCalculated,
          calculatedAt: item.isCalculated ? new Date() : null,
          interestType: item.interestRule?.interestType,
          interestRate: item.interestRule?.annualRate,
          sortOrder: prepared.length + 1,
        },
      });
    }

    return prepared;
  }

  /**
   * K3 — insan tarafından istenen ÇOKLU kalem üretiminin kabul kapısı. Her kalem `createFromUser` ile AYNI
   * insan yazma kapısından geçer (reddedilen ilk kalemde durur); hiçbir kalem yazılmaz. Kalem yoksa aktörün
   * dosya düzeyi yetkisi yine sorulur. Kapı onay gerektirdiğini söylerse, insan CREATE'inin mevcut politikası
   * gereği oluşum (formation) bağlamı istenir — `createFromUser` ile birebir aynı sonuç.
   */
  private async assertHumanGeneratedCreatesAdmissible(
    tenantId: string,
    actorUserId: string,
    caseId: string,
    items: Array<Record<string, any>>,
  ): Promise<ClaimItemMutationResult> {
    const payloads = items.length > 0 ? items : [{ tenantId, caseId }];
    for (const item of payloads) {
      const payload = this.normalizePatchForIntent(this.stripUndefined({ ...item }));
      const gateResult = await this.requireClaimItemWriterRouter().evaluateHuman({
        operation: 'CREATE',
        tenantId,
        caseId,
        actorUserId,
        payload,
        currency: String(item.currency ?? 'TRY'),
      });
      this.assertApprovalRequired(gateResult);
    }
    if (items.length === 0) {
      return { applied: false, approvalRequired: false, data: [] };
    }
    throwClaimItemFormationContextRequired();
  }

  // Item type mapping
  private mapItemType(type: unknown): string {
    const mapping: Record<string, string> = {
      'PRINCIPAL': 'PRINCIPAL',
      'ACCRUED_INTEREST': 'PRE_INTEREST',
      'PENALTY': 'PENALTY',
      'COMMISSION': 'EXPENSE',
      'FEE': 'FEE',
      'ATTORNEY_FEE': 'ATTORNEY_FEE',
    };
    if (typeof type !== 'string' || type.trim().length === 0 || !mapping[type]) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_COMPONENT',
        message: 'Rule Engine component is not supported.',
      });
    }
    return mapping[type];
  }

  // Dosyayı doğrula (kural motoru ile)
  async validateWithRuleEngine(
    tenantId: string,
    caseId: string,
    caseType: string,
    subCategory: string,
    extractedData: Record<string, any> = {},
    wizardData: Record<string, any> = {},
    recoveryHidden = false,
  ) {
    if (!this.claimEngineService) {
      return { isValid: true, errors: [], warnings: [] };
    }

    // Mevcut alacak kalemlerini al
    const items = await (this.prisma as any).claimItem.findMany({
      where: { tenantId, caseId, status: claimStatusFilter(recoveryHidden) },
    });

    const claimItems = items.map((item: any) => ({ type: item.itemType }));

    return this.claimEngineService.validateCase(
      caseType,
      subCategory,
      claimItems,
      extractedData,
      wizardData,
    );
  }

  // Faiz oranını kural motorundan al
  /**
   * @deprecated Faiz oranı için interest-engine/RateProviderService kullanın
   * @throws Error - Her zaman hata fırlatır
   */
  async getInterestRateFromEngine(
    _currency: string,
    _interestType: string,
    _date?: Date,
  ): Promise<number | null> {
    throw new Error(
      '🚫 claim-item.getInterestRateFromEngine() KALDIRILDI. ' +
      'Faiz oranı için RateProviderService kullanın. ' +
      '@see ARCHITECTURE.md'
    );
  }

  /** Çek tazminatı hesapla (kural motoru ile). <remarks>Çağrıldığı yerler: ClaimItemController.calculateCheckPenalty() → POST /claim-items/calculate-check-penalty</remarks> */
  async calculateCheckPenalty(principalAmount: number, customRate?: number): Promise<number> {
    if (!this.claimEngineService) {
      // Kural motoru yokken koddaki sabit bir oran yerine geçmez
      throw penaltyRuleMissing();
    }

    return this.claimEngineService.calculatePenalty(
      'bad_check_compensation',
      principalAmount,
      customRate,
    );
  }

  private async applyLowImpactMetadataUpdate(
    tenantId: string,
    actorUserId: string,
    id: string,
    patch: ClaimItemPatch,
  ) {
    const data = this.pickLowImpactUpdateData(patch);
    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Metadata güncellemesi için desteklenen alan yok.');
    }

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.claimItem.findFirst({
        where: { id, tenantId },
      });
      if (!existing) {
        throw new NotFoundException('Alacak kalemi bulunamadı');
      }
      // Soru 61 (A): "tahsil edildi" kalem değişmez; değişiklik denemesi tahsilatın bittiğini ele verirdi, iki durumda da aynı ret.
      if (isDemandedClaim(existing.status)) {
        await assertClientFinanceVisible(tx, tenantId, actorUserId, { cases: { id: existing.caseId } });
      }

      assertClaimItemLifecycleMutation(existing.status, data);

      const gateResult = await this.requireClaimItemWriterRouter().evaluateHuman(
        {
          operation: 'UPDATE',
          tenantId,
          caseId: existing.caseId,
          actorUserId,
          claimItemId: id,
          payload: patch,
          currency: existing.currency,
        },
        tx,
      );
      this.assertDirectAllowed(gateResult);
      assertMinimumRecoveryReferenceKept(existing.referenceNo, data);

      // Dosya kilidi kalem satırından ÖNCE (bkz. lockClaimItemCaseBeforeWrite): onay yürütmeleriyle aynı sıra.
      await lockClaimItemCaseBeforeWrite(tx, existing.caseId);
      const updated = await tx.claimItem.update({
        where: { id },
        data,
      });

      const occurredAt = new Date().toISOString();
      const envelope = buildCanonicalWriteEnvelopeV1({
        tenantId,
        caseId: existing.caseId,
        target: { aggregateType: 'ClaimItem' as const, aggregateId: id },
        actor: { type: 'HUMAN', userId: actorUserId },
        correlationId: `claim-item-direct:${id}`,
        idempotencyKey: `claim-item-direct-update:${id}:${stableJsonHash({ data, occurredAt })}`,
        occurredAt,
        effectiveAt: occurredAt,
        source: {
          sourceType: 'USER_COMMAND',
          sourceId: id,
          evidenceRefs: [`user:${actorUserId}`, `claim-item:${id}`],
        },
        authority: { policyRef: CLAIM_ITEM_HUMAN_WRITE_POLICY_REF },
        currency: existing.currency,
      });
      await appendClaimItemContinuity({
        tx,
        domainEventIngest: this.domainEventIngest,
        envelope,
        operation: 'UPDATE',
        before: existing as ClaimItemLifecycleRecord,
        after: updated as ClaimItemLifecycleRecord,
        auditAction: 'CLAIM_ITEM_METADATA_UPDATED',
        auditUserId: actorUserId,
        auditSource: 'USER_DIRECT_METADATA_EDIT',
        approvalRequired: false,
      });

      return updated;
    });
  }

  private requireClaimItemWriterRouter(): ClaimItemWriterRouterService {
    if (!this.claimItemWriterRouter) {
      throw new ConflictException('ClaimItem writer routing dependency is not available.');
    }
    return this.claimItemWriterRouter;
  }

  private assertApprovalRequired(result: ClaimItemWriteGateResult): void {
    if (result.outcome === 'DENIED') {
      throw new ForbiddenException(`ClaimItem write denied: ${result.reasonCode}`);
    }
    if (result.outcome !== 'OFFICE_APPROVAL_REQUIRED') {
      throw new ConflictException('ClaimItem high-impact command did not require OfficeApproval.');
    }
  }

  private assertDirectAllowed(result: ClaimItemWriteGateResult): void {
    if (result.outcome === 'DENIED') {
      throw new ForbiddenException(`ClaimItem write denied: ${result.reasonCode}`);
    }
    if (result.outcome !== 'DIRECT_ALLOWED' || result.actorType !== 'HUMAN') {
      throw new ConflictException('ClaimItem low-impact command was not directly authorized.');
    }
  }

  private async createHighImpactApprovalRequest(
    input: {
      tenantId: string;
      actorUserId: string;
      targetType: string;
      targetRef: string;
      intent: ClaimItemHighImpactSavedIntent;
      idempotencyKey: string;
    },
    database?: Prisma.TransactionClient,
  ) {
    if (!this.officeApproval) {
      throw new ConflictException('ClaimItem approval dependency is not available.');
    }

    // Çağıranın transaction'ı verildiyse talep ONUN içinde açılır (aynı kilit, aynı denetimler); yoksa kendi işleminde.
    const run = async (tx: Prisma.TransactionClient) => {
      // Serialize only this ClaimItem approval key. A unique violation inside PostgreSQL's
      // transaction cannot be reconciled by querying the already-aborted transaction.
      const requestLock = `claim-item-approval:${input.tenantId}:${input.idempotencyKey}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${requestLock}, 0))`;
      const existing = await tx.officeApprovalRequest.findUnique({
        where: { tenantId_idempotencyKey: { tenantId: input.tenantId, idempotencyKey: input.idempotencyKey } },
      });
      if (existing?.status === OfficeApprovalStatus.PENDING_APPROVAL && existing.payloadHash !== stableJsonHash(input.intent)) {
        throw new ConflictException('Bu ClaimItem için farklı içerikli bekleyen bir onay talebi zaten var.');
      }
      if (input.intent.operation !== 'CREATE' && input.intent.claimItemId) {
        await assertPaidItemCaseOpen(tx, { tenantId: input.tenantId, userId: input.actorUserId }, { id: input.intent.claimItemId, caseId: input.intent.caseId },
          input.intent.proposedPatch as Record<string, unknown>, false);
      }
      if (input.intent.operation === 'UPDATE') {
        await assertStoredCaseClaimCurrency(tx, input.tenantId, input.intent.caseId,
          input.intent.proposedPatch.currency === undefined ? input.intent.currentSnapshot?.currency : input.intent.proposedPatch.currency);
      }
      return this.officeApproval!.createPendingRequestInTransaction({
        tenantId: input.tenantId,
        actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
        targetType: input.targetType,
        targetRef: input.targetRef,
        requesterUserId: input.actorUserId,
        savedIntent: input.intent,
        idempotencyKey: input.idempotencyKey,
        reason: input.intent.reason,
      }, tx);
    };
    return database ? run(database) : this.prisma.$transaction(run);
  }

  private buildCreatePatch(dto: CreateClaimItemDto, actorUserId: string): ClaimItemPatch {
    return this.normalizePatchForIntent(
      this.normalizeInterestPatch(this.stripUndefined({ ...dto }), null, actorUserId),
    );
  }

  private normalizeInterestPatch(
    patch: ClaimItemPatch,
    current: Record<string, any> | null,
    actorUserId?: string,
  ): ClaimItemPatch {
    const interestFields = [
      'interestTypeCode',
      'interestType',
      'interestRate',
      'interestAccrualStatus',
      'noInterestReason',
      'interestStartDate',
      'interestEndDate',
      'interestStartDateProvenance',
    ];
    if (!interestFields.some((field) => Object.prototype.hasOwnProperty.call(patch, field))) {
      return patch;
    }

    const richExplicit = Object.prototype.hasOwnProperty.call(patch, 'interestTypeCode');
    const legacyExplicit = Object.prototype.hasOwnProperty.call(patch, 'interestType');
    const explicitNoInterest = patch.interestAccrualStatus === 'NO_INTEREST';
    if (explicitNoInterest && !actorUserId) {
      throw new BadRequestException('NO_INTEREST aktörü authenticated server context üzerinden zorunludur.');
    }

    const normalized = normalizeInterestWriteIntent({
      interestTypeCode: richExplicit ? patch.interestTypeCode as any : current?.interestTypeCode,
      legacyInterestType: legacyExplicit
        ? patch.interestType as string | null
        : richExplicit
          ? undefined
          : current?.interestType,
      interestRate: explicitNoInterest && !Object.prototype.hasOwnProperty.call(patch, 'interestRate')
        ? null
        : Object.prototype.hasOwnProperty.call(patch, 'interestRate')
          ? patch.interestRate
        : current?.interestRate == null
          ? current?.interestRate
          : Number(current.interestRate),
      explicitNoInterest,
      noInterestReason: patch.noInterestReason as string | null | undefined,
    });

    // Oranı resmî tablodan okunan türde kalemde oran saklanmaz; yazılan oran sessizce düşmez
    if (normalized.mode === 'VARIABLE' && actorUserId && patch.interestRate != null) {
      throw new BadRequestException({
        code: 'FAIZ_ORANI_KAYDEDILEMEZ',
        message: 'Yazdığınız faiz oranı kaydedilmedi: bu faiz türünün oranı resmî oran tablosundan okunur, alacak kaleminde saklanmaz. Oranı boş bırakın ya da sözleşme / sabit oranlı bir tür seçin.',
      });
    }

    let result: ClaimItemPatch;
    if (normalized.mode === 'OMITTED') {
      if (patch.interestAccrualStatus === 'UNKNOWN') {
        result = {
          ...patch,
          interestTypeCode: null,
          interestType: null,
          interestRate: null,
          noInterestReason: null,
          noInterestConfirmedById: null,
          noInterestConfirmedAt: null,
        };
      } else {
        result = patch;
      }
    } else if (normalized.mode === 'NO_INTEREST') {
      result = {
        ...patch,
        ...interestWriteData(normalized),
        noInterestReason: normalized.noInterestReason,
        noInterestConfirmedById: actorUserId,
      };
    } else {
      result = {
        ...patch,
        ...interestWriteData(normalized),
        ...(patch.interestAccrualStatus === undefined ? {} : { interestAccrualStatus: patch.interestAccrualStatus }),
        noInterestReason: null,
        noInterestConfirmedById: null,
        noInterestConfirmedAt: null,
      };
    }

    const effective = (field: string) => Object.prototype.hasOwnProperty.call(result, field)
      ? result[field]
      : current?.[field];
    validateInterestAccrualState(
      {
        interestAccrualStatus: String(effective('interestAccrualStatus') ?? 'UNKNOWN'),
        interestType: effective('interestType') as string | null | undefined,
        interestTypeCode: effective('interestTypeCode') as string | null | undefined,
        interestRate: effective('interestRate') == null ? effective('interestRate') as null | undefined : Number(effective('interestRate')),
        interestStartDate: effective('interestStartDate') as string | null | undefined,
        interestStartDateProvenance: effective('interestStartDateProvenance') as string | null | undefined,
        noInterestReason: effective('noInterestReason') as string | null | undefined,
        noInterestConfirmedById: effective('noInterestConfirmedById') as string | null | undefined,
      },
      explicitNoInterest,
    );
    return result;
  }

  /**
   * `noInterestConfirmedAt` sunucu-türetimli zaman damgasıdır; kullanıcı niyeti veya kapı yükü değildir.
   * Onay senkronu (OfficeApprovalDomainSyncService.buildClaimItemUpdateData) bu değeri yamadan OKUMAZ:
   * NO_INTEREST → onay anı, UNKNOWN/ACCRUES → null olarak kendisi türetir. normalizeInterestPatch'in eklediği
   * değer yamada kalınca kapının UPDATE alan süzgeci (CLAIM_ITEM_*_USER_FIELDS) UNSUPPORTED_UPDATE_FIELD
   * üretip her ACCRUES/UNKNOWN faiz yamasını reddettiriyordu.
   *
   * Yalnız SUNUCUNUN eklediği alan ayrılır: kullanıcı yamasında (userPatch) bulunan alan asla sessizce
   * silinmez; niyette kalır ve kapı onu UNSUPPORTED_UPDATE_FIELD ile reddeder (ret sözleşmesi korunur).
   * Kapı politikası GENİŞLETİLMEZ.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - ClaimItemService.updateFromUser() → PUT /claim-items/:id ve SummaryEngineService.updateDemandedAmount().
   * /// </remarks>
   */
  private omitServerDerivedInterestFields(userPatch: ClaimItemPatch, normalized: ClaimItemPatch): ClaimItemPatch {
    if (Object.prototype.hasOwnProperty.call(userPatch, 'noInterestConfirmedAt')) return normalized;
    const intentPatch = { ...normalized };
    delete intentPatch.noInterestConfirmedAt;
    return intentPatch;
  }

  private hasNoInterestDeclaration(item: Record<string, any>): boolean {
    return item.noInterestReason != null || item.noInterestConfirmedById != null || item.noInterestConfirmedAt != null;
  }

  private pickLowImpactUpdateData(patch: ClaimItemPatch): Record<string, unknown> {
    const updateData: Record<string, unknown> = {};
    if (patch.description !== undefined) updateData.description = patch.description;
    if (patch.referenceNo !== undefined) updateData.referenceNo = patch.referenceNo;
    if (patch.sortOrder !== undefined) updateData.sortOrder = patch.sortOrder;
    return updateData;
  }

  /** Yazımdan sonraki etkin tür + etkin vekâlet ücreti kaynağı uyumlu olmalı (tür değişip kaynak kalırsa da 400). */
  private assertAttorneyFeeBasisInvariant(existing: any, dto: Partial<UpdateClaimItemDto>): void {
    const patch = this.stripUndefined(dto as Record<string, unknown>);
    assertAttorneyFeeBasisMatchesItemType(
      effectiveField(patch, existing, 'itemType'),
      effectiveField(patch, existing, 'attorneyFeeBasis'),
    );
    assertCommissionBasisMatchesItemType(effectiveField(patch, existing, 'itemType'), effectiveField(patch, existing, 'commissionBasis'));
    assertNafakaClaimChange(existing.nafakaPeriodKey, {
      itemType: effectiveField(patch, existing, 'itemType'), currency: effectiveField(patch, existing, 'currency'),
      dueDate: effectiveField(patch, existing, 'dueDate'), interestStartDate: effectiveField(patch, existing, 'interestStartDate'),
    });
  }

  /**
   * Oran çizelgesi ve ödeme çevrimi: motorun okuduğu kuralla denetlenir, kanonik biçimde talebe yazılır; boş dizi kaydı
   * kaldırır. Çevrilecek ödeme aynı dosyanın geçerli bir kaydı olmalıdır.
   *
   * <remarks>Çağrıldığı yerler: updateFromUser() → PUT /claim-items/:id</remarks>
   */
  private async normalizeRateRecords(tenantId: string, existing: any, patch: Record<string, unknown>, database?: Prisma.TransactionClient): Promise<void> {
    const currency = String(patch.currency ?? existing.currency);
    if (currency !== existing.currency && (existing.interestRateSchedule || existing.paymentConversions)) {
      throw new BadRequestException('Oran çizelgesi ya da ödeme çevrimi yazılı alacağın para birimi değiştirilemez; önce bu kayıtları kaldırın.');
    }
    try {
      if ('interestRateSchedule' in patch) {
        const rows = parseClaimRateSchedule(patch.interestRateSchedule, currency);
        patch.interestRateSchedule = rows.length > 0 ? rows : null;
      }
      if ('interestRateSchedule' in patch || 'interestTypeCode' in patch) {
        const schedule = ('interestRateSchedule' in patch ? patch.interestRateSchedule : existing.interestRateSchedule) as Array<{ kind?: string }> | null;
        const type = String(('interestTypeCode' in patch ? patch.interestTypeCode : existing.interestTypeCode) ?? '') as InterestTypeCode;
        if (schedule?.length && schedule.some((row) => row.kind === 'MEVDUAT_BANKA') !== isTlDeposit(type)) {
          throw new ClaimRateRecordError('TL mevduat banka yazısı yalnız TL mevduat faizi türünde yazılır ve o türde başka oran yazılmaz. Önce faiz türünü ya da oran çizelgesini düzeltin.');
        }
      }
      if ('paymentConversions' in patch) {
        const rows = parsePaymentConversions(patch.paymentConversions, currency);
        for (const row of rows) {
          const payment = await this.findCasePayment(database ?? this.prisma, tenantId, existing.caseId, row.paymentId);
          if (!payment || payment.currency !== row.paymentCurrency) {
            throw new ClaimRateRecordError(`Çevrilecek ${row.paymentCurrency} ödeme bu dosyada bulunamadı.`);
          }
          if (payment.rateOwnedByCollection) throw new ClaimRateRecordError('Bu tahsilatın kuru alacak kaleminden değil, dosya sayfasının Ödemeler bölümünden yazılır.');
          if (row.rateDate > payment.date) throw new ClaimRateRecordError('Kur günü ödeme gününden sonra olamaz.');
          row.paymentId = payment.id;
          row.paymentDate = payment.date;
          row.paymentAmount = payment.amount;
        }
        // Aynı ödeme bir satırda tahsilat, öbüründe defter kimliğiyle seçilmiş olabilir
        if (new Set(rows.map((row) => row.paymentId)).size !== rows.length) throw new ClaimRateRecordError('Aynı ödeme için birden çok kur yazılmış.');
        patch.paymentConversions = rows.length > 0 ? rows : null;
      }
      if ('ttk1530Terms' in patch) patch.ttk1530Terms = parseTtk1530Terms(patch.ttk1530Terms);
      if ('judgmentInterestSource' in patch) {
        patch.judgmentInterestSource = String(patch.judgmentInterestSource ?? '').trim() ? reference(patch.judgmentInterestSource) : null;
      }
    } catch (error) {
      if (error instanceof ClaimRateRecordError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  /** Hesap motoru defter kaydı olan ödemeyi defter kimliğiyle tanır; ekrandan gelen tahsilat kimliği ona çevrilir. */
  private async findCasePayment(db: any, tenantId: string, caseId: string, id: string): Promise<{ id: string; currency: string; date: string; amount: number; rateOwnedByCollection: boolean } | null> {
    const entries = await db.ledgerEntry.findMany({
      where: { tenantId, caseId, OR: [{ id }, { collectionId: id, entryType: 'PAYMENT', status: 'CONFIRMED' }] },
      select: { id: true, currency: true, amount: true, entryDate: true, effectiveDate: true, collection: { select: { currency: true } } },
      take: 2,
    });
    if (entries.length > 1) throw new ClaimRateRecordError('Bu tahsilatın birden çok defter kaydı var; önce tahsilat kayıtlarını düzeltin.');
    const ledger = entries[0];
    const row = ledger ?? (await db.collection.findFirst({ where: { id, tenantId, caseId, cancelledAt: null }, select: { currency: true, amount: true, date: true, allocationHold: { select: { status: true, metadata: true } } } }));
    if (!row) return null;
    const hold = ledger ? null : row.allocationHold;
    const rateOwnedByCollection = Boolean(ledger?.collection?.currency && ledger.collection.currency !== ledger.currency) || (hold?.status === 'HELD' && isPaymentRatePending(hold));
    return { rateOwnedByCollection, id: ledger?.id ?? id, currency: row.currency, amount: Number(row.amount), date: turkeyCalendarDate(ledger ? (row.effectiveDate ?? row.entryDate) : row.date) };
  }

  private assertUpdateInvariants(existing: any, dto: Partial<UpdateClaimItemDto>): void {
    this.assertNoNewOtherAdmission(existing, dto.itemType);
    this.assertAttorneyFeeBasisInvariant(existing, dto);
    const collected = Number(existing.collectedAmount) || 0;
    if (dto.amount !== undefined && Number(dto.amount) < collected) {
      throw new BadRequestException(`Tutar tahsil edilen tutardan (${collected}) düşük olamaz.`);
    }
    if (collected > 0 && dto.itemType && dto.itemType !== existing.itemType) {
      throw new BadRequestException('Tahsilat yapılmış kalemde kalem tipi (itemType) değiştirilemez.');
    }
  }

  private assertNoNewOtherAdmission(existing: any, requestedItemType: unknown): void {
    if (requestedItemType === undefined) return;
    if (
      requestedItemType === null ||
      (typeof requestedItemType === 'string' && requestedItemType.trim() === '') ||
      !Object.values(ClaimItemType).includes(requestedItemType as ClaimItemType) ||
      requestedItemType === ClaimItemType.OTHER ||
      existing.itemType === ClaimItemType.OTHER
    ) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_COMPONENT',
        message: 'Claim component is not supported.',
      });
    }
  }

  /**
   * Seçimlik sorumluluk (karar günlüğü 2026-11-15): etkin sorumluluk seçimi olan kalemde `isAllDebtorsLiable` /
   * `liableDebtorIds` eski yoldan DEĞİŞTİRİLEMEZ — bu alanlar seçimin izdüşümüdür; doğrudan yama seçimle çelişen bir
   * mahsup kapsamı üretirdi. Sorumluluk yalnız sorumluluk seçimi işlemiyle değişir.
   */
  private async assertNoActiveLiabilitySelectionForLegacyPatch(
    tenantId: string,
    claimItemId: string,
    patch: ClaimItemPatch,
    database?: Prisma.TransactionClient,
  ): Promise<void> {
    const touchesLiability =
      Object.prototype.hasOwnProperty.call(patch, 'isAllDebtorsLiable') ||
      Object.prototype.hasOwnProperty.call(patch, 'liableDebtorIds');
    if (!touchesLiability) return;
    const activeSelection = await (database ?? this.prisma).claimItemLiabilitySet.findFirst({
      where: { claimItemId, tenantId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (activeSelection) {
      throw new ConflictException({
        code: 'CLAIM_ITEM_LIABILITY_SELECTION_ACTIVE',
        message:
          'Bu kalemde etkin borçlu sorumluluğu seçimi var; sorumluluk alanları yalnız sorumluluk seçimi işlemiyle değiştirilebilir.',
      });
    }
  }

  private hasHighImpactField(patch: ClaimItemPatch): boolean {
    return Object.keys(patch).some((field) => this.isHighImpactField(field));
  }

  private isLowImpactField(field: string): boolean {
    return (CLAIM_ITEM_LOW_IMPACT_USER_FIELDS as readonly string[]).includes(field);
  }

  private isHighImpactField(field: string): boolean {
    return (CLAIM_ITEM_HIGH_IMPACT_USER_FIELDS as readonly string[]).includes(field);
  }

  private stripUndefined(input: Record<string, unknown>): ClaimItemPatch {
    return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
  }

  private normalizePatchForIntent(input: ClaimItemPatch): ClaimItemPatch {
    return Object.fromEntries(
      Object.entries(input).map(([key, value]) => [
        key,
        value instanceof Date ? value.toISOString() : value,
      ]),
    );
  }

  private snapshotClaimItem(item: any): Record<string, unknown> {
    return {
      id: item.id,
      tenantId: item.tenantId,
      caseId: item.caseId,
      itemType: item.itemType,
      amount: this.toSnapshotScalar(item.amount),
      originalAmount: this.toSnapshotScalar(item.originalAmount),
      demandedAmount: this.toSnapshotScalar(item.demandedAmount),
      collectedAmount: this.toSnapshotScalar(item.collectedAmount),
      currency: item.currency,
      interestType: item.interestType ?? null,
      interestTypeCode: item.interestTypeCode ?? null,
      interestRate: this.toSnapshotScalar(item.interestRate),
      interestStartDate: this.toSnapshotDate(item.interestStartDate),
      interestEndDate: this.toSnapshotDate(item.interestEndDate),
      dueDate: this.toSnapshotDate(item.dueDate),
      interestAccrualStatus: item.interestAccrualStatus ?? null,
      interestStartDateProvenance: item.interestStartDateProvenance ?? null,
      attorneyFeeBasis: item.attorneyFeeBasis ?? null,
      commissionBasis: item.commissionBasis ?? null,
      interestRateSchedule: item.interestRateSchedule ?? null,
      paymentConversions: item.paymentConversions ?? null,
      // Yalnız doluysa: bu alan eklenmeden önce açılmış taleplerin görüntüsü aynı kalır
      ...(item.ttk1530Terms == null ? {} : { ttk1530Terms: item.ttk1530Terms }),
      ...(item.interestChoice == null ? {} : { interestChoice: item.interestChoice }),
      ...(item.judgmentInterestSource == null ? {} : { judgmentInterestSource: item.judgmentInterestSource }),
      issueDate: this.toSnapshotDate(item.issueDate),
      issueDateSource: issueDateSourceOf(item.metadata),
      noInterestReason: item.noInterestReason ?? null,
      noInterestConfirmedById: item.noInterestConfirmedById ?? null,
      noInterestConfirmedAt: this.toSnapshotDate(item.noInterestConfirmedAt),
      isAllDebtorsLiable: item.isAllDebtorsLiable,
      liableDebtorIds: Array.isArray(item.liableDebtorIds) ? [...item.liableDebtorIds] : [],
      status: item.status,
      description: item.description ?? null,
      referenceNo: item.referenceNo ?? null,
      sortOrder: item.sortOrder ?? 0,
      updatedAt: this.toSnapshotDate(item.updatedAt),
    };
  }

  private toSnapshotScalar(value: unknown): string | number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return value;
    return String(value);
  }

  private toSnapshotDate(value: unknown): string | null {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString();
    return String(value);
  }

}

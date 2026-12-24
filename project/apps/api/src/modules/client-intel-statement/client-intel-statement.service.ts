import { Injectable, NotFoundException, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { ClientIntelStatus, Prisma } from '@prisma/client';
import {
  CreateClientIntelStatementDto,
  SupersedeClientIntelStatementDto,
} from './dto/client-intel-statement.dto';
import { AuditService } from '../audit/audit.service';
import { writableDebtorWhere } from '../debtor/debtor-case-view-scope.guard';
import { OfficeApprovalService } from '../office-approval/office-approval.service';

/**
 * Müvekkil İstihbarat Beyanı servisi (Faz 4.0).
 *
 * Yalnız YUMUŞAK istihbarat (gelir/ticari/aile/dijital/tahsilat-beyanı/strateji).
 * Adres → DebtorAddress(source=CLIENT), varlık → Asset, iletişim → Debtor: BU SERVİSE GİRMEZ.
 *
 * İLKELER (Faz 1):
 * - source=CLIENT_DECLARATION, confidence=DECLARED (default'lar).
 * - Append-only: value/category/label create sonrası değişmez. Düzeltme = supersede.
 * - Yanlış çıkan SİLİNMEZ: RETRACTED / FALSE_POSITIVE (delil izi).
 * - Servis content update/delete metodu SUNMAZ; PATCH/PUT/DELETE route yok.
 * - Multitenant: tüm okuma/yazma tenantId ile filtrelenir; FK hedefleri aynı tenant doğrulanır.
 * - Party / IR-0 / cross-case YOK.
 */
@Injectable()
export class ClientIntelStatementService {
  // I1A: OfficeApprovalService retract/falsePositive/supersede capability-gate için
  // (LawyerService.assertCanManageLawyerLifecycle ile birebir desen). AuditService @Global.
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private officeApproval: OfficeApprovalService,
  ) {}

  /**
   * I1A (owner-locked 2026-07-02) — beyanı geri alma/yanlış-çıktı/düzeltme yetkiyi değiştiren
   * otorite-eylemleridir (bu domainin "silme" karşılığı). ClientService/LawyerService/PoaService/
   * CaseDebtorService ile BİREBİR desen (reuse, yeni altyapı YOK): PARTNER veya
   * canApproveOfficeActions=true delege avukat. create() BU KAPSAM DIŞI (owner kararı).
   */
  private async assertCanManageClientIntelStatementLifecycle(
    userId: string | undefined,
    tenantId: string,
  ): Promise<void> {
    if (!userId || !(await this.officeApproval.isApproverEligible(userId, tenantId))) {
      throw new ForbiddenException(
        'İstihbarat beyanının durumunu değiştirme yetkiniz yok (PARTNER veya yetkilendirilmiş avukat gerekir)',
      );
    }
  }

  /**
   * Yeni beyan oluştur (ACTIVE).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntelStatementController.create() → POST /client-intel-statements/case/:caseId
   * - (Faz 4.6) intake promote → onaylı yumuşak-istihbarat alanını buraya yazacak (henüz yok)
   * </remarks>
   */
  async create(
    tenantId: string, caseId: string, userId: string, dto: CreateClientIntelStatementDto, visibleCase?: Prisma.CaseWhereInput,
  ) {
    const caseItem = await this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } });
    if (!caseItem) throw new NotFoundException('Takip bulunamadı');

    const debtor = await this.prisma.debtor.findFirst({ where: { id: dto.debtorId, ...(visibleCase ? writableDebtorWhere(tenantId, visibleCase) : { tenantId }) }, select: { id: true } });
    if (!debtor) throw new NotFoundException('Borçlu bulunamadı');

    // 40-2: debtor↔case ilişkisi SOFT — bulunamasa da kayıt reddedilmez (cross-case yok, esnek bağ).

    return this.prisma.clientIntelStatement.create({
      data: {
        tenantId,
        caseId,
        debtorId: dto.debtorId,
        category: dto.category,
        label: dto.label ?? null,
        value: dto.value,
        note: dto.note ?? null,
        status: ClientIntelStatus.ACTIVE,
        createdById: userId,
      },
    });
  }

  /**
   * Müvekkil beyanını geri al (ACTIVE → RETRACTED). Silinmez.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntelStatementController.retract() → POST /client-intel-statements/:id/retract
   * </remarks>
   */
  async retract(tenantId: string, id: string, userId: string, note?: string) {
    return this.revoke(tenantId, id, userId, ClientIntelStatus.RETRACTED, note);
  }

  /**
   * Beyan yanlış çıktı (ACTIVE → FALSE_POSITIVE). Silinmez.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntelStatementController.falsePositive() → POST /client-intel-statements/:id/false-positive
   * </remarks>
   */
  async falsePositive(tenantId: string, id: string, userId: string, note?: string) {
    return this.revoke(tenantId, id, userId, ClientIntelStatus.FALSE_POSITIVE, note);
  }

  /**
   * Düzeltme: eskisini SUPERSEDED yap, yeni ACTIVE beyan üret (tek transaction).
   * Eski kaydın içeriği DEĞİŞMEZ.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntelStatementController.supersede() → POST /client-intel-statements/:id/supersede
   * </remarks>
   */
  async supersede(tenantId: string, id: string, userId: string, dto: SupersedeClientIntelStatementDto) {
    const old = await this.findOwned(tenantId, id);
    if (old.status !== ClientIntelStatus.ACTIVE) {
      throw new BadRequestException(`Yalnız ACTIVE beyan supersede edilebilir (durum: ${old.status})`);
    }

    // I1A: supersede yetkisi — transaction'dan ÖNCE (yetkisiz aktör hiçbir yazma yapmaz).
    await this.assertCanManageClientIntelStatementLifecycle(userId, tenantId);

    return this.prisma.$transaction(async (tx) => {
      const fresh = await tx.clientIntelStatement.create({
        data: {
          tenantId,
          caseId: old.caseId,
          debtorId: old.debtorId,
          category: old.category,
          label: dto.label ?? old.label,
          value: dto.value,
          note: dto.note ?? null,
          status: ClientIntelStatus.ACTIVE,
          createdById: userId,
        },
      });
      await tx.clientIntelStatement.update({
        where: { id: old.id, tenantId, status: ClientIntelStatus.ACTIVE },
        data: {
          status: ClientIntelStatus.SUPERSEDED,
          supersededById: fresh.id,
          supersededAt: new Date(),
        },
      }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new ConflictException('Beyan başka bir işlem tarafından değiştirildi. Kaydı yenileyin.');
        }
        throw error;
      });

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_INTEL_STATEMENT_SUPERSEDE',
        entityType: 'CLIENT_INTEL_STATEMENT',
        entityId: old.id,
        userId,
        oldValues: old,
        newValues: { status: ClientIntelStatus.SUPERSEDED, supersededById: fresh.id, newStatementId: fresh.id },
      });

      return fresh;
    });
  }

  /**
   * Dosya bazlı liste (default ACTIVE).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntelStatementController.listByCase() → GET /client-intel-statements/case/:caseId?status=
   * </remarks>
   */
  async listByCase(tenantId: string, caseId: string, status?: ClientIntelStatus) {
    return this.prisma.clientIntelStatement.findMany({
      where: { tenantId, caseId, status: status ?? ClientIntelStatus.ACTIVE },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Borçlu bazlı liste (default ACTIVE).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntelStatementController.listByDebtor() → GET /client-intel-statements/debtor/:debtorId?status=
   * </remarks>
   */
  async listByDebtor(tenantId: string, debtorId: string, status?: ClientIntelStatus, caseFilter?: Prisma.CaseWhereInput) {
    // caseFilter (F02 P3 tarama S5): verilirse yalnız bu dosya süzgecine uyan dosyaların beyanları döner.
    return this.prisma.clientIntelStatement.findMany({
      where: { tenantId, debtorId, status: status ?? ClientIntelStatus.ACTIVE, ...(caseFilter ? { case: caseFilter } : {}) },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Tek beyan.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntelStatementController.findOne() → GET /client-intel-statements/:id
   * </remarks>
   */
  async findOne(tenantId: string, id: string) {
    const record = await this.prisma.clientIntelStatement.findFirst({ where: { id, tenantId } });
    if (!record) throw new NotFoundException('İstihbarat beyanı bulunamadı');
    return record;
  }

  // ==================== iç yardımcılar ====================

  private async revoke(tenantId: string, id: string, userId: string, to: ClientIntelStatus, note?: string) {
    const existing = await this.findOwned(tenantId, id);
    if (existing.status !== ClientIntelStatus.ACTIVE) {
      throw new BadRequestException(`Yalnız ACTIVE beyan için bu işlem yapılabilir (durum: ${existing.status})`);
    }

    // I1A: retract/falsePositive ortak yolu — yetki kontrolü transaction'dan ÖNCE.
    await this.assertCanManageClientIntelStatementLifecycle(userId, tenantId);

    const action =
      to === ClientIntelStatus.RETRACTED
        ? 'CLIENT_INTEL_STATEMENT_RETRACT'
        : 'CLIENT_INTEL_STATEMENT_FALSE_POSITIVE';

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.clientIntelStatement.update({
        where: { id, tenantId, status: ClientIntelStatus.ACTIVE },
        data: {
          status: to,
          revokedAt: new Date(),
          revokedById: userId,
          lifecycleNote: note ?? null,
        },
      }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new ConflictException('Beyan başka bir işlem tarafından değiştirildi. Kaydı yenileyin.');
        }
        throw error;
      });

      await this.audit.logInTransaction(tx, {
        tenantId,
        action,
        entityType: 'CLIENT_INTEL_STATEMENT',
        entityId: id,
        userId,
        oldValues: existing,
        newValues: { status: to, revokedById: userId, lifecycleNote: note ?? null },
      });

      return updated;
    });
  }

  private async findOwned(tenantId: string, id: string) {
    const record = await this.prisma.clientIntelStatement.findFirst({
      where: { id, tenantId },
      select: { id: true, status: true, caseId: true, debtorId: true, category: true, label: true },
    });
    if (!record) throw new NotFoundException('İstihbarat beyanı bulunamadı');
    return record;
  }
}

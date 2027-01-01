import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { clientObjectScope } from '../client/client-object-scope';

@Injectable()
export class GroupService {
  constructor(private prisma: PrismaService) {}

  /**
   * clientId yalnız kişinin gördüğü müvekkile bağlanabilir (müvekkil kartının kuralı: görünüm kapsamı + etkin kayıt). Görülmeyen müvekkil,
   * var olmayanla aynı 404'ü alır.
   * <remarks>Çağrıldığı yerler: create(); update().</remarks>
   */
  private async assertClientVisible(tx: Prisma.TransactionClient, tenantId: string, userId: string, clientId: unknown) {
    if (clientId === undefined || clientId === null) return;
    if (typeof clientId !== 'string' || !clientId) throw new BadRequestException('Geçersiz müvekkil');
    const scope = await clientObjectScope(tx, tenantId, userId);
    const client = await tx.client.findFirst({ where: { id: clientId, tenantId, isActive: true, AND: [scope] }, select: { id: true } });
    if (!client) throw new NotFoundException('Müvekkil bulunamadı');
  }

  /**
   * Verilen kimliklerden kişinin kartını görebildikleri (assertClientVisible ile aynı kural). Müvekkil okuyamayan rol (VIEWER) için boştur:
   * grup tanımını okumaya devam eder, müvekkil kimliğini almaz.
   * <remarks>Çağrıldığı yerler: findAll(); hideUnseenClients().</remarks>
   */
  private async visibleClientIds(db: Prisma.TransactionClient, tenantId: string, userId: string, clientIds: string[]): Promise<Set<string>> {
    if (clientIds.length === 0) return new Set();
    try {
      const scope = await clientObjectScope(db, tenantId, userId);
      const rows = await db.client.findMany({ where: { id: { in: clientIds }, tenantId, isActive: true, AND: [scope] }, select: { id: true } });
      return new Set(rows.map((row) => row.id));
    } catch (error) {
      if (error instanceof ForbiddenException) return new Set();
      throw error;
    }
  }

  /**
   * Tanım satırı büro düzeyidir ve kalır; kişinin görmediği müvekkilin kimliği yanıttan çıkarılır. Alan null yapılmaz, hiç yazılmaz:
   * yanıtı aynen geri gönderen kişi görmediği bağı bilmeden kaldırmasın.
   * <remarks>Çağrıldığı yerler: findAll(); findOne(); update().</remarks>
   */
  private async hideUnseenClients<T extends { clientId: string | null }>(db: Prisma.TransactionClient, tenantId: string, userId: string, groups: T[]) {
    const ids = [...new Set(groups.flatMap((group) => (group.clientId ? [group.clientId] : [])))];
    const visible = await this.visibleClientIds(db, tenantId, userId, ids);
    return groups.map((group): Omit<T, 'clientId'> & { clientId?: string | null } => {
      if (!group.clientId || visible.has(group.clientId)) return group;
      const { clientId: _unseen, ...rest } = group;
      return rest;
    });
  }

  /** Çağıranlar: getCaseGroups, assignGroupToCase, removeGroupFromCase. */
  private async assertCaseTenant(tx: Prisma.TransactionClient, tenantId: string, caseId: string) {
    const record = await tx.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } });
    if (!record) throw new NotFoundException('Dosya bulunamadı');
  }

  /** Çağıranlar: delete, assignGroupToCase, removeGroupFromCase, assignGroupsToCases. */
  private async assertGroupTenant(tx: Prisma.TransactionClient, tenantId: string, groupId: string) {
    const group = await tx.groupDefinition.findFirst({ where: { id: groupId, tenantId }, select: { id: true } });
    if (!group) throw new NotFoundException('Grup bulunamadı');
  }

  // Çağıran: GroupController.findAll → GET /groups.
  // Süzgeçteki müvekkil görülmüyorsa var olmayanla aynı yanıt: yalnız büro geneli tanımlar.
  async findAll(tenantId: string, userId: string, clientId?: unknown) {
    if (clientId && typeof clientId !== 'string') throw new BadRequestException('Geçersiz müvekkil');
    const visible = typeof clientId === 'string' && clientId ? [...(await this.visibleClientIds(this.prisma, tenantId, userId, [clientId]))] : null;
    const groups = await this.prisma.groupDefinition.findMany({
      where: {
        tenantId,
        isActive: true,
        ...(visible ? { OR: [{ isGlobal: true }, { clientId: { in: visible } }] } : {}),
      },
      orderBy: { name: 'asc' },
      include: {
        _count: { select: { caseGroups: { where: { case: { tenantId } } } } },
      },
    });
    return this.hideUnseenClients(this.prisma, tenantId, userId, groups);
  }

  // Çağıranlar: GroupController.findOne → GET /groups/:id.
  // `caseFilter` (K-EK-09): gömülü dosya satırları yalnız aktöre görünen dosyalardan; bayrak kapalıyken undefined (bugünkü sorgu).
  async findOne(tenantId: string, userId: string, id: string, caseFilter?: Prisma.CaseWhereInput) {
    const group = await this.prisma.groupDefinition.findFirst({
      where: { id, tenantId },
      include: {
        _count: { select: { caseGroups: { where: { case: { tenantId } } } } },
        caseGroups: {
          where: { case: caseFilter ?? { tenantId } },
          include: {
            case: {
              select: { id: true, fileNumber: true, executionFileNumber: true },
            },
          },
          take: 10,
        },
      },
    });
    if (!group) throw new NotFoundException('Grup bulunamadı');
    return (await this.hideUnseenClients(this.prisma, tenantId, userId, [group]))[0];
  }

  // Çağıran: GroupController.create → POST /groups.
  async create(tenantId: string, userId: string, data: any) {
    return this.prisma.$transaction(async (tx) => {
      await this.assertClientVisible(tx, tenantId, userId, data.clientId);
      return tx.groupDefinition.create({
        data: {
          tenantId,
          createdById: userId,
          name: data.name,
          description: data.description,
          isGlobal: data.isGlobal ?? true,
          clientId: data.clientId,
          color: data.color,
        },
      });
    });
  }


  // Çağıran: GroupController.update → PUT /groups/:id.
  async update(tenantId: string, userId: string, id: string, data: any) {
    return this.prisma.$transaction(async (tx) => {
      await this.assertClientVisible(tx, tenantId, userId, data.clientId);
      const group = await tx.groupDefinition.findFirst({ where: { id, tenantId }, select: { id: true } });
      if (!group) throw new NotFoundException('Grup bulunamadı');
      const updated = await tx.groupDefinition.update({
        where: { id, tenantId },
        data: {
          name: data.name,
          description: data.description,
          isGlobal: data.isGlobal,
          clientId: data.clientId,
          color: data.color,
        },
      });
      return (await this.hideUnseenClients(tx, tenantId, userId, [updated]))[0];
    });
  }

  // Grup sil (soft delete)
  async delete(tenantId: string, id: string) {
    await this.assertGroupTenant(this.prisma, tenantId, id);
    return this.prisma.groupDefinition.update({
      where: { id },
      data: { isActive: false },
    });
  }

  // Çağıran: CaseGroupController.getCaseGroups → GET /cases/:caseId/groups.
  async getCaseGroups(tenantId: string, caseId: string) {
    await this.assertCaseTenant(this.prisma, tenantId, caseId);
    return this.prisma.caseGroup.findMany({
      where: { caseId, case: { tenantId }, group: { tenantId } },
      include: {
        group: { select: { id: true, name: true, color: true, description: true } },
      },
    });
  }

  // Çağıran: CaseGroupController.assignGroup → POST /cases/:caseId/groups/:groupId.
  async assignGroupToCase(tenantId: string, caseId: string, groupId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.assertCaseTenant(tx, tenantId, caseId);
      await this.assertGroupTenant(tx, tenantId, groupId);
      return tx.caseGroup.upsert({
        where: { caseId_groupId: { caseId, groupId } },
        update: {},
        create: { caseId, groupId, assignedById: userId },
      });
    });
  }

  // Çağıran: CaseGroupController.removeGroup → DELETE /cases/:caseId/groups/:groupId.
  async removeGroupFromCase(tenantId: string, caseId: string, groupId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.assertCaseTenant(tx, tenantId, caseId);
      await this.assertGroupTenant(tx, tenantId, groupId);
      return tx.caseGroup.delete({
        where: { caseId_groupId: { caseId, groupId } },
      });
    });
  }

  // Dış çağıranı yok; mevcut toplu atama servis sınırı, tenant bağlamı zorunlu.
  async assignGroupsToCases(tenantId: string, caseIds: string[], groupId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.assertGroupTenant(tx, tenantId, groupId);
      const ids = [...new Set(caseIds)];
      if (ids.some((id) => typeof id !== 'string' || !id)) throw new BadRequestException('Geçersiz dosya');
      const count = await tx.case.count({ where: { tenantId, id: { in: ids } } });
      if (count !== ids.length) throw new NotFoundException('Dosya bulunamadı');
      const data = caseIds.map((caseId) => ({
        caseId,
        groupId,
        assignedById: userId,
      }));
      return tx.caseGroup.createMany({
        data,
        skipDuplicates: true,
      });
    });
  }
}

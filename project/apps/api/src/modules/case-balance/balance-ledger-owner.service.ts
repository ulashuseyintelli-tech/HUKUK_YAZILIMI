import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { sharedCaseAdvanceRefusal } from '../client-settlement/shared-case-advance';
import { loadCaseOwnership, lockCaseOwnership } from '../client-statement/client-statement-case-ownership';
import { advanceLimits, advanceNotes, lockCaseAdvance } from './advance-sufficiency';
import { assertAdvanceActor, clientSelectionRequired, isAdvanceActor, requireLinkedClient } from './balance-ledger-owner';
import type { AssignBalanceLedgerOwnerDto } from './balance-ledger-owner.dto';

const changed = () =>
  new ConflictException({ code: 'BALANCE_LEDGER_OWNER_CHANGED', message: 'Hareketin sahip kaydı bu arada değişti. Listeyi yenileyip güncel kayıtla yeniden deneyin.' });

/**
 * Avans hareketlerinin sahip durumu ve belgeli atama (FINAL R04 K2-A). Defter satırına, bakiyeye, yevmiyeye ve üretilmiş ekstrelere
 * yazmaz. Otomatik ya da toplu atama yolu yoktur.
 */
@Injectable()
export class BalanceLedgerOwnerService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  /**
   * Ortak dosyada `clientId` verilirse yanıt o müvekkile daralır: öteki müvekkilin adı, hareketi, tutarı ve notu yer almaz (K-8).
   * Verilmezse bütün hareketler gelir; onu yalnız sahip atayabilen mali yetkili alır. Tek müvekkilli dosya değişmez.
   * Caller: CaseBalanceController.getOwnership → GET /cases/:caseId/balance/ownership.
   */
  async list(tenantId: string, caseId: string, userId: string, clientId?: string) {
    if (limited) throw readOnlyRefusal(); // kısıtlı profilin sahip tablosunu okuma hakkı yoktur
    const { balance, ownership } = await this.load(this.prisma, tenantId, caseId);
    const only = clientId === undefined ? undefined : requireLinkedClient(ownership, clientId);
    const selectionRequired = clientSelectionRequired(ownership);
    const canWrite = await isAdvanceActor(this.prisma, tenantId, userId);
    if (selectionRequired && !only && !canWrite) throw sharedCaseAdvanceRefusal();
    const narrowed = selectionRequired && !!only;
    const allRows = balance
      ? await this.prisma.balanceLedger.findMany({
          where: { tenantId, caseBalanceId: balance.id },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            id: true, type: true, entryKind: true, amount: true, currency: true, description: true, createdAt: true,
            owners: { orderBy: { version: 'desc' }, select: { id: true, clientId: true, basis: true, version: true, reason: true, documentRef: true, createdById: true, createdAt: true } },
          },
        })
      : [];
    const ownerById = new Map(ownership.ledger.map((row) => [row.id, row]));
    const rows = narrowed
      ? allRows.filter((row) => ownerById.get(row.id)?.clientId === only).map((row) => ({ ...row, owners: row.owners.filter((owner) => owner.clientId === only) }))
      : allRows;
    const clientIds = narrowed ? new Set([only]) : new Set([...ownership.linkedClientIds, ...ownership.ledger.flatMap((row) => row.clientId ?? []), ...rows.flatMap((row) => row.owners.map((o) => o.clientId))]);
    const clients = await this.prisma.client.findMany({
      where: { tenantId, id: { in: [...clientIds] } },
      select: { id: true, displayName: true, name: true, firstName: true, lastName: true, companyName: true },
    });
    /** Karar 20: gider sınırıyla AYNI hesap. Ortak dosya değilse, hesap yoksa ya da toplam üretilemiyorsa alan yazılmaz. */
    const availableAdvance = (clientId: string) => {
      const limits = selectionRequired && balance && ownership.linkedClientIds.has(clientId) ? advanceLimits(ownership, clientId, balance) : null;
      if (!limits) return {};
      const availableAdvanceNote = limits.own && advanceNotes(limits.available, limits.own);
      return { ...(limits.disclosed ? { availableAdvance: limits.disclosed.toFixed(2) } : {}), ...(availableAdvanceNote ? { availableAdvanceNote } : {}) };
    };
    /** Müvekkilin mahsup toplamı (S7, K-5): kullanılabilir avansa eklenmez. Hesabınkinden farklı para birimindeki satır toplanmaz. */
    const offsetInReview = (clientId: string) => {
      const total = rows
        .filter((row) => ownership.dispositionOffsetIds.has(row.id) && ownerById.get(row.id)?.clientId === clientId && row.currency === balance?.currency)
        .reduce((sum, row) => sum.plus(row.amount), new Prisma.Decimal(0));
      return total.gt(0) ? { offsetInReview: total.toFixed(2) } : {};
    };
    // Sahibi belirsiz net eksik (K-1): bugünkü gibi her müvekkilden ayrılır, "incelemede" diye ayrıca gösterilir.
    const [someClient] = ownership.linkedClientIds;
    const shortfall = selectionRequired && balance && someClient ? advanceLimits(ownership, someClient, balance)?.own?.unassignedShortfall : undefined;
    return {
      caseId,
      selectionRequired,
      /** Yalnız seçilen müvekkilin hareketleri: sahip belirleme ve düzeltme bütün hareketlerde yapılır. */
      ...(narrowed ? { narrowed } : {}),
      ...(shortfall?.gt(0) ? { unownedShortfall: shortfall.toFixed(2) } : {}),
      /** Ekran yazım girişlerini buna göre gösterir; yetkiyi yazım uçları ayrıca uygular. */
      canWrite,
      clients: clients.map((c) => ({
        id: c.id,
        name: c.displayName || c.companyName || c.name || [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Adsız müvekkil',
        linked: ownership.linkedClientIds.has(c.id),
        ...availableAdvance(c.id),
        ...offsetInReview(c.id),
      })),
      rows: rows.map(({ owners, ...row }) => {
        // İki okuma arasında yazılmış satır bir sonraki yenilemede çözülür; o ana kadar atanamaz.
        const owner = ownerById.get(row.id) ?? { state: 'SOURCE_UNVERIFIED' as const, clientId: null };
        return { ...row, state: owner.state, clientId: owner.clientId, assignable: !narrowed && (owner.state === 'RECORDED' || owner.state === 'UNDETERMINED'), ...(ownership.dispositionOffsetIds.has(row.id) ? { offsetInReview: true } : {}), history: owners };
      }),
    };
  }

  /** Caller: CaseBalanceController.assignOwner → POST /cases/:caseId/balance/ledger/:ledgerId/owner. */
  async assign(tenantId: string, caseId: string, ledgerId: string, dto: AssignBalanceLedgerOwnerDto, userId: string) {
    const record = await this.prisma.$transaction(async (tx) => {
      await assertAdvanceActor(tx, tenantId, userId);
      // Önce dosya: üretilmekte olan dosya ekstresi bu atamayı ya görür ya da ondan önceki tarihi taşır (K3-A).
      const createdAt = await lockCaseOwnership(tx, tenantId, caseId);
      // Aynı satırın atamaları sıraya girer; (satır, sürüm) tekilliği son savunmadır.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`balance-ledger-owner|${tenantId}|${ledgerId}`}, 0))`;
      // Sahip değişince müvekkilin kullanılabilir avansı da değişir: eş zamanlı gider ya eski ya yeni sahipliği bütün olarak görür.
      await lockCaseAdvance(tx, tenantId, caseId);
      const { ownership } = await this.load(tx, tenantId, caseId);
      const row = ownership.ledger.find((entry) => entry.id === ledgerId);
      if (!row) throw new NotFoundException('Avans hareketi bulunamadı');
      if (row.state !== 'RECORDED' && row.state !== 'UNDETERMINED') {
        throw new ConflictException({
          code: 'BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE',
          message: row.state === 'DERIVED'
            ? 'Bu hareketin müvekkili bağlı olduğu kayıttan (ödeme, masraf talebi ya da dağıtım) belirlenir; elle atanamaz.'
            : 'Bu hareketin bağlı olduğu kayıt bulunamıyor ya da çelişiyor; elle atanamaz.',
        });
      }
      const clientId = requireLinkedClient(ownership, dto.clientId);
      const current = await tx.balanceLedgerOwner.findFirst({ where: { tenantId, balanceLedgerId: ledgerId }, orderBy: { version: 'desc' } });
      if ((dto.supersedesId ?? null) !== (current?.id ?? null)) throw changed();
      if (current?.clientId === clientId) {
        throw new ConflictException({ code: 'BALANCE_LEDGER_OWNER_UNCHANGED', message: 'Hareket zaten bu müvekkile kayıtlı.' });
      }
      const created = await tx.balanceLedgerOwner.create({
        data: {
          tenantId, balanceLedgerId: ledgerId, clientId, basis: 'DOCUMENTED', version: (current?.version ?? 0) + 1, supersedesId: current?.id ?? null,
          reason: dto.reason, documentRef: dto.documentRef, createdById: userId, createdAt,
        },
      });
      await this.audit.logInTransaction(tx, {
        tenantId,
        userId,
        action: current ? 'BALANCE_LEDGER_OWNER_CORRECTED' : 'BALANCE_LEDGER_OWNER_ASSIGNED',
        entityType: 'BalanceLedgerOwner',
        entityId: created.id,
        description: current ? 'Avans hareketinin müvekkili belgeyle düzeltildi' : 'Avans hareketinin müvekkili belgeyle belirlendi',
        metadata: { caseId, balanceLedgerId: ledgerId, clientId, previousClientId: current?.clientId ?? null, version: created.version, reason: dto.reason, documentRef: dto.documentRef },
      });
      return created;
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw changed();
      throw error;
    });
    return { id: record.id, balanceLedgerId: ledgerId, clientId: record.clientId, version: record.version };
  }

  private async load(db: Prisma.TransactionClient, tenantId: string, caseId: string) {
    const balance = await db.caseBalance.findFirst({ where: { tenantId, caseId }, select: { id: true, balance: true, currency: true } });
    const ownership = await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId: balance?.id ?? null });
    if (!ownership) throw new NotFoundException('Dava bulunamadı');
    return { balance, ownership };
  }
}

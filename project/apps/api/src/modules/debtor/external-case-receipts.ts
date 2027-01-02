import { ConflictException, NotFoundException } from '@nestjs/common';
import { CollectionSource, type ExternalCase, ExternalCaseClosureReason, ExternalCaseStatus, Prisma } from '@prisma/client';
import type { AuditService } from '../audit/audit.service';

export const EXTERNAL_CASE_STATUS_TRANSITION_AUDIT_ACTION = 'EXTERNAL_CASE_STATUS_TRANSITIONED' as const;

type Tx = Prisma.TransactionClient;

/** Tahsilatın kaynak kimliği `<haricî dosya>` (eski kayıt) ya da `<haricî dosya>:<makbuz>` biçimindedir. */
export const externalCaseIdOfReceipt = (sourceId: string): string => sourceId.split(':')[0];

/** Haricî dosyadan gelen tahsilatlar (DURUMA bakmaz; iptal edilmişi de içerir). */
export const externalCaseReceiptsWhere = (tenantId: string, externalCaseId: string): Prisma.CollectionWhereInput => ({
  tenantId,
  sourceType: CollectionSource.EXTERNAL_CASE,
  OR: [{ sourceId: externalCaseId }, { sourceId: { startsWith: `${externalCaseId}:` } }],
});

export const EXTERNAL_CASE_HAS_FINANCIAL_MOVEMENT = {
  code: 'EXTERNAL_CASE_HAS_FINANCIAL_MOVEMENT',
  message:
    'Bu dış dosyada tahsilat hareketi var; iptal edilmiş tahsilat da geçmiş sayılır. Mali hareketi olan kayıt kalıcı silinmez. ' +
    'Takibi bittiyse dış dosyayı kapatın; yanlış girilmiş tahsilat varsa onu ana dosyadan iptal ettirin.',
} as const;

/**
 * Tahsilat yazan işlem haricî dosyanın satırını tutar: kalıcı silme bu işlem bitene kadar bekler ve tahsilatı görür. Silme önce davrandıysa
 * tahsilat yazılmaz. `FOR KEY SHARE` aynı haricî dosyaya gelen tahsilatları birbirine bekletmez. Kaynak, tahsilatın yazıldığı dosyanın
 * haricî dosyası olmalıdır; başka dosyanınki ile hiç olmayan aynı yanıtı alır.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.create (kaynağı EXTERNAL_CASE olan her tahsilat, dosya kilidinden sonra).</remarks>
 */
export async function holdExternalCaseForReceiptInTx(tx: Tx, tenantId: string, caseId: string, sourceId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT e."id" FROM "ExternalCase" e JOIN "CaseDebtor" cd ON cd."id" = e."caseDebtorId"
    WHERE e."id" = ${externalCaseIdOfReceipt(sourceId)} AND e."tenantId" = ${tenantId} AND cd."caseId" = ${caseId} FOR KEY SHARE OF e`;
  if (rows.length === 0) throw new NotFoundException('Dış dosya bulunamadı');
}

type Status = { attachmentStatus: ExternalCaseStatus; closureReason: ExternalCaseClosureReason | null };

/**
 * Haricî dosyadan gelen tahsilat iptal edilince haricî dosyanın görünümü AYNI işlemde düzelir: tutar ve son gün, kalan geçerli
 * tahsilatlardan yeniden okunur. Durum yalnız onu SİSTEM tahsilattan türetmişse geri alınır; elle verilen durum ve kapanış değişmez.
 * Hiç geçerli tahsilat kalmadıysa tahsilattan önceki durum denetim izinden konur; iz yoksa durum uydurulmaz (`TAHSIL_BASLADI` kalır).
 *
 * Kilit sırası: dosya kilidi → Collection → ExternalCase; tahsilat yazan işlem de aynı sırayı izler. Silinmiş haricî dosyada iş yoktur.
 * Yalnız tahsilatın KENDİ dosyasının haricî dosyası düzelir ve yalnız o dosyanın tahsilatları sayılır (tahsilat eklenirken de böyledir).
 *
 * <remarks>Çağrıldığı yerler: executeCollectionCancelInTransaction (tahsilat satırı CANCELLED yazıldıktan sonra).</remarks>
 */
export async function reprojectExternalCaseAfterCancelInTx(
  tx: Tx,
  auditService: Pick<AuditService, 'logInTransaction'> | undefined,
  input: { tenantId: string; caseId: string; collectionId: string; sourceId: string; cancelledAt: Date; actorUserId: string },
): Promise<void> {
  const { tenantId, caseId } = input;
  const id = externalCaseIdOfReceipt(input.sourceId);
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT e."id" FROM "ExternalCase" e JOIN "CaseDebtor" cd ON cd."id" = e."caseDebtorId"
    WHERE e."id" = ${id} AND e."tenantId" = ${tenantId} AND cd."caseId" = ${caseId} FOR UPDATE OF e`;
  if (locked.length === 0) return;
  const current = await tx.externalCase.findUniqueOrThrow({ where: { id } });
  const { _sum, _max } = await tx.collection.aggregate({
    where: { ...externalCaseReceiptsWhere(tenantId, id), caseId, status: 'CONFIRMED' }, _sum: { amount: true }, _max: { date: true },
  });
  const received = _sum.amount ?? new Prisma.Decimal(0);
  const next = await statusAfterCancel(tx, current, received);
  const changed = next.attachmentStatus !== current.attachmentStatus;

  await tx.externalCase.update({
    where: { id },
    data: {
      receivedAmount: received,
      lastReceivedAt: _max.date,
      notes: [current.notes, `[Collection iptal:${input.collectionId}] [${input.cancelledAt.toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' })}] Alacak haczi tahsilatı iptal edildi.`].filter(Boolean).join('\n'),
      ...(changed ? { ...next, statusSource: 'SYSTEM_DERIVED' as const, statusChangedAt: input.cancelledAt, statusChangedBy: null } : {}),
    },
  });
  if (!changed) return;
  if (!auditService) throw new ConflictException('Haricî dosya durumunun denetim kaydı yazılamıyor; iptal uygulanmadı.');
  await auditService.logInTransaction(tx, {
    tenantId,
    action: EXTERNAL_CASE_STATUS_TRANSITION_AUDIT_ACTION,
    entityType: 'EXTERNAL_CASE',
    entityId: id,
    description: 'Dış dosya durumu, tahsilat iptal edildiği için sistem tarafından geri alındı.',
    metadata: {
      fromStatus: current.attachmentStatus, toStatus: next.attachmentStatus, statusSource: 'SYSTEM_DERIVED', closureReason: next.closureReason,
      cancelledCollectionId: input.collectionId, cancelledBy: input.actorUserId,
    },
  });
}

/**
 * S32-A: iptal edilmiş haricî dosya makbuzu yeniden kaydedilince tutar, son gün ve durum aynı işlemde yeniden kurulur; ilk girişteki kurallar
 * geçerlidir. Elle kapatılmış dosya açılmaz.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.reenterCancelled().</remarks>
 */
export async function reprojectExternalCaseAfterReentryInTx(
  tx: Tx,
  auditService: Pick<AuditService, 'logInTransaction'>,
  input: { tenantId: string; caseId: string; collectionId: string; sourceId: string; amount: number; actorUserId: string },
): Promise<void> {
  const { tenantId, caseId } = input;
  const id = externalCaseIdOfReceipt(input.sourceId);
  await tx.$queryRaw`SELECT "id" FROM "ExternalCase" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
  const current = await tx.externalCase.findFirstOrThrow({ where: { id, tenantId } });
  const { _sum, _max } = await tx.collection.aggregate({
    where: { ...externalCaseReceiptsWhere(tenantId, id), caseId, status: 'CONFIRMED' }, _sum: { amount: true }, _max: { date: true },
  });
  const received = _sum.amount ?? new Prisma.Decimal(0);
  const next: Status = current.attachmentStatus === 'KAPANDI' ? { attachmentStatus: 'KAPANDI', closureReason: current.closureReason }
    : received.gte(current.claimAmount) ? { attachmentStatus: 'KAPANDI', closureReason: 'FULLY_COLLECTED' } : { attachmentStatus: 'TAHSIL_BASLADI', closureReason: null };
  const changed = next.attachmentStatus !== current.attachmentStatus;
  const now = new Date();
  await tx.externalCase.update({
    where: { id },
    data: {
      receivedAmount: received,
      lastReceivedAt: _max.date,
      notes: [current.notes, `[Collection yeniden kayıt:${input.collectionId}] [${now.toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' })}] İptal edilen alacak haczi tahsilatı yeniden kaydedildi.`].filter(Boolean).join('\n'),
      ...(changed ? { ...next, statusSource: 'SYSTEM_DERIVED' as const, statusChangedAt: now, statusChangedBy: null } : {}),
    },
  });
  if (!changed) return;
  await auditService.logInTransaction(tx, {
    tenantId,
    action: EXTERNAL_CASE_STATUS_TRANSITION_AUDIT_ACTION,
    entityType: 'EXTERNAL_CASE',
    entityId: id,
    description: 'Dış dosya durumu, iptal edilen tahsilat yeniden kaydedildiği için sistem tarafından güncellendi.',
    metadata: {
      fromStatus: current.attachmentStatus, toStatus: next.attachmentStatus, statusSource: 'SYSTEM_DERIVED', closureReason: next.closureReason,
      collectionId: input.collectionId, reenteredBy: input.actorUserId,
    },
  });
}

async function statusAfterCancel(tx: Tx, current: ExternalCase, received: Prisma.Decimal): Promise<Status> {
  const unchanged = { attachmentStatus: current.attachmentStatus, closureReason: current.closureReason };
  const derived = current.statusSource === 'SYSTEM_DERIVED'
    && (current.attachmentStatus === 'TAHSIL_BASLADI' || (current.attachmentStatus === 'KAPANDI' && current.closureReason === 'FULLY_COLLECTED'));
  if (!derived || (current.attachmentStatus === 'KAPANDI' && received.gte(current.claimAmount))) return unchanged;
  const collecting: Status = { attachmentStatus: 'TAHSIL_BASLADI', closureReason: null };
  if (received.gt(0)) return collecting;
  const trail = await tx.auditLog.findMany({
    where: { tenantId: current.tenantId, entityType: 'EXTERNAL_CASE', entityId: current.id, action: EXTERNAL_CASE_STATUS_TRANSITION_AUDIT_ACTION },
    orderBy: { createdAt: 'desc' },
    select: { metadata: true },
  });
  for (const { metadata } of trail) {
    const from = (metadata as { fromStatus?: unknown } | null)?.fromStatus;
    // Tahsilattan önceki son durum: sistemin tahsilattan türettiği iki durum atlanır.
    if (typeof from === 'string' && from !== 'TAHSIL_BASLADI' && from !== 'KAPANDI' && from in ExternalCaseStatus) {
      return { attachmentStatus: from as ExternalCaseStatus, closureReason: null };
    }
  }
  return collecting;
}

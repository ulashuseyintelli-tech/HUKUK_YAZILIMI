import { NotFoundException } from '@nestjs/common';
import { CollectionSource, Prisma } from '@prisma/client';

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
 * tahsilat yazılmaz. `FOR KEY SHARE` aynı haricî dosyaya gelen tahsilatları birbirine bekletmez.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.create (EXTERNAL_CASE_RECEIPT, dosya kilidinden sonra).</remarks>
 */
export async function holdExternalCaseForReceiptInTx(tx: Tx, tenantId: string, sourceId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "ExternalCase" WHERE "id" = ${externalCaseIdOfReceipt(sourceId)} AND "tenantId" = ${tenantId} FOR KEY SHARE`;
  if (rows.length === 0) throw new NotFoundException('Dış dosya bulunamadı');
}

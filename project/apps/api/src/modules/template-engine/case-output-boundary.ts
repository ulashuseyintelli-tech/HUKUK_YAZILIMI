import { BadRequestException } from '@nestjs/common';
import { DOCUMENT_KIND_UNCLEAR_CODE, DOCUMENT_KIND_UNCLEAR_MESSAGE, PROCEEDING_PATH_REQUIRED_CODE, RENT_MISSING_CODE, unselectedPathReason } from './case-document-requirements';
import { hasRentMark, isKambiyoKind, resolveProceedingSelection } from './template-case-classification';

/**
 * Ortak belge kapısının dışında kalan dosya çıktıları (UYAP dışa aktarımı, UYAP XML, eski belge uçları). Bu üreticiler
 * ilam bölümünü yazmaz; ilamlı / nafaka dosyasında ilam bilgisi tam olsa bile çıktı eksik olurdu, bu yüzden üretilmez
 * (YR-1). Kira bilgisini de yazmazlar; kira dosyasında da üretilmez (YR-1b). Çek / senet türü belirsiz kambiyo dosyası
 * (S18-e) ve takip yolu seçilmemiş ilam / kira kayıtlı dosya ortak kapıdaki kuralla durur. Talimat tercihi (26.12.2026),
 * kesin onay ayrıca alınacak.
 */
export interface CaseOutputBlock {
  readonly code: string;
  readonly message: string;
}

const DOCUMENT_PAGE_HINT = 'Takip talebini dosya sayfasındaki belge düğmelerinden alabilirsiniz.';

/** Okunan alanlar dışında Prisma'ya bağımlılık yoktur; kiracı süzgeci zorunludur. */
interface CaseReader {
  readonly case: { findFirst(args: unknown): Promise<unknown> };
  readonly formType?: { findUnique?(args: unknown): Promise<unknown> };
  readonly caseInstrument: { findMany(args: unknown): Promise<Array<{ instrumentType: string }>> };
  readonly caseJudgment: { findMany(args: unknown): Promise<unknown[]> };
  readonly caseLease: { count(args: unknown): Promise<number> };
}

/// <remarks>
/// Çağrıldığı yerler:
///  - UyapExportService.validateCaseForExport() (tekil, toplu ve doğrulama uçları)
///  - UyapXmlService.getCaseDataForExchange() (UYAP XML önizleme / indirme / gönderim hazırlığı)
///  - DocumentService.generatePaymentOrder() / generateUyapXml(), DocumentTemplateService.generateDocument() (takip belgeleri)
/// </remarks>
export async function findCaseOutputBlock(reader: unknown, caseId: string, tenantId?: string): Promise<CaseOutputBlock | null> {
  if (!tenantId) return null; // çağıranlar kiracısız isteği zaten reddeder; kiracısız okuma yapılmaz
  const prisma = reader as CaseReader;
  const row = (await prisma.case.findFirst({
    where: { id: caseId, tenantId },
    select: {
      type: true, subCategory: true, subType: true, proceedingType: true, executionPath: true,
      takipTuru: { select: { code: true } }, formType: true,
      claimItems: { select: { metadata: true, status: true, isVirtual: true, sourceDocumentType: true } },
    },
  })) as (Record<string, any> & { takipTuru?: { code?: string | null } | null }) | null;
  if (!row) return null; // bulunamadı yanıtını çağıran verir

  const formType =
    row.formType ?? (row.subType ? ((await prisma.formType?.findUnique?.({ where: { code: String(row.subType) } })) ?? null) : null);
  const source = { ...row, takipTuruCode: row.takipTuru?.code ?? null, formType };
  let selection = resolveProceedingSelection(source);
  if (isKambiyoKind(selection.kind)) {
    const instruments = await prisma.caseInstrument.findMany({ where: { caseId }, select: { instrumentType: true } });
    selection = resolveProceedingSelection(source, instruments.map((i) => String(i.instrumentType ?? '')));
  }
  const { kind } = selection;
  if (kind === 'KAMBIYO_BELGE_TURU_BELIRSIZ') return { code: DOCUMENT_KIND_UNCLEAR_CODE, message: DOCUMENT_KIND_UNCLEAR_MESSAGE };
  if (kind === 'ILAMLI' || kind === 'NAFAKA' || row.subCategory === 'NAFAKA') {
    return { code: 'ILAM_BOLUMU_YAZILAMIYOR', message: `Bu çıktı biçiminde ilam bölümü yazılamadığından ilamlı dosyada üretilmedi. ${DOCUMENT_PAGE_HINT}` };
  }
  if (hasRentMark(source)) {
    return { code: RENT_MISSING_CODE, message: 'Kira bilgisi (kira türü, sözleşme şekli, yıllık kira bedeli) kaydedilemediğinden ve bu çıktıya yazılamadığından kira dosyasında üretilmedi.' };
  }
  if (selection.explicit) return null;
  const [judgments, leaseCount] = await Promise.all([
    prisma.caseJudgment.findMany({ where: { caseId, tenantId }, select: { id: true }, take: 1 }),
    prisma.caseLease.count({ where: { caseId, tenantId } }),
  ]);
  const reason = unselectedPathReason(selection, { judgments, claimItems: row.claimItems, leaseCount });
  return reason ? { code: PROCEEDING_PATH_REQUIRED_CODE, message: reason } : null;
}

export async function assertCaseOutputAllowed(reader: unknown, caseId: string, tenantId?: string): Promise<void> {
  const block = await findCaseOutputBlock(reader, caseId, tenantId);
  if (block) throw new BadRequestException({ code: block.code, message: block.message });
}

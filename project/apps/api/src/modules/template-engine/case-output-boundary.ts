import { BadRequestException } from '@nestjs/common';
import { resolveProceedingSelection } from './template-case-classification';

/**
 * Ortak belge kapısının dışında kalan dosya çıktıları (UYAP dışa aktarımı, UYAP XML, eski belge uçları). Bu üreticiler
 * ilam bölümünü yazmaz; ilamlı / nafaka dosyasında ilam bilgisi tam olsa bile çıktı eksik olurdu, bu yüzden üretilmez
 * (YR-1). Kira bilgisini de yazmazlar; kira dosyasında da üretilmez (YR-1b). Talimat tercihi (26.12.2026), kesin onay
 * ayrıca alınacak.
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
    },
  })) as (Record<string, any> & { takipTuru?: { code?: string | null } | null }) | null;
  if (!row) return null; // bulunamadı yanıtını çağıran verir

  const formType =
    row.formType ?? (row.subType ? ((await prisma.formType?.findUnique?.({ where: { code: String(row.subType) } })) ?? null) : null);
  const { kind } = resolveProceedingSelection({ ...row, takipTuruCode: row.takipTuru?.code ?? null, formType } as never, []);
  if (kind === 'ILAMLI' || kind === 'NAFAKA' || row.subCategory === 'NAFAKA') {
    return { code: 'ILAM_BOLUMU_YAZILAMIYOR', message: `Bu çıktı biçiminde ilam bölümü yazılamadığından ilamlı dosyada üretilmedi. ${DOCUMENT_PAGE_HINT}` };
  }
  if (kind === 'KIRA' || row.subCategory === 'KIRA') {
    return { code: 'KIRA_BILGISI_EKSIK', message: 'Kira bilgisi (kira türü, sözleşme şekli, yıllık kira bedeli) kaydedilemediğinden ve bu çıktıya yazılamadığından kira dosyasında üretilmedi.' };
  }
  return null;
}

export async function assertCaseOutputAllowed(reader: unknown, caseId: string, tenantId?: string): Promise<void> {
  const block = await findCaseOutputBlock(reader, caseId, tenantId);
  if (block) throw new BadRequestException({ code: block.code, message: block.message });
}

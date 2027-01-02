import { BadRequestException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { CLAIM_ITEM_TARGET_TYPE, type ClaimItemHighImpactSavedIntent } from '../claim-item/claim-item-approval.constants';
import { readPledgeRows, type PledgeInfo } from '../case-collateral/pledge-record';
import { casePledgeInfo, DOCUMENT_KIND_UNCLEAR_CODE, DOCUMENT_KIND_UNCLEAR_MESSAGE, hasIlamRecord, PROCEEDING_PATH_REQUIRED_CODE, RENT_MISSING_CODE, unselectedPathReason } from './case-document-requirements';
import { pledgePathOf, resolvePaymentOrderPath, type PaymentOrderPath } from './payment-order-notice';
import { hasRentMark, isKambiyoKind, ProceedingSelectionWarning, resolveProceedingSelection } from './template-case-classification';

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

/** Dosyanın sınıflandırma alanları ve takip yolu seçimi; dosya bu büroda yoksa null. */
async function loadSelection(prisma: CaseReader, caseId: string, tenantId: string) {
  const row = (await prisma.case.findFirst({
    where: { id: caseId, tenantId },
    select: {
      type: true, subCategory: true, subType: true, proceedingType: true, executionPath: true, bankruptcyType: true, judgmentExecutionType: true,
      takipTuru: { select: { code: true } }, formType: true,
      claimItems: { select: { metadata: true, status: true, isVirtual: true, sourceDocumentType: true } },
    },
  })) as (Record<string, any> & { takipTuru?: { code?: string | null } | null }) | null;
  if (!row) return null;

  const formType =
    row.formType ?? (row.subType ? ((await prisma.formType?.findUnique?.({ where: { code: String(row.subType) } })) ?? null) : null);
  const source = { ...row, takipTuruCode: row.takipTuru?.code ?? null, formType };
  let selection = resolveProceedingSelection(source);
  if (isKambiyoKind(selection.kind)) {
    const instruments = await prisma.caseInstrument.findMany({ where: { caseId }, select: { instrumentType: true } });
    selection = resolveProceedingSelection(source, instruments.map((i) => String(i.instrumentType ?? '')));
  }
  return { row, source, selection };
}

const judgmentsOf = (prisma: CaseReader, caseId: string, tenantId: string) =>
  prisma.caseJudgment.findMany({ where: { caseId, tenantId }, select: { id: true }, take: 1 });

/**
 * Dosyanın kalemlerinden biri için faiz isteyecek bir değişiklik onay bekliyor mu ("faiz işler" beyanı ya da seçilen faiz türü)?
 * Kalem kaydı onaya kadar değişmediğinden değişiklik yalnız onay talebinde görünür.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData(), DocumentService.prepareDocumentData()
/// </remarks>
export async function hasPendingInterestDeclaration(prisma: Pick<PrismaClient, 'officeApprovalRequest'>, tenantId: string, claimItemIds: string[]): Promise<boolean> {
  if (claimItemIds.length === 0) return false;
  const requests = await prisma.officeApprovalRequest.findMany({
    where: { tenantId, status: 'PENDING_APPROVAL', targetType: CLAIM_ITEM_TARGET_TYPE, targetRef: { in: claimItemIds } },
    select: { savedIntent: true },
  });
  return requests.some(({ savedIntent }) => {
    const patch = (savedIntent as unknown as Partial<ClaimItemHighImpactSavedIntent> | null)?.proposedPatch;
    return patch?.interestAccrualStatus === 'ACCRUES' || (patch?.interestAccrualStatus !== 'NO_INTEREST' && Boolean(patch?.interestType || patch?.interestTypeCode));
  });
}

export const ILAMSIZ_WITH_ILAM_RECORD: ProceedingSelectionWarning = 'ILAMSIZ_SECILDI_ILAM_KAYDI_VAR';
export const ILAMSIZ_WITH_ILAM_RECORD_MESSAGE =
  'Dosyada ilam kaydı var ama takip yolu ilamsız seçilmiş; belge ilamsız takip olarak hazırlanır ve ilam bölümü yazılmaz. Takip türünü kontrol edin.';

/**
 * Takip yolu açıkça ilamsız seçilmiş ama dosyada ilam kaydı varsa kullanıcıya söylenecek metin (yoksa null). Yalnız uyarıdır:
 * belge ve seçim değişmez.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - PathWarningInterceptor (takip talebi / ödeme emri ve UYAP XML uçları), UyapExportService.validateCaseForExport(),
///    DocumentTemplateService.findPathWarning()
/// </remarks>
export async function findIlamRecordWarning(reader: unknown, caseId: string, tenantId?: string): Promise<string | null> {
  if (!tenantId) return null;
  const prisma = reader as CaseReader;
  const loaded = await loadSelection(prisma, caseId, tenantId);
  if (!loaded || !loaded.selection.explicit || loaded.selection.kind !== 'ILAMSIZ' || loaded.row.subCategory === 'NAFAKA') return null;
  const judgments = await judgmentsOf(prisma, caseId, tenantId);
  return hasIlamRecord({ judgments, claimItems: loaded.row.claimItems }) ? ILAMSIZ_WITH_ILAM_RECORD_MESSAGE : null;
}

/** Dosyanın ödeme emri hangi yolun yasal süreleriyle yazılır; yol belirsizse belge nedeniyle durur. Dosya bu büroda yoksa null. */
/// <remarks>
/// Çağrıldığı yerler:
///  - DocumentService.generatePaymentOrder(), DocumentTemplateService.generateDocument() (kayıtlı ödeme emri şablonu)
/// </remarks>
export async function readPaymentOrderPath(reader: unknown, caseId: string, tenantId?: string): Promise<PaymentOrderPath | null> {
  const loaded = tenantId ? await loadSelection(reader as CaseReader, caseId, tenantId) : null;
  return loaded && resolvePaymentOrderPath(loaded.source, loaded.selection);
}

/** Dosyanın ödeme emrine yazılacak rehin bilgisi; rehin yolunda değilse null. Bilgi eksikse ya da ipotek icra emri gerektiriyorsa belge durur. */
/// <remarks>
/// Çağrıldığı yerler:
///  - DocumentService.generatePaymentOrder(), DocumentTemplateService.generateDocument() (kayıtlı ödeme emri şablonu)
/// </remarks>
export async function readPaymentOrderPledge(reader: unknown, caseId: string, tenantId?: string): Promise<PledgeInfo | null> {
  const loaded = tenantId ? await loadSelection(reader as CaseReader, caseId, tenantId) : null;
  if (!loaded || !pledgePathOf(loaded.source)) return null;
  return casePledgeInfo(loaded.source, await readPledgeRows(reader, tenantId!, caseId), 'odeme-emri');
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
  const loaded = await loadSelection(prisma, caseId, tenantId);
  if (!loaded) return null; // bulunamadı yanıtını çağıran verir
  const { row, source, selection } = loaded;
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
    judgmentsOf(prisma, caseId, tenantId),
    prisma.caseLease.count({ where: { caseId, tenantId } }),
  ]);
  const reason = unselectedPathReason(selection, { judgments, claimItems: row.claimItems, leaseCount });
  return reason ? { code: PROCEEDING_PATH_REQUIRED_CODE, message: reason } : null;
}

export async function assertCaseOutputAllowed(reader: unknown, caseId: string, tenantId?: string): Promise<void> {
  const block = await findCaseOutputBlock(reader, caseId, tenantId);
  if (block) throw new BadRequestException({ code: block.code, message: block.message });
}

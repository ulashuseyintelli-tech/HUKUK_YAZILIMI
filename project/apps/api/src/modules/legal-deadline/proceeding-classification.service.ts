import { mortgageDeedNature, pledgePathOfRows, readPledgeRows } from "../case-collateral/pledge-record";
import { PLEDGE_PERIOD_TYPES } from "./legal-period-rule-matrix";
import { Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, ProceedingType } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";

/**
 * MPB-028(a) PR-3C — Canonical Proceeding-Type and Legal-Period Rule Matrix.
 *
 * Bu servis:
 * - Case.proceedingType (+ varsa rentalType/bankruptcyType/judgmentExecutionType) alanlarını
 *   OKUR; CaseType/subType/subCategory/executionPath üzerinden GİZLİ FALLBACK KURMAZ
 *   (owner Decision — "mevcut alanlardan tahmin yapma").
 * - proceedingType boşsa (backfill YOK — mevcut kayıtlarda hep boş olabilir) UNRESOLVED
 *   (null) döner; tahmin ETMEZ.
 * - Enstrüman (çek/bono/poliçe) ayrımını hiç OKUMAZ/ÜRETMEZ — owner Decision: kanonik
 *   enstrüman kaynağı mevcut CaseInstrument[] modelidir, bu servisin kapsamı dışındadır.
 * - Tamamen read-only; hiçbir Case alanını yazmaz, hiçbir consumer/workflow/scheduler'ı
 *   tetiklemez.
 */

export interface ProceedingClassification {
  readonly proceedingType: ProceedingType;
  readonly subTypeCode: string | null;
}

interface ClassificationSourceFields {
  proceedingType: ProceedingType | null;
  rentalType: string | null;
  bankruptcyType: string | null;
  judgmentExecutionType: string | null;
}

@Injectable()
export class ProceedingClassificationService {
  constructor(private prisma: PrismaService) {}

  /**
   * Tenant-scoped. Case bulunamazsa NotFoundException (repo standardı — cross-tenant
   * enumeration önlenir). Case bulunur ama proceedingType boşsa null (UNRESOLVED) döner —
   * bu bir hata değil, henüz sınıflandırılmamış bir dosyanın beklenen durumudur.
   * `db`: çağıranın açık işlemi; verilirse ikinci bağlantı istenmez.
   */
  async resolveProceedingClassification(
    tenantId: string,
    caseId: string,
    db: Pick<Prisma.TransactionClient, "case" | "caseCollateral"> = this.prisma,
  ): Promise<ProceedingClassification | null> {
    const caseRecord = await db.case.findFirst({
      where: { id: caseId, tenantId },
      select: {
        proceedingType: true,
        rentalType: true,
        bankruptcyType: true,
        judgmentExecutionType: true,
      },
    });

    if (!caseRecord) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    if (!caseRecord.proceedingType) {
      return null;
    }

    return {
      proceedingType: caseRecord.proceedingType,
      subTypeCode: (await this.pledgePeriodType(db, tenantId, caseId, caseRecord.proceedingType)) ?? this.resolveSubTypeCode(caseRecord as ClassificationSourceFields),
    };
  }

  /**
   * Rehin / ipotek takibinde süre, borçluya gönderilen emre göre değişir (İİK m. 146, 149, 149/b; S45). Emir, rehin kayıtlarından
   * bellidir; ipoteğin niteliği ya da rehnin türü yazılmamışsa null döner ve süre çözülmemiş kalır.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  ///  - resolveProceedingClassification()
  /// </remarks>
  private async pledgePeriodType(db: unknown, tenantId: string, caseId: string, proceedingType: ProceedingType): Promise<string | null> {
    if (proceedingType !== ProceedingType.PLEDGE && proceedingType !== ProceedingType.MORTGAGE) return null;
    const rows = await readPledgeRows(db, tenantId, caseId);
    if (proceedingType === ProceedingType.PLEDGE) return pledgePathOfRows(rows) === 'TASINIR_REHNI' ? PLEDGE_PERIOD_TYPES.MOVABLE_PAYMENT_ORDER : null;
    const nature = mortgageDeedNature(rows);
    if (!nature) return null;
    return nature === 'DIGER' ? PLEDGE_PERIOD_TYPES.MORTGAGE_PAYMENT_ORDER : PLEDGE_PERIOD_TYPES.MORTGAGE_EXECUTION_ORDER;
  }

  /**
   * ProceedingType'a göre hangi alt-tür alanının anlamlı olduğunu seçer (RENT→rentalType,
   * BANKRUPTCY→bankruptcyType, JUDGMENT_ENFORCEMENT→judgmentExecutionType). Diğer
   * ProceedingType'larda (GENERAL_EXECUTION/CAMBIO/EVICTION/PLEDGE/MORTGAGE/
   * PUBLIC_RECEIVABLE) alt-tür kavramı yoktur, null döner.
   */
  private resolveSubTypeCode(caseRecord: ClassificationSourceFields): string | null {
    switch (caseRecord.proceedingType) {
      case ProceedingType.RENT:
        return caseRecord.rentalType;
      case ProceedingType.BANKRUPTCY:
        return caseRecord.bankruptcyType;
      case ProceedingType.JUDGMENT_ENFORCEMENT:
        return caseRecord.judgmentExecutionType;
      default:
        return null;
    }
  }
}

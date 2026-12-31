/**
 * Belgenin kullandığı faiz hesabını saklar (K-14): girdi, oran satırları, dönemler, sürüm ve sonuç. Kayıt yazılamazsa ya da saklanan
 * hesap belgeye basılacak değerle aynı değilse belge üretilmez.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { roleRefusal } from '../../common/f03-role-refusal';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CalculationRecordService, RecordCalculationInput } from '../interest-engine/calculation-record/calculation-record.service';
import type { EngineAccount } from '../interest-engine/engine-account/engine-account';

/**
 * Kısıtlı rolün hesap kaydına yetkisi yoksa belgeyi durduran açık neden; başka hata olduğu gibi döner.
 * <remarks>Çağrıldığı yerler: keepDocumentCalculation(); last-filing-request assertMatchesLastFilingRequest().</remarks>
 */
export const calculationRecordRefusal = (error: unknown): unknown => (roleRefusal(error)
  ? new BadRequestException({ code: 'HESAP_KAYDI_YAZILAMADI', message: 'Belge üretilmedi: belgenin dayandığı faiz hesabı saklanamıyor; sınırlı kurulumun veritabanı yetkisi hesap kaydını kapsamıyor. Sistem yöneticinize başvurun.' })
  : error);

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() → takip talebi, ödeme / icra emri (hesap günü: takip gününün faizini içeren ertesi gün)
 * - DocumentService.prepareDocumentData(), DocumentTemplateService.prepareVariablesFromCase() → /documents belgeleri
 * </remarks>
 */
export async function keepDocumentCalculation(
  prisma: PrismaService,
  records: CalculationRecordService | undefined,
  input: RecordCalculationInput,
  /** Saklanan hesap belgedeki değerlerle aynı mı? */
  matches: (account: EngineAccount) => boolean,
): Promise<string | undefined> {
  if (!records) return undefined;
  try {
    return await prisma.$transaction(
      async (tx) => {
        const row = await records.record(input, tx);
        if (!matches(row.result as unknown as EngineAccount)) {
          throw new ConflictException({ code: 'HESAP_DEGISTI', message: 'Belge üretilmedi: dosyanın hesabı belge hazırlanırken değişti. Yeniden deneyin.' });
        }
        return row.id;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 15_000, timeout: 30_000 },
    );
  } catch (error) {
    throw calculationRecordRefusal(error);
  }
}

import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { limited } from './f03-boundary';

// Prisma 5, model okumasında PostgreSQL yetki reddine (42501) kod vermez; ret yalnız hata metninde yazar.
// Tablo adı metnin dilinden bağımsızdır. Biçim değişirse eşleşme düşer ve yanıt 500'e döner (kapalı yönde bozulur).
const LEDGER_READ_DENIED = /code: "42501", message: .*\bLedgerAllocation\b/;

/**
 * Kısıtlı profilin veritabanı rolü mahsup defterini ("LedgerAllocation") okuyamaz. Bu ret, öteki F03 sınırları gibi açık
 * 403 olarak döner. Önceden kapatmaz ve izin eklemez: rol okuyabiliyorsa okuma aynen sürer. Tam profildeki ret ile başka
 * tablonun ya da başka türdeki her hata DEĞİŞMEDEN yükselir (500 kalır, hata kaydına düşer).
 *
 * <remarks>
 * Cagrildigi yerler:
 * - CaseService.getDebtorLedgerBalances() → GET /cases/:id/debtor-balances
 * - CaseService.getClaimLiabilityState() → GET /cases/:id/claim-liability
 * </remarks>
 */
export async function explainDeniedLedgerRead<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (limited && error instanceof Prisma.PrismaClientUnknownRequestError && LEDGER_READ_DENIED.test(error.message)) {
      throw new ForbiddenException({
        code: 'F03_READ_ONLY',
        message: 'Bu profilde mahsup defteri okumaya kapalı. Kalem bazlı borç ve borçlu sorumluluğu gösterilemez.',
      });
    }
    throw error;
  }
}

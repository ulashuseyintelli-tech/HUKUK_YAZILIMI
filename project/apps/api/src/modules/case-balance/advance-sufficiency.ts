import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CaseOwnership, ClientAdvance } from '../client-statement/client-statement-case-ownership';
import { displayCurrency, formatTrAmount } from '../client-statement/client-statement-pdf.document';

/**
 * Masraf avansı yeterliliği (owner kararı 20, MÜVEKKİL BAZI): ortak dosyada elle borç ve gerçekleşen gider iki sınırı birlikte aşamaz —
 * müvekkilin KENDİ avansı ve dosyanın avans bakiyesi. Başka müvekkil izi olmayan (ya da müvekkili bağlı olmayan) dosyada yalnız dosya
 * bakiyesi aranır. Müvekkil toplamı `CaseOwnership.clientAdvance` sonucudur; başka yerde ikinci bir hesap yazılmaz. Geçmiş satırlar
 * yalnız okunur. Ödeme geri almanın kabul koşulu (dosya bakiyesi) bu dosyada değildir.
 */

/** İletisi tutar taşır; masraf kapsamı eksik kişiye denetleyici tutarsız iletiyle çevirir ve kodu düşürür (Y-78). Yanıt aynı 400'dür. */
export class InsufficientAdvanceException extends BadRequestException {}

interface AdvanceAccount {
  readonly balance: Prisma.Decimal;
  readonly currency: string;
}

/**
 * Dosyanın avans kilidi (işlem sonuna kadar). Müvekkilin kullanılabilir avansını azaltabilen her yol toplamı okumadan ÖNCE alır.
 * Sıra: istek anahtarı → ortak kalan → talep satırı → dosya satırı → BU KİLİT → `CaseBalance` satırı; sahip atamada sahip kilidi → bu kilit.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseBalanceService.resolveCurrencyBalance() → avans, borç, gerçekleşen gider, büronun karşılaması
 * - BalanceLedgerOwnerService.assign() → belgeli sahip ataması / düzeltmesi
 * - ExpenseRequestService.openAdvanceAccountForFirstPayment() / reversePaymentForActor()
 * </remarks>
 */
export async function lockCaseAdvance(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`advance-currency|${tenantId}|${caseId}`}, 0))`;
}

/**
 * Yeni gider için kullanılabilir tutar (eksi olabilir). `own` yalnız ortak dosyada doludur. null: müvekkilin toplamı üretilemiyor
 * (eski bir satırın para birimi hesaptan farklı).
 * Callers: assertAdvanceCovers(); BalanceLedgerOwnerService.list → formdaki "kullanılabilir avans".
 */
export function advanceLimits(
  ownership: CaseOwnership | null, clientId: string | null, account: AdvanceAccount,
): { available: Prisma.Decimal; own: (ClientAdvance & { spendable: Prisma.Decimal }) | null } | null {
  const file = new Prisma.Decimal(account.balance);
  if (!clientId || !ownership?.hasOtherClient(clientId)) return { available: file, own: null };
  const own = ownership.clientAdvance(clientId, account.currency);
  if (!own.spendable) return null;
  return { available: Prisma.Decimal.min(own.spendable, file), own: { ...own, spendable: own.spendable } };
}

/**
 * Tutar iki sınırdan birini aşıyorsa 400. Dosyanın avans kilidi altında, anahtar tekrarı ve müvekkil seçimi denetiminden SONRA çağrılır.
 * İletide öteki müvekkilin adı ya da tutarı yer almaz. Callers: CaseBalanceService.{debit, postExpenseActual}.
 */
export function assertAdvanceCovers(ownership: CaseOwnership | null, clientId: string | null, account: AdvanceAccount, amount: number): void {
  const limits = advanceLimits(ownership, clientId, account);
  if (!limits) {
    throw new ConflictException({
      code: 'ADVANCE_LEDGER_CURRENCY_INCONSISTENT',
      message:
        `Dosyadaki eski bir avans hareketinin para birimi avans hesabınınkinden (${displayCurrency(account.currency)}) farklı; müvekkilin ` +
        'kullanılabilir avansı hesaplanamadı. Sorun seçtiğiniz para biriminde değil, eski kayıttadır. Kayıt yapılmadı.',
    });
  }
  const { available, own } = limits;
  const required = new Prisma.Decimal(amount);
  if (required.lte(available)) return;
  const unit = displayCurrency(account.currency);
  const money = (value: Prisma.Decimal) => `${formatTrAmount(value)} ${unit}`;
  if (!own) throw new InsufficientAdvanceException(`Yetersiz bakiye. Mevcut: ${money(available)}, Gerekli: ${money(required)}`);

  const shown = money(Prisma.Decimal.max(available, 0));
  const notes = [
    available.lt(0) && 'Avans eksi; eksi kapanmadan yeni gider yazılamaz.',
    own.hasDispositionOffset && 'Tahsilat dağıtımındaki avans mahsubu bu tutara dahil değildir.',
  ];
  if (required.lte(own.spendable)) {
    throw new InsufficientAdvanceException([
      `Yetersiz bakiye. Mevcut: ${shown}, Gerekli: ${money(required)}.`,
      'Müvekkilin kendi avansı yeterli; dosyanın avans bakiyesi bu tutarı karşılamıyor. Kayıt yapılmadı.',
      ...notes,
    ].filter(Boolean).join(' '));
  }
  throw new InsufficientAdvanceException({
    code: 'ADVANCE_CLIENT_INSUFFICIENT',
    message: [
      `Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: ${shown}, Gerekli: ${money(required)}. Kayıt yapılmadı.`,
      ...notes,
      own.reducedByUnassigned && 'Müvekkili belirsiz hareketlerin net eksiği bu tutardan düşüldü.',
      own.hasAssignable && 'Dosyada müvekkili belirsiz avans hareketi var; avans hareketlerinde "Müvekkili belirle" ile belirlenmeden kullanılamaz.',
      own.hasUnverifiable && 'Dosyada kaynağı doğrulanamayan avans hareketi var; müvekkili belirlenemediği için kullanılamaz.',
    ].filter(Boolean).join(' '),
  });
}

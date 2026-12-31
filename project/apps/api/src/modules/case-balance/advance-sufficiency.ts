import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AdvanceAccount, CaseOwnership, ClientAdvance } from '../client-statement/client-statement-case-ownership';
import { displayCurrency, formatTrAmount } from '../client-statement/client-statement-pdf.document';

/** Avans bakiyesi hareketlerden yüksekse izlenecek yol (D02-02). Fazlayı yazan bir işlem yoktur; ileti var olmayan adıma yönlendirmez. */
export const ADVANCE_SURPLUS_NEXT_STEP =
  'Kaynağı bilinmeyen fazla tutar hiçbir müvekkilin avansına yazılmaz; programda bu fazlayı gideren bir işlem yok. Fazlanın hangi avans girişinden kaldığını belgesiyle belirleyip büronun mali yetkilisine bildirin.';

/**
 * Masraf avansı yeterliliği (owner kararı 20, MÜVEKKİL BAZI; owner kararı 27.12.2026, soru 11-B). Ortak dosyada elle borç ve
 * gerçekleşen gider müvekkilin KENDİ avansını aşamaz: sahibi belli açık yalnız sahibini, sahibi belirsiz açık herkesi sınırlar. Dosya
 * toplamı ayrı bir üst sınır değildir; bir müvekkilin açığı yüzünden dosya bakiyesi eksiye inebilir. Başka müvekkil izi olmayan (ya da
 * müvekkili bağlı olmayan) dosyada yalnız dosya bakiyesi aranır. Tek hesap `CaseOwnership.clientAdvance` sonucudur; gider yolları,
 * ödeme düzeltmesi, sahip düzeltmesi, UYAP hazırlığı ve ekranlar onu kullanır. Geçmiş satırlar yalnız okunur. Hatalı ödeme kaydının
 * düzeltilmesi aynı hesaba bakar, ama yetse de belge ve ikinci kişi onayı ister (owner kararı 27.12.2026, soru 80; R06b A1).
 */

/** İletisi tutar taşır; masraf kapsamı eksik kişiye denetleyici tutarsız iletiyle çevirir ve kodu düşürür (Y-78). Yanıt aynı 400'dür. */
export class InsufficientAdvanceException extends BadRequestException {}

/** Eski satırın para birimi hesapla uyuşmuyor. Masraf kapsamı eksik kişiye denetleyici ayrıntısını ve kodunu göstermez (Y-78). */
export class AdvanceLedgerCurrencyException extends ConflictException {}

type OwnAdvance = ClientAdvance & { spendable: Prisma.Decimal };

/**
 * Dosyanın avans kilidi (işlem sonuna kadar). Müvekkilin kullanılabilir avansını azaltabilen her yol toplamı okumadan ÖNCE alır.
 * Sıra: istek anahtarı → ortak kalan → talep satırı → dosya satırı → BU KİLİT → `CaseBalance` satırı; sahip atamada sahip kilidi → bu kilit.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseBalanceService.resolveCurrencyBalance() → avans, borç, gerçekleşen gider, büronun karşılaması
 * - BalanceLedgerOwnerService → belgeli sahip ataması / düzeltmesinin talebi ve onayı
 * - ExpenseRequestService.openAdvanceAccountForFirstPayment() / reversePaymentForActor()
 * </remarks>
 */
export async function lockCaseAdvance(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`advance-currency|${tenantId}|${caseId}`}, 0))`;
}

/** Tek müvekkilli dosyada sınır dosya bakiyesidir; tahsilatı iptal edilmiş mahsubun serbest kısmı kullanılamaz (soru 12-A). */
const soleAvailable = (ownership: CaseOwnership | null, account: AdvanceAccount) => new Prisma.Decimal(account.balance).minus(ownership?.voidedFreeTotal ?? 0);

/**
 * Yeni gider için kullanılabilir tutar (eksi olabilir). `own` yalnız ortak dosyada doludur. null: müvekkilin toplamı üretilemiyor
 * (eski bir satırın para birimi hesaptan farklı).
 * Callers: assertAdvanceCovers(), advanceImpact(), sharedAdvanceCeiling(); BalanceLedgerOwnerService.list → formdaki "kullanılabilir
 * avans"; shared-case-advance → müvekkil carisi ve dosya bakiyesi ucu; StageTriggerService → UYAP hazırlığı.
 */
export function advanceLimits(
  ownership: CaseOwnership | null, clientId: string | null, account: AdvanceAccount,
): { available: Prisma.Decimal; own: OwnAdvance | null } | null {
  if (!clientId || !ownership?.hasOtherClient(clientId)) return { available: soleAvailable(ownership, account), own: null };
  const own = ownership.clientAdvance(clientId, account);
  if (!own.spendable) return null;
  return { available: own.spendable, own: { ...own, spendable: own.spendable } };
}

/**
 * Ortak dosyada müvekkillerin birlikte harcayabileceği en yüksek tutar (eksideki müvekkil 0 sayılır); null: hesaplanamıyor. Kimin
 * ödeyeceğini söylemez, yalnız "hiçbiri yetmez" sorusunu yanıtlar. Caller: StageTriggerService (UYAP hazırlığı).
 */
export function sharedAdvanceCeiling(ownership: CaseOwnership, account: AdvanceAccount): Prisma.Decimal | null {
  let total = new Prisma.Decimal(0);
  for (const clientId of ownership.namedClientIds) {
    const limits = advanceLimits(ownership, clientId, account);
    if (!limits) return null;
    total = total.plus(Prisma.Decimal.max(limits.available, 0));
  }
  return total;
}

const OFFSET_NOTE = 'Tahsilat dağıtımındaki avans mahsubu bu tutara dahil değildir.';
const UNEXPLAINED_NOTE = 'Dosyanın avans bakiyesi kayıtlı hareketlerin toplamından düşük; farkın hangi müvekkile ait olduğu bilinmiyor.';

/**
 * Müvekkilin kullanılabilir tutarının nedenleri: eksinin kaynağı ve belirsiz satırın çözüm yolu.
 * "Avans eksi" yalnız müvekkilin KENDİ satırları eksiyse yazılır. Öteki müvekkilin adı ya da tutarı yer almaz.
 * Callers: assertAdvanceCovers() → ret iletisi; BalanceLedgerOwnerService.list → formdaki açıklama.
 */
export function advanceNotes(own: OwnAdvance): string {
  const byUnassigned = own.spendable.lt(0) && !own.ownNegative;
  return [
    own.ownNegative && 'Avans eksi; eksi kapanmadan yeni gider yazılamaz.',
    own.hasDispositionOffset && OFFSET_NOTE,
    own.reducedByUnassigned
      && `Müvekkili belirsiz hareketlerin net eksiği bu tutardan düşüldü${byUnassigned ? '; eksi kapanmadan yeni gider yazılamaz' : ''}.`,
    own.hasUnexplainedDeficit && UNEXPLAINED_NOTE,
    own.hasAssignable && 'Dosyada müvekkili belirsiz avans hareketi var; avans hareketlerinde "Müvekkili belirle" ile belirlenmeden kullanılamaz.',
    own.hasUnverifiable && 'Dosyada kaynağı doğrulanamayan avans hareketi var; müvekkili belirlenemediği için kullanılamaz.',
  ].filter(Boolean).join(' ');
}

/**
 * Tutar kullanılabilir avansı aşıyorsa 400. Dönen değer koşullu düşümün alt sınırıdır: tek müvekkilli dosyada harcanan tutar, ortak
 * dosyada hesaba esas alınan bakiye (bakiye bu arada düştüyse yazım yapılmaz). Dosyanın avans kilidi altında, anahtar tekrarı ve müvekkil seçimi
 * denetiminden SONRA çağrılır.
 * İletide öteki müvekkilin adı ya da tutarı yer almaz. Callers: CaseBalanceService.{debit, postExpenseActual}.
 */
export function assertAdvanceCovers(ownership: CaseOwnership | null, clientId: string | null, account: AdvanceAccount, amount: number): Prisma.Decimal | number {
  const limits = advanceLimits(ownership, clientId, account);
  if (!limits) {
    throw new AdvanceLedgerCurrencyException({
      code: 'ADVANCE_LEDGER_CURRENCY_INCONSISTENT',
      message:
        `Dosyadaki eski bir avans hareketinin para birimi avans hesabınınkinden (${displayCurrency(account.currency)}) farklı; müvekkilin ` +
        'kullanılabilir avansı hesaplanamadı. Sorun seçtiğiniz para biriminde değil, eski kayıttadır. Kayıt yapılmadı.',
    });
  }
  const { available, own } = limits;
  const required = new Prisma.Decimal(amount);
  if (required.lte(available)) return own ? new Prisma.Decimal(account.balance) : amount;
  const unit = displayCurrency(account.currency);
  const money = (value: Prisma.Decimal) => `${formatTrAmount(value)} ${unit}`;
  if (!own) throw new InsufficientAdvanceException(`Yetersiz bakiye. Mevcut: ${money(available)}, Gerekli: ${money(required)}`);

  throw new InsufficientAdvanceException({
    code: 'ADVANCE_CLIENT_INSUFFICIENT',
    message: [
      `Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: ${money(Prisma.Decimal.max(available, 0))}, Gerekli: ${money(required)}. Kayıt yapılmadı.`,
      advanceNotes(own),
    ].filter(Boolean).join(' '),
  });
}

/** Ödeme düzeltmesinin müvekkilin avansına etkisi. Dosya bakiyesinin TUTARI taşınmaz: farkından öteki müvekkilin avansı bulunurdu (K-8). */
export interface AdvanceImpact {
  /** Müvekkilin düzeltmeden önceki / sonraki avansı (eksi olabilir). null: eski satırın para birimi farklı, hesaplanamıyor. */
  readonly advanceBefore: string | null;
  readonly advanceAfter: string | null;
  /** Düzeltmeden sonra müvekkilin kapatması gereken eksi. */
  readonly openAmount: string | null;
  /**
   * Dosyanın avans bakiyesi de eksiye düşer mi? Bilgidir, sınır değildir (soru 11-B). Öteki müvekkillerin avansından doğar: dosyanın
   * bütün müvekkillerine mali izni olmayan kişiye verilmez (soru 17-B, `ExpenseRequestService.shownImpact`).
   */
  readonly fileNegative: boolean;
}

/**
 * Avanstan çıkacak tutarın kullanılabilir avansa (`advanceLimits`) etkisi; sığıp sığmadığını `advanceInsufficient` söyler.
 * Callers: ExpenseRequestService.{getPaymentReversalOptions, reversePaymentForActor, applyApprovedPaymentCorrection}.
 */
export function advanceImpact(ownership: CaseOwnership | null, clientId: string, account: AdvanceAccount, amount: Prisma.Decimal): AdvanceImpact {
  const limits = advanceLimits(ownership, clientId, account);
  const fileNegative = new Prisma.Decimal(account.balance).lt(amount);
  if (!limits) return { advanceBefore: null, advanceAfter: null, openAmount: null, fileNegative };
  const before = limits.available;
  const after = before.minus(amount);
  return { advanceBefore: before.toFixed(2), advanceAfter: after.toFixed(2), openAmount: Prisma.Decimal.max(after.negated(), 0).toFixed(2), fileNegative };
}

/** Düzeltme avansa sığmıyor ya da avans hesaplanamıyor. Caller: ExpenseRequestService → ret kodu. */
export const advanceInsufficient = (impact: AdvanceImpact): boolean => impact.openAmount === null || new Prisma.Decimal(impact.openAmount).gt(0);

/** Etki ve varsa açık tutar uyarısı; ret iletisinde ve ekranda aynı cümle. Callers: ExpenseRequestService.{getPaymentReversalOptions, reversePaymentForActor}. */
export function advanceImpactNote(impact: Omit<AdvanceImpact, 'fileNegative'> & { fileNegative?: boolean }, currency: string): string {
  const money = (value: string) => `${formatTrAmount(new Prisma.Decimal(value))} ${displayCurrency(currency)}`;
  return [
    impact.advanceBefore === null
      ? 'Eski bir hareketin para birimi farklı olduğu için müvekkilin avansı hesaplanamıyor.'
      : `Müvekkilin avansı ${money(impact.advanceBefore)}; düzeltmeden sonra ${money(impact.advanceAfter!)} olur.`,
    impact.openAmount && new Prisma.Decimal(impact.openAmount).gt(0)
      && `Açık tutar: ${money(impact.openAmount)}. Açık kapanmadan bu müvekkil için yeni gider yazılamaz.`,
    impact.fileNegative && 'Dosyanın avans bakiyesi de eksiye düşer.',
  ].filter(Boolean).join(' ');
}

/** Sahip düzeltmesinin bir müvekkile etkisi. null: eski satırın para birimi farklı, avans hesaplanamıyor. */
export interface OwnerChangeImpact {
  readonly clientId: string;
  readonly advanceBefore: string | null;
  readonly advanceAfter: string | null;
  /** Düzeltmeden sonra müvekkilin kapatması gereken eksi. */
  readonly openAmount: string | null;
}

/**
 * Hareket `toClientId` müvekkiline geçerse eski ve yeni sahibin avansı (R06b A2). Yalnız bu iki müvekkil hesaplanır; fark başka
 * müvekkile dağıtılmaz. Caller: BalanceLedgerOwnerService (önizleme, talep, onay).
 */
export function ownerChangeImpact(ownership: CaseOwnership, ledgerId: string, fromClientId: string | null, toClientId: string, account: AdvanceAccount): OwnerChangeImpact[] {
  return [...(fromClientId ? [fromClientId] : []), toClientId].map((clientId) => {
    // Başka müvekkil izi yoksa gider sınırı (`advanceLimits`) dosya bakiyesidir; satırın sahibi onu değiştirmez.
    const advance = (reassigned?: { ledgerId: string; clientId: string }) =>
      (ownership.hasOtherClient(clientId) ? ownership.clientAdvance(clientId, account, reassigned).spendable : soleAvailable(ownership, account));
    const before = advance();
    const after = advance({ ledgerId, clientId: toClientId });
    return {
      clientId, advanceBefore: before?.toFixed(2) ?? null, advanceAfter: after?.toFixed(2) ?? null,
      openAmount: after && Prisma.Decimal.max(after.negated(), 0).toFixed(2),
    };
  });
}

/**
 * `clientId` müvekkiline işaretli tutarla yeni satır eklenirse avansı (kayıt yazmaz). `after`: satırla birlikte değişecek hesap bakiyesi;
 * verilmezse bakiye aynı kalır. Caller: AdvanceCorrectionService (önizleme, talep, onay).
 */
export function addedMovementImpact(ownership: CaseOwnership, clientId: string, added: Prisma.Decimal, account: AdvanceAccount, after: AdvanceAccount = account): OwnerChangeImpact {
  const shared = ownership.hasOtherClient(clientId);
  const before = shared ? ownership.clientAdvance(clientId, account).spendable : soleAvailable(ownership, account);
  const next = shared ? ownership.clientAdvance(clientId, after, { added, clientId }).spendable : soleAvailable(ownership, after);
  return {
    clientId, advanceBefore: before?.toFixed(2) ?? null, advanceAfter: next?.toFixed(2) ?? null,
    openAmount: next && Prisma.Decimal.max(next.negated(), 0).toFixed(2),
  };
}

const OTHERS_AFFECTED_NOTE = 'Bu belirleme öteki müvekkillerin kullanılabilir avansını da değiştirir.';

/** `ownerChangeOthersNote` ile aynı kural: yalnız değiştiği söylenir. Caller: AdvanceCorrectionService. */
export function addedMovementOthersNote(ownership: CaseOwnership, clientId: string, added: Prisma.Decimal, account: AdvanceAccount, after: AdvanceAccount = account): string | undefined {
  const changes = [...ownership.linkedClientIds].some((other) => {
    if (other === clientId) return false;
    const before = ownership.clientAdvance(other, account).spendable;
    const next = ownership.clientAdvance(other, after, { added, clientId }).spendable;
    return !!before && !!next && !before.eq(next);
  });
  return changes ? OTHERS_AFFECTED_NOTE : undefined;
}

/**
 * Belirsiz satırın eksiği her müvekkilden düşülür (K-1); sahibi belirlenince etkide adı geçmeyen müvekkillerin avansı da değişebilir.
 * Yalnız bunun olduğu söylenir: kim olduğu ve tutar yazılmaz (K-8). Caller: BalanceLedgerOwnerService.target().
 */
export function ownerChangeOthersNote(ownership: CaseOwnership, ledgerId: string, impact: readonly OwnerChangeImpact[], toClientId: string, account: AdvanceAccount): string | undefined {
  const shown = new Set(impact.map((row) => row.clientId));
  const changes = [...ownership.linkedClientIds].some((clientId) => {
    if (shown.has(clientId)) return false;
    const before = ownership.clientAdvance(clientId, account).spendable;
    const after = ownership.clientAdvance(clientId, account, { ledgerId, clientId: toClientId }).spendable;
    return !!before && !!after && !before.eq(after);
  });
  return changes ? OTHERS_AFFECTED_NOTE : undefined;
}

/** Eski ve yeni sahibin önce / sonra tutarı; eksiye düşen için açık uyarı. Caller: BalanceLedgerOwnerService (önizleme ve talep yanıtı). */
export function ownerChangeNote(impact: readonly OwnerChangeImpact[], names: ReadonlyMap<string, string>, currency: string): string {
  const money = (value: string) => `${formatTrAmount(new Prisma.Decimal(value))} ${displayCurrency(currency)}`;
  return impact.map(({ clientId, advanceBefore, advanceAfter, openAmount }) => {
    const name = names.get(clientId) ?? 'Müvekkil';
    if (advanceBefore === null || advanceAfter === null) return `${name}: eski bir hareketin para birimi farklı olduğu için avans hesaplanamıyor.`;
    const line = `${name}: avans ${money(advanceBefore)}; onaydan sonra ${money(advanceAfter)} olur.`;
    return openAmount && new Prisma.Decimal(openAmount).gt(0) ? `${line} Açık tutar: ${money(openAmount)}; açık kapanmadan bu müvekkil için yeni gider yazılamaz.` : line;
  }).join(' ');
}

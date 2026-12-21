/**
 * Elle ve paket masraf talebi — İSTEK ANAHTARI (idempotency) saf kararları (F06 R03 PR-1).
 *
 * Ölçülen kusur: POST /expense-requests ve POST /expense-requests/from-package anahtar almıyordu; yanıtı kaybolan ya da iki kez
 * gönderilen aynı kullanıcı işlemi ikinci talebi, ikinci muhasebe günlüğünü ve (avukat karşıladıysa) ikinci bakiye kredisini
 * yazıyordu. Koruma yalnız pencere içindeki istemci bayrağıydı.
 *
 * Kurallar (owner kararı 2026-10-03 madde 4 + F06 R03 §3.1):
 * - Genel "ikinci talep yasağı" YOK: meşru ikinci talep yeni anahtarla yazılır.
 * - Anahtar bu iki uçta HTTP katmanında ZORUNLUDUR (eksik → 400). Servis yöntemleri iç çağrı için anahtarı seçenek olarak alır.
 * - `automation:` öneki sunucunun kendi olay anahtarlarına ayrılmıştır (bkz. automation/event-consumption.ts); kullanıcı uçları
 *   (elle, paket, aşama) bu önekle gelen anahtarı reddeder: kullanıcı bir otomasyon olayının anahtarını tüketemez / taklit edemez.
 * - Parmak izi İSTEK içeriğidir: yol ayırıcısı, dosya, ÇÖZÜLMÜŞ hedef, kalemler (kanonik sıralı), toplam, para birimi, vade,
 *   `paidByLawyer`; pakette ayrıca paket kodu. Aşama yolunun parmak izi (stage-expense-idempotency.ts) DEĞİŞMEZ.
 *
 * Bu yardımcı kayıt YAZMAZ, veritabanına DOKUNMAZ; yalnız doğrulama ve özet üretir.
 */
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { checkStageExpenseIdempotencyKey, IDEMPOTENCY_KEY_INVALID } from './stage-expense-idempotency';

export const IDEMPOTENCY_KEY_REQUIRED = 'IDEMPOTENCY_KEY_REQUIRED' as const;
export const IDEMPOTENCY_KEY_RESERVED = 'IDEMPOTENCY_KEY_RESERVED' as const;

/** Sunucunun kendi ürettiği anahtarların öneki (automation/event-consumption.ts → eventIdempotencyKey). */
export const AUTOMATION_IDEMPOTENCY_KEY_PREFIX = 'automation:';

/** Elle / paket talebi `currency` yazmaz; satır şema varsayılanıyla (TRY) oluşur. Parmak izi yazılan değeri taşır. */
export const USER_EXPENSE_REQUEST_CURRENCY = 'TRY';

export type UserExpenseIdempotencyKeyCheck =
  | { readonly ok: true; readonly key: string | null }
  | {
    readonly ok: false;
    readonly code: typeof IDEMPOTENCY_KEY_REQUIRED | typeof IDEMPOTENCY_KEY_INVALID | typeof IDEMPOTENCY_KEY_RESERVED;
    readonly message: string;
  };

/**
 * Kullanıcı ucundan gelen ham anahtarı doğrular. `required` ise eksik anahtar reddedilir; değilse (aşama ucu) eksik anahtar
 * bugünkü gibi anahtarsız çağrıdır. Ayrılmış önek büyük / küçük harf ayrımı yapılmadan reddedilir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestController.create() → POST /expense-requests (zorunlu)
 * - ExpenseRequestController.createFromPackage() → POST /expense-requests/from-package (zorunlu)
 * - ExpenseRequestController.createStageExpenses() → POST /expense-requests/case/:caseId/stage/:stageCode (isteğe bağlı)
 * </remarks>
 */
export function checkUserExpenseIdempotencyKey(raw: unknown, options: { readonly required: boolean }): UserExpenseIdempotencyKeyCheck {
  if (raw === undefined || raw === null) {
    return options.required
      ? { ok: false, code: IDEMPOTENCY_KEY_REQUIRED, message: 'idempotencyKey zorunludur: aynı işlemin tekrarı aynı anahtarı, yeni işlem yeni anahtarı gönderir' }
      : { ok: true, key: null };
  }
  const checked = checkStageExpenseIdempotencyKey(raw);
  if (!checked.ok) return checked;
  if (checked.key !== null && checked.key.toLowerCase().startsWith(AUTOMATION_IDEMPOTENCY_KEY_PREFIX)) {
    return { ok: false, code: IDEMPOTENCY_KEY_RESERVED, message: `"${AUTOMATION_IDEMPOTENCY_KEY_PREFIX}" önekli idempotencyKey sunucuya ayrılmıştır` };
  }
  return checked;
}

const decimalText = (value: number): string => new Prisma.Decimal(value).toString();
/** Toplam, kalemlerden ONDALIK olarak türetilir: kayan nokta toplamı kalem sırasına göre değişir (0.1+0.2+0.3 ≠ 0.3+0.2+0.1). */
const decimalSum = (values: ReadonlyArray<number>): string =>
  values.reduce((sum, value) => sum.plus(new Prisma.Decimal(value)), new Prisma.Decimal(0)).toString();
const digest = (canonical: unknown): string => createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
const sortedLines = (lines: string[][]): string[][] => [...lines].sort((a, b) => {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
});

interface UserExpenseFingerprintBase {
  readonly caseId: string;
  /** resolveExpenseTarget'ın ÇÖZDÜĞÜ hedef (istekteki ham değer değil). */
  readonly clientId: string;
  /** ISO metni ya da yok (null). */
  readonly dueDate: string | null;
  readonly paidByLawyer: boolean;
}

/**
 * Elle talebin istek özeti. Kalemler kanonik katalog koduyla ve sıradan bağımsız (sıralı) katılır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.create()
 * </remarks>
 */
export function manualExpenseRequestFingerprint(
  input: UserExpenseFingerprintBase & { readonly items: ReadonlyArray<{ canonicalCode: string; description: string; amount: number }> },
): string {
  return digest({
    path: 'manual',
    caseId: input.caseId,
    clientId: input.clientId,
    items: sortedLines(input.items.map((item) => [item.canonicalCode, item.description, decimalText(item.amount)])),
    totalAmount: decimalSum(input.items.map((item) => item.amount)),
    currency: USER_EXPENSE_REQUEST_CURRENCY,
    dueDate: input.dueDate,
    paidByLawyer: input.paidByLawyer,
  });
}

/**
 * Paket talebinin istek özeti: elle talebin alanları + paket kodu; kalemler doğrulanmış istekteki haliyle (kod, etiket,
 * önerilen ve nihai tutar) sıradan bağımsız katılır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.createFromPackage()
 * </remarks>
 */
export function packageExpenseRequestFingerprint(
  input: UserExpenseFingerprintBase & {
    readonly packageCode: string;
    readonly items: ReadonlyArray<{ itemCode: string; label: string; suggestedAmount: number; finalAmount: number }>;
  },
): string {
  return digest({
    path: 'package',
    caseId: input.caseId,
    clientId: input.clientId,
    packageCode: input.packageCode,
    items: sortedLines(input.items.map((item) => [
      String(item.itemCode), String(item.label),
      Number.isFinite(item.suggestedAmount) ? decimalText(item.suggestedAmount) : '', decimalText(item.finalAmount),
    ])),
    totalAmount: decimalSum(input.items.map((item) => item.finalAmount)),
    currency: USER_EXPENSE_REQUEST_CURRENCY,
    dueDate: input.dueDate,
    paidByLawyer: input.paidByLawyer,
  });
}

/** `dueDate` girdisinin parmak izi biçimi: yazılan `Date` değerinin ISO metni; yoksa null. */
export function fingerprintDueDate(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? String(raw) : parsed.toISOString();
}

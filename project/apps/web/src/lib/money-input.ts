/**
 * Elle yazılan tutarın TEK ortak çözücüsü (talimat tercihi, 26.12.2026; kesin onay ayrıca alınacak).
 *
 * KURAL: ondalık ayraç virgül ya da nokta olabilir ("100,00" = "100.00"), en çok iki hane. Binlik ayraç YORUMLANMAZ: "1.234"
 * hem 1234 hem 1,234 okunabildiği için tahmin edilmez, neden ve doğru yazım söylenerek reddedilir ("1.234,56" gibi tek anlamlıysa ayraçsız hâli yazılır). Geçersiz ya da boş giriş
 * hiçbir zaman 0 sayılmaz. Sonuç kayan nokta kullanılmadan üretilen iki ondalıklı metindir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - canonicalPaymentAmount() / ExpensePaymentAction → masraf ödemesi
 * - ExpenseRequestModal → masraf talebi kalemleri (elle ve paket)
 * - PayoutCreateModal → müvekkile ödeme talebi
 * - OffsetDrawer → müvekkil mahsubu
 * - AdvanceMovementsSection → avans, borç, gerçekleşen masraf
 * - OperationDeck → dağıtım satırı, avukatlık ücreti, sabit ücret sözleşmesi
 * </remarks>
 */
export type MoneyInputRejection = 'EMPTY' | 'AMBIGUOUS' | 'INVALID' | 'TOO_LARGE' | 'NOT_POSITIVE';

export type MoneyInputResult =
  | { readonly ok: true; readonly amount: string }
  | { readonly ok: false; readonly reason: MoneyInputRejection; readonly message: string };

/** Sunucudaki tutar sınırı (15 basamak, 2'si kuruş). */
const MAX_WHOLE_DIGITS = 13;

const MESSAGES: Record<MoneyInputRejection, string> = {
  EMPTY: 'Tutar girin (örnek: 1250,50).',
  AMBIGUOUS: 'Tutar kesin okunamadı: ayracın binlik mi kuruş mu ayırdığı belli değil. Binlik ayraç kullanmadan yazın (örnek: 1234 ya da 1234,56).',
  INVALID: 'Geçerli bir tutar girin (örnek: 1250,50).',
  TOO_LARGE: `Tutar çok büyük; kuruş hariç en çok ${MAX_WHOLE_DIGITS} basamak yazılabilir.`,
  NOT_POSITIVE: 'Tutar sıfırdan büyük olmalıdır.',
};

const reject = (reason: MoneyInputRejection, message = MESSAGES[reason]): MoneyInputResult => ({ ok: false, reason, message });

/** Binlik ayracı başka türlü okunamayan yazımın ("1.234,56", "1.234.567", "1 234") ayraçsız hâli; "1.234" gibi iki anlamlıysa null. */
function withoutGrouping(text: string): string | null {
  const match = /^([0-9]{1,3}([., ])[0-9]{3}(?:\2[0-9]{3})*)(?:([.,])([0-9]{1,2}))?$/.exec(text);
  if (!match) return null;
  const [, grouped, separator, decimal, fraction] = match;
  const single = grouped.indexOf(separator) === grouped.lastIndexOf(separator);
  if (decimal ? decimal === separator : single && separator !== ' ') return null;
  return grouped.split(separator).join('').replace(/^0+(?=[0-9])/, '') + (fraction ? `,${fraction}` : '');
}

export function resolveMoneyInput(input: string, options: { readonly allowZero?: boolean } = {}): MoneyInputResult {
  const text = input.trim();
  if (text === '') return reject('EMPTY');
  const match = /^([0-9]+)(?:[.,]([0-9]{1,2}))?$/.exec(text);
  if (!match) {
    const plain = withoutGrouping(text);
    if (plain) return reject('AMBIGUOUS', `Binlik ayraç kullanmadan yazın: ${plain}`);
    return reject(/^[0-9]{1,3}(?:[., ][0-9]{3})+(?:[.,][0-9]{1,2})?$/.test(text) ? 'AMBIGUOUS' : 'INVALID');
  }
  const whole = match[1].replace(/^0+(?=[0-9])/, '');
  const fraction = (match[2] ?? '').padEnd(2, '0');
  if (whole.length > MAX_WHOLE_DIGITS) return reject('TOO_LARGE');
  if (!options.allowZero && whole === '0' && fraction === '00') return reject('NOT_POSITIVE');
  return { ok: true, amount: `${whole}.${fraction}` };
}

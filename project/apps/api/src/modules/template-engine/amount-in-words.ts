/** Tutarın yazıyla karşılığı, kendi para biriminin adıyla. Adı tanınmayan para biriminde kod yazılır; döviz tutarı "Türk Lirası" diye yazılmaz. SAF. */
const UNITS: Readonly<Record<string, readonly [unit: string, fraction: string]>> = {
  TRY: ['Türk Lirası', 'Kuruş'], USD: ['Amerikan Doları', 'Sent'], EUR: ['Euro', 'Sent'], GBP: ['İngiliz Sterlini', 'Peni'], CHF: ['İsviçre Frangı', 'Santim'],
};
const ONES = ['', 'Bir', 'İki', 'Üç', 'Dört', 'Beş', 'Altı', 'Yedi', 'Sekiz', 'Dokuz'];
const TENS = ['', 'On', 'Yirmi', 'Otuz', 'Kırk', 'Elli', 'Altmış', 'Yetmiş', 'Seksen', 'Doksan'];
const GROUPS = ['', 'Bin', 'Milyon', 'Milyar', 'Trilyon'];

const group = (value: number): string => {
  const hundreds = Math.floor(value / 100);
  return `${hundreds === 1 ? 'Yüz' : hundreds > 1 ? `${ONES[hundreds]}yüz` : ''}${TENS[Math.floor((value % 100) / 10)]}${ONES[value % 10]}`;
};

function whole(value: number): string {
  let words = '';
  for (let rest = value, index = 0; rest > 0; rest = Math.floor(rest / 1000), index += 1) {
    const part = rest % 1000;
    if (part > 0) words = (index === 1 && part === 1 ? 'Bin' : group(part) + GROUPS[index]) + words;
  }
  return words;
}

/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() (çek / senet tutarı).</remarks>
export function amountInWords(amount: number, currency = 'TRY'): string {
  if (amount < 0) return `Eksi ${amountInWords(-amount, currency)}`;
  // Kuruş yuvarlaması bir üst birime taşabilir: bölme, toplam kuruştan yapılır
  const minor = Math.round(amount * 100);
  const [unit, fraction] = UNITS[currency] ?? [currency, null];
  const main = Math.floor(minor / 100);
  const part = minor % 100;
  if (part > 0 && !fraction) return `${whole(main) || 'Sıfır'} ${unit} ${part}/100`;
  if (part > 0 && main === 0) return `${group(part)} ${fraction}`;
  return `${whole(main) || 'Sıfır'} ${unit}${part > 0 ? ` ${group(part)} ${fraction}` : ''}`;
}

/**
 * Kural tabanlı OCR okumasının kalıpları. Metin kullanıcı belgesinden gelir (uzunluğu ve içeriği denetimsiz);
 * bu yüzden her arama metin boyuyla DOĞRUSAL sürer (CodeQL js/polynomial-redos). Sınırsız uzunluktaki parçalar
 * (boşluk, harf dizisi) düzenli ifadeyle değil `skipWhile` ile karakter karakter geçilir: hiçbir kalıp sınırsız
 * tekrarla başlamaz (`y` bayrağına güvenilmez, CodeQL onu dikkate almaz).
 *
 * Bulunan değerler önceki tek parça düzenli ifadelerle aynıdır; eşitlik `ocr-text-patterns.spec.ts` içinde
 * eski ifadelerle karşılaştırılarak denetlenir.
 */

export const VKN_PATTERN = /vergi\s*(?:no|numarası|kimlik)[:\s]*(\d{10})/i;
export const YEVMIYE_PATTERN = /yevmiye(?:\s*(?:no|numarası))?[:\s]*(\d+)/i;
export const BAR_NUMBER_PATTERN = /baro(?:\s*sicil)?(?:\s*(?:no|numarası))?[:\s]*(\d+)/i;
export const DEBT_AMOUNT_PATTERN = /(?:toplam|tutar|bedel|miktar)[:\s]*([0-9.,]+)\s*(?:tl|₺|türk lirası)/i;
export const EXTERNAL_CASE_NO_PATTERN = /(?:Dosya(?:\s*(?:No|Numarası))?|Esas\s*No)[:\s]*(\d{4}\/\d+)/i;
export const EXTERNAL_AMOUNT_PATTERN = /(?:toplam|alacak|tutar|borç)[:\s]*([\d.,]+)\s*(?:TL|TRY|₺|USD|\$|EUR|€)/i;
export const COUNTERPARTY_PATTERN = /(?:borçlu|davalı)[:\s]*([A-ZĞÜŞİÖÇ][a-zğüşıöç]+(?:\s+[A-ZĞÜŞİÖÇ][a-zğüşıöç]+)*)/i;

// Tek karakter kümeleri.
const NAME_START = /[A-ZĞÜŞİÖÇ]/i;
const NAME_LETTER = /[a-zğüşıöç]/i;
const COMPANY_CHAR = /[A-ZĞÜŞİÖÇa-zğüşıöç\s]/i;
const OFFICE_CHAR = /[\wğüşıöçĞÜŞİÖÇ\s]/i;
const SPACE = /\s/;

/** `at` konumundan başlayıp `char` kümesinde kalan parçanın bittiği yer. */
function skipWhile(text: string, at: number, char: RegExp): number {
  while (at < text.length && char.test(text[at])) at++;
  return at;
}

/** `<rakamlar><son ek>` biçiminin ilk geçtiği yer; `suffix` nokta ile başlar ve `g` bayrağı taşır. */
function findNumberBefore(text: string, suffix: RegExp): { number: string; match: string } | undefined {
  for (const found of text.matchAll(suffix)) {
    let start = found.index!;
    while (start > 0 && text[start - 1] >= '0' && text[start - 1] <= '9') start--;
    if (start < found.index!) {
      const number = text.slice(start, found.index!);
      return { number, match: number + found[0] };
    }
  }
  return undefined;
}

/**
 * `char` kümesindeki kesintisiz parçada, `first` ile başlayıp en az `minLength` karakter sonra gelen SON `suffix` ile
 * biten ilk metin. `suffix` bayrağı `y` olmalıdır.
 */
function findRunEndingWith(text: string, char: RegExp, first: RegExp, minLength: number, suffix: RegExp): string | undefined {
  let end = 0;
  for (let at = 0; at < text.length; at = Math.max(end, at + 1)) {
    end = skipWhile(text, at, char);
    let start = at;
    while (start < end && !first.test(text[start])) start++;
    for (let last = end - 1; last >= start + minLength; last--) {
      suffix.lastIndex = last;
      if (suffix.test(text)) return text.slice(start, suffix.lastIndex);
    }
  }
  return undefined;
}

/** "12. Noter" → "12" */
export function findNotaryNumber(text: string): string | undefined {
  return findNumberBefore(text, /\.\s*noter/gi)?.number;
}

/** Şirket türü ekiyle (A.Ş., LTD. ŞTİ. …) biten unvan. */
export function findCompanyName(text: string): string | undefined {
  return findRunEndingWith(
    text, COMPANY_CHAR, NAME_START, 2,
    /(?:A\.?Ş\.?|LTD\.?\s*ŞTİ\.?|ANONİM\s*ŞİRKETİ|LİMİTED\s*ŞİRKETİ)/iy,
  );
}

/** "3. İcra Dairesi" ya da "… İcra Müdürlüğü" metni. */
export function findEnforcementOffice(text: string): string | undefined {
  return findNumberBefore(text, /\.\s*İcra\s*(?:Dairesi|Müdürlüğü)/gi)?.match
    ?? findRunEndingWith(text, OFFICE_CHAR, OFFICE_CHAR, 1, /İcra\s*(?:Dairesi|Müdürlüğü)/iy);
}

/** "Av. Ad Soyad" / "Avukat Ad Soyad" geçişlerindeki adlar, metindeki sırayla. */
export function findLawyerNames(text: string): string[] {
  const names: string[] = [];
  const prefix = /av\.|avukat/gi;
  // En az iki harfli ad kelimesinin sonu; kelime yoksa -1.
  const nameWordEnd = (at: number): number => {
    if (at >= text.length || !NAME_START.test(text[at])) return -1;
    const end = skipWhile(text, at + 1, NAME_LETTER);
    return end > at + 1 ? end : -1;
  };
  // Aynı kelimenin içinde birden çok önek olabilir: kelime sonu ve ardındaki soyad bir kez aranır.
  let wordEnd = -1;
  let nameEnd = -1;
  while (prefix.test(text)) {
    const start = skipWhile(text, prefix.lastIndex, SPACE);
    if (start >= text.length || !NAME_START.test(text[start])) continue;
    if (start + 1 >= wordEnd) {
      wordEnd = nameWordEnd(start);
      if (wordEnd < 0) continue;
      const surnameStart = skipWhile(text, wordEnd, SPACE);
      nameEnd = surnameStart > wordEnd ? nameWordEnd(surnameStart) : -1;
    }
    if (nameEnd < 0) continue;
    names.push(text.slice(start, nameEnd));
    prefix.lastIndex = nameEnd;
  }
  return names;
}

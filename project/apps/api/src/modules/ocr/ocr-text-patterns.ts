/**
 * Kural tabanlı OCR okumasının kalıpları. Metin kullanıcı belgesinden gelir (uzunluğu ve içeriği denetimsiz);
 * bu yüzden her arama metin boyuyla DOĞRUSAL sürer (CodeQL js/polynomial-redos).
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

const NAME_START = /[A-ZĞÜŞİÖÇ]/i;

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
 * `run` kümesindeki kesintisiz parçada, `first` ile başlayıp en az `minLength` karakter sonra gelen SON `suffix` ile
 * biten ilk metin. `run` bayrağı `g`, `suffix` bayrağı `y` olmalıdır.
 */
function findRunEndingWith(text: string, run: RegExp, first: RegExp, minLength: number, suffix: RegExp): string | undefined {
  for (const found of text.matchAll(run)) {
    const offset = found[0].search(first);
    if (offset < 0) continue;
    const start = found.index! + offset;
    for (let at = found.index! + found[0].length - 1; at >= start + minLength; at--) {
      suffix.lastIndex = at;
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
    text, /[A-ZĞÜŞİÖÇa-zğüşıöç\s]+/gi, NAME_START, 2,
    /(?:A\.?Ş\.?|LTD\.?\s*ŞTİ\.?|ANONİM\s*ŞİRKETİ|LİMİTED\s*ŞİRKETİ)/iy,
  );
}

/** "3. İcra Dairesi" ya da "… İcra Müdürlüğü" metni. */
export function findEnforcementOffice(text: string): string | undefined {
  return findNumberBefore(text, /\.\s*İcra\s*(?:Dairesi|Müdürlüğü)/gi)?.match
    ?? findRunEndingWith(text, /[\wğüşıöçĞÜŞİÖÇ\s]+/gi, /[^]/, 1, /İcra\s*(?:Dairesi|Müdürlüğü)/iy);
}

/** "Av. Ad Soyad" / "Avukat Ad Soyad" geçişlerindeki adlar, metindeki sırayla. */
export function findLawyerNames(text: string): string[] {
  const names: string[] = [];
  const prefix = /(?:av\.|avukat)\s*/gi;
  const letters = /[a-zğüşıöç]+/iy;
  const surname = /\s+[A-ZĞÜŞİÖÇ][a-zğüşıöç]+/iy;
  // Aynı kelimenin içinde birden çok önek olabilir: kelime sonu ve ardındaki soyad bir kez aranır.
  let wordEnd = -1;
  let nameEnd = -1;
  let found: RegExpExecArray | null;
  while ((found = prefix.exec(text)) !== null) {
    const start = prefix.lastIndex;
    if (start >= text.length || !NAME_START.test(text[start])) continue;
    if (start + 1 >= wordEnd) {
      letters.lastIndex = start + 1;
      if (!letters.test(text)) continue;
      wordEnd = letters.lastIndex;
      surname.lastIndex = wordEnd;
      nameEnd = surname.test(text) ? surname.lastIndex : -1;
    }
    if (nameEnd < 0) continue;
    names.push(text.slice(start, nameEnd));
    prefix.lastIndex = nameEnd;
  }
  return names;
}

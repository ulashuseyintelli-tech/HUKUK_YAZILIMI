/** Büyük / küçük harf ayrımı yapmaz. Türkçe kural i / İ ve ı / I çiftini tanır; genel kural "ICR" gibi noktasız yazılan numaraları korur. */
function includesText(value: string | null | undefined, text: string): boolean {
  if (!value) return false;
  return value.toLowerCase().includes(text.toLowerCase()) || value.toLocaleLowerCase("tr-TR").includes(text.toLocaleLowerCase("tr-TR"));
}

interface Named {
  name?: string | null;
  displayName?: string | null;
}

/** Adı ya da görünen adı aranan metni taşıyor mu? */
export const nameMatches = (named: Named | null | undefined, text: string): boolean => includesText(named?.name, text) || includesText(named?.displayName, text);

/** Dosya numarası, icra dosya numarası, birincil müvekkil ya da borçlu adı aranan metni taşıyor mu? */
export function caseTextMatches(
  row: { fileNumber: string; executionFileNumber?: string; client?: Named | null; debtors?: { debtor: Named }[] },
  text: string,
): boolean {
  return includesText(row.fileNumber, text) || includesText(row.executionFileNumber, text) || nameMatches(row.client, text)
    || (row.debtors ?? []).some(({ debtor }) => nameMatches(debtor, text));
}

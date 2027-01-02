/**
 * Dosyadan basılan belgelerin tarafları: kayıtlı şablon ile hazır PDF belgeleri aynı adı, numarayı ve adresi yazar.
 */
import { effectiveDebtorAddress } from '../debtor/address-verification-basis';
import { debtorIdentityColumns, fullAddressLine, isServableAddress } from '../template-engine/document-party';
import type { DocumentParty } from './template.service';

/**
 * Borçlunun belgeye yazılan bilgisi. Adres, takip talebiyle aynı kuraldan: kayıtlı adres satırı; hiç satırı olmayan eski kayıtta
 * borçlunun kendi alanı. Satır `debtor.debtorAddresses` ve `selectedAddress` ile yüklenmiş olmalıdır.
 *
 * <remarks>Çağrıldığı yerler: DocumentService.prepareDocumentData(), DocumentTemplateService.prepareVariablesFromCase().</remarks>
 */
export function debtorDocumentParty(row: any): DocumentParty {
  const { debtor } = row;
  const address = effectiveDebtorAddress<any>(row, debtor.debtorAddresses).address;
  const { identityNo, taxNo } = debtorIdentityColumns(debtor);
  return {
    name: debtor.name || 'Borçlu',
    identityNo: taxNo ?? identityNo,
    address: (address ? fullAddressLine({ address: address.street, district: address.district, city: address.city }) : debtor.debtorAddresses?.length ? '' : debtor.addresses?.primary) || undefined,
  };
}

/**
 * Tebliğe yarar adres ister sokak bilgisi: yalnız il ya da ilçe kayıtlıysa (sokak alanına yazılmış olsa da) borçlunun adresi yok sayılır.
 *
 * <remarks>Çağrıldığı yerler: DocumentService.prepareDocumentData() (89 ihbarnamelerinin adres kapısı).</remarks>
 */
export function hasDebtorStreet(row: any): boolean {
  const { address } = effectiveDebtorAddress<any>(row, row.debtor.debtorAddresses);
  return address ? isServableAddress(address.street, [address.district, address.city]) : isServableAddress(debtorDocumentParty(row).address);
}

export type PartyKey = 'creditor' | 'debtor';

/**
 * Takip belgesi şablonundaki taraf bölümünü (ör. `BORÇLU: {{debtor.name}}` satırı ve hemen altındaki kimlik / adres satırları) her taraf
 * için yineler; alanlar `debtor1`, `debtor2`… diye numaralanır. Bölüm dışında kalan `{{debtor.name}}` bütün adları yan yana yazar.
 * Kimlik ya da adres bölüm dışında istenmişse çok taraflı dosyada null döner: hangi tarafın yazılacağı belirsizdir.
 *
 * <remarks>Çağrıldığı yerler: DocumentTemplateService.generateDocument().</remarks>
 */
export function repeatPartyBlocks(content: string, key: PartyKey, count: number): string | null {
  if (count < 2) return content;
  // Adla başlayan satır; aynı satırda aynı tarafın öteki alanları da olabilir
  const starts = new RegExp(`^[^{}]*:\\s*\\{\\{\\s*${key}\\.name\\s*\\}\\}(?:[^{}]*\\{\\{\\s*${key}\\.[^{}]*\\}\\})*[^{}]*$`);
  const field = new RegExp(`\\b${key}\\.`, 'g');
  const out: string[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; ) {
    if (!starts.test(lines[i])) {
      if (new RegExp(`\\b${key}\\.(?!name\\b)`).test(lines[i])) return null;
      out.push(lines[i++]);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && lines[end].includes('{{') && new RegExp(`\\b${key}\\.`).test(lines[end])) end += 1;
    for (let party = 1; party <= count; party += 1) out.push(...lines.slice(i, end).map((line) => line.replace(field, `${key}${party}.`)));
    i = end;
  }
  return out.join('\n');
}

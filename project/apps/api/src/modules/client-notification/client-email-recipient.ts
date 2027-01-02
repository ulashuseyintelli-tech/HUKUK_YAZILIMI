/** Existing canonical EMAIL precedence; shared by approval binding and transport. */
export function clientEmailRecipient(client: {
  email?: string | null;
  contacts?: ReadonlyArray<{ type: string; isPrimary: boolean; value: string }>;
}): string | null {
  const contact = client.contacts?.find(c => c.type === 'EMAIL' && c.isPrimary)
    || client.contacts?.find(c => c.type === 'EMAIL');
  return contact?.value || client.email || null;
}

type EmailRecord = Parameters<typeof clientEmailRecipient>[0];
const folded = (values: string[]) => [...new Set(values.map(value => value.trim().toLowerCase()).filter(Boolean))].sort();

/** Alıcı olabilecek adresler: birden çok birincil ya da hiç birincil olmayan kayıtta alıcı satır sırasına bağlıdır; aynı önceliktekilerin tümü. */
function recipientCandidates(client: EmailRecord): string[] {
  const emails = (client.contacts ?? []).filter(c => c.type === 'EMAIL' && c.value);
  const primary = emails.filter(c => c.isPrimary);
  return folded(primary.length ? primary.map(c => c.value) : emails.length ? emails.map(c => c.value) : [client.email ?? '']);
}

/**
 * Güncelleme mali belgenin gideceği yeri değiştirdi mi: ekstrenin alıcısı değişti ya da kayda, mali bildirimde alıcı seçilebilen yeni bir
 * adres girdi. Yalnız harf / boşluk farkı ve kayıtlı adresin aynen geri yazılması değişiklik sayılmaz.
 * Caller: ClientService.update (adres değişikliği mali izin ister).
 */
export function clientEmailDestinationChanged(before: EmailRecord, after: EmailRecord): boolean {
  const all = (client: EmailRecord) => folded([...(client.contacts ?? []).filter(c => c.type === 'EMAIL').map(c => c.value), client.email ?? '']);
  const known = new Set(all(before));
  return recipientCandidates(before).join(' ') !== recipientCandidates(after).join(' ') || all(after).some(value => !known.has(value));
}

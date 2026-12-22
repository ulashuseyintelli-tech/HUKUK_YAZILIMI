import { BadRequestException } from '@nestjs/common';

/**
 * F08 R03 PR-9 (§3.17) — maskeli değer kaynağı ezemez (saf; DB / ağ yok).
 *
 * İç okuma yanıtları kimlik, telefon ve e-postayı maskeli gösterir (`pii-mask.util`: her maske tam
 * dört ardışık yıldız taşır — "100****46", "+905****33", "sy****@example.test", "****"). Denetim
 * kaydı gösterimi e-postayı üç yıldızla maskeler ("a***@alan", `client-audit.util`). Maskeli
 * gösterim bir okuma projeksiyonudur; güncelleme değeri olarak geri gelirse kaynak değerin üzerine
 * yazılmaz, istek reddedilir. Kural: üç ya da daha çok ardışık yıldız (gerçek kimlik, telefon ya da
 * e-posta değeri bunu taşımaz).
 *
 * Kimlik numaraları (tckn / vkn) HTTP yolunda bu korumadan ÖNCE DTO biçim denetimiyle (yalnız
 * rakam) reddedilir; koruma servis girişinde ikinci savunmadır.
 *
 * Kapsam yalnız müvekkil güncellemesinin kimlik ve iletişim alanlarıdır; yetkili alan ya da aktör
 * kapsamı değişmez. Yanıt alan ADINI taşır, değerini taşımaz.
 *
 * @remarks Çağrıldığı yer: ClientService.update() (yetki, nesne kapsamı ve sürüm okumasından sonra,
 * her kayıt okuması / yazımından önce). FINAL-R01 B06-a2: `findMaskedClientWriteFields` ve ret kodu ayrıca
 * PortalService.createPortalUser() tarafından portal hesabı e-postası için kullanılır (aynı kalıp, aynı kod).
 */
export const CLIENT_MASKED_VALUE_REJECTED = 'CLIENT_MASKED_VALUE_REJECTED';

const MASK_PATTERN = /\*{3,}/;
const SCALAR_FIELDS = ['tckn', 'vkn', 'identityNo', 'phone', 'email'] as const;
const CONTACT_LISTS = ['phones', 'emails'] as const;

const isMasked = (value: unknown): boolean => typeof value === 'string' && MASK_PATTERN.test(value);

/** Maske kalıbı taşıyan alan adları (ör. `phone`, `emails[1].value`); yoksa boş dizi. */
export function findMaskedClientWriteFields(data: Record<string, unknown> | null | undefined): string[] {
  if (!data || typeof data !== 'object') return [];
  const fields: string[] = [];
  for (const key of SCALAR_FIELDS) {
    if (isMasked(data[key])) fields.push(key);
  }
  for (const key of CONTACT_LISTS) {
    const list = data[key];
    if (!Array.isArray(list)) continue;
    list.forEach((entry, index) => {
      const value = entry && typeof entry === 'object' ? (entry as { value?: unknown }).value : entry;
      if (isMasked(value)) fields.push(`${key}[${index}].value`);
    });
  }
  return fields;
}

/** Maskeli değer taşıyan güncellemeyi 400 ile reddeder. */
export function assertNoMaskedClientWrite(data: Record<string, unknown> | null | undefined): void {
  const fields = findMaskedClientWriteFields(data);
  if (fields.length === 0) return;
  throw new BadRequestException({
    message:
      'Maskeli (yıldızlı) değer kaydedilemez. Alanı değiştirmeyecekseniz boş bırakmayın, isteğe eklemeyin; değiştirecekseniz tam değeri yazın.',
    reasonCode: CLIENT_MASKED_VALUE_REJECTED,
    fields,
  });
}

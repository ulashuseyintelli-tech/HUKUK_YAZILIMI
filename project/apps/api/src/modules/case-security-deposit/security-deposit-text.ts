import { ConflictException } from '@nestjs/common';

export const COLLECTION_LOOKS_LIKE_SECURITY_DEPOSIT = 'COLLECTION_LOOKS_LIKE_SECURITY_DEPOSIT';
const MESSAGE =
  'Ödeme kaydedilmedi: açıklama teminattan ya da depo edilen paradan söz ediyor. Teminat ödeme sayılmaz ve borçtan düşülmez; dosyanın Teminatlar bölümüne kaydedin. Bu para teminat değilse bunu açıkça onaylayıp yeniden kaydedin.';

/**
 * Metin teminattan söz ediyor mu? Banka metinleri "TEMINAT", "teminât", "T E M İ N A T" ya da harf arasında görünmez karakterle yazabilir; işaretler
 * ve görünmez karakterler atılır, tek tek yazılmış harfler birleştirilir. Tehiri icra, icranın geri bırakılması, depozito ve kira dışındaki "depo" da
 * sorulur. Harf ve rakam dışındaki her öbek aramadan önce tek boşluğa iner; uzun işaret dizisi aramayı yavaşlatmaz. Eşleşme kaydı reddetmez, yalnız kişinin onayını ister.
 * Aynı kural ekranda: apps/web/src/lib/security-deposit.ts.
 */
const DEPOSIT_TEXT = /teminat|tehir ?i? ?icra|geri ?birakil|depozit|(?<![a-z0-9])depo(?: ?edil|(?![a-z0-9]| ?kira))/;
const mentionsDeposit = (text: string): boolean => {
  const plain = text.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/ı/g, 'i');
  const spelled = plain.replace(/(?<![a-z0-9])([a-z])[^a-z0-9]+(?=[a-z](?![a-z0-9]))/g, '$1');
  return [plain, spelled, plain.replace(/[^a-z0-9\s]/g, '')].some((form) => DEPOSIT_TEXT.test(form.replace(/[^a-z0-9]+/g, ' ')));
};
export const mentionsSecurityDeposit = (...texts: unknown[]): boolean => texts.some((text) => typeof text === 'string' && mentionsDeposit(text));

/**
 * Soru 25-A: teminat kendiliğinden ödeme sayılmaz. Açıklaması teminattan söz eden para, kişi teminat olmadığını açıkça onaylamadan
 * tahsilat olarak yazılmaz. Kuşkuda kayıt oluşmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CollectionService.create() → POST /collections, POST /cases/:id/collections, POST /bank/transactions/:id/match, üçüncü kişi (haricî dosya) tahsilatı
 * </remarks>
 */
export function assertNotSecurityDeposit(dto: { description?: unknown; notes?: unknown; confirmedNotSecurityDeposit?: unknown }): void {
  if (dto.confirmedNotSecurityDeposit !== true && mentionsSecurityDeposit(dto.description, dto.notes)) {
    throw new ConflictException({ code: COLLECTION_LOOKS_LIKE_SECURITY_DEPOSIT, message: MESSAGE });
  }
}

/**
 * Kayıtlı tahsilatın açıklaması ya da notu sonradan teminat diye değiştirilirse aynı onay istenir; ödeme sayılmaya devam eden para
 * sessizce teminat diye adlandırılmaz.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.update() → PUT /collections/:id, CaseService.updateCollection() → PATCH /cases/:id/collections/:collectionId.</remarks>
 */
export function assertUpdateNotSecurityDeposit(changedFields: readonly string[], values: Record<string, unknown>, confirmed: unknown): void {
  const changed = ['description', 'notes'].filter((field) => changedFields.includes(field)).map((field) => values[field]);
  if (confirmed !== true && mentionsSecurityDeposit(...changed)) {
    throw new ConflictException({
      code: COLLECTION_LOOKS_LIKE_SECURITY_DEPOSIT,
      message: 'Değişiklik kaydedilmedi: açıklama teminattan ya da depo edilen paradan söz ediyor, oysa bu kayıt ödeme sayılıyor ve borçtan düşülüyor. Para teminatsa tahsilatı iptal ettirip dosyanın Teminatlar bölümüne kaydedin; değilse bunu açıkça onaylayın.',
    });
  }
}

import { Matches, MaxLength } from 'class-validator';

/**
 * FINAL-R04: yeni alacak kaleminin açıklaması, istemcinin "Alacak kalemi türü seçilmelidir." doğrulama iletisi olamaz
 * (metin takip talebine kalem adı olarak basılıyordu). Yalnız kalem OLUŞTURMA gövdelerinde kullanılır; eski kaydın
 * düzenlenmesi engellenmez.
 */
export const IsClaimDescription = () =>
  Matches(/^(?!\s*Alacak kalemi türü seçilmelidir\.?\s*$)/, {
    message: 'Kalem açıklaması yerine doğrulama iletisi gelmiş; alacak kaleminin türünü seçip yeniden gönderin.',
  });

/** Kalem açıklaması belgede tek satırın adıdır; tarih denetimi metnin tamamını okur. */
export const CLAIM_DESCRIPTION_MAX_LENGTH = 2000;

/** Kalem açıklamasının uzunluk sınırı: taslak, kalem ve dosya kalemi gövdelerinin oluşturma ve düzenleme uçlarında aynıdır. */
export const IsClaimDescriptionLength = () =>
  MaxLength(CLAIM_DESCRIPTION_MAX_LENGTH, { message: `Kalem açıklaması en çok ${CLAIM_DESCRIPTION_MAX_LENGTH} karakter olabilir.` });

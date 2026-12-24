import { Matches } from 'class-validator';

/**
 * FINAL-R04: yeni alacak kaleminin açıklaması, istemcinin "Alacak kalemi türü seçilmelidir." doğrulama iletisi olamaz
 * (metin takip talebine kalem adı olarak basılıyordu). Yalnız kalem OLUŞTURMA gövdelerinde kullanılır; eski kaydın
 * düzenlenmesi engellenmez.
 */
export const IsClaimDescription = () =>
  Matches(/^(?!\s*Alacak kalemi türü seçilmelidir\.?\s*$)/, {
    message: 'Kalem açıklaması yerine doğrulama iletisi gelmiş; alacak kaleminin türünü seçip yeniden gönderin.',
  });

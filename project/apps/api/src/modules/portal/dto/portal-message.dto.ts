import { IsOptional, IsString, Matches, MaxLength } from "class-validator";

/**
 * F09 R03 PR-6 — portal mesaj gönderme gövdesi (müvekkil → büro ve büro → müvekkil ORTAK).
 *
 * Önceden iki uç da satır içi tip (`{ content; caseId? }`) kullanıyordu; global ValidationPipe metatype'ı `Object` görüp
 * HİÇ doğrulamıyordu (metin olmayan değer 500'e düşüyor, boş ve sınırsız uzunlukta metin yazılıyordu).
 *
 * Üst sınır pakette sayı olarak verilmedi; depodaki uzun serbest metin emsali kullanıldı (`create-client.dto.ts` `notes`
 * ve KVKK başvuru yanıtı: 5000). Sınır yalnız YENİ yazımı reddeder; daha uzun eski mesajlar okunmaya devam eder.
 * İçerik OLDUĞU GİBİ saklanır (kırpılmış kopya yazılmaz); yalnız tamamı boşluk olan metin reddedilir.
 *
 * `caseId` burada yalnız izinli alan olarak tanımlanır; biçim ve kapsam denetimi tek yerde, serviste kalır
 * (`resolveCaseReference`, CLIENT-K1 — her geçersiz referans AYNI 400 iletisini alır).
 */
export const PORTAL_MESSAGE_MAX_LENGTH = 5000;
export const PORTAL_MESSAGE_CONTENT_INVALID = `Mesaj metni boş olamaz ve en fazla ${PORTAL_MESSAGE_MAX_LENGTH} karakter olabilir`;

export class PortalSendMessageDto {
  @IsString({ message: PORTAL_MESSAGE_CONTENT_INVALID })
  @Matches(/\S/, { message: PORTAL_MESSAGE_CONTENT_INVALID })
  @MaxLength(PORTAL_MESSAGE_MAX_LENGTH, { message: PORTAL_MESSAGE_CONTENT_INVALID })
  content: string;

  @IsOptional()
  caseId?: unknown;
}

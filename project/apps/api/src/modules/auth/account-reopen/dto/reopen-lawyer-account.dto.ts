import { Transform } from "class-transformer";
import { IsNotEmpty, IsString, Matches, MaxLength } from "class-validator";

export class ReopenLawyerAccountDto {
  /** Denetim izine yazılır. */
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: "Hesabı yeniden açma gerekçesini yazın." })
  @MaxLength(1000, { message: "Gerekçe en fazla 1000 karakter olabilir." })
  reason: string;

  /** Yöneticinin gördüğü incelemenin parmak izi. Kart veya hesap bu arada değiştiyse istek reddedilir. */
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  reviewFingerprint: string;
}

import {
  Allow,
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  ValidateIf,
} from 'class-validator';
import { StaffType } from '@prisma/client';

/**
 * OFFICE-P5-SECURITY-COMPLETION-R01 / P5-B04 (S3) — typed DTO validation.
 *
 * ÖLÇÜM: staff mutasyon gövdeleri `body: any` idi → global ValidationPipe metatype
 * `Object` gördüğü için HİÇ doğrulama/whitelist uygulamıyordu; alan filtresi yalnız
 * servis allow-map'indeydi. Bu DTO'lar allow-map'in BİREBİR alan kümesini tipler —
 * yeni alan/serbestlik EKLEMEZ (`userId` bilinçli olarak yazılabilir DEĞİLDİR; kimlik
 * köprüsü yalnız kanonik auth/invite yolundan kurulur).
 *
 * @Allow() passthrough bloğu: ölçülen tüketici (cases/new StaffDetailModal,
 * P5-B03 §5 site #8) GET /staff listesinden gelen SATIRIN TAMAMINI geri PUT eder
 * (id/tenantId/officeId/userId/createdAt/updatedAt/isActive dahil). Global pipe
 * `forbidNonWhitelisted: true` olduğundan bu anahtarlar DTO'da tanınmazsa istek 400 olur
 * ve F01-YETKİLİ akış kırılırdı (owner yasağı). Bu alanlar TANINIR ama servis
 * allow-map'inde olmayanlar persist EDİLMEZ (bugünkü davranışla birebir: sessizce yok sayılır).
 */
class StaffMutationPassthroughDto {
  @Allow() id?: unknown;
  @Allow() tenantId?: unknown;
  @Allow() officeId?: unknown;
  @Allow() userId?: unknown; // allow-map'te YOK → asla persist edilmez
  @Allow() createdAt?: unknown;
  @Allow() updatedAt?: unknown;
  @Allow() user?: unknown; // savunmacı: olası nested echo
  @Allow() caseAssignments?: unknown; // savunmacı: findOne include echo'su
}

export class CreateStaffDto extends StaffMutationPassthroughDto {
  @IsString() firstName: string;
  @IsString() lastName: string;

  @IsOptional() @IsString() tckn?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() mobilePhone?: string;
  @IsOptional() @IsString() whatsappPhone?: string;
  @IsOptional() @IsEnum(StaffType) staffType?: StaffType;

  @IsOptional() @IsBoolean() canCreateCase?: boolean;
  @IsOptional() @IsBoolean() canEditCase?: boolean;
  @IsOptional() @IsBoolean() canGenerateDocuments?: boolean;
  @IsOptional() @IsBoolean() canApproveDocuments?: boolean;
  @IsOptional() @IsBoolean() canSeeFinance?: boolean;
  @IsOptional() @IsBoolean() canApproveFinance?: boolean;
  @IsOptional() @IsBoolean() canPrepareCollectionDisposition?: boolean;
  @IsOptional() @IsBoolean() canSendNotifications?: boolean;
  @IsOptional() @IsBoolean() isDefaultForNewCases?: boolean;

  @IsOptional() @IsInt() sortOrder?: number;

  // PR-S duplicate-handling kontratı: "Ayrı kişi olarak kaydet" onayı.
  @IsOptional() @IsBoolean() forceCreate?: boolean;
}

export class UpdateStaffDto extends StaffMutationPassthroughDto {
  @IsOptional() @IsString() firstName?: string;
  @IsOptional() @IsString() lastName?: string;
  @IsOptional() @IsString() tckn?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() mobilePhone?: string;
  @IsOptional() @IsString() whatsappPhone?: string;
  @IsOptional() @IsEnum(StaffType) staffType?: StaffType;

  @IsOptional() @IsBoolean() canCreateCase?: boolean;
  @IsOptional() @IsBoolean() canEditCase?: boolean;
  @IsOptional() @IsBoolean() canGenerateDocuments?: boolean;
  @IsOptional() @IsBoolean() canApproveDocuments?: boolean;
  @IsOptional() @IsBoolean() canSeeFinance?: boolean;
  @IsOptional() @IsBoolean() canApproveFinance?: boolean;
  @IsOptional() @IsBoolean() canPrepareCollectionDisposition?: boolean;
  @IsOptional() @IsBoolean() canSendNotifications?: boolean;
  @IsOptional() @IsBoolean() isDefaultForNewCases?: boolean;

  @IsOptional() @IsInt() sortOrder?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;

  // PR-U3 duplicate-handling kontratı: isim-benzerliği review onayı (persist edilmez).
  @IsOptional() @IsBoolean() confirmSimilarNameUpdate?: boolean;

  // FINAL-R01 B14: formun açıldığı andaki kart sürümü (okunan `updatedAt`, ISO-8601). Verilirse kart kilit altında
  // hâlâ o sürümde değilse 409 STAFF_REVIEW_STALE döner ve hiçbir alan yazılmaz. Persist edilmez. Alan verilmezse
  // davranış eskisiyle birebir aynıdır; satır yankısındaki `updatedAt` (yukarıdaki passthrough) sürüm SAYILMAZ.
  @ValidateIf((_object, value) => value !== undefined) @IsISO8601({ strict: true }) expectedUpdatedAt?: string;
}

/**
 * O-5 (owner 05.11.2026, C politikası): pasif personelin yeniden etkinleştirilmesi AYRI bir yaşam
 * döngüsü işlemidir (`POST /staff/:id/reactivate`). Yönetici kartın izinlerini gözden geçirir ve
 * bütün izin kümesini AÇIKÇA gönderir: hiçbir alan eski karttan ya da varsayılandan sessizce
 * alınmaz (hepsi zorunlu). Kimlik / iletişim alanı, hesap bağı ve passthrough YOK — bilinmeyen
 * anahtar global pipe'ta (forbidNonWhitelisted) 400 olur.
 */
export class ReactivateStaffDto {
  @IsEnum(StaffType) staffType: StaffType;

  @IsBoolean() canCreateCase: boolean;
  @IsBoolean() canEditCase: boolean;
  @IsBoolean() canGenerateDocuments: boolean;
  @IsBoolean() canApproveDocuments: boolean;
  @IsBoolean() canSeeFinance: boolean;
  @IsBoolean() canApproveFinance: boolean;
  @IsBoolean() canPrepareCollectionDisposition: boolean;
  @IsBoolean() canSendNotifications: boolean;
  @IsBoolean() isDefaultForNewCases: boolean;
}

/**
 * O-5b (owner 05.11.2026, A politikası): yeniden etkinleştirilmiş personelin KAPALI giriş hesabını açma
 * (`POST /staff/:id/account-reopen`). Yönetici önce inceleme okumasını (`GET /staff/:id/account-reopen-review`)
 * görür; onay o incelemenin parmak izine bağlıdır. `keepGrantIds` incelemede listelenen F02 büro geneli ALLOW
 * kayıtlarından KORUNACAK olanlardır (boş dizi = hiçbiri korunmaz); listelenmeyen her ALLOW sona erer.
 * Rol, parola, kimlik ya da başka alan bu gövdeyle değiştirilemez (forbidNonWhitelisted → 400).
 */
export class ReopenStaffAccountDto {
  @IsString() @Matches(/^[a-f0-9]{64}$/) reviewFingerprint: string;

  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  keepGrantIds: string[];

  // G1/G2 is a separate write-permission review; omission is compatible only when no contact ALLOW exists.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  keepContactGrantIds?: string[];
}

export class UpdateStaffOrderDto {
  @IsArray()
  @IsString({ each: true })
  staffIds: string[];
}

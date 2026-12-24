import {
  IsString,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsArray,
  ValidateNested,
  Length,
  Matches,
  IsDateString,
  IsInt,
  Min,
  Max,
  Allow,
  ValidateIf,
} from "class-validator";
import { Type } from "class-transformer";
import { AddressSource, AddressSubType, AddressType as StoredAddressType } from "@prisma/client";

// ==================== ENUMS ====================

export enum DebtorType {
  INDIVIDUAL = "INDIVIDUAL",
  COMPANY = "COMPANY",
  PUBLIC_INSTITUTION = "PUBLIC_INSTITUTION",
  ESTATE = "ESTATE", // Tereke (Miras Ortaklığı)
}

export enum DebtorRiskLevel {
  DUSUK = "DUSUK",
  ORTA = "ORTA",
  YUKSEK = "YUKSEK",
  COK_YUKSEK = "COK_YUKSEK",
}

export enum PublicInstitutionType {
  BAKANLIK = "BAKANLIK",
  BELEDIYE = "BELEDIYE",
  IL_OZEL_IDARESI = "IL_OZEL_IDARESI",
  UNIVERSITE = "UNIVERSITE",
  KIT = "KIT",
  DIGER_KAMU = "DIGER_KAMU",
}

export enum AddressType {
  EV = "EV",
  IS = "IS",
  TEBLIGAT = "TEBLIGAT",
  MERNIS = "MERNIS",
  KEP = "KEP",
}

// ==================== ADDRESS DTO ====================

export class CreateDebtorAddressDto {
  @IsEnum(AddressType)
  addressType: AddressType;

  @IsString()
  street: string;

  @IsString()
  city: string;

  @IsString()
  @IsOptional()
  district?: string;

  @IsString()
  @IsOptional()
  postalCode?: string;

  @IsString()
  @IsOptional()
  country?: string;

  @IsBoolean()
  @IsOptional()
  isPrimary?: boolean;

  @IsBoolean()
  @IsOptional()
  isMernis?: boolean;

  // DBND-D6A-2: mutasyonun yapıldığı case bağlamı (varsa) — cross-case bildirim fan-out'unda bu case'i
  // hariç tutmak için. Route bugün caseId taşımadığından çoğu çağrıda gönderilmez (opsiyonel).
  @IsString()
  @IsOptional()
  sourceCaseId?: string;
}

/**
 * POST /debtors/:id/addresses gövdesi. Borçlu listesi `addressType`, borçlu ayrıntısındaki adres formu `type` + `source` yollar (R03D-06).
 * Biri zorunludur; `type` verilirse `source` da zorunludur.
 */
export class AddDebtorAddressDto extends CreateDebtorAddressDto {
  @ValidateIf((dto: AddDebtorAddressDto) => dto.type == null)
  override addressType: AddressType;

  @IsEnum(StoredAddressType)
  @IsOptional()
  type?: StoredAddressType;

  @ValidateIf((dto: AddDebtorAddressDto) => dto.type != null)
  @IsEnum(AddressSource)
  source?: AddressSource;

  @IsEnum(AddressSubType)
  @IsOptional()
  subType?: AddressSubType;

  @IsString()
  @IsOptional()
  notes?: string;
}

export class UpdateDebtorAddressDto {
  @IsEnum(AddressType)
  @IsOptional()
  addressType?: AddressType;

  @IsString()
  @IsOptional()
  street?: string;

  @IsString()
  @IsOptional()
  city?: string;

  @IsString()
  @IsOptional()
  district?: string;

  @IsString()
  @IsOptional()
  postalCode?: string;

  @IsString()
  @IsOptional()
  country?: string;

  @IsBoolean()
  @IsOptional()
  isPrimary?: boolean;

  @IsBoolean()
  @IsOptional()
  isMernis?: boolean;

  // Bu güncellemenin hangi dosyadan tetiklendiği — DebtorAddress kolonu DEĞİL. İki bağımsız
  // tüketici var: DBND-D6A-1 (audit metadata'ya yazar, pull/computed alert'te kendi dosyanı
  // hariç tutmak için) ve DBND-D6A-2 (persistent cross-case notification fan-out'unda case
  // hariç tutmak için, bkz CreateDebtorAddressDto.sourceCaseId). Aralarında kod bağı yok.
  @IsString()
  @IsOptional()
  sourceCaseId?: string;
}

// ==================== ESTATE HEIR DTO ====================

export class CreateEstateHeirDto {
  @IsString()
  name: string;

  @IsString()
  @IsOptional()
  @Length(11, 11, { message: "TCKN 11 haneli olmalıdır" })
  @Matches(/^[0-9]+$/, { message: "TCKN sadece rakam içermelidir" })
  tckn?: string;

  @IsString()
  @IsOptional()
  address?: string;

  @IsString()
  @IsOptional()
  city?: string;

  @IsString()
  @IsOptional()
  district?: string;

  @IsString()
  @IsOptional()
  shareRatio?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @IsString()
  @IsOptional()
  email?: string;
}

// ==================== DEBTOR DTO ====================

export class CreateDebtorDto {
  @IsEnum(DebtorType)
  type: DebtorType;

  // PR-D: kimlik (TCKN/VKN) YOKKEN aynı/benzer isim review'ını bilinçli olarak geç ("ayrı kişi olarak kaydet").
  @IsBoolean()
  @IsOptional()
  forceCreate?: boolean;

  // === INDIVIDUAL (Gerçek Kişi) ===
  @IsString()
  @IsOptional()
  firstName?: string;

  @IsString()
  @IsOptional()
  lastName?: string;

  @IsString()
  @IsOptional()
  @Length(11, 11, { message: "TCKN 11 haneli olmalıdır" })
  @Matches(/^[0-9]+$/, { message: "TCKN sadece rakam içermelidir" })
  tckn?: string;

  @IsString()
  @IsOptional()
  gender?: string;

  @IsDateString()
  @IsOptional()
  birthDate?: string;

  @IsString()
  @IsOptional()
  fatherName?: string;

  @IsString()
  @IsOptional()
  motherName?: string;

  @IsString()
  @IsOptional()
  birthPlace?: string;

  // === COMPANY (Tüzel Kişi) ===
  @IsString()
  @IsOptional()
  companyName?: string;

  @IsString()
  @IsOptional()
  @Length(10, 10, { message: "VKN 10 haneli olmalıdır" })
  @Matches(/^[0-9]+$/, { message: "VKN sadece rakam içermelidir" })
  vkn?: string;

  @IsString()
  @IsOptional()
  taxOffice?: string;

  @IsString()
  @IsOptional()
  mersisNo?: string;

  @IsString()
  @IsOptional()
  tradeRegisterNo?: string;

  // === PUBLIC_INSTITUTION (Kamu Kurumu) ===
  @IsString()
  @IsOptional()
  institutionName?: string;

  @IsString()
  @IsOptional()
  detsisNo?: string;

  @IsEnum(PublicInstitutionType)
  @IsOptional()
  institutionType?: PublicInstitutionType;

  @IsString()
  @IsOptional()
  parentInstitution?: string;

  @IsString()
  @IsOptional()
  authorizedPerson?: string;

  // === ESTATE (Tereke - Miras Ortaklığı) ===
  @IsString()
  @IsOptional()
  deceasedName?: string;

  @IsString()
  @IsOptional()
  @Length(11, 11, { message: "Muris TCKN 11 haneli olmalıdır" })
  @Matches(/^[0-9]+$/, { message: "Muris TCKN sadece rakam içermelidir" })
  deceasedTckn?: string;

  @IsDateString()
  @IsOptional()
  deathDate?: string;

  @IsString()
  @IsOptional()
  inheritanceDocPath?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateEstateHeirDto)
  @IsOptional()
  estateHeirs?: CreateEstateHeirDto[];

  // === İLETİŞİM ===
  @IsString()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @IsString()
  @IsOptional()
  kepAddress?: string;

  // === RİSK ===
  @IsEnum(DebtorRiskLevel)
  @IsOptional()
  riskLevel?: DebtorRiskLevel;

  @IsString()
  @IsOptional()
  riskNotes?: string;

  @IsString()
  @IsOptional()
  notes?: string;

  // === ADRESLER ===
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateDebtorAddressDto)
  @IsOptional()
  addresses?: CreateDebtorAddressDto[];

  // === ADDRESS INTAKE MODE ===
  @IsBoolean()
  @IsOptional()
  clientConfirmed?: boolean; // Adresler müvekkilden alındı mı?
}

export class UpdateDebtorDto {
  @IsEnum(DebtorType)
  @IsOptional()
  type?: DebtorType;

  // PR-U2: isim DEĞİŞİRKEN benzer-isim review'ını bilinçli geç ("Benzerliğe rağmen güncelle").
  // Yalnız isim-review'ı geçer; kesin kimlik (TCKN/VKN) collision block'unu GEÇMEZ.
  @IsBoolean()
  @IsOptional()
  confirmSimilarNameUpdate?: boolean;

  // === INDIVIDUAL ===
  @IsString()
  @IsOptional()
  firstName?: string;

  @IsString()
  @IsOptional()
  lastName?: string;

  @IsString()
  @IsOptional()
  @Length(11, 11, { message: "TCKN 11 haneli olmalıdır" })
  @Matches(/^[0-9]+$/, { message: "TCKN sadece rakam içermelidir" })
  tckn?: string;

  @IsString()
  @IsOptional()
  gender?: string;

  @IsDateString()
  @IsOptional()
  birthDate?: string;

  @IsString()
  @IsOptional()
  fatherName?: string;

  @IsString()
  @IsOptional()
  motherName?: string;

  @IsString()
  @IsOptional()
  birthPlace?: string;

  // === COMPANY ===
  @IsString()
  @IsOptional()
  companyName?: string;

  @IsString()
  @IsOptional()
  @Length(10, 10, { message: "VKN 10 haneli olmalıdır" })
  @Matches(/^[0-9]+$/, { message: "VKN sadece rakam içermelidir" })
  vkn?: string;

  @IsString()
  @IsOptional()
  taxOffice?: string;

  @IsString()
  @IsOptional()
  mersisNo?: string;

  @IsString()
  @IsOptional()
  tradeRegisterNo?: string;

  // === PUBLIC_INSTITUTION ===
  @IsString()
  @IsOptional()
  institutionName?: string;

  @IsString()
  @IsOptional()
  detsisNo?: string;

  @IsEnum(PublicInstitutionType)
  @IsOptional()
  institutionType?: PublicInstitutionType;

  @IsString()
  @IsOptional()
  parentInstitution?: string;

  @IsString()
  @IsOptional()
  authorizedPerson?: string;

  // === ESTATE (Tereke) - PR-D2b: Debtor.update() içinde çözülür, ayrı endpoint yok ===
  @IsString()
  @IsOptional()
  deceasedName?: string;

  @IsString()
  @IsOptional()
  @Length(11, 11, { message: "Muris TCKN 11 haneli olmalıdır" })
  @Matches(/^[0-9]+$/, { message: "Muris TCKN sadece rakam içermelidir" })
  deceasedTckn?: string;

  @IsDateString()
  @IsOptional()
  deathDate?: string;

  @IsString()
  @IsOptional()
  inheritanceDocPath?: string;

  // estateHeirs gönderilirse mevcut mirasçı listesi REPLACE edilir (deleteMany+create, transaction).
  // Gönderilmezse mirasçılara dokunulmaz. (Ayrı incremental endpoint yok — ürün kararı.)
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateEstateHeirDto)
  @IsOptional()
  estateHeirs?: CreateEstateHeirDto[];

  // === İLETİŞİM ===
  @IsString()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @IsString()
  @IsOptional()
  kepAddress?: string;

  // === RİSK ===
  @IsEnum(DebtorRiskLevel)
  @IsOptional()
  riskLevel?: DebtorRiskLevel;

  @IsString()
  @IsOptional()
  riskNotes?: string;

  @IsString()
  @IsOptional()
  notes?: string;

  // Bu güncellemenin hangi dosyadan tetiklendiği — Debtor kolonu DEĞİL. İki bağımsız tüketici
  // var: DBND-D6A-1 (audit metadata'ya yazar, pull/computed alert'te kendi dosyanı hariç
  // tutmak için) ve DBND-D6A-2 (persistent cross-case notification fan-out'unda case hariç
  // tutmak için). Route bugün caseId taşımadığından çoğu çağrıda gönderilmez. Aralarında kod
  // bağı yok.
  @IsString()
  @IsOptional()
  sourceCaseId?: string;
}

// ==================== SEARCH & FILTER DTO ====================

export class SearchDebtorsDto {
  @IsString()
  @IsOptional()
  search?: string;

  @IsEnum(DebtorType)
  @IsOptional()
  type?: DebtorType;

  @IsEnum(DebtorRiskLevel)
  @IsOptional()
  riskLevel?: DebtorRiskLevel;

  @IsString()
  @IsOptional()
  city?: string;
}

// ==================== DEBTOR INTELLIGENCE DTO (PR-D4e-3a) ====================

export enum DebtorIntelType {
  LOCATION_VERIFICATION = "LOCATION_VERIFICATION",
  ACTIVITY_CHECK = "ACTIVITY_CHECK",
  ASSET_SIGHTING = "ASSET_SIGHTING",
  NEIGHBOR_CONFIRM = "NEIGHBOR_CONFIRM",
}

export enum DebtorIntelResult {
  PENDING_VERIFICATION = "PENDING_VERIFICATION",
  IN_FIELD = "IN_FIELD",
  VERIFIED_PRESENT = "VERIFIED_PRESENT",
  VERIFIED_ABSENT = "VERIFIED_ABSENT",
  INCONCLUSIVE = "INCONCLUSIVE",
  NOT_FOUND = "NOT_FOUND",
}

export class CreateDebtorIntelligenceDto {
  @IsString()
  @IsOptional()
  addressId?: string;

  @IsString()
  @IsOptional()
  caseId?: string;

  @IsEnum(DebtorIntelType)
  intelType: DebtorIntelType;

  @IsEnum(DebtorIntelResult)
  result: DebtorIntelResult;

  @IsInt()
  @Min(0)
  @Max(100)
  @IsOptional()
  confidence?: number;

  @Allow() // serbest Json (foto/koordinat referansları); whitelist'te korunur
  @IsOptional()
  evidence?: any;

  @IsString()
  @IsOptional()
  note?: string;
}

// ==================== DUPLICATE CHECK DTO ====================

export class CheckDuplicateDto {
  @IsEnum(DebtorType)
  type: DebtorType;

  /** Tereke borçlusunda murisin TCKN'si. */
  @IsString()
  @IsOptional()
  deceasedTckn?: string;

  @IsString()
  @IsOptional()
  tckn?: string;

  @IsString()
  @IsOptional()
  vkn?: string;

  @IsString()
  @IsOptional()
  detsisNo?: string;
}

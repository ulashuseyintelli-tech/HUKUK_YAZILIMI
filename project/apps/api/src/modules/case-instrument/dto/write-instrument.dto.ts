import { InstrumentType } from '@prisma/client';
import { Transform, type TransformFnParams } from 'class-transformer';
import { Allow, IsArray, IsBoolean, IsEnum, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateBy, ValidateIf } from 'class-validator';
import { toTurkeyCalendarDay } from '../../../common/turkey-calendar';
import { Currency } from '../../case/dto/case.dto';
import { IsKurusAmount } from '../../claim-item/claim-amount.validator';

/** `CaseInstrument.amount` sütununun üst sınırı (15 hane, 2 ondalık). */
const MAX_AMOUNT = 9_999_999_999_999.99;
const trimmed = ({ value }: TransformFnParams) => (typeof value === 'string' ? value.trim() : value);
/** Boş değer kayıtlı günü siler (vade, protesto, karşılıksız günü); dolu değer denetlenir. */
const isFilled = (_: unknown, value: unknown) => value !== undefined && value !== null && value !== '';

/** Takvimde olan gün. `new Date('2026-02-30')` sessizce ileri kaydığı için ayrıca bakılır. */
const IsCalendarDay = (label: string) => ValidateBy({
  name: 'isCalendarDay',
  validator: {
    validate: (value) => typeof value === 'string' && value.length <= 40 && toTurkeyCalendarDay(value) !== null,
    defaultMessage: () => `${label} takvimde olan bir gün olmalı (YYYY-AA-GG).`,
  },
});
/** Zincir ve aval içeriği nesne ya da listedir; biçimini zincir ekranı üretir. */
const IsJsonStructure = () => ValidateBy({
  name: 'isJsonStructure', validator: { validate: (value) => typeof value === 'object', defaultMessage: () => 'Ciranta bilgisi geçerli değil.' },
});
const Text = (label: string, max = 500): PropertyDecorator => (target, key) => {
  IsOptional()(target, key);
  IsString({ message: `${label} metin olmalı.` })(target, key as string);
  MaxLength(max, { message: `${label} en çok ${max} karakter olabilir.` })(target, key as string);
};
/** Verildiyse geçerli olmalı; `null` gönderilirse de reddedilir (zorunlu sütun boşaltılamaz). */
const IfGiven = () => ValidateIf((_, value) => value !== undefined);

/** Yeni kayıt ve düzeltmenin ortak alanları. */
class InstrumentFields {
  @ValidateIf(isFilled) @IsCalendarDay('Vade tarihi') maturityDate?: string | null;

  @IfGiven() @IsEnum(Currency, { message: 'Para birimi TRY, USD, EUR, GBP ya da CHF olmalı.' }) currency?: Currency;

  @Text('Banka') bankName?: string | null;
  @Text('Şube') bankBranch?: string | null;
  @Text('Banka kodu') bankCode?: string | null;
  @Text('Hesap no') accountNo?: string | null;
  @Text('Keşideci adı') drawerName?: string | null;
  @Text('Keşideci kimlik no') drawerIdentity?: string | null;
  @Text('Alacaklı adı') payeeName?: string | null;
  @Text('Alacaklı kimlik no') payeeIdentity?: string | null;

  @IsOptional() @IsJsonStructure() endorsers?: object | null;
  @IsOptional() @IsArray({ message: 'Aval bilgisi liste olmalı.' }) avals?: unknown[] | null;

  @IfGiven() @IsBoolean({ message: 'Protesto bilgisi evet ya da hayır olmalı.' }) isProtested?: boolean;
  @ValidateIf(isFilled) @IsCalendarDay('Protesto tarihi') protestDate?: string | null;
  @Text('Protesto no') protestNo?: string | null;
  @IfGiven() @IsBoolean({ message: 'Karşılıksız bilgisi evet ya da hayır olmalı.' }) isBounced?: boolean;
  @ValidateIf(isFilled) @IsCalendarDay('Karşılıksız tarihi') bounceDate?: string | null;
  @Text('Karşılıksız nedeni') bounceReason?: string | null;
  @Text('Notlar', 5000) notes?: string | null;

  /** İbraz günü ve dayanağı: ilk kayıtta CheckPresentmentDayDto kurallarıyla servis denetler, düzeltmede servis reddeder. */
  @Allow() presentmentDate?: string | null;
  @Allow() sourceReference?: string;
}

const Type = () => IsEnum(InstrumentType, { message: 'Evrak türü çek, senet, bono ya da poliçe olmalı.' });
const Serial = (): PropertyDecorator => (target, key) => {
  Transform(trimmed)(target, key);
  IsString({ message: 'Seri no metin olmalı.' })(target, key as string);
  Matches(/\S/, { message: 'Seri no yazın.' })(target, key as string);
  MaxLength(500, { message: 'Seri no en çok 500 karakter olabilir.' })(target, key as string);
};
const Amount = (): PropertyDecorator => (target, key) => {
  IsNumber({ allowNaN: false, allowInfinity: false }, { message: 'Tutar sayı olmalı.' })(target, key as string);
  Min(0.01, { message: 'Tutar sıfırdan büyük olmalı.' })(target, key as string);
  Max(MAX_AMOUNT, { message: 'Tutar kaydedilebilecek üst sınırı aşıyor.' })(target, key as string);
  IsKurusAmount()(target, key as string);
};

/** POST /case-instruments gövdesi. */
export class CreateInstrumentDto extends InstrumentFields {
  @IsString({ message: 'Dosya seçilmedi.' }) caseId: string;
  @Type() instrumentType: InstrumentType;
  @Serial() serialNo: string;
  @IsCalendarDay('Düzenleme tarihi') issueDate: string;
  @Amount() amount: number;
}

/** PUT /case-instruments/:id gövdesi: yalnız gönderilen alan değişir. */
export class UpdateInstrumentDto extends InstrumentFields {
  /** Kayıt bu yoldan başka dosyaya taşınmaz; değer yok sayılır. */
  @Allow() caseId?: unknown;
  @IfGiven() @Type() instrumentType?: InstrumentType;
  @IfGiven() @Serial() serialNo?: string;
  @IfGiven() @IsCalendarDay('Düzenleme tarihi') issueDate?: string;
  @IfGiven() @Amount() amount?: number;
}

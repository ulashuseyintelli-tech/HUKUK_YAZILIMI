import { BadRequestException } from '@nestjs/common';

/**
 * Kayıtlı (veritabanındaki) belge şablonunun sabit faiz sözleri (owner kararı 27.12.2026, soru 55-A). SAF; kayıtlı şablon değişmez.
 * Şablon faiz türünü, oranını ve başlangıcını dosyadan yazamaz: faiz istenmeyen dosyada söz çıkarılır, faiz istenen dosyada belge
 * durur (sabit "yasal faiz" sözü yanlış olabilir, sözün hiç olmaması ise faiz isteğini sessizce düşürür).
 */
export const STORED_TEMPLATE_INTEREST_CODE = 'SABLON_FAIZ_BOLUMU_YAZILAMIYOR';

const DEMANDED_MESSAGE =
  'Bu dosyada faiz isteniyor. Kayıtlı şablon faizin türünü, oranını ve başlangıç gününü dosyadan yazamadığı için belge üretilmedi. Takip talebini dosyanın takip talebi düğmesinden alın.';
const LEFTOVER_MESSAGE =
  'Bu dosyada faiz istenmiyor; ancak kayıtlı şablonun metninde çıkarılamayan bir faiz sözü var. Belge üretilmedi. Şablon metni düzeltilmeli.';

export function storedTemplateInterestError(demanded: boolean): BadRequestException {
  return new BadRequestException({ code: STORED_TEMPLATE_INTEREST_CODE, message: demanded ? DEMANDED_MESSAGE : LEFTOVER_MESSAGE });
}

/** Faiz satırı: başlığı faiz türü / oranı / başlangıcı olan satır (koşullu yer tutucu içinde de olabilir). */
const INTEREST_LINE = /^[^\n]*\bFaiz (?:Türü|Oranı|Başlangıç(?: Tarihi)?)\s*:[^\n]*(?:\n|$)/gim;
/** "... tarihinden itibaren işleyecek ... faizi ile birlikte" isteği. */
const INTEREST_REQUEST = /(?:[ \t]+(?:\{\{[\w.]+\}\}|\S+))?[ \t]+tarihinden itibaren (?:işleyecek|işletilecek) [^.\n]*?faizi(?:yle| ile)(?: birlikte)?/gi;
/** "… tarihinden itibaren (bu gün dahil) faiz istenmemektedir" faiz isteği değildir (eski yazılışı "sonra faiz istenmemektedir" gibi). */
const DEMAND_WORDING = /\bFaiz (?:Türü|Oranı|Başlangıç)|faizi(?:yle| ile)|itibaren(?! \(bu gün dahil\) faiz istenmemektedir)[^.\n]*fa[iİ]z/i;
/** İşlemiş faiz TUTARI satırı istek değildir. */
const ACCRUED_AMOUNT = /İşlemiş Faiz\s*:[^\n]*|\{\{interest\}\}/g;

export function withoutStoredInterestWording(content: string): string {
  return content.replace(INTEREST_LINE, '').replace(INTEREST_REQUEST, '');
}

/** Şablon faiz isteği taşıyor mu? Takip talebinde faizden söz eden her cümle istek sayılır (kuşkuda kapalı). */
export function carriesInterestDemand(content: string, isRequest: boolean): boolean {
  return DEMAND_WORDING.test(content) || (isRequest && /fa[iİ]z/i.test(content.replace(ACCRUED_AMOUNT, '')));
}

/** Takip talebi şablonu mu (alacaklının isteğini yazan belge). */
export function isTakipTalebiTemplate({ code, category }: { code: string; category: unknown }): boolean {
  return String(category) === 'TAKIP_TALEBI' || code.includes('TAKIP_TALEBI');
}

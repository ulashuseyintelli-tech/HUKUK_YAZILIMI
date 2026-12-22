/**
 * Müvekkil portalı — finansal bildirim kartı sunum yardımcıları (F09 R03 PR-5).
 *
 * Bu dosya hiçbir mali DEĞER türetmez: toplam, fark, oran ya da yuvarlama üretmez. Sunucunun
 * verdiği kanonik ondalık dizgeyi (ör. "2500.75") yalnız Türkçe yazıma çevirir ("2.500,75").
 * Çeviri DİZGE üzerinde yapılır; sayıya çevirme (kayan nokta) KULLANILMAZ, bu yüzden büyük
 * tutarlarda basamak kaybı olmaz. Yazım, bildirim e-postasındaki tutar yazımıyla aynıdır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - app/portal/financial-disclosures/page.tsx (kart tutarları, satır etiketleri)
 * </remarks>
 */

/** Sunucunun kanonik tutar biçimi: isteğe bağlı eksi, en az bir rakam, nokta, tam iki rakam. */
const CANONICAL_AMOUNT = /^(-?)(\d+)\.(\d{2})$/;

/**
 * Kanonik tutarı Türkçe yazar (binlik nokta, ondalık virgül). Kanonik biçime uymayan değer
 * DEĞİŞTİRİLMEDEN döner: tahmin, yuvarlama ya da sıfıra çevirme yapılmaz.
 */
export function formatPortalDisclosureAmount(value: string): string {
  if (typeof value !== "string") return String(value ?? "");
  const match = CANONICAL_AMOUNT.exec(value);
  if (!match) return value;
  const [, sign, digits, fraction] = match;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}${grouped},${fraction}`;
}

/** Tanınmayan satır türü için nötr etiket — ham kod müvekkile GÖSTERİLMEZ. */
export const PORTAL_DISCLOSURE_LINE_FALLBACK_LABEL = "Diğer dağıtım kalemi";

/**
 * Bildirim satırı etiketleri. İlk altı anahtar `CollectionDispositionLineType` enum'unun
 * bildirimde yer alabilen değerleridir (CL-R09); son üç anahtar enum'da bulunmayan eski
 * adlardır ve geriye dönük sunum için korunur.
 */
export const PORTAL_DISCLOSURE_LINE_LABELS: Readonly<Record<string, string>> = {
  CLIENT_PAYABLE: "Müvekkile Ödenecek",
  CONTRACTUAL_FEE_WITHHELD: "Akdi Ücret Kesintisi",
  FIRM_EXPENSE_REIMBURSEMENT: "Büro masraf iadesi",
  CLIENT_EXPENSE_REIMBURSEMENT: "Müvekkil masraf iadesi",
  OFFSET_CLIENT_ADVANCE: "Müvekkil avans mahsubu",
  OTHER: PORTAL_DISCLOSURE_LINE_FALLBACK_LABEL,
  STATUTORY_FEE_WITHHELD: "Vekalet Ücreti Kesintisi",
  EXPENSE_REIMBURSEMENT: "Masraf Mahsubu",
  THIRD_PARTY_PAYABLE: "Üçüncü Kişiye Ödenecek",
};

export function portalDisclosureLineLabel(type: unknown): string {
  if (typeof type !== "string") return PORTAL_DISCLOSURE_LINE_FALLBACK_LABEL;
  return Object.prototype.hasOwnProperty.call(PORTAL_DISCLOSURE_LINE_LABELS, type)
    ? PORTAL_DISCLOSURE_LINE_LABELS[type]
    : PORTAL_DISCLOSURE_LINE_FALLBACK_LABEL;
}

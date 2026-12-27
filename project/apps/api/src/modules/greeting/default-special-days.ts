export interface DefaultSpecialDay {
  name: string;
  type: "RELIGIOUS" | "NATIONAL" | "MEMORIAL";
  month: number;
  day: number;
  isVariable?: boolean;
  year?: number;
  sendGreeting?: boolean;
  greetingMessage?: string;
  smsMessage?: string;
  firstDay?: string;
}

/**
 * Büroya yüklenen varsayılan özel günler. Tarihi sabit NATIONAL günler iş günü hesabında da resmî tatildir.
 *
 * Çağrıldığı yerler: GreetingService.createDefaultSpecialDays(), fullBusinessDaysBetween().
 */
export const DEFAULT_SPECIAL_DAYS: readonly DefaultSpecialDay[] = [
  // Dini Bayramlar: yalnız 2025. Sonraki yıllar resmî takvimle onaylanmadan eklenmez; eksik yıl business-calendar.ts'te bildirilir.
  // Tebrik yalnız bayramın ilk gününde açıktır. `firstDay`: bayramın ilk günü büroda önceden varsa bu gün yüklenmez.
  { name: "Ramazan Bayramı", type: "RELIGIOUS", month: 3, day: 30, isVariable: true, year: 2025,
    greetingMessage: "Ramazan Bayramınızı en içten dileklerimizle kutlar, sağlık ve mutluluklar dileriz.",
    smsMessage: "Ramazan Bayramınız kutlu olsun. Sağlık ve mutluluklar dileriz." },
  { name: "Ramazan Bayramı (2. gün)", firstDay: "Ramazan Bayramı", type: "RELIGIOUS", month: 3, day: 31, isVariable: true, year: 2025, sendGreeting: false },
  { name: "Ramazan Bayramı (3. gün)", firstDay: "Ramazan Bayramı", type: "RELIGIOUS", month: 4, day: 1, isVariable: true, year: 2025, sendGreeting: false },
  { name: "Kurban Bayramı", type: "RELIGIOUS", month: 6, day: 6, isVariable: true, year: 2025,
    greetingMessage: "Kurban Bayramınızı en içten dileklerimizle kutlar, sağlık ve mutluluklar dileriz.",
    smsMessage: "Kurban Bayramınız kutlu olsun. Sağlık ve mutluluklar dileriz." },
  { name: "Kurban Bayramı (2. gün)", firstDay: "Kurban Bayramı", type: "RELIGIOUS", month: 6, day: 7, isVariable: true, year: 2025, sendGreeting: false },
  { name: "Kurban Bayramı (3. gün)", firstDay: "Kurban Bayramı", type: "RELIGIOUS", month: 6, day: 8, isVariable: true, year: 2025, sendGreeting: false },
  { name: "Kurban Bayramı (4. gün)", firstDay: "Kurban Bayramı", type: "RELIGIOUS", month: 6, day: 9, isVariable: true, year: 2025, sendGreeting: false },
  
  // Milli Bayramlar
  { name: "Yılbaşı", type: "NATIONAL", month: 1, day: 1,
    greetingMessage: "Yeni yılınızı en içten dileklerimizle kutlar, sağlık, mutluluk ve başarılar dileriz.",
    smsMessage: "Yeni yılınız kutlu olsun. Sağlık ve mutluluklar dileriz." },
  { name: "Ulusal Egemenlik ve Çocuk Bayramı", type: "NATIONAL", month: 4, day: 23,
    greetingMessage: "23 Nisan Ulusal Egemenlik ve Çocuk Bayramı'nı kutlar, en iyi dileklerimizi sunarız.",
    smsMessage: "23 Nisan Ulusal Egemenlik ve Çocuk Bayramınız kutlu olsun." },
  { name: "Emek ve Dayanışma Günü", type: "NATIONAL", month: 5, day: 1,
    greetingMessage: "1 Mayıs Emek ve Dayanışma Günü'nüzü kutlarız.",
    smsMessage: "1 Mayıs Emek ve Dayanışma Günü'nüz kutlu olsun." },
  { name: "Atatürk'ü Anma, Gençlik ve Spor Bayramı", type: "NATIONAL", month: 5, day: 19,
    greetingMessage: "19 Mayıs Atatürk'ü Anma, Gençlik ve Spor Bayramı'nı kutlar, en iyi dileklerimizi sunarız.",
    smsMessage: "19 Mayıs Gençlik ve Spor Bayramınız kutlu olsun." },
  { name: "Demokrasi ve Milli Birlik Günü", type: "NATIONAL", month: 7, day: 15,
    greetingMessage: "15 Temmuz Demokrasi ve Milli Birlik Günü'nü saygıyla anıyoruz.",
    smsMessage: "15 Temmuz Demokrasi ve Milli Birlik Günü'nü saygıyla anıyoruz." },
  { name: "Zafer Bayramı", type: "NATIONAL", month: 8, day: 30,
    greetingMessage: "30 Ağustos Zafer Bayramı'nı kutlar, en iyi dileklerimizi sunarız.",
    smsMessage: "30 Ağustos Zafer Bayramınız kutlu olsun." },
  { name: "Cumhuriyet Bayramı", type: "NATIONAL", month: 10, day: 29,
    greetingMessage: "29 Ekim Cumhuriyet Bayramı'nı kutlar, en iyi dileklerimizi sunarız.",
    smsMessage: "29 Ekim Cumhuriyet Bayramınız kutlu olsun." },
  
  // Anma Günleri
  { name: "Atatürk'ü Anma Günü", type: "MEMORIAL", month: 11, day: 10, sendGreeting: false,
    greetingMessage: "Ulu Önder Mustafa Kemal Atatürk'ü saygı ve minnetle anıyoruz.",
    smsMessage: "Atatürk'ü saygı ve minnetle anıyoruz." },
];

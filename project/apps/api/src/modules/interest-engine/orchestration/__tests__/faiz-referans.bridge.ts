/**
 * Bağımsız faiz referansının senaryolarını ürünün kayıt alanlarına çevirir ve motor sonucunu kuruşu kuruşuna karşılaştırır.
 * Yalnız alan adı çevrilir: tutar, oran ve gün hesabı yapılmaz, tolerans yoktur. Beklenen değerler
 * faiz-referans-senaryolari.json içindedir ve motora göre değiştirilmez.
 *
 * <remarks>Çağrıldığı yerler: faiz-referans.spec.ts, faiz-referans.http.db-gated.integration.spec.ts.</remarks>
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { normalizeInterestWriteIntent } from '../../../claim-item/interest-write-admission';
import { defaultInterestAccrualStatusForItemType } from '../../../claim-item/interest-accrual-policy';
import { assertKurusAmount } from '../../../claim-item/claim-amount.validator';
import { assertFxClaimFields, type FxClaimFields } from '../../../case/fx-claim/fx-claim';
import { parseClaimRateSchedule } from '../../calc-prep/claim-rate-records';
import { parseTtk1530Terms } from '../../calc-prep/ttk1530-terms';
import { InterestTypeCode } from '../../types/domain.types';
import { verifiedRateCatalog } from '../../rates/verified-rate-catalog';
import type { CaseBalanceResult } from '../case-balance.service';
import { balanceService, day, payment, principal, type Dossier } from './r06f-balance.fixture';

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface ReferansSenaryo {
  id: string;
  baslik: string;
  girdi: { takip_tarihi: string; hesap_gunu: string; kalemler: any[]; odemeler: any[] };
  beklenen: {
    sonuc: 'HESAP' | 'DUR';
    durma_kodu?: string;
    gun?: string;
    toplam?: Record<string, { anapara: string; feri: string; masraf: string; faiz: string; genel: string }>;
    islemis_faiz_toplami?: Record<string, string>;
    donem_bazinda_yuvarlama_toplami?: string;
    fazla_odeme?: Record<string, string>;
  };
}

export const REFERANS_SENARYOLARI: readonly ReferansSenaryo[] = JSON.parse(
  readFileSync(join(__dirname, 'faiz-referans-senaryolari.json'), 'utf8'),
).senaryolar;

/** Ürünün doğrulanmış oran kataloğu: hesap yalnız bu satırlardan yürür. */
export const KATALOG = ([InterestTypeCode.LEGAL_3095, InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.TTK_1530] as const).flatMap(
  (type) => verifiedRateCatalog(type),
);

const TUR: Record<string, string> = {
  KANUNI: 'LEGAL_3095', KANUNI_TEMERRUT: 'LEGAL_3095', AVANS: 'COMMERCIAL_AVANS_3095_2_2', TTK_1530: 'TTK_1530',
  AKDI: 'CONTRACTUAL', SOZLESME_TEMERRUT: 'CONTRACTUAL', KESINLESEN_SABIT: 'CONTRACTUAL',
};
const KALEM_TURU: Record<string, string> = {
  ILAM_VEKALET_UCRETI: 'ATTORNEY_FEE', ICRA_VEKALET_UCRETI: 'ATTORNEY_FEE', YARGILAMA_GIDERI: 'YARGILAMA_GIDERI', CEK_TAZMINATI: 'CHECK_PENALTY',
  INKAR_TAZMINATI: 'PENALTY', TAHSIL_HARCI: 'FEE',
};
const itemTypeOf = (k: any): string => {
  if (k.sinif === 'ANAPARA') return 'PRINCIPAL';
  if (k.sinif.startsWith('ISLEMIS')) return 'PRE_INTEREST';
  return KALEM_TURU[k.alt_tur] ?? 'EXPENSE';
};

/** Ürünün kayıt denetimi; reddederse dönen metin ürünün kendi hata metnidir. */
function reddi(denetim: () => unknown): string | null {
  try {
    denetim();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Tutar sütunları DECIMAL(15,2): veritabanı kuruştan küçük basamağı yarım yukarı yuvarlar. */
const sutun = (tutar: string): number => new Prisma.Decimal(tutar).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();

export interface UrunKaydi {
  /** Kayıt aşamasında ürünün reddettiği alan (varsa); hesap hiç başlamaz. */
  kayitReddi: string | null;
  items: Array<Record<string, any>>;
  payments: Array<ReturnType<typeof payment>>;
  judgments: Array<{ finalizationDate: Date }>;
  /** Çek / senet kayıtları; kimlik `<kalem>s`. */
  instruments: Array<Record<string, any>>;
  caseRow: Record<string, any>;
}

function faizAlanlari(k: any, f: any, takip: string): Record<string, any> {
  // Kalemde tek faiz türü alanı var: tür son evreden (temerrüt), başlangıç ilk evreden gelir; önceki evrenin oranı çizelgededir
  const sonEvre = k.faizler[k.faizler.length - 1];
  const fc = sonEvre.tur === 'DOVIZ_4A' ? `MEVDUAT_${k.para_birimi === 'EUR' ? 'EUR' : 'USD'}_KAMU` : TUR[sonEvre.tur];
  const x: Record<string, any> = {
    interestAccrualStatus: 'ACCRUES',
    interestTypeCode: fc ?? null,
    interestType: f.tur === 'TEMERRUT' ? 'TEMERRUT' : null,
    interestStartDate: f.baslangic ? day(f.baslangic) : null,
    interestStartDateProvenance: f.baslangic_dayanagi ? 'MANUAL_LAWYER_CONFIRMED' : null,
    interestEndDate: sonEvre.bitis ? day(sonEvre.bitis) : null,
  };
  if (k.kesinlesme?.gerekli) x.interestStartDateProvenance = 'JUDGMENT_FINALIZATION_DATE';
  const takipGununden = f.baslangic_durumu === 'ISTENMIYOR' || (!f.baslangic && k.kayitli_takip_oncesi_faiz?.length);
  if (takipGununden) x.interestStartDateProvenance = 'ENFORCEMENT_PROCEEDING_DATE';
  return Object.assign(x, oranAlanlari(k, takip), ttk1530Alanlari(sonEvre.ttk1530));
}

/** TTK m.1530 koşulları; biri eksikse ürün kaydı kabul etmez, kalemde alan boş kalır. */
function ttk1530Alanlari(t: any): Record<string, any> {
  if (!t) return {};
  const kayit = {
    commercialEnterprises: t.iki_ticari_isletme && t.tedarik && t.avukat_onayi, creditorPerformed: t.alacakli_ifa, subject: t.konu,
    basis: t.odeme_suresi_sonu ? 'ODEME_SURESI' : 'FATURA', basisDate: t.odeme_suresi_sonu ?? t.fatura_alinma, sourceReference: 'Sentetik sözleşme / fatura',
  };
  return reddi(() => parseTtk1530Terms(kayit)) ? {} : { ttk1530Terms: kayit };
}

/** Sözleşme oranı ve kaynağı yazılı çizelge: kalemin bütün evreleri tek çizelgede yazılır. */
function oranAlanlari(k: any, takip: string): Record<string, any> {
  const rows: any[] = [];
  for (const f of k.faizler) {
    const kind = f.tur === 'DOVIZ_4A' ? 'DOVIZ_BANKA' : f.tur === 'SOZLESME_TEMERRUT' ? 'TEMERRUT' : 'AKDI';
    const add = (validFrom: string, validTo: string | null, oran: string, kaynak: string) =>
      rows.push({ kind, currency: k.para_birimi, validFrom, validTo, annualRatePercent: Number(oran), sourceReference: kaynak });
    for (const r of f.cizelge ?? []) add(r.baslangic, r.bitis ?? null, r.oran, r.kaynak ?? '');
    if (f.oran) add(f.baslangic, f.bitis ? new Date(day(f.bitis).getTime() - 86_400_000).toISOString().slice(0, 10) : null, f.oran, 'Sözleşme maddesi');
    if (f.asgari_oran) add(f.baslangic ?? takip, null, f.asgari_oran, 'Sözleşmedeki akdi faiz');
  }
  const contractual = TUR[k.faizler[k.faizler.length - 1].tur] === 'CONTRACTUAL';
  // Tek oranlı TL alacakta oran alanı yeter; çizelge yalnız birden çok satır, döviz ya da ayrı temerrüt oranı varsa yazılır
  const yalnizOran = contractual && rows.length === 1 && rows[0].kind === 'AKDI' && k.para_birimi === 'TRY' && !k.faizler[0].cizelge;
  return {
    ...(rows.length > 0 && !yalnizOran ? { interestRateSchedule: rows } : {}),
    interestRate: contractual ? rows[0]?.annualRatePercent ?? null : null,
  };
}

export function urunKaydi(s: ReferansSenaryo): UrunKaydi {
  const g = s.girdi;
  const out: UrunKaydi = { kayitReddi: null, items: [], payments: [], judgments: [], instruments: [], caseRow: { caseDate: day(g.takip_tarihi), interestType: 'YASAL', metadata: null } };

  const doviz = g.kalemler.find((k) => k.para_birimi !== 'TRY');
  if (doviz) {
    const fx: FxClaimFields = {
      currency: doviz.para_birimi, fxClaimForm: doviz.talep_bicimi ?? null, exchangeDate: doviz.kur?.gun ?? null, fxRate: doviz.kur ? Number(doviz.kur.deger) : null,
      fxRateType: doviz.kur?.tur ?? null, fxRateSource: doviz.kur?.kaynak ?? null,
    };
    out.kayitReddi = reddi(() => assertFxClaimFields({ ...fx, caseDate: out.caseRow.caseDate, principal: Number(doviz.tutar) }));
    Object.assign(out.caseRow, fx, { exchangeDate: doviz.kur ? day(doviz.kur.gun) : null });
    // Takipten sonra Türk Lirasına uygulanacak tür dosyada açıkça seçilir
    const sonra = doviz.takip_sonrasi_faizler?.[0]?.tur;
    if (sonra) Object.assign(out.caseRow, { interestType: { KANUNI: 'YASAL', AVANS: 'AVANS' }[sonra as string] ?? null, metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } });
  }

  const conversions = g.odemeler.flatMap((o, i) =>
    o.kur ? [{ paymentId: `o${i}`, paymentCurrency: o.para_birimi, rateDate: o.kur.gun, rate: Number(o.kur.deger), sourceReference: o.kur.kaynak }] : []);
  // Soru 25-A: teminat ödeme kaydı değildir; ayrı teminat kaydına yazılır, motorun okuduğu ödemelere girmez
  out.payments = g.odemeler.filter((o) => o.nitelik !== 'TEMINAT').map((o, i) => payment(`o${i}`, o.tarih, sutun(o.tutar), o.para_birimi));

  for (const k of g.kalemler) {
    const itemType = itemTypeOf(k);
    const f = (k.faizler ?? []).find((x: any) => x.tur !== 'FAIZSIZ');
    const faizsiz = (k.faizler ?? []).length > 0 && !f;
    const x: Record<string, any> = {
      itemType, currency: k.para_birimi, interestType: null, interestTypeCode: null, interestStartDate: null, interestStartDateProvenance: null,
      issueDate: k.tarih ?? k.borc_dogum_tarihi ? day(k.tarih ?? k.borc_dogum_tarihi) : null,
      dueDate: k.senet?.vade ?? k.vade ? day(k.senet?.vade ?? k.vade) : null,
    };
    if (k.senet) {
      x.instrumentId = `${k.id}s`;
      const gun = (value?: string) => (value ? day(value) : null);
      out.instruments.push({
        id: x.instrumentId, instrumentType: k.senet.tur === 'BONO' ? 'SENET' : k.senet.tur, amount: sutun(k.senet.senet_bedeli ?? k.tutar), currency: k.para_birimi,
        issueDate: gun(k.senet.keside_tarihi) ?? day('2020-01-01'), maturityDate: gun(k.senet.vade), presentmentDate: gun(k.senet.ibraz_tarihi), presentmentDateSource: 'Referans vakası: banka şerhi',
      });
    }
    if (k.alt_tur === 'KAMBIYO_KOMISYONU') x.description = 'Kambiyo komisyonu';
    if (k.alt_tur === 'CEK_TAZMINATI') x.instrumentId = `${k.bagli_kalem}s`;
    if (itemType === 'ATTORNEY_FEE') x.attorneyFeeBasis = k.alt_tur === 'ICRA_VEKALET_UCRETI' ? 'ENFORCEMENT_TARIFF' : 'JUDGMENT_AWARDED';
    if (k.ilamda_yazili_tur && k.ilamda_yazili_tur === f?.tur) x.judgmentInterestSource = 'Sentetik ilam hüküm fıkrası';
    if (faizsiz) {
      Object.assign(x, { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Faiz istenmiyor (sentetik)', noInterestConfirmedById: 'u1', noInterestConfirmedAt: day('2020-01-01') });
    } else if (!f) {
      x.interestAccrualStatus = defaultInterestAccrualStatusForItemType(itemType, x.attorneyFeeBasis);
    } else {
      Object.assign(x, faizAlanlari(k, f, g.takip_tarihi));
      if (!TUR[f.tur] && f.tur !== 'DOVIZ_4A' && f.tur !== 'TEMERRUT') out.kayitReddi = reddi(() => normalizeInterestWriteIntent({ interestTypeCode: f.tur }));
      if (x.interestRateSchedule) out.kayitReddi ??= reddi(() => parseClaimRateSchedule(x.interestRateSchedule, k.para_birimi));
    }
    out.kayitReddi ??= reddi(() => assertKurusAmount(Number(k.tutar)));
    if (k.kesinlesme?.tarih) out.judgments.push({ finalizationDate: day(k.kesinlesme.tarih) });
    if (k.para_birimi !== 'TRY' && conversions.length > 0) x.paymentConversions = conversions;
    out.items.push(principal(k.id, sutun(k.tutar), null, x));
    (k.kayitli_takip_oncesi_faiz ?? []).forEach((r: any, i: number) =>
      out.items.push(principal(`${k.id}k${i}`, sutun(r.tutar), r.baslangic, {
        itemType: 'PRE_INTEREST', currency: k.para_birimi, interestEndDate: day(r.bitis), interestAccrualStatus: 'UNKNOWN', interestTypeCode: null, interestStartDateProvenance: null,
      })));
  }
  return out;
}

/** Kuruş olarak tam sayı. Motor kuruştan küçük basamak üretirse karşılaştırma yapılmaz, hata verilir. */
export function kurus(value: number | string): bigint {
  const text = typeof value === 'string' ? value : value.toFixed(2);
  if (typeof value === 'number' && Number(text) !== value) throw new Error(`Kuruşa yuvarlanmamış tutar: ${value}`);
  const [tam, kesir = ''] = text.split('.');
  return BigInt(tam) * 100n + BigInt(kesir.padEnd(2, '0'));
}

const tl = (value: bigint): string => `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;

/** Bir para biriminin sonucu. Masraf ve fer'i tek toplamdır: ürün yargılama giderini masraf, referans fer'i sınıfında tutar. */
export interface Dokum {
  anapara: bigint;
  yan: bigint;
  faiz: bigint;
  genel: bigint;
  /** İşleyen faiz (kayıtlı takip öncesi faiz hariç, ödemeden önceki toplam). */
  isleyen: bigint;
  fazla: bigint;
}

export type MotorSonucu = { durdu: true; nedenler: string[]; metin: string } | { durdu: false; dokum: Record<string, Dokum>; uyarilar: string[] };

export function motorSonucu(raw: CaseBalanceResult): MotorSonucu {
  const perCurrency = raw.diagnostics.perCurrency as Array<{ code: string; message?: string }>;
  const anaparasiz = (raw.principalFreeBasis ?? []).flatMap((b) => b.items.map((i) => i.interest?.reasonCode).filter((c): c is NonNullable<typeof c> => c != null));
  if (raw.currencyResults.length === 0 || raw.currencyResults.some((r) => !r.result)) {
    const nedenler = [...raw.diagnostics.fatal.map((d) => d.code as string), ...raw.currencyResults.flatMap((r) => (r.skippedReason ? [r.skippedReason as string] : [])), ...perCurrency.map((d) => d.code), ...raw.diagnostics.assembler.map((d) => d.code as string), ...anaparasiz];
    return { durdu: true, nedenler: [...new Set(nedenler)], metin: perCurrency.map((d) => d.message ?? '').join(' ') };
  }
  const dokum: Record<string, Dokum> = {};
  for (const { currency, result } of raw.currencyResults) {
    const r = result!;
    const d: Dokum = { anapara: 0n, yan: 0n, faiz: 0n, genel: kurus(r.totalDue), isleyen: 0n, fazla: 0n };
    for (const state of r.finalDebtStates ?? []) {
      d.anapara += kurus(state.principal);
      d.faiz += kurus(state.accruedInterest);
      for (const v of [...Object.values(state.costs), ...Object.values(state.ancillaries)]) d.yan += kurus(v);
    }
    for (const seg of r.segments) if (seg.days > 0) d.isleyen += kurus(seg.segmentInterest);
    // Fazla ödeme = hesaba giren ödeme eksi motorun borca saydığı tutar
    for (const p of raw.paymentsInScope ?? []) if (p.currency === currency) d.fazla += kurus(p.amount);
    for (const step of r.allocations ?? []) for (const a of step.allocations) d.fazla -= kurus(a.amountAllocated);
    if (d.anapara + d.yan + d.faiz !== d.genel) throw new Error(`${currency}: bölümler toplamı vermiyor`);
    dokum[currency] = d;
  }
  return { durdu: false, dokum, uyarilar: [...new Set([...perCurrency, ...raw.diagnostics.assembler, ...raw.currencyResults.flatMap((r) => r.result?.policyWarnings ?? [])].map((d) => d.code as string))] };
}

export function referansDokumu(s: ReferansSenaryo): Record<string, Dokum> {
  return Object.fromEntries(Object.entries(s.beklenen.toplam ?? {}).map(([pb, t]) => [pb, {
    anapara: kurus(t.anapara), yan: kurus(t.feri) + kurus(t.masraf), faiz: kurus(t.faiz), genel: kurus(t.genel),
    isleyen: kurus(s.beklenen.islemis_faiz_toplami![pb]), fazla: kurus(s.beklenen.fazla_odeme?.[pb] ?? '0.00'),
  }]));
}

export const yaz = (dokum: Record<string, Dokum>): string => Object.entries(dokum)
  .map(([pb, d]) => `${pb} ${tl(d.anapara)}+${tl(d.yan)}+${tl(d.faiz)}=${tl(d.genel)}${d.fazla ? ` (fazla ${tl(d.fazla)})` : ''}`).join('; ');

/** Referansın durma kodu ↔ ürünün aynı nedeni gösteren kodu ya da iletisi. Yalnız "durdu" demek eşleşme değildir. */
const DURMA_NEDENI: Record<string, (gun: string) => RegExp> = {
  ORAN_YOK: (gun) => new RegExp(`RATE_COVERAGE_MISSING.*için ${gun}`),
  CIZELGE_BOSLUK: (gun) => new RegExp(`RATE_COVERAGE_MISSING.*için ${gun}`),
  CIZELGE_YOK: () => /UNSUPPORTED_INTEREST_TYPE.*Banka yazısındaki oran alacağa bağlanmadan/,
  CIZELGE_CAKISMA: () => /dönemleri çakışıyor/,
  CIZELGE_KAYNAK_YOK: () => /Yazılı kaynak .* olmalı/,
  TL_ORANI_DOVIZE_UYGULANAMAZ: () => /RATE_CURRENCY_UNSUPPORTED.*TL oranı dövize uygulanmaz/,
  TUR_PARA_BIRIMI_UYUMSUZ: () => /döviz oranı TL alacağa uygulanmaz/,
  TUR_DESTEKLENMIYOR: () => /Bilinmeyen interestTypeCode/,
  TUR_BELIRSIZ: () => /UNSUPPORTED_INTEREST_TYPE|CASE_INTEREST_TYPE_UNCONFIRMED/,
  GECERSIZ_GIRDI: () => /en çok iki ondalık/,
  ORAN_EKSIK: () => /FIXED_RATE_REQUIRED/,
  BASLANGIC_BELIRSIZ: () => /MISSING_START_DATE|CHECK_PRESENTMENT_MISSING/,
  CEK_BASLANGIC_IBRAZDAN_ONCE: () => /CHECK_START_BEFORE_PRESENTMENT/,
  SENET_BASLANGIC_VADEDEN_ONCE: () => /NOTE_START_BEFORE_MATURITY/,
  KOMISYON_ASIMI: () => /INSTRUMENT_COMMISSION_LIMIT/,
  CEK_TAZMINATI_ASIMI: () => /CHECK_PENALTY_LIMIT/,
  KUR_GUNU_UYUMSUZ: () => /kur günü takip tarihiyle aynı olmalıdır/,
  KUR_YOK: () => /Türk Lirası karşılığını yazın|FX_RATE_MISSING/,
  KUR_SECIMI_YOK: () => /FX_CLAIM_FORM_MISSING/,
  ODEME_KURU_YOK: (gun) => new RegExp(`PAYMENT_CONVERSION_REQUIRED.*${gun.split('-').reverse().join('.')} günlü.*ödeme günü kuru ve kaynağı kayıtlı değil`),
  KESINLESME_BELIRSIZ: () => /FINALITY_RECORD_MISSING/,
  BASLANGIC_KESINLESMEDEN_ONCE: () => /FINALITY_RECORD_MISSING/,
  DONEM_CAKISMASI: () => /RECORDED_INTEREST_PERIOD_AFTER_FILING|RECORDED_INTEREST_PERIODS_OVERLAP|RECORDED_INTEREST_START_INSIDE_PERIOD|CONTRACT_RATE_PERIODS_OVERLAP/,
  BASLANGIC_DAYANAK_YOK: () => /PRE_FILING_START_UNCONFIRMED/,
  TTK1530_BASLANGIC_ERKEN: () => /TTK1530_START_TOO_EARLY/,
  TTK1530_KOSUL_EKSIK: () => /TTK1530_TERMS_MISSING/,
  FERI_TUR_UYUMSUZ: () => /JUDGMENT_FEE_TYPE_UNCONFIRMED/,
  FAIZE_FAIZ_YASAK: () => /RECORDED_INTEREST_BEARS_INTEREST/,
  TBK121_ONAY_YOK: () => /RECORDED_INTEREST_BEARS_INTEREST/,
  KAYITLI_FAIZDEN_ONCE_ODEME: () => /PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST/,
};

export type Sinif = 'KURUSU_KURUSUNA' | 'YALNIZ_YUVARLAMA' | 'DURMA_ESLESEN' | 'UYUSMAYAN';

export const kayittaDurdu = (metin: string): MotorSonucu => ({ durdu: true, nedenler: ['KAYIT_REDDI'], metin });

/** Toleranssız karşılaştırma. Yuvarlama sınıfı yalnız referansın dönem dönem yuvarlanmış toplamına TAM eşitliktir. */
export function siniflandir(s: ReferansSenaryo, motor: MotorSonucu): Sinif {
  if (s.beklenen.sonuc === 'DUR') {
    const desen = DURMA_NEDENI[s.beklenen.durma_kodu!]?.(s.beklenen.gun ?? '');
    return motor.durdu && desen?.test(`${motor.nedenler.join(',')} ${motor.metin}`) ? 'DURMA_ESLESEN' : 'UYUSMAYAN';
  }
  if (motor.durdu) return 'UYUSMAYAN';
  const ref = referansDokumu(s);
  const birimler = Object.keys(ref).sort();
  if (birimler.join() !== Object.keys(motor.dokum).sort().join()) return 'UYUSMAYAN';
  const alanlar = ['anapara', 'yan', 'faiz', 'genel', 'isleyen', 'fazla'] as const;
  if (birimler.every((pb) => alanlar.every((a) => ref[pb][a] === motor.dokum[pb][a]))) return 'KURUSU_KURUSUNA';
  const donem = s.beklenen.donem_bazinda_yuvarlama_toplami;
  if (birimler.length !== 1 || donem == null) return 'UYUSMAYAN';
  const [r, m] = [ref[birimler[0]], motor.dokum[birimler[0]]];
  const fark = m.isleyen - r.isleyen;
  return m.isleyen === kurus(donem) && m.anapara === r.anapara && m.yan === r.yan && m.fazla === r.fazla && m.faiz - r.faiz === fark && m.genel - r.genel === fark
    ? 'YALNIZ_YUVARLAMA' : 'UYUSMAYAN';
}

export const motorMetni = (m: MotorSonucu): string => (m.durdu ? `DUR ${m.nedenler.join(',')}` : yaz(m.dokum));
export const referansMetni = (s: ReferansSenaryo): string =>
  s.beklenen.sonuc === 'DUR' ? `DUR ${s.beklenen.durma_kodu}${s.beklenen.gun ? ` ${s.beklenen.gun}` : ''}` : yaz(referansDokumu(s));

const BELLEK_ORANLARI = KATALOG.map((r, i) => ({
  id: `k${i}`, interestType: r.interestType, validFrom: r.validFrom, validTo: r.validTo, annualRate: r.annualRate, currency: 'TRY', sourceId: r.source, sourceName: r.source, publishedAt: r.validFrom,
})) as Dossier['rates'];

/** Senaryoyu ürünün kayıt denetiminden ve dosya bakiyesi hesabından geçirir (gerçek motor ve oran seçimi; tablo okumaları bellekte). */
export async function motoruCalistir(s: ReferansSenaryo): Promise<MotorSonucu> {
  const kayit = urunKaydi(s);
  if (kayit.kayitReddi) return kayittaDurdu(kayit.kayitReddi);
  const servis = balanceService({ items: kayit.items, payments: kayit.payments, caseRow: kayit.caseRow, rates: BELLEK_ORANLARI, tables: { caseJudgment: kayit.judgments, caseInstrument: kayit.instruments } });
  return motorSonucu(await servis.computeCaseBalance('t1', 'c1', s.girdi.hesap_gunu));
}

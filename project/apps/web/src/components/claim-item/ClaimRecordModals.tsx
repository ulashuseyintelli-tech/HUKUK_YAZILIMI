"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { api, type CollectionDTO } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { isClientFinanceDenied, RECOVERY_HIDDEN_REASON } from "@/lib/recovery-scope";
import { turkeyCalendarDate, turkeyToday } from "@/lib/turkey-calendar";
import { decimalInput, isTlDepositType, parseRateRows, sourceMissing, toRateRowForm, trDay, type ClaimRateRow, type RateRowForm } from "@/lib/claim-rate-records";
import { TTK1530_BASIS_LABELS, TTK1530_SUBJECT_LABELS } from "./claim-item-labels";
import { RateScheduleRows } from "./RateScheduleRows";

/** Sunucudaki `paymentConversions` satırı; gün ve tutar sunucunun ödeme kaydından yazdığı bilgidir. */
export interface StoredPaymentConversion {
  paymentId: string;
  paymentCurrency: string;
  rateDate: string;
  rate: number;
  sourceReference: string;
  paymentDate?: string;
  paymentAmount?: number;
}

/** Sunucudaki `ttk1530Terms` kaydı. */
export interface StoredTtk1530Terms {
  commercialEnterprises: boolean;
  creditorPerformed: boolean;
  subject: string;
  basis: string;
  basisDate: string;
  sourceReference: string;
}

export interface ClaimRecordItem {
  id: string;
  currency: string;
  interestTypeCode?: string | null;
  interestRateSchedule?: ClaimRateRow[] | null;
  paymentConversions?: StoredPaymentConversion[] | null;
  ttk1530Terms?: StoredTtk1530Terms | null;
  judgmentInterestSource?: string | null;
  /** Avukatın kayıtlı faiz seçimi (S23). */
  interestChoice?: { chosen: string; reason: string } | null;
  issueDate?: string | null;
  metadata?: { issueDateSource?: unknown } | null;
}

export interface ModalProps {
  item: ClaimRecordItem;
  /** Pencere başlığında görünen kalem adı. */
  kalemAdi: string;
  onClose: () => void;
  /** Talep onaya gönderildi; kalem onaya kadar değişmez. */
  onRequested: (mesaj: string) => void;
}

const ALAN = "w-full rounded border px-2 py-1.5 text-xs";

/** Ortak pencere: gönderir, sunucunun ret nedenini yazar. Kayıt ikinci kişinin onayıyla değişir. */
export function KayitPenceresi({ item, kalemAdi, onClose, onRequested, baslik, aciklama, govde, gonderim, children }: ModalProps & {
  baslik: string;
  aciklama: string;
  /** İstek gövdesi ya da kullanıcıya yazılacak hata. */
  govde: () => Record<string, unknown> | string;
  /** Verilmezse kalem güncelleme talebi gönderilir. */
  gonderim?: (yuk: Record<string, unknown>) => Promise<unknown>;
  children: ReactNode;
}) {
  const id = useId();
  // Hata, yazıldığı andaki bilgiye bağlıdır: neden giderilince (sunucu reddinde bilgi değişince) kendiliğinden kalkar.
  const [hata, setHata] = useState<{ metin: string; bilgi: string } | null>(null);
  const [gonderiliyor, setGonderiliyor] = useState(false);
  const gonder = async () => {
    const yuk = govde();
    if (typeof yuk === "string") return setHata({ metin: yuk, bilgi: yuk });
    setGonderiliyor(true);
    setHata(null);
    try {
      await (gonderim ? gonderim(yuk) : api.put(`/claim-items/${item.id}`, yuk));
      onRequested(`${kalemAdi}: ${baslik.toLocaleLowerCase("tr-TR")} onaya gönderildi. İkinci kişi onaylayana kadar hesap değişmez.`);
    } catch (error) {
      setHata({ metin: toActionErrorMessage(error, "Onaya gönderilemedi. Girdiğiniz bilgi duruyor; yeniden deneyin."), bilgi: JSON.stringify(yuk) });
      setGonderiliyor(false);
    }
  };
  const simdi = hata && govde();
  const gorunenHata = hata && (typeof simdi === "string" ? simdi : JSON.stringify(simdi)) === hata.bilgi ? hata.metin : null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        onKeyDown={(e) => { if (e.key === "Escape" && !gonderiliyor) { e.stopPropagation(); onClose(); } }}
        className="flex max-h-[92vh] w-full max-w-3xl flex-col rounded-xl bg-white"
      >
        <div className="border-b px-6 pb-3 pt-5">
          <h3 id={id} className="text-lg font-semibold">{baslik}: {kalemAdi}</h3>
          <p className="text-xs text-muted-foreground">{aciklama}</p>
        </div>
        <div className="space-y-3 overflow-y-auto px-6 py-4">{children}</div>
        <div className="border-t px-6 py-3">
          {gorunenHata && <p role="alert" className="mb-2 text-xs text-red-700">{gorunenHata}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} disabled={gonderiliyor} className="rounded-lg border px-4 py-2 text-sm">Vazgeç</button>
            <button type="button" onClick={gonder} disabled={gonderiliyor} className="rounded-lg bg-primary px-4 py-2 text-sm text-white disabled:opacity-50">
              {gonderiliyor ? "Gönderiliyor" : "Onaya gönder"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function RateScheduleModal(props: ModalProps) {
  const { item } = props;
  const kayitli = item.interestRateSchedule ?? [];
  const [rows, setRows] = useState<RateRowForm[]>(() => kayitli.map(toRateRowForm));
  return (
    <KayitPenceresi
      {...props}
      baslik="Oran çizelgesi"
      aciklama={isTlDepositType(item.interestTypeCode)
        ? "Bankaların bir yıllık mevduata fiilen uyguladığı en yüksek oranı yazın. İlk satır faizin başladığı günde başlar, her satır bir yıl sürer; yıl dönümünde yeni oran ayrı satıra yazılır. Yazılmayan dönemde hesap durur."
        : item.currency === "TRY"
        ? "Sözleşmedeki oran dönemden döneme değişiyorsa yazın. Dönemi olmayan günde hesap durur; tek oran o günlere uygulanmaz."
        : `${item.currency} alacağının faizi yalnız buradaki kaynağı yazılı oranlarla hesaplanır. Türk Lirası oranları uygulanmaz.`}
      govde={() => {
        if (rows.length === 0 && kayitli.length === 0) return "En az bir dönem ekleyin.";
        const sonuc = parseRateRows(rows, item.currency, item.interestTypeCode);
        return "error" in sonuc ? sonuc.error : { interestRateSchedule: sonuc.rows };
      }}
    >
      <RateScheduleRows rows={rows} currency={item.currency} interestType={item.interestTypeCode} onChange={setRows} />
      {rows.length === 0 && kayitli.length > 0 && <p role="status" className="text-xs text-amber-800">Bütün dönemler kaldırıldı; onaylanırsa çizelge silinir.</p>}
    </KayitPenceresi>
  );
}

interface KurSatiri {
  paymentId: string;
  paymentCurrency: string;
  gun: string;
  tutar: number | null;
  rateDate: string;
  rate: string;
  sourceReference: string;
}

/** Alacaktan farklı para birimindeki, iptal edilmemiş ödemeler. Kayıtlı kur satırı kendi ödemesinin yerine geçer. */
function kurSatirlari(item: ClaimRecordItem, odemeler: CollectionDTO[]): KurSatiri[] {
  const kayitli = (item.paymentConversions ?? []).map((row): KurSatiri => ({
    paymentId: row.paymentId,
    paymentCurrency: row.paymentCurrency,
    gun: row.paymentDate ?? "",
    tutar: row.paymentAmount ?? null,
    rateDate: row.rateDate,
    rate: String(row.rate).replace(".", ","),
    sourceReference: row.sourceReference,
  }));
  const eslesmeyen = [...kayitli];
  const yeni = odemeler
    .filter((o) => o.currency !== item.currency && (o.currency === "TRY" || item.currency === "TRY") && !o.cancelledAt && o.status === "CONFIRMED")
    .map((o): KurSatiri => ({ paymentId: o.id, paymentCurrency: o.currency, gun: turkeyCalendarDate(new Date(o.date)), tutar: Number(o.amount), rateDate: "", rate: "", sourceReference: "" }))
    .filter((o) => {
      // Kayıtlı satır ödemeyi defter kimliğiyle tutar; aynı gün, tutar ve para birimindeki ilk ödeme onundur
      const sira = eslesmeyen.findIndex((k) => k.paymentId === o.paymentId || (k.gun === o.gun && k.tutar === o.tutar && k.paymentCurrency === o.paymentCurrency));
      if (sira >= 0) eslesmeyen.splice(sira, 1);
      return sira < 0;
    });
  return [...kayitli, ...yeni];
}

export function PaymentConversionModal(props: ModalProps & { caseId: string }) {
  const { item, caseId } = props;
  const id = useId();
  const [satirlar, setSatirlar] = useState<KurSatiri[] | null>(null);
  const [okumaHatasi, setOkumaHatasi] = useState<string | null>(null);
  useEffect(() => {
    let gecerli = true;
    api.getCaseCollections(caseId)
      .then((odemeler) => { if (gecerli) setSatirlar(kurSatirlari(item, odemeler)); })
      .catch((error) => { if (gecerli) setOkumaHatasi(isClientFinanceDenied(error) ? RECOVERY_HIDDEN_REASON : toActionErrorMessage(error, "Ödemeler okunamadı. Pencereyi kapatıp yeniden açın.")); });
    return () => { gecerli = false; };
  }, [caseId, item]);
  const guncelle = (index: number, patch: Partial<KurSatiri>) => setSatirlar((onceki) => onceki && onceki.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  const doviz = (s: KurSatiri) => (item.currency === "TRY" ? s.paymentCurrency : item.currency);
  const govde = () => {
    if (!satirlar) return okumaHatasi ?? "Ödemeler henüz okunmadı.";
    const yazilan = satirlar.filter((s) => s.rate || s.rateDate || s.sourceReference.trim());
    if (yazilan.length === 0 && !item.paymentConversions?.length) return "En az bir ödemenin kurunu yazın.";
    for (const s of yazilan) {
      const ad = `${trDay(s.gun)} günlü ödeme`;
      if (!s.rateDate) return `${ad}: kur gününü yazın.`;
      if (s.gun && s.rateDate > s.gun) return `${ad}: kur günü ödeme gününden sonra olamaz.`;
      if (decimalInput(s.rate) === null) return `${ad}: kuru sıfırdan büyük bir sayı olarak yazın.`;
      if (sourceMissing(s.sourceReference)) return `${ad}: kurun kaynağını yazın (ör. bültenin tarihi ve sayısı).`;
    }
    return {
      paymentConversions: yazilan.map((s) => ({
        paymentId: s.paymentId, paymentCurrency: s.paymentCurrency, rateDate: s.rateDate, rate: decimalInput(s.rate), sourceReference: s.sourceReference.trim(),
      })),
    };
  };
  return (
    <KayitPenceresi {...props} baslik="Ödeme kuru" govde={govde} aciklama={`Alacak ${item.currency}, ödeme başka para biriminde. Ödeme, yazdığınız ödeme günü kuruyla ${item.currency} alacağa sayılır.`}>
      {okumaHatasi && <p role="alert" className="text-xs text-red-700">{okumaHatasi}</p>}
      {!satirlar && !okumaHatasi && <p className="text-xs">Ödemeler okunuyor…</p>}
      {satirlar?.length === 0 && <p className="text-xs">Bu dosyada {item.currency} dışında kur gerektiren ödeme yok.</p>}
      {satirlar?.map((s, i) => (
        <fieldset key={s.paymentId} className="rounded-lg border p-2" data-testid={`odeme-kuru-${i}`}>
          <legend className="px-1 text-xs font-medium">
            {trDay(s.gun)} günlü {s.tutar?.toLocaleString("tr-TR", { minimumFractionDigits: 2 }) ?? ""} {s.paymentCurrency} ödeme
          </legend>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
            <label htmlFor={`${id}-${i}-gun`} className="text-xs">
              Kur günü
              <input id={`${id}-${i}-gun`} type="date" value={s.rateDate} onChange={(e) => guncelle(i, { rateDate: e.target.value })} className={ALAN} />
            </label>
            <label htmlFor={`${id}-${i}-kur`} className="text-xs">
              1 {doviz(s)} kaç TL
              <input id={`${id}-${i}-kur`} inputMode="decimal" value={s.rate} onChange={(e) => guncelle(i, { rate: e.target.value })} className={ALAN} />
            </label>
            <label htmlFor={`${id}-${i}-kaynak`} className="text-xs sm:col-span-2">
              Kaynak (bültenin tarihi, sayısı ve kur türü)
              <input id={`${id}-${i}-kaynak`} maxLength={300} value={s.sourceReference} onChange={(e) => guncelle(i, { sourceReference: e.target.value })} className={ALAN} />
            </label>
          </div>
          {s.rateDate && s.gun && s.rateDate < s.gun && (
            <p role="status" className="mt-1 text-xs text-amber-800">Kur günü ödeme gününden önce. O gün kur yayımlanmadığını doğrulayın.</p>
          )}
        </fieldset>
      ))}
    </KayitPenceresi>
  );
}

export const issueDateSourceOf = (item: Pick<ClaimRecordItem, "metadata">): string =>
  typeof item.metadata?.issueDateSource === "string" ? item.metadata.issueDateSource : "";

export function FeeDayModal(props: ModalProps) {
  const { item } = props;
  const id = useId();
  const kayitliGun = item.issueDate?.slice(0, 10) ?? "";
  const kayitliDayanak = issueDateSourceOf(item);
  const [gun, setGun] = useState(kayitliGun);
  const [dayanak, setDayanak] = useState(kayitliDayanak);
  return (
    <KayitPenceresi
      {...props}
      baslik="Kalemin günü"
      aciklama="Masrafın yapıldığı ya da yan alacağın doğduğu gün. Alınan ödemenin bu kaleme sayılıp sayılmayacağını belirler; kalemin sisteme girildiği gün onun yerine geçmez."
      govde={() => {
        if (!gun) return "Kalemin gününü yazın.";
        if (gun > turkeyToday()) return "Kalemin günü bugünden sonra olamaz.";
        if (sourceMissing(dayanak)) return "Günün dayanağını yazın (makbuz, karar ya da belge).";
        if (gun === kayitliGun && dayanak.trim() === kayitliDayanak) return "Kayıtlı günden farklı bir bilgi yazılmadı.";
        return { issueDate: gun, issueDateSource: dayanak.trim() };
      }}
    >
      <label htmlFor={`${id}-gun`} className="block text-xs">
        Gün
        <input id={`${id}-gun`} type="date" value={gun} onChange={(e) => setGun(e.target.value)} className={ALAN} />
      </label>
      <label htmlFor={`${id}-dayanak`} className="block text-xs">
        Dayanak (makbuz, karar ya da belge)
        <input id={`${id}-dayanak`} maxLength={300} value={dayanak} onChange={(e) => setDayanak(e.target.value)} className={ALAN} />
      </label>
    </KayitPenceresi>
  );
}

/** Ödeme süresi yazılıysa ertesi gün (+1); yoksa seçilen günü izleyen otuz günün sonu (+31). Sunucu kuralı: ttk1530-terms.ts. */
const enErkenGun = (gun: string, ekle: number): string => {
  const d = new Date(`${gun}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + ekle);
  return trDay(d.toISOString().slice(0, 10));
};

export function Ttk1530Modal(props: ModalProps) {
  const { item } = props;
  const id = useId();
  const kayitli = item.ttk1530Terms;
  const [form, setForm] = useState({
    taraflar: kayitli?.commercialEnterprises ?? false, ifa: kayitli?.creditorPerformed ?? false, konu: kayitli?.subject ?? "", dayanak: kayitli?.basis ?? "",
    gun: kayitli?.basisDate ?? "", kaynak: kayitli?.sourceReference ?? "",
  });
  const guncelle = (patch: Partial<typeof form>) => setForm((onceki) => ({ ...onceki, ...patch }));
  return (
    <KayitPenceresi
      {...props}
      baslik="TTK 1530 koşulları"
      aciklama="Geç ödeme faizi yalnız iki ticari işletme arasındaki mal ya da hizmet tedarikinde, alacaklı kendi borcunu yerine getirmişse istenir. Koşullar kayıtlı değilse hesap durur."
      govde={() => {
        if (!form.taraflar) return "İki tarafın da ticari işletme olduğunu onaylayın. Değilse başka bir faiz türü seçin.";
        if (!form.ifa) return "Alacaklının kendi borcunu yerine getirdiğini onaylayın.";
        if (!form.konu) return "Tedarikin konusunu seçin.";
        if (!form.dayanak) return "Faiz başlangıcının dayandığı günü seçin.";
        if (!form.gun) return "Dayanak günü yazın.";
        if (sourceMissing(form.kaynak)) return "Kaynağı yazın (sözleşme maddesi, fatura ya da teslim belgesi).";
        return {
          ttk1530Terms: {
            commercialEnterprises: true, creditorPerformed: true, subject: form.konu, basis: form.dayanak, basisDate: form.gun, sourceReference: form.kaynak.trim(),
          },
        };
      }}
    >
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" checked={form.taraflar} onChange={(e) => guncelle({ taraflar: e.target.checked })} />
        Alacaklı ve borçlu ticari işletme; alacak aralarındaki mal ya da hizmet tedarikinden doğdu
      </label>
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" checked={form.ifa} onChange={(e) => guncelle({ ifa: e.target.checked })} />
        Alacaklı kendi borcunu yerine getirdi
      </label>
      <label htmlFor={`${id}-konu`} className="block text-xs">
        Tedarikin konusu
        <select id={`${id}-konu`} value={form.konu} onChange={(e) => guncelle({ konu: e.target.value })} className={ALAN}>
          <option value="">Seçin</option>
          {Object.entries(TTK1530_SUBJECT_LABELS).map(([kod, ad]) => <option key={kod} value={kod}>{ad}</option>)}
        </select>
      </label>
      {(form.konu === "HIZMET" || form.konu === "ESER") && (
        <p role="status" className="text-xs text-amber-800">Bu maddenin hizmet ve eser sözleşmesinde uygulanması tartışmalıdır; hesap uyarıyla yapılır.</p>
      )}
      <label htmlFor={`${id}-dayanak`} className="block text-xs">
        Faiz başlangıcının dayandığı gün
        <select id={`${id}-dayanak`} value={form.dayanak} onChange={(e) => guncelle({ dayanak: e.target.value })} className={ALAN}>
          <option value="">Seçin</option>
          {Object.entries(TTK1530_BASIS_LABELS).map(([kod, ad]) => <option key={kod} value={kod}>{ad}</option>)}
        </select>
      </label>
      <label htmlFor={`${id}-gun`} className="block text-xs">
        Dayanak gün
        <input id={`${id}-gun`} type="date" value={form.gun} onChange={(e) => guncelle({ gun: e.target.value })} className={ALAN} />
      </label>
      {form.dayanak && form.gun && (
        <p role="status" className="text-xs">Faiz en erken {enErkenGun(form.gun, form.dayanak === "ODEME_SURESI" ? 1 : 31)} gününden işler.</p>
      )}
      <label htmlFor={`${id}-kaynak`} className="block text-xs">
        Kaynak (sözleşme maddesi, fatura ya da teslim belgesi)
        <input id={`${id}-kaynak`} maxLength={300} value={form.kaynak} onChange={(e) => guncelle({ kaynak: e.target.value })} className={ALAN} />
      </label>
      <p className="text-xs text-muted-foreground">Sözleşmedeki ödeme süresi kural olarak altmış günü aşamaz (TTK m.1530/5). Aşıyorsa fatura, teslim ya da kabul gününü seçin.</p>
    </KayitPenceresi>
  );
}

export function JudgmentInterestModal(props: ModalProps) {
  const id = useId();
  const kayitli = props.item.judgmentInterestSource ?? "";
  const [kaynak, setKaynak] = useState(kayitli);
  return (
    <KayitPenceresi
      {...props}
      baslik="İlam faizi"
      aciklama="İlam vekâlet ücretine ve yargılama giderine yasal faiz işler. İlam bu kaleme açıkça başka bir faiz türü yazıyorsa hükümdeki yerini yazın; yazılmazsa hesap durur."
      govde={() => {
        if (kaynak.trim() === kayitli) return kayitli ? "Kayıtlı bilgiden farklı bir bilgi yazılmadı." : "Hükümdeki yeri yazın ya da kalemde yasal faizi seçin.";
        if (kaynak.trim() && sourceMissing(kaynak)) return "Hükümdeki yeri en az üç karakterle yazın.";
        return { judgmentInterestSource: kaynak.trim() };
      }}
    >
      <label htmlFor={`${id}-kaynak`} className="block text-xs">
        Hükümdeki yeri (karar tarihi, sayısı ve fıkrası)
        <input id={`${id}-kaynak`} maxLength={300} value={kaynak} onChange={(e) => setKaynak(e.target.value)} className={ALAN} />
      </label>
      {!kaynak.trim() && kayitli && <p role="status" className="text-xs text-amber-800">Bilgi kaldırıldı; onaylanırsa bu türle hesap yapılmaz.</p>}
    </KayitPenceresi>
  );
}

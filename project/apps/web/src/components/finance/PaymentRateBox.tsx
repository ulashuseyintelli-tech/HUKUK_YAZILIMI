"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { FX_RATE_TYPE_LABELS } from "@/lib/fx-claim";
import { useGuardedAction } from "@/components/guarded-edge/use-guarded-action";
import { turkeyCalendarDate } from "@/lib/turkey-calendar";
import { recordCurrencyCode } from "@/lib/record-currency-display";

/** Tahsilat listesinin döndürdüğü kayıtlı kur; sayılar metin gelebilir. */
export interface SavedPaymentRate {
  debtAmount: string | number;
  debtCurrency: string;
  allocatedAmount: string | number;
  remainderAmount: string | number;
  rateType: string;
  rate: string | number;
  rateDate: string;
  rateSource: string;
  noRateOnPaymentDay: boolean;
  /** S52-A: Türk Lirasına çevrilmiş alacakta kurun dayanağı (sözleşme, seçimlik hak, ödeme kabulü) */
  rateBasis?: string | null;
  reversedAt?: string | null;
}

interface PaymentRateBoxProps {
  caseId: string;
  collection: {
    id: string;
    amount: string | number;
    currency?: string | null;
    date: string;
    status?: string | null;
    caseDebtorId?: string | null;
    allocationHold?: { status?: string | null; ratePending?: boolean } | null;
    fxConversion?: SavedPaymentRate | null;
  };
  caseCurrency?: string | null;
  /** Dosyanın Döviz Talebi bölümünde seçili kur türü; seçiliyse ödeme kuru da bu türdendir. */
  caseRateType?: string | null;
  debtors?: Array<{ id: string; debtor?: { name?: string | null } | null }>;
  onSaved: () => void;
}

const money = (value: string | number, currency: string) =>
  `${Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
const day = (value: string) => value.slice(0, 10).split("-").reverse().join(".");
const field = "w-full px-3 py-2 text-sm border border-gray-300 rounded-lg";

/**
 * S7-A: döviz alacağına Türk Lirasıyla, S52-A: Türk Lirasına çevrilmiş alacağa dövizle yapılan ödemenin ödeme günü kuru. İkincisinde
 * kurun dayanağı da yazılır ve dosyanın kur türü ödemeyi bağlamaz. Kur tahmin edilmez; kullanıcı kaynağıyla yazar. Döviz karşılığı
 * ve borca sayılan tutar sunucudan gelir.
 *
 * Çağrıldığı yer: CollectionModal (Ödemeler listesinde kayıtlı ödeme açıldığında).
 */
export function PaymentRateBox({ caseId, collection, caseCurrency, caseRateType, debtors = [], onSaved }: PaymentRateBoxProps) {
  const paymentDay = turkeyCalendarDate(new Date(collection.date));
  const [rate, setRate] = useState("");
  const [rateDate, setRateDate] = useState(paymentDay);
  // Kuru beklenen döviz ödemesi yalnız alacağı Türk Lirasına çevrilmiş dosyada olur; kur ödemenin dövizinden Türk Lirasınadır
  const paymentCurrency = recordCurrencyCode(collection.currency);
  const foreignPayment = paymentCurrency !== "TRY";
  const fixedRateType = foreignPayment ? "" : caseRateType ?? "";
  const [rateType, setRateType] = useState(fixedRateType);
  const [basis, setBasis] = useState("");
  const [source, setSource] = useState("");
  const [noRate, setNoRate] = useState(false);
  const [caseDebtorId, setCaseDebtorId] = useState(collection.caseDebtorId ?? "");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { run: runGuarded, modal: guardedModal } = useGuardedAction();
  const rateCurrency = foreignPayment ? paymentCurrency : recordCurrencyCode(caseCurrency);
  const saved = collection.fxConversion;

  if (saved) {
    return (
      <div data-testid="payment-rate-saved" className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 space-y-1">
        <p className="font-medium">Ödeme günü kuru</p>
        <p>
          1 {foreignPayment ? paymentCurrency : saved.debtCurrency} = {Number(saved.rate).toLocaleString("tr-TR", { maximumFractionDigits: 6 })} TRY (
          {FX_RATE_TYPE_LABELS[saved.rateType] ?? saved.rateType}, {day(saved.rateDate)}). Kaynak: {saved.rateSource}
        </p>
        {saved.rateBasis && <p>Dayanağı: {saved.rateBasis}</p>}
        {saved.noRateOnPaymentDay && <p>Ödeme günü kur yayımlanmadığı için önceki günün kuru yazıldı.</p>}
        <p>
          {foreignPayment ? `Ödenen ${money(collection.amount, paymentCurrency)}; Türk Lirası karşılığı` : "Döviz karşılığı"} {money(saved.debtAmount, saved.debtCurrency)}; borca sayılan {money(saved.allocatedAmount, saved.debtCurrency)}
          {Number(saved.remainderAmount) > 0 ? `; borçtan artan ${money(saved.remainderAmount, paymentCurrency)}` : ""}.
        </p>
        <p>
          {saved.reversedAt ? "Tahsilat iptal edildiği için bu mahsup geri alındı." : "Kur değiştirilemez. Yanlış yazıldıysa tahsilatı iptal edip gerekçesiyle yeniden kaydedin."}
        </p>
      </div>
    );
  }
  if (!collection.allocationHold?.ratePending || collection.status === "CANCELLED") return null;

  const amount = Number(rate.replace(",", "."));
  const earlier = rateDate !== "" && rateDate < paymentDay;
  const gap = !(Number.isFinite(amount) && amount > 0)
    ? "Kuru yazın."
    : !rateDate || rateDate > paymentDay
      ? "Kur günü ödeme günü ya da öncesi olmalı."
      : !rateType
        ? "Kur türünü seçin."
        : source.trim().length < 3
          ? "Kurun kaynağını yazın."
          : foreignPayment && basis.trim().length < 3
            ? "Kurun dayanağını yazın."
            : earlier && !noRate
              ? "Kur günü ödeme gününden önce; ödeme günü kur yayımlanmadıysa bunu işaretleyin."
              : null;

  const save = async () => {
    if (gap || saving) return;
    setSaving(true);
    setProblem(null);
    try {
      const result = await runGuarded((confirmation) =>
        api.completeCollectionAllocation(caseId, collection.id, {
          ...(caseDebtorId ? { caseDebtorId } : {}),
          paymentRate: { rate: amount, rateDate, rateType, source: source.trim(), noRateOnPaymentDay: earlier && noRate, ...(foreignPayment ? { basis: basis.trim() } : {}) },
          confirmationToken: confirmation?.token,
        }),
      );
      if (result.status === "cancelled") return;
      if (result.status === "approval_pending") {
        setProblem(result.envelope.message || "İşlem onay talebine yönlendirildi; kur henüz yazılmadı.");
        return;
      }
      onSaved();
    } catch (error: any) {
      setProblem(error?.message || "Kur yazılamadı.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="payment-rate-pending" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-2">
      <p className="font-medium">Ödeme günü kuru bekliyor</p>
      <p>
        {money(collection.amount, paymentCurrency)} kaydedildi, henüz borçtan düşülmedi. {day(paymentDay)} gününün kuru
        yazılana kadar dosya hesabı, borç belgeleri ve müvekkile dağıtım durur.
      </p>
      {foreignPayment && (
        <p>Bu dosyada alacak Türk Lirasına çevrildi. Ödeme, yazacağınız kurla Türk Lirasına çevrilip kalan borçtan düşülür; tahsilat {paymentCurrency} olarak kalır.</p>
      )}
      <div className="grid grid-cols-2 gap-2">
        <label className="block">
          <span className="block font-medium mb-1">1 {rateCurrency} kaç TL</span>
          <input type="text" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value.replace(/[^0-9.,]/g, ""))} className={field} />
        </label>
        <label className="block">
          <span className="block font-medium mb-1">Kur günü</span>
          <input type="date" max={paymentDay} value={rateDate} onChange={(e) => setRateDate(e.target.value)} className={field} />
        </label>
      </div>
      <label className="block">
        <span className="block font-medium mb-1">Kur türü</span>
        <select value={rateType} onChange={(e) => setRateType(e.target.value)} disabled={Boolean(fixedRateType)} className={field}>
          <option value="">Seçin</option>
          {Object.entries(FX_RATE_TYPE_LABELS).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select>
      </label>
      <label className="block">
        <span className="block font-medium mb-1">Kurun kaynağı</span>
        <input type="text" maxLength={300} value={source} onChange={(e) => setSource(e.target.value)} placeholder="Örneğin TCMB kur tablosu, tarih ve saat" className={field} />
      </label>
      {foreignPayment && (
        <label className="block">
          <span className="block font-medium mb-1">Kurun dayanağı</span>
          <textarea rows={2} maxLength={500} value={basis} onChange={(e) => setBasis(e.target.value)} placeholder="Sözleşme hükmü, takipte kullanılan seçimlik hak, ödemenin nasıl kabul edildiği" className={field} />
        </label>
      )}
      {earlier && (
        <label className="flex items-start gap-2">
          <input type="checkbox" checked={noRate} onChange={(e) => setNoRate(e.target.checked)} />
          <span>Ödeme günü kur yayımlanmadı; önceki günün kurunu yazıyorum.</span>
        </label>
      )}
      {debtors.length > 0 && (
        <label className="block">
          <span className="block font-medium mb-1">Hesabına ödeme yapılan borçlu</span>
          <select value={caseDebtorId} onChange={(e) => setCaseDebtorId(e.target.value)} disabled={Boolean(collection.caseDebtorId)} className={field}>
            <option value="">Belirtilmedi</option>
            {debtors.map((cd) => <option key={cd.id} value={cd.id}>{cd.debtor?.name || "Adsız borçlu"}</option>)}
          </select>
        </label>
      )}
      {problem && <p role="alert" className="text-red-700">{problem}</p>}
      <div className="flex items-center gap-2">
        <button type="button" onClick={save} disabled={saving || gap !== null} className="px-3 py-1.5 text-sm bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50">
          {saving ? "Yazılıyor" : "Kuru yaz"}
        </button>
        {gap && <span>{gap}</span>}
      </div>
      {guardedModal}
    </div>
  );
}

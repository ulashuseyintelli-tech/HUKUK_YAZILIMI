"use client";

import { useState, useEffect } from "react";
import { createIdempotencyKey } from '@/lib/idempotency-key';
import { X, Loader2, XCircle, Eye } from "lucide-react";
import { DebtorRoleLabels, api, type PaymentPreviewResponseDTO } from "@/lib/api";
import { confirmNotSecurityDeposit } from "@/lib/security-deposit";
import { useGuardedAction } from "@/components/guarded-edge/use-guarded-action";
import { turkeyToday } from "@/lib/turkey-calendar";
import { DebtDesignationFields, EMPTY_DESIGNATION, designatableDebts, designationPayload, designationProblem, type DesignatableDebt } from "./DebtDesignationFields";
import { recordCurrencyCode } from "@/lib/record-currency-display";
import { isPaymentRatePendingCollection } from "@/lib/collection-allocation-hold";
import { PaymentRateBox } from "./PaymentRateBox";

const COLLECTION_TYPES = [
  { value: "TAHSILAT", label: "Tahsilat" },
  { value: "FERAGAT", label: "Feragat" },
  { value: "MAHSUP", label: "Mahsup" },
  { value: "SULH", label: "Sulh" },
  { value: "IADE", label: "İade" },
];

const COLLECTION_CHANNELS = [
  { value: "NAKIT", label: "Nakit" },
  { value: "BANKA", label: "Havale/EFT" },
  { value: "CEK", label: "Çek" },
  { value: "SENET", label: "Senet" },
  { value: "KREDI_KARTI", label: "Kredi Kartı" },
  { value: "ICRA_DAIRESI", label: "İcra Dairesinden" },
  { value: "HACIZ", label: "Haciz Yoluyla" },
  { value: "DIGER", label: "Diğer" },
];
const PREVIEW_WARNING_LABELS: Record<string, string> = {
  PAYMENT_EXCEEDS_CURRENT_OUTSTANDING: "Ödeme mevcut kalan borcu aşıyor.",
  CLIENT_SELECTION_REQUIRED_FOR_DISTRIBUTION: "Çoklu alacaklı dosyada dağıtım için alacaklı seçimi gerekir.",
  NO_ELIGIBLE_CASE_CLIENT_FOR_DISTRIBUTION: "Dağıtım için uygun alacaklı bulunamadı; manuel takip gerekir.",
  CURRENT_BALANCE_UNAVAILABLE: "Güncel kalan borç hesaplanamadı; tutar gösterilmedi.",
  CURRENT_BALANCE_CURRENCY_NOT_COMPUTED:
    "Güncel bakiye bu para biriminde hesaplanamadı; başka para biriminin tutarı kullanılmadı.",
  CURRENT_BALANCE_SERVICE_UNAVAILABLE: "Bakiye servisi erişilebilir değil; tutar gösterilmedi.",
  PAYER_SCOPED_OUTSTANDING_EXCLUDES_INTEREST:
    "Kalan borç yalnız hesabına ödeme yapılan borçlunun sorumlu olduğu kalemlerden hesaplandı (işleyen faiz hariç).",
  ALLOCATION_HELD_ON_BEHALF_DEBTOR_REQUIRED:
    "Tahsilat kaydedilecek; bu dosyada yalnız bazı borçlulara ait kalem olduğundan hangi borçlu hesabına ödendiği belirtilmeden mahsup bekletilecek.",
  ALLOCATION_HELD_ON_BEHALF_DEBTOR_NOT_LIABLE:
    "Tahsilat kaydedilecek; seçilen borçlunun sorumlu olduğu etkin kalem olmadığından mahsup bekletilecek.",
  DISTRIBUTION_DEFERRED_UNTIL_ALLOCATION_COMPLETED:
    "Mahsup tamamlanmadan müvekkile dağıtım önerilmez.",
  LIABILITY_EXCESS_HELD_AS_DEBTOR_OVERPAYMENT:
    "Ödeme seçilen borçlunun sorumluluğunu aşıyor; aşan tutar başka borçluya aktarılmaz, bu borçlu adına fazla ödeme olarak izlenir.",
  ALLOCATION_HELD_PAYMENT_EXCEEDS_ALLOCATABLE:
    "Tahsilat kaydedilecek; ödeme mevcut kurallarla mahsup edilebilen tutarı aşıyor ve aşan tutar kalıcı kayda alınamadığı için tahsilatın tamamı mahsup bekletilecek.",
  ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED:
    "Tahsilat kaydedilecek; ödeme gününe kadar işleyen faizin alacak kalemlerinde karşılandığı doğrulanamadığı için tahsilatın tamamı mahsup bekletilecek.",
  ALLOCATION_HELD_SECURITY_ORDER_UNKNOWN:
    "Tahsilat kaydedilecek; ödemenin vadesi gelmiş alacaklardan artan kısmı vadesi gelmemiş birden çok alacağa kalıyor ve alacakların güvencesi kayıtlı olmadığı için hangisinin önce ödeneceği belirlenemiyor (TBK 102). Tahsilatın tamamı mahsup bekletilecek.",
  ALLOCATION_HELD_DEBT_DUE_DATE_UNKNOWN:
    "Tahsilat kaydedilecek; açık alacaklardan birinin vadesi yazılı olmadığı için hangisinin önce ödeneceği belirlenemiyor (TBK 90 ve 102). Tahsilatın tamamı mahsup bekletilecek; alacak kalemine vadesini yazınca tamamlanabilir.",
  ALLOCATION_HELD_DEBT_ORDER_NOT_COMPUTABLE:
    "Tahsilat kaydedilecek; alacakların ödeme sırası kurulamadığı için tahsilatın tamamı mahsup bekletilecek.",
  ALLOCATION_HELD_DESIGNATED_DEBT_NOT_LIABLE:
    "Tahsilat kaydedilecek; seçilen alacaktan bu borçlu sorumlu olmadığı için tahsilatın tamamı mahsup bekletilecek.",
  ALLOCATION_HELD_PAYMENT_RATE_PENDING:
    "Tahsilat kaydedilecek; ödeme günü kuru yazılana kadar borçtan düşülmez, dosya hesabı ve borç belgeleri durur. Kuru, kayıttan sonra ödemeyi açıp yazabilirsiniz.",
  ALLOCATION_HELD_EARLIER_PAYMENT_RATE_PENDING:
    "Tahsilat kaydedilecek; dosyada daha önceki bir ödemenin kuru yazılmadığı için tahsilatın tamamı mahsup bekletilecek. Önce o ödemenin kurunu yazın.",
  ALLOCATION_PLAN_UNAVAILABLE:
    "Mahsup planı önizlemede kurulamadı; kayıt anında sunucu aynı denetimi yeniden yapar.",
};

const PREVIEW_BLOCKING_LABELS: Record<string, string> = {
  CASE_CLOSED_FOR_COLLECTION: "Dosya tahsilata kapalı görünüyor.",
  COLLECTION_CURRENCY_MISMATCH: "Ödemenin, dosyanın ve alacak kalemlerinin para birimi aynı değil; ödeme kaydedilemez.",
  DEBTOR_PAYMENT_EXCEEDS_ALLOCATABLE_NO_SELECTION:
    "Borçlu hesabına belirtilmiş bu ödeme, alacak kalemlerinde mevcut kurallarla mahsup edilebilen tutarı aşıyor. Bu kalemlerde paylı / tutarla sınırlı sorumluluk seçimi olmadığı için aşan tutar borçlu adına fazla ödeme olarak ayrılamaz; ödeme kaydedilmez ve hiçbir mali kayıt oluşmaz.",
  LIABILITY_LIMIT_EXCEEDED_RESTRICTED_SOURCE:
    "Haciz / icra dairesi kaynaklı bu ödeme seçilen borçlunun sorumluluğunu aşıyor. Bu kaynakta aşan tutar fazla ödeme olarak ayrılamaz; kaydedilirse tahsilatın TAMAMI mahsup bekletilir, hiçbir kaleme düşülmez.",
};

function labelPreviewMessage(code: string, labels: Record<string, string>) {
  return labels[code] || code;
}

// P0-1 (S9): tahsilat işlemi başına stabil idempotency key. Aynı modal oturumunda
//   double-click/retry aynı key'i taşır → backend tek tahsilat yazar.
function newIdempotencyKey(): string {
  // WSMR-A4c: Math.random fallback KALDIRILDI (backend dedupe sozlesmesi).
  return createIdempotencyKey('col');
}


/** K3-L: HESABINA ödeme yapılan borçlu seçimi için dosya borçluları (CaseDebtor.id + ad + rol). */
export interface CollectionModalDebtorOption {
  id: string;
  role?: string | null;
  lifecycleStatus?: string | null;
  debtor?: { name?: string | null } | null;
}

interface CollectionModalProps {
  isOpen: boolean;
  onClose: () => void;
  caseId: string;
  collection?: any;
  onSuccess: () => void;
  debtors?: CollectionModalDebtorOption[];
  /** Dosyanın para birimi: YENİ tahsilatta seçimin varsayılanı (kilit değil; düzenlemede kaydın kendi değeri geçerlidir) */
  defaultCurrency?: string | null;
  /** Dosyanın Döviz Talebi bölümünde seçili kur türü (S7-A: ödeme günü kuru aynı türden yazılır) */
  caseRateType?: string | null;
  /** Dosyanın alacak kalemleri: birden çok asıl alacak varsa ödemenin sayılacağı alacak seçilebilir (TBK 101) */
  claimItems?: DesignatableDebt[];
}

/** İleten icra dairesi yalnız icra dairesi / haciz kanalından gelen tahsilatta anlamlıdır. */
const isForwardingOfficeChannel = (channel: string) => channel === "ICRA_DAIRESI" || channel === "HACIZ";

/** Para birimi seçim alanında sabit duran seçenekler */
const LISTED_CURRENCIES = ["TRY", "USD", "EUR", "GBP"];

export function CollectionModal({ isOpen, onClose, caseId, collection, onSuccess, debtors = [], defaultCurrency, caseRateType, claimItems }: CollectionModalProps) {
  // Tahsilat para birimi dosya para birimine eşit olmalıdır (RCV-COL-CURRENCY-BOUNDARY-01; sunucu aksi halde 400 döner):
  // yeni tahsilat dosyanın para birimiyle açılır. Alan boşsa şema varsayılanı (TRY) — eski çağrı önceki gibi davranır.
  const newCollectionCurrency = recordCurrencyCode(defaultCurrency);
  // K3-L (owner kararı 2026-09-29): tahsilat yalnız HESABINA ödeme yapılan borçlunun sorumlu olduğu kalemlere mahsup
  // edilir. Parayı gönderen kişi ve ileten icra dairesi bu seçimle aynı şey DEĞİLDİR. Seçim yoksa tahsilat yine
  // kaydedilir; yalnız bazı borçlulara ait kalemi olan dosyada mahsup bekletilir.
  const payerOptions = debtors.filter((cd) => !cd.lifecycleStatus || cd.lifecycleStatus === "ACTIVE");
  const [payerCaseDebtorId, setPayerCaseDebtorId] = useState<string>("");
  // K3-L kaynak kimlikleri (borçlu kimliği DEĞİL): gönderen / ödeyen adı ve ileten icra dairesi.
  const [payerName, setPayerName] = useState<string>("");
  const [forwardingOfficeName, setForwardingOfficeName] = useState<string>("");
  const [designation, setDesignation] = useState(EMPTY_DESIGNATION);
  const [reentryReason, setReentryReason] = useState("");
  const [reentering, setReentering] = useState(false);
  const [loading, setLoading] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewResult, setPreviewResult] = useState<PaymentPreviewResponseDTO | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // P0-1: create için stabil idempotency key (modal her açıldığında yenilenir).
  const [idempotencyKey, setIdempotencyKey] = useState<string>("");
  // PR-1: kanonik guarded-edge tüketicisi (case-status entegrasyonuyla aynı hook; ikinci mimari kurulmaz).
  const { run: runGuarded, modal: guardedModal } = useGuardedAction();
  const [form, setForm] = useState({
    type: "TAHSILAT",
    channel: "BANKA",
    description: "",
    amount: "",
    // K3-L KP-11: varsayılan gün Türkiye takvimine göre bugün (önizlemenin hesap tarihi de budur)
    date: turkeyToday(),
    currency: newCollectionCurrency,
  });

  useEffect(() => {
    if (collection) {
      setForm({
        type: collection.type || "TAHSILAT",
        channel: collection.channel || "BANKA",
        description: collection.description || "",
        amount: collection.amount?.toString() || "",
        date: collection.date 
          ? new Date(collection.date).toISOString().split("T")[0] 
          : turkeyToday(),
        currency: collection.currency || "TRY",
      });
    } else {
      setForm({
        type: "TAHSILAT",
        channel: "BANKA",
        description: "",
        amount: "",
        date: turkeyToday(),
        currency: newCollectionCurrency,
      });
    }
  }, [collection, isOpen, newCollectionCurrency]);

  useEffect(() => {
    setPreviewResult(null);
    setPreviewError(null);
  }, [caseId, collection?.id, form.amount, form.date, form.currency, form.channel, payerCaseDebtorId, designation.claimItemId, isOpen]);

  useEffect(() => {
    if (isOpen) {
      setPayerCaseDebtorId("");
      setPayerName("");
      setForwardingOfficeName("");
      setDesignation(EMPTY_DESIGNATION);
      setReentryReason("");
    }
  }, [isOpen, collection?.id]);

  // P0-1: yeni tahsilat (create) modal açılışında taze idempotency key üret.
  //   Edit modunda (collection?.id var) key üretilmez — update idempotency kapsamında değil.
  useEffect(() => {
    if (isOpen && !collection?.id) {
      setIdempotencyKey(newIdempotencyKey());
    }
  }, [isOpen, collection?.id]);

  // Dosyanın / kaydın para birimi sabit listede yoksa (ör. CHF) seçim alanına eklenir: alan ilk seçeneği gösterirken
  // form başka bir para birimi göndermesin, kullanıcı dosya para birimine geri dönebilsin.
  const unlistedCurrencies = Array.from(new Set([newCollectionCurrency, collection?.currency, form.currency])).filter(
    (code): code is string => typeof code === "string" && code !== "" && !LISTED_CURRENCIES.includes(code),
  );

  const collectionStatus = String(collection?.status || "").toUpperCase();
  const dispositionStatus = String(
    collection?.accountingDispositionStatus || collection?.dispositionStatus || "",
  ).toUpperCase();
  const isDraftCollection = ["PENDING", "DRAFT"].includes(collectionStatus);
  const isCancelledCollection = collectionStatus === "CANCELLED";
  const isPostedCollection = dispositionStatus === "POSTED";
  const previewAmount = Number.parseFloat(form.amount);
  const hasPreviewAmount = Number.isFinite(previewAmount) && previewAmount > 0;
  // Boş tutar sıfır değildir: sunucu kalan borcu hesaplayamadı
  const formatPreviewAmount = (amount: number | null) =>
    amount == null ? "hesaplanamadı" : `${Number(amount).toLocaleString("tr-TR", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ${previewResult?.input.currency || form.currency || "TRY"}`;

  /** Kalan borç gösterilemiyorsa aşan tutar da yazılmaz; nedeni üstte yazar. */
  const excess = previewResult?.liability?.excessAmount ?? null;
  const liabilityExcess = excess === null ? "tutar" : formatPreviewAmount(excess);

  const handlePreview = async () => {
    if (isCancelledCollection) return;

    if (!hasPreviewAmount) {
      setPreviewResult(null);
      setPreviewError("Önizleme için pozitif bir tutar girin.");
      return;
    }

    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const result = await api.previewCasePayment(caseId, {
        amount: previewAmount,
        paymentDate: form.date || undefined,
        currency: form.currency || undefined,
        paymentMethod: form.channel || undefined,
        // Seçimlik sorumluluk: kanal sunucuya ayrıca gider (haciz / icra dairesi kaynağında sınır aşımı engeli).
        channel: form.channel || undefined,
        ...(payerCaseDebtorId ? { caseDebtorId: payerCaseDebtorId } : {}),
        ...(designation.claimItemId ? { designatedClaimItemId: designation.claimItemId } : {}),
      });
      setPreviewResult(result);
    } catch (error: any) {
      console.error("Önizleme hatası:", error);
      setPreviewResult(null);
      setPreviewError(error?.message || "Önizleme alınamadı.");
    } finally {
      setPreviewLoading(false);
    }
  };
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.amount || !form.type) return;
    if (isCancelledCollection) return;
    const designationError = collection?.id ? null : designationProblem(designation, form.date);
    if (designationError) {
      alert(designationError);
      return;
    }
    // Soru 25-A: teminat ödeme olarak yazılmaz; kayıtlı ödemenin açıklaması da sonradan sessizce teminata çevrilmez
    const notDeposit = collection?.id && form.description === (collection.description || "") ? {} : confirmNotSecurityDeposit(form.description);
    if (!notDeposit) return;

    setLoading(true);
    try {
      const data = {
        type: form.type as any,
        channel: form.channel as any,
        description: form.description || undefined,
        amount: parseFloat(form.amount),
        date: form.date,
        currency: form.currency,
      };

      // PR-1: guarded-edge tüketicisi. Backend CONFIRM_REQUIRED zarfı dönerse (HTTP 200/201 — hata DEĞİL)
      // önce onay modalı açılır, onaylanırsa AYNI idempotencyKey ile TEK retry yapılır. Zarf dönmezse
      // davranış aynen korunur. Başarı yalnız status==='ok' olduğunda işlenir → sessiz "yalancı başarı" biter.
      const stableIdempotencyKey = idempotencyKey || newIdempotencyKey();
      const result = await runGuarded((confirmation) =>
        collection?.id
          ? // UPDATE (PATCH) receipt-authorization kapısından GEÇMEZ → zarf dönmez, token GÖNDERİLMEZ.
            // runGuarded bu yolda inert kalır (zarf yoksa doğrudan {ok}).
            api.updateCollection(caseId, collection.id, { ...data, ...notDeposit })
          : api.createCollection(caseId, {
              ...data,
              ...notDeposit,
              ...designationPayload(designation),
              // P0-1: create'te stabil idempotencyKey gönder (yoksa taze üret — güvenlik ağı).
              // Retry'da AYNI anahtar kullanılır → çift tahsilat oluşmaz.
              idempotencyKey: stableIdempotencyKey,
              confirmationToken: confirmation?.token,
              ...(payerCaseDebtorId ? { caseDebtorId: payerCaseDebtorId } : {}),
              ...(payerName.trim() ? { payerName: payerName.trim() } : {}),
              // İleten icra dairesi yalnız ilgili kanalda gönderilir (gizli alanın eski değeri gitmesin)
              ...(isForwardingOfficeChannel(form.channel) && forwardingOfficeName.trim()
                ? { forwardingOfficeName: forwardingOfficeName.trim() }
                : {}),
            }),
      );

      if (result.status === "cancelled") {
        return; // kullanıcı vazgeçti: mutation YOK, başarı işleme YOK, modal açık kalır
      }
      if (result.status === "approval_pending") {
        // TERMİNAL: onay talebine yönlendi, kayıt OLUŞMADI. Başarı SAYILMAZ.
        alert(
          result.envelope.message ||
            "İşlem onay talebine yönlendirildi; tahsilat henüz kaydedilmedi.",
        );
        return;
      }

      onSuccess();
      onClose();
    } catch (error: any) {
      console.error("Kaydetme hatası:", error);
      alert(`Kaydetme başarısız: ${error?.message || 'Bilinmeyen hata'}`);
    } finally {
      setLoading(false);
    }
  };



  const handleCancel = async () => {
    if (!collection?.id || isDraftCollection || isCancelledCollection) return;

    const reason = window.prompt("Tahsilatı iptal etme sebebini yazın:");
    if (reason === null) return;

    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      alert("İptal sebebi girilmeden tahsilat iptal edilemez.");
      return;
    }

    const confirmMessage = isPostedCollection
      ? "Bu tahsilat muhasebe/posting etkisi içeriyor; iptal sonrası manuel muhasebe takibi gerekebilir. Devam edilsin mi?"
      : collection?.accountingDispositionHidden
      ? "Müvekkil mali bilgisini görme izniniz olmadığı için bu tahsilatın dağıtım durumu gösterilmiyor; iptal sonrası manuel muhasebe takibi gerekebilir. Devam edilsin mi?"
      : "Bu tahsilatı iptal etmek istediğinize emin misiniz?";

    if (!confirm(confirmMessage)) return;

    setCanceling(true);
    try {
      const approval = await api.cancelCollection(caseId, collection.id, trimmedReason);
      alert(`Tahsilat iptal talebi onaya gönderildi. Talep: ${approval.approvalRequestId}`);
      onClose();
    } catch (error: any) {
      console.error("İptal hatası:", error);
      alert(`İptal başarısız: ${error?.message || "Bilinmeyen hata"}`);
    } finally {
      setCanceling(false);
    }
  };

  /** S32-A: iptal edilmiş tahsilatın aynı bilgilerle, gerekçeli yeniden kaydı. */
  const handleReentry = async () => {
    const reason = reentryReason.trim();
    if (!reason) return;
    const notDeposit = confirmNotSecurityDeposit(collection.description, collection.notes);
    if (!notDeposit) return;

    setReentering(true);
    try {
      const result = await runGuarded((confirmation) =>
        api.reenterCollection(caseId, collection.id, { reason, ...notDeposit, confirmationToken: confirmation?.token }),
      );
      if (result.status === "cancelled") return;
      if (result.status === "approval_pending") {
        alert(result.envelope.message || "İşlem onay talebine yönlendirildi; tahsilat henüz yeniden kaydedilmedi.");
        return;
      }
      onSuccess();
      onClose();
    } catch (error: any) {
      console.error("Yeniden kayıt hatası:", error);
      alert(error?.message || "Tahsilat yeniden kaydedilemedi.");
    } finally {
      setReentering(false);
    }
  };
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      {/* Önizleme (özellikle borçlu sorumluluğu kutusu) pencereyi ekran yüksekliğinin üstüne çıkarabilir;
          pencere kendi içinde kayar ki "Ekle" / "İptal" düğmeleri her ekran yüksekliğinde erişilebilir kalsın. */}
      <div
        className="relative bg-white rounded-lg shadow-xl w-full max-w-md mx-4 max-h-[90vh] overflow-y-auto"
        data-testid="collection-modal-panel"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b">
          <h3 className="text-sm font-semibold text-gray-900">
            {collection ? "Ödeme Düzenle" : "Yeni Ödeme"}
          </h3>
          <div className="flex items-center gap-2">
            {collection?.id && !isDraftCollection && !isCancelledCollection && (
              <button
                onClick={handleCancel}
                disabled={canceling}
                className="text-amber-600 hover:text-amber-800 p-1 disabled:opacity-50"
                title="Tahsilatı İptal Et"
              >
                {canceling ? <Loader2 className="h-4 w-4 animate-spin" /> : <XCircle className="h-4 w-4" />}
              </button>
            )}
            <button onClick={onClose} className="text-gray-400 hover:text-gray-600">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-3">
          {isDraftCollection && !isCancelledCollection && (
            <div className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-600">
              Taslak tahsilat silme bu sürümde devre dışı; ayrı void/discard akışı gerekiyor.
            </div>
          )}
          {isCancelledCollection && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              <p>
                İptal edildi
                {collection?.cancelledAt ? ` (${new Date(collection.cancelledAt).toLocaleString("tr-TR")})` : ""}
              </p>
              {collection?.cancelReason && <p className="mt-1">Sebep: {collection.cancelReason}</p>}
              {collection?.replacedBy && <p className="mt-1">Bu tahsilat yeniden kaydedildi; yeni kayıt ödeme listesindedir.</p>}
            </div>
          )}
          {isCancelledCollection && !collection?.replacedBy && (
            <div className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 space-y-2">
              <label htmlFor="collection-reentry-reason" className="block font-medium">Yeniden kayıt gerekçesi</label>
              <input
                id="collection-reentry-reason"
                type="text"
                maxLength={500}
                value={reentryReason}
                onChange={(e) => setReentryReason(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg"
              />
              <p>Para gerçekten alındıysa tahsilat aynı tutar, gün ve kaynakla yeniden kaydedilir ve borçtan düşülür. İptal kaydı durur.</p>
              <button
                type="button"
                onClick={handleReentry}
                disabled={reentering || !reentryReason.trim()}
                className="px-3 py-1.5 text-sm bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50"
              >
                Yeniden kaydet
              </button>
            </div>
          )}
          {collection?.id && (collection.fxConversion || isPaymentRatePendingCollection(collection)) && (
            <PaymentRateBox
              key={collection.id}
              caseId={caseId}
              collection={collection}
              caseCurrency={defaultCurrency}
              caseRateType={caseRateType}
              debtors={payerOptions}
              onSaved={() => { onSuccess(); onClose(); }}
            />
          )}
          {isPostedCollection && !isCancelledCollection && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              Bu tahsilat muhasebe/posting etkisi içeriyor; iptal sonrası manuel muhasebe takibi gerekebilir.
            </div>
          )}
          {collection?.accountingDispositionHidden && !isCancelledCollection && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">Müvekkil mali bilgisini görme izniniz olmadığı için bu tahsilatın dağıtım durumu gösterilmiyor; iptal sonrası manuel muhasebe takibi gerekebilir.</div>
          )}
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Tür *</label>
            <select
              value={form.type}
              onChange={(e) => setForm({ ...form, type: e.target.value })}
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500"
            >
              {COLLECTION_TYPES.map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Açıklama</label>
            <input
              type="text"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="Opsiyonel açıklama"
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Tutar *</label>
              <input
                type="text"
                inputMode="decimal"
                value={form.amount}
                onChange={(e) => {
                  const value = e.target.value.replace(/[^0-9.,]/g, '').replace(',', '.');
                  setForm({ ...form, amount: value });
                }}
                placeholder="0.00"
                required
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Para Birimi</label>
              <select
                value={form.currency}
                onChange={(e) => setForm({ ...form, currency: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500"
              >
                <option value="TRY">₺ TRY</option>
                <option value="USD">$ USD</option>
                <option value="EUR">€ EUR</option>
                <option value="GBP">£ GBP</option>
                {unlistedCurrencies.map((code) => (
                  <option key={code} value={code}>{code}</option>
                ))}
              </select>
            </div>
          </div>

          {!collection?.id && payerOptions.length > 0 && (
            <div>
              <label htmlFor="collection-payer" className="block text-xs font-medium text-gray-700 mb-1">
                Hesabına ödeme yapılan borçlu
              </label>
              <select
                id="collection-payer"
                data-testid="collection-payer-select"
                value={payerCaseDebtorId}
                onChange={(e) => setPayerCaseDebtorId(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500"
              >
                <option value="">Belirtilmedi</option>
                {payerOptions.map((cd) => (
                  <option key={cd.id} value={cd.id}>
                    {cd.debtor?.name || cd.id}
                    {cd.role ? ` (${(DebtorRoleLabels as Record<string, string>)[cd.role] ?? cd.role})` : ""}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-gray-500">
                Parayı gönderen kişi veya ileten icra dairesi değil, borcuna sayılacak borçlu. Ödeme yalnız bu borçlunun
                sorumlu olduğu kalemlere mahsup edilir; seçilmezse tahsilat kaydedilir, bazı kalemleri yalnız belirli
                borçlulara ait dosyalarda mahsup bekletilir.
              </p>
            </div>
          )}

          {!collection?.id && <DebtDesignationFields debts={designatableDebts(claimItems)} value={designation} onChange={setDesignation} />}

          {!collection?.id && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="collection-payer-name" className="block text-xs font-medium text-gray-700 mb-1">
                  Gönderen / ödeyen adı
                </label>
                <input
                  id="collection-payer-name"
                  data-testid="collection-payer-name"
                  type="text"
                  maxLength={200}
                  value={payerName}
                  onChange={(e) => setPayerName(e.target.value)}
                  placeholder="Parayı gönderen kişi/kurum (borçlu olmak zorunda değil)"
                  className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500"
                />
              </div>
              {isForwardingOfficeChannel(form.channel) && (
                <div>
                  <label htmlFor="collection-forwarding-office" className="block text-xs font-medium text-gray-700 mb-1">
                    İleten icra dairesi
                  </label>
                  <input
                    id="collection-forwarding-office"
                    data-testid="collection-forwarding-office"
                    type="text"
                    maxLength={200}
                    value={forwardingOfficeName}
                    onChange={(e) => setForwardingOfficeName(e.target.value)}
                    placeholder="Örn. Ankara 5. İcra Dairesi"
                    className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500"
                  />
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Kanal *</label>
              <select
                value={form.channel}
                onChange={(e) => {
                  if (!isForwardingOfficeChannel(e.target.value)) setForwardingOfficeName("");
                  setForm({ ...form, channel: e.target.value });
                }}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500"
              >
                {COLLECTION_CHANNELS.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Tarih *</label>
              <input
                type="date"
                value={form.date}
                onChange={(e) => setForm({ ...form, date: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 cursor-pointer"
                style={{ colorScheme: 'light' }}
              />
            </div>
          </div>

          {previewError && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {previewError}
            </div>
          )}

          {previewResult && (
            <div className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  Ödeme önizlemesi
                  {/* K3-L KP-11: kalan borcun hesaplandığı tarih açıkça yazılır (sunucu değeri) */}
                  {previewResult.asOfDate && (
                    <span data-testid="payment-preview-as-of" className="ml-1 font-normal text-[10px] text-blue-700">
                      (hesap tarihi {previewResult.asOfDate.split("-").reverse().join(".")}
                      {previewResult.asOfDateSource === "TURKEY_TODAY_DEFAULT" ? " — bugün" : ""})
                    </span>
                  )}
                </span>
                {previewResult.nonPersistent && (
                  <span className="rounded bg-white/80 px-2 py-0.5 text-[10px] font-medium text-blue-700">
                    Kayıt oluşturmaz
                  </span>
                )}
              </div>

              {!previewResult.acceptance.wouldAccept && (
                <div className="rounded border border-red-200 bg-white px-2 py-1 text-red-700">
                  {previewResult.acceptance.blockingReasons.length > 0
                    ? previewResult.acceptance.blockingReasons
                        .map((code) =>
                          previewResult.acceptance.blockingDetails?.find((detail) => detail.code === code)?.message ??
                          labelPreviewMessage(code, PREVIEW_BLOCKING_LABELS))
                        .join(" ")
                    : "Bu ödeme şu anda kabul edilebilir görünmüyor."}
                </div>
              )}

              {previewResult.acceptance.warnings.length > 0 && (
                <div className="rounded border border-amber-200 bg-white px-2 py-1 text-amber-800 space-y-1">
                  {previewResult.acceptance.warnings.map((warning) => (
                    <p key={warning}>{labelPreviewMessage(warning, PREVIEW_WARNING_LABELS)}</p>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="rounded bg-white px-2 py-1">
                  <p className="text-gray-500">Mevcut kalan</p>
                  <p className="font-medium">{formatPreviewAmount(previewResult.balanceImpact.currentOutstandingAmount)}</p>
                </div>
                <div className="rounded bg-white px-2 py-1">
                  <p className="text-gray-500">Ödeme tutarı</p>
                  <p className="font-medium">{formatPreviewAmount(previewResult.balanceImpact.paymentAmount)}</p>
                </div>
                <div className="rounded bg-white px-2 py-1">
                  <p className="text-gray-500">Uygulanacak</p>
                  <p className="font-medium">{formatPreviewAmount(previewResult.balanceImpact.appliedAmount)}</p>
                </div>
                <div className="rounded bg-white px-2 py-1">
                  <p className="text-gray-500">Tahmini kalan</p>
                  <p className="font-medium">{formatPreviewAmount(previewResult.balanceImpact.projectedOutstandingAmount)}</p>
                </div>
              </div>

              {previewResult.balanceImpact.unavailableReason && (
                <p className="rounded bg-white px-2 py-1 text-amber-800">{previewResult.balanceImpact.unavailableReason}</p>
              )}

              {(previewResult.balanceImpact.overpaymentAmount ?? 0) > 0 && (
                <p className="rounded bg-white px-2 py-1 text-amber-800">
                  Fazla ödeme: {formatPreviewAmount(previewResult.balanceImpact.overpaymentAmount)}
                </p>
              )}

              {/* Seçimlik sorumluluk: borçlunun kapasitesi ve aşan tutarın akıbeti KAYITTAN ÖNCE gösterilir (sunucu hesabı). */}
              {previewResult.liability && (
                <div data-testid="collection-preview-liability" className="rounded bg-white px-2 py-1 space-y-1">
                  <p className="font-medium">Borçlu sorumluluğu</p>
                  <p>
                    Seçilen borçlunun bu ödemede kullanılabilir sorumluluğu:{" "}
                    <span className="font-medium">{formatPreviewAmount(previewResult.liability.debtorCapacityAmount)}</span>{" "}
                    (işleyen faiz hariç)
                  </p>
                  {previewResult.liability.excessHandling === "DEBTOR_OVERPAYMENT_HELD" && (
                    <p data-testid="collection-preview-liability-excess" className="text-amber-800">
                      Sorumluluğu aşan {liabilityExcess} başka borçluya
                      aktarılmaz; bu borçlu adına fazla ödeme olarak izlenir ve tahsilat iptaliyle kapanır. İade ve başka
                      borca mahsup komutları bu sürümde yoktur.
                    </p>
                  )}
                  {previewResult.liability.excessHandling === "ALLOCATION_HELD_LIMIT_EXCEEDED" && (
                    <p data-testid="collection-preview-liability-held" className="text-red-700">
                      Sorumluluğu aşan {liabilityExcess} bu kaynakta fazla ödeme
                      olarak ayrılamaz. Kaydedilirse tahsilatın tamamı mahsup bekletilir; hiçbir borçlunun sorumluluk
                      sınırı aşılmaz.
                    </p>
                  )}
                </div>
              )}

              {/* Seçim bağı olmayan dosyada mahsup edilemeyen tutar: kayıt anında sunucu aynı koşulu yeniden denetler. */}
              {previewResult.remainder && (
                <div data-testid="collection-preview-remainder" className="rounded bg-white px-2 py-1 space-y-1">
                  <p className="font-medium">Mahsup edilemeyen tutar</p>
                  <p>
                    Mevcut kurallarla mahsup edilebilen:{" "}
                    <span className="font-medium">{formatPreviewAmount(previewResult.remainder.allocatableAmount)}</span> · Mahsup
                    edilemeyen: <span className="font-medium">{formatPreviewAmount(previewResult.remainder.excessAmount)}</span>
                  </p>
                  {previewResult.remainder.handling === "REJECTED" ? (
                    <p data-testid="collection-preview-remainder-rejected" className="text-red-700">
                      Ödeme bu haliyle kaydedilmez; kısmi tahsilat, mahsup ya da başka mali kayıt oluşmaz.{" "}
                      {previewResult.remainder.allocatableAmount === null
                        ? "Önce dosyadaki eski ödemelerin mahsubunu düzeltin, ödemeyi"
                        : "Ödeme tutarını mahsup edilebilir tutara indirin, ödemeyi"} borçlu belirtmeden (dosya düzeyi) kaydedin ya da önce ilgili kalemlerde
                      borçlu sorumluluğunu seçin.
                    </p>
                  ) : (
                    <p data-testid="collection-preview-remainder-held" className="text-amber-800">
                      Haricî kaynaklı gerçekleşmiş tahsilat reddedilmez: kaydedilir ve tutarın TAMAMI mahsup bekletilir; hiçbir
                      kaleme düşülmez, tutar kaybolmaz.
                    </p>
                  )}
                </div>
              )}

              <div className="rounded bg-white px-2 py-1">
                <p className="font-medium">Dağıtım önizlemesi</p>
                {previewResult.distributionPreview.status === "BLOCKED" ? (
                  <p className="mt-1 text-amber-800" data-testid="collection-preview-distribution-blocked">
                    {previewResult.acceptance.blockingDetails?.length || previewResult.acceptance.blockingReasons.includes("COLLECTION_CURRENCY_MISMATCH")
                      ? "Ödeme kaydedilemeyeceği için dağıtım yapılmaz."
                      : previewResult.acceptance.warnings.includes("ALLOCATION_HELD_PAYMENT_RATE_PENDING")
                      ? "Ödeme günü kuru yazılıp ödeme borca sayıldıktan sonra dağıtım yapılabilir."
                      : previewResult.acceptance.warnings.includes("ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED")
                      ? "Mahsup bekletileceği için dağıtım önerilmez; işleyen faizin alacak kalemlerinde karşılandığı doğrulanınca bekletilen tahsilat mahsup edilebilir."
                      : previewResult.acceptance.warnings.some((code) => code === "ALLOCATION_HELD_SECURITY_ORDER_UNKNOWN" || code === "ALLOCATION_HELD_DEBT_DUE_DATE_UNKNOWN" || code === "ALLOCATION_HELD_DEBT_ORDER_NOT_COMPUTABLE" || code === "ALLOCATION_HELD_EARLIER_PAYMENT_RATE_PENDING" || code === "ALLOCATION_HELD_DESIGNATED_DEBT_NOT_LIABLE")
                      ? "Mahsup bekletileceği için dağıtım önerilmez; nedeni yukarıda yazılıdır."
                      : previewResult.remainder?.handling === "ALLOCATION_HELD"
                      ? "Mahsup bekletileceği için dağıtım önerilmez; ödeme mevcut kurallarla mahsup edilebilen tutarı aştığı için mahsup yapılmaz. Alacak kalemleri ya da sorumluluk seçimi güncellenip tutar mahsup edilebilir olduğunda bekletilen tahsilat tamamlanabilir."
                      : previewResult.liability?.excessHandling === "ALLOCATION_HELD_LIMIT_EXCEEDED"
                      ? // Borçlu ZATEN seçili: bekletmenin nedeni borçlunun girilmemesi değil, sorumluluğun aşılmasıdır.
                        "Mahsup bekletileceği için dağıtım önerilmez; ödeme seçilen borçlunun sorumluluğunu aştığı için bu kaynakta mahsup yapılmaz. Borçlunun sorumluluğu yeterli olduğunda bekletilen tahsilat borçlu hesabına mahsup edilebilir."
                      : "Mahsup bekletileceği için dağıtım önerilmez; hesabına ödeme yapılan borçlu girilip mahsup tamamlandıktan sonra dağıtım yapılabilir."}
                  </p>
                ) : previewResult.distributionPreview.requiresClientSelection ? (
                  <p className="mt-1 text-amber-800">Çoklu alacaklı dosyada dağıtım için alacaklı seçimi gerekir.</p>
                ) : previewResult.distributionPreview.status === "MANUAL_REQUIRED" ? (
                  <p className="mt-1 text-amber-800">Dağıtım için manuel takip gerekir.</p>
                ) : previewResult.distributionPreview.lines.length > 0 ? (
                  <div className="mt-1 space-y-1">
                    {previewResult.distributionPreview.lines.map((line, index) => (
                      <div key={`${line.caseClientId || "line"}-${index}`} className="flex justify-between gap-2">
                        <span className="truncate">{line.clientName || line.caseClientId || "Alacaklı"}</span>
                        <span className="font-medium">{formatPreviewAmount(line.amount)}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1 text-gray-600">Dağıtım satırı oluşmadı.</p>
                )}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={handlePreview}
              disabled={previewLoading || loading || !hasPreviewAmount || isCancelledCollection}
              className="px-4 py-2 text-sm text-blue-700 border border-blue-200 rounded-lg hover:bg-blue-50 disabled:opacity-50 flex items-center gap-2"
            >
              {previewLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />}
              Önizleme
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-lg"
            >
              İptal
            </button>
            <button
              type="submit"
              disabled={loading || !form.amount || isCancelledCollection}
              className="px-4 py-2 text-sm bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 flex items-center gap-2"
            >
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}
              {collection ? "Güncelle" : "Ekle"}
            </button>
          </div>
        </form>
      </div>
      {guardedModal}
    </div>
  );
}

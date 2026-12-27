"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  Mail, Send, CheckCircle, XCircle, Clock, AlertTriangle,
  MapPin, Building2, FileText, Plus, ChevronRight, Loader2,
  Home, RefreshCw, Info
} from "lucide-react";
import { api, type AddressJustification, type ServiceDateConflictDTO, type Tk212ReviewDTO } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { TK21_2_REVIEW_TEXT } from "@/components/debtor/address-source";
import { asksAddressReason, ForeignAddressReasonFields } from "@/components/debtor/ForeignAddressReason";
import { CaseDebtorSelect, debtorToSend } from "./CaseDebtorSelect";
import { isElectronicChannel, RecipientDecisionFields, RecipientReviewModal, useRecipientOptions, type RecipientChoice, type RecipientDecision } from "./RecipientDecision";

// Tebligat Türleri
const TebligatTypeLabels: Record<string, string> = {
  ODEME_EMRI: "Ödeme Emri",
  ICRA_EMRI: "İcra Emri",
  TAHLIYE_EMRI: "Tahliye Emri",
  HACIZ_IHBARNAMESI_89_1: "89/1 Haciz İhbarnamesi",
  HACIZ_IHBARNAMESI_89_2: "89/2 Haciz İhbarnamesi",
  HACIZ_IHBARNAMESI_89_3: "89/3 Haciz İhbarnamesi",
  SATIS_ILANI: "Satış İlanı",
  KIYMET_TAKDIRI: "Kıymet Takdiri",
  DIGER: "Diğer",
};

// Adres Türleri
const AddressTypeLabels: Record<string, string> = {
  BILINEN: "Bilinen Adres",
  MERNIS: "MERNİS Adresi",
  TICARET_SICIL: "Ticaret Sicil",
  KEP: "KEP Adresi",
  VERGI_DAIRESI: "Vergi Dairesi",
};

// Kanal Türleri
const ChannelLabels: Record<string, string> = {
  PTT: "PTT",
  KEP: "KEP",
  UETS: "UETS",
  ILANEN: "İlanen",
  ELDEN: "Elden",
};

// Durum Renkleri
const StatusColors: Record<string, string> = {
  HAZIRLANDI: "bg-gray-100 text-gray-700",
  GONDERILDI: "bg-blue-100 text-blue-700",
  TESLIM_EDILDI: "bg-emerald-100 text-emerald-700",
  IADE_GELDI: "bg-red-100 text-red-700",
  MUHTARLIGA_BIRAKILDI: "bg-amber-100 text-amber-700",
  TEBLIG_EDILMIS_SAYILDI: "bg-emerald-100 text-emerald-700",
  IPTAL: "bg-gray-100 text-gray-500",
};

// Durum Etiketleri
const StatusLabels: Record<string, string> = {
  HAZIRLANDI: "Hazırlandı",
  GONDERILDI: "Gönderildi",
  TESLIM_EDILDI: "Teslim Edildi",
  IADE_GELDI: "İade Geldi",
  MUHTARLIGA_BIRAKILDI: "Muhtarlığa Bırakıldı",
  TEBLIG_EDILMIS_SAYILDI: "Tebliğ Edilmiş Sayıldı",
  IPTAL: "İptal",
};

// PTT Sonuçları
const PttResultLabels: Record<string, string> = {
  TESLIM_EDILDI: "Teslim Edildi",
  AYNI_KONUTTA_TESLIM: "Aynı Konutta Teslim",
  ISYERINDE_TESLIM: "İşyerinde Teslim",
  ADRESTE_BULUNAMADI: "Adreste Bulunamadı",
  TASINMIS: "Taşınmış",
  ADRES_YETERSIZ: "Adres Yetersiz",
  BINA_YIKILMIS: "Bina Yıkılmış",
  ADRES_KAPALI: "Adres Kapalı",
  IMTINA: "İmtina",
  MUHTARLIGA_BIRAKILDI: "Muhtarlığa Bırakıldı",
  VEFAT: "Vefat",
  TANIMIYOR: "Tanınmıyor",
  DIGER: "Diğer",
};

// Sonraki Adım Etiketleri
const NextActionLabels: Record<string, string> = {
  MERNIS_TEBLIGAT: "MERNİS'e Tebligat Çıkar",
  ILANEN_TEBLIGAT: "Tebligat yolunu avukat belirlesin", // teyide kadar yol önerilmez (R06b S21 K5)
  TEBLIG_TAMAMLANDI: "Tebliğ Tamamlandı",
  YENI_ADRES_ARA: "Yeni Adres Araştır",
  BEKLE: "Süre Bekleniyor",
};

interface Tebligat {
  id: string;
  caseId: string;
  caseDebtorId?: string | null;
  tebligatType: string;
  addressType: string;
  addressText: string;
  city?: string;
  recipientName: string;
  recipientTcVkn?: string;
  channel: string;
  status: string;
  preparedAt: string;
  sentAt?: string;
  deliveredAt?: string;
  returnedAt?: string;
  pttResult?: string;
  pttResultDate?: string;
  pttResultNote?: string;
  tk21Type?: string;
  muhtarlikDate?: string;
  tebligSayilmaDate?: string;
  nextAction?: string;
  tk21_2ReviewRequired?: boolean;
  /** Tereke / kamu kurumu: görevli avukat muhatap ve gerekçeyle kapatabilir (soru 26/A) */
  recipientReviewOpen?: boolean;
  metadata?: { recipientDecision?: RecipientDecision; recipientReview?: RecipientDecision } | null;
  tk21_2Review?: Tk212ReviewDTO;
  serviceDateConflict?: ServiceDateConflictDTO;
  barcodeNo?: string;
  notes?: string;
}

interface TebligatSummary {
  total: number;
  hazirlanan: number;
  gonderilen: number;
  teslimEdilen: number;
  iadeGelen: number;
  tebligEdilmisSayilan: number;
  bekleyenIslem: number;
}

interface AddressPriorityCheck {
  currentAddressType: string;
  canUseMernis: boolean;
  mustUseBilinen: boolean;
  suggestedAction: string;
  message: string;
  previousAttempts: {
    addressType: string;
    result: string;
    date: string;
  }[];
}

interface TebligatPanelProps {
  caseId: string;
  caseDebtorId?: string;
  debtorName?: string;
  readOnly?: boolean;
}

export function TebligatPanel({ caseId, caseDebtorId, debtorName, readOnly = false }: TebligatPanelProps) {
  const [tebligatlar, setTebligatlar] = useState<Tebligat[]>([]);
  const [summary, setSummary] = useState<TebligatSummary | null>(null);
  const [priorityCheck, setPriorityCheck] = useState<AddressPriorityCheck | null>(null);
  const [loading, setLoading] = useState(true);
  const [showNewModal, setShowNewModal] = useState(false);
  const [showPttResultModal, setShowPttResultModal] = useState(false);
  const [showMernisModal, setShowMernisModal] = useState(false);
  const [reviewed, setReviewed] = useState<Tebligat | null>(null);
  const [selectedTebligat, setSelectedTebligat] = useState<Tebligat | null>(null);
  // WSMR-A4-AB-6: okuma HATASI eskiden yalniz `console.error` ile YUTULUYORDU;
  // `tebligatlar`/`summary`/`priorityCheck` degismiyordu — ilk yuklemede bu,
  // "Henüz tebligat oluşturulmadı" (gercekten-bos) ile AYNI ekrana dusuyordu;
  // SONRAKI bir okuma hatasinda ise ONCEKI (dogrulanmis) veri sessizce BAYAT
  // kalirdi. Ayrica `priorityCheck` (TK m.10 adres onceligi) okunamazsa
  // `NewTebligatModal` bunu "kisitlama yok" ile KARISTIRIYORDU (fail-open) —
  // aşağıda `priorityCheckUnavailable` ile bu ayrimi acikca yapiyoruz.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const loadTokenRef = useRef(0);
  const loadInFlightRef = useRef(false);

  const loadData = useCallback(async () => {
    if (loadInFlightRef.current) return; // cift retry -> tek aktif istek
    loadInFlightRef.current = true;
    const token = ++loadTokenRef.current;
    try {
      setLoading(true);

      // Tebligatları yükle
      const endpoint = caseDebtorId
        ? `/tebligat/case-debtor/${caseDebtorId}`
        : `/tebligat/case/${caseId}`;
      const res = await api.get(endpoint);
      if (!isMountedRef.current || token !== loadTokenRef.current) return; // bayat/unmount
      if (!Array.isArray(res.data)) {
        throw new Error("MALFORMED_TEBLIGAT_LIST_RESPONSE");
      }
      // Her parca BASARDIKCA HEMEN uygulanir (orijinal davranisla AYNI) —
      // sonraki bir parca (ornegin priorityCheck) basarisiz olursa ONCEKI
      // basarili parcalar (tebligatlar/summary) GERI ALINMAZ; yalniz
      // kalan parca(lar) eski degerinde kalir + hata bandi eklenir.
      setTebligatlar(res.data);

      // Özet yükle
      const summaryRes = await api.get(`/tebligat/summary?caseId=${caseId}`);
      if (!isMountedRef.current || token !== loadTokenRef.current) return;
      if (!summaryRes.data || typeof summaryRes.data !== "object") {
        throw new Error("MALFORMED_TEBLIGAT_SUMMARY_RESPONSE");
      }
      setSummary(summaryRes.data);

      // Adres öncelik kontrolü
      if (caseDebtorId) {
        const priorityRes = await api.get(
          `/tebligat/check-priority/${caseId}?caseDebtorId=${caseDebtorId}`
        );
        if (!isMountedRef.current || token !== loadTokenRef.current) return;
        setPriorityCheck(priorityRes.data ?? null);
      }

      setLoadError(null);
    } catch (err) {
      if (!isMountedRef.current || token !== loadTokenRef.current) return;
      // Eskiden yalniz console.error ile YUTULUYORDU. ONCEKI basariyla
      // yuklenmis veri (tebligatlar/summary/priorityCheck) SILINMEZ.
      setLoadError(toActionErrorMessage(err, "Tebligat verileri yüklenemedi."));
    } finally {
      if (token === loadTokenRef.current) {
        loadInFlightRef.current = false;
        if (isMountedRef.current) setLoading(false);
      }
    }
  }, [caseId, caseDebtorId]);

  useEffect(() => {
    loadData();
  }, [caseId, caseDebtorId, loadData]);

  const retryLoadData = useCallback(async () => {
    setRetrying(true);
    try {
      await loadData();
    } finally {
      if (isMountedRef.current) setRetrying(false);
    }
  }, [loadData]);

  // TK m.10 adres onceligi BILINMIYOR (caseDebtorId verildi ama okuma
  // hatasi nedeniyle priorityCheck gelemedi) — "kisitlama yok" SANILMASIN.
  // Fail-closed: en katı varsayima (mustUseBilinen) dus.
  const priorityCheckUnavailable = Boolean(caseDebtorId) && !priorityCheck && Boolean(loadError);

  const handleSendTebligat = async (tebligatId: string) => {
    try {
      await api.post(`/tebligat/${tebligatId}/send`, {});
      loadData();
    } catch (err: any) {
      alert(err.message || "Tebligat gönderilemedi");
    }
  };

  const getStatusIcon = (status: string) => {
    switch (status) {
      case "HAZIRLANDI":
        return <FileText className="h-4 w-4" />;
      case "GONDERILDI":
        return <Send className="h-4 w-4" />;
      case "TESLIM_EDILDI":
      case "TEBLIG_EDILMIS_SAYILDI":
        return <CheckCircle className="h-4 w-4" />;
      case "IADE_GELDI":
        return <XCircle className="h-4 w-4" />;
      case "MUHTARLIGA_BIRAKILDI":
        return <Clock className="h-4 w-4" />;
      default:
        return <Mail className="h-4 w-4" />;
    }
  };

  const getAddressIcon = (addressType: string) => {
    switch (addressType) {
      case "BILINEN":
        return <Home className="h-4 w-4" />;
      case "MERNIS":
        return <Building2 className="h-4 w-4" />;
      default:
        return <MapPin className="h-4 w-4" />;
    }
  };

  return (
    <div className="border rounded-lg p-4">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="font-semibold flex items-center gap-2">
            <Mail className="h-5 w-5 text-indigo-500" />
            Tebligat İşlemleri
          </h3>
          {debtorName && (
            <p className="text-xs text-muted-foreground mt-0.5">
              {debtorName} için tebligatlar
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            if (!readOnly) setShowNewModal(true);
          }}
          disabled={readOnly}
          className="px-3 py-1.5 bg-indigo-500 text-white text-sm rounded-lg hover:bg-indigo-600 flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-indigo-500"
        >
          <Plus className="h-4 w-4" /> Yeni Tebligat
        </button>
      </div>
      {readOnly && (
        <div className="mb-4 p-2 rounded bg-gray-50 border border-gray-200 text-xs text-gray-600">
          Pasif kayit: yeni tebligat kapali.
        </div>
      )}

      {loadError && (
        // WSMR-A4-AB-6: okuma hatasi "henuz tebligat oluşturulmadı" veya
        // sessizce bayat ozet/oncelik verisiyle KARISMAZ. Retry YALNIZ bu
        // okumayi (loadData) tekrar dener — hicbir mutation TETIKLENMEZ.
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 flex items-center justify-between gap-3">
          <span>{loadError} Mevcut liste/özet bayat olabilir.</span>
          <button
            type="button"
            onClick={retryLoadData}
            disabled={retrying}
            className="shrink-0 flex items-center gap-1 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <RefreshCw className={`h-3 w-3 ${retrying ? "animate-spin" : ""}`} />
            {retrying ? "Deneniyor…" : "Tekrar dene"}
          </button>
        </div>
      )}

      {/* Adres Öncelik Uyarısı */}
      {priorityCheck && (
        <div className={`p-3 rounded-lg mb-4 ${
          priorityCheck.mustUseBilinen 
            ? "bg-amber-50 border border-amber-200" 
            : priorityCheck.canUseMernis
            ? "bg-blue-50 border border-blue-200"
            : "bg-gray-50 border border-gray-200"
        }`}>
          <div className="flex items-start gap-2">
            {priorityCheck.mustUseBilinen ? (
              <AlertTriangle className="h-5 w-5 text-amber-500 mt-0.5" />
            ) : priorityCheck.canUseMernis ? (
              <Info className="h-5 w-5 text-blue-500 mt-0.5" />
            ) : (
              <CheckCircle className="h-5 w-5 text-emerald-500 mt-0.5" />
            )}
            <div>
              <p className={`text-sm font-medium ${
                priorityCheck.mustUseBilinen 
                  ? "text-amber-700" 
                  : priorityCheck.canUseMernis
                  ? "text-blue-700"
                  : "text-gray-700"
              }`}>
                {priorityCheck.message}
              </p>
              {priorityCheck.suggestedAction && priorityCheck.suggestedAction !== "TEBLIG_TAMAMLANDI" && (
                <p className="text-xs mt-1 text-gray-600">
                  Önerilen: {NextActionLabels[priorityCheck.suggestedAction]}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Özet Kartları */}
      {summary && (
        <div className="grid grid-cols-4 gap-3 mb-4">
          <div className="p-3 bg-gray-50 rounded-lg text-center">
            <p className="text-2xl font-bold text-gray-700">{summary.total}</p>
            <p className="text-xs text-gray-500">Toplam</p>
          </div>
          <div className="p-3 bg-blue-50 rounded-lg text-center">
            <p className="text-2xl font-bold text-blue-700">{summary.gonderilen}</p>
            <p className="text-xs text-blue-600">Gönderilen</p>
          </div>
          <div className="p-3 bg-emerald-50 rounded-lg text-center">
            <p className="text-2xl font-bold text-emerald-700">
              {summary.teslimEdilen + summary.tebligEdilmisSayilan}
            </p>
            <p className="text-xs text-emerald-600">Tebliğ Edilen</p>
          </div>
          <div className="p-3 bg-red-50 rounded-lg text-center">
            <p className="text-2xl font-bold text-red-700">{summary.bekleyenIslem}</p>
            <p className="text-xs text-red-600">Bekleyen İşlem</p>
          </div>
        </div>
      )}

      {/* Tebligat Listesi */}
      {loading ? (
        <div className="text-center py-8 text-muted-foreground">
          <Loader2 className="h-6 w-6 animate-spin mx-auto mb-2" />
          Yükleniyor...
        </div>
      ) : tebligatlar.length === 0 && loadError ? (
        // Okuma hatasi "gercekten bos" iddiasi URETMEZ — ust bantta zaten
        // gorunur hata + retry var, burada notr bir yer tutucuya dusulur.
        <div className="text-center py-8 border-2 border-dashed rounded-lg text-muted-foreground text-sm">
          —
        </div>
      ) : tebligatlar.length === 0 ? (
        <div className="text-center py-8 border-2 border-dashed rounded-lg">
          <Mail className="h-8 w-8 mx-auto text-muted-foreground mb-2" />
          <p className="text-muted-foreground">Henüz tebligat oluşturulmadı</p>
          <p className="text-xs text-muted-foreground mt-1">
            Yeni tebligat oluşturmak için yukarıdaki butonu kullanın
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {tebligatlar.map((t) => (
            <div key={t.id} className="p-4 border rounded-lg hover:border-indigo-200 transition-colors">
              {/* Üst Kısım */}
              <div className="flex items-start justify-between mb-3">
                <div className="flex items-start gap-3">
                  <div className={`p-2 rounded-lg ${StatusColors[t.status]}`}>
                    {getStatusIcon(t.status)}
                  </div>
                  <div>
                    <p className="font-medium">{TebligatTypeLabels[t.tebligatType]}</p>
                    <p className="text-sm text-muted-foreground">{t.recipientName}</p>
                  </div>
                </div>
                <span className={`px-2 py-1 rounded-lg text-xs font-medium ${StatusColors[t.status]}`}>
                  {StatusLabels[t.status]}
                </span>
              </div>

              {/* Adres Bilgisi */}
              <div className="flex items-center gap-2 text-sm text-muted-foreground mb-3">
                {getAddressIcon(t.addressType)}
                <span className="font-medium">{AddressTypeLabels[t.addressType]}:</span>
                <span className="truncate">{t.addressText}</span>
              </div>

              {/* Timeline */}
              <div className="flex items-center gap-2 text-xs mb-3">
                <div className={`px-2 py-1 rounded ${t.preparedAt ? "bg-gray-100" : "bg-gray-50 text-gray-400"}`}>
                  Hazırlandı
                  {t.preparedAt && (
                    <span className="ml-1 text-gray-500">
                      {new Date(t.preparedAt).toLocaleDateString("tr-TR")}
                    </span>
                  )}
                </div>
                <ChevronRight className="h-3 w-3 text-gray-300" />
                <div className={`px-2 py-1 rounded ${t.sentAt ? "bg-blue-100 text-blue-700" : "bg-gray-50 text-gray-400"}`}>
                  Gönderildi
                  {t.sentAt && (
                    <span className="ml-1">
                      {new Date(t.sentAt).toLocaleDateString("tr-TR")}
                    </span>
                  )}
                </div>
                <ChevronRight className="h-3 w-3 text-gray-300" />
                <div className={`px-2 py-1 rounded ${
                  t.deliveredAt || t.tebligSayilmaDate 
                    ? "bg-emerald-100 text-emerald-700" 
                    : t.returnedAt 
                    ? "bg-red-100 text-red-700"
                    : "bg-gray-50 text-gray-400"
                }`}>
                  {t.returnedAt ? "İade" : "Tebliğ"}
                  {(t.deliveredAt || t.tebligSayilmaDate || t.returnedAt) && (
                    <span className="ml-1">
                      {new Date(t.deliveredAt || t.tebligSayilmaDate || t.returnedAt!).toLocaleDateString("tr-TR")}
                    </span>
                  )}
                </div>
              </div>

              {/* PTT Sonucu */}
              {t.pttResult && (
                <div className="p-2 bg-gray-50 rounded-lg text-sm mb-3">
                  <span className="font-medium">PTT Sonucu:</span>{" "}
                  <span>{PttResultLabels[t.pttResult]}</span>
                  {t.tk21Type && (
                    <span className="ml-2 px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded text-xs">
                      TK {t.tk21Type.replace("TK_", "").replace("_", "/")}
                    </span>
                  )}
                  {t.pttResultNote && (
                    <p className="text-xs text-gray-500 mt-1">{t.pttResultNote}</p>
                  )}
                </div>
              )}

              {/* Sonraki Adım */}
              {t.nextAction && t.nextAction !== "TEBLIG_TAMAMLANDI" && (
                <div className="p-2 bg-amber-50 border border-amber-200 rounded-lg text-sm mb-3">
                  <span className="font-medium text-amber-700">Sonraki Adım:</span>{" "}
                  <span className="text-amber-600">{NextActionLabels[t.nextAction]}</span>
                </div>
              )}

              {t.tk21_2ReviewRequired && (
                <p role="status" className="p-2 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-700 mb-3">{t.tk21_2Review?.text ?? TK21_2_REVIEW_TEXT}</p>
              )}

              {[t.metadata?.recipientReview ?? t.metadata?.recipientDecision].map((decision) => decision && (
                <p key="muhatap" className="p-2 bg-gray-50 border rounded-lg text-xs text-gray-700 mb-3">
                  <span className="font-medium">Muhatap kararı:</span> {decision.recipientName}. {decision.reason}
                  {decision.electronicNotPossibleReason && ` Elektronik tebligat yapılamadı: ${decision.electronicNotPossibleReason}`}
                  {t.metadata?.recipientReview && " İnceleme kapatıldı; tebliğ tarihi yazılmadı."}
                </p>
              ))}

              {t.metadata?.recipientDecision && isElectronicChannel(t.channel) && t.status === "GONDERILDI" && (
                <p role="status" className="p-2 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-700 mb-3">
                  Elektronik tebligat: posta sonucu girilmez. Tebliğ gününü görevli avukat TK 7/a&apos;ya göre belirlesin; süreyi ayrıca izleyin.
                </p>
              )}

              {t.serviceDateConflict && (
                <p role="status" className="p-2 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 mb-3">{t.serviceDateConflict.text}</p>
              )}

              {/* Aksiyonlar — C2a: readOnly salt-okuma yüzeyinde TÜM mutation aksiyonları (gönder/PTT/MERNİS) gizlenir */}
              {!readOnly && (
              <div className="flex items-center justify-end gap-2 pt-2 border-t">
                {t.status === "HAZIRLANDI" && (
                  <button
                    type="button"
                    onClick={() => handleSendTebligat(t.id)}
                    className="px-3 py-1.5 bg-blue-500 text-white text-xs rounded-lg hover:bg-blue-600 flex items-center gap-1"
                  >
                    <Send className="h-3 w-3" /> {isElectronicChannel(t.channel) ? "Gönderildi olarak işaretle" : "Gönder"}
                  </button>
                )}
                {t.recipientReviewOpen && (
                  <button type="button" onClick={() => setReviewed(t)} className="px-3 py-1.5 bg-indigo-500 text-white text-xs rounded-lg hover:bg-indigo-600">
                    İncelemeyi kapat
                  </button>
                )}
                {(t.status === "GONDERILDI" || t.tk21_2ReviewRequired) && !(t.metadata?.recipientDecision && isElectronicChannel(t.channel)) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedTebligat(t);
                      setShowPttResultModal(true);
                    }}
                    className="px-3 py-1.5 bg-amber-500 text-white text-xs rounded-lg hover:bg-amber-600 flex items-center gap-1"
                  >
                    <RefreshCw className="h-3 w-3" /> PTT Sonucu Gir
                  </button>
                )}
                {t.nextAction === "MERNIS_TEBLIGAT" && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedTebligat(t);
                      setShowMernisModal(true);
                    }}
                    className="px-3 py-1.5 bg-indigo-500 text-white text-xs rounded-lg hover:bg-indigo-600 flex items-center gap-1"
                  >
                    <Building2 className="h-3 w-3" /> MERNİS Tebligatı Oluştur
                  </button>
                )}
              </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Yeni Tebligat Modal */}
      {showNewModal && !readOnly && (
        <NewTebligatModal
          caseId={caseId}
          caseDebtorId={caseDebtorId}
          priorityCheck={priorityCheck}
          priorityCheckUnavailable={priorityCheckUnavailable}
          onClose={() => setShowNewModal(false)}
          onSaved={() => {
            setShowNewModal(false);
            loadData();
          }}
        />
      )}

      {reviewed && !readOnly && (
        <RecipientReviewModal
          tebligat={reviewed}
          onClose={() => setReviewed(null)}
          onSaved={() => {
            setReviewed(null);
            loadData();
          }}
        />
      )}

      {/* PTT Sonucu Modal */}
      {showPttResultModal && selectedTebligat && (
        <PttResultModal
          tebligat={selectedTebligat}
          onClose={() => {
            setShowPttResultModal(false);
            setSelectedTebligat(null);
          }}
          onSaved={() => {
            setShowPttResultModal(false);
            setSelectedTebligat(null);
            loadData();
          }}
        />
      )}

      {/* MERNİS Tebligatı Modal — C2b-manuel: başarısız tebligat → MERNİS adresine yeni tebligat (POST /:id/create-mernis) */}
      {showMernisModal && selectedTebligat && !readOnly && (
        <MernisTebligatModal
          tebligat={selectedTebligat}
          onClose={() => {
            setShowMernisModal(false);
            setSelectedTebligat(null);
          }}
          onSaved={() => {
            setShowMernisModal(false);
            setSelectedTebligat(null);
            loadData();
          }}
        />
      )}
    </div>
  );
}


// Yeni Tebligat Modal
interface NewTebligatModalProps {
  caseId: string;
  caseDebtorId?: string;
  priorityCheck: AddressPriorityCheck | null;
  /**
   * WSMR-A4-AB-6: TK m.10 adres önceliği kontrolü okuma hatası nedeniyle
   * ALINAMADI (caseDebtorId verildi ama priorityCheck gelemedi). `null`
   * priorityCheck ile "kısıtlama yok" YANLIŞ karıştırılmasın — fail-closed:
   * bilinmeyen durumda en katı varsayıma (mustUseBilinen) düşülür.
   */
  priorityCheckUnavailable?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

function NewTebligatModal({ caseId, caseDebtorId, priorityCheck, priorityCheckUnavailable = false, onClose, onSaved }: NewTebligatModalProps) {
  const [saving, setSaving] = useState(false);
  // Fail-closed: okuma hatası nedeniyle önceliği BİLMİYORSAK, biliniyormuş
  // gibi (kısıtlama yok) DEĞİL, en katı kural (mustUseBilinen) geçerli sayılır.
  const effectiveMustUseBilinen = Boolean(priorityCheck?.mustUseBilinen) || priorityCheckUnavailable;
  /** Sunucu isteyince açılır: adres borçluya ait sayılmıyor (R06b S21 K6) */
  const [addressReason, setAddressReason] = useState<AddressJustification | null>(null);
  const [chosenDebtor, setChosenDebtor] = useState("");
  const [formData, setFormData] = useState({
    tebligatType: "ODEME_EMRI",
    addressType: priorityCheck?.mustUseBilinen ? "BILINEN" : "BILINEN",
    addressText: "",
    city: "",
    recipientName: "",
    recipientTcVkn: "",
    channel: "PTT",
    notes: "",
  });
  // Tereke / kamu kurumu borçlusunda muhatabı görevli avukat gerekçesiyle belirler (soru 26/A). 89 ihbarnamesinin muhatabı borçlu değildir.
  const [recipient, setRecipient] = useState<RecipientChoice>({});
  const debtorId = debtorToSend(formData.tebligatType, caseDebtorId, chosenDebtor);
  const toDebtor = !formData.tebligatType.startsWith("HACIZ_IHBARNAMESI_89");
  const { options, error: optionsError } = useRecipientOptions(caseId, debtorId, toDebtor);
  const kind = options?.kind ?? null;
  useEffect(() => {
    setRecipient({});
    setFormData((current) => ({
      ...current,
      channel: kind === "PUBLIC_INSTITUTION" ? "UETS" : isElectronicChannel(current.channel) ? "PTT" : current.channel,
    }));
  }, [kind, debtorId]);
  const electronic = isElectronicChannel(formData.channel);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!formData.addressText.trim()) {
      alert("Lütfen adres girin");
      return;
    }

    if (!formData.recipientName.trim()) {
      alert("Lütfen muhatap adını girin");
      return;
    }

    try {
      setSaving(true);
      await api.post("/tebligat", {
        caseId,
        caseDebtorId: debtorId,
        ...formData,
        ...(electronic && { addressType: "KEP" }),
        ...(kind && recipient),
        ...addressReason,
      });
      onSaved();
    } catch (err: any) {
      if (asksAddressReason(err)) setAddressReason((current) => current ?? {});
      alert(err.message || "Tebligat oluşturulamadı");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b">
          <h3 className="font-semibold text-lg">Yeni Tebligat Oluştur</h3>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <XCircle className="h-5 w-5" />
          </button>
        </div>

        {/* Uyarı */}
        {priorityCheck?.mustUseBilinen && (
          <div className="mx-4 mt-4 p-3 bg-amber-50 border border-amber-200 rounded-lg">
            <div className="flex items-center gap-2 text-sm text-amber-700">
              <AlertTriangle className="h-4 w-4" />
              <span>Önce bilinen adrese tebligat çıkarılmalıdır (TK m.10)</span>
            </div>
          </div>
        )}
        {!priorityCheck?.mustUseBilinen && priorityCheckUnavailable && (
          // WSMR-A4-AB-6: bu GERÇEK bir TK m.10 tespiti DEĞİL — adres
          // önceliği kontrolü okunamadı; kısıtlama yok SANILMASIN diye
          // fail-closed olarak aynı kısıtlama uygulanıyor, ama gerekçe
          // AÇIKÇA farklı belirtiliyor (yanlış "kesin" iddia YOK).
          <div className="mx-4 mt-4 p-3 bg-amber-50 border border-amber-200 rounded-lg">
            <div className="flex items-center gap-2 text-sm text-amber-700">
              <AlertTriangle className="h-4 w-4" />
              <span>Adres önceliği kontrolü yüklenemedi; güvenlik için yalnızca bilinen adrese izin veriliyor.</span>
            </div>
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* Tebligat Türü */}
          <div>
            <label className="block text-sm font-medium mb-1">Tebligat Türü *</label>
            <select
              value={formData.tebligatType}
              onChange={(e) => setFormData({ ...formData, tebligatType: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            >
              {Object.entries(TebligatTypeLabels).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>

          {!caseDebtorId && <CaseDebtorSelect caseId={caseId} tebligatType={formData.tebligatType} value={chosenDebtor} onChange={setChosenDebtor} />}

          {optionsError && <p role="alert" className="text-xs text-amber-700">{optionsError} Borçlu tereke ya da kamu kurumuysa kayıt kabul edilmez.</p>}
          {kind && options && (
            <RecipientDecisionFields
              options={options}
              channel={formData.channel}
              value={recipient}
              onChange={setRecipient}
              onHeir={(heir) => setFormData((current) => ({ ...current, recipientName: heir?.name ?? "", addressText: heir?.addressText ?? "", city: heir?.city ?? "" }))}
            />
          )}

          {/* Adres Türü */}
          {!electronic && <div>
            <label className="block text-sm font-medium mb-1">Adres Türü *</label>
            <select
              value={formData.addressType}
              onChange={(e) => setFormData({ ...formData, addressType: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              disabled={effectiveMustUseBilinen}
            >
              <option value="BILINEN">Bilinen Adres (TK m.10)</option>
              <option value="MERNIS" disabled={effectiveMustUseBilinen}>
                MERNİS Adresi (TK m.10/2)
              </option>
              <option value="TICARET_SICIL">Ticaret Sicil Adresi</option>
              <option value="KEP">KEP Adresi</option>
            </select>
            {formData.addressType === "MERNIS" && (
              <p className="text-xs text-blue-600 mt-1">
                MERNİS seçimi TK 21/2 uygulanabilirliğini belirlemez; adres kaydındaki karara bakın
              </p>
            )}
          </div>}

          {/* Muhatap Adı */}
          <div>
            <label className="block text-sm font-medium mb-1">Muhatap Adı *</label>
            <input
              type="text"
              value={formData.recipientName}
              onChange={(e) => setFormData({ ...formData, recipientName: e.target.value })}
              placeholder={kind === "PUBLIC_INSTITUTION" ? "Muhatap kurum / birim" : "Borçlu adı/ünvanı"}
              readOnly={kind === "ESTATE"}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              required
            />
          </div>

          {/* TC/VKN */}
          <div>
            <label className="block text-sm font-medium mb-1">TC Kimlik No / VKN</label>
            <input
              type="text"
              value={formData.recipientTcVkn}
              onChange={(e) => setFormData({ ...formData, recipientTcVkn: e.target.value })}
              placeholder="11 haneli TC veya 10 haneli VKN"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Adres */}
          <div>
            <label className="block text-sm font-medium mb-1">Adres *</label>
            <textarea
              value={formData.addressText}
              onChange={(e) => setFormData({ ...formData, addressText: e.target.value })}
              placeholder={electronic ? "Kurumun elektronik tebligat adresi" : "Tam adres"}
              rows={3}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
              required
            />
            {addressReason && <ForeignAddressReasonFields value={addressReason} onChange={setAddressReason} />}
          </div>

          {/* İl */}
          <div>
            <label className="block text-sm font-medium mb-1">İl</label>
            <input
              type="text"
              value={formData.city}
              onChange={(e) => setFormData({ ...formData, city: e.target.value })}
              placeholder="İl"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Kanal — C2b-manuel (K2=A): elektronik GÖNDERİM, gerçek entegrasyon + hukuki onaya kadar UI'ya BAĞLANMAZ (stub
              sahte-başarı riski). Kamu kurumunda elektronik yol yalnız KAYIT olarak seçilir (soru 26/A); hiçbir gönderim ucu çağrılmaz. */}
          <div>
            <label className="block text-sm font-medium mb-1">Tebligat Kanalı</label>
            <select
              value={formData.channel}
              onChange={(e) => setFormData({ ...formData, channel: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            >
              {kind === "PUBLIC_INSTITUTION" && <option value="UETS">Elektronik tebligat (UETS) — yalnız kayıt</option>}
              {kind === "PUBLIC_INSTITUTION" && <option value="KEP">Elektronik tebligat (KEP) — yalnız kayıt</option>}
              <option value="PTT">PTT (Fiziki Tebligat)</option>
              <option value="ILANEN">İlanen Tebligat</option>
              <option value="ELDEN">Elden Tebligat</option>
            </select>
          </div>

          {/* Notlar */}
          <div>
            <label className="block text-sm font-medium mb-1">Notlar</label>
            <textarea
              value={formData.notes}
              onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
              placeholder="Ek notlar..."
              rows={2}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
            />
          </div>

          {/* Butonlar */}
          <div className="flex gap-2 pt-2">
            <button
              type="submit"
              disabled={saving || (!!kind && !options?.canDecide)}
              className="flex-1 px-4 py-2.5 bg-indigo-500 text-white rounded-lg hover:bg-indigo-600 disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Kaydediliyor...
                </>
              ) : (
                <>
                  <Plus className="h-4 w-4" />
                  Oluştur
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 border border-gray-300 rounded-lg hover:bg-gray-50"
            >
              İptal
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}


// PTT Sonucu Modal
interface PttResultModalProps {
  tebligat: Tebligat;
  onClose: () => void;
  onSaved: () => void;
}

function PttResultModal({ tebligat, onClose, onSaved }: PttResultModalProps) {
  const [saving, setSaving] = useState(false);
  const [chosenDebtor, setChosenDebtor] = useState("");
  const [formData, setFormData] = useState({
    pttResult: "",
    pttResultDate: "",
    pttResultNote: "",
    barcodeNo: tebligat.barcodeNo || "",
    muhtarlikDate: "",
    ilanDate: "",
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!formData.pttResult) {
      alert("Lütfen PTT sonucunu seçin");
      return;
    }

    try {
      setSaving(true);
      const res = await api.post(`/tebligat/${tebligat.id}/ptt-result`, {
        caseDebtorId: chosenDebtor || undefined,
        pttResult: formData.pttResult,
        pttResultDate: formData.pttResultDate || undefined,
        pttResultNote: formData.pttResultNote,
        barcodeNo: formData.barcodeNo,
        muhtarlikDate: (showMuhtarlikFields && formData.muhtarlikDate) || undefined,
        ilanDate: (showMuhtarlikFields && formData.ilanDate) || undefined,
      });

      // Sonraki adım mesajını göster
      if (res.data?.message) {
        alert(res.data.message);
      }

      onSaved();
    } catch (err: any) {
      alert(err.message || "PTT sonucu kaydedilemedi");
    } finally {
      setSaving(false);
    }
  };

  // Muhtarlığa bırakıldı seçildiğinde ek alanları göster
  const showMuhtarlikFields = 
    formData.pttResult === "MUHTARLIGA_BIRAKILDI" || 
    formData.pttResult === "IMTINA";
  // Muhtara bırakılan evrakta tarihsiz sonuç incelemeye düşer; öteki sonuçlarda (MERNİS adresinde imtina dahil) tarih zorunludur.
  const dateRequired = !(formData.pttResult === "MUHTARLIGA_BIRAKILDI" || (formData.pttResult === "IMTINA" && tebligat.addressType === "BILINEN"));

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b">
          <div>
            <h3 className="font-semibold text-lg">PTT Sonucu Gir</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              {TebligatTypeLabels[tebligat.tebligatType]} - {tebligat.recipientName}
            </p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <XCircle className="h-5 w-5" />
          </button>
        </div>

        {/* Mevcut Adres Bilgisi */}
        <div className="mx-4 mt-4 p-3 bg-gray-50 rounded-lg">
          <p className="text-sm">
            <span className="font-medium">{AddressTypeLabels[tebligat.addressType]}:</span>{" "}
            {tebligat.addressText}
          </p>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* PTT Sonucu */}
          <div>
            <label className="block text-sm font-medium mb-1">PTT Sonucu (Şerh) *</label>
            <select
              value={formData.pttResult}
              onChange={(e) => setFormData({ ...formData, pttResult: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              required
            >
              <option value="">Seçin...</option>
              <optgroup label="Başarılı Teslim">
                <option value="TESLIM_EDILDI">Muhataba Teslim Edildi</option>
                <option value="AYNI_KONUTTA_TESLIM">Aynı Konutta Birlikte Oturana Teslim</option>
                <option value="ISYERINDE_TESLIM">İşyerinde Çalışana Teslim</option>
              </optgroup>
              <optgroup label="Muhtarlığa Bırakıldı">
                <option value="MUHTARLIGA_BIRAKILDI">Muhtarlığa Bırakıldı</option>
                <option value="IMTINA">Tebligatı Almaktan İmtina</option>
              </optgroup>
              <optgroup label="Başarısız">
                <option value="ADRESTE_BULUNAMADI">Muhatap Adreste Bulunamadı</option>
                <option value="TASINMIS">Taşınmış</option>
                <option value="ADRES_YETERSIZ">Adres Yetersiz</option>
                <option value="BINA_YIKILMIS">Bina Yıkılmış</option>
                <option value="ADRES_KAPALI">Adres Kapalı</option>
                <option value="TANIMIYOR">Adreste Tanınmıyor</option>
                <option value="VEFAT">Muhatap Vefat Etmiş</option>
                <option value="DIGER">Diğer</option>
              </optgroup>
            </select>
          </div>

          {/* Sonuç Tarihi */}
          <div>
            <label htmlFor="ptt-result-date" className="block text-sm font-medium mb-1">Sonuç Tarihi{dateRequired ? " *" : ""}</label>
            <input
              id="ptt-result-date"
              type="date"
              required={dateRequired}
              value={formData.pttResultDate}
              onChange={(e) => setFormData({ ...formData, pttResultDate: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Barkod No */}
          <div>
            <label className="block text-sm font-medium mb-1">PTT Barkod No</label>
            <input
              type="text"
              value={formData.barcodeNo}
              onChange={(e) => setFormData({ ...formData, barcodeNo: e.target.value })}
              placeholder="PTT takip numarası"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Muhtarlık Bilgileri */}
          {showMuhtarlikFields && (
            <>
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <p className="text-sm text-amber-700 font-medium mb-2">
                  TK 21 Bilgileri
                </p>
                
                {/* Sunucu TK 21/1 - 21/2 seçimini okumaz: sonuç adres türüne ve adres kaydındaki karara bağlıdır */}
                <p className="text-xs text-amber-700 mb-3">
                  TK 21/1 ya da 21/2 burada seçilmez; adres türüne ve adres kaydındaki karara bakılır.
                </p>

                {/* Muhtarlık Tarihi */}
                <div className="mb-3">
                  <label htmlFor="ptt-muhtarlik-date" className="block text-sm mb-1">Muhtarlığa Bırakılma Tarihi</label>
                  <input
                    id="ptt-muhtarlik-date"
                    type="date"
                    value={formData.muhtarlikDate}
                    onChange={(e) => setFormData({ ...formData, muhtarlikDate: e.target.value })}
                    className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-amber-500"
                  />
                </div>

                {/* İhbar Tarihi (21/2 için) */}
                {tebligat.addressType === "MERNIS" && (
                  <div>
                    <label className="block text-sm mb-1">İhbar Yapıştırma Tarihi (21/2)</label>
                    <input
                      type="date"
                      value={formData.ilanDate}
                      onChange={(e) => setFormData({ ...formData, ilanDate: e.target.value })}
                      className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-amber-500"
                    />
                    <p className="text-xs text-amber-600 mt-1">
                      İhbarın kapıya yapıştırıldığı tarihi yazın. Süre hesabını avukat kontrol etsin.
                    </p>
                  </div>
                )}
              </div>
            </>
          )}

          {/* Açıklama */}
          <div>
            <label className="block text-sm font-medium mb-1">Açıklama</label>
            <textarea
              value={formData.pttResultNote}
              onChange={(e) => setFormData({ ...formData, pttResultNote: e.target.value })}
              placeholder="PTT şerhi açıklaması..."
              rows={2}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
            />
          </div>

          {!tebligat.caseDebtorId && <CaseDebtorSelect recorded caseId={tebligat.caseId} tebligatType={tebligat.tebligatType} value={chosenDebtor} onChange={setChosenDebtor} />}

          {/* Butonlar */}
          <div className="flex gap-2 pt-2">
            <button
              type="submit"
              disabled={saving}
              className="flex-1 px-4 py-2.5 bg-indigo-500 text-white rounded-lg hover:bg-indigo-600 disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Kaydediliyor...
                </>
              ) : (
                "Kaydet"
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 border border-gray-300 rounded-lg hover:bg-gray-50"
            >
              İptal
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}


// MERNİS Tebligatı Modal — C2b-manuel: başarısız (adreste bulunamadı vb.) tebligat için MERNİS
// adresine yeni tebligat oluşturur. Saf manuel kayıt (POST /:id/create-mernis);
// elektronik gönderim/sorgu YOK.
interface MernisTebligatModalProps {
  tebligat: Tebligat;
  onClose: () => void;
  onSaved: () => void;
}

function MernisTebligatModal({ tebligat, onClose, onSaved }: MernisTebligatModalProps) {
  const [saving, setSaving] = useState(false);
  const [mernisAddress, setMernisAddress] = useState("");
  const [addressReason, setAddressReason] = useState<AddressJustification | null>(null);
  const [chosenDebtor, setChosenDebtor] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mernisAddress.trim()) {
      alert("Lütfen MERNİS adresini girin");
      return;
    }
    try {
      setSaving(true);
      await api.post(`/tebligat/${tebligat.id}/create-mernis`, { mernisAddress, caseDebtorId: chosenDebtor || undefined, ...addressReason });
      onSaved();
    } catch (err: any) {
      if (asksAddressReason(err)) setAddressReason((current) => current ?? {});
      alert(err.message || "MERNİS tebligatı oluşturulamadı");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg">
        <div className="flex items-center justify-between p-4 border-b">
          <div>
            <h3 className="font-semibold text-lg">MERNİS Tebligatı Oluştur</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              {TebligatTypeLabels[tebligat.tebligatType]} - {tebligat.recipientName}
            </p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <XCircle className="h-5 w-5" />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg text-sm text-blue-700">
            Başarısız tebligat için MERNİS adresine yeni tebligat oluşturulur. TK 21/2 uygulanabilirliği adres kaydındaki karara bağlıdır.
          </div>
          {!tebligat.caseDebtorId && <CaseDebtorSelect recorded caseId={tebligat.caseId} tebligatType={tebligat.tebligatType} value={chosenDebtor} onChange={setChosenDebtor} />}
          <div>
            <label className="block text-sm font-medium mb-1">MERNİS Adresi *</label>
            <textarea
              value={mernisAddress}
              onChange={(e) => setMernisAddress(e.target.value)}
              placeholder="MERNİS'ten alınan tam adres"
              rows={3}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
              required
            />
            {addressReason && <ForeignAddressReasonFields value={addressReason} onChange={setAddressReason} />}
          </div>
          <div className="flex gap-2 pt-2">
            <button
              type="submit"
              disabled={saving}
              className="flex-1 px-4 py-2.5 bg-indigo-500 text-white rounded-lg hover:bg-indigo-600 disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Oluşturuluyor...
                </>
              ) : (
                <>
                  <Building2 className="h-4 w-4" />
                  MERNİS Tebligatı Oluştur
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 border border-gray-300 rounded-lg hover:bg-gray-50"
            >
              İptal
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

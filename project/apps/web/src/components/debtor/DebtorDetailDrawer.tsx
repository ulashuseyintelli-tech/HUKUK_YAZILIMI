"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { DebtorLedgerBalanceCard } from "./DebtorLedgerBalanceCard";
import {
  X,
  User,
  Users,
  Building2,
  MapPin,
  Phone,
  Mail,
  FileText,
  Clock,
  Send,
  RotateCcw,
  RefreshCw,
  History,
  ChevronDown,
  ChevronUp,
  Pencil,
  Search,
  Lightbulb,
  CreditCard,
  Loader2,
} from "lucide-react";
import { Button } from "@hukuk/ui";
import { api, DebtorDetailDTO, ServiceHistoryItem, DebtorRoleLabels, UpdateServiceStatusDTO, CrossFileDebtorAlertDTO } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { RECOVERY_HIDDEN_REASON } from "@/lib/recovery-scope";
import { AlertBadge } from "./AlertBadge";
import { ServiceUpdateModal } from "./modals/ServiceUpdateModal";
import { ServiceHistoryTimeline } from "./ServiceHistoryTimeline";
import { NewDebtorModal } from "./NewDebtorModal";
import { AddressListSection } from "./AddressListSection";
import { NotificationChainPanel } from "./NotificationChainPanel";
import { AddressResearchWidget } from "../address-discovery";
import { AssetQueryPanel } from "./AssetQueryPanel";
import { IntelStatementSection } from "../case/IntelStatementSection";
import { Debtor, DebtorType } from "@/types/debtor";

type DrawerTab = 'info' | 'research' | 'assets' | 'intel';

interface DebtorDetailDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  caseId: string;
  caseDebtorId: string;
  clientId?: string;
  clientEmail?: string;
  onUpdate?: () => void;
  /** Kayıt iletisindeki tarih çelişkisi: `onUpdate` çekmeceyi yeniden kuran sayfa iletiyi burada saklar; verilmezse çekmece kendi tutar. */
  savedDateConflict?: string | null;
  onSavedDateConflict?: (text: string | null) => void;
}

export function DebtorDetailDrawer({
  isOpen,
  onClose,
  caseId,
  caseDebtorId,
  clientId,
  clientEmail,
  onUpdate,
  savedDateConflict: keptDateConflict,
  onSavedDateConflict,
}: DebtorDetailDrawerProps) {
  const [debtor, setDebtor] = useState<DebtorDetailDTO | null>(null);
  const [history, setHistory] = useState<ServiceHistoryItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isHistoryLoading, setIsHistoryLoading] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [isServiceModalOpen, setIsServiceModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [editDebtorData, setEditDebtorData] = useState<Debtor | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  /** Kaydedilen tebliğ tarihi tebligat kaydındakinden farklıysa sunucunun uyarısı. */
  const [ownDateConflict, setOwnDateConflict] = useState<string | null>(null);
  const savedDateConflict = onSavedDateConflict ? keptDateConflict : ownDateConflict;
  const setSavedDateConflict = onSavedDateConflict ?? setOwnDateConflict;
  const [quickNote, setQuickNote] = useState("");
  const [isEditingNote, setIsEditingNote] = useState(false);
  const [savingNote, setSavingNote] = useState(false); // ACT-09: kaydetme-durumu göstergesi (UI cilası)
  const [activeTab, setActiveTab] = useState<DrawerTab>('info');
  const [crossFileAlert, setCrossFileAlert] = useState<CrossFileDebtorAlertDTO | null>(null);

  // WSMR-A4-AB-14: bu bileşende önceden ne isMountedRef ne de bir jenerasyon/in-flight
  // koruması vardı — okuma hatası yalnız console.error ile yutuluyor, "debtor" null
  // kalıyor ve render "Borçlu bilgisi bulunamadı" (kesin yokluk iddiası) gösteriyordu.
  const [debtorLoadError, setDebtorLoadError] = useState<string | null>(null);
  const [debtorRetrying, setDebtorRetrying] = useState(false);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const debtorFetchTokenRef = useRef(0);
  const debtorFetchInFlightRef = useRef(false);
  const prevCaseDebtorIdRef = useRef<string | null>(null);

  // WSMR-A4-AB-18: çapraz-dosya uyarısının okunamaması eskiden "uyarı yok" ile AYNI
  // görünüyordu (bkz. fetchCrossFileAlert). Bu güvenlik-kritik bir tamamlayıcı bilgi —
  // aynı borçlunun BAŞKA bir dosyada eş zamanlı güncellendiği uyarısı sessizce
  // kaybolursa, bir avukat güncel olmayan bilgiyle işlem yapabilir.
  const [crossFileAlertLoadError, setCrossFileAlertLoadError] = useState<string | null>(null);
  const [crossFileAlertRetrying, setCrossFileAlertRetrying] = useState(false);
  const crossFileAlertFetchTokenRef = useRef(0);
  const crossFileAlertFetchInFlightRef = useRef(false);
  const crossFileAlertDebtorIdRef = useRef<string | null>(null);

  // WSMR-A4-AB-19: tebligat geçmişi okuma hatasında eskiden hiçbir state dokunulmuyordu
  // (yalnız console.error) — bu, "Henüz tebligat geçmişi yok" (ServiceHistoryTimeline'ın
  // gerçek-boş render'ı) ile AYIRT EDİLEMEZ bir hata sunuyordu. Ayrıca `history`/
  // `showHistory` caseDebtorId DEĞİŞİMİNDE hiç temizlenmiyordu — `fetchHistory`'nin
  // "zaten yüklüyse tekrar çekme" korumasıyla birleşince, ÖNCEKİ borçlunun tebligat
  // geçmişi YENİ borçlunun panelinde SESSİZCE kalabiliyordu (cross-debtor veri sızıntısı).
  const [historyLoadError, setHistoryLoadError] = useState<string | null>(null);
  const [historyRetrying, setHistoryRetrying] = useState(false);
  const historyFetchTokenRef = useRef(0);
  const historyFetchInFlightRef = useRef(false);

  const fetchDebtor = useCallback(async () => {
    if (debtorFetchInFlightRef.current) return; // çift retry/tetik -> tek aktif istek
    debtorFetchInFlightRef.current = true;
    const token = ++debtorFetchTokenRef.current;
    setIsLoading(true);
    try {
      const data = await api.getCaseDebtorDetail(caseId, caseDebtorId);
      if (!isMountedRef.current || token !== debtorFetchTokenRef.current) return; // bayat/unmount
      if (
        !data ||
        typeof data !== "object" ||
        typeof (data as any).id !== "string" ||
        !(data as any).service ||
        !(data as any).assets ||
        !Array.isArray((data as any).riskFlags)
      ) {
        throw new Error("MALFORMED_DEBTOR_DETAIL_RESPONSE");
      }
      setDebtor(data);
      setQuickNote(data.quickNote || "");
      setDebtorLoadError(null);
      fetchCrossFileAlert(data.id);
    } catch (err) {
      if (!isMountedRef.current || token !== debtorFetchTokenRef.current) return;
      console.error("Borçlu detayı yüklenemedi:", err);
      // debtor BİLEREK dokunulmaz — önceki başarıyla yüklenmiş kayıt (varsa) SİLİNMEZ;
      // yalnız bayat olduğu bantta görünür olur. Bu ARTIK "Borçlu bilgisi bulunamadı"
      // (kesin yokluk iddiası) ile ASLA KARIŞTIRILMAZ — okuma hatası ayrı, görünür bir
      // role="alert" bandıyla gösterilir.
      setDebtorLoadError(toActionErrorMessage(err, "Borçlu detayı yüklenemedi."));
    } finally {
      if (token === debtorFetchTokenRef.current) {
        debtorFetchInFlightRef.current = false;
        if (isMountedRef.current) setIsLoading(false);
      }
    }
  }, [caseId, caseDebtorId]);

  const retryDebtor = useCallback(async () => {
    setDebtorRetrying(true);
    try {
      await fetchDebtor();
    } finally {
      if (isMountedRef.current) setDebtorRetrying(false);
    }
  }, [fetchDebtor]);

  // Fetch debtor detail
  useEffect(() => {
    if (isOpen && caseDebtorId) {
      if (prevCaseDebtorIdRef.current !== caseDebtorId) {
        // Borçlu KİMLİĞİ değişti (aynı örnek farklı bir borçlu için yeniden kullanılırsa) —
        // ÖNCEKİ borçlunun verisi/hatası YENİ borçlunun bağlamında YANLIŞLIKLA görünmez.
        prevCaseDebtorIdRef.current = caseDebtorId;
        setDebtor(null);
        setDebtorLoadError(null);
        // WSMR-A4-AB-19: tebligat geçmişi de AYNI kimlik değişiminde temizlenir —
        // aksi halde `fetchHistory`'nin "zaten yüklüyse tekrar çekme" koruması,
        // ÖNCEKİ borçlunun geçmişini YENİ borçlunun panelinde sessizce bırakır.
        setHistory([]);
        setShowHistory(false);
        setHistoryLoadError(null);
      }
      // Drawer (yeniden) açıldı — ÖNCEKİ, belki hâlâ in-flight bir denemenin bayrağı
      // YENİ denemeyi ENGELLEMEMELİ; jenerasyon token'ı ESKİ denemenin GEÇ gelen
      // yanıtını zaten atlar (A4-AB-8/12'de yakalanan aynı tasarım deseni).
      debtorFetchInFlightRef.current = false;
      setOwnDateConflict(null);
      fetchDebtor();
    }
  }, [isOpen, caseDebtorId, fetchDebtor]);

  // DBND-D6A-1: pull/MVP — push bildirim değil; drawer her açıldığında güncel durumu sorgular.
  //
  // WSMR-A4-AB-18 KUSUR (fix öncesi): hata durumunda `setCrossFileAlert(null)` çağrılıyordu —
  // bu, GERÇEKTEN uyarı olmadığı durumla (`hasAlert: false`) BİREBİR AYNI değere düşüyordu.
  // Artık okuma hatası ayrı, görünür bir bantla gösterilir; "uyarı yok" ile ASLA KARIŞTIRILMAZ.
  const fetchCrossFileAlert = useCallback(async (debtorId: string) => {
    if (crossFileAlertDebtorIdRef.current !== debtorId) {
      // Borçlu KİMLİĞİ değişti (debtor.id — cross-file uyarının gerçek anahtarı) —
      // ÖNCEKİ borçlunun uyarı/hata durumu YENİ borçlunun bağlamında YANLIŞLIKLA görünmez.
      crossFileAlertDebtorIdRef.current = debtorId;
      setCrossFileAlert(null);
      setCrossFileAlertLoadError(null);
    }
    if (crossFileAlertFetchInFlightRef.current) return; // çift-tetik -> tek aktif istek
    crossFileAlertFetchInFlightRef.current = true;
    const token = ++crossFileAlertFetchTokenRef.current;
    try {
      const alert = await api.getCrossFileDebtorAlerts(debtorId, caseId);
      if (!isMountedRef.current || token !== crossFileAlertFetchTokenRef.current) return; // bayat/unmount
      if (!alert || typeof alert !== "object" || typeof alert.hasAlert !== "boolean") {
        throw new Error("MALFORMED_CROSS_FILE_ALERT_RESPONSE");
      }
      setCrossFileAlert(alert.hasAlert ? alert : null);
      setCrossFileAlertLoadError(null);
    } catch (err) {
      if (!isMountedRef.current || token !== crossFileAlertFetchTokenRef.current) return;
      console.error("Cross-file borçlu uyarısı yüklenemedi:", err);
      // crossFileAlert BİLEREK dokunulmaz — önceki bilinen durum (varsa) SİLİNMEZ; yalnız
      // bayat olduğu bantta görünür olur. Retry YALNIZ bu okumayı tekrar dener.
      setCrossFileAlertLoadError(toActionErrorMessage(err, "Çapraz dosya uyarısı yüklenemedi."));
    } finally {
      if (token === crossFileAlertFetchTokenRef.current) {
        crossFileAlertFetchInFlightRef.current = false;
      }
    }
  }, [caseId]);

  const retryCrossFileAlert = useCallback(async () => {
    if (!debtor?.id) return;
    setCrossFileAlertRetrying(true);
    crossFileAlertFetchInFlightRef.current = false; // manuel retry -> in-flight bayrağını sıfırla
    try {
      await fetchCrossFileAlert(debtor.id);
    } finally {
      if (isMountedRef.current) setCrossFileAlertRetrying(false);
    }
  }, [debtor?.id, fetchCrossFileAlert]);

  const fetchHistory = useCallback(async () => {
    if (historyFetchInFlightRef.current) return; // çift-tetik -> tek aktif istek
    historyFetchInFlightRef.current = true;
    const token = ++historyFetchTokenRef.current;
    setIsHistoryLoading(true);
    try {
      const data = await api.getServiceHistory(caseId, caseDebtorId);
      if (!isMountedRef.current || token !== historyFetchTokenRef.current) return; // bayat/unmount
      if (!Array.isArray(data)) {
        throw new Error("MALFORMED_SERVICE_HISTORY_RESPONSE");
      }
      setHistory(data);
      setHistoryLoadError(null);
    } catch (err) {
      if (!isMountedRef.current || token !== historyFetchTokenRef.current) return;
      console.error("Tebligat geçmişi yüklenemedi:", err);
      // history BİLEREK dokunulmaz — önceki başarıyla yüklenmiş kayıtlar (varsa)
      // SİLİNMEZ; yalnız bayat olduğu bantta görünür olur. "Henüz tebligat geçmişi
      // yok" ile ASLA KARIŞTIRILMAZ.
      setHistoryLoadError(toActionErrorMessage(err, "Tebligat geçmişi yüklenemedi."));
    } finally {
      if (token === historyFetchTokenRef.current) {
        historyFetchInFlightRef.current = false;
        if (isMountedRef.current) setIsHistoryLoading(false);
      }
    }
  }, [caseId, caseDebtorId]);

  const retryHistory = useCallback(async () => {
    setHistoryRetrying(true);
    historyFetchInFlightRef.current = false; // manuel retry -> in-flight bayrağını sıfırla
    try {
      await fetchHistory();
    } finally {
      if (isMountedRef.current) setHistoryRetrying(false);
    }
  }, [fetchHistory]);

  const handleToggleHistory = () => {
    // Yalnız hiç yüklenmemişse (gerçek boş VEYA henüz hiç denenmemiş) fetch tetiklenir;
    // zaten başarıyla yüklenmiş kayıtlar açıp-kapamada tekrar tekrar ÇEKİLMEZ (mevcut
    // davranış korunur — "zaten yüklü" kontrolü artık burada, fetchHistory'nin kendisi
    // A4-AB-14/18 ile aynı sözleşmeye uyar: her çağrıldığında GERÇEKTEN çeker).
    if (!showHistory && history.length === 0) {
      fetchHistory();
    }
    setShowHistory(!showHistory);
  };

  const handleServiceUpdate = async (data: UpdateServiceStatusDTO) => {
    if (debtor?.lifecycleStatus === "PASSIVE") return;
    setIsUpdating(true);
    try {
      setSavedDateConflict(null);
      const saved = await api.updateServiceStatus(caseId, caseDebtorId, data);
      setSavedDateConflict(saved?.serviceDateConflict?.text ?? null);
      await fetchDebtor();
      setHistory([]); // Reset history to refetch
      setHistoryLoadError(null); // taze reset — önceki bir hatanın etiketi burada anlamsız kalır
      onUpdate?.();
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRetry = async () => {
    if (debtor?.lifecycleStatus === "PASSIVE") return;
    setIsUpdating(true);
    try {
      await api.startNewServiceAttempt(caseId, caseDebtorId);
      setSavedDateConflict(null); // önceki kaydın iletisi yeni denemede geçerli değil
      await fetchDebtor();
      setHistory([]);
      setHistoryLoadError(null); // taze reset — önceki bir hatanın etiketi burada anlamsız kalır
      onUpdate?.();
    } catch (err: any) {
      alert(err.message || "Yeni tebligat başlatılamadı");
    } finally {
      setIsUpdating(false);
    }
  };

  const handleSaveNote = async () => {
    if (debtor?.lifecycleStatus === "PASSIVE") return;
    setSavingNote(true);
    try {
      await api.updateDebtorQuickNote(caseId, caseDebtorId, quickNote);
      setIsEditingNote(false);
      onUpdate?.();
    } catch (err: any) {
      alert(err.message || "Not kaydedilemedi");
    } finally {
      setSavingNote(false);
    }
  };

  // Borçlu düzenleme modal'ını aç
  const handleOpenEditModal = async () => {
    if (!debtor || debtor.lifecycleStatus === "PASSIVE") return;
    try {
      // Tam borçlu verisini çek
      const fullDebtor = await api.getDebtor(debtor.id);
      setEditDebtorData(fullDebtor);
      setIsEditModalOpen(true);
    } catch (err: any) {
      alert(err.message || "Borçlu bilgisi yüklenemedi");
    }
  };

  // Borçlu düzenleme sonrası
  const handleDebtorSaved = async () => {
    setIsEditModalOpen(false);
    setEditDebtorData(null);
    await fetchDebtor();
    onUpdate?.();
  };

  // Escape ile kapanır; üstte başka kalıcı pencere (ör. borçlu düzenleme) varsa ona bırakır (owner 18.11.2026, U-9).
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isEditModalOpen) return;
      if (document.querySelectorAll('[aria-modal="true"]').length > 1) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, isEditModalOpen, onClose]);

  if (!isOpen) return null;

  const isPassive = debtor?.lifecycleStatus === "PASSIVE";
  const canRetry = debtor && !isPassive && ["RETURNED", "FAILED"].includes(debtor.service.status);

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/30 z-40"
        onClick={onClose}
      />

      {/* Drawer */}
      {/* Genişlik: masaüstünde kalem bazlı borç kartı ve açıklamalar dar sütuna sıkışmasın (owner 18.11.2026, U-9). */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Borçlu Detayı"
        className="fixed right-0 top-0 h-full w-full max-w-md lg:max-w-xl bg-white shadow-xl z-50 flex flex-col"
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold">Borçlu Detayı</h2>
              {isPassive && (
                <span className="px-2 py-0.5 text-xs font-medium rounded bg-gray-200 text-gray-700">
                  Pasif
                </span>
              )}
            </div>
            {isPassive && (
              <p className="text-xs text-gray-500 mt-0.5">Salt okunur - yeni operasyonlar kapali.</p>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={retryDebtor}
              disabled={debtorRetrying || isLoading}
              className="p-1 hover:bg-gray-100 rounded disabled:opacity-50 disabled:cursor-not-allowed"
              title="Borçlu bilgisini yenile"
            >
              <RefreshCw className={`w-4 h-4 ${debtorRetrying ? "animate-spin" : ""}`} />
            </button>
            <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* WSMR-A4-AB-18: çapraz-dosya uyarısı okunamadı — "uyarı yok" ile ASLA
            KARIŞTIRILMAZ. Aşağıdaki amber bant varsa (stale veri) BİRLİKTE gösterilir. */}
        {crossFileAlertLoadError && (
          <div role="alert" className="flex items-start justify-between gap-2 px-4 py-2 bg-red-50 border-b border-red-200 text-red-800 text-xs">
            <span>
              {crossFileAlertLoadError}
              {crossFileAlert ? " Aşağıdaki çapraz-dosya uyarısı bayat olabilir." : ""}
            </span>
            <button
              type="button"
              onClick={retryCrossFileAlert}
              disabled={crossFileAlertRetrying}
              className="shrink-0 underline hover:no-underline disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {crossFileAlertRetrying ? "Deneniyor…" : "Tekrar dene"}
            </button>
          </div>
        )}

        {/* DBND-D6A-1: paylaşılan Debtor.id cross-file uyarısı (pull/MVP, push bildirim değil) */}
        {crossFileAlert && (
          <div className="flex items-start gap-2 px-4 py-2.5 bg-amber-50 border-b border-amber-200 text-amber-800">
            <Users className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <p className="text-xs leading-snug">
              Bu borçlu başka aktif dosya(lar)da da takip ediliyor ve yakın zamanda güncellendi
              {crossFileAlert.otherActiveCases.length > 0 && (
                <>
                  {" "}(
                  {crossFileAlert.otherActiveCases
                    .map((c) => c.fileNumber || c.caseId)
                    .join(", ")}
                  )
                </>
              )}
              . Güncel bilgiyi teyit etmeden işlem yapmayın.
            </p>
          </div>
        )}

        {/* Tab Navigation */}
        <div className="flex border-b border-gray-200 px-4">
          <button
            onClick={() => setActiveTab('info')}
            className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium transition-colors ${
              activeTab === 'info'
                ? 'text-blue-600 border-b-2 border-blue-600 -mb-px'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <User className="w-4 h-4" />
            Bilgiler
          </button>
          <button
            onClick={() => setActiveTab('research')}
            className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium transition-colors ${
              activeTab === 'research'
                ? 'text-blue-600 border-b-2 border-blue-600 -mb-px'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <Search className="w-4 h-4" />
            Adres Araştırma
          </button>
          <button
            onClick={() => setActiveTab('assets')}
            className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium transition-colors ${
              activeTab === 'assets'
                ? 'text-blue-600 border-b-2 border-blue-600 -mb-px'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <FileText className="w-4 h-4" />
            Malvarlığı
          </button>
          <button
            onClick={() => setActiveTab('intel')}
            className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium transition-colors ${
              activeTab === 'intel'
                ? 'text-blue-600 border-b-2 border-blue-600 -mb-px'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <Lightbulb className="w-4 h-4" />
            İstihbarat
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto">
          {debtorLoadError && !debtor ? (
            // WSMR-A4-AB-14: okuma hatası (ilk yükleme veya henüz hiç başarılı olmamış
            // yeniden deneme) — "Borçlu bilgisi bulunamadı" (kesin yokluk) İLE ASLA
            // KARIŞTIRILMAZ; ayrı, görünür bir hata + retry sunulur.
            <div role="alert" className="p-4">
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-3 text-sm text-red-800">
                <p>{debtorLoadError}</p>
                <button
                  type="button"
                  onClick={retryDebtor}
                  disabled={debtorRetrying}
                  className="mt-2 rounded bg-red-100 px-3 py-1.5 text-red-800 hover:bg-red-200 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {debtorRetrying ? "Deneniyor…" : "Tekrar dene"}
                </button>
              </div>
            </div>
          ) : isLoading ? (
            <div className="p-8 text-center text-gray-500">
              <Clock className="w-6 h-6 animate-spin mx-auto mb-2" />
              Yükleniyor...
            </div>
          ) : debtor ? (
            <>
              {debtorLoadError && (
                // Önceki başarılı okuma sonrası bir SONRAKI okuma (retry/yenile/child
                // onUpdate) başarısız oldu — debtor verisi SİLİNMEDİ, yalnız bayat
                // olabileceği görünür bir bantla belirtiliyor (YALNIZ fetchDebtor'ı
                // tekrar dener, başka bir mutation TETİKLEMEZ).
                <div role="alert" className="mx-2.5 mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex items-center justify-between gap-3">
                  <span>{debtorLoadError} Gösterilen bilgiler bayat olabilir.</span>
                  <button
                    type="button"
                    onClick={retryDebtor}
                    disabled={debtorRetrying}
                    className="shrink-0 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {debtorRetrying ? "Deneniyor…" : "Tekrar dene"}
                  </button>
                </div>
              )}
              {savedDateConflict && (
                <p role="alert" className="mx-2.5 mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">Tebligat bilgileri kaydedildi. {savedDateConflict}</p>
              )}
              {/* Info Tab Content */}
              {activeTab === 'info' && (
                <div className="p-2.5 space-y-2">
              {/* Identity Section */}
              <div className="space-y-1">
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-3">
                    {debtor.personType === "LEGAL" ? (
                      <div className="w-10 h-10 bg-blue-100 rounded-full flex items-center justify-center">
                        <Building2 className="w-5 h-5 text-blue-600" />
                      </div>
                    ) : (
                      <div className="w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center">
                        <User className="w-5 h-5 text-gray-600" />
                      </div>
                    )}
                    <div>
                      <div className="font-semibold text-lg">{debtor.displayName}</div>
                      <div className="text-sm text-gray-500">
                        {DebtorRoleLabels[debtor.role]}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleOpenEditModal}
                      disabled={isPassive}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-blue-50"
                      title={isPassive ? "Pasif kayit salt okunur" : "Borçluyu Düzenle"}
                    >
                      <Pencil className="w-4 h-4" />
                      Düzenle
                    </button>
                    <AlertBadge alertCount={debtor.alertCount} alertLevel={debtor.alertLevel} issues={debtor.issues} />
                  </div>
                </div>

                {debtor.tk21_2Review && (
                  <p role="status" className="p-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg">{debtor.tk21_2Review.text}</p>
                )}

                {/* Contact Info - Full details */}
                <div className="bg-slate-50 rounded-lg p-1.5 space-y-0.5">
                  {/* Identity */}
                  {debtor.identityNo && (
                    <div className="flex items-center gap-2">
                      <FileText className="w-4 h-4 text-slate-400 flex-shrink-0" />
                      <span className="text-sm font-medium text-slate-700">
                        {debtor.personType === "LEGAL" ? "VKN:" : "TCKN:"} {debtor.identityNo}
                      </span>
                    </div>
                  )}
                  {/* Phone */}
                  {debtor.phone && (
                    <div className="flex items-center gap-2">
                      <Phone className="w-4 h-4 text-slate-400 flex-shrink-0" />
                      <a href={`tel:${debtor.phone}`} className="text-sm font-medium text-blue-600 hover:underline">
                        {debtor.phone}
                      </a>
                    </div>
                  )}
                  {/* Email */}
                  {debtor.email && (
                    <div className="flex items-center gap-2">
                      <Mail className="w-4 h-4 text-slate-400 flex-shrink-0" />
                      <a href={`mailto:${debtor.email}`} className="text-sm font-medium text-blue-600 hover:underline">
                        {debtor.email}
                      </a>
                    </div>
                  )}
                  {/* Full Address - Legacy (tek adres) */}
                  {debtor.address && !debtor.addresses?.length && (
                    <div className="flex items-start gap-2">
                      <MapPin className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
                      <span className="text-sm text-slate-700">{debtor.address}</span>
                    </div>
                  )}
                </div>

                {/* Address List Section (Tebligat Kanunu'na uygun) */}
                <div className="mt-1">
                  <AddressListSection
                    debtorId={debtor.id}
                    caseDebtorId={caseDebtorId}
                    addresses={debtor.addresses || []}
                    selectedAddressId={debtor.selectedAddressId}
                    selectionWarning={debtor.selectedAddressWarning}
                    selectionJustification={debtor.selectedAddressJustification}
                    debtorType={debtor.personType === "LEGAL" ? "LEGAL" : "NATURAL"}
                    identityNo={debtor.identityNo}
                    readOnly={isPassive}
                    onUpdate={fetchDebtor}
                    sourceCaseId={caseId}
                  />
                </div>

                {/* Notification Chain Panel (Phase 4) */}
                <div className="mt-1">
                  <NotificationChainPanel
                    debtorId={debtor.id}
                    readOnly={isPassive}
                    onAddressSelect={async (addressId, justification) => {
                      if (isPassive) return;
                      try {
                        await api.setActiveAddress(caseDebtorId, addressId, justification);
                        fetchDebtor();
                      } catch (err: any) {
                        alert(err.message || "Adres seçilemedi");
                      }
                    }}
                  />
                </div>
              </div>

              <DebtorFinancialSummaryCard summary={debtor.financialSummary} hidden={debtor.recoveryHidden} />
              <DebtorLedgerBalanceCard caseId={caseId} caseDebtorId={caseDebtorId} onAllocationCompleted={onUpdate} />

              {/* Service Status Section */}
              <div className="bg-gray-50 rounded-lg p-2 space-y-1">
                <h3 className="font-medium text-[11px]">Tebligat Durumu</h3>

                {/* TEBLİĞ TARİHİ + KESİNLEŞME GERİ SAYIMI */}
                {debtor.service.deliveredAt && (
                  <div className="p-1.5 bg-amber-50 border border-amber-200 rounded">
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-[9px] text-amber-700 font-medium uppercase tracking-wide">Tebliğ Tarihi</div>
                        <div className="text-sm font-bold text-amber-800">
                          {new Date(debtor.service.deliveredAt).toLocaleDateString("tr-TR", {
                            day: "2-digit",
                            month: "long",
                            year: "numeric"
                          })}
                        </div>
                      </div>
                      {/* MPB-028(a) PR-4 (owner kararı, 2026-07-14): finalizationDate bir LEGACY
                          COMPATIBILITY alanıdır, GERÇEK kesinleşme olgusu değildir. Flag
                          açıkken (finalizationEligibilitySource !== LEGACY) bu "Kesinleşti"
                          göstergesi ARTIK HİÇ render edilmez — yalnız flag kapalı/backward-
                          compat durumunda (mevcut davranış birebir korunur). */}
                      {(!debtor.finalizationEligibilitySource ||
                        debtor.finalizationEligibilitySource === "LEGACY") && (
                        <FinalizationCountdown deliveredAt={debtor.service.deliveredAt} />
                      )}
                    </div>
                    {/* Flag açıkken ayrı ve açıkça etiketlenmiş, nötr bir "kesinleştirme talebi
                        uygunluğu" (read-only projection) göstergesi gösterilir; GERÇEK
                        finalizationDate ile ASLA karıştırılmaz, "Kesinleşti" ifadesi
                        KULLANILMAZ. */}
                    {debtor.finalizationEligibilitySource &&
                      debtor.finalizationEligibilitySource !== "LEGACY" && (
                        <div className="flex items-center justify-between mt-1.5 pt-1.5 border-t border-amber-200">
                          <div className="text-[9px] text-slate-500 font-medium uppercase tracking-wide">
                            Kesinleştirme Talebi Uygunluğu
                          </div>
                          <FinalizationRequestEligibilityIndicator
                            finalizationRequestEligibleDate={debtor.finalizationRequestEligibleDate}
                            finalizationEligibilitySource={debtor.finalizationEligibilitySource}
                          />
                        </div>
                      )}
                  </div>
                )}

                {debtor.serviceDateConflict && (
                  <p role="status" className="p-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded">{debtor.serviceDateConflict.text}</p>
                )}

                {/* Gönderim Tarihi */}
                {debtor.service.sentAt && !debtor.service.deliveredAt && (
                  <div className="p-1.5 bg-blue-50 border border-blue-200 rounded">
                    <div className="text-[10px] text-blue-600">Gönderim Tarihi</div>
                    <div className="text-xs font-medium text-blue-800">
                      {new Date(debtor.service.sentAt).toLocaleDateString("tr-TR")}
                    </div>
                  </div>
                )}

                {/* İade Tarihi */}
                {debtor.service.returnedAt && (
                  <div className="p-1.5 bg-red-50 border border-red-200 rounded">
                    <div className="text-[10px] text-red-600">İade Tarihi</div>
                    <div className="text-xs font-medium text-red-800">
                      {new Date(debtor.service.returnedAt).toLocaleDateString("tr-TR")}
                    </div>
                  </div>
                )}

                {/* Service Details */}
                {debtor.service.trackingNo && (
                  <div className="text-sm">
                    <span className="text-gray-500">Takip No:</span>{" "}
                    <span className="font-mono">{debtor.service.trackingNo}</span>
                  </div>
                )}

                {/* Actions */}
                <div className="flex gap-1.5 pt-1">
                  <Button
                    size="sm"
                    onClick={() => setIsServiceModalOpen(true)}
                    disabled={isUpdating || isPassive}
                  >
                    <Send className="w-4 h-4 mr-1" />
                    Güncelle
                  </Button>
                  {canRetry && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handleRetry}
                      disabled={isUpdating || isPassive}
                    >
                      <RotateCcw className="w-4 h-4 mr-1" />
                      Yeni Deneme
                    </Button>
                  )}
                </div>

                {/* History Toggle */}
                <div className="flex items-center gap-1 pt-1">
                  <button
                    onClick={handleToggleHistory}
                    className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700"
                  >
                    <History className="w-4 h-4" />
                    Tebligat Geçmişi
                    {showHistory ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  </button>
                  {showHistory && (
                    // WSMR-A4-AB-19: manuel yenile — başarı sonrası kayıtlar zaten yüklüyken
                    // (fetchHistory "zaten yüklü" durumunda toggle ile tekrar çekmez) tek
                    // meşru yeniden-deneme yolu; olmadan "başarı sonrası tekrar başarısızlık,
                    // önceki veri korunur" senaryosu test EDİLEMEZDİ (A4-AB-13/14/18 ile aynı
                    // konvansiyon).
                    <button
                      type="button"
                      onClick={retryHistory}
                      disabled={historyRetrying || isHistoryLoading}
                      className="p-0.5 hover:bg-gray-100 rounded disabled:opacity-50 disabled:cursor-not-allowed"
                      title="Tebligat geçmişini yenile"
                    >
                      <RefreshCw className={`w-3 h-3 text-gray-500 ${historyRetrying ? "animate-spin" : ""}`} />
                    </button>
                  )}
                </div>

                {showHistory && (
                  <div className="pt-1 border-t">
                    {historyLoadError && (
                      // WSMR-A4-AB-19: okuma hatası "Henüz tebligat geçmişi yok" (gerçek
                      // boşluk) İLE ASLA KARIŞTIRILMAZ. Önceki başarıyla yüklenmiş kayıtlar
                      // (varsa) aşağıda GÖRÜNMEYE devam eder — yalnız bayat olabileceği belirtilir.
                      <div role="alert" className="mb-2 flex items-start justify-between gap-2 rounded border border-red-200 bg-red-50 px-2 py-1.5 text-[10px] text-red-700">
                        <span>
                          {historyLoadError}
                          {history.length > 0 ? " Gösterilen geçmiş bayat olabilir." : ""}
                        </span>
                        <button
                          type="button"
                          onClick={retryHistory}
                          disabled={historyRetrying}
                          className="shrink-0 underline hover:no-underline disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {historyRetrying ? "Deneniyor…" : "Tekrar dene"}
                        </button>
                      </div>
                    )}
                    {historyLoadError && history.length === 0 && !isHistoryLoading ? null : (
                      <ServiceHistoryTimeline history={history} isLoading={isHistoryLoading} />
                    )}
                  </div>
                )}
              </div>

              {/* Haciz Potansiyeli - MESAT/AT Skoru */}
              <div>
                <h3 className="font-medium text-[11px] flex items-center gap-1 mb-0.5">
                  <span>💰</span> Haciz Potansiyeli
                </h3>
                <SeizureScoreBadge assets={debtor.assets} />
                <div className="flex flex-wrap gap-0.5 mt-0.5">
                  <AssetBadge label="Araç" status={debtor.assets.vehicle} icon="🚗" />
                  <AssetBadge label="Tapu" status={debtor.assets.realEstate} icon="🏠" />
                  <AssetBadge label="Banka" status={debtor.assets.bank} icon="🏦" />
                  <AssetBadge label="SGK/Maaş" status={debtor.assets.sgkWage} icon="💼" />
                </div>
                {debtor.assets.lastQueryAt && (
                  <div className="text-xs text-gray-500">
                    Son sorgu: {new Date(debtor.assets.lastQueryAt).toLocaleDateString("tr-TR")}
                  </div>
                )}
              </div>

              {/* Quick Note Section */}
              <div>
                <h3 className="font-medium text-[11px] mb-0.5">Hızlı Not</h3>
                {isEditingNote && !isPassive ? (
                  <div className="space-y-1">
                    <textarea
                      value={quickNote}
                      onChange={(e) => setQuickNote(e.target.value)}
                      maxLength={240}
                      rows={2}
                      className="w-full px-2 py-1.5 border rounded text-xs resize-none focus:ring-2 focus:ring-blue-500"
                      placeholder="Borçlu hakkında kısa not..."
                    />
                    <div className="flex justify-between items-center">
                      <span className="text-xs text-gray-400">{quickNote.length}/240</span>
                      <div className="flex gap-2">
                        <Button size="sm" variant="outline" disabled={savingNote} onClick={() => {
                          setQuickNote(debtor.quickNote || "");
                          setIsEditingNote(false);
                        }}>
                          İptal
                        </Button>
                        <Button size="sm" onClick={handleSaveNote} disabled={savingNote}>
                          {savingNote ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Kaydet"}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div
                    onClick={() => {
                      if (!isPassive) setIsEditingNote(true);
                    }}
                    className={`p-2 rounded text-xs transition-colors min-h-[40px] ${
                      isPassive
                        ? "bg-gray-50 text-gray-600 cursor-default"
                        : "bg-yellow-50 cursor-pointer hover:bg-yellow-100"
                    }`}
                  >
                    {debtor.quickNote || (
                      <span className="text-gray-400 italic">Not eklemek için tıklayın...</span>
                    )}
                  </div>
                )}
              </div>

              {/* Risk Flags */}
              {debtor.riskFlags.length > 0 && (
                <div>
                  <h3 className="font-medium text-[11px] text-red-600 mb-0.5">Risk Uyarıları</h3>
                  <div className="flex flex-wrap gap-0.5">
                    {debtor.riskFlags.map((flag) => (
                      <span
                        key={flag}
                        className="px-2 py-1 bg-red-100 text-red-700 text-xs rounded-full"
                      >
                        {flag === "BANKRUPTCY" && "İflas Riski"}
                        {flag === "ADDRESS_SUSPECT" && "Adres Şüpheli"}
                        {flag === "CONCORDAT" && "Konkordato"}
                        {flag === "DECEASED" && "Vefat"}
                        {flag === "COMPANY_CLOSED" && "Şirket Kapandı"}
                      </span>
                    ))}
                  </div>
                </div>
              )}
                </div>
              )}

              {/* Research Tab Content */}
              {activeTab === 'research' && (
                <div className="p-2.5">
                  <AddressResearchWidget
                    caseId={caseId}
                    caseDebtorId={caseDebtorId}
                    debtorId={debtor.id}
                    debtorName={debtor.displayName}
                    debtorType={debtor.personType === "LEGAL" ? "COMPANY" : "INDIVIDUAL"}
                    clientId={clientId}
                    clientEmail={clientEmail}
                    readOnly={isPassive}
                    onAddressAdded={fetchDebtor}
                  />
                </div>
              )}

              {/* Assets Tab Content */}
              {activeTab === 'assets' && (
                <div className="p-2.5">
                  <AssetQueryPanel
                    caseDebtorId={caseDebtorId}
                    readOnly={isPassive}
                    onRefresh={fetchDebtor}
                  />
                </div>
              )}

              {/* Intel Tab Content */}
              {activeTab === 'intel' && (
                <div className="p-2.5">
                  {/* CLIENT-INTEL-4.7D-2B: Drawer HER ZAMAN bir case içinden açılır (caseId zorunlu
                      prop, iki çağıran da her zaman gerçek değer geçer) → create hedefi hiçbir zaman
                      belirsiz değil, createCaseId her zaman güvenle geçirilebilir. */}
                  <IntelStatementSection debtorId={debtor.id} createCaseId={caseId} createDebtorId={debtor.id} />
                </div>
              )}
            </>
          ) : (
            <div className="p-8 text-center text-gray-500">
              Borçlu bilgisi bulunamadı
            </div>
          )}
        </div>
      </div>

      {/* Service Update Modal */}
      {debtor && (
        <ServiceUpdateModal
          isOpen={isServiceModalOpen && !isPassive}
          onClose={() => setIsServiceModalOpen(false)}
          debtor={debtor}
          onSubmit={handleServiceUpdate}
          isLoading={isUpdating}
        />
      )}

      {/* Edit Debtor Modal */}
      {isEditModalOpen && editDebtorData && (
        <NewDebtorModal
          initialType={editDebtorData.type as DebtorType}
          editDebtor={editDebtorData}
          sourceCaseId={caseId}
          onSave={handleDebtorSaved}
          onClose={() => {
            setIsEditModalOpen(false);
            setEditDebtorData(null);
          }}
        />
      )}
    </>
  );
}

function DebtorFinancialSummaryCard({
  summary,
  hidden,
}: {
  summary?: DebtorDetailDTO["financialSummary"];
  hidden?: boolean;
}) {
  const currencyBreakdown = summary?.currencyBreakdown ?? [];
  const hasCollections = Boolean(summary && summary.collectionCount > 0);

  return (
    <section aria-label="Borclu finans ozeti" className="bg-blue-50 border border-blue-100 rounded-lg p-2 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium text-[11px] flex items-center gap-1 text-blue-900">
          <CreditCard className="w-3.5 h-3.5" /> Tahsilat Ozeti
        </h3>
        {!hidden && <span className="text-[10px] text-blue-700">{summary?.collectionCount ?? 0} kayit</span>}
      </div>

      {hidden ? (
        <p className="text-xs text-blue-700">{RECOVERY_HIDDEN_REASON}</p>
      ) : !hasCollections ? (
        <p className="text-xs text-blue-700">Bu borcluya bagli tahsilat kaydi yok.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-1.5">
            <FinancialMetric label="Onayli tahsilat" value={formatFinancialAmount(summary?.totalConfirmedCollected)} />
            <FinancialMetric label="Bekleyen" value={formatFinancialAmount(summary?.totalPendingAmount)} />
            <FinancialMetric label="Iptal" value={formatFinancialAmount(summary?.totalCancelledAmount)} />
            <FinancialMetric label="Iade" value={formatFinancialAmount(summary?.totalRefundedAmount)} />
          </div>
          {Number(summary?.totalAllocationHeldAmount ?? 0) > 0 && (
            <div
              data-testid="debtor-financial-allocation-held"
              className="flex items-center justify-between rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-900"
            >
              <span>Mahsubu bekleyen (borctan dusulmedi)</span>
              <span className="font-medium">{formatFinancialAmount(summary?.totalAllocationHeldAmount)}</span>
            </div>
          )}
          <div className="flex items-center justify-between text-[11px] text-blue-800">
            <span>Son tahsilat</span>
            <span className="font-medium">{formatFinancialDate(summary?.lastCollectionDate)}</span>
          </div>
          {currencyBreakdown.length > 0 && (
            <div className="space-y-1 border-t border-blue-100 pt-1.5">
              {currencyBreakdown.map((bucket) => (
                <div key={bucket.currency} className="text-[11px] text-blue-900">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">{bucket.currency}</span>
                    <span>{bucket.collectionCount} kayit</span>
                  </div>
                  <div className="text-blue-700">
                    Onayli {formatFinancialAmount(bucket.confirmedCollected, bucket.currency)} / Bekleyen {formatFinancialAmount(bucket.pendingAmount, bucket.currency)} / Iptal {formatFinancialAmount(bucket.cancelledAmount, bucket.currency)} / Iade {formatFinancialAmount(bucket.refundedAmount, bucket.currency)}
                    {Number(bucket.allocationHeldAmount ?? 0) > 0
                      ? ` / Mahsubu bekleyen ${formatFinancialAmount(bucket.allocationHeldAmount, bucket.currency)}`
                      : ""}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function FinancialMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-white/70 rounded border border-blue-100 px-2 py-1">
      <div className="text-[10px] text-blue-700">{label}</div>
      <div className="text-xs font-semibold text-blue-950">{value}</div>
    </div>
  );
}

function formatFinancialAmount(value: unknown, currency = "TRY"): string {
  const amount = Number(value ?? 0);
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  return `${safeAmount.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || "TRY"}`;
}

function formatFinancialDate(value?: string): string {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleDateString("tr-TR", { day: "2-digit", month: "2-digit", year: "numeric" });
}
// Asset Badge Component
function AssetBadge({
  label,
  status,
  icon,
}: {
  label: string;
  status: "YES" | "NO" | "UNKNOWN" | "PENDING" | "ERROR";
  icon: string;
}) {
  const colors = {
    YES: "bg-green-100 text-green-700",
    NO: "bg-red-100 text-red-700",
    UNKNOWN: "bg-gray-100 text-gray-500",
    PENDING: "bg-yellow-100 text-yellow-700",
    ERROR: "bg-red-100 text-red-700",
  };

  return (
    <span className={`px-2 py-1 rounded text-xs ${colors[status]}`}>
      {icon} {label}: {status === "YES" ? "Var" : status === "NO" ? "Yok" : status === "PENDING" ? "Sorgulanıyor" : "?"}
    </span>
  );
}

// Kesinleşme Geri Sayımı (LEGACY) — deliveredAt'ten +7 gün, GERÇEK kesinleşme olgusu
// (owner kararı, 2026-07-14): bu hesap flag'den bağımsızdır, HİÇ DEĞİŞMEZ.
function FinalizationCountdown({ deliveredAt }: { deliveredAt: string }) {
  const delivered = new Date(deliveredAt);
  const finalization = new Date(delivered);
  finalization.setDate(finalization.getDate() + 7); // İlamsız icra için 7 gün

  const now = new Date();
  const diffMs = finalization.getTime() - now.getTime();
  const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays <= 0) {
    return (
      <div className="text-right">
        <div className="px-3 py-1.5 bg-emerald-500 text-white rounded-lg text-sm font-bold">
          ✓ Kesinleşti
        </div>
        <div className="text-xs text-emerald-600 mt-1">
          {finalization.toLocaleDateString("tr-TR")}
        </div>
      </div>
    );
  }

  const urgencyColor = diffDays <= 2 ? "bg-red-500" : diffDays <= 5 ? "bg-amber-500" : "bg-blue-500";

  return (
    <div className="text-right">
      <div className={`px-3 py-1.5 ${urgencyColor} text-white rounded-lg text-sm font-bold`}>
        {diffDays} gün kaldı
      </div>
      <div className="text-xs text-slate-500 mt-1">
        Kesinleşme: {finalization.toLocaleDateString("tr-TR")}
      </div>
    </div>
  );
}

/**
 * MPB-028(a) PR-4 (owner revizyonu, 2026-07-14 — "PR-4 dar düzeltme") — Kesinleştirme Talebi
 * Uygunluk Göstergesi. `finalizationRequestEligibleDate`, GERÇEK bir kesinleşme OLGUSU
 * DEĞİLDİR — yalnız kanonik hukuki süre motorunun ürettiği bir SÜRE HESABIDIR; itiraz/
 * durdurucu-etki fact'i henüz kanonik olarak modellenmediği için bu gösterge ASLA
 * "Kesinleşti"/"Kesinleşme tarihi" YAZMAZ, yalnız nötr "kesinleştirme talebi için uygun
 * tarih" bağlamında bir tarih/gün sayısı gösterir. UNRESOLVED'da tahmini bir tarih ASLA
 * üretilmez (fail-closed).
 */
function FinalizationRequestEligibilityIndicator({
  finalizationRequestEligibleDate,
  finalizationEligibilitySource,
}: {
  finalizationRequestEligibleDate?: string;
  finalizationEligibilitySource: "LEGACY" | "CANONICAL" | "UNRESOLVED";
}) {
  if (finalizationEligibilitySource === "UNRESOLVED" || !finalizationRequestEligibleDate) {
    return (
      <div className="text-right">
        <div className="px-3 py-1.5 bg-slate-400 text-white rounded-lg text-sm font-bold">
          Hesaplanamadı
        </div>
        <div className="text-xs text-slate-500 mt-1">Kesinleştirme talebi için uygunluk belirsiz</div>
      </div>
    );
  }

  const eligibleDate = new Date(finalizationRequestEligibleDate);
  const now = new Date();
  const diffDays = Math.ceil((eligibleDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays <= 0) {
    return (
      <div className="text-right">
        <div className="px-3 py-1.5 bg-blue-500 text-white rounded-lg text-sm font-bold">
          Kesinleştirme talebi için uygun tarih
        </div>
        <div className="text-xs text-blue-600 mt-1">
          {eligibleDate.toLocaleDateString("tr-TR")}
        </div>
      </div>
    );
  }

  const urgencyColor = diffDays <= 2 ? "bg-red-500" : diffDays <= 5 ? "bg-amber-500" : "bg-blue-500";

  return (
    <div className="text-right">
      <div className={`px-3 py-1.5 ${urgencyColor} text-white rounded-lg text-sm font-bold`}>
        Kesinleştirme talebine {diffDays} gün
      </div>
      <div className="text-xs text-slate-500 mt-1">
        Uygun tarih: {eligibleDate.toLocaleDateString("tr-TR")}
      </div>
    </div>
  );
}

// Haciz Potansiyeli Skoru
function SeizureScoreBadge({ assets }: { assets: { vehicle: string; realEstate: string; bank: string; sgkWage: string } }) {
  let score = 0;
  if (assets.vehicle === "YES") score += 2;
  if (assets.realEstate === "YES") score += 3;
  if (assets.bank === "YES") score += 1;
  if (assets.sgkWage === "YES") score += 2;
  
  const maxScore = 8;
  const percentage = Math.round((score / maxScore) * 100);
  
  let level: "HIGH" | "MEDIUM" | "LOW";
  let color: string;
  let label: string;
  
  if (score >= 5) {
    level = "HIGH";
    color = "bg-emerald-100 text-emerald-700 border-emerald-300";
    label = "Yüksek Potansiyel";
  } else if (score >= 2) {
    level = "MEDIUM";
    color = "bg-amber-100 text-amber-700 border-amber-300";
    label = "Orta Potansiyel";
  } else {
    level = "LOW";
    color = "bg-red-100 text-red-700 border-red-300";
    label = "Düşük Potansiyel";
  }
  
  return (
    <div className={`px-3 py-2 rounded-lg border ${color}`}>
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">{label}</span>
        <span className="text-lg font-bold">{score}/{maxScore}</span>
      </div>
      <div className="mt-1 h-1.5 bg-white/50 rounded-full overflow-hidden">
        <div 
          className={`h-full ${level === "HIGH" ? "bg-emerald-500" : level === "MEDIUM" ? "bg-amber-500" : "bg-red-500"}`}
          style={{ width: `${percentage}%` }}
        />
      </div>
    </div>
  );
}

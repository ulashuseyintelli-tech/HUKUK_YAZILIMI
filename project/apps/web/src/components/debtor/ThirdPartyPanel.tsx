"use client";

import React, { useState, useEffect, useRef } from "react";
import { confirmNotSecurityDeposit } from "@/lib/security-deposit";
import { useGuardedAction } from "@/components/guarded-edge/use-guarded-action";
import {
  Building2, Briefcase, Home, CreditCard, Plus, X, Send, Clock, CheckCircle,
  AlertTriangle, ChevronRight, Loader2, FileText, Users, MapPin,
  FolderOpen, Scale, Banknote, Edit2, Upload, Scan
} from "lucide-react";
import { api } from "@/lib/api";
import { resolveApiBaseUrl } from "@/lib/api-base-url";
import { turkeyCalendarDate, turkeyToday } from "@/lib/turkey-calendar";
import { RECOVERY_HIDDEN_REASON, RECOVERY_HIDDEN_VALUE } from "@/lib/recovery-scope";

// Üçüncü şahıs türleri
export enum ThirdPartyType {
  ISVEREN = "ISVEREN",
  BANKA = "BANKA",
  KIRACI = "KIRACI",
  BORC_ALACAKLI = "BORC_ALACAKLI",
  DIGER = "DIGER",
}

// Üçüncü şahıs türü etiketleri
const ThirdPartyTypeLabels: Record<ThirdPartyType, string> = {
  [ThirdPartyType.ISVEREN]: "İşveren",
  [ThirdPartyType.BANKA]: "Banka",
  [ThirdPartyType.KIRACI]: "Kiracı",
  [ThirdPartyType.BORC_ALACAKLI]: "Borç-Alacaklı",
  [ThirdPartyType.DIGER]: "Diğer",
};

// Üçüncü şahıs türü ikonları
const ThirdPartyTypeIcons: Record<ThirdPartyType, React.ElementType> = {
  [ThirdPartyType.ISVEREN]: Briefcase,
  [ThirdPartyType.BANKA]: Building2,
  [ThirdPartyType.KIRACI]: Home,
  [ThirdPartyType.BORC_ALACAKLI]: CreditCard,
  [ThirdPartyType.DIGER]: Users,
};

// İhbarname durumu
interface IhbarnameStatus {
  currentStage: "NONE" | "89_1" | "89_2" | "89_3" | "COMPLETED";
  currentStatus: string | null;
  nextAction: "SEND_89_1" | "SEND_89_2" | "SEND_89_3" | "ENTER_SERVICE_DAY" | "WAIT_RESPONSE" | "COMPLETED" | null;
  daysRemaining: number | null;
  canProceed: boolean;
  message: string;
}

// Üçüncü şahıs
interface ThirdParty {
  id: string;
  type: ThirdPartyType;
  name: string;
  identityNo?: string;
  address?: string;
  city?: string;
  phone?: string;
  email?: string;
  kepAddress?: string;
  relationDesc?: string;
  ihbarname89_1_date?: string;
  ihbarname89_1_status?: string;
  ihbarname89_2_date?: string;
  ihbarname89_2_status?: string;
  ihbarname89_3_date?: string;
  ihbarname89_3_status?: string;
  /** Muhataba tebliğ günü; süre yalnız bundan sayılır (İİK m. 89). */
  ihbarname89_1_served_on?: string | null;
  ihbarname89_2_served_on?: string | null;
  ihbarname89_3_served_on?: string | null;
  responseDate?: string;
  responseContent?: string;
  ihbarnameStatus?: IhbarnameStatus;
  /** S44: bu aşamanın belgesindeki yasal metnin sürümü ve onay durumu. */
  noticeText?: { approval: "ONAYLI" | "ONAY_BEKLIYOR"; message: string } | null;
}

// DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2: 5 kanonik statü (bkz.
// project/docs/governance/DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-D2-CONTRACT.md).
type ExternalCaseAttachmentStatus = "HACIZ_TALEP" | "HACIZ_KONDU" | "CEVAP_BEKLENIYOR" | "TAHSIL_BASLADI" | "KAPANDI";

const EXTERNAL_CASE_STATUS_LABELS: Record<ExternalCaseAttachmentStatus, string> = {
  HACIZ_TALEP: "Haciz Talep Edildi",
  HACIZ_KONDU: "Haciz Kondu",
  CEVAP_BEKLENIYOR: "Cevap Bekleniyor",
  TAHSIL_BASLADI: "Tahsil Başladı",
  KAPANDI: "Kapandı",
};

type ExternalCaseClosureReasonOption = "NEGATIVE_RESPONSE" | "DUPLICATE_RECORD" | "SUPERSEDED" | "OTHER";

const EXTERNAL_CASE_CLOSURE_REASON_LABELS: Record<ExternalCaseClosureReasonOption, string> = {
  NEGATIVE_RESPONSE: "Olumsuz Cevap",
  DUPLICATE_RECORD: "Mükerrer Kayıt",
  SUPERSEDED: "Yerini Başka İşlem Aldı",
  OTHER: "Diğer",
};

// Dış dosya (borçlunun alacaklı olduğu dosya)
interface ExternalCase {
  id: string;
  externalOffice: string;
  externalCaseNo: string;
  counterpartyName: string;
  claimAmount: number;
  claimCurrency: string;
  attachmentStatus: ExternalCaseAttachmentStatus;
  /** Soru 61: tahsil edilen, durum ve not görüntüleyene kapalı (null gelir). */
  recoveryHidden?: boolean;
  attachedAt?: string;
  receivedAmount?: number;
  notes?: string;
  externalReference?: string | null;
  // DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: backend'in salt-okuma
  // capability projeksiyonu — bu aktör için hangi manuel geçişler/kapatma
  // mevcut. Frontend bunu KENDİ BAŞINA tahmin/hardcode ETMEZ.
  allowedManualTransitions?: ExternalCaseAttachmentStatus[];
  canManualClose?: boolean;
}

/**
 * Dış dosya tutarı; sunucu ondalık tutarı metin olarak gönderir.
 * /// <remarks>Çağrıldığı yerler: ThirdPartyPanel ("Borçlunun Dosyaları" sekmesi), dış dosya tahsilat penceresi</remarks>
 */
const externalAmount = (value: number | string | null | undefined, currency: string) =>
  `${Number(value ?? 0).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency === "TRY" ? "₺" : currency}`;

/** 89/2 ve 89/3 belgesi, önceki ihbarnamenin tarihi girilmeden üretilmez (owner kararı 27.12.2026, soru 69-A). */
const missingNoticeDates = (tp: ThirdParty, stage: string): string[] => [
  ...((stage === "89_2" || stage === "89_3") && !tp.ihbarname89_1_date ? ["89/1"] : []),
  ...(stage === "89_3" && !tp.ihbarname89_2_date ? ["89/2"] : []),
];

type NoticeStage = "89_1" | "89_2" | "89_3";
const NOTICE_STAGES = ["89_1", "89_2", "89_3"] as const;
const noticeName = (stage: NoticeStage) => stage.replace("_", "/");
const showDay = (value: string) => value.slice(0, 10).split("-").reverse().join(".");
/** Kayıtlı ihbarname günü; saatli eski kayıtlar Türkiye takvimindeki gününe indirgenir. */
const noticeDay = (tp: ThirdParty, stage: NoticeStage) => {
  const value = tp[`ihbarname${stage}_date`];
  return value ? turkeyCalendarDate(new Date(value)) : "";
};
const SMALL_BUTTON = "rounded border px-2 py-1 hover:bg-gray-50 disabled:opacity-50";

/**
 * Tek kayıt düğmesinin bekleme ve hata durumu.
 * /// <remarks>Çağrıldığı yerler: ServiceDayField, NoticeDayField, SendNoticeForm, ResponseField</remarks>
 */
function useSaveAction(onSaved: () => Promise<void>, fallback: string) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      await action();
      await onSaved();
      return true;
    } catch (err: any) {
      setError(err.message || fallback);
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { saving, error, setError, run };
}

/**
 * Yazılmış ihbarname (çıkış) gününün düzeltilmesi.
 * /// <remarks>Çağrıldığı yerler: ThirdPartyPanel (89 sekmesi, günü yazılmış her ihbarname)</remarks>
 */
function NoticeDayField({ tp, stage, onSaved }: { tp: ThirdParty; stage: NoticeStage; onSaved: () => Promise<void> }) {
  const recorded = noticeDay(tp, stage);
  const [day, setDay] = useState<string | null>(null);
  const { saving, error, setError, run } = useSaveAction(onSaved, "İhbarname günü kaydedilemedi");
  const name = noticeName(stage);
  if (day === null) {
    return (
      <button type="button" aria-label={`${name} ihbarname gününü düzelt`} onClick={() => setDay(recorded)} className="text-xs text-indigo-600 underline">
        İhbarname günü {showDay(recorded)} · düzelt
      </button>
    );
  }
  const close = () => { setDay(null); setError(null); };
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label className="flex flex-wrap items-center gap-2">
        {name} ihbarname günü
        <input type="date" value={day} max={turkeyToday()} onChange={(e) => setDay(e.target.value)} className="rounded border px-2 py-1" />
      </label>
      <button
        type="button"
        disabled={saving || !day || day === recorded}
        onClick={async () => { if (await run(() => api.post(`/third-parties/${tp.id}/ihbarname`, { ihbarnameType: stage, date: day }))) close(); }}
        className={SMALL_BUTTON}
      >
        {saving ? "Kaydediliyor..." : "Günü kaydet"}
      </button>
      <button type="button" disabled={saving} onClick={close} className={SMALL_BUTTON}>Vazgeç</button>
      {error && <span role="alert" className="text-red-700">{error}</span>}
    </div>
  );
}

/**
 * "89/x Gönder" onayı: hangi günün yazılacağını gösterir, gün değiştirilebilir. Onaylanmadan kayıt yapılmaz.
 * /// <remarks>Çağrıldığı yerler: ThirdPartyPanel (89 sekmesi)</remarks>
 */
function SendNoticeForm({ tp, stage, onSaved, onClose }: { tp: ThirdParty; stage: NoticeStage; onSaved: () => Promise<void>; onClose: () => void }) {
  const [day, setDay] = useState(turkeyToday());
  const { saving, error, run } = useSaveAction(onSaved, "İhbarname günü kaydedilemedi");
  const name = noticeName(stage);
  return (
    <div className="mt-2 rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-xs">
      <p>{name} ihbarnamesinin çıkış günü olarak bu gün kaydedilir; kimseye ileti gitmez. Gün farklıysa değiştirin.</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="flex flex-wrap items-center gap-2">
          {name} çıkış günü
          <input type="date" value={day} max={turkeyToday()} onChange={(e) => setDay(e.target.value)} className="rounded border bg-white px-2 py-1" />
        </label>
        <button
          type="button"
          disabled={saving || !day}
          onClick={async () => { if (await run(() => api.post(`/third-parties/${tp.id}/send-next`, { date: day }))) onClose(); }}
          className="rounded bg-indigo-600 px-2 py-1 text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {saving ? "Kaydediliyor..." : `${name} gününü kaydet`}
        </button>
        <button type="button" disabled={saving} onClick={onClose} className="rounded border bg-white px-2 py-1 hover:bg-gray-50 disabled:opacity-50">Vazgeç</button>
      </div>
      {error && <p role="alert" className="mt-2 text-red-700">{error}</p>}
    </div>
  );
}

/**
 * Üçüncü kişinin ihbarnameye cevabı ya da itirazı: girilir, düzeltilir, yanlışsa silinir. Kayıt sonraki adımı belirler.
 * /// <remarks>Çağrıldığı yerler: ThirdPartyPanel (89 sekmesi, ihbarname günü ya da cevabı kayıtlı kişi)</remarks>
 */
function ResponseField({ tp, onSaved }: { tp: ThirdParty; onSaved: () => Promise<void> }) {
  const recorded = tp.responseDate?.slice(0, 10) ?? "";
  const [form, setForm] = useState<{ day: string; text: string } | null>(null);
  const { saving, error, setError, run } = useSaveAction(onSaved, "Cevap kaydedilemedi");
  const url = `/third-parties/${tp.id}/response`;
  const close = () => { setForm(null); setError(null); };
  const remove = async () => {
    if (!window.confirm(`"${tp.name}" kişisinin ${showDay(recorded)} günlü cevap kaydı silinecek ve ihbarname cevapsız duruma dönecek. Emin misiniz?`)) return;
    if (await run(() => api.post(url, { responseDate: null }))) close();
  };
  return (
    <div className="mb-3 space-y-2 text-xs">
      {recorded && <p className="break-words">{showDay(recorded)} günlü cevap: {tp.responseContent || "özeti yazılmamış"}</p>}
      <div className="flex flex-wrap gap-2">
        {!form && (
          <button type="button" onClick={() => setForm({ day: recorded, text: tp.responseContent ?? "" })} className={SMALL_BUTTON}>
            {recorded ? "Cevabı düzelt" : "Cevap / itiraz gir"}
          </button>
        )}
        {recorded && <button type="button" disabled={saving} onClick={remove} className={`${SMALL_BUTTON} text-red-700`}>Cevap kaydını sil</button>}
      </div>
      {form && (
        <div className="space-y-2 rounded-lg border p-3">
          <label className="flex flex-wrap items-center gap-2">
            Cevap günü
            <input type="date" value={form.day} max={turkeyToday()} onChange={(e) => setForm({ ...form, day: e.target.value })} className="rounded border px-2 py-1" />
          </label>
          <label className="block">
            Cevabın ya da itirazın özeti
            <textarea rows={2} value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} className="mt-1 w-full rounded border px-2 py-1" />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={saving || !form.day || !form.text.trim()}
              onClick={async () => { if (await run(() => api.post(url, { responseDate: form.day, responseContent: form.text.trim() }))) close(); }}
              className={SMALL_BUTTON}
            >
              {saving ? "Kaydediliyor..." : "Cevabı kaydet"}
            </button>
            <button type="button" disabled={saving} onClick={close} className={SMALL_BUTTON}>Vazgeç</button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </div>
  );
}

/**
 * İhbarnamenin muhataba tebliğ günü. Süre bu günden sayılır; girilmeden sonraki ihbarname hazırlanmaz.
 * /// <remarks>Çağrıldığı yerler: ThirdPartyPanel (89 sekmesi, gönderilmiş her ihbarname)</remarks>
 */
function ServiceDayField({ tp, stage, onSaved, onNote }: { tp: ThirdParty; stage: NoticeStage; onSaved: () => Promise<void>; onNote: (note: string | null) => void }) {
  const recorded = tp[`ihbarname${stage}_served_on`]?.slice(0, 10) ?? "";
  const [day, setDay] = useState(recorded);
  const { saving, error, run } = useSaveAction(onSaved, "Tebliğ günü kaydedilemedi");
  const name = noticeName(stage);
  useEffect(() => setDay(recorded), [recorded]);
  const save = () => run(async () => {
    const res = await api.post<{ taskWarningNote?: string | null }>(`/third-parties/${tp.id}/ihbarname`, { ihbarnameType: stage, servedOn: day || null });
    onNote(res.data?.taskWarningNote ?? null);
  });

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label className="flex items-center gap-2">
        {name} tebliğ günü
        <input type="date" value={day} max={turkeyToday()} onChange={(e) => setDay(e.target.value)} className="rounded border px-2 py-1" />
      </label>
      <button type="button" onClick={save} disabled={saving || day === recorded} className="rounded border px-2 py-1 hover:bg-gray-50 disabled:opacity-50">
        {saving ? "Kaydediliyor..." : "Kaydet"}
      </button>
      {!recorded && <span className="text-amber-700">Tebliğ günü girilmedi; süre başlamadı.</span>}
      {error && <span role="alert" className="text-red-700">{error}</span>}
    </div>
  );
}

/**
 * Liste okunamadığında gösterilen kutu.
 * /// <remarks>Çağrıldığı yerler: ThirdPartyPanel (89 ve "Borçlunun Dosyaları" sekmeleri)</remarks>
 */
function LoadErrorBox({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="py-6 text-center">
      <p role="alert" className="text-sm text-red-700">{message}</p>
      <button type="button" onClick={onRetry} className="mt-2 rounded border px-3 py-1 text-xs hover:bg-gray-50">Yeniden dene</button>
    </div>
  );
}

/** S44: yasal metni onaysız ihbarname üretilmez; sunucu da durdurur. */
const isTextPending = (tp: ThirdParty): boolean => Boolean(tp.noticeText && tp.noticeText.approval !== "ONAYLI");

interface ThirdPartyPanelProps {
  caseDebtorId: string;
  debtorName: string;
  caseId?: string; // Belge oluşturma için gerekli
}

export function ThirdPartyPanel({ caseDebtorId, debtorName, caseId }: ThirdPartyPanelProps) {
  const [activeTab, setActiveTab] = useState<"89" | "dosya">("89");
  const [thirdParties, setThirdParties] = useState<ThirdParty[]>([]);
  const [externalCases, setExternalCases] = useState<ExternalCase[]>([]);
  const [loading, setLoading] = useState(true);
  /** Okunamayan liste "eklenmedi" gibi gösterilmez. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showAddExternalCaseModal, setShowAddExternalCaseModal] = useState(false);
  /** "89/x Gönder" onayı açık olan kişi. */
  const [sendFormFor, setSendFormFor] = useState<string | null>(null);
  /** Kayıttan sonra liste yenilenemedi: eldeki bilgiler eski olabilir. */
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [ocrScanResult, setOcrScanResult] = useState<OcrExternalCaseResult | null>(null);
  const [showEditExternalCaseModal, setShowEditExternalCaseModal] = useState(false);
  const [editingExternalCase, setEditingExternalCase] = useState<ExternalCase | null>(null);
  const [showCollectionModal, setShowCollectionModal] = useState(false);
  const [collectionExternalCase, setCollectionExternalCase] = useState<ExternalCase | null>(null);
  // DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: manuel durum geçişi/kapatma.
  const [showTransitionModal, setShowTransitionModal] = useState(false);
  const [transitionExternalCase, setTransitionExternalCase] = useState<ExternalCase | null>(null);
  const [showCloseModal, setShowCloseModal] = useState(false);
  const [closeExternalCase, setCloseExternalCase] = useState<ExternalCase | null>(null);
  // ACT-09: üçüncü şahıs düzenle/sil UI cilası — backend PUT/DELETE third-parties/:id zaten
  // vardı, "Dış Dosya" sekmesinin aksine bu sekmede hiç wire edilmemişti.
  const [showEditThirdPartyModal, setShowEditThirdPartyModal] = useState(false);
  const [editingThirdParty, setEditingThirdParty] = useState<ThirdParty | null>(null);
  /** Tebliğ günü değişince görevlere yazılan uyarının notu; liste yenilense de kalır. */
  const [taskNote, setTaskNote] = useState<{ thirdPartyId: string; text: string } | null>(null);
  const [deletingThirdPartyId, setDeletingThirdPartyId] = useState<string | null>(null);

// OCR tarama sonucu tipi
interface OcrExternalCaseResult {
  externalOffice?: string;
  externalCaseNo?: string;
  counterpartyName?: string;
  claimAmount?: number;
  claimCurrency?: string;
  attachmentDate?: string;
  documentType?: string;
  confidence?: number;
}

  useEffect(() => {
    if (activeTab === "89") {
      loadThirdParties();
    } else {
      loadExternalCases();
    }
  }, [caseDebtorId, activeTab]);

  /** Kayıttan sonraki yenileme (`quiet`) kartları yerinde bırakır; öteki kartlarda yazılıp kaydedilmemiş girişler silinmez. */
  const loadThirdParties = async (quiet = false) => {
    try {
      if (!quiet) setLoading(true);
      setLoadError(null);
      const res = await api.get(`/case-debtors/${caseDebtorId}/third-parties/with-status`);
      setThirdParties(res.data || []);
      setRefreshFailed(false);
    } catch (err) {
      console.error("Üçüncü şahıslar yüklenemedi:", err);
      if (quiet) setRefreshFailed(true);
      else setLoadError("Üçüncü şahıslar okunamadı; liste gösterilmiyor.");
    } finally {
      setLoading(false);
    }
  };

  const refreshThirdParties = () => loadThirdParties(true);

  const loadExternalCases = async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const res = await api.get(`/case-debtors/${caseDebtorId}/external-cases`);
      setExternalCases(res.data || []);
    } catch (err) {
      console.error("Dış dosyalar yüklenemedi:", err);
      setLoadError("Dış dosyalar okunamadı; liste gösterilmiyor.");
    } finally {
      setLoading(false);
    }
  };

  // ACT-09: üçüncü şahıs sil (backend zaten guard'lı — tenant+pasif-CaseDebtor kontrolü)
  const handleDeleteThirdParty = async (tp: ThirdParty) => {
    if (!confirm(`"${tp.name}" üçüncü şahsını silmek istediğinize emin misiniz?`)) {
      return;
    }
    try {
      setDeletingThirdPartyId(tp.id);
      await api.delete(`/third-parties/${tp.id}`);
      await refreshThirdParties();
    } catch (err: any) {
      alert(err.response?.data?.message || err.message || "Üçüncü şahıs silinemedi");
    } finally {
      setDeletingThirdPartyId(null);
    }
  };

  // PDF indirme yardımcı fonksiyonu
  const downloadPdf = async (endpoint: string, body: any, filename: string) => {
    const token = typeof window !== "undefined" ? localStorage.getItem("token") : null;
    const apiUrl = resolveApiBaseUrl();
    
    const response = await fetch(`${apiUrl}/api${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message || "Belge oluşturulamadı");
    }

    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
  };

  // Alacak Haczi Talebi belgesi oluştur
  const handleGenerateAlacakHacziTalebi = async (ec: ExternalCase) => {
    if (!caseId) {
      alert("Belge oluşturmak için dosya detay sayfasından erişin.");
      return;
    }
    
    try {
      await downloadPdf(
        `/documents/case/${caseId}/alacak-haczi-talebi`,
        {
          externalOffice: ec.externalOffice,
          externalCaseNo: ec.externalCaseNo,
          counterpartyName: ec.counterpartyName,
          claimAmount: ec.claimAmount,
          claimCurrency: ec.claimCurrency,
          caseDebtorId, // dosyada birden çok borçlu varsa belge bu borçlu için yazılır
        },
        `alacak-haczi-talebi-${ec.externalCaseNo.replace(/\//g, '-')}.pdf`
      );
    } catch (err: any) {
      alert(err.message || "Belge oluşturulamadı");
    }
  };

  // 89 İhbarname belgesi oluştur ve indir
  const handleGenerateIhbarname = async (tp: ThirdParty, stage: string) => {
    if (!caseId) {
      alert("Belge oluşturmak için dosya detay sayfasından erişin.");
      return;
    }

    const endpoint = stage === "89_1" ? "ihbarname-89-1" :
                     stage === "89_2" ? "ihbarname-89-2" :
                     stage === "89_3" ? "ihbarname-89-3" : null;
    
    if (!endpoint) {
      alert("Geçersiz ihbarname aşaması");
      return;
    }

    try {
      const formatDate = (value?: string) => (value ? new Date(value).toLocaleDateString("tr-TR") : undefined);
      const body: any = {
        name: tp.name,
        address: tp.address || "",
        type: tp.type,
        identityNo: tp.identityNo,
        thirdPartyId: tp.id,
      };

      if (stage === "89_2" || stage === "89_3") {
        body.firstIhbarnameDate = formatDate(tp.ihbarname89_1_date);
      }
      if (stage === "89_3") {
        body.secondIhbarnameDate = formatDate(tp.ihbarname89_2_date);
      }

      await downloadPdf(
        `/documents/case/${caseId}/${endpoint}`,
        body,
        `${stage.replace("_", "-")}-ihbarname-${tp.name.substring(0, 20)}.pdf`
      );
    } catch (err: any) {
      alert(err.message || "Belge oluşturulamadı");
    }
  };

  // Dış dosya sil
  const handleDeleteExternalCase = async (ec: ExternalCase) => {
    if (!confirm(`"${ec.externalCaseNo}" dosyasını silmek istediğinize emin misiniz?`)) {
      return;
    }

    try {
      await api.delete(`/external-cases/${ec.id}`);
      loadExternalCases();
    } catch (err: any) {
      alert(err.response?.data?.message || err.message || "Dış dosya silinemedi");
    }
  };

  const getStageColor = (stage: string) => {
    switch (stage) {
      case "NONE": return "bg-gray-100 text-gray-600";
      case "89_1": return "bg-blue-100 text-blue-700";
      case "89_2": return "bg-amber-100 text-amber-700";
      case "89_3": return "bg-orange-100 text-orange-700";
      case "COMPLETED": return "bg-emerald-100 text-emerald-700";
      default: return "bg-gray-100 text-gray-600";
    }
  };

  const getStageLabel = (stage: string) => {
    switch (stage) {
      case "NONE": return "Başlamadı";
      case "89_1": return "89/1";
      case "89_2": return "89/2";
      case "89_3": return "89/3";
      case "COMPLETED": return "Tamamlandı";
      default: return stage;
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case "HACIZ_TALEP": return "bg-blue-100 text-blue-700";
      case "HACIZ_KONDU": return "bg-amber-100 text-amber-700";
      case "CEVAP_BEKLENIYOR": return "bg-orange-100 text-orange-700";
      case "TAHSIL_BASLADI": return "bg-emerald-100 text-emerald-700";
      case "KAPANDI": return "bg-gray-100 text-gray-600";
      default: return "bg-gray-100 text-gray-600";
    }
  };

  const getStatusLabel = (status: string) => {
    switch (status) {
      case "HACIZ_TALEP": return "Haciz Talep Edildi";
      case "HACIZ_KONDU": return "Haciz Kondu";
      case "CEVAP_BEKLENIYOR": return "Cevap Bekleniyor";
      case "TAHSIL_BASLADI": return "Tahsil Başladı";
      case "KAPANDI": return "Kapandı";
      default: return status;
    }
  };

  return (
    <div className="border rounded-lg p-4">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="font-semibold flex items-center gap-2">
            <Scale className="h-5 w-5 text-indigo-500" />
            Üçüncü Şahıslar & Alacak Haczi
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            {debtorName} için haciz işlemleri
          </p>
        </div>
      </div>

      {/* Tab Seçimi */}
      <div className="flex flex-wrap border-b mb-4">
        <button
          type="button"
          onClick={() => setActiveTab("89")}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
            activeTab === "89"
              ? "border-indigo-500 text-indigo-600"
              : "border-transparent text-gray-500 hover:text-gray-700"
          }`}
        >
          <Building2 className="h-4 w-4 inline mr-1.5" />
          89 İhbarname ({thirdParties.length})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("dosya")}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
            activeTab === "dosya"
              ? "border-indigo-500 text-indigo-600"
              : "border-transparent text-gray-500 hover:text-gray-700"
          }`}
        >
          <FolderOpen className="h-4 w-4 inline mr-1.5" />
          Borçlunun Dosyaları ({externalCases.length})
        </button>
      </div>

      {/* Tab İçeriği: 89 İhbarname */}
      {activeTab === "89" && (
        <>
          <div className="flex justify-end mb-3">
            <button
              type="button"
              onClick={() => setShowAddModal(true)}
              className="px-3 py-1.5 bg-indigo-500 text-white text-sm rounded-lg hover:bg-indigo-600 flex items-center gap-1"
            >
              <Plus className="h-4 w-4" /> Üçüncü Şahıs Ekle
            </button>
          </div>
          
          {loading ? (
        <div className="text-center py-8 text-muted-foreground">
          <Loader2 className="h-6 w-6 animate-spin mx-auto mb-2" />
          Yükleniyor...
        </div>
      ) : loadError ? <LoadErrorBox message={loadError} onRetry={() => loadThirdParties()} /> : thirdParties.length === 0 ? (
        <div className="text-center py-8 border-2 border-dashed rounded-lg">
          <Building2 className="h-8 w-8 mx-auto text-muted-foreground mb-2" />
          <p className="text-muted-foreground">Henüz üçüncü şahıs eklenmedi</p>
          <p className="text-xs text-muted-foreground mt-1">
            Banka, işveren veya kiracı ekleyerek 89 ihbarname sürecini başlatın
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {refreshFailed && <LoadErrorBox message="Liste yenilenemedi; aşağıdaki bilgiler eski olabilir." onRetry={refreshThirdParties} />}
          {thirdParties.map((tp) => {
            const Icon = ThirdPartyTypeIcons[tp.type] || Users;
            const status = tp.ihbarnameStatus;
            const sendStage = status?.canProceed ? NOTICE_STAGES.find((stage) => status.nextAction === `SEND_${stage}`) : undefined;
            
            return (
              <div key={tp.id} className="p-4 border rounded-lg hover:border-indigo-200 transition-colors">
                {/* Üst Kısım: Bilgiler */}
                <div className="flex flex-wrap items-start justify-between gap-2 mb-3">
                  <div className="flex min-w-0 items-start gap-3 break-words">
                    <div className="p-2 bg-indigo-100 rounded-lg">
                      <Icon className="h-5 w-5 text-indigo-600" />
                    </div>
                    <div>
                      <p className="font-medium">{tp.name}</p>
                      <div className="flex items-center gap-2 text-xs text-muted-foreground mt-0.5">
                        <span className="px-1.5 py-0.5 bg-gray-100 rounded">
                          {ThirdPartyTypeLabels[tp.type]}
                        </span>
                        {tp.identityNo && <span>{tp.identityNo}</span>}
                      </div>
                      {tp.address && (
                        <p className="text-xs text-muted-foreground mt-1 flex items-center gap-1">
                          <MapPin className="h-3 w-3" /> {tp.address}
                        </p>
                      )}
                    </div>
                  </div>
                  
                  <div className="flex items-center gap-2">
                    {/* Durum Badge */}
                    {status && (
                      <span className={`px-2 py-1 rounded-lg text-xs font-medium ${getStageColor(status.currentStage)}`}>
                        {getStageLabel(status.currentStage)}
                      </span>
                    )}
                    {/* ACT-09: Düzenle/Sil — henüz ihbarname gönderilmemişse (sil resmi tebligat izini bozmasın) */}
                    <button
                      type="button"
                      onClick={() => { setEditingThirdParty(tp); setShowEditThirdPartyModal(true); }}
                      className="p-1 text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded"
                      title="Düzenle"
                    >
                      <Edit2 className="h-3.5 w-3.5" />
                    </button>
                    {(!status || status.currentStage === "NONE") && (
                      <button
                        type="button"
                        onClick={() => handleDeleteThirdParty(tp)}
                        disabled={deletingThirdPartyId === tp.id}
                        className="p-1 text-red-500 hover:text-red-800 hover:bg-red-50 rounded disabled:opacity-50"
                        title="Sil"
                      >
                        {deletingThirdPartyId === tp.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <X className="h-3.5 w-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>

                {/* 89 İhbarname Timeline */}
                <div className="flex flex-wrap items-center gap-1 sm:gap-2 mb-3">
                  {/* 89/1 */}
                  <div className={`flex-1 p-2 rounded-lg text-center text-xs ${
                    tp.ihbarname89_1_date ? "bg-blue-100 text-blue-700" : "bg-gray-50 text-gray-400"
                  }`}>
                    <p className="font-medium">89/1</p>
                    {tp.ihbarname89_1_date && (
                      <p className="text-[10px] mt-0.5">
                        {new Date(tp.ihbarname89_1_date).toLocaleDateString("tr-TR")}
                      </p>
                    )}
                  </div>
                  <ChevronRight className="h-4 w-4 text-gray-300" />
                  
                  {/* 89/2 */}
                  <div className={`flex-1 p-2 rounded-lg text-center text-xs ${
                    tp.ihbarname89_2_date ? "bg-amber-100 text-amber-700" : "bg-gray-50 text-gray-400"
                  }`}>
                    <p className="font-medium">89/2</p>
                    {tp.ihbarname89_2_date && (
                      <p className="text-[10px] mt-0.5">
                        {new Date(tp.ihbarname89_2_date).toLocaleDateString("tr-TR")}
                      </p>
                    )}
                  </div>
                  <ChevronRight className="h-4 w-4 text-gray-300" />
                  
                  {/* 89/3 */}
                  <div className={`flex-1 p-2 rounded-lg text-center text-xs ${
                    tp.ihbarname89_3_date ? "bg-orange-100 text-orange-700" : "bg-gray-50 text-gray-400"
                  }`}>
                    <p className="font-medium">89/3</p>
                    {tp.ihbarname89_3_date && (
                      <p className="text-[10px] mt-0.5">
                        {new Date(tp.ihbarname89_3_date).toLocaleDateString("tr-TR")}
                      </p>
                    )}
                  </div>
                  <ChevronRight className="h-4 w-4 text-gray-300" />
                  
                  {/* Cevap */}
                  <div className={`flex-1 p-2 rounded-lg text-center text-xs ${
                    tp.responseDate ? "bg-emerald-100 text-emerald-700" : "bg-gray-50 text-gray-400"
                  }`}>
                    <p className="font-medium">Cevap</p>
                    {tp.responseDate && (
                      <p className="text-[10px] mt-0.5">
                        {new Date(tp.responseDate).toLocaleDateString("tr-TR")}
                      </p>
                    )}
                  </div>
                </div>

                {/* Tebliğ günleri: süre bunlardan sayılır */}
                {NOTICE_STAGES.some((stage) => tp[`ihbarname${stage}_date`]) && (
                  <div className="mb-3 space-y-2">
                    {NOTICE_STAGES.filter((stage) => tp[`ihbarname${stage}_date`]).map((stage) => (
                      <div key={stage} className="flex flex-wrap items-center gap-x-4 gap-y-1">
                        <ServiceDayField tp={tp} stage={stage} onSaved={refreshThirdParties} onNote={(text) => setTaskNote(text ? { thirdPartyId: tp.id, text } : null)} />
                        <NoticeDayField tp={tp} stage={stage} onSaved={refreshThirdParties} />
                      </div>
                    ))}
                    {taskNote?.thirdPartyId === tp.id && <p role="status" className="text-xs text-amber-700">{taskNote.text}</p>}
                  </div>
                )}

                {(tp.responseDate || NOTICE_STAGES.some((stage) => tp[`ihbarname${stage}_date`])) && (
                  <ResponseField tp={tp} onSaved={refreshThirdParties} />
                )}

                {/* Durum Mesajı ve Aksiyon */}
                {status && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t">
                    <div className="flex items-center gap-2 text-sm">
                      {status.nextAction === "WAIT_RESPONSE" || status.nextAction === "ENTER_SERVICE_DAY" ? (
                        <>
                          <Clock className="h-4 w-4 text-amber-500" />
                          <span className="text-amber-700">{status.message}</span>
                        </>
                      ) : status.currentStage === "COMPLETED" ? (
                        <>
                          <CheckCircle className="h-4 w-4 text-emerald-500" />
                          <span className="text-emerald-700">{status.message}</span>
                        </>
                      ) : status.nextAction === null ? (
                        <>
                          <AlertTriangle className="h-4 w-4 text-red-500" />
                          <span role="alert" className="text-red-700">{status.message}</span>
                        </>
                      ) : status.canProceed ? (
                        <>
                          <AlertTriangle className="h-4 w-4 text-orange-500" />
                          <span className="text-orange-700">{status.message}</span>
                        </>
                      ) : (
                        <>
                          <FileText className="h-4 w-4 text-gray-500" />
                          <span className="text-gray-600">{status.message}</span>
                        </>
                      )}
                    </div>
                    
                    {/* Belge Oluştur Butonu */}
                    {missingNoticeDates(tp, status.currentStage).length > 0 && (
                      <p role="note" className="text-xs text-amber-700">
                        {status.currentStage.replace("_", "/")} belgesi oluşturulamıyor: {missingNoticeDates(tp, status.currentStage).join(" ve ")} ihbarnamesinin tarihi girilmemiş.
                      </p>
                    )}
                    {isTextPending(tp) && <p role="note" className="text-xs text-amber-700">{tp.noticeText?.message}</p>}
                    {status.currentStage !== "NONE" && status.currentStage !== "COMPLETED" && (
                      <button
                        type="button"
                        disabled={missingNoticeDates(tp, status.currentStage).length > 0 || isTextPending(tp)}
                        onClick={() => handleGenerateIhbarname(tp, status.currentStage)}
                        className="px-3 py-1.5 bg-purple-500 text-white text-xs rounded-lg hover:bg-purple-600 disabled:opacity-50 flex items-center gap-1"
                      >
                        <FileText className="h-3 w-3" />
                        {status.currentStage} Belgesi
                      </button>
                    )}
                    
                    {sendStage && sendFormFor !== tp.id && (
                      <button
                        type="button"
                        onClick={() => setSendFormFor(tp.id)}
                        title="İhbarnamenin çıkış gününü kaydeder; kimseye ileti gitmez"
                        className="px-3 py-1.5 bg-indigo-500 text-white text-xs rounded-lg hover:bg-indigo-600 disabled:opacity-50 flex items-center gap-1"
                      >
                        <Send className="h-3 w-3" />
                        {noticeName(sendStage)} Gönder
                      </button>
                    )}
                  </div>
                )}
                {sendStage && sendFormFor === tp.id && (
                  <SendNoticeForm tp={tp} stage={sendStage} onSaved={refreshThirdParties} onClose={() => setSendFormFor(null)} />
                )}
              </div>
            );
          })}
        </div>
      )}
        </>
      )}

      {/* Tab İçeriği: Borçlunun Dosyaları (Alacak Haczi) */}
      {activeTab === "dosya" && (
        <>
          <div className="flex flex-wrap justify-end gap-2 mb-3">
            <ExternalCaseOcrScanner
              onScanComplete={(data) => {
                // OCR sonuçlarını modal'a aktar
                setOcrScanResult(data);
                setShowAddExternalCaseModal(true);
              }}
            />
            <button
              type="button"
              onClick={() => setShowAddExternalCaseModal(true)}
              className="px-3 py-1.5 bg-indigo-500 text-white text-sm rounded-lg hover:bg-indigo-600 flex items-center gap-1"
            >
              <Plus className="h-4 w-4" /> Dış Dosya Ekle
            </button>
          </div>

          {loading ? (
            <div className="text-center py-8 text-muted-foreground">
              <Loader2 className="h-6 w-6 animate-spin mx-auto mb-2" />
              Yükleniyor...
            </div>
          ) : loadError ? <LoadErrorBox message={loadError} onRetry={loadExternalCases} /> : externalCases.length === 0 ? (
            <div className="text-center py-8 border-2 border-dashed rounded-lg">
              <FolderOpen className="h-8 w-8 mx-auto text-muted-foreground mb-2" />
              <p className="text-muted-foreground">Henüz dış dosya eklenmedi</p>
              <p className="text-xs text-muted-foreground mt-1">
                Borçlunun alacaklı olduğu icra dosyalarını ekleyerek alacak haczi uygulayın
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {externalCases.map((ec) => (
                <div key={ec.id} className="p-4 border rounded-lg hover:border-indigo-200 transition-colors">
                  {/* Üst Kısım: Dosya Bilgileri */}
                  <div className="flex flex-wrap items-start justify-between gap-2 mb-3">
                    <div className="flex min-w-0 items-start gap-3 break-words">
                      <div className="p-2 bg-purple-100 rounded-lg">
                        <Scale className="h-5 w-5 text-purple-600" />
                      </div>
                      <div>
                        <p className="font-medium">{ec.externalCaseNo}</p>
                        <p className="text-xs text-muted-foreground">{ec.externalOffice}</p>
                        <div className="flex items-center gap-2 mt-1">
                          <span className="text-xs px-1.5 py-0.5 bg-gray-100 rounded">
                            Karşı Borçlu: {ec.counterpartyName}
                          </span>
                        </div>
                      </div>
                    </div>
                    
                    {/* Durum Badge */}
                    {ec.recoveryHidden ? (
                      <span className="px-2 py-1 rounded-lg text-xs font-medium bg-gray-100 text-gray-600">Durum {RECOVERY_HIDDEN_VALUE}</span>
                    ) : (
                    <span className={`px-2 py-1 rounded-lg text-xs font-medium ${getStatusColor(ec.attachmentStatus)}`}>
                      {getStatusLabel(ec.attachmentStatus)}
                    </span>
                    )}
                  </div>

                  {/* Tutar Bilgileri */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3">
                    <div className="p-2 bg-gray-50 rounded-lg text-center">
                      <p className="text-xs text-gray-500">Alacak Tutarı</p>
                      <p className="font-semibold text-sm">
                        {externalAmount(ec.claimAmount, ec.claimCurrency)}
                      </p>
                    </div>
                    <div className="p-2 bg-emerald-50 rounded-lg text-center">
                      <p className="text-xs text-emerald-600">Tahsil Edilen</p>
                      <p className="font-semibold text-sm text-emerald-700">
                        {ec.recoveryHidden ? RECOVERY_HIDDEN_VALUE : externalAmount(ec.receivedAmount, ec.claimCurrency)}
                      </p>
                    </div>
                    <div className="p-2 bg-amber-50 rounded-lg text-center">
                      <p className="text-xs text-amber-600">Kalan</p>
                      <p className="font-semibold text-sm text-amber-700">
                        {ec.recoveryHidden ? RECOVERY_HIDDEN_VALUE : externalAmount(Number(ec.claimAmount) - Number(ec.receivedAmount ?? 0), ec.claimCurrency)}
                      </p>
                    </div>
                  </div>
                  {ec.recoveryHidden && <p className="mb-3 text-xs text-gray-600">{RECOVERY_HIDDEN_REASON} Bu kaydı değiştirmek de aynı izni ister.</p>}

                  {/* Haciz Tarihi ve Notlar */}
                  {(ec.attachedAt || ec.notes) && (
                    <div className="pt-2 border-t text-xs text-muted-foreground">
                      {ec.attachedAt && (
                        <span className="mr-3">
                          Haciz Tarihi: {new Date(ec.attachedAt).toLocaleDateString("tr-TR")}
                        </span>
                      )}
                      {ec.notes && <span>{ec.notes}</span>}
                    </div>
                  )}

                  {/* Aksiyonlar */}
                  <div className="flex flex-wrap items-center justify-end gap-2 mt-3 pt-2 border-t">
                    {/* Alacak Haczi Talebi Belgesi */}
                    {ec.attachmentStatus === "HACIZ_TALEP" && (
                      <button
                        type="button"
                        onClick={() => handleGenerateAlacakHacziTalebi(ec)}
                        className="px-2 py-1 text-xs text-purple-600 hover:text-purple-800 hover:bg-purple-50 rounded"
                      >
                        <FileText className="h-3 w-3 inline mr-1" /> Haciz Talebi
                      </button>
                    )}
                    {!ec.recoveryHidden && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingExternalCase(ec);
                        setShowEditExternalCaseModal(true);
                      }}
                      className="px-2 py-1 text-xs text-gray-600 hover:text-gray-800 hover:bg-gray-100 rounded"
                    >
                      <Edit2 className="h-3 w-3 inline mr-1" /> Düzenle
                    </button>
                    )}
                    {/* DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: yalnız
                        backend'in bu aktör için izin verdiği manuel geçişler varsa gösterilir. */}
                    {(ec.allowedManualTransitions?.length ?? 0) > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setTransitionExternalCase(ec);
                          setShowTransitionModal(true);
                        }}
                        className="px-2 py-1 text-xs text-indigo-600 hover:text-indigo-800 hover:bg-indigo-50 rounded"
                      >
                        <Send className="h-3 w-3 inline mr-1" /> Durum Geçir
                      </button>
                    )}
                    {ec.canManualClose === true && (
                      <button
                        type="button"
                        onClick={() => {
                          setCloseExternalCase(ec);
                          setShowCloseModal(true);
                        }}
                        className="px-2 py-1 text-xs text-gray-700 hover:text-gray-900 hover:bg-gray-100 rounded"
                      >
                        <X className="h-3 w-3 inline mr-1" /> Manuel Kapat
                      </button>
                    )}
                    {(ec.attachmentStatus === "TAHSIL_BASLADI" || ec.attachmentStatus === "HACIZ_KONDU") && (
                      <button
                        type="button"
                        onClick={() => {
                          setCollectionExternalCase(ec);
                          setShowCollectionModal(true);
                        }}
                        className="px-2 py-1 text-xs text-emerald-600 hover:text-emerald-800 hover:bg-emerald-50 rounded"
                      >
                        <Banknote className="h-3 w-3 inline mr-1" /> Tahsilat Ekle
                      </button>
                    )}
                    {/* Silme butonu - sadece tahsilat yoksa */}
                    {!ec.recoveryHidden && (!ec.receivedAmount || ec.receivedAmount === 0) && (
                      <button
                        type="button"
                        onClick={() => handleDeleteExternalCase(ec)}
                        className="px-2 py-1 text-xs text-red-600 hover:text-red-800 hover:bg-red-50 rounded"
                      >
                        <X className="h-3 w-3 inline mr-1" /> Sil
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* Yeni Üçüncü Şahıs Modal */}
      {showAddModal && (
        <AddThirdPartyModal
          caseDebtorId={caseDebtorId}
          onClose={() => setShowAddModal(false)}
          onSaved={() => {
            setShowAddModal(false);
            void refreshThirdParties();
          }}
        />
      )}

      {/* ACT-09: Üçüncü Şahıs Düzenleme Modal */}
      {showEditThirdPartyModal && editingThirdParty && (
        <EditThirdPartyModal
          thirdParty={editingThirdParty}
          onClose={() => {
            setShowEditThirdPartyModal(false);
            setEditingThirdParty(null);
          }}
          onSaved={() => {
            setShowEditThirdPartyModal(false);
            setEditingThirdParty(null);
            void refreshThirdParties();
          }}
        />
      )}

      {/* Yeni Dış Dosya Modal */}
      {showAddExternalCaseModal && (
        <AddExternalCaseModal
          caseDebtorId={caseDebtorId}
          initialData={ocrScanResult}
          onClose={() => {
            setShowAddExternalCaseModal(false);
            setOcrScanResult(null);
          }}
          onSaved={() => {
            setShowAddExternalCaseModal(false);
            setOcrScanResult(null);
            loadExternalCases();
          }}
        />
      )}

      {/* Dış Dosya Düzenleme Modal */}
      {showEditExternalCaseModal && editingExternalCase && (
        <EditExternalCaseModal
          externalCase={editingExternalCase}
          onClose={() => {
            setShowEditExternalCaseModal(false);
            setEditingExternalCase(null);
          }}
          onSaved={() => {
            setShowEditExternalCaseModal(false);
            setEditingExternalCase(null);
            loadExternalCases();
          }}
        />
      )}

      {/* Tahsilat Ekleme Modal */}
      {showCollectionModal && collectionExternalCase && (
        <AddCollectionModal
          externalCase={collectionExternalCase}
          onClose={() => {
            setShowCollectionModal(false);
            setCollectionExternalCase(null);
          }}
          onSaved={() => {
            setShowCollectionModal(false);
            setCollectionExternalCase(null);
            loadExternalCases();
          }}
        />
      )}

      {/* DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: Manuel Durum Geçişi Modal */}
      {showTransitionModal && transitionExternalCase && (
        <TransitionExternalCaseModal
          externalCase={transitionExternalCase}
          onClose={() => {
            setShowTransitionModal(false);
            setTransitionExternalCase(null);
          }}
          onSaved={() => {
            setShowTransitionModal(false);
            setTransitionExternalCase(null);
            loadExternalCases();
          }}
        />
      )}

      {/* DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: Manuel Kapatma Modal */}
      {showCloseModal && closeExternalCase && (
        <CloseExternalCaseModal
          externalCase={closeExternalCase}
          onClose={() => {
            setShowCloseModal(false);
            setCloseExternalCase(null);
          }}
          onSaved={() => {
            setShowCloseModal(false);
            setCloseExternalCase(null);
            loadExternalCases();
          }}
        />
      )}
    </div>
  );
}


// Yeni Üçüncü Şahıs Ekleme Modal
interface AddThirdPartyModalProps {
  caseDebtorId: string;
  onClose: () => void;
  onSaved: () => void;
}

function AddThirdPartyModal({ caseDebtorId, onClose, onSaved }: AddThirdPartyModalProps) {
  const [saving, setSaving] = useState(false);
  const [formData, setFormData] = useState({
    type: ThirdPartyType.BANKA,
    name: "",
    identityNo: "",
    address: "",
    city: "",
    phone: "",
    email: "",
    kepAddress: "",
    relationDesc: "",
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    if (!formData.name.trim()) {
      alert("Lütfen üçüncü şahıs adını girin");
      return;
    }

    try {
      setSaving(true);
      await api.post(`/case-debtors/${caseDebtorId}/third-parties`, formData);
      onSaved();
    } catch (err: any) {
      alert(err.message || "Üçüncü şahıs eklenemedi");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b">
          <h3 className="font-semibold text-lg">Yeni Üçüncü Şahıs Ekle</h3>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* Tür Seçimi */}
          <div>
            <label className="block text-sm font-medium mb-2">Üçüncü Şahıs Türü</label>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {Object.entries(ThirdPartyTypeLabels).map(([type, label]) => {
                const Icon = ThirdPartyTypeIcons[type as ThirdPartyType];
                return (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setFormData({ ...formData, type: type as ThirdPartyType })}
                    className={`p-3 rounded-lg border text-center transition-all ${
                      formData.type === type
                        ? "border-indigo-500 bg-indigo-50 text-indigo-700"
                        : "border-gray-200 hover:border-gray-300"
                    }`}
                  >
                    <Icon className="h-5 w-5 mx-auto mb-1" />
                    <span className="text-xs">{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Ad/Ünvan */}
          <div>
            <label className="block text-sm font-medium mb-1">
              {formData.type === ThirdPartyType.BANKA ? "Banka Adı" :
               formData.type === ThirdPartyType.ISVEREN ? "İşveren Adı/Ünvanı" :
               formData.type === ThirdPartyType.KIRACI ? "Kiracı Adı" : "Ad/Ünvan"} *
            </label>
            <input
              type="text"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              placeholder={formData.type === ThirdPartyType.BANKA ? "Örn: Türkiye İş Bankası A.Ş." : ""}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              required
            />
          </div>

          {/* VKN/TCKN */}
          <div>
            <label className="block text-sm font-medium mb-1">VKN / TCKN</label>
            <input
              type="text"
              value={formData.identityNo}
              onChange={(e) => setFormData({ ...formData, identityNo: e.target.value })}
              placeholder="Vergi veya TC Kimlik No"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Adres */}
          <div>
            <label className="block text-sm font-medium mb-1">Adres</label>
            <textarea
              value={formData.address}
              onChange={(e) => setFormData({ ...formData, address: e.target.value })}
              placeholder="Tebligat adresi"
              rows={2}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
            />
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

          {/* İletişim */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium mb-1">Telefon</label>
              <input
                type="tel"
                value={formData.phone}
                onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                placeholder="0XXX XXX XX XX"
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">E-posta</label>
              <input
                type="email"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                placeholder="email@ornek.com"
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          {/* KEP Adresi */}
          <div>
            <label className="block text-sm font-medium mb-1">KEP Adresi</label>
            <input
              type="text"
              value={formData.kepAddress}
              onChange={(e) => setFormData({ ...formData, kepAddress: e.target.value })}
              placeholder="kep@hs01.kep.tr"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* İlişki Açıklaması */}
          <div>
            <label className="block text-sm font-medium mb-1">İlişki Açıklaması</label>
            <input
              type="text"
              value={formData.relationDesc}
              onChange={(e) => setFormData({ ...formData, relationDesc: e.target.value })}
              placeholder={formData.type === ThirdPartyType.ISVEREN ? "Borçlunun işvereni" : 
                          formData.type === ThirdPartyType.BANKA ? "Borçlunun hesabının bulunduğu banka" : ""}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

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
                <>
                  <Plus className="h-4 w-4" />
                  Ekle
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


// ACT-09: Üçüncü Şahıs Düzenleme Modal (AddThirdPartyModal ile aynı alanlar, PUT /third-parties/:id)
interface EditThirdPartyModalProps {
  thirdParty: ThirdParty;
  onClose: () => void;
  onSaved: () => void;
}

function EditThirdPartyModal({ thirdParty, onClose, onSaved }: EditThirdPartyModalProps) {
  const [saving, setSaving] = useState(false);
  const [formData, setFormData] = useState({
    type: thirdParty.type,
    name: thirdParty.name,
    identityNo: thirdParty.identityNo || "",
    address: thirdParty.address || "",
    city: thirdParty.city || "",
    phone: thirdParty.phone || "",
    email: thirdParty.email || "",
    kepAddress: thirdParty.kepAddress || "",
    relationDesc: thirdParty.relationDesc || "",
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!formData.name.trim()) {
      alert("Lütfen üçüncü şahıs adını girin");
      return;
    }

    try {
      setSaving(true);
      await api.put(`/third-parties/${thirdParty.id}`, formData);
      onSaved();
    } catch (err: any) {
      alert(err.response?.data?.message || err.message || "Üçüncü şahıs güncellenemedi");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between p-4 border-b">
          <h3 className="font-semibold text-lg">Üçüncü Şahsı Düzenle</h3>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          <div>
            <label className="block text-sm font-medium mb-2">Üçüncü Şahıs Türü</label>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {Object.entries(ThirdPartyTypeLabels).map(([type, label]) => {
                const Icon = ThirdPartyTypeIcons[type as ThirdPartyType];
                return (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setFormData({ ...formData, type: type as ThirdPartyType })}
                    className={`p-3 rounded-lg border text-center transition-all ${
                      formData.type === type
                        ? "border-indigo-500 bg-indigo-50 text-indigo-700"
                        : "border-gray-200 hover:border-gray-300"
                    }`}
                  >
                    <Icon className="h-5 w-5 mx-auto mb-1" />
                    <span className="text-xs">{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">Ad/Ünvan *</label>
            <input
              type="text"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              required
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">VKN / TCKN</label>
            <input
              type="text"
              value={formData.identityNo}
              onChange={(e) => setFormData({ ...formData, identityNo: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">Adres</label>
            <textarea
              value={formData.address}
              onChange={(e) => setFormData({ ...formData, address: e.target.value })}
              rows={2}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">İl</label>
            <input
              type="text"
              value={formData.city}
              onChange={(e) => setFormData({ ...formData, city: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium mb-1">Telefon</label>
              <input
                type="tel"
                value={formData.phone}
                onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">E-posta</label>
              <input
                type="email"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">KEP Adresi</label>
            <input
              type="text"
              value={formData.kepAddress}
              onChange={(e) => setFormData({ ...formData, kepAddress: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">İlişki Açıklaması</label>
            <input
              type="text"
              value={formData.relationDesc}
              onChange={(e) => setFormData({ ...formData, relationDesc: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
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


// OCR ile Dış Dosya Tarama Bileşeni
interface ExternalCaseOcrScannerProps {
  onScanComplete: (data: OcrExternalCaseResult) => void;
}

interface OcrExternalCaseResult {
  externalOffice?: string;
  externalCaseNo?: string;
  counterpartyName?: string;
  claimAmount?: number;
  claimCurrency?: string;
  attachmentDate?: string;
  documentType?: string;
  confidence?: number;
}

function ExternalCaseOcrScanner({ onScanComplete }: ExternalCaseOcrScannerProps) {
  const [scanning, setScanning] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      setScanning(true);
      
      const formData = new FormData();
      formData.append("file", file);

      const res = await api.post("/ocr/scan-external-case", formData, {
        headers: { "Content-Type": "multipart/form-data" },
      });

      if (res.data?.success && res.data?.data) {
        const data = res.data.data;
        onScanComplete({
          externalOffice: data.externalOffice,
          externalCaseNo: data.externalCaseNo,
          counterpartyName: data.counterpartyName,
          claimAmount: data.claimAmount,
          claimCurrency: data.claimCurrency || "TRY",
          attachmentDate: data.attachmentDate,
          documentType: data.documentType,
          confidence: data.confidence,
        });
      } else {
        alert("Belgeden bilgi çıkarılamadı. Lütfen manuel olarak girin.");
      }
    } catch (err: any) {
      console.error("OCR hatası:", err);
      alert(err.response?.data?.message || "Belge taranamadı");
    } finally {
      setScanning(false);
      // Input'u temizle
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  };

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.jpg,.jpeg,.png,.tiff,.tif,.doc,.docx"
        onChange={handleFileSelect}
        className="hidden"
      />
      <button
        type="button"
        onClick={() => fileInputRef.current?.click()}
        disabled={scanning}
        className="px-3 py-1.5 bg-purple-500 text-white text-sm rounded-lg hover:bg-purple-600 disabled:opacity-50 flex items-center gap-1"
      >
        {scanning ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            Taranıyor...
          </>
        ) : (
          <>
            <Scan className="h-4 w-4" />
            Belge Tara
          </>
        )}
      </button>
    </>
  );
}


// Yeni Dış Dosya (Alacak Haczi) Ekleme Modal
interface AddExternalCaseModalProps {
  caseDebtorId: string;
  initialData?: OcrExternalCaseResult | null;
  onClose: () => void;
  onSaved: () => void;
}

function AddExternalCaseModal({ caseDebtorId, initialData, onClose, onSaved }: AddExternalCaseModalProps) {
  const [saving, setSaving] = useState(false);
  const [formData, setFormData] = useState({
    externalOffice: initialData?.externalOffice || "",
    externalCaseNo: initialData?.externalCaseNo || "",
    counterpartyName: initialData?.counterpartyName || "",
    claimAmount: initialData?.claimAmount?.toString() || "",
    claimCurrency: initialData?.claimCurrency || "TRY",
    attachedAt: initialData?.attachmentDate || "",
    notes: "",
  });
  
  // OCR'dan gelen veri varsa bilgi göster
  const hasOcrData = initialData && initialData.confidence;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    if (!formData.externalOffice.trim() || !formData.externalCaseNo.trim()) {
      alert("Lütfen icra dairesi ve dosya numarasını girin");
      return;
    }

    if (!formData.counterpartyName.trim()) {
      alert("Lütfen karşı borçlu adını girin");
      return;
    }

    try {
      setSaving(true);
      const { attachedAt, ...fields } = formData;
      await api.post(`/case-debtors/${caseDebtorId}/external-cases`, {
        ...fields,
        ...(attachedAt ? { attachedAt } : {}), // haciz tarihi bilinmiyorsa gönderilmez
        claimAmount: parseFloat(formData.claimAmount) || 0,
      });
      onSaved();
    } catch (err: any) {
      alert(err.message || "Dış dosya eklenemedi");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b">
          <div>
            <h3 className="font-semibold text-lg">Dış Dosya Ekle (Alacak Haczi)</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Borçlunun alacaklı olduğu icra dosyasını ekleyin
            </p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <X className="h-5 w-5" />
          </button>
        </div>
        
        {/* OCR Bilgisi */}
        {hasOcrData && (
          <div className="mx-4 mt-4 p-3 bg-purple-50 border border-purple-200 rounded-lg">
            <div className="flex items-center gap-2 text-sm text-purple-700">
              <Scan className="h-4 w-4" />
              <span className="font-medium">Belgeden Otomatik Tespit Edildi</span>
              <span className="text-xs bg-purple-200 px-1.5 py-0.5 rounded">
                %{initialData.confidence} güven
              </span>
            </div>
            <p className="text-xs text-purple-600 mt-1">
              Belge türü: {initialData.documentType || "Bilinmiyor"} - Lütfen bilgileri kontrol edin
            </p>
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* İcra Dairesi */}
          <div>
            <label className="block text-sm font-medium mb-1">İcra Dairesi *</label>
            <input
              type="text"
              value={formData.externalOffice}
              onChange={(e) => setFormData({ ...formData, externalOffice: e.target.value })}
              placeholder="Örn: İstanbul 5. İcra Dairesi"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              required
            />
          </div>

          {/* Dosya Numarası */}
          <div>
            <label className="block text-sm font-medium mb-1">Dosya Numarası *</label>
            <input
              type="text"
              value={formData.externalCaseNo}
              onChange={(e) => setFormData({ ...formData, externalCaseNo: e.target.value })}
              placeholder="Örn: 2024/12345"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              required
            />
          </div>

          {/* Karşı Borçlu */}
          <div>
            <label className="block text-sm font-medium mb-1">Karşı Borçlu (Dosyadaki Borçlu) *</label>
            <input
              type="text"
              value={formData.counterpartyName}
              onChange={(e) => setFormData({ ...formData, counterpartyName: e.target.value })}
              placeholder="Borçlunun alacaklı olduğu kişi/kurum"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              required
            />
            <p className="text-xs text-muted-foreground mt-1">
              Bu dosyada borçlumuz alacaklı konumunda, karşı borçlu ise bu kişi/kurumdur
            </p>
          </div>

          {/* Alacak Tutarı ve Para Birimi */}
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="block text-sm font-medium mb-1">Alacak Tutarı</label>
              <input
                type="number"
                value={formData.claimAmount}
                onChange={(e) => setFormData({ ...formData, claimAmount: e.target.value })}
                placeholder="0.00"
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">Para Birimi</label>
              <select
                value={formData.claimCurrency}
                onChange={(e) => setFormData({ ...formData, claimCurrency: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              >
                <option value="TRY">TRY (₺)</option>
                <option value="USD">USD ($)</option>
                <option value="EUR">EUR (€)</option>
              </select>
            </div>
          </div>

          {/* Haciz Tarihi */}
          <div>
            <label className="block text-sm font-medium mb-1">Haciz Tarihi</label>
            <input
              type="date"
              value={formData.attachedAt}
              max={turkeyToday()}
              onChange={(e) => setFormData({ ...formData, attachedAt: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Notlar */}
          <div>
            <label className="block text-sm font-medium mb-1">Notlar</label>
            <textarea
              value={formData.notes}
              onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
              placeholder="Ek bilgiler, sıra, rüçhan notları..."
              rows={2}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
            />
          </div>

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
                <>
                  <Plus className="h-4 w-4" />
                  Ekle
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


// Dış Dosya Düzenleme Modal
interface EditExternalCaseModalProps {
  externalCase: ExternalCase;
  onClose: () => void;
  onSaved: () => void;
}

function EditExternalCaseModal({ externalCase, onClose, onSaved }: EditExternalCaseModalProps) {
  const [saving, setSaving] = useState(false);
  const [formData, setFormData] = useState({
    externalOffice: externalCase.externalOffice,
    externalCaseNo: externalCase.externalCaseNo,
    counterpartyName: externalCase.counterpartyName,
    claimAmount: externalCase.claimAmount.toString(),
    claimCurrency: externalCase.claimCurrency,
    attachedAt: externalCase.attachedAt?.slice(0, 10) ?? "",
    notes: externalCase.notes || "",
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    try {
      setSaving(true);
      await api.put(`/external-cases/${externalCase.id}`, {
        ...formData,
        attachedAt: formData.attachedAt || null, // boş alan kayıtlı tarihi siler
        claimAmount: parseFloat(formData.claimAmount) || 0,
      });
      onSaved();
    } catch (err: any) {
      alert(err.message || "Dış dosya güncellenemedi");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b">
          <div>
            <h3 className="font-semibold text-lg">Dış Dosya Düzenle</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              {externalCase.externalCaseNo}
            </p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* İcra Dairesi */}
          <div>
            <label className="block text-sm font-medium mb-1">İcra Dairesi</label>
            <input
              type="text"
              value={formData.externalOffice}
              onChange={(e) => setFormData({ ...formData, externalOffice: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Dosya Numarası */}
          <div>
            <label className="block text-sm font-medium mb-1">Dosya Numarası</label>
            <input
              type="text"
              value={formData.externalCaseNo}
              onChange={(e) => setFormData({ ...formData, externalCaseNo: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Karşı Borçlu */}
          <div>
            <label className="block text-sm font-medium mb-1">Karşı Borçlu</label>
            <input
              type="text"
              value={formData.counterpartyName}
              onChange={(e) => setFormData({ ...formData, counterpartyName: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Alacak Tutarı */}
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="block text-sm font-medium mb-1">Alacak Tutarı</label>
              <input
                type="number"
                value={formData.claimAmount}
                onChange={(e) => setFormData({ ...formData, claimAmount: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">Para Birimi</label>
              <select
                value={formData.claimCurrency}
                onChange={(e) => setFormData({ ...formData, claimCurrency: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
              >
                <option value="TRY">TRY (₺)</option>
                <option value="USD">USD ($)</option>
                <option value="EUR">EUR (€)</option>
              </select>
            </div>
          </div>

          {/* Haciz Tarihi */}
          <div>
            <label className="block text-sm font-medium mb-1">Haciz Tarihi</label>
            <input
              type="date"
              value={formData.attachedAt}
              max={turkeyToday()}
              onChange={(e) => setFormData({ ...formData, attachedAt: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Notlar */}
          <div>
            <label className="block text-sm font-medium mb-1">Notlar</label>
            <textarea
              value={formData.notes}
              onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
              rows={2}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
            />
          </div>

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


// Tahsilat Ekleme Modal
interface AddCollectionModalProps {
  externalCase: ExternalCase;
  onClose: () => void;
  onSaved: () => void;
}

function AddCollectionModal({ externalCase, onClose, onSaved }: AddCollectionModalProps) {
  // PR-1: kanonik guarded-edge tüketicisi (case-status ile aynı hook).
  const { run: runGuarded, modal: guardedModal } = useGuardedAction();
  const [saving, setSaving] = useState(false);
  const [formData, setFormData] = useState({
    amount: "",
    date: new Date().toISOString().split("T")[0],
    notes: "",
  });

  const remainingAmount = externalCase.claimAmount - (externalCase.receivedAmount || 0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    const amount = parseFloat(formData.amount);
    if (!amount || amount <= 0) {
      alert("Lütfen geçerli bir tutar girin");
      return;
    }

    if (amount > remainingAmount) {
      alert(`Tahsilat tutarı kalan tutardan (${externalAmount(remainingAmount, externalCase.claimCurrency)}) fazla olamaz`);
      return;
    }

    // Soru 25-A: teminat ödeme olarak yazılmaz
    const notDeposit = confirmNotSecurityDeposit(formData.notes, externalCase.externalOffice, externalCase.externalCaseNo, externalCase.counterpartyName);
    if (!notDeposit) return;

    try {
      setSaving(true);
      // PR-1: guarded-edge tüketicisi. CONFIRM_REQUIRED zarfı HTTP 200 ile döner (hata DEĞİL);
      // önceden yanıt hiç incelenmeden onSaved() çağrılıyordu → tahsilat oluşmadan yalancı başarı.
      const outcome = await runGuarded((confirmation) =>
        api.post(`/external-cases/${externalCase.id}/collection`, {
          amount,
          date: formData.date,
          notes: formData.notes,
          ...notDeposit,
          confirmationToken: confirmation?.token,
        }),
      );

      if (outcome.status === "cancelled") return; // tahsilat EKLENMEDİ
      if (outcome.status === "approval_pending") {
        alert(
          outcome.envelope.message ||
            "İşlem onay talebine yönlendirildi; tahsilat henüz eklenmedi.",
        );
        return;
      }

      onSaved();
    } catch (err: any) {
      alert(err.message || "Tahsilat eklenemedi");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b">
          <div>
            <h3 className="font-semibold text-lg">Tahsilat Ekle</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              {externalCase.externalCaseNo} - {externalCase.counterpartyName}
            </p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Özet */}
        <div className="p-4 bg-gray-50 border-b">
          <div className="grid grid-cols-3 gap-3 text-center text-sm">
            <div>
              <p className="text-gray-500">Toplam Alacak</p>
              <p className="font-semibold">
                {externalAmount(externalCase.claimAmount, externalCase.claimCurrency)}
              </p>
            </div>
            <div>
              <p className="text-emerald-600">Tahsil Edilen</p>
              <p className="font-semibold text-emerald-700">
                {externalAmount(externalCase.receivedAmount, externalCase.claimCurrency)}
              </p>
            </div>
            <div>
              <p className="text-amber-600">Kalan</p>
              <p className="font-semibold text-amber-700">
                {externalAmount(remainingAmount, externalCase.claimCurrency)}
              </p>
            </div>
          </div>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* Tutar */}
          <div>
            <label className="block text-sm font-medium mb-1">Tahsilat Tutarı *</label>
            <div className="relative">
              <input
                type="number"
                value={formData.amount}
                onChange={(e) => setFormData({ ...formData, amount: e.target.value })}
                placeholder="0.00"
                className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 pr-12"
                required
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-500">
                {externalCase.claimCurrency === "TRY" ? "₺" : externalCase.claimCurrency}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setFormData({ ...formData, amount: remainingAmount.toString() })}
              className="text-xs text-indigo-600 hover:text-indigo-800 mt-1"
            >
              Tamamını tahsil et ({externalAmount(remainingAmount, externalCase.claimCurrency)})
            </button>
          </div>

          {/* Tarih */}
          <div>
            <label className="block text-sm font-medium mb-1">Tahsilat Tarihi</label>
            <input
              type="date"
              value={formData.date}
              onChange={(e) => setFormData({ ...formData, date: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Notlar */}
          <div>
            <label className="block text-sm font-medium mb-1">Notlar</label>
            <textarea
              value={formData.notes}
              onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
              placeholder="Tahsilat açıklaması..."
              rows={2}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500 resize-none"
            />
          </div>

          {/* Butonlar */}
          <div className="flex gap-2 pt-2">
            <button
              type="submit"
              disabled={saving}
              className="flex-1 px-4 py-2.5 bg-emerald-500 text-white rounded-lg hover:bg-emerald-600 disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Kaydediliyor...
                </>
              ) : (
                <>
                  <Banknote className="h-4 w-4" />
                  Tahsilat Ekle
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
      {guardedModal}
    </>
  );
}


// DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: Manuel Durum Geçişi Modal.
// Yalnız backend'in allowedManualTransitions ile döndürdüğü hedefler sunulur —
// canonical transition matrix burada bağımsız olarak kopyalanmaz/icat edilmez.
interface TransitionExternalCaseModalProps {
  externalCase: ExternalCase;
  onClose: () => void;
  onSaved: () => void;
}

function TransitionExternalCaseModal({ externalCase, onClose, onSaved }: TransitionExternalCaseModalProps) {
  const allowedTargets = externalCase.allowedManualTransitions ?? [];
  const [saving, setSaving] = useState(false);
  const [targetStatus, setTargetStatus] = useState<ExternalCaseAttachmentStatus | "">(
    allowedTargets.length === 1 ? allowedTargets[0] : ""
  );
  const [externalReference, setExternalReference] = useState("");
  const [statusOccurredAt, setStatusOccurredAt] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return; // double-submit engeli

    if (!targetStatus) {
      alert("Lütfen hedef durumu seçin");
      return;
    }
    if (!externalReference.trim()) {
      alert("Kanıt/belge referansı zorunludur");
      return;
    }
    if (!statusOccurredAt) {
      alert("Gerçekleşme tarihi zorunludur");
      return;
    }

    try {
      setSaving(true);
      await api.post(`/external-cases/${externalCase.id}/transition-status`, {
        // DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: CAS guard — sunucu
        // gerçek durum bununla uyuşmazsa 409 döner, sessiz overwrite YOK.
        expectedStatus: externalCase.attachmentStatus,
        targetStatus,
        externalReference: externalReference.trim(),
        statusOccurredAt,
      });
      onSaved();
    } catch (err: any) {
      if (err.response?.status === 409) {
        alert("Dosya durumu başka bir işlem tarafından değiştirildi. Liste yenileniyor.");
        onSaved();
        return;
      }
      alert(err.response?.data?.message || err.message || "Durum geçişi yapılamadı");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md">
        <div className="flex items-center justify-between p-4 border-b">
          <div>
            <h3 className="font-semibold text-lg">Dış Dosya Durumunu Geçir</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              {externalCase.externalCaseNo} — {EXTERNAL_CASE_STATUS_LABELS[externalCase.attachmentStatus]}
            </p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          <div>
            <label htmlFor="transition-target-status" className="block text-sm font-medium mb-1">Yeni Durum *</label>
            <select
              id="transition-target-status"
              value={targetStatus}
              onChange={(e) => setTargetStatus(e.target.value as ExternalCaseAttachmentStatus)}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            >
              <option value="">Seçiniz</option>
              {allowedTargets.map((status) => (
                <option key={status} value={status}>
                  {EXTERNAL_CASE_STATUS_LABELS[status]}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="transition-occurred-at" className="block text-sm font-medium mb-1">Gerçekleşme Tarihi *</label>
            <input
              id="transition-occurred-at"
              type="date"
              value={statusOccurredAt}
              onChange={(e) => setStatusOccurredAt(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label htmlFor="transition-external-reference" className="block text-sm font-medium mb-1">Kanıt / Belge Referansı *</label>
            <input
              id="transition-external-reference"
              type="text"
              value={externalReference}
              onChange={(e) => setExternalReference(e.target.value)}
              placeholder="Örn: tutanak no, tebligat referansı"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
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
                  Kaydediliyor...
                </>
              ) : (
                "Durumu Geçir"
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


// DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: Manuel Kapatma Modal —
// yalnız backend'in canManualClose=true dediği durumlarda açılır (lawyer-only,
// staff canEdit=true olsa bile YETKİLİ DEĞİL — bu ayrım backend'de uygulanır).
interface CloseExternalCaseModalProps {
  externalCase: ExternalCase;
  onClose: () => void;
  onSaved: () => void;
}

function CloseExternalCaseModal({ externalCase, onClose, onSaved }: CloseExternalCaseModalProps) {
  const [saving, setSaving] = useState(false);
  const [closureReason, setClosureReason] = useState<ExternalCaseClosureReasonOption | "">("");
  const [externalReference, setExternalReference] = useState("");
  const [statusOccurredAt, setStatusOccurredAt] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return; // double-submit engeli

    if (!closureReason) {
      alert("Lütfen kapatma sebebini seçin");
      return;
    }
    // DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: OTHER seçilirse
    // açıklama/audit note zorunlu (externalReference bu notu taşır).
    if (closureReason === "OTHER" && !externalReference.trim()) {
      alert('"Diğer" seçildiğinde açıklama zorunludur');
      return;
    }

    try {
      setSaving(true);
      await api.post(`/external-cases/${externalCase.id}/close`, {
        expectedStatus: externalCase.attachmentStatus,
        closureReason,
        externalReference: externalReference.trim() || undefined,
        statusOccurredAt: statusOccurredAt || undefined,
      });
      onSaved();
    } catch (err: any) {
      if (err.response?.status === 409) {
        alert("Dosya durumu başka bir işlem tarafından değiştirildi. Liste yenileniyor.");
        onSaved();
        return;
      }
      alert(err.response?.data?.message || err.message || "Dosya kapatılamadı");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md">
        <div className="flex items-center justify-between p-4 border-b">
          <div>
            <h3 className="font-semibold text-lg">Dış Dosyayı Manuel Kapat</h3>
            <p className="text-xs text-muted-foreground mt-0.5">{externalCase.externalCaseNo}</p>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded-lg">
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          <div>
            <label htmlFor="close-reason" className="block text-sm font-medium mb-1">Kapatma Sebebi *</label>
            <select
              id="close-reason"
              value={closureReason}
              onChange={(e) => setClosureReason(e.target.value as ExternalCaseClosureReasonOption)}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            >
              <option value="">Seçiniz</option>
              {(Object.keys(EXTERNAL_CASE_CLOSURE_REASON_LABELS) as ExternalCaseClosureReasonOption[]).map((reason) => (
                <option key={reason} value={reason}>
                  {EXTERNAL_CASE_CLOSURE_REASON_LABELS[reason]}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="close-external-reference" className="block text-sm font-medium mb-1">
              Açıklama / Kanıt Referansı {closureReason === "OTHER" ? "*" : ""}
            </label>
            <input
              id="close-external-reference"
              type="text"
              value={externalReference}
              onChange={(e) => setExternalReference(e.target.value)}
              placeholder="Örn: gerekçe, tutanak no"
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label htmlFor="close-occurred-at" className="block text-sm font-medium mb-1">Gerçekleşme Tarihi</label>
            <input
              id="close-occurred-at"
              type="date"
              value={statusOccurredAt}
              onChange={(e) => setStatusOccurredAt(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div className="flex gap-2 pt-2">
            <button
              type="submit"
              disabled={saving}
              className="flex-1 px-4 py-2.5 bg-gray-700 text-white rounded-lg hover:bg-gray-800 disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Kaydediliyor...
                </>
              ) : (
                "Dosyayı Kapat"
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

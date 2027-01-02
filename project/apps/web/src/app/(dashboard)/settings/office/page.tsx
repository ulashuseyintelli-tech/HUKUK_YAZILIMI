"use client";

import { useState, useEffect, useCallback, useRef, Suspense } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { Building2, Users, Plus, Pencil, Trash2, Check, X, Star, CreditCard, Loader2, Mail, MessageSquare, GripVertical, Clock, ChevronRight, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { AbsenceDialog } from "./absence-dialog";
import { DepartureDialog } from "./departure-dialog";
import { sanitizeLawyerIbanPayload } from "@/lib/lawyer-iban-payload";
import { buildBankAccountCreatePayload, buildBankAccountUpdatePayload } from "@/lib/bank-account-payload";
import { buildLawyerUpdatePayload } from "@/lib/lawyer-update-payload";
import { ActionError } from "@/components/ui/action-error";
import { toActionErrorMessage } from "@/lib/action-error";
import { runMutation, runRefreshOnly } from "@/lib/mutation-outcome";
import { LawyerReactivation } from "./lawyer-reactivation";
import { PassiveStaff, type HistoryView, type OpenHistory } from "./passive-history";
import { lawyerCreationReviewMessage, readOnLeave, type DepartureCard } from "@/lib/office-lifecycle-api";
import { classifyLawyerDeactivationFailure } from "@/lib/lawyer-deactivation";
import {
  classifyStaffReactivationFailure,
  reactivationResultMessage,
  readStaffReactivationReview,
  STAFF_REACTIVATION_REVIEW_FALLBACK,
  type StaffReactivationReview,
  type StaffReactivationValues,
} from "@/lib/staff-reactivation";
import { StaffReactivationDialog, type StaffReactivationOutcome } from "@/components/settings/staff-reactivation-dialog";
// O-5b: yeniden etkinleştirilmiş personelin KAPALI giriş hesabını yönetici gözden geçirmesiyle açma (F01 + güncel ADMIN).
import { StaffAccountReopenDialog } from "@/components/settings/staff-account-reopen-dialog";
import { StaffAccountReopenCard } from "@/components/settings/staff-account-reopen-card";
import { LawyerAccountReopenCard } from "@/components/settings/lawyer-account-reopen-card"; // K-EK-10
import { useKeyedSubmitLock } from "@/lib/use-submit-lock";
import { SettingsSection, WorkbenchHeader, SettingsDrawer, CollectionHeader } from "@/components/settings/settings-shell";
import { PersonAccessInviteCard } from "@/components/settings/person-access-invite-card";
import { WorkScopePermissionCard } from "@/components/settings/work-scope-permission-card"; // F02-B-1: büro geneli görünüm izinleri (ADMIN)
import { AccountCardLinkCard } from "@/components/settings/account-card-link-card"; // F02 K-A1 B-1: kartsız hesabı karta bağlama (ADMIN)
import { DefaultTemplatesCard } from "@/components/message/DefaultTemplatesCard"; // F07 K17: eksik ileti şablonlarını yükleme
import { PasswordInput } from "@/components/ui/PasswordInput";
import { LawyerDefaultPermissionsBadge, LawyerDefaultPermissionsStatusBlock } from "@/components/settings/lawyer-default-permissions-status";
import {
  defaultPermissionsFormValue,
  parseLawyerDefaultPermissionsStatuses,
  type LawyerDefaultPermissionsStatus,
} from "@/lib/lawyer-default-permissions-status";
import {
  OFFICE_DELEGATE_LABEL,
  OFFICE_DELEGATE_SCOPE_CHANGE_NOTE,
  OFFICE_DELEGATE_SCOPE_INTRO,
  OFFICE_DELEGATE_SCOPE_ITEMS,
} from "@/lib/office-delegate-scope";

// Okuma yüzeyi (owner kararı 2026-10-03, madde 6): hesap kimliği + varsayılan bilgisi + MASKELİ IBAN. Banka adı / şube /
// hesap sahibi okuma yüzeyinde YOKTUR (undefined = bilinmiyor, boş değil).
interface BankAccount { id?: string; officeId?: string; bankName?: string; branchName?: string | null; iban?: string; accountName?: string | null; isDefault: boolean; }
/** Satır başlığı: banka adı bilinmiyorsa maskeli IBAN, o da yoksa genel ad. */
const bankAccountTitle = (acc: Pick<BankAccount, "bankName" | "iban">): string => acc.bankName || acc.iban || "Banka hesabı";
/**
 * Kimliği okunamayan satır düzenlenemez / silinemez: kimliksiz istek (`DELETE …/undefined`) ve kimliksiz "Düzenle" →
 * oluşturma dalı ASLA çıkmaz. Düğmeler baştan kapalıdır (neden satırda görünür); işleyiciler ikinci savunmadır.
 */
const hasBankAccountId = (acc: { id?: unknown }): boolean => typeof acc.id === "string" && acc.id.trim() !== "";
const BANK_ROW_UNREADABLE_REASON = "Hesap kimliği okunamadı; bu satır düzenlenemez ve silinemez. Sayfayı yenileyip tekrar deneyin.";
/**
 * FINAL-R01 B14: düzenleme formunun açıldığı andaki kart sürümü (okunan satırın `updatedAt` metni). Kayıtta
 * `expectedUpdatedAt` olarak gider; kart o andan sonra değiştiyse sunucu 409 döner ve hiçbir alan yazılmaz. Satırda
 * sürüm yoksa alan hiç gönderilmez. Sürüm YALNIZ formun açıldığı satırdan okunur: 409 sonrası yenilenen listeden
 * alınmaz, yoksa bayat form değerleri güncel sürümle gidip başka yöneticinin değişikliğini sessizce ezerdi.
 */
const cardVersion = (row: unknown): { expectedUpdatedAt?: string } => {
  const value = (row as { updatedAt?: unknown } | null)?.updatedAt;
  return typeof value === "string" && value ? { expectedUpdatedAt: value } : {};
};
const staleCardMessage = (card: "Avukat" | "Personel") =>
  `${card} kartı siz formu açtıktan sonra değişti; kaydınız yazılmadı. Formu kapatıp güncel kartı listeden yeniden açın.`;
// FINAL-R01 K2-01: avukat listesi bu alanları hiç taşımaz; formda boş görünürler ve araya giren değişiklikleri
// karşılaştırmayla ANLAŞILAMAZ. Bu alanlardan biri yazılıyorsa kayıt, formun açıldığı andaki sürümle gönderilir.
const LAWYER_FIELDS_ABSENT_FROM_LIST = ["tckn", "vergiNo", "iban", "bankName", "branchName"] as const;
const lawyerCardVersion = (row: unknown, payload: Record<string, unknown>) => {
  const openedUpdatedAt = (row as { openedUpdatedAt?: string } | null)?.openedUpdatedAt;
  const writesUnseenField = LAWYER_FIELDS_ABSENT_FROM_LIST.some((field) => field in payload);
  return cardVersion(writesUnseenField && openedUpdatedAt ? { updatedAt: openedUpdatedAt } : row);
};
/**
 * Düzenleme formunun başlangıç değerleri (kart satırından). Modal formu bununla kurar; FINAL-R01 K-02 sürüm yenilemesi de
 * yenilenen satırın, formun açıldığı andaki değerlerle AYNI formu verip vermediğini bununla ölçer.
 */
const staffFormFrom = (staff: any) => ({
  firstName: staff?.firstName || "", lastName: staff?.lastName || "", tckn: staff?.tckn || "",
  email: staff?.email || "", phone: staff?.phone || "", staffType: staff?.staffType || "DIGER",
  mobilePhone: staff?.mobilePhone || "", whatsappPhone: staff?.whatsappPhone || "",
  canCreateCase: staff?.canCreateCase || false, canEditCase: staff?.canEditCase || false,
  canGenerateDocuments: staff?.canGenerateDocuments || false, canApproveDocuments: staff?.canApproveDocuments || false,
  canSeeFinance: staff?.canSeeFinance || false, canApproveFinance: staff?.canApproveFinance || false,
  canPrepareCollectionDisposition: staff?.canPrepareCollectionDisposition || false,
  isDefaultForNewCases: staff?.isDefaultForNewCases || false,
});
const lawyerFormFrom = (lawyer: any, permissionStatus: LawyerDefaultPermissionsStatus | null) => ({
  name: lawyer?.name || "", surname: lawyer?.surname || "", tckn: lawyer?.tckn || "",
  title: lawyer?.title || "", barNumber: lawyer?.barNumber || "", barCity: lawyer?.barCity || "",
  vergiNo: lawyer?.vergiNo || "", email: lawyer?.email || "", phone: lawyer?.phone || "",
  mobilePhone: lawyer?.mobilePhone || "", whatsappPhone: lawyer?.whatsappPhone || "",
  fax: lawyer?.fax || "", address: lawyer?.address || "",
  bankName: lawyer?.bankName || "", branchName: lawyer?.branchName || "", iban: lawyer?.iban || "",
  role: lawyer?.role || "EMPLOYEE", canSign: lawyer?.canSign || false,
  canAppearInUyap: lawyer?.canAppearInUyap || false, isDefaultForNewCases: lawyer?.isDefaultForNewCases || false,
  // Yeni alanlar
  lawyerRank: lawyer?.lawyerRank || "LAWYER",
  permissionsLocked: lawyer?.permissionsLocked || false,
  canModifyOtherPermissions: lawyer?.canModifyOtherPermissions || false,
  // K1-4b: Office Approval delegation flag (yalniz duzenleme modunda anlamli; create DTO'su kabul etmiyor)
  canApproveOfficeActions: lawyer?.canApproveOfficeActions || false,
  // Varsayılan yetkiler. K3-L KP-9: kayıtlı değer biliniyorsa işaretler ONU gösterir (okuma yanıtı alanı taşımadığı
  // için form eskiden hep aşağıdaki sabit yedeği gösteriyordu); bilinmiyorsa ya da kayıt yoksa yedek kullanılır.
  defaultPermissions: defaultPermissionsFormValue(permissionStatus, lawyer?.defaultPermissions || {
    canEditCase: true,
    canGenerateDocs: true,
    canSyncUYAP: false,
    canViewFinance: true,
    canEditFinance: false,
    canChangeStatus: false,
    canEditParties: false,
  }),
});
interface Lawyer { 
  id: string; 
  name: string; 
  surname: string; 
  tckn?: string; 
  barNumber?: string; 
  barCity?: string; 
  email?: string; 
  phone?: string; 
  fax?: string;
  address?: string;
  bankName?: string;
  branchName?: string;
  iban?: string;
  vergiNo?: string;
  title?: string;
  role: "OWNER" | "PARTNER" | "EMPLOYEE" | "INTERN"; 
  lawyerRank?: "PARTNER" | "MANAGER" | "AUTHORIZED" | "LAWYER" | "INTERN";
  defaultPermissions?: {
    canEditCase?: boolean;
    canGenerateDocs?: boolean;
    canSyncUYAP?: boolean;
    canViewFinance?: boolean;
    canEditFinance?: boolean;
    canChangeStatus?: boolean;
    canEditParties?: boolean;
  };
  permissionsLocked?: boolean;
  canModifyOtherPermissions?: boolean;
  canSign: boolean; 
  canAppearInUyap: boolean; 
  isDefaultForNewCases: boolean; 
  isActive: boolean; 
}
interface Office { id: string; name: string; address?: string; city?: string; district?: string; phone?: string; fax?: string; email?: string; barAssociation?: string; bankAccounts: BankAccount[]; lawyers: Lawyer[]; smtpHost?: string; smtpPort?: number; smtpUser?: string; smtpPass?: string; smtpSecure?: boolean; smtpFromName?: string; smtpFromEmail?: string; }
interface StaffMember { id: string; firstName: string; lastName: string; tckn?: string; email?: string; phone?: string; staffType: string; canCreateCase: boolean; canEditCase: boolean; canGenerateDocuments: boolean; canApproveDocuments: boolean; canSeeFinance: boolean; canApproveFinance: boolean; canPrepareCollectionDisposition: boolean; isActive: boolean; isDefaultForNewCases?: boolean; }
interface SmtpSettings { smtpHost?: string; smtpPort?: number; smtpUser?: string; smtpPass?: string; smtpSecure?: boolean; smtpFromName?: string; smtpFromEmail?: string; }

const STAFF_TYPES = [
  { value: "STAJYER_AVUKAT", label: "Stajyer Av.", color: "bg-blue-100 text-blue-700" },
  { value: "OFIS_KATIBI", label: "Ofis Katibi", color: "bg-green-100 text-green-700" },
  { value: "ADLI_KATIP", label: "Adli Katip", color: "bg-yellow-100 text-yellow-700" },
  { value: "SEKRETER", label: "Sekreter", color: "bg-pink-100 text-pink-700" },
  { value: "MUHASEBE", label: "Muhasebe", color: "bg-orange-100 text-orange-700" },
  { value: "ARSIV", label: "Arşiv", color: "bg-gray-100 text-gray-700" },
  { value: "DIGER", label: "Diğer", color: "bg-gray-100 text-gray-700" },
];

const TITLE_OPTIONS = [
  { value: "", label: "Otomatik" }, { value: "Av.", label: "Av." }, { value: "Stj. Av.", label: "Stj. Av." },
  { value: "Huk. Müş.", label: "Huk. Müş." }, { value: "İcra Kat.", label: "İcra Kat." },
];

const OFFICE_SECTIONS = ["office", "bank", "lawyers", "staff", "smtp", "sms", "greeting", "escalation"] as const;
type OfficeSection = (typeof OFFICE_SECTIONS)[number];

// OFF-INV-09 (deny ≠ empty): sayfanın her bağımsız okuması AYRI izlenir.
//  - loading: ilk okuma sürüyor (ya da "Tekrar dene" sürüyor)
//  - ready  : okuma BAŞARILI — boş sonuç da buna dahildir ("Hesap yok" gerçek bir durumdur)
//  - denied : sunucu 403 verdi (okuma yetkisi yok) — "boş kayıt" DEĞİLDİR
//  - error  : yetki dışı hata (ağ, 5xx...) — geçicidir, "Tekrar dene" sunulur
// Yazma yüzeyleri (Ekle / Düzenle / Kaydet) yalnız ilgili okuma `ready` iken açıktır: okunamayan alanın
// form ön-değeri ("", 587...) kayıtlı ayar sanılıp sunucuya geri YAZILAMAZ.
type ReadKey = "office" | "staff" | "smtp" | "sms" | "greeting" | "escalation";
type ReadState = "loading" | "ready" | "denied" | "error";
const INITIAL_READ_STATE: Record<ReadKey, ReadState> = {
  office: "loading", staff: "loading", smtp: "loading", sms: "loading", greeting: "loading", escalation: "loading",
};
// Çekmece bölümü → onu besleyen okuma. bank / lawyers aynı `GET /office` yanıtından gelir.
const SECTION_READ_KEY: Record<OfficeSection, ReadKey> = {
  office: "office", bank: "office", lawyers: "office", staff: "staff",
  smtp: "smtp", sms: "sms", greeting: "greeting", escalation: "escalation",
};
function managerContinuityMessage(code?: string): string | undefined {
  if (code === "LAST_ACTIVE_PARTNER") {
    return "Büronun son etkin ortak avukatı korunmalıdır. Önce başka bir ortak avukata giriş erişimi sağlayın.";
  }
  if (code === "LAST_ACTIVE_ADMIN") {
    return "Büronun son etkin yönetici hesabı korunmalıdır. Önce başka bir yönetici hesabını etkinleştirin.";
  }
  // S39 (owner 31.12.2026): mali yetki taşıyan kişinin yetki alanları ve hesabı yalnız mali yetki sahibinindir.
  if (code === "FINANCE_AUTHORITY_ACCOUNT_PROTECTED") {
    return "Bu kişi mali yetki taşıyor. Rütbe, görev, izin, TCKN ve hesap durumunu yalnız büronun mali yetki sahibi değiştirebilir. Hiçbir değişiklik kaydedilmedi.";
  }
  if (code === "APPROVAL_IDENTITY_PROTECTED") {
    return "Giriş hesabı olan kişinin TCKN bilgisi mali onayda iki ayrı kişi şartını belirler; yalnız büronun mali yetki sahibi değiştirebilir. Hiçbir değişiklik kaydedilmedi.";
  }
  if (code === "FINANCE_MANAGER_ACCOUNT_PROTECTED") {
    return "Bu kişi büronun mali yetki sahibi; hesabı ekrandan kapatılamaz. Kayıt değişmedi.";
  }
}

/** S39: gönderim ayarı yalnız mali yetki sahibinindir; form dolu görünür ama kilitlidir ve nedeni yazılıdır. */
const MESSAGING_LOCKED_REASON = "Gönderim ayarlarını yalnız büronun mali yetki sahibi değiştirebilir; yönetici olmak yetmez. Ayarlar yalnız görüntülenir.";
const messagingDenied = (e: unknown, fallback: string): string =>
  (e as { body?: { code?: string } } | null)?.body?.code === "FINANCE_MANAGER_REQUIRED_FOR_MESSAGING" ? "Yalnız büronun mali yetki sahibi değiştirebilir." : fallback;
const MessagingLockedNotice = () => <p role="status" data-testid="messaging-locked" className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900">{MESSAGING_LOCKED_REASON}</p>;

const isDeniedError = (e: unknown): boolean => {
  const err = e as { status?: number; response?: { status?: number } } | null | undefined;
  return err?.status === 403 || err?.response?.status === 403;
};

/** Okunamayan bölümün yerine geçer: yetki reddi ile geçici hata AYRI metin taşır; yalnız geçici hatada "Tekrar dene" vardır. */
function ReadNotice({ state, onRetry, className = "" }: { state: ReadState; onRetry: () => void; className?: string }) {
  if (state === "ready") return null;
  if (state === "loading") {
    return <p role="status" data-testid="read-loading" className={`text-[13px] text-stone-500 ${className}`}>Yükleniyor…</p>;
  }
  if (state === "denied") {
    return <p role="status" data-testid="read-denied" className={`text-[13px] text-stone-600 ${className}`}>Bu bilgiyi görüntüleme yetkiniz yok.</p>;
  }
  return (
    <div role="alert" data-testid="read-error" className={`flex items-start gap-2 text-[13px] text-red-800 ${className}`}>
      <span className="flex-1">Bu bilgi şu an okunamadı. Kayıtlı ayarlarınız değişmedi.</span>
      <button type="button" onClick={onRetry} className="shrink-0 rounded border border-red-300 px-1.5 py-0.5 text-[12px] font-medium hover:bg-red-100">Tekrar dene</button>
    </div>
  );
}

/** Okuması `ready` olmayan özet kartı: tıklanamaz (düzenleme yüzeyi açılmaz), durum metni gösterir. */
function BlockedCard({ icon, title, borderClass, iconBgClass, state, onRetry }: { icon: React.ReactNode; title: string; borderClass: string; iconBgClass: string; state: ReadState; onRetry: () => void }) {
  return (
    <div className={`flex-1 min-w-0 text-left bg-white border ${borderClass} rounded-xl overflow-hidden`} data-testid="blocked-card">
      <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-stone-200 bg-stone-50/60">
        <span className={`inline-flex items-center justify-center w-7 h-7 rounded-lg ${iconBgClass}`}>{icon}</span>
        <span className="text-[14px] font-semibold text-gray-800">{title}</span>
      </div>
      <div className="px-4 py-3"><ReadNotice state={state} onRetry={onRetry} /></div>
    </div>
  );
}

export default function OfficeSettingsPage() {
  return (
    <Suspense fallback={<div className="flex items-center justify-center h-full"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>}>
      <OfficeSettingsInner />
    </Suspense>
  );
}

function useLeaveBadges() {
  const revision = useRef(0);
  const [state, setState] = useState<ReadState>("loading");
  const [asOf, setAsOf] = useState("");
  const [expired, setExpired] = useState(false);
  // Son kesin yanıt yetki reddi miydi? `state` yeniden okuma sürerken "loading" olur; bu değer yeni bir başarıya kadar korunur.
  const [refused, setRefused] = useState(false);
  const [cards, setCards] = useState<Set<string>>(new Set());
  // Ayrılış ve devir kaydını okuyabildiği kart türleri: geçici hatada son bilinen değer korunur, ilk okuma bitmeden boştur.
  const [departureHistory, setDepartureHistory] = useState<DepartureCard["cardType"][]>([]);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    setState("loading");
    try {
      const { people, asOf, departureHistory } = await readOnLeave();
      if (revision.current !== request) return;
      setAsOf(asOf);
      setExpired(false);
      setRefused(false);
      setDepartureHistory(departureHistory);
      setCards(new Set(people.map(p => p.cardType + ":" + p.cardId)));
      setState("ready");
    } catch (error) {
      if (revision.current !== request) return;
      setCards(new Set());
      const status = (error as { status?: number })?.status;
      if (status === 401 || status === 403) { setExpired(status === 401); setRefused(true); }
      setState(status === 401 || status === 403 ? "denied" : "error");
    }
  }, []);
  useEffect(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      ++revision.current;
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);
  const badge = (type: DepartureCard["cardType"], id: string) => state === "ready" && cards.has(type + ":" + id)
    ? <span className="inline-flex shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-950">İzinli</span>
    : null;
  return { badge, state, refresh, asOf, expired, refused, departureHistory };
}

function OfficeSettingsInner() {
  const [office, setOffice] = useState<Office | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // Bölüm bazlı okuma durumu. Ref, state güncellenmeden hemen önce tetiklenen yazma işleyicilerinin de
  // en güncel durumu görmesi içindir; render'ı ref değil state sürer.
  const [readState, setReadStateMap] = useState<Record<ReadKey, ReadState>>(INITIAL_READ_STATE);
  const readStateRef = useRef<Record<ReadKey, ReadState>>(INITIAL_READ_STATE);
  const readTokenRef = useRef<Record<ReadKey, number>>({ office: 0, staff: 0, smtp: 0, sms: 0, greeting: 0, escalation: 0 });
  const pageMountedRef = useRef(true);
  const savedTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    pageMountedRef.current = true;
    return () => {
      pageMountedRef.current = false;
      for (const timer of savedTimersRef.current) clearTimeout(timer);
      savedTimersRef.current.clear();
    };
  }, []);
  const setRead = (key: ReadKey, next: ReadState) => {
    readStateRef.current = { ...readStateRef.current, [key]: next };
    setReadStateMap(readStateRef.current);
  };
  // Yeni (ilk ya da "Tekrar dene") okuma başlatır; eski bir okumanın geç gelen yanıtı bu belirteçle elenir.
  const beginRead = (key: ReadKey): number => {
    const token = ++readTokenRef.current[key];
    setRead(key, "loading");
    return token;
  };
  const isCurrentRead = (key: ReadKey, token: number) => pageMountedRef.current && readTokenRef.current[key] === token;
  const writeBlocked = (key: ReadKey) => readStateRef.current[key] !== "ready";
  const failRead = (key: ReadKey, token: number, e: unknown, message: string) => {
    if (!isCurrentRead(key, token)) return;
    const denied = isDeniedError(e);
    setRead(key, denied ? "denied" : "error");
    // 403 bölümün kendi "yetkiniz yok" durumuyla anlatılır; ham sunucu kodu bantta gösterilmez.
    if (!denied) setLoadError(toActionErrorMessage(e, message));
  };
  // PR-2A1: islem turune gore AYRI hata/stale yuzeyleri — genel band hangi islemin
  // basarisiz oldugunu belirsizlestirirdi.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lawyerActionError, setLawyerActionError] = useState<string | null>(null);
  const [lawyerEditError, setLawyerEditError] = useState<{ id: string; message: string } | null>(null);
  const [bankActionError, setBankActionError] = useState<string | null>(null);
  const [staffActionError, setStaffActionError] = useState<string | null>(null);
  const [staffEditError, setStaffEditError] = useState<{ id: string; message: string } | null>(null);
  // FINAL-R01 K-02: açık kartın sürümü yenilenirken (> 0) kart formunun Kaydet düğmesi kapalıdır.
  const [cardVersionRefreshes, setCardVersionRefreshes] = useState(0);
  const [staffReordering, setStaffReordering] = useState(false);
  const [lawyerStale, setLawyerStale] = useState<string | null>(null);
  const [bankStale, setBankStale] = useState<string | null>(null);
  const [staffStale, setStaffStale] = useState<string | null>(null);
  // Mutation'i KESINLESMIS fakat gorunumu bayat kaynaklar (`lawyer:`/`bank:`/`staff:` onekli).
  // Ilgili kaynagin delete/toggle aksiyonu kapali tutulur; digerleri calismaya devam eder.
  const [staleLockedIds, setStaleLockedIds] = useState<string[]>([]);
  const [refreshingStale, setRefreshingStale] = useState(false);
  const rowLock = useKeyedSubmitLock();
  // O-1: backend devralan isterse açılan seçim. Seçim ve eksik atanmış dosyalar başarısızlıkta KORUNUR;
  // `deactivatingLawyerIds` istek sürerken O avukatın düğmelerini kapatır; avukat başına tutulur çünkü
  // satır kilidi farklı avukatların eşzamanlı isteklerine izin verir (kilit ayrıca çift gönderimi engeller).
  const [lawyerReplacement, setLawyerReplacement] = useState<{ lawyerId: string; selectedId: string; notice: string; missingCaseIds: string[] } | null>(null);
  const [deactivatingLawyerIds, setDeactivatingLawyerIds] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  // Office bölümüne özel belirgin geri bildirim (paylaşılan saved/saving'e dokunmadan)
  const [officeStatus, setOfficeStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [showLawyerModal, setShowLawyerModal] = useState(false);
  const [showBankModal, setShowBankModal] = useState(false);
  const [showStaffModal, setShowStaffModal] = useState(false);
  const [editingLawyer, setEditingLawyer] = useState<Lawyer | null>(null);
  // K3-L KP-9: avukat başına varsayılan dosya yetkisinin durumu (salt okuma). null = okunamadı / bilinmiyor.
  const [lawyerPermissionStatuses, setLawyerPermissionStatuses] = useState<Map<string, LawyerDefaultPermissionsStatus> | null>(null);
  // PR-U1: avukat UPDATE-path benzer-isim review — { candidates, data(yeniden PUT için) }
  const [lawyerSimilar, setLawyerSimilar] = useState<{ candidates: { id: string; name: string }[]; data: any } | null>(null);
  const [editingBank, setEditingBank] = useState<BankAccount | null>(null);
  const [editingStaff, setEditingStaff] = useState<StaffMember | null>(null);
  const [staffList, setStaffList] = useState<StaffMember[]>([]);
  const leave = useLeaveBadges();
  const [absence, setAbsence] = useState<DepartureCard | "mine" | null>(null);
  useEffect(() => {
    if (leave.expired || (leave.state === "denied" && absence && absence !== "mine")) setAbsence(null);
  }, [leave.expired, leave.state, absence]);
  const [departure, setDeparture] = useState<DepartureCard | null>(null);
  // FINAL-R01 D03-e: pasif kartın geçmişi. Personel çekmecesi herkese açık olduğundan giriş OLUMLU büro yetkisi ister:
  // `GET /office` F01 kapılıdır; yetki sonradan düşerse izin durumu okuması reddedilir ve açık pencere kapanır.
  const [history, setHistory] = useState<{ view: HistoryView; card: DepartureCard } | null>(null);
  const historyAllowed = readState.office === "ready" && !leave.refused;
  // Ayrılış ve devir kaydı daha dar yetki ister (avukat kartında doğrudan onay yetkisi); kararı sunucu bildirir.
  const historyClosed = !historyAllowed || (history?.view === "departure" && !leave.departureHistory.includes(history.card.cardType));
  useEffect(() => { if (historyClosed) setHistory(null); }, [historyClosed]);
  const openHistory: OpenHistory = (view, card) => setHistory({ view, card });
  // PR-S: kimliksiz benzer-isim review (personel) — { candidates, data(yeniden POST için form) }
  const [staffSimilar, setStaffSimilar] = useState<{ candidates: { id: string; name: string }[]; data: any } | null>(null);
  // PR-U3: personel UPDATE-path benzer-isim review — 2 buton (güncelle/vazgeç). Create'ten ayrı.
  const [staffUpdateReview, setStaffUpdateReview] = useState<{ candidates: { id: string; name: string }[]; data: any } | null>(null);
  // O-5: aynı kimlikle eklenmek istenen PASİF personel — create yazım yapmaz; yönetici izinleri gözden geçirip ayrıca onaylar.
  const [staffReactivation, setStaffReactivation] = useState<StaffReactivationReview | null>(null);
  // O-5b: O-5 sonucundan açılan hesap açma incelemesi (diyalog açılışta incelemeyi okur; Vazgeç yazmaz).
  const [accountReopenTarget, setAccountReopenTarget] = useState<{ staffId: string; name: string } | null>(null);
  const [officeForm, setOfficeForm] = useState({ name: "", address: "", city: "", district: "", postalCode: "", phone: "", fax: "", email: "", website: "", barAssociation: "", vergiNo: "", vergiDairesi: "", mersisNo: "", kepAddress: "" });
  const [officeInitial, setOfficeInitial] = useState({ name: "", address: "", city: "", district: "", postalCode: "", phone: "", fax: "", email: "", website: "", barAssociation: "", vergiNo: "", vergiDairesi: "", mersisNo: "", kepAddress: "" });
  // Geç gelen okuma yanıtı kullanıcının kaydedilmemiş büro düzenlemesini ezmesin diye son değerler ref'te tutulur.
  const officeFormRef = useRef(officeForm);
  const officeInitialRef = useRef(officeInitial);
  officeFormRef.current = officeForm;
  officeInitialRef.current = officeInitial;
  const [smtpForm, setSmtpForm] = useState<SmtpSettings>({ smtpHost: "", smtpPort: 587, smtpUser: "", smtpPass: "", smtpSecure: false, smtpFromName: "", smtpFromEmail: "" });
  const [smsForm, setSmsForm] = useState({ smsProvider: "", smsApiKey: "", smsApiSecret: "", smsSender: "" });
  const [greetingForm, setGreetingForm] = useState({ autoGreetingEnabled: true, autoGreetingTime: "09:00" });
  const [escalationForm, setEscalationForm] = useState<{ escalationManagerLawyerIds: string[]; escalationFounderLawyerIds: string[]; opReminderDays: number; opFounderDays: number; opRepeatMonths: number; opEmailEnabled: boolean; opSmsEnabled: boolean; opStaffTypes: string[]; escalationTeamLeadLawyerIds: string[]; caseTaskOwnerDays: number; caseTaskTeamLeadDays: number; caseTaskManagerDays: number }>({ escalationManagerLawyerIds: [], escalationFounderLawyerIds: [], opReminderDays: 3, opFounderDays: 6, opRepeatMonths: 3, opEmailEnabled: true, opSmsEnabled: true, opStaffTypes: ["MUHASEBE", "ADLI_KATIP", "SEKRETER"], escalationTeamLeadLawyerIds: [], caseTaskOwnerDays: 2, caseTaskTeamLeadDays: 2, caseTaskManagerDays: 3 });
  // Eskalasyon kartı sağ-altta; üstteki global "Kaydedildi" görünmüyor → karta özel inline geri bildirim
  const [escalationStatus, setEscalationStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  // F-B01-03 (2026-09-06): S2 alıcı listeleri (escalation*LawyerIds) sunucu tarafından explicit field-level
  // permission olmadan GÖNDERİLMEZ. Yalnız yanıtta GELEN liste alanları görünür/düzenlenebilir ve kaydedilir;
  // görünmeyen alan boş listeye çevrilip PUT EDİLMEZ (sunucu gönderilmeyen alanı korur).
  const [escalationRecipientsLoaded, setEscalationRecipientsLoaded] = useState<{ manager: boolean; founder: boolean; teamLead: boolean }>({ manager: false, founder: false, teamLead: false });
  const [testingSmtp, setTestingSmtp] = useState(false);
  const [testingSms, setTestingSms] = useState(false);
  const [smtpTestResult, setSmtpTestResult] = useState<{ success: boolean; message: string } | null>(null);
  // S39: bakan kişi mali yetki sahibi değilse (ya da yönetici değilse) iki gönderim formu da kilitlidir. Bilgi başka nedenle
  // okunamazsa form açık kalır; karar her durumda sunucudadır.
  const [messagingLocked, setMessagingLocked] = useState(false);
  const [smtpSaveStatus, setSmtpSaveStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  useEffect(() => { setSmtpSaveStatus(null); }, [smtpForm]);
  // F03-D1 (OFP-19a): SMS ve tebrik Kaydet sonucu ekranda görünür; önceden hata yalnız konsola yazılıyordu.
  const [smsSaveStatus, setSmsSaveStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  useEffect(() => { setSmsSaveStatus(null); }, [smsForm]);
  const [greetingSaveStatus, setGreetingSaveStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  useEffect(() => { setGreetingSaveStatus(null); }, [greetingForm]);
  const [smsTestResult, setSmsTestResult] = useState<{ status: "verified" | "unverified" | "error"; message: string } | null>(null);
  // ACT-12 (2026-07-05): "Bugün ne gidecek?" önizlemesi — backend GET /greetings/today zaten
  // mevcuttu (findTodayGreetings), FE hiç tüketmiyordu. null = henüz yüklenmedi (loading state).
  const [todayGreetings, setTodayGreetings] = useState<{
    birthdays: any[]; foundingAnniversaries: any[]; poaAnniversaries: any[];
    specialDays: any[]; holidayClients: any[];
  } | null>(null);
  const [sendingGreetingKey, setSendingGreetingKey] = useState<string | null>(null);
  // WSMR-A4-AB-13: eskiden `/greetings/today` hatası yalnız `console.error` ile
  // YUTULUYORDU ve `todayGreetings` TAMAMEN BOŞ dizilerle dolduruluyordu — bu,
  // aşağıdaki render'da "Bugün gönderilecek tebrik yok." (gerçekten-boş) ile
  // AYNI göründüğü için personel gerçek bir okuma arızasını "bugün tebrik yok"
  // sanıp doğum günü/yıldönümü/bayram tebriklerini GÖNDERMEYİ ATLAYABİLİRDİ.
  const [todayGreetingsLoadError, setTodayGreetingsLoadError] = useState<string | null>(null);
  const [todayGreetingsRetrying, setTodayGreetingsRetrying] = useState(false);
  const todayGreetingsIsMountedRef = useRef(true);
  useEffect(() => {
    todayGreetingsIsMountedRef.current = true;
    return () => {
      todayGreetingsIsMountedRef.current = false;
    };
  }, []);
  const todayGreetingsTokenRef = useRef(0);
  const todayGreetingsInFlightRef = useRef(false);

  // ACT-12: `loadOffice`'in ana sırasından ÇIKARILDI — kendi görünür hata/retry'sine
  // sahip, ayrı okuma yolu. `loadOffice` YİNE aynı noktada çağırır (tetikleme
  // noktası DEĞİŞMEDİ, yalnız yutulan hata görünür hale getirildi).
  const loadTodayGreetings = useCallback(async () => {
    if (todayGreetingsInFlightRef.current) return; // çift retry -> tek aktif istek
    todayGreetingsInFlightRef.current = true;
    const token = ++todayGreetingsTokenRef.current;
    try {
      const todayRes = await api.get("/greetings/today");
      if (!todayGreetingsIsMountedRef.current || token !== todayGreetingsTokenRef.current) return; // bayat/unmount
      const d = todayRes?.data;
      if (!d || typeof d !== "object" || Array.isArray(d)) {
        throw new Error("MALFORMED_TODAY_GREETINGS_RESPONSE");
      }
      setTodayGreetings({
        birthdays: Array.isArray(d.birthdays) ? d.birthdays : [],
        foundingAnniversaries: Array.isArray(d.foundingAnniversaries) ? d.foundingAnniversaries : [],
        poaAnniversaries: Array.isArray(d.poaAnniversaries) ? d.poaAnniversaries : [],
        specialDays: Array.isArray(d.specialDays) ? d.specialDays : [],
        holidayClients: Array.isArray(d.holidayClients) ? d.holidayClients : [],
      });
      setTodayGreetingsLoadError(null);
    } catch (e) {
      if (!todayGreetingsIsMountedRef.current || token !== todayGreetingsTokenRef.current) return;
      // todayGreetings BİLEREK dokunulmaz — önceki başarıyla yüklenmiş liste
      // (varsa) SİLİNMEZ; yalnız bayat olduğu bantta görünür olur. Retry
      // YALNIZ bu okumayı tekrar dener.
      setTodayGreetingsLoadError(toActionErrorMessage(e, "Bugünkü tebrikler yüklenemedi."));
    } finally {
      if (token === todayGreetingsTokenRef.current) {
        todayGreetingsInFlightRef.current = false;
      }
    }
  }, []);

  const retryTodayGreetings = useCallback(async () => {
    setTodayGreetingsRetrying(true);
    try {
      await loadTodayGreetings();
    } finally {
      if (todayGreetingsIsMountedRef.current) setTodayGreetingsRetrying(false);
    }
  }, [loadTodayGreetings]);

  // İlk yükleme: bağımsız okumalar AYRI çalışır; biri (örn. GET /office → 403) düşse diğerleri durmaz ve
  // her biri kendi durumunu taşır. Sayfa yükleme göstergesi hepsi sonuçlanana kadar sürer.
  useEffect(() => { loadAll(); }, []);

  const loadAll = async () => {
    try {
      await Promise.all([
        loadOffice({ initial: true }),
        loadStaff({ initial: true }),
        loadSmtp(),
        loadSms(),
        loadMessagingAccess(),
        loadGreeting(),
        loadEscalation(),
      ]);
    } finally { setLoading(false); }
  };

  const retryRead = (key: ReadKey) => {
    setLoadError(null);
    switch (key) {
      case "office": return loadOffice({ initial: true });
      case "staff": return loadStaff({ initial: true });
      case "smtp": void loadMessagingAccess(); return loadSmtp();
      case "sms": void loadMessagingAccess(); return loadSms();
      case "greeting": return loadGreeting();
      case "escalation": return loadEscalation();
    }
  };

  const loadStaff = async (opts?: { propagateError?: boolean; initial?: boolean }) => {
    const token = opts?.initial ? beginRead("staff") : 0;
    try {
      const res = await api.get("/staff");
      if (opts?.initial && !isCurrentRead("staff", token)) return; // bayat / unmount: geç yanıt ezmez
      console.log('Staff API yanıtı:', res.data);
      // isDefaultForNewCases alanı undefined ise false olarak ayarla
      const staffData = (res.data?.data || []).map((s: any) => ({
        ...s,
        isDefaultForNewCases: Boolean(s.isDefaultForNewCases),
      }));
      console.log('İşlenmiş staff verisi:', staffData.map((s: any) => ({ id: s.id, name: s.firstName, isDefault: s.isDefaultForNewCases })));
      setStaffList([...staffData]); // Yeni array referansı oluştur
      if (opts?.initial) setRead("staff", "ready");
      return staffData as StaffMember[];
    } catch (e) {
      // PR-2A1 DEPENDENCY_FIXED: okuma hatasi YUTULMAZ; bos liste gibi gosterilmez.
      if (opts?.initial) {
        failRead("staff", token, e, "Personel listesi yüklenemedi.");
      } else {
        setLoadError(toActionErrorMessage(e, "Personel listesi yüklenemedi."));
      }
      if (opts?.propagateError) throw e;
    }
  };

  // `GET /office` yanıtı: büro bilgileri + banka hesapları + avukatlar. YALNIZ bunları besler; SMTP / SMS / tebrik /
  // eskalasyon artık AYRI okumalardır (aşağıda) — mutation sonrası yenileme (`propagateError`) onların formlarını
  // yeniden doldurup kullanıcının kaydedilmemiş düzenlemesini EZMEZ.
  // `initial`: ilk yükleme ya da "Tekrar dene" — bölüm durumunu (ready / denied / error) yönetir. Yenilemede durum
  // DEĞİŞMEZ: kesinleşmiş bir yazmadan sonra yenileme düşerse mevcut veri "okunamadı"ya çevrilmez (bayat bandı çalışır).
  const loadOffice = async (opts?: { propagateError?: boolean; initial?: boolean }) => {
    const token = opts?.initial ? beginRead("office") : 0;
    try {
      const res = await api.get("/office");
      if (opts?.initial && !isCurrentRead("office", token)) return; // bayat / unmount: geç yanıt ezmez
      setOffice(res.data);
      // K3-L KP-9: varsayılan yetki durumu. Okunamazsa sayfa aynen çalışır; durum "bilinmiyor" kalır (rozet gösterilmez).
      let permissionStatuses: Map<string, LawyerDefaultPermissionsStatus> | null = null;
      try {
        const statusRes = await api.get("/lawyers/default-permissions/status");
        permissionStatuses = parseLawyerDefaultPermissionsStatuses(statusRes?.data);
      } catch {
        permissionStatuses = null;
      }
      setLawyerPermissionStatuses(permissionStatuses);
      const officeInit = {
        name: res.data?.name || "", address: res.data?.address || "", city: res.data?.city || "",
        district: res.data?.district || "", postalCode: res.data?.postalCode || "",
        phone: res.data?.phone || "", fax: res.data?.fax || "", email: res.data?.email || "",
        website: res.data?.website || "", barAssociation: res.data?.barAssociation || "",
        vergiNo: res.data?.vergiNo || "", vergiDairesi: res.data?.vergiDairesi || "",
        mersisNo: res.data?.mersisNo || "", kepAddress: res.data?.kepAddress || "",
      };
      // Kullanıcı büro formunu düzenlemişse (form ≠ son yüklenen/kaydedilen değer) geç gelen yanıt onu EZMEZ.
      if (JSON.stringify(officeFormRef.current) === JSON.stringify(officeInitialRef.current)) setOfficeForm(officeInit);
      setOfficeInitial(officeInit);
      if (opts?.initial) setRead("office", "ready");
      return { lawyers: (res.data?.lawyers ?? []) as Lawyer[], permissionStatuses };
    } catch (e) {
      // PR-2A1 DEPENDENCY_FIXED: okuma hatasi YUTULMAZ; mutation refresh'i olarak
      // cagrildiginda propagate edilir (aksi halde SUCCESS_STALE hic calismaz).
      if (opts?.initial) {
        failRead("office", token, e, "Büro bilgileri yüklenemedi.");
      } else {
        setLoadError(toActionErrorMessage(e, "Büro bilgileri yüklenemedi."));
      }
      if (opts?.propagateError) throw e;
    }
  };

  // SMTP ayarları — ayrı okuma. Okunamadıysa form ön-değeri ("", 587...) kayıtlı ayar gibi gösterilmez ve KAYDEDİLEMEZ.
  const loadSmtp = async () => {
    const token = beginRead("smtp");
    try {
      const smtpRes = await api.get("/office/smtp-settings");
      if (!isCurrentRead("smtp", token)) return;
      setSmtpForm({
        smtpHost: smtpRes.data?.smtpHost || "",
        smtpPort: smtpRes.data?.smtpPort || 587,
        smtpUser: smtpRes.data?.smtpUser || "",
        smtpPass: "", // Şifre gösterilmez
        smtpSecure: smtpRes.data?.smtpSecure || false,
        smtpFromName: smtpRes.data?.smtpFromName || "",
        smtpFromEmail: smtpRes.data?.smtpFromEmail || "",
      });
      setRead("smtp", "ready");
    } catch (e) {
      failRead("smtp", token, e, "Büro bilgileri yüklenemedi.");
    }
  };

  const loadMessagingAccess = async () => {
    try {
      const res = await api.get("/office/view-all-permissions/finance-manager");
      setMessagingLocked(res?.data?.canManage === false);
    } catch (e) {
      setMessagingLocked(isDeniedError(e));
    }
  };

  const loadSms = async () => {
    const token = beginRead("sms");
    try {
      const smsRes = await api.get("/office/sms-settings");
      if (!isCurrentRead("sms", token)) return;
      setSmsForm({
        smsProvider: smsRes.data?.smsProvider || "",
        smsApiKey: "", // Gösterilmez
        smsApiSecret: "", // Gösterilmez
        smsSender: smsRes.data?.smsSender || "",
      });
      setRead("sms", "ready");
    } catch (e) {
      failRead("sms", token, e, "Büro bilgileri yüklenemedi.");
    }
  };

  const loadGreeting = async () => {
    const token = beginRead("greeting");
    try {
      const greetingRes = await api.get("/office/greeting-settings");
      if (!isCurrentRead("greeting", token)) return;
      setGreetingForm({
        autoGreetingEnabled: greetingRes.data?.autoGreetingEnabled ?? true,
        autoGreetingTime: greetingRes.data?.autoGreetingTime || "09:00",
      });
      setRead("greeting", "ready");
      // ACT-12: bugün gönderilecek tebrikler (önizleme) — WSMR-A4-AB-13: ayrı
      // fonksiyona çıkarıldı, hata artık görünür (bkz. loadTodayGreetings). Yalnız tebrik ayarı okunabildiyse sorulur.
      loadTodayGreetings();
    } catch (e) {
      failRead("greeting", token, e, "Büro bilgileri yüklenemedi.");
    }
  };

  const loadEscalation = async () => {
    // F-B01-03: her (yeniden) yüklemede alıcı-listesi bayrakları SIFIRLANIR; yükleme başarısız olursa veya yanıt
    // liste alanı taşımazsa gizli alanlar eski state'ten payload'a GİRMEZ (yalnız taze yanıtta gelen liste kaydedilir).
    setEscalationRecipientsLoaded({ manager: false, founder: false, teamLead: false });
    const token = beginRead("escalation");
    try {
      const escRes = await api.get("/office/escalation-settings");
      if (!isCurrentRead("escalation", token)) return;
      const escData = escRes.data ?? {};
      setEscalationRecipientsLoaded({
        manager: Array.isArray(escData.escalationManagerLawyerIds),
        founder: Array.isArray(escData.escalationFounderLawyerIds),
        teamLead: Array.isArray(escData.escalationTeamLeadLawyerIds),
      });
      setEscalationForm({
        escalationManagerLawyerIds: escRes.data?.escalationManagerLawyerIds || [],
        escalationFounderLawyerIds: escRes.data?.escalationFounderLawyerIds || [],
        opReminderDays: escRes.data?.opReminderDays ?? 3,
        opFounderDays: escRes.data?.opFounderDays ?? 6,
        opRepeatMonths: escRes.data?.opRepeatMonths ?? 3,
        opEmailEnabled: escRes.data?.opEmailEnabled ?? true,
        opSmsEnabled: escRes.data?.opSmsEnabled ?? true,
        opStaffTypes: escRes.data?.opStaffTypes || ["MUHASEBE", "ADLI_KATIP", "SEKRETER"],
        escalationTeamLeadLawyerIds: escRes.data?.escalationTeamLeadLawyerIds || [],
        caseTaskOwnerDays: escRes.data?.caseTaskOwnerDays ?? 2,
        caseTaskTeamLeadDays: escRes.data?.caseTaskTeamLeadDays ?? 2,
        caseTaskManagerDays: escRes.data?.caseTaskManagerDays ?? 3,
      });
      setRead("escalation", "ready");
    } catch (e) {
      failRead("escalation", token, e, "Büro bilgileri yüklenemedi.");
    }
  };

  const showSaved = () => {
    if (!pageMountedRef.current) return;
    setSaved(true);
    const timer = setTimeout(() => {
      savedTimersRef.current.delete(timer);
      if (pageMountedRef.current) setSaved(false);
    }, 2000);
    savedTimersRef.current.add(timer);
  };

  // Stale banttaki tekrar denemesi YALNIZ okuma yolunu calistirir; mutation ASLA tekrarlanmaz.
  const staleRefresh = async (kind: "lawyer" | "bank" | "staff") => {
    setRefreshingStale(true);
    const ok = await runRefreshOnly(() =>
      kind === "staff" ? loadStaff({ propagateError: true }) : loadOffice({ propagateError: true }),
    );
    setRefreshingStale(false);
    if (!ok) return; // band ve kilitli kaynak isaretleri KORUNUR
    if (kind === "lawyer") setLawyerStale(null);
    else if (kind === "bank") setBankStale(null);
    else setStaffStale(null);
    setStaleLockedIds((prev) => prev.filter((k) => !k.startsWith(kind + ":")));
  };

  const handleSaveOffice = async () => {
    if (writeBlocked("office")) return; // okuma başarılı değilse form ön-değeri sunucuya YAZILMAZ
    setSaving(true);
    setOfficeStatus(null); // yeni denemede önceki (özellikle error) temizlenir
    try {
      await api.put("/office", officeForm);
      setOfficeInitial(officeForm);
      showSaved();
      setOfficeStatus({ ok: true, msg: "Kaydedildi" });
      // success 3 sn sonra kaybolur; bu sırada gelen bir error'ı SİLME (yalnız ok ise temizle)
      setTimeout(() => setOfficeStatus((s) => (s?.ok ? null : s)), 3000);
    } catch (e: any) {
      console.error(e);
      setOfficeStatus({ ok: false, msg: e?.response?.data?.message || e?.message || "Kaydedilemedi" });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSmtp = async () => {
    if (writeBlocked("smtp") || messagingLocked) return; // boş görünen alan "mevcut ayarı sil" niyeti DEĞİLDİR
    setSaving(true);
    setSaved(false);
    setSmtpSaveStatus(null);
    setSmtpTestResult(null);
    try {
      const dataToSend = { ...smtpForm };
      if (!dataToSend.smtpPass) delete dataToSend.smtpPass; // Boşsa gönderme
      await api.put("/office/smtp-settings", dataToSend);
      showSaved();
      setSmtpSaveStatus({ ok: true, msg: "Kaydedildi" });
    } catch (e) {
      setSmtpSaveStatus({ ok: false, msg: isDeniedError(e) ? messagingDenied(e, "SMTP ayarlarını kaydetme yetkiniz yok.") : "SMTP ayarları kaydedilemedi." });
    }
    finally { setSaving(false); }
  };

  const handleSaveSms = async () => {
    if (writeBlocked("sms") || messagingLocked) return;
    setSaving(true);
    setSmsSaveStatus(null);
    try {
      const dataToSend = { ...smsForm };
      if (!dataToSend.smsApiKey) delete (dataToSend as any).smsApiKey;
      if (!dataToSend.smsApiSecret) delete (dataToSend as any).smsApiSecret;
      await api.put("/office/sms-settings", dataToSend);
      showSaved();
      setSmsSaveStatus({ ok: true, msg: "Kaydedildi" });
    } catch (e) {
      // Ham sunucu iletisi ekrana / konsola taşınmaz (SMTP ile aynı sözleşme): yalnız yetki reddi ile genel hata ayrılır.
      setSmsSaveStatus({ ok: false, msg: isDeniedError(e) ? messagingDenied(e, "SMS ayarlarını kaydetme yetkiniz yok.") : "SMS ayarları kaydedilemedi." });
    }
    finally { setSaving(false); }
  };

  const handleSaveGreeting = async () => {
    if (writeBlocked("greeting")) return;
    setSaving(true);
    setGreetingSaveStatus(null);
    try {
      await api.put("/office/greeting-settings", greetingForm);
      showSaved();
      setGreetingSaveStatus({ ok: true, msg: "Kaydedildi" });
    } catch (e) {
      setGreetingSaveStatus({ ok: false, msg: isDeniedError(e) ? "Tebrik ayarlarını kaydetme yetkiniz yok." : "Tebrik ayarları kaydedilemedi." });
    }
    finally { setSaving(false); }
  };

  // ACT-12: "Bugün ne gidecek?" önizlemesinden manuel tebrik gönderimi (mevcut POST /greetings/send).
  const handleSendGreeting = async (clientId: string, type: string, specialDayId?: string) => {
    const key = `${clientId}-${type}`;
    setSendingGreetingKey(key);
    try {
      const response = await api.post("/greetings/send", { clientId, type, channel: "EMAIL", specialDayId });
      const results = response.data;
      const confirmed = Array.isArray(results) && results.length === 1 &&
        results[0]?.channel === "EMAIL" && results[0]?.sent === true && results[0]?.success === true &&
        (results[0]?.status === undefined || results[0]?.status === "SENT");
      // Sunucu "gönderilmedi" nedenini yazdıysa (ör. müvekkil pasifleşti) sonuç belirsiz değildir.
      const refusal = Array.isArray(results) && results.length === 1 && results[0]?.status === "FAILED" && results[0]?.sent === false
        ? results[0]?.error : undefined;
      alert(confirmed ? "Tebrik gönderildi." : refusal || "Tebrik gönderimi doğrulanamadı. Bildirim durumunu kontrol edin; otomatik yeniden gönderim yapılmadı.");
    } catch (e: any) {
      alert(e.message || "Tebrik gönderilemedi.");
    } finally {
      setSendingGreetingKey(null);
    }
  };

  const handleSaveEscalation = async () => {
    if (writeBlocked("escalation")) return;
    setSaving(true);
    setEscalationStatus(null);
    try {
      // F-B01-03: yalnız yüklenen (görünen) alıcı listeleri gönderilir; görünmeyen liste alanı payload'a GİRMEZ →
      // sunucu mevcut değeri korur. Açıkça boş liste ([]) yalnız kullanıcı görünen listeyi boşalttığında gider.
      const { escalationManagerLawyerIds, escalationFounderLawyerIds, escalationTeamLeadLawyerIds, ...escalationScalars } = escalationForm;
      const escalationPayload: Record<string, unknown> = {
        ...escalationScalars,
        opReminderDays: Number(escalationForm.opReminderDays),
        opFounderDays: Number(escalationForm.opFounderDays),
        opRepeatMonths: Number(escalationForm.opRepeatMonths),
        caseTaskOwnerDays: Number(escalationForm.caseTaskOwnerDays),
        caseTaskTeamLeadDays: Number(escalationForm.caseTaskTeamLeadDays),
        caseTaskManagerDays: Number(escalationForm.caseTaskManagerDays),
      };
      if (escalationRecipientsLoaded.manager) escalationPayload.escalationManagerLawyerIds = escalationManagerLawyerIds;
      if (escalationRecipientsLoaded.founder) escalationPayload.escalationFounderLawyerIds = escalationFounderLawyerIds;
      if (escalationRecipientsLoaded.teamLead) escalationPayload.escalationTeamLeadLawyerIds = escalationTeamLeadLawyerIds;
      await api.put("/office/escalation-settings", escalationPayload);
      showSaved();
      setEscalationStatus({ ok: true, msg: "✓ Kaydedildi" });
      setTimeout(() => setEscalationStatus((s) => (s?.ok ? null : s)), 3000);
    } catch (e: any) {
      console.error(e);
      setEscalationStatus({ ok: false, msg: "✗ Kaydedilemedi: " + (e?.response?.data?.message || e?.message || "hata") });
    }
    finally { setSaving(false); }
  };

  const handleTestSms = async () => {
    setTestingSms(true);
    setSmsTestResult(null);
    try {
      const res = await api.post("/client-notifications/test-sms");
      // Backend dürüst durum döner: verified (gerçek doğrulama) / unverified (test edilmedi) / error
      const status = (res.data?.status as "verified" | "unverified" | "error") || "unverified";
      setSmsTestResult({ status, message: res.data?.message || "Sonuç alınamadı" });
    } catch (e: any) {
      setSmsTestResult({ status: "error", message: e.response?.data?.message || e.message || "Bağlantı hatası" });
    }
    finally { setTestingSms(false); }
  };

  const handleTestSmtp = async () => {
    setTestingSmtp(true);
    setSmtpSaveStatus(null);
    setSmtpTestResult(null);
    try {
      const res = await api.post("/client-notifications/test-smtp");
      setSmtpTestResult({ success: true, message: res.data?.message || "Bağlantı başarılı" });
    } catch (e: any) {
      setSmtpTestResult({ success: false, message: e.response?.data?.message || e.message || "Bağlantı hatası" });
    }
    finally { setTestingSmtp(false); }
  };

  // PR-U1: confirmSimilarNameUpdate=true → "Benzerliğe rağmen güncelle" (isim review'ını bilinçli geç).
  const submitLawyer = async (data: any, confirmSimilarNameUpdate: boolean) => {
    if (writeBlocked("office")) return;
    setLawyerEditError(null);
    setSaving(true);
    try {
      // PR-1 IBAN SÖZLEŞMESİ: backend (lawyer.service.ts CANDIDATE-H1) `iban` alanını
      // "ya HİÇ gönderme ya da geçerli TAM değer" olarak şart koşar; boş/whitespace/maskeli
      // değer 400 INVALID_IBAN_UPDATE ile reddedilir. Form ise IBAN'ı olmayan avukatta
      // `iban: ""` üretiyordu → IBAN'sız hiçbir avukat düzenlenemiyordu.
      // Çözüm: boş/whitespace ise alanı body'den TAMAMEN ÇIKAR (mevcut değer korunur),
      // doluysa normalize edip (boşluksuz, büyük harf) gönder. Backend guard'ı DEĞİŞMEZ.
      const payload = sanitizeLawyerIbanPayload(data);
      if (editingLawyer?.id) await api.put(`/lawyers/${editingLawyer.id}`, { ...payload, confirmSimilarNameUpdate, ...lawyerCardVersion(editingLawyer, payload) });
      else {
        const res = await api.post("/lawyers", payload);
        const body = (res as any)?.data?.data ?? (res as any)?.data;
        if (body?._existingReturned) alert("Bu avukat zaten kayıtlı; yeni kayıt açılmadı, mevcut kayıt kullanıldı.");
      }
      await loadOffice(); setShowLawyerModal(false); setEditingLawyer(null); setLawyerSimilar(null); showSaved();
    } catch (e: any) {
      const continuity = editingLawyer && managerContinuityMessage(e?.body?.code);
      if (continuity) {
        setLawyerSimilar(null);
        setLawyerEditError({ id: editingLawyer.id, message: continuity });
        return;
      }
      // FINAL-R01 B14: kart başka oturumda değişti. Açık formda uyar, listeyi yenile; form kapanmaz, istek yeniden gönderilmez.
      if (editingLawyer && e?.body?.code === "LAWYER_REVIEW_STALE") {
        setLawyerSimilar(null);
        setLawyerEditError({ id: editingLawyer.id, message: staleCardMessage("Avukat") });
        await loadOffice();
        return;
      }
      const lawyerReview = !editingLawyer && lawyerCreationReviewMessage(e);
      if (lawyerReview) { alert(lawyerReview); return; }
      // PR-U1: isim benzerliği → review diyaloğu (güncellemeyi onayla/vazgeç). Kimlik collision → hard block.
      if (e?.body?.code === "SIMILAR_NAME_REVIEW") { setLawyerSimilar({ candidates: e.body.candidates || [], data }); return; }
      if (e?.body?.code === "DUPLICATE_IDENTITY") { alert(e.body.message || "Bu kimlik/baro numarasına sahip başka bir avukat mevcut."); return; }
      console.error(e);
    } finally { setSaving(false); }
  };

  const handleSaveLawyer = (data: any) => submitLawyer(data, false);

  // FINAL-R01 K-02: düzenleme penceresi İÇİNDEKİ kart yazımı (giriş daveti / davet iptali / hesap bağlama) kartın
  // satırını, dolayısıyla sürümünü değiştirir; yazan, formu açık tutan kullanıcının kendisidir. Liste yeniden okunur ve
  // açık kartın sürümü yeni satırdan alınır — YALNIZ yeni satır (avukatta ayrıca varsayılan yetki durumu) formun açıldığı
  // andaki değerlerle AYNI formu veriyorsa. Fark varsa araya başka yöneticinin değişikliği girmiştir: sürüm alınmaz ve
  // kayıt eskisi gibi 409 alır (B14 koruması gevşemez). Form yeniden kurulmaz; yazılmış kaydedilmemiş değerler kalır.
  const refreshOpenCardVersion = async (kind: "staff" | "lawyer", id: string, openedFormJson: string) => {
    setCardVersionRefreshes((n) => n + 1);
    try {
      let fresh: unknown;
      let freshForm: unknown;
      if (kind === "staff") {
        fresh = (await loadStaff())?.find((s) => s.id === id);
        freshForm = staffFormFrom(fresh);
      } else {
        const read = await loadOffice();
        fresh = read?.lawyers.find((l) => l.id === id);
        // Varsayılan yetki durumu okunamadıysa form iki kez aynı yedeği üretir; değişiklik ANLAŞILAMAZ → sürüm alınmaz.
        const status = read?.permissionStatuses?.get(id);
        if (!status) return;
        freshForm = lawyerFormFrom(fresh, status);
      }
      const version = cardVersion(fresh).expectedUpdatedAt;
      if (!version || JSON.stringify(freshForm) !== openedFormJson) return;
      if (kind === "staff") setEditingStaff((cur) => (cur?.id === id ? ({ ...cur, updatedAt: version } as StaffMember) : cur));
      else setEditingLawyer((cur) => {
        if (cur?.id !== id) return cur;
        const row = cur as Lawyer & { updatedAt?: string; openedUpdatedAt?: string };
        return { ...row, updatedAt: version, openedUpdatedAt: row.openedUpdatedAt ?? row.updatedAt } as Lawyer;
      });
    } finally {
      if (pageMountedRef.current) setCardVersionRefreshes((n) => n - 1);
    }
  };

  // O-1: önce devralansız istek gider — sorumlu dosyası olmayan avukatı backend doğrudan pasifleştirir,
  // gereksiz seçim istenmez. Backend devralan isterse seçim açılır ve seçimle AYNI kilit anahtarıyla yeniden
  // gönderilir. Eksik atanmış dosyalar backend yanıtından gösterilir; otomatik atama YAPILMAZ.
  const deactivateLawyer = async (id: string, replacementLawyerId?: string) => {
    setLawyerActionError(null);
    setLawyerStale(null);

    // PR-2A1: PESSIMISTIC + kaynak bazlı kilit — aynı avukata çift tık tek mutation,
    // farklı avukatlar birbirini BLOKLAMAZ. Satır yalnız doğrulanmış success sonrası gider.
    await rowLock.run(`office:lawyer:delete:${id}`, async () => {
      setDeactivatingLawyerIds((p) => (p.includes(id) ? p : [...p, id]));
      let raw: unknown = null;
      try {
        const outcome = await runMutation({
          mutate: async () => {
            try {
              return replacementLawyerId
                ? await api.delete(`/lawyers/${id}`, { replacementLawyerId })
                : await api.delete(`/lawyers/${id}`);
            } catch (e) {
              raw = e; // yapısal gövde (code / caseIds) — kullanıcı yüzeyi hatası bunu taşımaz
              throw e;
            }
          },
          refresh: () => loadOffice({ propagateError: true }),
          failureMessage: "Avukat pasifleştirilemedi. Kayıt DURUYOR, lütfen tekrar deneyin.",
          staleMessage: "Avukat PASİFLEŞTİRİLDİ, ancak liste yenilenemedi.",
        });
        if (!rowLock.isMounted()) return;
        if (outcome.status === "FAILED") {
          // Satır KORUNUR ve pasif GÖSTERİLMEZ; açık seçim korunur.
          const failure = classifyLawyerDeactivationFailure(raw, outcome.error);
          if (failure.kind === "REPLACEMENT_REQUIRED") {
            setLawyerReplacement((p) => ({ lawyerId: id, selectedId: p?.lawyerId === id ? p.selectedId : "", notice: failure.message, missingCaseIds: [] }));
            return;
          }
          if (failure.kind === "REPLACEMENT_NOT_ASSIGNED") {
            setLawyerReplacement((p) => ({ lawyerId: id, selectedId: replacementLawyerId ?? (p?.lawyerId === id ? p.selectedId : ""), notice: failure.message, missingCaseIds: failure.caseIds }));
            return;
          }
          // Diğer her hata GİZLENMEZ: backend'in güvenli mesajı (ya da genel metin) görünür.
          setLawyerReplacement((p) => (p?.lawyerId === id ? { ...p, notice: "", missingCaseIds: [] } : p));
          setLawyerActionError(managerContinuityMessage(outcome.error.code) ?? failure.message);
          return;
        }
        setLawyerReplacement((p) => (p?.lawyerId === id ? null : p));
        showSaved();
        if (outcome.status === "SUCCESS_STALE") {
          // Pasifleştirme KESİNLEŞTİ; bayat listede görünen bu satır yeniden tetiklenemez.
          setLawyerStale(outcome.stale);
          setStaleLockedIds((p) => (p.includes(`lawyer:${id}`) ? p : [...p, `lawyer:${id}`]));
        }
      } finally {
        // Yalnız BU avukatın meşgul durumu kalkar; süren diğer isteklerin durumu korunur.
        if (rowLock.isMounted()) setDeactivatingLawyerIds((p) => p.filter((x) => x !== id));
      }
    });
  };

  const handleDeleteLawyer = async (id: string) => {
    // Cancel mutation BAŞLATMAZ.
    if (!confirm("Avukat pasifleştirilecek, kalıcı olarak silinmeyecektir. Devam edilsin mi?")) return;
    await deactivateLawyer(id);
  };

  // PR-2A1 — `isDefaultForNewCases` ÇOKLU-SEÇİM bayrağıdır (owner sözleşme notu
  // DEFAULT_FLAG_IS_MULTI_VALUED, 2026-08-12): birden fazla varsayılan MEŞRUDUR;
  // tekil-varsayılan invariantı YOKTUR ve burada uydurulmaz. Kilit bu yüzden KAYNAK
  // bazlıdır: aynı kayda çift tık tek mutation, farklı kayıtlar bloklanmaz.
  const handleSetDefaultLawyer = async (lawyerId: string) => {
    setLawyerActionError(null);
    setLawyerStale(null);
    await rowLock.run(`office:default-lawyer:${lawyerId}`, async () => {
      // Payload STALE render değerinden değil, mutation ANINDAKİ canonical satırdan üretilir.
      const current = office?.lawyers?.find((l: any) => l.id === lawyerId);
      if (!current) return;
      const next = !current.isDefaultForNewCases;
      const outcome = await runMutation({
        mutate: () => api.put(`/lawyers/${lawyerId}`, { isDefaultForNewCases: next }),
        // Optimistic KALICI state YOK; seçim yalnız doğrulanmış reload ile kesinleşir.
        refresh: () => loadOffice({ propagateError: true }),
        failureMessage: "Varsayılan ayarı güncellenemedi. Mevcut seçim DEĞİŞMEDİ.",
        staleMessage: "Varsayılan ayarı GÜNCELLENDİ, ancak liste yenilenemedi.",
      });
      if (!rowLock.isMounted()) return;
      if (outcome.status === "FAILED") {
        setLawyerActionError(outcome.error.message);
        return; // eski görünür seçim KORUNUR
      }
      showSaved();
      if (outcome.status === "SUCCESS_STALE") {
        setLawyerStale(outcome.stale);
        setStaleLockedIds((p) => (p.includes(`lawyer:${lawyerId}`) ? p : [...p, `lawyer:${lawyerId}`]));
      }
    });
  };

  const handleSetDefaultStaff = async (staffId: string) => {
    setStaffActionError(null);
    setStaffStale(null);
    await rowLock.run(`office:default-staff:${staffId}`, async () => {
      const current = staffList.find((st: any) => st.id === staffId);
      if (!current) return;
      const next = !current.isDefaultForNewCases;
      const outcome = await runMutation({
        mutate: () => api.put(`/staff/${staffId}`, { isDefaultForNewCases: next }),
        refresh: () => loadStaff({ propagateError: true }),
        failureMessage: "Varsayılan ayarı güncellenemedi. Mevcut seçim DEĞİŞMEDİ.",
        staleMessage: "Varsayılan ayarı GÜNCELLENDİ, ancak liste yenilenemedi.",
      });
      if (!rowLock.isMounted()) return;
      if (outcome.status === "FAILED") {
        setStaffActionError(outcome.error.message);
        return;
      }
      showSaved();
      if (outcome.status === "SUCCESS_STALE") {
        setStaffStale(outcome.stale);
        setStaleLockedIds((p) => (p.includes(`staff:${staffId}`) ? p : [...p, `staff:${staffId}`]));
      }
    });
  };

  const handleSaveBankAccount = async (data: any) => {
    if (writeBlocked("office")) return;
    // Düzenle MEVCUT hesabı günceller, YENİ hesap oluşturmaz: düzenleme kipinde kimlik yoksa istek ÇIKMAZ
    // (eski kusur: kimliksiz satırda kaydet oluşturma dalına düşüp görünmez bir hesap daha ekliyordu).
    if (editingBank && !editingBank.id) {
      setBankActionError("Hesap kimliği okunamadı. Kayıt YAPILMADI; sayfayı yenileyip tekrar deneyin.");
      return;
    }
    // PR-1 IBAN sözleşmesi: boş / maskeli IBAN GÖNDERİLMEZ. Düzenlemede YALNIZ değişen alan gider (okuma yüzeyi banka adı /
    // şube / hesap sahibini bilmez; boş = değişmedi) — tam form gönderimi kayıtlı şube ve hesap sahibini siliyordu.
    const payload = editingBank
      ? buildBankAccountUpdatePayload(editingBank, data)
      : buildBankAccountCreatePayload(data);
    if (editingBank && Object.keys(payload).length === 0) {
      // Değişen alan yok: sunucuya gidecek bir şey yok.
      setShowBankModal(false);
      setEditingBank(null);
      setBankActionError(null);
      return;
    }
    const targetId = editingBank?.id ?? null;
    // Kilit işlem kapsamına göre: update → kararlı hesap kimliği, create → ofis yüzeyi.
    const lockKey = targetId ? `office:bank-account:save:${targetId}` : "office:bank-account:create";

    await rowLock.run(lockKey, async () => {
      setSaving(true);
      setBankActionError(null);
      setBankStale(null);
      // `setSaving(false)` TEK finally'de — beklenmeyen exception loading'i kilitleyemez.
      try {
        const outcome = await runMutation({
          mutate: () =>
            targetId
              ? api.put(`/office/bank-accounts/${targetId}`, payload)
              : api.post("/office/bank-accounts", payload),
          refresh: () => loadOffice({ propagateError: true }),
          failureMessage: "Banka hesabı kaydedilemedi. Kayıt YAPILMADI, lütfen tekrar deneyin.",
          staleMessage: "Banka hesabı KAYDEDİLDİ, ancak liste yenilenemedi.",
        });
        if (!rowLock.isMounted()) return;
        if (outcome.status === "FAILED") {
          // Modal AÇIK kalır, form KORUNUR, `showSaved()` ÇALIŞMAZ.
          setBankActionError(outcome.error.message);
          return;
        }
        // SUCCESS ve SUCCESS_STALE: kayıt KESİNLEŞTİ → modal kapanır, aynı payload
        // yeniden gönderilemez. Yerel form nesnesinden listeye sahte hesap EKLENMEZ;
        // liste yalnız sunucudan okunur.
        setShowBankModal(false);
        setEditingBank(null);
        showSaved();
        if (outcome.status === "SUCCESS_STALE") setBankStale(outcome.stale);
      } finally {
        if (rowLock.isMounted()) setSaving(false);
      }
    });
  };

  // Düzenle MEVCUT, kimliği okunabilir hesabı açar; kimliksiz satırda pencere HİÇ açılmaz (oluşturma dalına düşemez).
  const openBankEdit = (acc: BankAccount) => {
    if (!hasBankAccountId(acc)) {
      setBankActionError(BANK_ROW_UNREADABLE_REASON);
      return;
    }
    setEditingBank(acc);
    setShowBankModal(true);
  };

  const handleDeleteBankAccount = async (id: string | undefined) => {
    // Kimliksiz satır: onay penceresi de istek de ÇIKMAZ; neden görünür.
    if (!hasBankAccountId({ id })) {
      setBankActionError(BANK_ROW_UNREADABLE_REASON);
      return;
    }
    // Cancel mutation BAŞLATMAZ.
    if (!confirm("Silmek istediğinize emin misiniz?")) return;
    setBankActionError(null);
    setBankStale(null);

    // PR-2A1: PESSIMISTIC + kaynak bazlı kilit (`office:bank-account:delete:${id}`).
    await rowLock.run(`office:bank-account:delete:${id}`, async () => {
      const outcome = await runMutation({
        mutate: () => api.delete(`/office/bank-accounts/${id}`),
        refresh: () => loadOffice({ propagateError: true }),
        failureMessage: "Banka hesabı silinemedi. Kayıt DURUYOR, lütfen tekrar deneyin.",
        staleMessage: "Banka hesabı SİLİNDİ, ancak liste yenilenemedi.",
      });
      if (!rowLock.isMounted()) return;
      if (outcome.status === "FAILED") {
        setBankActionError(outcome.error.message);
        return; // satır KORUNUR
      }
      showSaved();
      if (outcome.status === "SUCCESS_STALE") {
        setBankStale(outcome.stale);
        setStaleLockedIds((p) => (p.includes(`bank:${id}`) ? p : [...p, `bank:${id}`]));
      }
    });
  };

  // PR-S/PR-U3: benzer-isim review. create: forceCreate ("Ayrı kişi olarak kaydet").
  // update: confirmSimilarNameUpdate ("Benzerliğe rağmen güncelle").
  const submitStaff = async (data: any, opts: { forceCreate?: boolean; confirmSimilarNameUpdate?: boolean } = {}) => {
    if (writeBlocked("staff")) return;
    setStaffEditError(null);
    setSaving(true);
    try {
      if (editingStaff?.id) await api.put(`/staff/${editingStaff.id}`, { ...data, confirmSimilarNameUpdate: opts.confirmSimilarNameUpdate, ...cardVersion(editingStaff) });
      else {
        const res = await api.post("/staff", { ...data, forceCreate: opts.forceCreate });
        const body = (res as any)?.data?.data ?? (res as any)?.data;
        if (body?._existingReturned) alert("Bu personel zaten kayıtlı; yeni kayıt açılmadı, mevcut kayıt kullanıldı.");
      }
      await loadStaff(); setShowStaffModal(false); setEditingStaff(null); setStaffSimilar(null); setStaffUpdateReview(null); showSaved();
    } catch (e: any) {
      const refused = editingStaff?.id && managerContinuityMessage(e?.body?.code);
      if (refused) {
        setStaffUpdateReview(null);
        setStaffEditError({ id: editingStaff.id, message: refused });
        return;
      }
      // FINAL-R01 B14: kart başka oturumda değişti. Açık formda uyar, listeyi yenile; form kapanmaz, istek yeniden gönderilmez.
      if (editingStaff?.id && e?.body?.code === "STAFF_REVIEW_STALE") {
        setStaffUpdateReview(null);
        setStaffEditError({ id: editingStaff.id, message: staleCardMessage("Personel") });
        await loadStaff();
        return;
      }
      // benzer-isim → review diyaloğu (otomatik kaydetme yok). create=3 buton, update=2 buton.
      if (e?.body?.code === "SIMILAR_NAME_REVIEW") {
        if (editingStaff?.id) setStaffUpdateReview({ candidates: e.body.candidates || [], data });
        else setStaffSimilar({ candidates: e.body.candidates || [], data });
        return;
      }
      // O-5: pasif kart create ile AÇILMAZ (sunucu yazım yapmadı) → gözden geçirme diyaloğu; form açık kalır.
      if (e?.body?.code === "STAFF_REACTIVATION_REVIEW") {
        const review = readStaffReactivationReview(e.body);
        if (review) setStaffReactivation(review);
        else alert(STAFF_REACTIVATION_REVIEW_FALLBACK);
        return;
      }
      if (e?.body?.code === "DUPLICATE_IDENTITY") { alert(e.body.message || "Bu TCKN ile kayıtlı başka bir personel mevcut."); return; }
      console.error(e);
    } finally { setSaving(false); }
  };

  // O-5: davet hesabı karttan ayrılabilir. O-5b incelemesi yalnız işlem sonrası bağlı ve kapalı hesap içindir.
  const confirmStaffReactivation = async (values: StaffReactivationValues): Promise<StaffReactivationOutcome> => {
    const target = staffReactivation;
    if (!target) return { ok: false, message: "Gözden geçirilecek personel kaydı yok; hiçbir değişiklik yapılmadı." };
    if (writeBlocked("staff")) return { ok: false, message: "Personel bilgisi okunamadığı için hiçbir değişiklik yapılmadı." };
    try {
      const res = await api.post(`/staff/${target.staffId}/reactivate`, values);
      const body = (res as any)?.data?.data ?? (res as any)?.data;
      setShowStaffModal(false); setEditingStaff(null);
      await loadStaff();
      return {
        ok: true,
        message: reactivationResultMessage(body),
        canReviewAccount: body?.linkedAccount?.exists === true && body.linkedAccount.isActive === false,
      };
    } catch (e: unknown) {
      return { ok: false, message: classifyStaffReactivationFailure(e) };
    }
  };

  const handleSaveStaff = (data: any) => submitStaff(data, {});

  const handleDeleteStaff = async (id: string) => {
    // Cancel mutation BAŞLATMAZ.
    if (!confirm("Silmek istediğinize emin misiniz?")) return;
    setStaffActionError(null);
    setStaffStale(null);

    // PR-2A1: PESSIMISTIC + kaynak bazlı kilit (`office:staff:delete:${id}`).
    await rowLock.run(`office:staff:delete:${id}`, async () => {
      const outcome = await runMutation({
        mutate: () => api.delete(`/staff/${id}`),
        refresh: () => loadStaff({ propagateError: true }),
        failureMessage: "Personel silinemedi. Kayıt DURUYOR, lütfen tekrar deneyin.",
        staleMessage: "Personel SİLİNDİ, ancak liste yenilenemedi.",
      });
      if (!rowLock.isMounted()) return;
      if (outcome.status === "FAILED") {
        setStaffActionError(managerContinuityMessage(outcome.error.code) ?? outcome.error.message);
        return; // satır KORUNUR
      }
      showSaved();
      if (outcome.status === "SUCCESS_STALE") {
        setStaffStale(outcome.stale);
        setStaleLockedIds((p) => (p.includes(`staff:${id}`) ? p : [...p, `staff:${id}`]));
      }
    });
  };

  const roleLabels: Record<string, string> = { OWNER: "Sahip", PARTNER: "Ortak", EMPLOYEE: "Avukat", INTERN: "Stajyer" };
  const getStaffTypeLabel = (type: string) => STAFF_TYPES.find(t => t.value === type)?.label || type;
  const getStaffTypeColor = (type: string) => STAFF_TYPES.find(t => t.value === type)?.color || "bg-gray-100";
  const lawyerRankLabel = (l: any): string => {
    const rankMap: Record<string, string> = { PARTNER: "Ortak", MANAGER: "Yönetici", AUTHORIZED: "Yetkili", LAWYER: "Avukat", INTERN: "Stajyer" };
    if (l?.lawyerRank && rankMap[l.lawyerRank]) return rankMap[l.lawyerRank];
    return roleLabels[l?.role] || "Avukat";
  };
  const roleBadgeClass = (label: string): string => {
    switch (label) {
      case "Sahip": case "Kurucu": case "Ortak": return "bg-amber-50 text-amber-800 border border-amber-200";
      case "Yönetici": return "bg-blue-50 text-blue-800 border border-blue-200";
      case "Yetkili": return "bg-emerald-50 text-emerald-800 border border-emerald-200";
      case "Stajyer": case "Stajyer Av.": return "bg-sky-50 text-sky-800 border border-sky-200";
      case "Sekreter": return "bg-rose-50 text-rose-800 border border-rose-200";
      case "Muhasebe": return "bg-orange-50 text-orange-800 border border-orange-200";
      case "Ofis Katibi": case "Adli Katip": return "bg-violet-50 text-violet-800 border border-violet-200";
      default: return "bg-slate-100 text-slate-600 border border-slate-200";
    }
  };

  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const sectionParam = searchParams.get("section");
  const drawerSection: OfficeSection | null = (OFFICE_SECTIONS as readonly string[]).includes(sectionParam ?? "")
    ? (sectionParam as OfficeSection)
    : null;
  const goSection = (key: string) => router.push(`${pathname}?section=${key}`);
  const closeDrawer = () => router.push(pathname);
  const DRAWER_TITLE: Record<string, string> = {
    office: "Büro Bilgileri", bank: "Banka Hesapları", lawyers: "Avukatlar", staff: "Personel",
    smtp: "SMTP", sms: "SMS", greeting: "Otomatik Tebrik", escalation: "Görev & Eskalasyon",
  };

  const officeDirty = JSON.stringify(officeForm) !== JSON.stringify(officeInitial);
  const resetOffice = () => setOfficeForm(officeInitial);

  const lawyers = office?.lawyers ?? [];
  // Kaynak kişi de sayılır. Aynı adlı kartların etiketi seçimden sonra değişmez.
  const departureNames = new Map<string, number>();
  const nameKey = (type: string, name: string) => type + ":" + name.trim().replace(/\s+/g, " ").toLocaleLowerCase("tr-TR");
  function countName(type: string, name: string) {
    const key = nameKey(type, name);
    departureNames.set(key, (departureNames.get(key) ?? 0) + 1);
  }
  for (const l of lawyers) countName("LAWYER", [l.name, l.surname].join(" "));
  for (const s of staffList) countName("STAFF", [s.firstName, s.lastName].join(" "));
  function cardSuffix(type: DepartureCard["cardType"], id: string, name: string, barNumber?: string | null) {
    if ((departureNames.get(nameKey(type, name)) ?? 0) < 2) return "";
    return (barNumber ? " · Sicil " + barNumber : "") + " · Kart " + id;
  }
  function candidateNotice(state: ReadState, name: string) {
    if (state === "ready") return "";
    if (state === "denied") return name + " listesini görme yetkiniz yok.";
    return name + (state === "loading" ? " listesi yükleniyor." : " listesi yüklenemedi.");
  }
  const candidateWarning = [candidateNotice(readState.office, "Avukat"), candidateNotice(readState.staff, "Personel")].filter(Boolean).join(" ");
  const departureCandidates: DepartureCard[] = departure ? [
    ...(readState.office === "ready" ? lawyers.filter(l => l.isActive !== false && !staleLockedIds.includes("lawyer:" + l.id))
      .map(l => ({ cardType: "LAWYER" as const, cardId: l.id, label: [l.name, l.surname].join(" ") + cardSuffix("LAWYER", l.id, [l.name, l.surname].join(" "), l.barNumber) })) : []),
    ...(readState.staff === "ready" ? staffList.filter(s => s.isActive !== false && !staleLockedIds.includes("staff:" + s.id))
      .map(s => ({ cardType: "STAFF" as const, cardId: s.id, label: [s.firstName, s.lastName].join(" ") + cardSuffix("STAFF", s.id, [s.firstName, s.lastName].join(" ")) })) : []),
  ].filter(c => c.cardType !== departure.cardType || c.cardId !== departure.cardId) : [];

  const refreshAfterDeparture = async (person: DepartureCard) => {
    const lawyer = person.cardType === "LAWYER";
    const key = (lawyer ? "lawyer:" : "staff:") + person.cardId;
    const refreshed = await runRefreshOnly(() => lawyer
      ? loadOffice({ propagateError: true }) : loadStaff({ propagateError: true }));
    if (!refreshed) {
      const message = "Ayrılış tamamlandı, ancak liste yenilenemedi.";
      if (lawyer) setLawyerStale(message);
      else setStaffStale(message);
      setStaleLockedIds(prev => prev.includes(key) ? prev : [...prev, key]);
    }
  };
  const officeFilledCount = [office?.name, office?.barAssociation, office?.email, office?.phone, office?.city, office?.address].filter(Boolean).length;
  const lawyerRoleCounts = lawyers.reduce<Record<string, number>>((a, l) => { const k = lawyerRankLabel(l); a[k] = (a[k] || 0) + 1; return a; }, {});
  const lawyerDist = Object.keys(lawyerRoleCounts).length > 1 ? Object.entries(lawyerRoleCounts).map(([k, v]) => `${v} ${k}`).join(" · ") : "";
  const staffDist = Object.entries(staffList.reduce<Record<string, number>>((a, s) => { const k = getStaffTypeLabel(s.staffType); a[k] = (a[k] || 0) + 1; return a; }, {})).map(([k, v]) => `${v} ${k}`).join(" · ");
  // F-B01-03: alıcı listeleri yüklenmediyse sayı "—" (görünmeyen alan 0 kişi gibi GÖSTERİLMEZ).
  const escAssignedCount: number | null = (escalationRecipientsLoaded.manager || escalationRecipientsLoaded.founder)
    ? (escalationForm.escalationManagerLawyerIds?.length ?? 0) + (escalationForm.escalationFounderLawyerIds?.length ?? 0)
    : null;

  if (loading) return <div className="flex items-center justify-center h-full"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>;

  return (
    <div className="h-full flex flex-col p-1">
      {/* A-3a Visual Accent Pass: gruplara muted renk kimliği + üst accent çizgisi */}
      <div className="flex-1 min-h-0 overflow-auto">
        <div className="w-full max-w-[1500px] mx-auto flex flex-col gap-4 py-0.5">
          {/* Header — dashboard ile aynı sol hizada */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Building2 className="h-5 w-5 text-primary" />
              <h1 className="text-lg font-bold">Büro Ayarları</h1>
      <ActionError message={loadError} />
            </div>
            <button type="button" disabled={leave.expired} onClick={() => setAbsence("mine")}
              className="rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50">
              İzinlerim
            </button>
            {saved && <span className="text-green-600 text-xs flex items-center gap-1"><Check className="h-3 w-3" />Kaydedildi</span>}
          </div>
          {leave.state === "ready" && <div className="flex flex-wrap items-center gap-2 text-xs text-stone-600">
            <span>İzin durumları · {leave.asOf.split("-").reverse().join(".")}</span>
            <button type="button" onClick={() => void leave.refresh()} className="underline underline-offset-2">İzin durumlarını yenile</button>
          </div>}
          {leave.state === "denied" && <p role="status" className="text-xs text-stone-600">{leave.expired ? "Oturumunuz sona erdi." : "İzin durumlarını görme yetkiniz yok."}</p>}
          {leave.state === "error" && <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-amber-900">
            <span>İzin durumları yüklenemedi.</span>
            <button type="button" onClick={() => void leave.refresh()} className="underline underline-offset-2">İzin durumlarını yenile</button>
          </div>}
          <div className="flex flex-col lg:flex-row gap-4">
            {/* Büro & Banka — mavi/kurumsal */}
            <div className="flex-1 min-w-0 bg-blue-50/30 border border-slate-200 border-t-[3px] border-t-blue-500 rounded-2xl p-4 shadow-sm">
              <p className="flex items-center gap-2 text-[12px] font-semibold tracking-wide text-blue-800 mb-3"><span className="inline-block w-1.5 h-1.5 rounded-full bg-blue-500" />BÜRO &amp; BANKA</p>
              <div className="flex flex-col sm:flex-row gap-4">
                {readState.office !== "ready" ? (
                  <BlockedCard icon={<Building2 className="h-4 w-4 text-blue-600" />} title="Büro Bilgileri" borderClass="border-blue-200" iconBgClass="bg-blue-100/70" state={readState.office} onRetry={() => retryRead("office")} />
                ) : (
                <button onClick={() => goSection("office")} className="group flex-1 min-w-0 text-left bg-white border border-blue-200 rounded-xl overflow-hidden hover:border-blue-400 hover:shadow-md transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300">
                  <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-stone-200 bg-stone-50/60">
                    <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-blue-100/70"><Building2 className="h-4 w-4 text-blue-600" /></span>
                    <span className="text-[14px] font-semibold text-gray-800">Büro Bilgileri</span>
                  </div>
                  <div className="px-4 py-3 text-[13px] space-y-1.5">
                    <div className="flex justify-between gap-3"><span className="text-stone-500">Büro adı</span><span className="font-medium text-gray-900 truncate">{office?.name || "—"}</span></div>
                    <div className="flex justify-between gap-3"><span className="text-stone-500">Baro</span><span className="font-medium text-gray-900 truncate">{office?.barAssociation || "—"}</span></div>
                    <div className="flex justify-between gap-3"><span className="text-stone-500">E-posta</span><span className="font-medium text-gray-900 truncate">{office?.email || "—"}</span></div>
                    <div className="flex justify-between gap-3"><span className="text-stone-500">Telefon</span><span className="font-medium text-gray-900 truncate">{office?.phone || "—"}</span></div>
                    <div className="flex justify-between gap-3"><span className="text-stone-500">İl / İlçe</span><span className="font-medium text-gray-900 truncate">{[office?.city, office?.district].filter(Boolean).join(" / ") || "—"}</span></div>
                  </div>
                  <div className="flex items-center justify-between px-4 py-2.5 border-t border-stone-200 bg-stone-50/40">
                    <span className="text-[12px] text-stone-500">Profil tamamlığı {officeFilledCount}/6</span>
                    <span className="inline-flex items-center gap-0.5 text-[13px] font-semibold text-blue-700">Düzenle <ChevronRight className="h-3.5 w-3.5 group-hover:translate-x-0.5 transition" /></span>
                  </div>
                </button>
                )}
                <div className="flex-1 min-w-0 bg-white border border-blue-200 rounded-xl overflow-hidden flex flex-col">
                  <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-stone-200 bg-stone-50/60">
                    <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-blue-100/70"><CreditCard className="h-4 w-4 text-blue-600" /></span>
                    <span className="text-[14px] font-semibold text-gray-800">Banka Hesapları</span>
                    {readState.office === "ready" && (office?.bankAccounts?.length ?? 0) > 0 && <span className="text-[11px] text-stone-600 bg-stone-100 rounded-full px-2 py-0.5">{office?.bankAccounts?.length}</span>}
                    <button onClick={() => { setEditingBank(null); setShowBankModal(true); }} disabled={readState.office !== "ready"} className="ml-auto inline-flex items-center gap-1 text-[13px] font-medium text-blue-700 disabled:opacity-40 disabled:cursor-not-allowed"><Plus className="h-3.5 w-3.5" />Ekle</button>
                  </div>
                  {readState.office !== "ready" ? (
                  <div className="flex-1 px-4 py-3"><ReadNotice state={readState.office} onRetry={() => retryRead("office")} /></div>
                  ) : (
                  <button onClick={() => goSection("bank")} className="flex-1 text-left px-4 py-3 hover:bg-blue-50/40 transition cursor-pointer">
                    {office?.bankAccounts?.[0]
                      ? <div className="space-y-1.5">
                          <div className="flex items-center gap-1.5 text-[13px] font-medium text-gray-900">{office.bankAccounts[0].isDefault && <Star className="h-3.5 w-3.5 text-amber-500 fill-amber-500" />}{office.bankAccounts[0].bankName || "Banka hesabı"}</div>
                          <div className="text-[12px] text-stone-500 font-mono">IBAN {office.bankAccounts[0].iban ?? "—"}</div>
                          <div className="text-[12px] text-stone-500">{office.bankAccounts.length} hesap</div>
                        </div>
                      : <span className="text-[13px] text-stone-400">Hesap yok</span>}
                  </button>
                  )}
                  <button onClick={() => goSection("bank")} disabled={readState.office !== "ready"} className="group flex items-center justify-between px-4 py-2.5 border-t border-stone-200 bg-stone-50/40 text-left disabled:opacity-40 disabled:cursor-not-allowed"><span className="inline-flex items-center gap-0.5 text-[13px] font-semibold text-blue-700">Ayrıntıları aç <ChevronRight className="h-3.5 w-3.5 group-hover:translate-x-0.5 transition" /></span></button>
                </div>
              </div>
            </div>
            {/* Bildirim Kanalları — emerald/bağlantı */}
            <div className="flex-1 min-w-0 bg-teal-50/30 border border-slate-200 border-t-[3px] border-t-teal-500 rounded-2xl p-4 shadow-sm">
              <p className="flex items-center gap-2 text-[12px] font-semibold tracking-wide text-teal-800 mb-3"><span className="inline-block w-1.5 h-1.5 rounded-full bg-teal-500" />BİLDİRİM KANALLARI</p>
              <div className="flex flex-col sm:flex-row gap-4">
                {readState.smtp !== "ready" ? (
                  <BlockedCard icon={<Mail className="h-4 w-4 text-teal-600" />} title="SMTP" borderClass="border-teal-200" iconBgClass="bg-teal-100/70" state={readState.smtp} onRetry={() => retryRead("smtp")} />
                ) : (
                <button onClick={() => goSection("smtp")} className="group flex-1 min-w-0 text-left bg-white border border-teal-200 rounded-xl overflow-hidden hover:border-teal-400 hover:shadow-md transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-300">
                  <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-stone-200 bg-stone-50/60">
                    <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-teal-100/70"><Mail className="h-4 w-4 text-teal-600" /></span>
                    <span className="text-[14px] font-semibold text-gray-800">SMTP</span>
                    <span className={`ml-auto text-[11px] rounded-full px-2 py-0.5 border ${smtpForm.smtpHost ? "text-emerald-800 bg-emerald-50 border-emerald-200" : "text-amber-800 bg-amber-50 border-amber-200"}`}>{smtpForm.smtpHost ? "Tanımlı" : "Eksik"}</span>
                  </div>
                  <div className="px-4 py-3 text-[13px] space-y-1.5">
                    <div className="flex justify-between gap-3"><span className="text-stone-500">Sunucu</span><span className="font-medium text-gray-900 truncate">{smtpForm.smtpHost || "—"}</span></div>
                    <div className="flex justify-between gap-3"><span className="text-stone-500">Gönderen</span><span className="font-medium text-gray-900 truncate">{smtpForm.smtpFromEmail || smtpForm.smtpUser || "—"}</span></div>
                  </div>
                  <div className="flex items-center justify-end px-4 py-2.5 border-t border-stone-200 bg-stone-50/40"><span className="inline-flex items-center gap-0.5 text-[13px] font-semibold text-teal-700">Düzenle · Test et <ChevronRight className="h-3.5 w-3.5 group-hover:translate-x-0.5 transition" /></span></div>
                </button>
                )}
                {readState.sms !== "ready" ? (
                  <BlockedCard icon={<MessageSquare className="h-4 w-4 text-teal-600" />} title="SMS" borderClass="border-teal-200" iconBgClass="bg-teal-100/70" state={readState.sms} onRetry={() => retryRead("sms")} />
                ) : (
                <button onClick={() => goSection("sms")} className="group flex-1 min-w-0 text-left bg-white border border-teal-200 rounded-xl overflow-hidden hover:border-teal-400 hover:shadow-md transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-300">
                  <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-stone-200 bg-stone-50/60">
                    <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-teal-100/70"><MessageSquare className="h-4 w-4 text-teal-600" /></span>
                    <span className="text-[14px] font-semibold text-gray-800">SMS</span>
                    <span className={`ml-auto text-[11px] rounded-full px-2 py-0.5 border ${smsForm.smsProvider ? "text-emerald-800 bg-emerald-50 border-emerald-200" : "text-stone-500 bg-stone-100 border-stone-200"}`}>{smsForm.smsProvider ? "Seçildi" : "Seçilmedi"}</span>
                  </div>
                  <div className="px-4 py-3 text-[13px] space-y-1.5">
                    <div className="flex justify-between gap-3"><span className="text-stone-500">Sağlayıcı</span><span className="font-medium text-gray-900 truncate">{smsForm.smsProvider || "—"}</span></div>
                    <div className="flex justify-between gap-3"><span className="text-stone-500">Başlık</span><span className="font-medium text-gray-900 truncate">{smsForm.smsSender || "—"}</span></div>
                  </div>
                  <div className="flex items-center justify-end px-4 py-2.5 border-t border-stone-200 bg-stone-50/40"><span className="inline-flex items-center gap-0.5 text-[13px] font-semibold text-teal-700">Düzenle · Test et <ChevronRight className="h-3.5 w-3.5 group-hover:translate-x-0.5 transition" /></span></div>
                </button>
                )}
              </div>
            </div>
          </div>
          {/* Kadro & Operasyon — indigo/operasyon */}
          <div className="bg-indigo-50/30 border border-slate-200 border-t-[3px] border-t-indigo-500 rounded-2xl p-4 shadow-sm">
            <p className="flex items-center gap-2 text-[12px] font-semibold tracking-wide text-indigo-800 mb-3"><span className="inline-block w-1.5 h-1.5 rounded-full bg-indigo-500" />KADRO &amp; OPERASYON</p>
            <div className="flex flex-col lg:flex-row gap-4 lg:items-start">
              <div className="flex-1 min-w-0 bg-white border border-indigo-200 rounded-xl overflow-hidden flex flex-col">
                <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-stone-200 bg-stone-50/60">
                  <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-indigo-100/70"><Users className="h-4 w-4 text-indigo-600" /></span>
                  <span className="text-[14px] font-semibold text-gray-800">Avukatlar</span>
                  {readState.office === "ready" && lawyers.length > 0 && <span className="text-[11px] text-stone-600 bg-stone-100 rounded-full px-2 py-0.5">{lawyers.length}</span>}
                  <button onClick={() => { setEditingLawyer(null); setShowLawyerModal(true); }} disabled={readState.office !== "ready"} className="ml-auto inline-flex items-center gap-1 text-[13px] font-medium text-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed"><Plus className="h-3.5 w-3.5" />Ekle</button>
                </div>
                {readState.office === "ready" && lawyerDist && <div className="px-4 py-2 text-[12px] text-stone-500 border-b border-stone-100">{lawyerDist}</div>}
                <div className="max-h-[300px] overflow-auto">
                  {readState.office !== "ready" && <div className="px-4 py-6"><ReadNotice state={readState.office} onRetry={() => retryRead("office")} /></div>}
                  {readState.office === "ready" && lawyers.map((l) => { const rl = lawyerRankLabel(l); return (
                    <button key={l.id} onClick={() => { setEditingLawyer(l); setShowLawyerModal(true); }} className="w-full text-left flex items-center gap-2 px-4 py-2 border-b border-stone-100 hover:bg-indigo-50/40 transition">
                      <span className="text-[13px] font-medium text-gray-900 truncate flex-1">{(l as any).title || "Av."} {l.name} {l.surname}</span>
                      {leave.badge("LAWYER", l.id)}
                      <span className={`text-[11px] font-medium rounded-full px-2 py-0.5 ${roleBadgeClass(rl)}`}>{rl}</span>
                    </button>
                  ); })}
                  {readState.office === "ready" && lawyers.length === 0 && <p className="text-[13px] text-stone-400 text-center py-6">Avukat yok</p>}
                </div>
                <button onClick={() => goSection("lawyers")} disabled={readState.office !== "ready"} className="group flex items-center justify-between text-left px-4 py-2.5 border-t border-stone-200 bg-stone-50/40 disabled:opacity-40 disabled:cursor-not-allowed"><span className="inline-flex items-center gap-0.5 text-[13px] font-semibold text-indigo-700">Ayrıntıları aç <ChevronRight className="h-3.5 w-3.5 group-hover:translate-x-0.5 transition" /></span></button>
              </div>
              <div className="flex-1 min-w-0 bg-white border border-indigo-200 rounded-xl overflow-hidden flex flex-col">
                <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-stone-200 bg-stone-50/60">
                  <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-indigo-100/70"><Users className="h-4 w-4 text-indigo-600" /></span>
                  <span className="text-[14px] font-semibold text-gray-800">Personel</span>
                  {readState.staff === "ready" && staffList.length > 0 && <span className="text-[11px] text-stone-600 bg-stone-100 rounded-full px-2 py-0.5">{staffList.length}</span>}
                  <button onClick={() => { setEditingStaff(null); setShowStaffModal(true); }} disabled={readState.staff !== "ready"} className="ml-auto inline-flex items-center gap-1 text-[13px] font-medium text-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed"><Plus className="h-3.5 w-3.5" />Ekle</button>
                </div>
                {readState.staff === "ready" && staffDist && <div className="px-4 py-2 text-[12px] text-stone-500 border-b border-stone-100">{staffDist}</div>}
                <div className="max-h-[300px] overflow-auto">
                  {readState.staff !== "ready" && <div className="px-4 py-6"><ReadNotice state={readState.staff} onRetry={() => retryRead("staff")} /></div>}
                  {readState.staff === "ready" && staffList.map((s) => { const rl = getStaffTypeLabel(s.staffType); return (
                    <button key={s.id} disabled={staffReordering} onClick={() => { setEditingStaff(s); setShowStaffModal(true); }} className="disabled:cursor-not-allowed w-full text-left flex items-center gap-2 px-4 py-2 border-b border-stone-100 hover:bg-indigo-50/40 transition">
                      <span className="text-[13px] font-medium text-gray-900 truncate flex-1">{s.firstName} {s.lastName}</span>
                      {leave.badge("STAFF", s.id)}
                      <span className={`text-[11px] font-medium rounded-full px-2 py-0.5 ${roleBadgeClass(rl)}`}>{rl}</span>
                    </button>
                  ); })}
                  {readState.staff === "ready" && staffList.length === 0 && <p className="text-[13px] text-stone-400 text-center py-6">Personel yok</p>}
                </div>
                <button onClick={() => goSection("staff")} disabled={readState.staff !== "ready"} className="group flex items-center justify-between text-left px-4 py-2.5 border-t border-stone-200 bg-stone-50/40 disabled:opacity-40 disabled:cursor-not-allowed"><span className="inline-flex items-center gap-0.5 text-[13px] font-semibold text-indigo-700">Ayrıntıları aç <ChevronRight className="h-3.5 w-3.5 group-hover:translate-x-0.5 transition" /></span></button>
              </div>
              {readState.escalation !== "ready" ? (
                <BlockedCard icon={<Clock className="h-4 w-4 text-indigo-600" />} title="Görev & Eskalasyon" borderClass="border-indigo-200" iconBgClass="bg-indigo-100/70" state={readState.escalation} onRetry={() => retryRead("escalation")} />
              ) : (
              <button onClick={() => goSection("escalation")} className="group flex-1 min-w-0 text-left bg-white border border-indigo-200 rounded-xl overflow-hidden hover:border-indigo-400 hover:shadow-md transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 flex flex-col">
                <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-stone-200 bg-stone-50/60">
                  <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-indigo-100/70"><Clock className="h-4 w-4 text-indigo-600" /></span>
                  <span className="text-[14px] font-semibold text-gray-800">Görev &amp; Eskalasyon</span>
                </div>
                <p className="px-4 pt-2.5 text-[12px] text-stone-500 leading-snug">Geciken görevler büro politikasına göre kullanıcı → yönetici → kurucu hattında bildirilir.</p>
                <div className="px-4 pt-2 pb-3 text-[13px] space-y-1.5">
                  <div className="flex justify-between gap-3"><span className="text-stone-500">İlk hatırlatma</span><span className="font-medium text-gray-900">{escalationForm.opReminderDays} gün</span></div>
                  <div className="flex justify-between gap-3"><span className="text-stone-500">Kurucu eskalasyonu</span><span className="font-medium text-gray-900">{escalationForm.opFounderDays} gün</span></div>
                  <div className="flex justify-between gap-3"><span className="text-stone-500">Periyot</span><span className="font-medium text-gray-900">{escalationForm.opRepeatMonths} ay</span></div>
                  <div className="flex justify-between gap-3"><span className="text-stone-500">Kanal</span><span className="font-medium text-gray-900">{[escalationForm.opEmailEnabled && "E-posta", escalationForm.opSmsEnabled && "SMS"].filter(Boolean).join(" + ") || "—"}</span></div>
                  <div className="flex justify-between gap-3"><span className="text-stone-500">Atanan sorumlu</span><span className="font-medium text-gray-900">{escAssignedCount === null ? "—" : `${escAssignedCount} kişi`}</span></div>
                </div>
                <div className="flex items-center justify-end px-4 py-2.5 border-t border-stone-200 bg-stone-50/40"><span className="inline-flex items-center gap-0.5 text-[13px] font-semibold text-indigo-700">Görev ağacını aç <ChevronRight className="h-3.5 w-3.5 group-hover:translate-x-0.5 transition" /></span></div>
              </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* A-3a: aktif bölüm → sağ drawer (içerik = mevcut bölüm, A-2 workbench karakteri) */}
      {drawerSection && (
        <SettingsDrawer title={DRAWER_TITLE[drawerSection]} onClose={closeDrawer}>
        {/* Bu bölümü besleyen okuma `ready` değilse (yükleniyor / yetki yok / hata) form ve Ekle / Kaydet HİÇ çizilmez:
            ön-değerler kayıtlı ayar gibi görünmez ve sunucuya geri yazılamaz. Derin bağlantı (?section=smtp) için de geçerlidir. */}
        {readState[SECTION_READ_KEY[drawerSection]] !== "ready" ? (
          <div className="px-5 py-6">
            <ReadNotice state={readState[SECTION_READ_KEY[drawerSection]]} onRetry={() => retryRead(SECTION_READ_KEY[drawerSection])} />
          </div>
        ) : (<>
        {drawerSection === "office" && (
        <div className="h-full flex flex-col bg-white">
          <WorkbenchHeader
            title="Büro Bilgileri"
            description="Kurumsal kimlik, iletişim ve adres bilgileri"
            dirty={officeDirty}
            saving={saving}
            onSave={handleSaveOffice}
            onReset={resetOffice}
            status={officeStatus}
          />
          <div className="px-5 py-4">
            <div className="w-full max-w-[740px]">
              <SettingsSection title="RESMİ KİMLİK">
                <div style={{ width: 360 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Büro adı</label>
                  <input value={officeForm.name} onChange={e => setOfficeForm({ ...officeForm, name: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 240 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Baro</label>
                  <input value={officeForm.barAssociation} onChange={e => setOfficeForm({ ...officeForm, barAssociation: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
              </SettingsSection>
              <SettingsSection title="YASAL KİMLİK" description="Fatura / serbest meslek makbuzu ve resmi yazışma için">
                <div style={{ width: 180 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Vergi no</label>
                  <input value={officeForm.vergiNo} onChange={e => setOfficeForm({ ...officeForm, vergiNo: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 200 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Vergi dairesi</label>
                  <input value={officeForm.vergiDairesi} onChange={e => setOfficeForm({ ...officeForm, vergiDairesi: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 200 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">MERSİS no</label>
                  <input value={officeForm.mersisNo} onChange={e => setOfficeForm({ ...officeForm, mersisNo: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 240 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">KEP adresi</label>
                  <input value={officeForm.kepAddress} onChange={e => setOfficeForm({ ...officeForm, kepAddress: e.target.value })} placeholder="buro@hs01.kep.tr" className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
              </SettingsSection>
              <SettingsSection title="İLETİŞİM">
                <div style={{ width: 200 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Telefon</label>
                  <input value={officeForm.phone} onChange={e => setOfficeForm({ ...officeForm, phone: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 340 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">E-posta</label>
                  <input value={officeForm.email} onChange={e => setOfficeForm({ ...officeForm, email: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 240 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Web sitesi</label>
                  <input value={officeForm.website} onChange={e => setOfficeForm({ ...officeForm, website: e.target.value })} placeholder="www.buro.av.tr" className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 160 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Faks</label>
                  <input value={officeForm.fax} onChange={e => setOfficeForm({ ...officeForm, fax: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
              </SettingsSection>
              <SettingsSection title="ADRES">
                <div style={{ width: "100%" }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Adres</label>
                  <input value={officeForm.address} onChange={e => setOfficeForm({ ...officeForm, address: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 180 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">İl</label>
                  <input value={officeForm.city} onChange={e => setOfficeForm({ ...officeForm, city: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 180 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">İlçe</label>
                  <input value={officeForm.district} onChange={e => setOfficeForm({ ...officeForm, district: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
                <div style={{ width: 140 }}>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Posta kodu</label>
                  <input value={officeForm.postalCode} onChange={e => setOfficeForm({ ...officeForm, postalCode: e.target.value })} className="w-full border-2 border-blue-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-blue-500 focus:outline-none" />
                </div>
              </SettingsSection>
            </div>
          </div>
        </div>
        )}
        {drawerSection === "bank" && (
        <div className="h-full flex flex-col bg-white">
          <CollectionHeader title="Banka Hesapları" description="Tahsilat ve masraf için büro hesapları" actionLabel="Ekle" onAction={() => { setEditingBank(null); setShowBankModal(true); }} />
          <ActionError message={bankActionError} />
          {bankStale ? (
            <div role="status" className="mb-2 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <span className="flex-1">{bankStale}</span>
              <button type="button" onClick={() => staleRefresh("bank")} disabled={refreshingStale} className="shrink-0 rounded border border-amber-300 px-1.5 py-0.5 font-medium hover:bg-amber-100 disabled:opacity-50">
                Banka hesap listesini yenile
              </button>
            </div>
          ) : null}
          <div className="px-5 py-4">
            <div className="rounded-xl border-2 border-blue-300 bg-blue-50/30 p-2">
              <div className="divide-y divide-blue-100">
                {office?.bankAccounts?.map((acc, bankIndex) => {
                  const rowReady = hasBankAccountId(acc);
                  return (
                  <div key={rowReady ? acc.id : `bank-row-${bankIndex}`} className={`flex items-center justify-between gap-2 px-2.5 py-2 border-l-2 ${acc.isDefault ? "border-amber-400" : "border-transparent"} hover:bg-white/60 transition-colors`}>
                    <div className="flex items-center gap-2 min-w-0">
                      {acc.isDefault && <Star className="h-3.5 w-3.5 text-amber-500 fill-amber-500 shrink-0" />}
                      <div className="min-w-0">
                        <p className="text-[13px] font-semibold text-gray-900 truncate">{acc.bankName || "Banka hesabı"}</p>
                        <p className="text-[11px] text-gray-500 font-mono truncate">{acc.iban}</p>
                        {!rowReady && <p data-testid="bank-row-unreadable" className="text-[11px] text-amber-700">{BANK_ROW_UNREADABLE_REASON}</p>}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button type="button" onClick={() => openBankEdit(acc)} disabled={!rowReady} aria-label="Düzenle" className="p-1.5 hover:bg-blue-100 rounded-md disabled:opacity-40" title={rowReady ? "Düzenle" : BANK_ROW_UNREADABLE_REASON}><Pencil className="h-3.5 w-3.5 text-gray-500" /></button>
                      <button type="button" onClick={() => handleDeleteBankAccount(acc.id)} disabled={!rowReady || staleLockedIds.includes(`bank:${acc.id}`)} aria-label={`${bankAccountTitle(acc)} banka hesabını sil`} className="p-1.5 hover:bg-red-100 rounded-md disabled:opacity-40" title={rowReady ? "Sil" : BANK_ROW_UNREADABLE_REASON}><Trash2 className="h-3.5 w-3.5 text-red-500" /></button>
                    </div>
                  </div>
                  );
                })}
                {(!office?.bankAccounts || office.bankAccounts.length === 0) && <p className="text-[12px] text-gray-400 text-center py-6">Henüz banka hesabı eklenmemiş</p>}
              </div>
            </div>
          </div>
        </div>
        )}
        {drawerSection === "lawyers" && (
        <div className="h-full flex flex-col bg-white">
          <CollectionHeader title="Avukatlar" description="Büro avukatları — sıra ve yeni-takip varsayılanı" actionLabel="Ekle" onAction={() => { setEditingLawyer(null); setShowLawyerModal(true); }} />
          {!lawyerStale && <LawyerReactivation refresh={async () => { await loadOffice({ propagateError: true }); }} onStale={setLawyerStale} onHistory={historyAllowed ? openHistory : undefined} departure={leave.departureHistory.includes("LAWYER")} />}
          <ActionError message={lawyerActionError} />
          {lawyerStale ? (
            <div role="status" className="mb-2 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <span className="flex-1">{lawyerStale}</span>
              <button type="button" onClick={() => staleRefresh("lawyer")} disabled={refreshingStale} className="shrink-0 rounded border border-amber-300 px-1.5 py-0.5 font-medium hover:bg-amber-100 disabled:opacity-50">
                Avukat listesini yenile
              </button>
            </div>
          ) : null}
          {(() => {
            // O-1: devralan seçimi — yalnız backend devralan istediğinde açılır. Adaylar `/office`'in AKTİF
            // avukatları (kendisi hariç); dosyalara atanmışlık backend'de doğrulanır, eksikse liste gösterilir.
            const target = lawyerReplacement ? office?.lawyers?.find((l) => l.id === lawyerReplacement.lawyerId) : undefined;
            if (!lawyerReplacement || !target) return null;
            const candidates = (office?.lawyers ?? []).filter((l) => l.id !== target.id);
            const busy = deactivatingLawyerIds.includes(target.id);
            return (
              <div role="region" aria-label="Devralan avukat seçimi" className="mx-5 mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-3 text-[12px] text-amber-900">
                <p className="font-medium">{target.name} {target.surname} pasifleştirilmeden önce sorumlu olduğu dosyaları devralacak avukatı seçin.</p>
                {lawyerReplacement.notice ? <p role="alert" className="mt-1">{lawyerReplacement.notice}</p> : null}
                {lawyerReplacement.missingCaseIds.length > 0 ? (
                  <ul aria-label="Devralanın atanmadığı dosyalar" className="mt-1 list-disc pl-5">
                    {lawyerReplacement.missingCaseIds.map((caseId) => (
                      <li key={caseId}>
                        <a href={`/cases/${caseId}`} target="_blank" rel="noopener noreferrer" className="underline">Dosya {caseId}</a>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {candidates.length === 0 ? (
                  <p className="mt-2">Büroda devralabilecek başka aktif avukat yok. Önce devralacak avukatı ekleyip dosyalara atayın.</p>
                ) : (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <label htmlFor="lawyer-replacement-select" className="font-medium">Yeni sorumlu avukat</label>
                    <select
                      id="lawyer-replacement-select"
                      value={lawyerReplacement.selectedId}
                      disabled={busy}
                      onChange={(e) => {
                        const selectedId = e.target.value;
                        // Önceki seçime ait eksik dosya listesi yeni seçim için geçerli değildir.
                        setLawyerReplacement((p) => (p ? { ...p, selectedId, notice: "", missingCaseIds: [] } : p));
                      }}
                      className="rounded border border-amber-300 bg-white px-2 py-1"
                    >
                      <option value="">Seçin…</option>
                      {candidates.map((c) => (
                        <option key={c.id} value={c.id}>{c.name} {c.surname}</option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    aria-label="Devret ve pasifleştir"
                    onClick={() => deactivateLawyer(target.id, lawyerReplacement.selectedId)}
                    disabled={busy || !lawyerReplacement.selectedId || candidates.length === 0}
                    className="rounded bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    {busy ? "Gönderiliyor…" : "Devret ve pasifleştir"}
                  </button>
                  <button type="button" onClick={() => setLawyerReplacement(null)} disabled={busy} className="rounded border border-amber-300 px-2.5 py-1 hover:bg-amber-100 disabled:opacity-50">
                    Vazgeç
                  </button>
                </div>
              </div>
            );
          })()}
          <div className="px-5 py-4">
            <div className="rounded-xl border-2 border-indigo-300 bg-indigo-50/30 p-2">
              <div className="divide-y divide-indigo-100">
                {office?.lawyers?.map((lawyer, index) => (
                  <div
                    key={lawyer.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData('lawyerId', lawyer.id);
                      e.dataTransfer.setData('lawyerIndex', index.toString());
                      e.currentTarget.classList.add('opacity-50');
                    }}
                    onDragEnd={(e) => {
                      e.currentTarget.classList.remove('opacity-50');
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.currentTarget.classList.add('bg-indigo-100');
                    }}
                    onDragLeave={(e) => {
                      e.currentTarget.classList.remove('bg-indigo-100');
                    }}
                    onDrop={async (e) => {
                      e.preventDefault();
                      e.currentTarget.classList.remove('bg-indigo-100');
                      const draggedId = e.dataTransfer.getData('lawyerId');
                      const draggedIndex = parseInt(e.dataTransfer.getData('lawyerIndex'));
                      if (draggedId === lawyer.id) return;

                      // Yeni sıralama oluştur
                      const lawyers = [...(office?.lawyers || [])];
                      const [draggedLawyer] = lawyers.splice(draggedIndex, 1);
                      lawyers.splice(index, 0, draggedLawyer);

                      // PR-2A1: eski davranış hatayı yutuyordu — sürükleme görsel olarak
                      // "başarılı" görünürken sunucudaki sıra DEĞİŞMEMİŞ oluyordu
                      // (yalancı başarı). Hata artık GÖRÜNÜR; başarısızlıkta canonical
                      // sıra sunucudan yeniden okunur. Kilit sıralama yüzeyi bazlıdır.
                      setLawyerActionError(null);
                      await rowLock.run('office:lawyer-order', async () => {
                        const outcome = await runMutation({
                          mutate: () =>
                            api.put('/lawyers/order/update', { lawyerIds: lawyers.map(l => l.id) }),
                          refresh: () => loadOffice({ propagateError: true }),
                          failureMessage: 'Sıralama kaydedilemedi. Sunucudaki sıra DEĞİŞMEDİ.',
                          staleMessage: 'Sıralama KAYDEDİLDİ, ancak liste yenilenemedi.',
                        });
                        if (!rowLock.isMounted()) return;
                        if (outcome.status === 'FAILED') {
                          setLawyerActionError(outcome.error.message);
                          // Görsel sıra ile sunucu sırası ayrışmasın: canonical yeniden okunur.
                          await runRefreshOnly(() => loadOffice({ propagateError: true }));
                          return;
                        }
                        showSaved();
                        if (outcome.status === 'SUCCESS_STALE') setLawyerStale(outcome.stale);
                      });
                    }}
                    className={`flex items-center justify-between gap-2 px-2.5 py-2 border-l-2 ${lawyer.isDefaultForNewCases ? 'border-amber-400' : 'border-transparent'} hover:bg-white/60 cursor-move transition-colors`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <GripVertical className="h-3.5 w-3.5 text-gray-400 cursor-grab active:cursor-grabbing shrink-0" />
                      <div className="min-w-0">
                        <p className="text-[13px] font-semibold text-gray-900 truncate">{(lawyer as any).displayName || `${(lawyer as any).title || "Av."} ${lawyer.name} ${lawyer.surname}`}</p>
                        <p className="text-[11px] text-gray-500 truncate">{lawyer.barNumber || "-"} • <span className={`px-1.5 py-0.5 rounded text-[10.5px] font-medium ${roleBadgeClass(lawyerRankLabel(lawyer))}`}>{lawyerRankLabel(lawyer)}</span>{lawyerPermissionStatuses?.get(lawyer.id) ? <> • <LawyerDefaultPermissionsBadge status={lawyerPermissionStatuses.get(lawyer.id)} /></> : null}</p>
                        {leave.badge("LAWYER", lawyer.id)}
                        <button type="button"
                          className="mr-3 inline-flex items-center text-[11px] font-medium text-indigo-700 hover:underline disabled:opacity-40"
                          disabled={leave.expired || leave.state === "denied" || staleLockedIds.includes("lawyer:" + lawyer.id) || deactivatingLawyerIds.includes(lawyer.id)}
                          aria-label={[lawyer.name, lawyer.surname].join(" ") + cardSuffix("LAWYER", lawyer.id, [lawyer.name, lawyer.surname].join(" "), lawyer.barNumber) + " için izin işlemleri"}
                          onClick={() => setAbsence({ cardType: "LAWYER", cardId: lawyer.id, label: [lawyer.name, lawyer.surname].join(" ") + cardSuffix("LAWYER", lawyer.id, [lawyer.name, lawyer.surname].join(" "), lawyer.barNumber) })}>
                          İzin işlemleri <ChevronRight aria-hidden="true" className="h-3 w-3" />
                        </button>
                        <button type="button"
                          className="inline-flex items-center text-[11px] font-medium text-stone-600 hover:underline disabled:opacity-40"
                          disabled={staleLockedIds.includes("lawyer:" + lawyer.id) || deactivatingLawyerIds.includes(lawyer.id)}
                          aria-label={[lawyer.name, lawyer.surname].join(" ") + cardSuffix("LAWYER", lawyer.id, [lawyer.name, lawyer.surname].join(" "), lawyer.barNumber) + " için ayrılış işlemleri"}
                          onClick={() => setDeparture({ cardType: "LAWYER", cardId: lawyer.id, label: [lawyer.name, lawyer.surname].join(" ") + cardSuffix("LAWYER", lawyer.id, [lawyer.name, lawyer.surname].join(" "), lawyer.barNumber) })}>
                          Ayrılış işlemleri{cardSuffix("LAWYER", lawyer.id, [lawyer.name, lawyer.surname].join(" "), lawyer.barNumber)} <ChevronRight aria-hidden="true" className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {/* Varsayılan Seç Butonu */}
                      <button
                        type="button"
                        onClick={() => handleSetDefaultLawyer(lawyer.id)}
                        disabled={staleLockedIds.includes(`lawyer:${lawyer.id}`)}
                        aria-label={`${lawyer.name} ${lawyer.surname} varsayılan ayarını değiştir`}
                        className={`px-2 py-1 rounded-md text-[10.5px] font-medium transition-colors disabled:opacity-40 ${
                          lawyer.isDefaultForNewCases
                            ? 'bg-amber-500 text-white hover:bg-amber-600'
                            : 'bg-gray-100 text-gray-600 hover:bg-amber-100 hover:text-amber-700'
                        }`}
                        title={lawyer.isDefaultForNewCases ? "Varsayılandan çıkar" : "Varsayılan yap"}
                      >
                        {lawyer.isDefaultForNewCases ? '⭐ Varsayılan' : '☆ Seç'}
                      </button>
                      <button onClick={() => { setEditingLawyer(lawyer); setShowLawyerModal(true); }} className="p-1.5 hover:bg-indigo-100 rounded-md" title="Düzenle"><Pencil className="h-3.5 w-3.5 text-gray-500" /></button>
                      <button type="button" onClick={() => handleDeleteLawyer(lawyer.id)} disabled={staleLockedIds.includes(`lawyer:${lawyer.id}`) || deactivatingLawyerIds.includes(lawyer.id)} aria-label={`${lawyer.name} ${lawyer.surname} avukatını pasifleştir`} className="p-1.5 hover:bg-red-100 rounded-md disabled:opacity-40" title="Pasifleştir"><Trash2 className="h-3.5 w-3.5 text-red-500" /></button>
                    </div>
                  </div>
                ))}
                {(!office?.lawyers || office.lawyers.length === 0) && <p className="text-[12px] text-gray-400 text-center py-6">Henüz avukat eklenmemiş</p>}
              </div>
            </div>
            {/* Sıralama ve varsayılan bilgisi */}
            <p className="mt-2.5 px-1 text-[11px] text-gray-500">💡 Sürükle-bırak ile sıralayın. <span className="font-medium text-amber-700">⭐ Varsayılan</span> avukatlar yeni takiplerde otomatik seçilir.</p>
          </div>
        </div>
        )}
        {drawerSection === "staff" && (
        <div className="h-full flex flex-col bg-white">
          <CollectionHeader title="Personel" description="Büro personeli — sıra ve yeni-takip varsayılanı" actionLabel="Ekle" onAction={() => { setEditingStaff(null); setShowStaffModal(true); }} />
          {/* Aktif kart kümesi değişince (ayrılış, yeniden etkinleştirme) pasif liste kapanır; eski liste ekranda kalmaz. */}
          {historyAllowed && <PassiveStaff key={staffList.map((s) => s.id).sort().join()} typeLabel={getStaffTypeLabel} departure={leave.departureHistory.includes("STAFF")} onHistory={openHistory} />}
          <ActionError message={staffActionError} />
          {staffStale ? (
            <div role="status" className="mb-2 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <span className="flex-1">{staffStale}</span>
              <button type="button" onClick={() => staleRefresh("staff")} disabled={refreshingStale} className="shrink-0 rounded border border-amber-300 px-1.5 py-0.5 font-medium hover:bg-amber-100 disabled:opacity-50">
                Personel listesini yenile
              </button>
            </div>
          ) : null}
          <div className="px-5 py-4">
            <div className="rounded-xl border-2 border-indigo-300 bg-indigo-50/30 p-2">
              <div className="divide-y divide-indigo-100">
                {staffList.map((staff, index) => (
                  <div
                    key={staff.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData('staffId', staff.id);
                      e.dataTransfer.setData('staffIndex', index.toString());
                      e.currentTarget.classList.add('opacity-50');
                    }}
                    onDragEnd={(e) => {
                      e.currentTarget.classList.remove('opacity-50');
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.currentTarget.classList.add('bg-indigo-100');
                    }}
                    onDragLeave={(e) => {
                      e.currentTarget.classList.remove('bg-indigo-100');
                    }}
                    onDrop={async (e) => {
                      e.preventDefault();
                      e.currentTarget.classList.remove('bg-indigo-100');
                      const draggedId = e.dataTransfer.getData('staffId');
                      const draggedIndex = parseInt(e.dataTransfer.getData('staffIndex'));
                      if (draggedId === staff.id) return;

                      // FINAL-R01 K2-02: sıralama + yenileme bitene kadar ikinci sürükleme başlamaz; geç dönen eski okuma yeni
                      // sırayı ezemez (avukat sıralamasıyla aynı kilit kalıbı).
                      await rowLock.run('office:staff-order', async () => {
                        // Yeni sıralama oluştur
                        const newList = [...staffList];
                        const [draggedStaff] = newList.splice(draggedIndex, 1);
                        newList.splice(index, 0, draggedStaff);

                        // Optimistic update
                        setStaffList(newList);
                        setStaffReordering(true);

                        // API'ye gönder
                        try {
                          await api.put('/staff/order/update', { staffIds: newList.map(s => s.id) });
                          // FINAL-R01 K-01: sıralama HER satırın sürümünü (updatedAt) değiştirir. Liste yeniden okunmazsa
                          // sonradan açılan kart formu eski sürümü gönderir ve tek kullanıcı yanlış 409 alır (avukat
                          // sıralamasıyla aynı kalıp: başarıdan sonra kanonik liste).
                          await loadStaff();
                          if (rowLock.isMounted()) showSaved();
                        } catch (err) {
                          console.error(err);
                          // Hata durumunda geri al
                          await loadStaff();
                        } finally {
                          if (rowLock.isMounted()) setStaffReordering(false);
                        }
                      });
                    }}
                    className={`flex items-center justify-between gap-2 px-2.5 py-2 border-l-2 ${staff.isDefaultForNewCases ? 'border-amber-400' : 'border-transparent'} hover:bg-white/60 cursor-move transition-colors`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <GripVertical className="h-3.5 w-3.5 text-gray-400 cursor-grab active:cursor-grabbing shrink-0" />
                      <div className="min-w-0">
                        <p className="text-[13px] font-semibold text-gray-900 truncate">{staff.firstName} {staff.lastName}</p>
                        <p className="text-[11px] text-gray-500 truncate"><span className={`px-1.5 py-0.5 rounded text-[10.5px] font-medium ${getStaffTypeColor(staff.staffType)}`}>{getStaffTypeLabel(staff.staffType)}</span></p>
                        {leave.badge("STAFF", staff.id)}
                        <button type="button"
                          className="mr-3 inline-flex items-center text-[11px] font-medium text-indigo-700 hover:underline disabled:opacity-40"
                          disabled={leave.expired || leave.state === "denied" || staleLockedIds.includes("staff:" + staff.id)}
                          aria-label={[staff.firstName, staff.lastName].join(" ") + cardSuffix("STAFF", staff.id, [staff.firstName, staff.lastName].join(" ")) + " için izin işlemleri"}
                          onClick={() => setAbsence({ cardType: "STAFF", cardId: staff.id, label: [staff.firstName, staff.lastName].join(" ") + cardSuffix("STAFF", staff.id, [staff.firstName, staff.lastName].join(" ")) })}>
                          İzin işlemleri <ChevronRight aria-hidden="true" className="h-3 w-3" />
                        </button>
                        <button type="button"
                          className="inline-flex items-center text-[11px] font-medium text-stone-600 hover:underline disabled:opacity-40"
                          disabled={staleLockedIds.includes("staff:" + staff.id)}
                          aria-label={[staff.firstName, staff.lastName].join(" ") + cardSuffix("STAFF", staff.id, [staff.firstName, staff.lastName].join(" ")) + " için ayrılış işlemleri"}
                          onClick={() => setDeparture({ cardType: "STAFF", cardId: staff.id, label: [staff.firstName, staff.lastName].join(" ") + cardSuffix("STAFF", staff.id, [staff.firstName, staff.lastName].join(" ")) })}>
                          Ayrılış işlemleri{cardSuffix("STAFF", staff.id, [staff.firstName, staff.lastName].join(" "))} <ChevronRight aria-hidden="true" className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {/* Varsayılan Seç Butonu */}
                      <button
                        type="button"
                        // PR-2A1: eski davranış OPTIMISTIC yazıp hatada geri alıyordu —
                        // kalıcı optimistic state YASAK; seçim yalnız sunucu kabulü +
                        // doğrulanmış reload sonrası kesinleşir (handleSetDefaultStaff).
                        onClick={() => handleSetDefaultStaff(staff.id)}
                        disabled={staleLockedIds.includes(`staff:${staff.id}`)}
                        aria-label={`${staff.firstName ?? ''} ${staff.lastName ?? ''} varsayılan ayarını değiştir`}
                        className={`px-2 py-1 rounded-md text-[10.5px] font-medium transition-colors ${
                          staff.isDefaultForNewCases
                            ? 'bg-amber-500 text-white hover:bg-amber-600'
                            : 'bg-gray-100 text-gray-600 hover:bg-amber-100 hover:text-amber-700'
                        }`}
                        title={staff.isDefaultForNewCases ? "Varsayılandan çıkar" : "Varsayılan yap"}
                      >
                        {staff.isDefaultForNewCases ? '⭐ Varsayılan' : '☆ Seç'}
                      </button>
                      <button onClick={() => { setEditingStaff(staff); setShowStaffModal(true); }} disabled={staffReordering} className="p-1.5 hover:bg-indigo-100 rounded-md disabled:opacity-40 disabled:cursor-not-allowed" title="Düzenle"><Pencil className="h-3.5 w-3.5 text-gray-500" /></button>
                      <button type="button" onClick={() => handleDeleteStaff(staff.id)} disabled={staleLockedIds.includes(`staff:${staff.id}`)} aria-label={`${staff.firstName ?? ''} ${staff.lastName ?? ''} personelini sil`} className="p-1.5 hover:bg-red-100 rounded-md disabled:opacity-40" title="Sil"><Trash2 className="h-3.5 w-3.5 text-red-500" /></button>
                    </div>
                  </div>
                ))}
                {staffList.length === 0 && <p className="text-[12px] text-gray-400 text-center py-6">Henüz personel eklenmemiş</p>}
              </div>
            </div>
            {/* Sıralama ve varsayılan bilgisi */}
            <p className="mt-2.5 px-1 text-[11px] text-gray-500">💡 Sürükle-bırak ile sıralayın. <span className="font-medium text-amber-700">⭐ Varsayılan</span> personeller yeni takiplerde otomatik seçilir.</p>
          </div>
        </div>
        )}
        {drawerSection === "smtp" && (
        <div className="h-full flex flex-col bg-white">
          <WorkbenchHeader title="SMTP" description="E-posta gönderim sunucusu" saving={saving} locked={messagingLocked} onSave={handleSaveSmtp} status={smtpSaveStatus ?? (smtpTestResult ? { ok: smtpTestResult.success, msg: smtpTestResult.message } : null)} />
          <div className="px-5 py-4">
            {messagingLocked && <MessagingLockedNotice />}
            <fieldset disabled={messagingLocked} className="contents">
            <SettingsSection title="E-POSTA (SMTP)" accent="teal">
              <div style={{ width: 280 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">SMTP Sunucu</label>
                <input value={smtpForm.smtpHost || ""} onChange={e => setSmtpForm({ ...smtpForm, smtpHost: e.target.value })} placeholder="srvc...com" className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
              <div style={{ width: 120 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Port</label>
                <input type="number" value={smtpForm.smtpPort || 587} onChange={e => setSmtpForm({ ...smtpForm, smtpPort: parseInt(e.target.value) })} className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
              <div style={{ width: 280 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Kullanıcı (E-posta)</label>
                <input value={smtpForm.smtpUser || ""} onChange={e => setSmtpForm({ ...smtpForm, smtpUser: e.target.value })} className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
              <div style={{ width: 200 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Şifre</label>
                <PasswordInput value={smtpForm.smtpPass || ""} onChange={e => setSmtpForm({ ...smtpForm, smtpPass: e.target.value })} placeholder="••••••••" className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
              <div style={{ width: 220 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Gönderen Adı</label>
                <input value={smtpForm.smtpFromName || ""} onChange={e => setSmtpForm({ ...smtpForm, smtpFromName: e.target.value })} className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
              <div style={{ width: 280 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Gönderen E-posta</label>
                <input value={smtpForm.smtpFromEmail || ""} onChange={e => setSmtpForm({ ...smtpForm, smtpFromEmail: e.target.value })} className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
            </SettingsSection>
            </fieldset>
            <div className="flex items-center gap-3 px-1">
              <button onClick={handleTestSmtp} disabled={testingSmtp || !smtpForm.smtpHost} className="px-3.5 py-1.5 rounded-md border border-gray-300 text-[13px] font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">{testingSmtp ? "..." : "Test et"}</button>
              {smtpTestResult && <span className={`text-[12px] font-medium ${smtpTestResult.success ? "text-green-700" : "text-red-700"}`}>{smtpTestResult.message}</span>}
            </div>
            <div className="mt-4"><DefaultTemplatesCard /></div>
          </div>
        </div>
        )}
        {drawerSection === "sms" && (
        <div className="h-full flex flex-col bg-white">
          <WorkbenchHeader title="SMS" description="SMS sağlayıcı ayarları" saving={saving} locked={messagingLocked} onSave={handleSaveSms} status={smsSaveStatus} />
          <div className="px-5 py-4">
            {messagingLocked && <MessagingLockedNotice />}
            <fieldset disabled={messagingLocked} className="contents">
            <SettingsSection title="SMS SAĞLAYICI" accent="teal">
              <div style={{ width: 240 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Sağlayıcı</label>
                <select value={smsForm.smsProvider} onChange={e => setSmsForm({ ...smsForm, smsProvider: e.target.value })} className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none">
                  <option value="">Seçiniz</option>
                  <option value="NETGSM">NetGSM</option>
                  <option value="ILETI_MERKEZI">İleti Merkezi</option>
                </select>
              </div>
              <div style={{ width: 240 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">API Key / Kullanıcı Kodu</label>
                <input value={smsForm.smsApiKey} onChange={e => setSmsForm({ ...smsForm, smsApiKey: e.target.value })} className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
              <div style={{ width: 240 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">API Secret / Şifre</label>
                <PasswordInput value={smsForm.smsApiSecret} onChange={e => setSmsForm({ ...smsForm, smsApiSecret: e.target.value })} className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
              <div style={{ width: 220 }}>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Gönderen Adı (Başlık)</label>
                <input value={smsForm.smsSender} onChange={e => setSmsForm({ ...smsForm, smsSender: e.target.value })} className="w-full border-2 border-teal-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-teal-500 focus:outline-none" />
              </div>
            </SettingsSection>
            </fieldset>
            <div className="flex items-center gap-3 px-1">
              <button onClick={handleTestSms} disabled={testingSms || !smsForm.smsProvider} className="px-3.5 py-1.5 rounded-md border border-gray-300 text-[13px] font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">{testingSms ? "..." : "Test et"}</button>
              {smsTestResult && <span className={`text-[12px] font-medium ${smsTestResult.status === "verified" ? "text-green-700" : smsTestResult.status === "unverified" ? "text-amber-700" : "text-red-700"}`}>{smsTestResult.message}</span>}
            </div>
          </div>
        </div>
        )}
        {drawerSection === "greeting" && (
        <div className="bg-white rounded-lg border p-3 flex flex-col text-xs">
            {/* Otomatik Tebrik */}
            <div className="p-2 border rounded bg-purple-50">
              <p className="font-medium text-purple-700 mb-2">🎂 Otomatik Tebrik</p>
              <div className="space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input 
                    type="checkbox" 
                    checked={greetingForm.autoGreetingEnabled} 
                    onChange={e => setGreetingForm({...greetingForm, autoGreetingEnabled: e.target.checked})} 
                    className="w-4 h-4 rounded"
                  />
                  <span className="text-xs">Otomatik tebrik gönderimi aktif</span>
                </label>
                <div>
                  <label className="text-xs text-gray-600">Gönderim Saati</label>
                  <input 
                    type="time" 
                    value={greetingForm.autoGreetingTime} 
                    onChange={e => setGreetingForm({...greetingForm, autoGreetingTime: e.target.value})} 
                    className="w-full border rounded px-2 py-1 text-xs"
                    disabled={!greetingForm.autoGreetingEnabled}
                  />
                </div>
                <p className="text-[10px] text-gray-500">Doğum günü, kuruluş yıldönümü, vekalet yıldönümü ve bayram tebrikleri otomatik gönderilir.</p>
                <button onClick={handleSaveGreeting} disabled={saving} className="w-full px-2 py-1 bg-purple-500 text-white text-xs rounded disabled:opacity-50">{saving ? "..." : "Kaydet"}</button>
                {greetingSaveStatus && (
                  <p role="status" data-testid="greeting-save-status" className={`text-[11px] font-medium ${greetingSaveStatus.ok ? "text-green-600" : "text-red-600"}`}>
                    {greetingSaveStatus.ok ? "Kaydedildi" : `Hata: ${greetingSaveStatus.msg}`}
                  </p>
                )}
              </div>
            </div>
            {/* ACT-12: Bugün ne gidecek? önizlemesi */}
            <div className="p-2 border rounded bg-blue-50 mt-2">
              <div className="flex items-center justify-between mb-2">
                <p className="font-medium text-blue-700">📋 Bugün Ne Gidecek?</p>
                <button
                  type="button"
                  onClick={retryTodayGreetings}
                  disabled={todayGreetingsRetrying}
                  title="Yenile"
                  className="p-0.5 hover:bg-blue-100 rounded disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 text-blue-500 ${todayGreetingsRetrying ? "animate-spin" : ""}`} />
                </button>
              </div>
              {todayGreetingsLoadError && (
                // WSMR-A4-AB-13: okuma hatası "Bugün gönderilecek tebrik yok." (gerçekten-
                // boş) İLE KARIŞMAZ — personel gerçek bir tebriği ATLAMAZ. Retry YALNIZ
                // bu okumayı (loadTodayGreetings) tekrar dener.
                <div role="alert" className="mb-2 rounded border border-red-200 bg-red-50 px-2 py-1.5 text-[10px] text-red-800 flex items-center justify-between gap-2">
                  <span>
                    {todayGreetingsLoadError}
                    {todayGreetings ? " Liste bayat olabilir." : ""}
                  </span>
                  <button
                    type="button"
                    onClick={retryTodayGreetings}
                    disabled={todayGreetingsRetrying}
                    className="shrink-0 rounded bg-red-100 px-1.5 py-0.5 text-red-800 hover:bg-red-200 disabled:opacity-50"
                  >
                    {todayGreetingsRetrying ? "..." : "Tekrar dene"}
                  </button>
                </div>
              )}
              {!todayGreetings && !todayGreetingsLoadError ? (
                <p className="text-[10px] text-gray-500">Yükleniyor...</p>
              ) : !todayGreetings ? (
                // İlk okuma başarısız oldu, önceden yüklenmiş bir liste de YOK —
                // "Bugün gönderilecek tebrik yok." iddiası ÜRETİLMEZ (yukarıdaki
                // bant zaten hatayı gösteriyor).
                null
              ) : (() => {
                const rows: { key: string; label: string; name: string; clientId: string; type: string; specialDayId?: string }[] = [];
                const nameOf = (c: any) => c.displayName || c.companyName || `${c.firstName || ""} ${c.lastName || ""}`.trim();
                todayGreetings.birthdays.forEach((c: any) => rows.push({ key: `bd-${c.id}`, label: "Doğum Günü", name: nameOf(c), clientId: c.id, type: "BIRTHDAY" }));
                todayGreetings.foundingAnniversaries.forEach((c: any) => rows.push({ key: `fa-${c.id}`, label: "Kuruluş Yıldönümü", name: nameOf(c), clientId: c.id, type: "FOUNDING_ANNIVERSARY" }));
                todayGreetings.poaAnniversaries.forEach((c: any) => rows.push({ key: `poa-${c.id}`, label: "Vekalet Yıldönümü", name: nameOf(c), clientId: c.id, type: "POA_ANNIVERSARY" }));
                const specialDay = todayGreetings.specialDays[0];
                todayGreetings.holidayClients.forEach((c: any) => rows.push({ key: `hc-${c.id}`, label: specialDay?.name || "Bayram", name: nameOf(c), clientId: c.id, type: "HOLIDAY", specialDayId: specialDay?.id }));
                if (rows.length === 0) return <p className="text-[10px] text-gray-500">Bugün gönderilecek tebrik yok.</p>;
                return (
                  <div className="space-y-1 max-h-48 overflow-auto">
                    {rows.map(r => {
                      const key = `${r.clientId}-${r.type}`;
                      return (
                        <div key={r.key} className="flex items-center justify-between text-[11px] bg-white rounded px-2 py-1 border gap-2">
                          <span className="truncate">{r.name} <span className="text-gray-400">— {r.label}</span></span>
                          <button
                            onClick={() => handleSendGreeting(r.clientId, r.type, r.specialDayId)}
                            disabled={sendingGreetingKey === key}
                            className="shrink-0 px-2 py-0.5 bg-purple-500 text-white rounded text-[10px] disabled:opacity-50"
                          >
                            {sendingGreetingKey === key ? "..." : "Gönder"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
        </div>
        )}
        {drawerSection === "escalation" && (
        <div className="h-full flex flex-col bg-white">
          <WorkbenchHeader title="Görev & Eskalasyon" description="Geciken görevlerin kademeli bildirim politikası" saving={saving} onSave={handleSaveEscalation} status={escalationStatus} />
          <div className="px-5 py-4 space-y-4 text-[13px]">
            <div className="rounded-xl border-2 border-indigo-300 bg-indigo-50/30 p-4 space-y-3">
              <h3 className="text-[12.5px] font-bold tracking-wide text-indigo-800 border-b-2 border-indigo-200 pb-2">OPERASYONEL GÖREV ESKALASYONU</h3>
              <p className="text-[11px] text-gray-500">Müvekkil iletişim bilgisi gibi eksik operasyonel görevler zamanında çözülmezse büro-geneli politikaya göre eskale edilir. (Zamanlayıcı saatte bir çalışacak şekilde kuruludur ve aşağıdaki ayarları kullanır.)</p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Yönetici Avukat(lar)</label>
                  {!escalationRecipientsLoaded.manager && <p className="text-[11px] text-amber-700 mb-1" data-testid="esc-recipients-hidden-manager">Alıcı listesi bu görünümde gösterilmez (alan-düzeyi izin tanımlı değil); mevcut alıcılar korunur, kaydetme bu listeyi değiştirmez.</p>}
                  <div className="border-2 border-indigo-200 rounded-md p-2 max-h-32 overflow-auto space-y-0.5 bg-white">
                    {(office?.lawyers || []).length === 0 && <p className="text-gray-400">Avukat yok</p>}
                    {(office?.lawyers || []).map((l: any) => (
                      <label key={l.id} className="flex items-center gap-1.5">
                        <input type="checkbox" disabled={!escalationRecipientsLoaded.manager} checked={escalationForm.escalationManagerLawyerIds.includes(l.id)} onChange={e => {
                          setEscalationForm(prev => ({ ...prev, escalationManagerLawyerIds: e.target.checked ? [...prev.escalationManagerLawyerIds, l.id] : prev.escalationManagerLawyerIds.filter(id => id !== l.id) }));
                        }} />
                        {l.name} {l.surname}
                      </label>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Kurucu/Ortak(lar)</label>
                  {!escalationRecipientsLoaded.founder && <p className="text-[11px] text-amber-700 mb-1" data-testid="esc-recipients-hidden-founder">Alıcı listesi bu görünümde gösterilmez (alan-düzeyi izin tanımlı değil); mevcut alıcılar korunur, kaydetme bu listeyi değiştirmez.</p>}
                  <div className="border-2 border-indigo-200 rounded-md p-2 max-h-32 overflow-auto space-y-0.5 bg-white">
                    {(office?.lawyers || []).length === 0 && <p className="text-gray-400">Avukat yok</p>}
                    {(office?.lawyers || []).map((l: any) => (
                      <label key={l.id} className="flex items-center gap-1.5">
                        <input type="checkbox" disabled={!escalationRecipientsLoaded.founder} checked={escalationForm.escalationFounderLawyerIds.includes(l.id)} onChange={e => {
                          setEscalationForm(prev => ({ ...prev, escalationFounderLawyerIds: e.target.checked ? [...prev.escalationFounderLawyerIds, l.id] : prev.escalationFounderLawyerIds.filter(id => id !== l.id) }));
                        }} />
                        {l.name} {l.surname}
                      </label>
                    ))}
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">İlk hatırlatma (gün)</label>
                  <input type="number" min={1} value={escalationForm.opReminderDays} onChange={e => setEscalationForm({...escalationForm, opReminderDays: parseInt(e.target.value) || 0})} className="w-full border-2 border-indigo-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-indigo-500 focus:outline-none" />
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Kurucu eskalasyonu (gün)</label>
                  <input type="number" min={1} value={escalationForm.opFounderDays} onChange={e => setEscalationForm({...escalationForm, opFounderDays: parseInt(e.target.value) || 0})} className="w-full border-2 border-indigo-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-indigo-500 focus:outline-none" />
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Periyodik tekrar (ay)</label>
                  <input type="number" min={1} value={escalationForm.opRepeatMonths} onChange={e => setEscalationForm({...escalationForm, opRepeatMonths: parseInt(e.target.value) || 0})} className="w-full border-2 border-indigo-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-indigo-500 focus:outline-none" />
                </div>
              </div>
              <div>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Operasyonel Görev Alıcıları (ilk sahip)</label>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {STAFF_TYPES.filter(t => t.value !== "DIGER").map(t => (
                    <label key={t.value} className="flex items-center gap-1.5">
                      <input type="checkbox" checked={escalationForm.opStaffTypes.includes(t.value)} onChange={e => {
                        setEscalationForm(prev => ({ ...prev, opStaffTypes: e.target.checked ? [...prev.opStaffTypes, t.value] : prev.opStaffTypes.filter(v => v !== t.value) }));
                      }} />
                      {t.label}
                    </label>
                  ))}
                </div>
                <p className="text-[11px] text-gray-500 mt-1">Operasyonel eksik görevini önce bu personel türleri görür / bildirim alır.</p>
              </div>
              <div className="flex items-center gap-4">
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={escalationForm.opEmailEnabled} onChange={e => setEscalationForm({...escalationForm, opEmailEnabled: e.target.checked})} /> E-posta aktif</label>
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={escalationForm.opSmsEnabled} onChange={e => setEscalationForm({...escalationForm, opSmsEnabled: e.target.checked})} /> SMS aktif</label>
                <label className="flex items-center gap-1.5 text-gray-400" title="WhatsApp gönderimi yakında"><input type="checkbox" disabled /> WhatsApp (yakında)</label>
              </div>
            </div>
            <div className="rounded-xl border-2 border-indigo-300 bg-indigo-50/30 p-4">
              <h3 className="text-[12.5px] font-bold tracking-wide text-indigo-800 border-b-2 border-indigo-200 pb-2 mb-3">📁 DOSYA GÖREVİ ESKALASYONU</h3>
              <p className="text-[11px] text-gray-500 mb-3">Dosyaya bağlı otomatik görevler (ör. tebligat iade, ihbarname, masraf takibi) önce Dosya Sorumlusu'na, çözülmezse sırasıyla Takım Lideri → Yönetici Avukat → Kurucu'ya bildirilir. (Bu motor ayrı bir sistem ayarıyla açılır; kapalıyken bu ayarlar yalnız saklanır.)</p>
              <div>
                <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Takım Lideri Avukat(lar)</label>
                {!escalationRecipientsLoaded.teamLead && <p className="text-[11px] text-amber-700 mb-1" data-testid="esc-recipients-hidden-teamlead">Alıcı listesi bu görünümde gösterilmez (alan-düzeyi izin tanımlı değil); mevcut alıcılar korunur, kaydetme bu listeyi değiştirmez.</p>}
                <div className="border-2 border-indigo-200 rounded-md p-2 max-h-32 overflow-auto space-y-0.5 bg-white">
                  {(office?.lawyers || []).length === 0 && <p className="text-gray-400">Avukat yok</p>}
                  {(office?.lawyers || []).map((l: any) => (
                    <label key={l.id} className="flex items-center gap-1.5">
                      <input type="checkbox" disabled={!escalationRecipientsLoaded.teamLead} checked={escalationForm.escalationTeamLeadLawyerIds.includes(l.id)} onChange={e => {
                        setEscalationForm(prev => ({ ...prev, escalationTeamLeadLawyerIds: e.target.checked ? [...prev.escalationTeamLeadLawyerIds, l.id] : prev.escalationTeamLeadLawyerIds.filter(id => id !== l.id) }));
                      }} />
                      {l.name} {l.surname}
                    </label>
                  ))}
                </div>
                <p className="text-[11px] text-gray-500 mt-1">Boş bırakılırsa Takım Lideri kademesi atlanır → doğrudan Yönetici Avukat'a geçilir.</p>
              </div>
              <div className="grid grid-cols-3 gap-3 mt-3">
                <div>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Sorumlu → Lider (gün)</label>
                  <input type="number" min={1} value={escalationForm.caseTaskOwnerDays} onChange={e => setEscalationForm({...escalationForm, caseTaskOwnerDays: parseInt(e.target.value) || 0})} className="w-full border-2 border-indigo-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-indigo-500 focus:outline-none" />
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Lider → Yönetici (gün)</label>
                  <input type="number" min={1} value={escalationForm.caseTaskTeamLeadDays} onChange={e => setEscalationForm({...escalationForm, caseTaskTeamLeadDays: parseInt(e.target.value) || 0})} className="w-full border-2 border-indigo-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-indigo-500 focus:outline-none" />
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-gray-700 mb-1">Yönetici → Kurucu (gün)</label>
                  <input type="number" min={1} value={escalationForm.caseTaskManagerDays} onChange={e => setEscalationForm({...escalationForm, caseTaskManagerDays: parseInt(e.target.value) || 0})} className="w-full border-2 border-indigo-200 rounded-md px-2.5 py-1.5 text-[13px] font-medium text-gray-900 focus:border-indigo-500 focus:outline-none" />
                </div>
              </div>
            </div>
          </div>
        </div>
        )}
        </>)}
        </SettingsDrawer>
      )}

      {/* Modals */}
      {absence && !leave.expired && (absence === "mine" || leave.state !== "denied") && (
        <AbsenceDialog
          key={absence === "mine" ? "mine" : absence.cardType + ":" + absence.cardId}
          person={absence === "mine" ? null : absence}
          onClose={() => setAbsence(null)}
          onChanged={leave.refresh}
        />
      )}
      {!historyClosed && history?.view === "absence" && (
        <AbsenceDialog readOnly person={history.card} onClose={() => setHistory(null)} onChanged={leave.refresh} />
      )}
      {!historyClosed && history?.view === "departure" && (
        <DepartureDialog readOnly person={history.card} candidates={[]} onClose={() => setHistory(null)} onCompleted={() => undefined} />
      )}
      {departure && (
        <DepartureDialog
          key={departure.cardType + ":" + departure.cardId}
          person={departure}
          activeAtOpen={departure.cardType === "LAWYER"
            ? lawyers.some(l => l.id === departure.cardId && l.isActive !== false)
            : staffList.some(s => s.id === departure.cardId && s.isActive !== false)}
          candidates={departureCandidates}
          candidateWarning={candidateWarning}
          onClose={() => setDeparture(null)}
          onCompleted={() => refreshAfterDeparture(departure)}
        />
      )}
      {showLawyerModal && <LawyerModal lawyer={editingLawyer} permissionStatus={editingLawyer?.id ? lawyerPermissionStatuses?.get(editingLawyer.id) ?? null : null} onSave={handleSaveLawyer} onClose={() => { setShowLawyerModal(false); setEditingLawyer(null); setLawyerEditError(null); }} saving={saving || cardVersionRefreshes > 0} errorMessage={lawyerEditError && lawyerEditError.id === editingLawyer?.id ? lawyerEditError.message : null} onCardWritten={(opened) => { if (editingLawyer?.id) void refreshOpenCardVersion("lawyer", editingLawyer.id, opened); }} />}

      {/* PR-U1: avukat update-path benzer-isim review (2 buton: güncelle / vazgeç; merge YOK) */}
      {lawyerSimilar && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-5">
            <h3 className="text-base font-semibold text-gray-900 mb-2">Benzer isimli avukat mevcut</h3>
            <p className="text-sm text-gray-600 mb-2">
              Aşağıdaki kayıt(lar) aynı isimde. Kimlik (TCKN/baro) girilmediği için otomatik birleştirme yapılmaz.
              Yine de <b>bu kaydı güncellemek</b> istiyor musunuz?
            </p>
            <ul className="text-sm text-gray-800 bg-gray-50 rounded-lg p-2 mb-4 max-h-32 overflow-y-auto">
              {lawyerSimilar.candidates.map((c) => (
                <li key={c.id} className="py-0.5">• {c.name}</li>
              ))}
            </ul>
            <div className="flex flex-col gap-2">
              <button
                onClick={() => submitLawyer(lawyerSimilar.data, true)}
                className="w-full px-3 py-2 rounded-lg bg-amber-500 text-white text-sm hover:bg-amber-600"
              >
                Benzerliğe rağmen güncelle
              </button>
              <button
                onClick={() => setLawyerSimilar(null)}
                className="w-full px-3 py-2 rounded-lg bg-gray-100 text-gray-700 text-sm hover:bg-gray-200"
              >
                Vazgeç
              </button>
            </div>
          </div>
        </div>
      )}
      {showBankModal && <BankModal account={editingBank} onSave={handleSaveBankAccount} onClose={() => { setShowBankModal(false); setEditingBank(null); setBankActionError(null); }} saving={saving} errorMessage={bankActionError} />}
      {showStaffModal && <StaffModal staff={editingStaff} onSave={handleSaveStaff} onClose={() => { setShowStaffModal(false); setEditingStaff(null); setStaffEditError(null); }} saving={saving || cardVersionRefreshes > 0} errorMessage={staffEditError && staffEditError.id === editingStaff?.id ? staffEditError.message : null} onCardWritten={(opened) => { if (editingStaff?.id) void refreshOpenCardVersion("staff", editingStaff.id, opened); }} />}

      {/* PR-S: benzer-isim review diyaloğu (kimliksiz personel, otomatik karar YOK) */}
      {staffSimilar && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-5">
            <h3 className="text-base font-semibold text-gray-900 mb-2">Benzer isimli personel mevcut</h3>
            <p className="text-sm text-gray-600 mb-2">
              Aşağıdaki kayıt(lar) aynı isimde. Kimlik (TCKN) girilmediği için otomatik birleştirme yapılmaz —
              <b> mevcut kaydı kullanabilir</b> veya <b>ayrı bir kişi olarak yeni kayıt</b> açabilirsiniz.
            </p>
            <ul className="text-sm text-gray-800 bg-gray-50 rounded-lg p-2 mb-4 max-h-32 overflow-y-auto">
              {staffSimilar.candidates.map((c) => (
                <li key={c.id} className="py-0.5">• {c.name}</li>
              ))}
            </ul>
            <div className="flex flex-col gap-2">
              <button
                onClick={() => { setStaffSimilar(null); setShowStaffModal(false); setEditingStaff(null); }}
                className="w-full px-3 py-2 rounded-lg bg-emerald-600 text-white text-sm hover:bg-emerald-700"
              >
                Mevcut kaydı kullan
              </button>
              <button
                onClick={() => submitStaff(staffSimilar.data, { forceCreate: true })}
                className="w-full px-3 py-2 rounded-lg bg-amber-500 text-white text-sm hover:bg-amber-600"
              >
                Ayrı kişi olarak kaydet
              </button>
              <button
                onClick={() => setStaffSimilar(null)}
                className="w-full px-3 py-2 rounded-lg bg-gray-100 text-gray-700 text-sm hover:bg-gray-200"
              >
                Vazgeç
              </button>
            </div>
          </div>
        </div>
      )}

      {/* O-5: pasif personelin gözden geçirilmiş yeniden etkinleştirilmesi (Vazgeç hiçbir istek göndermez) */}
      {staffReactivation && (
        <StaffReactivationDialog
          key={staffReactivation.staffId}
          review={staffReactivation}
          staffTypes={STAFF_TYPES}
          onConfirm={confirmStaffReactivation}
          onClose={() => setStaffReactivation(null)}
          onReviewAccount={() => {
            setAccountReopenTarget({ staffId: staffReactivation.staffId, name: staffReactivation.name });
            setStaffReactivation(null);
          }}
        />
      )}

      {/* O-5b: kapalı giriş hesabını açma onayı (inceleme açılışta okunur; Vazgeç hiçbir yazım isteği göndermez) */}
      {accountReopenTarget && (
        <StaffAccountReopenDialog
          key={accountReopenTarget.staffId}
          staffId={accountReopenTarget.staffId}
          staffName={accountReopenTarget.name}
          onClose={() => setAccountReopenTarget(null)}
        />
      )}

      {/* PR-U3: personel update-path benzer-isim review (2 buton: güncelle / vazgeç; merge YOK) */}
      {staffUpdateReview && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-5">
            <h3 className="text-base font-semibold text-gray-900 mb-2">Benzer isimli personel mevcut</h3>
            <p className="text-sm text-gray-600 mb-2">
              Aşağıdaki kayıt(lar) aynı isimde. Kimlik (TCKN) girilmediği için otomatik birleştirme yapılmaz.
              Yine de <b>bu kaydı güncellemek</b> istiyor musunuz?
            </p>
            <ul className="text-sm text-gray-800 bg-gray-50 rounded-lg p-2 mb-4 max-h-32 overflow-y-auto">
              {staffUpdateReview.candidates.map((c) => (
                <li key={c.id} className="py-0.5">• {c.name}</li>
              ))}
            </ul>
            <div className="flex flex-col gap-2">
              <button
                onClick={() => submitStaff(staffUpdateReview.data, { confirmSimilarNameUpdate: true })}
                className="w-full px-3 py-2 rounded-lg bg-amber-500 text-white text-sm hover:bg-amber-600"
              >
                Benzerliğe rağmen güncelle
              </button>
              <button
                onClick={() => setStaffUpdateReview(null)}
                className="w-full px-3 py-2 rounded-lg bg-gray-100 text-gray-700 text-sm hover:bg-gray-200"
              >
                Vazgeç
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


// Kişi kartı modal çerçevesi: panel görünür alana sığar, yalnız form gövdesi kayar; başlık, kapatma ve İptal/Kaydet görünür kalır.
function PersonModalFrame({ title, widthClass, onSubmit, onClose, saving, errorMessage, children }: { title: string; widthClass: string; onSubmit: (e: React.FormEvent) => void; onClose: () => void; saving: boolean; errorMessage?: string | null; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div data-testid="person-modal-panel" className={`bg-white rounded-lg w-full ${widthClass} max-h-full flex flex-col`}>
        <div className="flex justify-between p-4 pb-3 shrink-0">
          <h3 className="font-semibold">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Kapat"><X className="h-4 w-4" /></button>
        </div>
        <form onSubmit={onSubmit} className="flex flex-col min-h-0 flex-1 text-xs">
          <div data-testid="person-modal-body" className="space-y-3 overflow-y-auto min-h-0 flex-1 px-4">
            {children}
          </div>
          <ActionError message={errorMessage} className="mx-4 mt-2 shrink-0" />
          <div className="flex justify-end gap-2 p-4 pt-3 shrink-0">
            <button type="button" onClick={onClose} className="px-3 py-1 border rounded">İptal</button>
            <button type="submit" disabled={saving} className="px-3 py-1 bg-primary text-white rounded disabled:opacity-50">{saving ? "..." : "Kaydet"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

// Avukat Modal
function LawyerModal({ lawyer, permissionStatus = null, onSave, onClose, saving, errorMessage, onCardWritten }: { lawyer: any; permissionStatus?: LawyerDefaultPermissionsStatus | null; onSave: (data: any) => void; onClose: () => void; saving: boolean; errorMessage: string | null; onCardWritten?: (openedFormJson: string) => void }) {
  const [form, setForm] = useState(() => lawyerFormFrom(lawyer, permissionStatus));

  // K1-7-4B: kaydedilmemiş değişiklik tespiti (davet KAYDEDİLMİŞ kişi bilgisinden üretilir).
  // PR-1.5: aynı ilk-yükleme anı, güncelleme gövdesinin de referansıdır — dokunulmayan
  // alan gönderilmez, böylece sunucudan gelmeyen değer geri yazılıp SİLİNEMEZ.
  const lawyerInitialForm = useRef<typeof form | null>(null);
  if (lawyerInitialForm.current === null) lawyerInitialForm.current = form;
  const lawyerInitialJson = useRef<string | null>(null);
  if (lawyerInitialJson.current === null) lawyerInitialJson.current = JSON.stringify(form);
  const isLawyerDirty = lawyerInitialJson.current !== JSON.stringify(form);
  // FINAL-R01 K-02: pencere içi kart yazımı (davet / davet iptali / hesap bağlama) kart sürümünü değiştirir; sayfa
  // listeyi yeniden okuyup açık kartın sürümünü yeniler. Ölçüt formun AÇILDIĞI andaki değerleridir.
  const cardWritten = () => onCardWritten?.(lawyerInitialJson.current ?? "");

  // Avukat tipine göre varsayılan yetkileri ayarla
  const handleRankChange = (rank: string) => {
    let defaultPerms = { ...form.defaultPermissions };
    let canModify = false;
    let locked = false;
    
    switch (rank) {
      case 'PARTNER': // Ortak - Tüm yetkiler
        defaultPerms = {
          canEditCase: true, canGenerateDocs: true, canSyncUYAP: true,
          canViewFinance: true, canEditFinance: true, canChangeStatus: true, canEditParties: true,
        };
        canModify = true;
        break;
      case 'MANAGER': // Yönetici - Geniş yetkiler
        defaultPerms = {
          canEditCase: true, canGenerateDocs: true, canSyncUYAP: true,
          canViewFinance: true, canEditFinance: true, canChangeStatus: true, canEditParties: false,
        };
        canModify = true;
        break;
      case 'AUTHORIZED': // Yetkili Avukat
        defaultPerms = {
          canEditCase: true, canGenerateDocs: true, canSyncUYAP: false,
          canViewFinance: true, canEditFinance: false, canChangeStatus: false, canEditParties: false,
        };
        break;
      case 'LAWYER': // Avukat
        defaultPerms = {
          canEditCase: true, canGenerateDocs: true, canSyncUYAP: false,
          canViewFinance: false, canEditFinance: false, canChangeStatus: false, canEditParties: false,
        };
        break;
      case 'INTERN': // Stajyer
        defaultPerms = {
          canEditCase: false, canGenerateDocs: true, canSyncUYAP: false,
          canViewFinance: false, canEditFinance: false, canChangeStatus: false, canEditParties: false,
        };
        break;
    }
    
    setForm({ ...form, lawyerRank: rank, defaultPermissions: defaultPerms, canModifyOtherPermissions: canModify, permissionsLocked: locked });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim() || !form.surname.trim()) { alert("Ad ve Soyad zorunlu"); return; }
    // PR-1.5: GÜNCELLEMEDE yalnız değişen alanlar gönderilir. Form, sunucunun kapsama
    // gereği taşımadığı alanları boş başlatıyor; tamamını POST etmek o alanları siliyordu.
    // OLUŞTURMADA fark alınmaz — tüm alanlar gönderilir (davranış DEĞİŞMEZ).
    onSave(lawyer?.id ? buildLawyerUpdatePayload(lawyerInitialForm.current, form) : form);
  };

  const RANK_OPTIONS = [
    { value: 'PARTNER', label: 'Ortak Avukat', color: 'bg-purple-100 text-purple-700', desc: 'Tüm yetkiler + yetki yönetimi' },
    { value: 'MANAGER', label: 'Yönetici Avukat', color: 'bg-blue-100 text-blue-700', desc: 'Geniş yetkiler' },
    { value: 'AUTHORIZED', label: 'Yetkili Avukat', color: 'bg-green-100 text-green-700', desc: 'Standart yetkiler' },
    { value: 'LAWYER', label: 'Avukat', color: 'bg-gray-100 text-gray-700', desc: 'Temel yetkiler' },
    { value: 'INTERN', label: 'Stajyer Avukat', color: 'bg-orange-100 text-orange-700', desc: 'Kısıtlı yetkiler' },
  ];

  return (
    <PersonModalFrame title={lawyer ? "Avukat Düzenle" : "Yeni Avukat"} widthClass="max-w-2xl" onSubmit={handleSubmit} onClose={onClose} saving={saving} errorMessage={errorMessage}>
          {/* Kişisel Bilgiler */}
          <div className="grid grid-cols-4 gap-2">
            <div><label>Ad *</label><input value={form.name} onChange={e => setForm({...form, name: e.target.value})} required className="w-full border rounded px-2 py-1" /></div>
            <div><label>Soyad *</label><input value={form.surname} onChange={e => setForm({...form, surname: e.target.value})} required className="w-full border rounded px-2 py-1" /></div>
            <div><label>TCKN</label><input value={form.tckn} onChange={e => setForm({...form, tckn: e.target.value.replace(/\D/g, "")})} maxLength={11} className="w-full border rounded px-2 py-1" /></div>
            <div><label>Vergi No</label><input value={form.vergiNo} onChange={e => setForm({...form, vergiNo: e.target.value.replace(/\D/g, "")})} maxLength={10} className="w-full border rounded px-2 py-1" /></div>
          </div>
          
          {/* Avukat Tipi ve Mesleki Bilgiler */}
          <div className="p-3 bg-purple-50 border border-purple-200 rounded-lg">
            <p className="font-semibold text-purple-800 mb-2">👔 Avukat Tipi & Hiyerarşi</p>
            <div className="grid grid-cols-5 gap-2 mb-3">
              {RANK_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => handleRankChange(opt.value)}
                  className={`p-2 rounded-lg border-2 text-center transition-all ${
                    form.lawyerRank === opt.value 
                      ? 'border-purple-500 bg-purple-100' 
                      : 'border-gray-200 hover:border-purple-300'
                  }`}
                >
                  <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${opt.color}`}>{opt.label}</span>
                  <p className="text-[9px] text-gray-500 mt-1">{opt.desc}</p>
                </button>
              ))}
            </div>
            <div className="grid grid-cols-4 gap-2">
              <div><label>Unvan</label><select value={form.title} onChange={e => setForm({...form, title: e.target.value})} className="w-full border rounded px-1 py-1"><option value="">Oto</option><option value="Av.">Av.</option><option value="Stj. Av.">Stj. Av.</option></select></div>
              <div><label>Baro Sicil</label><input value={form.barNumber} onChange={e => setForm({...form, barNumber: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
              <div><label>Baro</label><input value={form.barCity} onChange={e => setForm({...form, barCity: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
              <div><label>Eski Rol</label><select value={form.role} onChange={e => setForm({...form, role: e.target.value})} className="w-full border rounded px-1 py-1"><option value="OWNER">Sahip</option><option value="PARTNER">Ortak</option><option value="EMPLOYEE">Avukat</option><option value="INTERN">Stajyer</option></select></div>
            </div>
          </div>

          {/* Varsayılan Yetkiler */}
          <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg">
            <p className="font-semibold text-blue-800 mb-1">🔐 Varsayılan Yetkiler</p>
            {/* K3-A: yalnız yönetimin (ADMIN/Ortak) avukat kartında KAYDETTİĞİ değer dosya açılışında anlık kopya olarak uygulanır */}
            <p data-testid="default-permissions-rule" className="text-xs text-blue-700 mb-2">Yeni açılan dosyalara, yönetimin (ADMIN kullanıcı veya Ortak avukat) bu avukat kartında kaydettiği değerler o anki hâliyle kopyalanır; sonraki değişiklik açılmış dosyaları değiştirmez. Yeni avukat oluştururken önceden doldurulan değerler uygulanmaz.</p>
            {lawyer?.id && <LawyerDefaultPermissionsStatusBlock status={permissionStatus} />}
            <div className="grid grid-cols-4 gap-2">
              <label className="flex items-center gap-1 p-1.5 bg-white rounded border hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={form.defaultPermissions.canEditCase} onChange={e => setForm({...form, defaultPermissions: {...form.defaultPermissions, canEditCase: e.target.checked}})} />
                <span>Dosya düzenleme</span>
              </label>
              <label className="flex items-center gap-1 p-1.5 bg-white rounded border hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={form.defaultPermissions.canGenerateDocs} onChange={e => setForm({...form, defaultPermissions: {...form.defaultPermissions, canGenerateDocs: e.target.checked}})} />
                <span>Evrak oluşturma</span>
              </label>
              <label className="flex items-center gap-1 p-1.5 bg-white rounded border hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={form.defaultPermissions.canSyncUYAP} onChange={e => setForm({...form, defaultPermissions: {...form.defaultPermissions, canSyncUYAP: e.target.checked}})} />
                <span>UYAP senkron</span>
              </label>
              <label className="flex items-center gap-1 p-1.5 bg-white rounded border hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={form.defaultPermissions.canViewFinance} onChange={e => setForm({...form, defaultPermissions: {...form.defaultPermissions, canViewFinance: e.target.checked}})} />
                <span>Hesap görme</span>
              </label>
              <label className="flex items-center gap-1 p-1.5 bg-white rounded border hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={form.defaultPermissions.canEditFinance} onChange={e => setForm({...form, defaultPermissions: {...form.defaultPermissions, canEditFinance: e.target.checked}})} />
                <span>Masraf düzenleme</span>
              </label>
              <label className="flex items-center gap-1 p-1.5 bg-white rounded border hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={form.defaultPermissions.canChangeStatus} onChange={e => setForm({...form, defaultPermissions: {...form.defaultPermissions, canChangeStatus: e.target.checked}})} />
                <span>Statü değiştirme</span>
              </label>
              <label className="flex items-center gap-1 p-1.5 bg-white rounded border hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={form.defaultPermissions.canEditParties} onChange={e => setForm({...form, defaultPermissions: {...form.defaultPermissions, canEditParties: e.target.checked}})} />
                <span>Taraf düzenleme</span>
              </label>
            </div>
            
            {/* Yetki Kilidi (Sadece Ortak görebilir) */}
            {(form.lawyerRank === 'PARTNER' || form.lawyerRank === 'MANAGER') && (
              <div className="mt-3 pt-3 border-t border-blue-200">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={form.permissionsLocked} onChange={e => setForm({...form, permissionsLocked: e.target.checked})} />
                  <div>
                    <span className="font-medium text-blue-800">🔒 Yetkileri kilitle</span>
                    <p className="text-[10px] text-blue-600">Kilitlenirse yönetici avukatlar bile bu avukatın yetkilerini değiştiremez</p>
                  </div>
                </label>
              </div>
            )}
          </div>

          {/* İletişim */}
          <div className="grid grid-cols-3 gap-2">
            <div><label>E-posta</label><input value={form.email} onChange={e => setForm({...form, email: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
            <div><label>Ofis Telefonu</label><input value={form.phone} onChange={e => setForm({...form, phone: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
            <div><label>Faks</label><input value={form.fax} onChange={e => setForm({...form, fax: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
            <div><label>Cep Telefonu</label><input value={form.mobilePhone} onChange={e => setForm({...form, mobilePhone: e.target.value})} placeholder="05XX..." className="w-full border rounded px-2 py-1" /></div>
            <div><label>WhatsApp</label><input value={form.whatsappPhone} onChange={e => setForm({...form, whatsappPhone: e.target.value})} placeholder="05XX... (opsiyonel)" className="w-full border rounded px-2 py-1" /></div>
          </div>
          <div>
            <label>Adres</label>
            <input value={form.address} onChange={e => setForm({...form, address: e.target.value})} placeholder="Büro adresi" className="w-full border rounded px-2 py-1" />
          </div>
          
          {/* Banka */}
          <div className="grid grid-cols-3 gap-2">
            <div><label>Banka</label><input value={form.bankName} onChange={e => setForm({...form, bankName: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
            <div><label>Şube</label><input value={form.branchName} onChange={e => setForm({...form, branchName: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
            <div><label>IBAN</label><input value={form.iban} onChange={e => setForm({...form, iban: e.target.value.toUpperCase()})} className="w-full border rounded px-2 py-1 font-mono" /></div>
          </div>
          
          {/* Genel Ayarlar */}
          <div className="flex flex-col gap-3 pt-2 border-t">
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              <label className="flex items-center gap-1"><input type="checkbox" checked={form.canSign} onChange={e => setForm({...form, canSign: e.target.checked})} />İmza yetkisi</label>
              <label className="flex items-center gap-1"><input type="checkbox" checked={form.canAppearInUyap} onChange={e => setForm({...form, canAppearInUyap: e.target.checked})} />UYAP</label>
              {(form.lawyerRank === 'PARTNER' || form.lawyerRank === 'MANAGER') && (
                <label className="flex items-center gap-1"><input type="checkbox" checked={form.canModifyOtherPermissions} onChange={e => setForm({...form, canModifyOtherPermissions: e.target.checked})} />Başkalarının yetkilerini değiştirebilir</label>
              )}
              {lawyer?.id && form.lawyerRank !== 'PARTNER' && (
                <label className="flex items-center gap-1" data-testid="lawyer-office-delegate-toggle"><input type="checkbox" checked={form.canApproveOfficeActions} onChange={e => setForm({...form, canApproveOfficeActions: e.target.checked})} aria-describedby="lawyer-office-delegate-scope" />{OFFICE_DELEGATE_LABEL}</label>
              )}
            </div>
            {lawyer?.id && form.lawyerRank !== 'PARTNER' && (
              <div id="lawyer-office-delegate-scope" data-testid="lawyer-office-delegate-scope" className="text-xs text-gray-600 -mt-1">
                <p>{OFFICE_DELEGATE_SCOPE_INTRO}</p>
                <ul className="list-disc pl-5">
                  {OFFICE_DELEGATE_SCOPE_ITEMS.map((item) => (<li key={item}>{item}</li>))}
                </ul>
                <p>{OFFICE_DELEGATE_SCOPE_CHANGE_NOTE}</p>
              </div>
            )}
            <div className="p-2 bg-amber-50 border border-amber-200 rounded">
              <label className="flex items-center gap-2 cursor-pointer">
                <input 
                  type="checkbox" 
                  checked={form.isDefaultForNewCases} 
                  onChange={e => setForm({...form, isDefaultForNewCases: e.target.checked})} 
                  className="w-4 h-4 rounded text-amber-600"
                />
                <div>
                  <span className="font-medium text-amber-800">⭐ Yeni takiplerde otomatik seç</span>
                  <p className="text-[10px] text-amber-600 mt-0.5">Bu avukat yeni takip oluşturulduğunda otomatik olarak seçili gelir</p>
                </div>
              </label>
            </div>
          </div>
          {lawyer?.id && (
            <PersonAccessInviteCard
              personType="lawyer"
              personId={lawyer.id}
              firstName={lawyer.name}
              lastName={lawyer.surname}
              email={lawyer.email}
              linked={!!lawyer.userId}
              formDirty={isLawyerDirty}
              onCardChanged={cardWritten}
            />
          )}
          {lawyer?.id && <AccountCardLinkCard personType="lawyer" personId={lawyer.id} personUserId={lawyer.userId ?? null} formDirty={isLawyerDirty} onLinked={cardWritten} />}
          {lawyer?.id && <LawyerAccountReopenCard lawyerId={lawyer.id} lawyerName={`${lawyer.name} ${lawyer.surname}`} personUserId={lawyer.userId ?? null} />}
          {lawyer?.id && <WorkScopePermissionCard personType="lawyer" personId={lawyer.id} formDirty={isLawyerDirty} />}
    </PersonModalFrame>
  );
}

// Banka Modal
function BankModal({ account, onSave, onClose, saving, errorMessage }: { account: BankAccount | null; onSave: (data: any) => void; onClose: () => void; saving: boolean; errorMessage?: string | null }) {
  const [form, setForm] = useState({
    bankName: account?.bankName || "", branchName: account?.branchName || "",
    iban: account?.iban || "", accountName: account?.accountName || "", isDefault: account?.isDefault || false,
  });

  const handleSubmit = (e: React.FormEvent) => { e.preventDefault(); onSave(form); };
  // Bilinmeyen (okuma yüzeyinde olmayan) alan düzenlemede yer tutucuyla gösterilir; boş bırakmak değeri silmez.
  const editHint = account ? "Değiştirmek için yazın" : undefined;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-white rounded-lg p-4 w-full max-w-sm">
        <div className="flex justify-between mb-3">
          <h3 className="font-semibold">{account ? "Hesap Düzenle" : "Yeni Hesap"}</h3>
          <button onClick={onClose}><X className="h-4 w-4" /></button>
        </div>
        <form onSubmit={handleSubmit} className="space-y-2 text-xs">
          {/* PR-2A1: kaydetme hatasi MODAL ICINDE gorunur; modal acik ve form korunur. */}
          <ActionError message={errorMessage} />
          <div className="grid grid-cols-2 gap-2">
            <div><label>{account ? "Banka" : "Banka *"}</label><input value={form.bankName} onChange={e => setForm({...form, bankName: e.target.value})} required={!account} placeholder={editHint} className="w-full border rounded px-2 py-1" /></div>
            <div><label>Şube</label><input value={form.branchName} onChange={e => setForm({...form, branchName: e.target.value})} placeholder={editHint} className="w-full border rounded px-2 py-1" /></div>
          </div>
          <div><label>{account ? "IBAN" : "IBAN *"}</label><input value={form.iban} onChange={e => setForm({...form, iban: e.target.value.toUpperCase().replace(/\s/g, "")})} required={!account} className="w-full border rounded px-2 py-1 font-mono" /></div>
          <div><label>Hesap Sahibi</label><input value={form.accountName} onChange={e => setForm({...form, accountName: e.target.value})} placeholder={editHint} className="w-full border rounded px-2 py-1" /></div>
          {account && <p data-testid="bank-edit-hint" className="text-[11px] text-gray-500">Boş bıraktığınız alanlar değişmez. IBAN maskeli gösterilir; değiştirmek için tam IBAN girin.</p>}
          <label className="flex items-center gap-1"><input type="checkbox" checked={form.isDefault} onChange={e => setForm({...form, isDefault: e.target.checked})} />Varsayılan hesap</label>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={onClose} className="px-3 py-1 border rounded">İptal</button>
            <button type="submit" disabled={saving} className="px-3 py-1 bg-primary text-white rounded disabled:opacity-50">{saving ? "..." : "Kaydet"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}


// Personel Modal
function StaffModal({ staff, onSave, onClose, saving, errorMessage = null, onCardWritten }: { staff: any; onSave: (data: any) => void; onClose: () => void; saving: boolean; errorMessage?: string | null; onCardWritten?: (openedFormJson: string) => void }) {
  const [form, setForm] = useState(() => staffFormFrom(staff));

  // K1-7-4B: kaydedilmemiş değişiklik tespiti (davet KAYDEDİLMİŞ kişi bilgisinden üretilir).
  const staffInitialJson = useRef<string | null>(null);
  if (staffInitialJson.current === null) staffInitialJson.current = JSON.stringify(form);
  const isStaffDirty = staffInitialJson.current !== JSON.stringify(form);
  // FINAL-R01 K-02: bkz. LawyerModal `cardWritten`.
  const cardWritten = () => onCardWritten?.(staffInitialJson.current ?? "");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.firstName.trim() || !form.lastName.trim()) { alert("Ad ve Soyad zorunlu"); return; }
    onSave(form);
  };

  return (
    <PersonModalFrame title={staff ? "Personel Düzenle" : "Yeni Personel"} widthClass="max-w-md" onSubmit={handleSubmit} onClose={onClose} saving={saving} errorMessage={errorMessage}>
          <div className="grid grid-cols-2 gap-2">
            <div><label>Ad *</label><input value={form.firstName} onChange={e => setForm({...form, firstName: e.target.value})} required className="w-full border rounded px-2 py-1" /></div>
            <div><label>Soyad *</label><input value={form.lastName} onChange={e => setForm({...form, lastName: e.target.value})} required className="w-full border rounded px-2 py-1" /></div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div><label>TCKN</label><input value={form.tckn} onChange={e => setForm({...form, tckn: e.target.value.replace(/\D/g, "")})} maxLength={11} className="w-full border rounded px-2 py-1" /></div>
            <div>
              <label>Personel Türü *</label>
              <select value={form.staffType} onChange={e => setForm({...form, staffType: e.target.value})} className="w-full border rounded px-2 py-1">
                {STAFF_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div><label>E-posta</label><input value={form.email} onChange={e => setForm({...form, email: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
            <div><label>Ofis Telefonu</label><input value={form.phone} onChange={e => setForm({...form, phone: e.target.value})} className="w-full border rounded px-2 py-1" /></div>
            <div><label>Cep Telefonu</label><input value={form.mobilePhone} onChange={e => setForm({...form, mobilePhone: e.target.value})} placeholder="05XX..." className="w-full border rounded px-2 py-1" /></div>
            <div><label>WhatsApp</label><input value={form.whatsappPhone} onChange={e => setForm({...form, whatsappPhone: e.target.value})} placeholder="05XX... (opsiyonel)" className="w-full border rounded px-2 py-1" /></div>
          </div>
          <div className="pt-2 border-t">
            <p className="font-medium mb-2">Yetkiler</p>
            {/* F02-C / OFP-10 (owner F02 uygulama talimatı 2026-10-29; STF-PRD-RBAC-001, OFF-INV-03): personel kartındaki
                izin kutularından YALNIZ ikisi API'de karar noktasında okunur — `canSeeFinance` (claim-item yazma kapısı) ve
                `canPrepareCollectionDisposition` (FD hazırlık yeterliliği). Diğer beşi (`canCreateCase`, `canEditCase`,
                `canGenerateDocuments`, `canApproveDocuments`, `canApproveFinance`) yalnız kaydedilip projeksiyonla geri okunur;
                hiçbir yetki kararını değiştirmez (ölçüm: apps/api/src tarama, 2026-10-29). Ekran yalnız ETKİLİ yetkiyi
                işaretlenebilir gösterir: etkisiz kutular pasif (disabled) ve "şu an uygulanmıyor" etiketlidir; kayıtlı değer
                korunur ve aynen gönderilir (veri kaybı yok). Tüketimleri T-5/T-12 (rütbe → işlem) kararından sonra açılır. */}
            <div className="grid grid-cols-2 gap-2">
              <label className="flex items-center gap-1 text-gray-500" title="Şu an hiçbir yetki kararında okunmuyor (ayrılmış alan) — T-5/T-12 kararından sonra etkinleşir">
                <input type="checkbox" checked={form.canCreateCase} disabled readOnly />Dosya oluşturabilir <span className="text-gray-400">(şu an uygulanmıyor)</span>
              </label>
              <label className="flex items-center gap-1 text-gray-500" title="Şu an hiçbir yetki kararında okunmuyor (ayrılmış alan) — T-5/T-12 kararından sonra etkinleşir">
                <input type="checkbox" checked={form.canEditCase} disabled readOnly />Dosya düzenleyebilir <span className="text-gray-400">(şu an uygulanmıyor)</span>
              </label>
              <label className="flex items-center gap-1 text-gray-500" title="Şu an hiçbir yetki kararında okunmuyor (ayrılmış alan) — T-5/T-12 kararından sonra etkinleşir">
                <input type="checkbox" checked={form.canGenerateDocuments} disabled readOnly />Belge hazırlayabilir <span className="text-gray-400">(şu an uygulanmıyor)</span>
              </label>
              <label className="flex items-center gap-1 text-gray-500" title="Şu an hiçbir yetki kararında okunmuyor (ayrılmış alan) — T-5/T-12 kararından sonra etkinleşir">
                <input type="checkbox" checked={form.canApproveDocuments} disabled readOnly />Belge onaylayabilir <span className="text-gray-400">(şu an uygulanmıyor)</span>
              </label>
              <label className="flex items-center gap-1" title="Gerçek yetki kapısı: alacak kalemi yazma (claim-item-write-gate)"><input type="checkbox" checked={form.canSeeFinance} onChange={e => setForm({...form, canSeeFinance: e.target.checked})} />Muhasebe görebilir</label>
              {/* ACT-21 (2026-07-05): canApproveFinance backend'de hiçbir yerde enforce edilmiyor (yalnız
                  persist ediliyor, staff.service.ts) — Staff hiçbir zaman final approver olamaz (kilitli
                  politika). F02-C: etiketin yanında kutu da pasifleştirildi; değer korunur. */}
              <label className="flex items-center gap-1 text-gray-500" title="Şu an backend'de kontrol edilmiyor (ayrılmış alan) — Staff nihai onaylayıcı olamaz">
                <input type="checkbox" checked={form.canApproveFinance} disabled readOnly />
                Muhasebe onaylayabilir <span className="text-gray-400">(şu an uygulanmıyor)</span>
              </label>
              {/* ACT-21: canPrepareCollectionDisposition gerçek bir yetki kapısıdır (disposition-posting.service.ts)
                  AMA yalnız hazırlık/öneri — nihai onay değil (schema.prisma yorumuyla tutarlı). */}
              <label className="flex items-center gap-1" title="Yalnız hazırlık/öneri yetkisi — nihai onay değil">
                <input type="checkbox" checked={form.canPrepareCollectionDisposition} onChange={e => setForm({...form, canPrepareCollectionDisposition: e.target.checked})} />
                Tahsilat dağıtımı hazırlayabilir <span className="text-gray-400">(nihai onay değil)</span>
              </label>
            </div>
          </div>
          {/* Varsayılan Seçeneği */}
          <div className="p-2 bg-amber-50 border border-amber-200 rounded">
            <label className="flex items-center gap-2 cursor-pointer">
              <input 
                type="checkbox" 
                checked={form.isDefaultForNewCases} 
                onChange={e => setForm({...form, isDefaultForNewCases: e.target.checked})} 
                className="w-4 h-4 rounded text-amber-600"
              />
              <div>
                <span className="font-medium text-amber-800">⭐ Yeni takiplerde otomatik seç</span>
                <p className="text-[10px] text-amber-600 mt-0.5">Bu personel yeni takip oluşturulduğunda otomatik olarak seçili gelir</p>
              </div>
            </label>
          </div>
          {staff?.id && (
            <PersonAccessInviteCard
              personType="staff"
              personId={staff.id}
              firstName={staff.firstName}
              lastName={staff.lastName}
              email={staff.email}
              formDirty={isStaffDirty}
              onCardChanged={cardWritten}
            />
          )}
          {staff?.id && <AccountCardLinkCard personType="staff" personId={staff.id} personUserId={staff.userId ?? null} formDirty={isStaffDirty} onLinked={cardWritten} />}
          {staff?.id && (
            <StaffAccountReopenCard
              staffId={staff.id}
              personUserId={staff.userId ?? null}
              staffName={`${staff.firstName ?? ""} ${staff.lastName ?? ""}`.trim() || "Personel"}
              formDirty={isStaffDirty}
            />
          )}
          {staff?.id && <WorkScopePermissionCard personType="staff" personId={staff.id} formDirty={isStaffDirty} />}
    </PersonModalFrame>
  );
}

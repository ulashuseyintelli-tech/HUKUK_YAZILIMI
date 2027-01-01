"use client";

import { NafakaMonthsDialog } from "@/components/claim-item/NafakaMonthsForm";
import { isNafakaCase } from "@/lib/nafaka-months";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { isAllocationHeldCollection, isPaymentRatePendingCollection } from "@/lib/collection-allocation-hold";
import { deriveFinanceSourceStatus, financeSourceContextKey } from "@/lib/operation-deck-finance-sources";
import { isClientFinanceDenied, RECOVERY_HIDDEN_REASON } from "@/lib/recovery-scope";
import { FxClaimCard } from "@/components/case/FxClaimCard";
import { recordCurrencySuffix, sharedRecordCurrency } from "@/lib/record-currency-display";
import { statusApprovalPendingMessage } from "@/lib/guarded-edge";
import { useGuardedAction } from "@/components/guarded-edge/use-guarded-action";
import { useParams, useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  ArrowLeft,
  Loader2,
  Edit,
  Trash2,
  RefreshCw,
  Save,
  X,
  AlertTriangle,
  Link2,
  ChevronRight,
  ChevronDown,
  CheckCircle2,
  XCircle,
  Building2,
  CreditCard,
  Copy,
  Info,
  User,
  Shield,
  Bell,
  FileText,
  Eye,
  EyeOff,
  Settings,
  Phone,
  Mail,
  MapPin,
  Users,
  Receipt,
  Clock,
  FolderOpen,
  MessageSquare,
  PlusCircle,
  PauseCircle,
  Search,
  UserMinus,
} from "lucide-react";
import { api, DebtorListItemDTO, DebtorsSummaryDTO, CollectionDispositionDTO, PostCollectionDispositionLineDTO, GenerateDistributionRecommendationDTO } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { useCaseTaskCreateDenied } from "@/lib/case-task-create-permission";
import { recordedPrincipal } from "@/lib/fx-claim";
import { caseStaffEditFields, buildCaseStaffPatch, type CaseStaffEditFields } from "@/lib/case-staff-edit";
import { buildCaseLawyerPatch, caseAssignmentSaveErrorMessage, caseTeamMembershipErrorMessage, type CaseLawyerEditState } from "@/lib/case-lawyer-edit";
import {
  CASE_STAFF_ROLE_OPTIONS,
  CASE_STAFF_ROLE_GROUP_LABEL,
  CASE_STAFF_ROLE_HELP_TEXT,
  caseStaffRoleLabel,
  normalizeCaseStaffRole,
} from "@/lib/case-staff-role";
import { ResponsibilityAtPanel } from "@/components/case/responsibility-at-panel";
import { ResponsibilityHistoryPanel } from "@/components/case/responsibility-history-panel";
import { LegalResponsibleLawyerModal } from "@/components/case/LegalResponsibleLawyerModal";
import { LegalResponsibleDrawerAction } from "@/components/case/legal-responsible-drawer-action";
import { useAuth } from "@/lib/auth-context";
import { PaymentInstructionModal } from "@/components/payment/PaymentInstructionModal";
import { ExpenseRequestModal, BalanceWidget } from "@/components/expense";
import { ManualJournalSection } from "@/components/client-accounting/ManualJournalSection";
import { UnownedExpenseSection } from "@/components/client-accounting/UnownedExpenseSection";
import { SendMessageModal } from "@/components/message/SendMessageModal";
import { DebtorsSummaryBar, DebtorRow, ServiceStatusBadge, AlertBadge, DebtorDetailDrawer } from "@/components/debtor";
import { UyapExportButton } from "@/components/uyap-export/UyapExportButton";
import { DueModal, CollectionModal, SecurityDepositPanel, HesapOzetiPanel, BalanceShadowDiffPanel } from "@/components/finance";
import { dueApprovalNotice, dueBlockNotice } from "@/components/finance/DueModal";
import { OperationDeck } from "@/components/case-detail";
import { IIK78_STATUTORY_INACTIVITY_DAYS } from "@/lib/iik78-inactivity";
import { reviewSubmittedNotice } from "@/lib/task-review";
import { CaseTaskCancelModal, CaseTaskCreateModal } from "@/components/case-detail/CaseTaskCreateModal";
import {
  CASE_TASK_MAX_PAGES,
  CASE_TASK_OPEN_STATUSES,
  CASE_TASK_PAGE_SIZE,
  taskRowToDeckTask,
  taskRowsFromListResponse,
  type CaseDeckTask,
} from "@/lib/case-task-deck";
import { deckPriorityOf } from "@/lib/case-task-deck";
import IntakeLinksCard from "@/components/case/IntakeLinksCard";
import { IntelStatementSection } from "@/components/case/IntelStatementSection";
import { ClientApprovalLedgerCard } from "@/components/case/ClientApprovalLedgerCard";
import { ClaimItemPanel } from "@/components/claim-item";
import { HacizHistoryCard } from "@/components/case/HacizHistoryCard";
import { SeizureLetterCard } from "@/components/case/SeizureLetterCard";
import { ThirdPartyCard } from "@/components/case/ThirdPartyCard";
import { TebligatCard } from "@/components/case/TebligatCard";
import { PreHacizRiskCard } from "@/components/case/PreHacizRiskCard";
import { CaseLimitationWarnings } from "@/components/case/CaseLimitationWarnings";
import { CaseBasisDocumentCard } from "@/components/case/CaseBasisDocumentCard";
import { CasePledgeCard } from "@/components/case/CasePledgeCard";
import { CASE_SECTIONS } from "@/lib/engine-reason-guide";
import { CaseOutputDisputeCard } from "@/components/case/CaseOutputDisputeCard";
import { PendingTextPreview } from "@/components/case/PendingTextPreview";
import { ResponsiblePersonPicker } from "@/components/case/responsible-person-picker";
import {
  getBalanceShadowDisplayDate,
  shouldShowBalanceShadowDisplay,
} from "@/lib/balance-shadow-display";
import {
  getGuardedPrimaryDisplayDate,
  shouldEnableGuardedPrimaryDisplayPilot,
} from "@/lib/guarded-primary-display";
import { getInterestReadDisplayLabel } from "@/lib/interest-type-resolver";
import { caseLawyerPermissionsForDisplay } from "@/lib/case-lawyer-permissions";
import { clientResolvedAddress, type ClientAddressSource } from "@/lib/client-display";

// ============================================
// TİPLER
// ============================================

interface BankAccount {
  id: string;
  bankName: string;
  branchName?: string;
  iban: string;
  accountHolder?: string;
  isPrimary?: boolean;
}

type CaseClientAddress = { line: string | null; source: ClientAddressSource };

interface CaseDetail {
  id: string;
  fileNumber: string;
  executionFileNumber?: string;
  type: string;
  subType?: string;
  status: string;
  caseStatus: string;
  showToClient?: boolean; // müvekkil portalı dosya listesinde görünür mü
  canChangeClientVisibility?: boolean; // F09 K16: sunucu kararı; yazma ucu yetkiyi yeniden denetler
  executionPath: string;
  caseDate: string;
  principalAmount?: number;
  currency?: string;
  // Döviz talebi (K-20); boş alan "belirlenmedi" gösterilir
  fxClaimForm?: string | null;
  exchangeDate?: string | null;
  fxRateType?: string | null;
  fxRate?: string | number | null;
  fxRateSource?: string | null;
  fxTlEquivalent?: string | number | null;
  uyapBirimKodu?: string;
  createdAt: string;
  workflowStage?: string;
  subCategory?: string;
  sorumluPersonel?: { id: string; name: string; surname: string }; // Dosya Sorumlusu (Case.sorumluPersonelId → User; koordinatör)
  lastAutoActionAt?: string; // Son işlem tarihi (eski alan)
  lastEnforcementActionAt?: string; // Son icrai işlem tarihi (İİK 78 için)
  executionOffice?: {
    id: string;
    name: string;
    city: string;
    uyapCode?: string;
    bankName?: string;
    branchName?: string;
    iban?: string;
  };
  client?: {
    id: string;
    name: string;
    displayName?: string;
    type?: 'INDIVIDUAL' | 'COMPANY' | 'PUBLIC';
    tckn?: string;
    vkn?: string;
    taxOffice?: string;
    phone?: string;
    email?: string;
    address?: string;
    city?: string;
    district?: string;
    bankAccounts?: BankAccount[];
    isActive?: boolean; // RFA-010: pasif müvekkil [Pasif] etiketi için
    resolvedAddress?: CaseClientAddress;
  };
  caseClients?: {
    id: string;
    role?: string;
    client: {
      id: string;
      name: string;
      displayName?: string;
      type?: 'INDIVIDUAL' | 'COMPANY' | 'PUBLIC';
      tckn?: string;
      vkn?: string;
      taxOffice?: string;
      phone?: string;
      email?: string;
      address?: string;
      city?: string;
      district?: string;
      bankAccounts?: BankAccount[];
      isActive?: boolean; // RFA-010: pasif müvekkil [Pasif] etiketi için
      resolvedAddress?: CaseClientAddress;
    };
  }[];
  debtors: {
    id: string;
    role: string;
    lifecycleStatus?: string;
    debtorLawyerName?: string | null;
    debtor: {
      id: string;
      name: string;
      displayName?: string;
      tckn?: string;
    };
  }[];
  lawyers?: {
    id: string;
    canSign: boolean;
    role?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
    caseRole?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN'; // alias for role
    isResponsible?: boolean;
    casePermissions?: {
      canEditCase?: boolean;
      canGenerateDocs?: boolean;
      canSyncUYAP?: boolean;
      canViewFinance?: boolean;
      canEditFinance?: boolean;
      canChangeStatus?: boolean;
      canEditParties?: boolean;
    };
    receiveNotifications?: boolean;
    permissions?: {
      canEditCase?: boolean;
      canGenerateDocs?: boolean;
      canSyncUYAP?: boolean;
      canViewFinance?: boolean;
      canEditFinance?: boolean;
      canChangeStatus?: boolean;
      canEditParties?: boolean;
      receivesNotifications?: boolean;
    };
    lawyer: {
      id: string;
      name: string;
      surname: string;
      barNumber?: string;
      phone?: string;
      email?: string;
      address?: string;
      bankName?: string;
      branchName?: string;
      iban?: string;
      lawyerRank?: 'PARTNER' | 'MANAGER' | 'AUTHORIZED' | 'LAWYER' | 'INTERN';
      defaultPermissions?: {
        canEditCase?: boolean;
        canGenerateDocs?: boolean;
        canSyncUYAP?: boolean;
        canViewFinance?: boolean;
        canEditFinance?: boolean;
        canChangeStatus?: boolean;
        canEditParties?: boolean;
      };
      isActive?: boolean; // RFA-010: pasif avukat [Pasif] etiketi için
    };
  }[];
  staff?: {
    id: string;
    // PR-ASSIGN-3c: CaseStaff model alanları (getCaseStaff tüm CaseStaff scalar'larını döndürür).
    // Bayat `canSign` KALDIRILDI — lawyer-kopyasıydı, CaseStaff modelinde yok (bkz. case-staff-edit.ts).
    roleOnCase?: string;
    canEdit?: boolean;
    canApprove?: boolean;
    canView?: boolean;
    receiveNotifications?: boolean;
    staffMember: {
      id: string;
      firstName: string;
      lastName: string;
      staffType?: string;
      phone?: string;
      email?: string;
      isActive?: boolean; // RFA-010: pasif personel [Pasif] etiketi için
    };
  }[];
  claimItems?: any[];
  instruments?: any[];
  formType?: { id: string; name: string; code: string };
}

// Avukat Drawer için tip
interface SelectedLawyer {
  caseLawyerId: string;
  lawyerId: string;
  name: string;
  surname: string;
  barNumber?: string;
  phone?: string;
  email?: string;
  address?: string;
  bankName?: string;
  branchName?: string;
  iban?: string;
  canSign: boolean;
  caseRole?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
  lawyerRank?: 'PARTNER' | 'MANAGER' | 'AUTHORIZED' | 'LAWYER' | 'INTERN';
  permissions?: {
    canEditCase?: boolean;
    canGenerateDocs?: boolean;
    canSyncUYAP?: boolean;
    canViewFinance?: boolean;
    canEditFinance?: boolean;
    canChangeStatus?: boolean;
    canEditParties?: boolean;
    receivesNotifications?: boolean;
  };
  /** false: dosyada hiç yetki tanımlı değil — sunucu tüm dosya işlemlerini yetkisiz sayar */
  permissionsDefined?: boolean;
}

// ============================================
// YARDIMCI FONKSİYONLAR
// ============================================

const formatDate = (date: string) => {
  if (!date) return '-';
  return new Date(date).toLocaleDateString('tr-TR');
};

const formatDateTime = (date: string) => {
  if (!date) return '-';
  return new Date(date).toLocaleString('tr-TR', { 
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  });
};

const calculateDayCount = (startDate: string): number => {
  if (!startDate) return 0;
  const start = new Date(startDate);
  const now = new Date();
  const diffTime = Math.abs(now.getTime() - start.getTime());
  return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
};

const getDayCountStyle = (days: number) => {
  if (days <= 180) return { bg: 'bg-green-50', border: 'border-green-200', text: 'text-green-700' };
  if (days <= 720) return { bg: 'bg-yellow-50', border: 'border-yellow-200', text: 'text-yellow-700' };
  return { bg: 'bg-red-50', border: 'border-red-200', text: 'text-red-700' };
};

// Kalan gün hesaplama (son icrai işlem tarihinden itibaren yasal süre - İİK 78).
// F03-D2 (K6-b): süre yasal 1 yıldır; büro ayarından ALINMAZ (ayar yalnız saklanır).
const INACTIVITY_THRESHOLD_DAYS = IIK78_STATUTORY_INACTIVITY_DAYS;
const UYAP_SCOPE_NOTE = 'İşlem/dosya kapsamı doğrulanmadı. Gönderim yetkisi ayrıca denetlenir.';

const calculateRemainingDays = (caseDate: string, lastEnforcementDate?: string): number => {
  // Son icrai işlem tarihi varsa onu kullan, yoksa takip açılış tarihini
  const baseDate = lastEnforcementDate ? new Date(lastEnforcementDate) : new Date(caseDate);
  const now = new Date();
  const daysPassed = Math.ceil((now.getTime() - baseDate.getTime()) / (1000 * 60 * 60 * 24));
  return INACTIVITY_THRESHOLD_DAYS - daysPassed;
};

// Kalan gün renk skalası ve etiket - rafine renkler
const getRemainingDaysStyle = (days: number) => {
  if (days <= 0) return { text: 'text-white', bg: 'bg-black', border: 'border-black', label: 'Kritik' };
  if (days <= 60) return { text: 'text-red-600', bg: 'bg-red-100', border: 'border-red-300', label: 'Riskli' };
  if (days <= 180) return { text: 'text-yellow-600', bg: 'bg-yellow-100', border: 'border-yellow-300', label: 'Dikkat' };
  return { text: 'text-[#1E8E5A]', bg: 'bg-[#E6F6EC]', border: 'border-[#BFE6CF]', label: 'Güvenli' };
};

// IBAN maskeleme
const maskIban = (iban: string) => {
  if (!iban || iban.length < 10) return iban;
  return `${iban.slice(0, 4)}...${iban.slice(-4)}`;
};

// Panoya kopyalama
const copyToClipboard = async (text: string, label: string) => {
  try {
    await navigator.clipboard.writeText(text);
    // Toast notification yerine basit alert (sonra toast eklenebilir)
    console.log(`${label} kopyalandı: ${text}`);
    return true;
  } catch (err) {
    console.error('Kopyalama hatası:', err);
    return false;
  }
};

const caseTypeLabels: Record<string, string> = {
  GENERAL_EXECUTION: "Genel Haciz Yoluyla Takip",
  MORTGAGE: "İpotekli Takip",
  PLEDGE: "Rehinli Takip",
  CHECK: "Kambiyo Senetleri (Çek)",
  BOND: "Kambiyo Senetleri (Senet)",
  RENTAL: "Kira Takibi",
  BANKRUPTCY: "İflas Takibi",
  OTHER: "Diğer",
};

const caseTypeShort: Record<string, string> = {
  GENERAL_EXECUTION: "Genel Haciz",
  MORTGAGE: "İpotekli",
  PLEDGE: "Rehinli",
  CHECK: "Çek (Kambiyo)",
  BOND: "Senet (Kambiyo)",
  RENTAL: "Kira",
  BANKRUPTCY: "İflas",
  OTHER: "Diğer",
};

const statusOptions = [
  { value: 'DERDEST', label: 'Derdest', color: 'text-blue-600', description: 'Aktif takip' },
  { value: 'ISLEMDE', label: 'İşlemde', color: 'text-blue-500', description: 'İşlem yapılıyor' },
  { value: 'DERKENAR', label: 'Derkenar', color: 'text-amber-600', description: 'Beklemede' },
  { value: 'HITAM', label: 'Hitam', color: 'text-green-600', description: 'Sonuçlandı' },
  { value: 'INFAZ', label: 'İnfaz', color: 'text-green-700', description: 'İnfaz edildi' },
  { value: 'MUVEKKILE_IADE', label: 'Müvekkile İade', color: 'text-purple-600', description: 'Müvekkile iade edildi' },
  { value: 'ACIZ', label: 'Aciz', color: 'text-red-600', description: 'Aciz vesikası' },
  { value: 'BATAK', label: 'Batak', color: 'text-red-700', description: 'Tahsil imkansız' },
  { value: 'MAHSUP', label: 'Mahsup', color: 'text-gray-600', description: 'Mahsup edildi' },
  { value: 'TEMLIK', label: 'Temlik', color: 'text-indigo-600', description: 'Temlik edildi' },
  { value: 'AZIL', label: 'Azil', color: 'text-orange-600', description: 'Vekalet sona erdi' },
  { value: 'FERAGAT', label: 'Feragat', color: 'text-gray-500', description: 'Alacaklı vazgeçti' },
  { value: 'SULH', label: 'Sulh', color: 'text-teal-600', description: 'Taraflar anlaştı' },
];

const executionPathOptions = [
  { value: 'HACIZ', label: 'HACİZ' },
  { value: 'IFLAS', label: 'İFLAS' },
  { value: 'REHIN', label: 'REHİN' },
  { value: 'TAHLIYE', label: 'TAHLİYE' },
];

const subCategoryOptions = [
  { value: 'GENEL', label: 'GENEL' },
  { value: 'NAFAKA', label: 'NAFAKA' },
  { value: 'DOVIZ', label: 'DÖVİZ' },
  { value: 'KIRA', label: 'KİRA' },
];

// ============================================
// BLOCK FIELD COMPONENT
// ============================================

interface BlockFieldProps {
  label: string;
  value: string | number | undefined;
  editable?: boolean;
  editMode?: boolean;
  type?: 'text' | 'select';
  options?: { value: string; label: string }[];
  onChange?: (value: string) => void;
  onSave?: (value: string) => void;
  large?: boolean;
  placeholder?: string;
}

function BlockField({ label, value, editable = false, editMode = false, type = 'text', options = [], onChange, onSave, large = false, placeholder }: BlockFieldProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [localValue, setLocalValue] = useState(value?.toString() || '');
  const inputRef = useRef<HTMLInputElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  
  // value prop değiştiğinde localValue'yu güncelle
  useEffect(() => {
    setLocalValue(value?.toString() || '');
  }, [value]);

  // Edit moduna girince input'a focus
  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);
  
  const doSave = () => {
    console.log('BlockField doSave called:', label, 'value:', localValue, 'original:', value);
    setIsEditing(false);
    if (onSave && localValue !== (value?.toString() || '')) {
      console.log('BlockField calling onSave:', label, localValue);
      onSave(localValue);
    }
  };

  const handleBlur = (e: React.FocusEvent) => {
    // Eğer kaydet butonuna tıklandıysa, blur'u yoksay (buton kendi save'ini yapacak)
    if (saveButtonRef.current?.contains(e.relatedTarget as Node)) {
      return;
    }
    doSave();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      doSave();
    } else if (e.key === 'Escape') {
      setLocalValue(value?.toString() || '');
      setIsEditing(false);
    }
  };
  
  const displayValue = value || '';
  const isEmpty = !displayValue;
  const defaultPlaceholder = placeholder || (large ? 'Dosya no girin' : 'Girin');

  // Global editMode aktifse veya local edit modundaysa
  const showInput = editable && (editMode || isEditing);
  
  return (
    <div>
      <p className="text-[10px] text-gray-500 uppercase tracking-wide mb-0.5">{label}</p>
      {showInput ? (
        <div className="flex gap-1">
          {type === 'select' ? (
            <select 
              value={localValue} 
              onChange={(e) => setLocalValue(e.target.value)} 
              onBlur={handleBlur}
              className={`flex-1 bg-white border border-blue-400 rounded px-2 py-1.5 ${large ? 'text-lg font-bold' : 'text-sm font-semibold'} focus:ring-2 focus:ring-blue-200 focus:outline-none`}
            >
              {options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>
          ) : (
            <input 
              ref={inputRef}
              type="text" 
              value={localValue} 
              onChange={(e) => setLocalValue(e.target.value)} 
              onBlur={handleBlur}
              onKeyDown={handleKeyDown}
              placeholder={defaultPlaceholder}
              className={`flex-1 bg-white border border-blue-400 rounded px-2 py-1.5 ${large ? 'text-lg font-bold' : 'text-sm font-semibold'} focus:ring-2 focus:ring-blue-200 focus:outline-none`} 
            />
          )}
          <button 
            ref={saveButtonRef}
            onClick={doSave}
            className="px-2 py-1 bg-blue-600 text-white rounded hover:bg-blue-700 text-xs"
            title="Kaydet"
          >
            <Save className="h-3 w-3" />
          </button>
        </div>
      ) : isEmpty && editable ? (
        // Boş ve düzenlenebilir - soft çerçeveli kutu + edit butonu
        <div className="flex items-center gap-2">
          <div className="flex-1 border border-dashed border-amber-300 bg-amber-50/50 rounded px-3 py-2">
            <span className={`text-amber-600/70 italic ${large ? 'text-base' : 'text-sm'}`}>
              {defaultPlaceholder}
            </span>
          </div>
          <button 
            onClick={() => setIsEditing(true)}
            className="p-2 border border-purple-300 bg-purple-50 rounded hover:bg-purple-100 transition-colors"
            title="Düzenle"
          >
            <Edit className="h-4 w-4 text-purple-600" />
          </button>
        </div>
      ) : (
        // Değer var veya düzenlenemez
        <div className="flex items-center gap-2">
          <span className={`flex-1 ${large ? 'text-lg font-bold text-blue-700' : 'text-sm font-semibold text-gray-900'}`}>
            {displayValue || '—'}
          </span>
          {editable && (
            <button 
              onClick={() => setIsEditing(true)}
              className="p-1.5 border border-gray-200 bg-gray-50 rounded hover:bg-gray-100 hover:border-purple-300 transition-colors"
              title="Düzenle"
            >
              <Edit className="h-3 w-3 text-gray-500 hover:text-purple-600" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================
// EXECUTION OFFICE SELECT COMPONENT
// ============================================

interface ExecutionOfficeSelectProps {
  value: string;
  offices: any[];
  loading: boolean;
  saving: boolean;
  onChange: (officeId: string) => void;
  currentOfficeName?: string;
  // WSMR-A4z: okuma HATASI, listenin "İcra dairesi yok" ile AYNI gorunmesini
  // ONLEMEK icin ayri gecirilir. Liste zaten bossa secim yapilamaz — fail-closed
  // yapi bu ayrimdan BAGIMSIZ zaten dogru; tek eksik gorunurlukti.
  loadError?: string | null;
  onRetry?: () => void;
}

function ExecutionOfficeSelect({ value, offices, loading, saving, onChange, currentOfficeName, loadError, onRetry }: ExecutionOfficeSelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Dışarı tıklandığında kapat
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Filtreleme
  const filteredOffices = offices.filter((office: any) => {
    const searchLower = search.toLowerCase();
    return (
      office.name?.toLowerCase().includes(searchLower) ||
      office.city?.toLowerCase().includes(searchLower) ||
      office.district?.toLowerCase().includes(searchLower)
    );
  });

  const handleSelect = (officeId: string) => {
    onChange(officeId);
    setIsOpen(false);
    setSearch('');
  };

  return (
    <div className="relative" ref={dropdownRef}>
      {/* Seçili değer veya input */}
      <div
        onClick={() => { setIsOpen(true); setTimeout(() => inputRef.current?.focus(), 50); }}
        className={`w-full border rounded-lg px-3 py-2 text-sm bg-white cursor-pointer flex items-center justify-between ${
          isOpen ? 'border-purple-400 ring-2 ring-purple-200' : 'border-purple-300 hover:border-purple-400'
        } ${(saving || loading) ? 'opacity-50 pointer-events-none' : ''}`}
      >
        <span className={currentOfficeName ? 'text-gray-900' : 'text-gray-400'}>
          {loading ? 'Yükleniyor...' : (currentOfficeName || '— Seçiniz —')}
        </span>
        <ChevronRight className={`h-4 w-4 text-gray-400 transition-transform ${isOpen ? 'rotate-90' : ''}`} />
      </div>

      {/* Dropdown */}
      {isOpen && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg max-h-72 overflow-hidden">
          {/* Arama */}
          <div className="p-2 border-b sticky top-0 bg-white">
            <input
              ref={inputRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="İcra dairesi ara... (il, ilçe veya ad)"
              className="w-full border border-gray-300 rounded px-3 py-2 text-sm focus:ring-2 focus:ring-purple-200 focus:border-purple-400"
              autoFocus
            />
          </div>

          {/* Liste */}
          <div className="max-h-52 overflow-y-auto">
            {/* Seçimi kaldır seçeneği */}
            {value && (
              <div
                onClick={() => handleSelect('')}
                className="px-3 py-2 text-sm text-red-600 hover:bg-red-50 cursor-pointer border-b flex items-center gap-2"
              >
                <X className="h-3 w-3" /> Seçimi Kaldır
              </div>
            )}

            {loadError && filteredOffices.length === 0 && !search ? (
              // WSMR-A4z: okuma HATASI "İcra dairesi yok" ile AYNI UI DEGILDIR.
              <div className="px-3 py-4 text-center" role="alert">
                <p className="text-sm text-red-600 font-medium">{loadError}</p>
                {onRetry && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onRetry(); }}
                    className="mt-1 text-xs text-primary underline hover:no-underline"
                  >
                    Tekrar dene
                  </button>
                )}
              </div>
            ) : filteredOffices.length === 0 ? (
              <div className="px-3 py-4 text-sm text-gray-500 text-center">
                {search ? 'Sonuç bulunamadı' : 'İcra dairesi yok'}
              </div>
            ) : (
              filteredOffices.map((office: any) => (
                <div
                  key={office.id}
                  onClick={() => handleSelect(office.id)}
                  className={`px-3 py-2 text-sm cursor-pointer hover:bg-purple-50 ${
                    office.id === value ? 'bg-purple-100 text-purple-800' : 'text-gray-700'
                  }`}
                >
                  <div className="font-medium">{office.name}</div>
                  {(office.city || office.district) && (
                    <div className="text-xs text-gray-500">
                      {[office.district, office.city].filter(Boolean).join(', ')}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================
// DRAWER COMPONENT
// ============================================

interface DrawerProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
}

// Yerleşim (owner 18.11.2026, P02 kullanılabilirlik notu U-7): sabit 480 px yerine küçük ekranda tam genişlik, masaüstünde
// 560 / 640 px; diyalog rolü, Escape ile kapanma ve adlandırılmış kapat düğmesi. İçerik ve davranış AYNEN.
function Drawer({ isOpen, onClose, title, children }: DrawerProps) {
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Üstte başka bir kalıcı pencere (ör. kalem düzenleme) açıksa Escape onundur; çekmece kapanmaz.
      if (document.querySelectorAll('[aria-modal="true"]').length > 1) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);
  if (!isOpen) return null;
  return (
    <div className="fixed inset-0 z-50 flex">
      <div className="fixed inset-0 bg-black/30" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="case-detail-drawer"
        className="ml-auto w-full sm:w-[560px] xl:w-[640px] max-w-full bg-white h-full shadow-xl flex flex-col relative"
      >
        <div className="p-4 border-b flex items-center justify-between bg-gray-50">
          <h2 className="font-semibold text-lg">{title}</h2>
          <button onClick={onClose} aria-label="Kapat" className="p-1 hover:bg-gray-200 rounded"><X className="h-5 w-5" /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">{children}</div>
      </div>
    </div>
  );
}

// ============================================
// ANA COMPONENT
// ============================================

export default function CaseDetailPage() {
  const params = useParams();
  const searchParams = useSearchParams();
  const { user } = useAuth();
  const fixParam = searchParams.get('fix');
  const fromFilter = searchParams.get('fromFilter');
  const showBalanceShadowDisplay = shouldShowBalanceShadowDisplay(searchParams);
  const balanceShadowDisplayDate = getBalanceShadowDisplayDate(searchParams);
  const guardedPrimaryPilotEnabled = shouldEnableGuardedPrimaryDisplayPilot(searchParams);
  const guardedPrimaryDisplayDate = getGuardedPrimaryDisplayDate(searchParams);
  
  const [caseData, setCaseData] = useState<CaseDetail | null>(null);
  // WSMR-A4n: okuma HATASI ile sunucunun DOGRULADIGI 404 yokluk AYRI durumlardir.
  // "Takip bulunamadı" ARTIK yalnız gerçek 404'te yazılır.
  const [caseLoadError, setCaseLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // WSMR-A4n: fetchCase UNMOUNT sonrasi tamamlanirsa state guncellemesi
  // YAPILMAZ (React uyarisi + gereksiz is). fetchCase 10'dan fazla yerden
  // cagrildigi icin bu bayrak component omru boyunca GECERLIDIR.
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const [editMode, setEditMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editedData, setEditedData] = useState<Partial<CaseDetail>>({});
  const [financeDrawerOpen, setFinanceDrawerOpen] = useState(false);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [lawyerDrawerOpen, setLawyerDrawerOpen] = useState(false);
  const [selectedLawyer, setSelectedLawyer] = useState<SelectedLawyer | null>(null);
  // A2: çekmece açıldığı andaki rol / imza / yetki / bildirim — kayıtta yalnız bundan farklı alanlar gönderilir.
  const [lawyerEditInitial, setLawyerEditInitial] = useState<CaseLawyerEditState | null>(null);
  const [lawyerDrawerTab, setLawyerDrawerTab] = useState<'permissions' | 'profile'>('permissions');
  const [lawyerPermissions, setLawyerPermissions] = useState({
    canEditCase: false,
    canGenerateDocs: false,
    canSyncUYAP: false,
    canViewFinance: false,
    canEditFinance: false,
    canChangeStatus: false,
    canEditParties: false,
    receivesNotifications: true,
  });
  const [lawyerProfile, setLawyerProfile] = useState({
    phone: '',
    email: '',
    address: '',
    bankName: '',
    branchName: '',
    iban: '',
  });
  
  // Müvekkil Drawer State
  const [clientDrawerOpen, setClientDrawerOpen] = useState(false);
  const [expenseModalOpen, setExpenseModalOpen] = useState(false);
  const [expenseClientId, setExpenseClientId] = useState<string>('');
  const [expenseClientName, setExpenseClientName] = useState<string>('');
  const [expensePackageCode, setExpensePackageCode] = useState<string>('');
  const [selectedClient, setSelectedClient] = useState<{
    id: string;
    name: string;
    displayName?: string;
    type?: 'INDIVIDUAL' | 'COMPANY' | 'PUBLIC';
    tckn?: string;
    vkn?: string;
    taxOffice?: string;
    phone?: string;
    email?: string;
    address?: string;
    city?: string;
    district?: string;
    bankAccounts?: BankAccount[];
    role?: string;
    resolvedAddress?: CaseClientAddress;
  } | null>(null);
  const selectedClientAddress = selectedClient?.resolvedAddress !== undefined
    ? selectedClient.resolvedAddress?.line ?? null
    : selectedClient ? clientResolvedAddress(selectedClient).text : null;
  
  // Client Stats for Work Card
  const [clientStats, setClientStats] = useState<{
    activeCases: number;
    totalCases: number;
    last30dActions: number;
    /** `includesSharedCase`: toplam, birden çok alacaklısı olan dosya içeriyor → tutar müvekkilin payı değildir (D05-3). */
    byCurrency: Record<string, { totalClaim: number; totalCollected: number; totalExpense: number; expenseCollected: number; includesSharedCase: boolean }>;
    /** Y-4: en az bir dosyanın masrafı kullanıcının masraf kapsamı dışında → masraf toplamı yazılmaz. */
    expenseHidden: boolean;
    /** Soru 61: en az bir dosyanın tahsilatı görüntüleyene kapalı → tahsilat toplamı ve oranı yazılmaz. */
    recoveryHidden: boolean;
    totalReceivable: number;
    totalCollected: number;
    totalExpense: number;
    expenseCollected: number;
    nearExpiryCases: number;
    pendingNotifications: number;
    staleCases30d: number;
    suspendedCases: number;
  } | null>(null);
  const [loadingClientStats, setLoadingClientStats] = useState(false);
  // WSMR-A4-AB-12: eskiden yalniz console.error ile YUTULUYORDU. `clientStats`
  // basta `null` oldugu icin bu, "yakin vade"/"durgun dosya" (staleCases30d/
  // nearExpiryCases) uyari gostergelerinin SESSIZCE hic gorunmemesine yol
  // aciyordu — bir avukat gercekte YAKLASAN sure/vade uyarisi olan bir
  // muvekkili "uyari yok" saniyordu (bkz. render'daki clientStats?.staleCases30d
  // > 0 kosullari). Onceki basariyla yuklenmis stats bir SONRAKI okuma
  // basarisiz olursa SILINMEZ; yalniz bayat oldugu bantta belirtilir.
  const [clientStatsLoadError, setClientStatsLoadError] = useState<string | null>(null);
  const [clientStatsRetrying, setClientStatsRetrying] = useState(false);
  const clientStatsFetchTokenRef = useRef(0);
  const clientStatsFetchInFlightRef = useRef(false);
  const clientStatsPrevClientIdRef = useRef<string | null>(null);

  // Mesaj Gönder Modal State
  const [messageModalOpen, setMessageModalOpen] = useState(false);
  
  // Ekip Ekleme Modal State
  const [teamModalOpen, setTeamModalOpen] = useState(false);
  const [availableLawyers, setAvailableLawyers] = useState<any[]>([]);
  const [availableStaff, setAvailableStaff] = useState<any[]>([]);
  // WSMR-A4z: okuma HATASI "Eklenebilecek avukat/personel yok" ile AYNI
  // görünemez. Liste bos kaldigi icin "Ekle" dugmesi zaten YOK — fail-closed
  // yapisal olarak dogru; eksik olan GORUNURLUKTU.
  const [teamOptionsLoadError, setTeamOptionsLoadError] = useState<string | null>(null);
  
  // Personel Drawer State
  const [staffDrawerOpen, setStaffDrawerOpen] = useState(false);
  const [selectedStaff, setSelectedStaff] = useState<{
    caseStaffId: string;
    staffId: string;
    firstName: string;
    lastName: string;
    staffType?: string;
    roleOnCase?: string;
    phone?: string;
    email?: string;
    canEdit?: boolean;
    canApprove?: boolean;
    canView?: boolean;
    receiveNotifications?: boolean;
  } | null>(null);
  // A2: çekmece açıldığı andaki CaseStaff alanları — kayıtta yalnız bundan farklı alanlar gönderilir.
  const [staffEditInitial, setStaffEditInitial] = useState<CaseStaffEditFields | null>(null);
  const [teamModalTab, setTeamModalTab] = useState<'lawyers' | 'staff'>('lawyers');
  const [addingTeamMember, setAddingTeamMember] = useState(false);
  
  // Borçlu Drawer State
  const [debtorDrawerOpen, setDebtorDrawerOpen] = useState(false);
  // Kayıttan sonra fetchCase sayfayı yükleme ekranına alır ve çekmece yeniden kurulur; kayıt iletisi bu yüzden burada durur.
  const [savedDateConflict, setSavedDateConflict] = useState<string | null>(null);
  /** Borçlu kartında kayıt yapılınca açık Tebligat bölümü yeniden okunur. */
  const [tebligatRefreshKey, setTebligatRefreshKey] = useState(0);
  const [selectedDebtor, setSelectedDebtor] = useState<{
    caseDebtorId: string;
    debtorId: string;
    name: string;
    displayName?: string;
    tckn?: string;
    vkn?: string;
    type?: string;
    phone?: string;
    email?: string;
    address?: string;
    city?: string;
    district?: string;
    role?: string;
  } | null>(null);
  
  // Case Debtors State (FAZ 1 - Borçlu Modülü)
  const [caseDebtors, setCaseDebtors] = useState<DebtorListItemDTO[]>([]);
  const [debtorsSummary, setDebtorsSummary] = useState<DebtorsSummaryDTO | null>(null);
  const [loadingDebtors, setLoadingDebtors] = useState(false);
  // WSMR-A4x: okuma HATASI notr "—" ile AYNI gorunemez. `caseDebtorLinks`
  // (caseData.debtors) zaten meşru bir fallback — bu bayrak yalniz O DA
  // bossa (gercek hata mi yoksa gercekten borclu yok mu belirsizligini
  // gidermek icin) devreye girer.
  const [debtorsLoadError, setDebtorsLoadError] = useState<string | null>(null);

  // İcra Dairesi Seçimi State
  const [executionOffices, setExecutionOffices] = useState<any[]>([]);
  const [loadingOffices, setLoadingOffices] = useState(false);
  // WSMR-A4z: okuma HATASI "İcra dairesi yok" ile AYNI görünemez.
  const [executionOfficesLoadError, setExecutionOfficesLoadError] = useState<string | null>(null);
  const [savingOffice, setSavingOffice] = useState(false);
  
  // Takip Tarihi (caseDate) Düzenleme State
  const [editingCaseDate, setEditingCaseDate] = useState(false);
  const [caseDateValue, setCaseDateValue] = useState('');
  const [savingCaseDate, setSavingCaseDate] = useState(false);
  
  // Takip Statüsü (caseStatus) Düzenleme State
  const [editingCaseStatus, setEditingCaseStatus] = useState(false);
  const [caseStatusValue, setCaseStatusValue] = useState('');
  const [caseStatusNotice, setCaseStatusNotice] = useState<string | null>(null);
  const [savingCaseStatus, setSavingCaseStatus] = useState(false);
  // P3-2C-FE: kanonik statü değişimini guarded-edge consumer ile sar (flag OFF → modal hiç açılmaz, davranış değişmez).
  const { run: runGuardedStatus, modal: guardedStatusModal } = useGuardedAction();
  
  // Alacak Kalemleri ve Tahsilatlar State
  const [dues, setDues] = useState<any[]>([]);
  const [collections, setCollections] = useState<any[]>([]);
  const [collectionDispositions, setCollectionDispositions] = useState<CollectionDispositionDTO[]>([]);
  const [postingDispositionId, setPostingDispositionId] = useState<string | null>(null);
  const [loadingFinance, setLoadingFinance] = useState(false);
  // WSMR-A4w: okuma HATASI, alacak kalemlerinin (dues) sessizce YALNIZ
  // caseData.principalAmount ile degistirilmesine (faiz/masraf/vekalet
  // ucreti gibi diger kalemler sessizce KAYBOLUR) VE "Henüz ödeme yok"
  // (collections) YANLIS iddiasina yol acmasin.
  const [financeLoadError, setFinanceLoadError] = useState<string | null>(null);
  // WSMR-A4-AB-1: `collectionDispositions` BAĞIMSIZ üçüncü finans kaynağıdır
  // (dues/collections'tan ayrı Promise). Eskiden okuma hatası yalnız
  // `console.warn` ile YUTULUYOR, `dispositionsRes` hep `[]` dönüyordu —
  // `operationAccountingRecords` hep BOŞ oluyor ve "Bu dosyada henüz
  // dağıtım/mutabakat kaydı yok." (operationAccountingEmptyMessage) okuma
  // hatasıyla AYNI ekrana düşüyordu. Ayrı state + ayrı (yalnız bu kaynağı
  // tekrar deneyen) retry — dues/collections'ı YENİDEN ÇEKMEZ.
  const [dispositionsLoadError, setDispositionsLoadError] = useState<string | null>(null);
  const [dispositionsRetrying, setDispositionsRetrying] = useState(false);
  // Jenerasyon token'ı: bayat yanıt (eski istek yeni istekten SONRA döner) UI'a
  // YAZMAZ. In-flight bayrağı: çift retry aynı anda İKİNCİ isteği başlatmaz.
  const dispositionsFetchTokenRef = useRef(0);
  const dispositionsFetchInFlightRef = useRef(false);
  // Operasyon Masası "Finans" sekmesi — tahsilat okumasının durumu. Eldeki `collections` yalnız okunduğu bağlamda
  // (dosya + dosyanın para birimi) geçerlidir: `financeLoadedKey` son BAŞARILI okumanın, `financeAttemptKey` son
  // BAŞLATILAN okumanın bağlamıdır. İlk okuma bitmeden sekme sıfır / "tahsilat yok" yazmaz; başka dosyanın verisi
  // "son başarılı veri" sayılmaz. Belirteç: geç gelen eski yanıt daha yeni okumanın sonucunu EZMEZ.
  const financeFetchTokenRef = useRef(0);
  const [financeAttemptKey, setFinanceAttemptKey] = useState<string | null>(null);
  const [financeLoadedKey, setFinanceLoadedKey] = useState<string | null>(null);
  // Soru 61: tahsilat izin nedeniyle reddedildi; "ödeme yok" ya da okuma hatası DEĞİLDİR, alacak kalemleri okunmaya devam eder.
  const [collectionsDenied, setCollectionsDenied] = useState(false);
  const [financialSummaryRefreshKey, setFinancialSummaryRefreshKey] = useState(0);
  
  // Due Modal State
  const [dueModalOpen, setDueModalOpen] = useState(false);
  const [nafakaMonthsOpen, setNafakaMonthsOpen] = useState(false);
  // PR-5a: kanonik ClaimItem paneli collapsible + lazy (yalnız açılınca mount → GET /claim-items).
  const [showCanonicalClaims, setShowCanonicalClaims] = useState(false);
  // Hesap Özeti'ndeki yönlendirme bu bölüme gelince kapalı bölüm açılır
  useEffect(() => {
    const ac = () => { if (window.location.hash === `#${CASE_SECTIONS.KALEMLER}`) setShowCanonicalClaims(true); };
    ac();
    window.addEventListener("hashchange", ac);
    return () => window.removeEventListener("hashchange", ac);
  }, []);
  const [editingDue, setEditingDue] = useState<any>(null);
  
  // Doküman İndirme State
  const [downloadingDoc, setDownloadingDoc] = useState<'docx' | 'pdf' | 'xml' | null>(null);
  
  // Address Workflow Loading State
  const [addressWorkflowLoading, setAddressWorkflowLoading] = useState(false);
  
  // Collection Modal State
  const [collectionModalOpen, setCollectionModalOpen] = useState(false);
  const [editingCollection, setEditingCollection] = useState<any>(null);
  // WP-1d-5-5: Hukuki Sorumlu Avukat kaydı değişikliği modalı + sorumluluk panellerini yenileme sinyali.
  const [legalResponsibleModalOpen, setLegalResponsibleModalOpen] = useState(false);
  const [responsibilityReloadToken, setResponsibilityReloadToken] = useState(0);
  // WP-1d-5-6: mutasyon sonrası point-in-time panelini "şimdi"ye çekme sinyali + modal'ı ön-seçili açacak avukat.
  const [responsibilityAsOfNowToken, setResponsibilityAsOfNowToken] = useState(0);
  const [legalResponsibleInitialLawyerId, setLegalResponsibleInitialLawyerId] = useState<string | undefined>(undefined);
  
  // Address Task State (Yapılacaklar ve Notlar için)
  const [addressTasks, setAddressTasks] = useState<any[]>([]);
  const [addressNotes, setAddressNotes] = useState<any[]>([]);
  // WSMR-A4y: okuma HATASI, Operasyon Masasi'nin gorev/talep/not listelerinin
  // SESSIZCE bos gorunmesine (gercekten-bos ile ayirt edilemez) yol acmasin.
  const [addressTasksLoadError, setAddressTasksLoadError] = useState<string | null>(null);
  const [loadingAddressTasks, setLoadingAddressTasks] = useState(false);
  // Yapılacaklar eylem hatası (✓ / İptal): sessiz KALMAZ (lib/action-error.ts kuralı). Görev listede kalır; bant "Kapat" ile kalkar.
  const [taskActionError, setTaskActionError] = useState<string | null>(null);
  // F03-C: "kontrol gerekli" görev dosyadan tamamlanınca tamamlanmış sayılmaz; kontrole gider ve ekran bunu söyler.
  const [taskActionNotice, setTaskActionNotice] = useState<string | null>(null);
  // F03-B2 (OFP-02): dosyaya bağlı Task satırları (GET /tasks?caseId=). Adres görevi ve masraf türevi görevden AYRI kaynaktır;
  // eylemleri yalnız `/tasks` uçlarına gider. Okuma hatası sessiz kalmaz; liste kısaltıldıysa ekran bunu söyler.
  const taskTenantId = user?.tenantId;
  const taskActorId = user?.id;
  const taskActorRole = user?.role;
  const taskScope = JSON.stringify([params.id, taskTenantId, taskActorId, taskActorRole]);
  const caseTasksRequest = useRef({ scope: taskScope, sequence: 0 });
  const [taskList, setTaskList] = useState<{ scope: string; rows: CaseDeckTask[] } | null>(null);
  const caseTasks = taskList?.scope === taskScope ? taskList.rows : [];
  const [caseTasksLoadError, setCaseTasksLoadError] = useState<string | null>(null);
  const [caseTasksIncomplete, setCaseTasksIncomplete] = useState<"truncated" | "invalid" | null>(null);
  const [taskCreateScope, setTaskCreateScope] = useState<string | null>(null);
  const caseTaskCreateDenied = useCaseTaskCreateDenied(taskActorId);
  const [cancelTaskId, setCancelTaskId] = useState<string | null>(null);
  const cancelTask = caseTasks.find(task => task.id === cancelTaskId && task.canCancel);

  // Expense Three-View State (OperationDeck entegrasyonu)
  const [expenseThreeViewData, setExpenseThreeViewData] = useState<Array<{
    task: any;
    finance: any;
    clientRequest: any;
  }>>([]);
  const [loadingExpenseData, setLoadingExpenseData] = useState(false);
  // WSMR-A4-AB-2: TEK kaynak (`getExpenseThreeViewForCase`) UC ayri panele
  // (tasks/muvekkilTalepleri/financeItems) besleniyor — eskiden okuma hatasi
  // yalniz `console.error` ile YUTULUYOR, `expenseThreeViewData` hep `[]`
  // donuyordu. Bu panelller BASKA kaynaklarla (addressTasks/addressNotes/
  // collections) da BESLENDIGI icin tamamen bos GORUNMEZ — ama masraf
  // kalemleri SESSIZCE kaybolur, kullanici bunu "bu dosyada masraf yok"
  // sanabilir. Ayri state + yalniz-bu-kaynagi-tekrar-deneyen retry.
  const [expenseThreeViewLoadError, setExpenseThreeViewLoadError] = useState<string | null>(null);
  const [expenseThreeViewRetrying, setExpenseThreeViewRetrying] = useState(false);
  const expenseThreeViewFetchTokenRef = useRef(0);
  const expenseThreeViewFetchInFlightRef = useRef(false);
  // "Finans" sekmesi — masraf talebi okumasının durumu (tahsilat okumasıyla aynı kural, AYRI izlenir).
  // `...FetchKeyRef`: süren isteğin bağlamı — başka bağlamın süren isteği yeni bağlamın okumasını ENGELLEMEZ.
  const expenseThreeViewFetchKeyRef = useRef<string | null>(null);
  const [expenseThreeViewAttemptKey, setExpenseThreeViewAttemptKey] = useState<string | null>(null);
  const [expenseThreeViewLoadedKey, setExpenseThreeViewLoadedKey] = useState<string | null>(null);
  // İki okumanın bağlamı: dosya + dosyanın para birimi. Dosya henüz yüklenmediyse ya da ekrandaki dosya adresteki
  // dosya değilse bağlam yoktur (null) — o sırada hiçbir veri "bu dosyanın verisi" sayılmaz.
  const financeContextKey =
    caseData && caseData.id === params.id ? financeSourceContextKey(caseData.id, caseData.currency) : null;
  
  // Fix highlight state
  const [highlightedSection, setHighlightedSection] = useState<string | null>(null);
  
  // Fix Registry - hangi fix key hangi section'a gider
  const fixRegistry: Record<string, { section: string; field: string; expand?: string }> = {
    "case.documents.powerOfAttorney": { section: "documents", field: "poaUpload", expand: "documentsTab" },
    "party.debtor.address": { section: "parties.debtors", field: "debtorAddress", expand: "debtorsPanel" },
    "party.identity": { section: "parties", field: "identityNo", expand: "partiesPanel" },
    "party.contact": { section: "parties", field: "contactInfo", expand: "partiesPanel" },
    "enforcement.uyap.connect": { section: "enforcement", field: "uyapConnect", expand: "enforcementDrawer" },
    "enforcement.payment.iban": { section: "enforcement", field: "iban", expand: "enforcementDrawer" },
    "automation.enable": { section: "automation", field: "enableToggle", expand: "automationPanel" },
    "automation.errors": { section: "automation", field: "lastError", expand: "automationPanel" },
    "risk.time.remainingDays": { section: "lifecycle", field: "remainingDays", expand: "lifecycleCard" },
    "lifecycle.addAction": { section: "lifecycle", field: "addActionButton", expand: "lifecyclePanel" },
    "finance.collection": { section: "finance", field: "addCollection", expand: "financePanel" },
    "finance.summary": { section: "finance", field: "recalcButton", expand: "financePanel" },
  };
  
  // Fix parametresi varsa ilgili section'ı highlight et
  useEffect(() => {
    if (fixParam && !loading) {
      const fixConfig = fixRegistry[fixParam];
      if (fixConfig) {
        setHighlightedSection(fixConfig.section);
        
        // 3 saniye sonra highlight'ı kaldır
        const timer = setTimeout(() => {
          setHighlightedSection(null);
        }, 3000);
        
        // İlgili element'e scroll
        setTimeout(() => {
          const element = document.querySelector(`[data-fix-section="${fixConfig.section}"]`);
          if (element) {
            element.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, 500);
        
        return () => clearTimeout(timer);
      }
    }
  }, [fixParam, loading]);

  /**
   * WSMR-A4n · OKUMA HATASI "TAKİP BULUNAMADI" DEĞİLDİR.
   *
   * Bu, dosya çalışma alanının BİRİNCİL yüklemesi ve onlarca mutasyon-sonrası
   * yenilemenin ortak kapısı. Eski hâlde HER hata — ağ kesintisi, 500, yetki —
   * yalnız `console.error` ile yutuluyordu. İlk yüklemede bu, `caseData` null
   * kaldığı için doğrudan **"Takip bulunamadı"** ekranına dönüşüyordu: var olan
   * bir dosya erişilemediğinde silinmiş/yanlış ID gibi görünüyordu.
   *
   * Artık YALNIZ sunucunun doğruladığı 404 gerçek yokluk sayılır. Diğer her
   * hata görünür olur (`caseLoadError`); zaten yüklü `caseData` SİLİNMEZ —
   * mutasyon-sonrası yenileme başarısız olursa önceki (doğrulanmış) veri
   * korunur, yalnızca üstte görünür bir uyarı belirir.
   */
  const fetchCase = useCallback(async () => {
    try {
      setLoading(true);
      setCaseLoadError(null);
      const data = await api.getCase(params.id as string);
      if (!isMountedRef.current) return;
      // Govde SOZLESMEYE karsi dogrulanir: HTTP 200 ile donen malformed/bos
      // bir govde BASARI SAYILMAZ. Aksi halde `!caseData` bekci kosulu bunu
      // "Takip bulunamadı" (onaylı 404) ile AYNI ekrana dusururdu — sunucunun
      // dogrulamadigi bir yokluk iddiasi.
      if (!data || typeof data !== "object" || !("id" in data)) {
        throw new Error("MALFORMED_CASE_RESPONSE");
      }
      setCaseData(data);
      setEditedData({});
    } catch (error) {
      if (!isMountedRef.current) return;
      if ((error as { status?: number })?.status === 404) {
        setCaseData(null);
      } else {
        setCaseLoadError(toActionErrorMessage(error, "Takip yüklenemedi."));
      }
    } finally {
      if (isMountedRef.current) setLoading(false);
    }
  }, [params.id]);

  // Takip tarihi (caseDate) kaydetme
  const handleSaveCaseDate = useCallback(async () => {
    if (!caseDateValue || !params.id) return;
    try {
      setSavingCaseDate(true);
      await api.updateCase(params.id as string, { caseDate: caseDateValue });
      // Veriyi yenile
      await fetchCase();
      setFinancialSummaryRefreshKey((key) => key + 1);
      setEditingCaseDate(false);
    } catch (error) {
      console.error("Takip tarihi güncellenemedi:", error);
      alert(toActionErrorMessage(error, "Takip tarihi güncellenemedi."));
    } finally {
      setSavingCaseDate(false);
    }
  }, [caseDateValue, params.id, fetchCase]);

  // F09 K16: dosyayı müvekkil portalında göster / gizle
  const [savingClientVisibility, setSavingClientVisibility] = useState(false);
  const handleToggleClientVisibility = useCallback(async () => {
    if (!caseData) return;
    try {
      setSavingClientVisibility(true);
      await api.patch(`/cases/${caseData.id}`, { showToClient: !caseData.showToClient });
      await fetchCase();
    } catch (error) {
      alert(toActionErrorMessage(error, "Müvekkile gösterim değiştirilemedi."));
    } finally {
      setSavingClientVisibility(false);
    }
  }, [caseData, fetchCase]);

  // Takip statüsü (caseStatus) kaydetme
  const handleSaveCaseStatus = useCallback(async () => {
    if (!caseStatusValue || !params.id) return;
    try {
      setSavingCaseStatus(true);
      // P3-2B-2: statü değişimi kanonik route'tan (generic /cases PUT yerine) — history/decisionLog/observe yazar.
      // P3-2C-FE: guarded-edge consumer ile sarıldı. Flag OFF → backend zarf dönmez → run normal {ok} verir,
      // modal açılmaz (mevcut davranış aynen). CONFIRM_REQUIRED → modal; vazgeç → retry yok/UI eski; onayla → confirmationToken ile tek retry.
      const result = await runGuardedStatus((confirmation) =>
        api.changeCaseStatus(params.id as string, caseStatusValue, "Statü güncellendi", confirmation?.token),
      );
      if (result.status === "cancelled") {
        return; // kullanıcı vazgeçti: başarı işleme yok, UI eski durumda kalır (finally setSavingCaseStatus(false))
      }
      // Onaya düşen kapanışta statü değişmez; sessiz kalınmaz.
      setCaseStatusNotice(result.status === "approval_pending" ? statusApprovalPendingMessage(result.envelope) : null);
      // Veriyi yenile
      await fetchCase();
      setEditingCaseStatus(false);
    } catch (error) {
      console.error("Takip statüsü güncellenemedi:", error);
      alert(toActionErrorMessage(error, "Takip statüsü güncellenemedi."));
    } finally {
      setSavingCaseStatus(false);
    }
  }, [caseStatusValue, params.id, fetchCase, runGuardedStatus]);

  // Fetch case debtors with summary (FAZ 1)
  const fetchCaseDebtors = useCallback(async () => {
    if (!params.id) return;
    try {
      setLoadingDebtors(true);
      setDebtorsLoadError(null);
      const response = await api.getCaseDebtors(params.id as string, { includePassive: true });
      setCaseDebtors(response.items);
      setDebtorsSummary(response.summary);
    } catch (error) {
      // WSMR-A4x: eskiden yalniz console.error ile YUTULUYORDU. `caseDebtors`
      // bos kalinca render `caseDebtorLinks` fallback'ine (meşru) DUSER; ama
      // O DA bossa notr "—" ile okuma hatasi AYNI ekrana dusuyordu.
      setDebtorsLoadError(toActionErrorMessage(error, "Borçlular yüklenemedi."));
    } finally {
      setLoadingDebtors(false);
    }
  }, [params.id]);

  // WSMR-A4-AB-1: dispositions BAĞIMSIZ okunur — dues/collections'ı bloklamaz
  // ve onlardan bağımsız kendi PARTIAL/ERROR durumunu yönetir. Hem ilk
  // yüklemede (fetchFinanceData içinden) hem de yalnız-bu-kaynağı-tekrar-
  // deneyen retry butonundan çağrılır; İKİSİ DE AYNI fonksiyonu kullanır.
  const fetchDispositions = useCallback(async () => {
    if (!params.id) return;
    if (dispositionsFetchInFlightRef.current) return; // çift retry -> tek aktif istek
    dispositionsFetchInFlightRef.current = true;
    const token = ++dispositionsFetchTokenRef.current;
    try {
      const data = await api.getCollectionDispositionsByCase(params.id as string);
      if (!isMountedRef.current || token !== dispositionsFetchTokenRef.current) return; // bayat/unmount
      // Govde SOZLESMEYE karsi dogrulanir: dizi DEGILSE (malformed 200 govdesi)
      // asagidaki .map() (operationAccountingRecords) dogal bir TypeError
      // firlatirdi — burada acikca Error firlatilip gorunur hataya cevrilir.
      if (!Array.isArray(data)) {
        throw new Error("MALFORMED_DISPOSITIONS_RESPONSE");
      }
      setCollectionDispositions(data);
      setDispositionsLoadError(null);
    } catch (error) {
      if (!isMountedRef.current || token !== dispositionsFetchTokenRef.current) return;
      // Eskiden yalniz console.warn ile YUTULUYORDU (dispositionsRes hep []
      // donuyordu). Diger finans kaynaklari (dues/collections) bu hatadan
      // ETKILENMEZ — mevcut collectionDispositions (varsa) SILINMEZ.
      setDispositionsLoadError(toActionErrorMessage(error, "Dağıtım/mutabakat kayıtları yüklenemedi."));
    } finally {
      if (token === dispositionsFetchTokenRef.current) dispositionsFetchInFlightRef.current = false;
    }
  }, [params.id]);

  const retryDispositions = useCallback(async () => {
    setDispositionsRetrying(true);
    try {
      await fetchDispositions();
    } finally {
      if (isMountedRef.current) setDispositionsRetrying(false);
    }
  }, [fetchDispositions]);

  // Fetch dues and collections
  //
  // Tahsilat, alacak kalemi ve dağıtım okumasıyla BİRLİKTE beklenir; `collections` ancak üçü de bitince yazılır. Bu
  // yüzden tahsilat kaynağı yalnız bu ortak okuma başarıyla bittiğinde "okundu" sayılır (`financeLoadedKey`).
  // Belirteç: aynı anda birden fazla okuma sürüyorsa yalnız EN SON başlatılanın sonucu ekrana yazılır — geç gelen
  // eski yanıt (önceki yenileme ya da başka dosya) yeni veriyi ezmez, yükleniyor bayrağını da erken kapatmaz.
  const fetchFinanceData = useCallback(async () => {
    if (!params.id) return;
    const contextKey = financeContextKey;
    const token = ++financeFetchTokenRef.current;
    try {
      setLoadingFinance(true);
      setFinanceLoadError(null);
      setFinanceAttemptKey(contextKey);
      const [duesRes, collectionsRes] = await Promise.all([
        api.getCaseDues(params.id as string),
        api.getCaseCollections(params.id as string).catch((error: unknown) => {
          if (isClientFinanceDenied(error)) return null;
          throw error;
        }),
        fetchDispositions(),
      ]);
      if (!isMountedRef.current || token !== financeFetchTokenRef.current) return; // bayat/unmount
      setDues(duesRes || []);
      setCollectionsDenied(collectionsRes === null);
      setCollections(collectionsRes || []);
      setFinanceLoadedKey(contextKey);
    } catch (error) {
      if (!isMountedRef.current || token !== financeFetchTokenRef.current) return;
      // WSMR-A4w: eskiden yalniz console.error ile YUTULUYORDU. `dues`
      // bos kalinca render "Asıl Alacak: {caseData.principalAmount}" ile
      // TAMAMMIS gibi gorunuyordu — faiz/masraf/vekalet ucreti gibi diger
      // kalemler SESSIZCE kayboluyordu (yarim veri, tam veri gibi
      // sunuluyordu). `collections` bos kalinca da "Henüz ödeme yok"
      // okuma hatasiyla AYNI ekrana dusuyordu. Artik ikisi de gorunur
      // hata + retry ile degistirilir; caseData.principalAmount fallback'i
      // YALNIZ gercekten-bos (hata YOK) durumda kalir.
      setFinanceLoadError(toActionErrorMessage(error, "Finans verileri yüklenemedi."));
    } finally {
      if (isMountedRef.current && token === financeFetchTokenRef.current) setLoadingFinance(false);
    }
  }, [params.id, fetchDispositions, financeContextKey]);

  const refreshCollectionDependentViews = useCallback(() => {
    setFinancialSummaryRefreshKey((key) => key + 1);
    void fetchFinanceData();
    void fetchCase();
  }, [fetchCase, fetchFinanceData]);

  const eligibleDispositionClients = useMemo(() => {
    const eligibleRoles = new Set(["ALACAKLI", "ORTAK_ALACAKLI"]);
    return (caseData?.caseClients || [])
      .filter((caseClient) => !caseClient.role || eligibleRoles.has(String(caseClient.role).toUpperCase()))
      .map((caseClient) => ({
        id: caseClient.id,
        name: caseClient.client.displayName || caseClient.client.name || "Müvekkil",
        role: caseClient.role,
      }));
  }, [caseData?.caseClients]);

  // S8-B FAZ-0 — Dağıtım önerisi (HELD → RECOMMENDED; finansal etki yok, P4 onay talebi açılır).
  const handleRecommendCollectionDisposition = useCallback(async (
    disposition: Pick<CollectionDispositionDTO, "id">,
    lines: PostCollectionDispositionLineDTO[],
  ) => {
    if (!disposition?.id) return;
    setPostingDispositionId(disposition.id);
    try {
      await api.recommendCollectionDisposition(disposition.id, { lines });
      refreshCollectionDependentViews();
    } catch (error: any) {
      alert(error?.message || "Dağıtım önerisi kaydedilemedi.");
      throw error;
    } finally {
      setPostingDispositionId(null);
    }
  }, [refreshCollectionDependentViews]);

  // S8-B FAZ-1a — Dağıtım önerisi üreteci (preview; persist YOK, finansal etki YOK). Üretilen satırlar OperationDeck'te pre-fill edilir.
  const handlePrepareDistributionRecommendation = useCallback(
    (dispositionId: string, input: GenerateDistributionRecommendationDTO) =>
      api.getDistributionRecommendation(dispositionId, input),
    [],
  );

  // S8-B FAZ-2 — CaseFeeAgreement CRUD (ince delegate; try/catch OperationDeck içinde — hata burada yutulmaz, fırlatılır).
  const handleFetchActiveFeeAgreement = useCallback(
    (caseClientId: string) => api.getActiveCaseFeeAgreement(caseClientId),
    [],
  );
  const handleCreateFeeAgreement = useCallback(
    (
      caseClientId: string,
      input: { feeType: "FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION"; flatAmount?: string; percentageBps?: number; note?: string },
    ) => api.createCaseFeeAgreement({ caseClientId, ...input }),
    [],
  );
  const handleUpdateFeeAgreement = useCallback(
    (
      agreementId: string,
      input: { feeType: "FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION"; flatAmount?: string; percentageBps?: number; note?: string },
    ) => api.updateCaseFeeAgreement(agreementId, input),
    [],
  );
  const handleTerminateFeeAgreement = useCallback(
    (agreementId: string) => api.terminateCaseFeeAgreement(agreementId),
    [],
  );

  // S8-B FAZ-0 — Dağıtım onayı (RECOMMENDED → APPROVED; yalnız Partner/Manager + P4 4-göz).
  const handleApproveCollectionDisposition = useCallback(async (
    disposition: Pick<CollectionDispositionDTO, "id">,
  ) => {
    if (!disposition?.id) return;
    setPostingDispositionId(disposition.id);
    try {
      await api.approveCollectionDisposition(disposition.id);
      refreshCollectionDependentViews();
    } catch (error: any) {
      alert(error?.message || "Dağıtım onaylanamadı.");
      throw error;
    } finally {
      setPostingDispositionId(null);
    }
  }, [refreshCollectionDependentViews]);

  // S8-B FAZ-0 — Dağıtımı muhasebeleştir (YALNIZ APPROVED → POSTED; finansal etki burada).
  const handlePostCollectionDisposition = useCallback(async (
    disposition: Pick<CollectionDispositionDTO, "id">,
  ) => {
    if (!disposition?.id) return;
    setPostingDispositionId(disposition.id);
    try {
      await api.postCollectionDisposition(disposition.id);
      refreshCollectionDependentViews();
    } catch (error: any) {
      alert(error?.message || "Dağıtım kesinleştirilemedi.");
      throw error;
    } finally {
      setPostingDispositionId(null);
    }
  }, [refreshCollectionDependentViews]);

  const getCollectionStatus = (collection: any) =>
    String(collection?.status || "").toUpperCase();

  const getCollectionDispositionStatus = (collection: any) =>
    String(
      collection?.accountingDispositionStatus ||
      collection?.dispositionStatus ||
      "",
    ).toUpperCase();

  const isDraftCollection = (collection: any) =>
    ["PENDING", "DRAFT"].includes(getCollectionStatus(collection));

  const isCancelledCollection = (collection: any) =>
    getCollectionStatus(collection) === "CANCELLED";

  const isPostedCollection = (collection: any) =>
    getCollectionDispositionStatus(collection) === "POSTED";

  const operationAccountingRecords = useMemo<any[]>(() => {
    const collectionById = new Map(collections.map((collection: any) => [collection.id, collection]));
    const statusLabels: Record<string, string> = {
      POSTED: "Dağıtım Kesinleşti",
      HELD_PENDING_DISTRIBUTION: "Dağıtım bekliyor",
      CANCELLED: "İptal edildi",
      REVERSED: "Reversed",
    };

    return collectionDispositions.map((disposition: any) => {
      const sourceCollection = collectionById.get(disposition.collectionId);
      const status = String(disposition.status || "").toUpperCase();
      const hasManualReversal = Boolean(disposition.manualReversalRequiredAt);
      // K3-L: mahsubu bekletilen tahsilatın dağıtım taslağı dağıtıma KAPALIDIR (sunucu kapısı 409 döner)
      const allocationHeld =
        status === "HELD_PENDING_DISTRIBUTION" && isAllocationHeldCollection(sourceCollection as any);
      let recordType = "DAGITIM_BEKLIYOR";

      if (status === "POSTED") {
        recordType = hasManualReversal ? "MANUEL_REVERSAL_GEREKLI" : "ODEME_ALINDI";
      } else if (["CANCELLED", "REVERSED"].includes(status)) {
        recordType = "IADE";
      }

      const lineTypes = Array.from(new Set(
        (disposition.lines || []).map((line: any) => line.type).filter(Boolean),
      ));
      const statusLabel = hasManualReversal
        ? "Manuel takip gerekli"
        : allocationHeld
          ? "Mahsubu bekliyor — dağıtıma kapalı"
          : statusLabels[status] || status || "Dağıtım/mutabakat kaydı";
      const description = [
        sourceCollection?.description || "Tahsilat",
        `Durum: ${statusLabel}`,
        lineTypes.length > 0 ? `Satırlar: ${lineTypes.join(", ")}` : null,
      ].filter(Boolean).join(" - ");

      return {
        id: disposition.id,
        type: recordType,
        description,
        amount: Number(disposition.totalAmount ?? sourceCollection?.amount ?? 0),
        createdAt: disposition.postedAt || disposition.updatedAt || disposition.createdAt || sourceCollection?.createdAt || "",
        relatedRequestId: disposition.collectionId,
        disposition: {
          id: disposition.id,
          collectionId: disposition.collectionId,
          status,
          totalAmount: disposition.totalAmount ?? sourceCollection?.amount ?? 0,
          currency: disposition.currency || sourceCollection?.currency || "TRY",
          beneficiaryScope: disposition.beneficiaryScope || "",
          caseClientId: disposition.caseClientId ?? null,
          manualReversalRequiredAt: disposition.manualReversalRequiredAt ?? null,
          allocationHeld,
        },
      };
    });
  }, [collectionDispositions, collections]);

  const operationAccountingEmptyMessage = useMemo(() => {
    const activeCollectionCount = collections.filter((collection: any) =>
      String(collection?.status || "").toUpperCase() !== "CANCELLED",
    ).length;

    return activeCollectionCount > 0
      ? "Tahsilat finans özetinde görünüyor; dağıtım/mutabakat kaydı henüz oluşturulmamış."
      : "Bu dosyada henüz dağıtım/mutabakat kaydı yok.";
  }, [collections]);

  // "Alacak Kalemleri" toplamı yalnız kalemlerin TÜMÜ aynı para birimindeyse yazılır (null = karma; tutar çevrilmez).
  const duesSharedCurrency = useMemo(() => sharedRecordCurrency(dues), [dues]);

  // Operasyon Masası "Finans" sekmesinin iki bağlı kaynağı AYRI durum taşır: biri okunmuşken diğeri okunmamış olabilir.
  // İlk okuma bitmeden READY denmez (bayraklar `false` başlar; "henüz okunmadı" ile "okundu, boş" bu türetmeyle ayrılır).
  const collectionsReadStatus = deriveFinanceSourceStatus({
    contextKey: financeContextKey,
    loadedKey: financeLoadedKey,
    attemptKey: financeAttemptKey,
    loading: loadingFinance,
    failed: financeLoadError !== null,
  });
  const recoveryDenied = collectionsDenied && financeLoadedKey === financeContextKey;
  const collectionsSourceStatus = recoveryDenied && collectionsReadStatus !== "LOADING" ? "DENIED" : collectionsReadStatus;
  const expenseRequestsSourceStatus = deriveFinanceSourceStatus({
    contextKey: financeContextKey,
    loadedKey: expenseThreeViewLoadedKey,
    attemptKey: expenseThreeViewAttemptKey,
    loading: loadingExpenseData,
    failed: expenseThreeViewLoadError !== null,
  });

  const handleCancelCollection = async (collection: any) => {
    if (!caseData?.id || !collection?.id) return;

    const reason = window.prompt("Tahsilatı iptal etme sebebini yazın:");
    if (reason === null) return;

    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      alert("İptal sebebi girilmeden tahsilat iptal edilemez.");
      return;
    }

    const confirmMessage = isPostedCollection(collection)
      ? "Bu tahsilat muhasebe/posting etkisi içeriyor; iptal sonrası manuel muhasebe takibi gerekebilir. Devam edilsin mi?"
      : collection?.accountingDispositionHidden
      ? "Müvekkil mali bilgisini görme izniniz olmadığı için bu tahsilatın dağıtım durumu gösterilmiyor; iptal sonrası manuel muhasebe takibi gerekebilir. Devam edilsin mi?"
      : "Bu tahsilatı iptal etmek istediğinize emin misiniz?";

    if (!confirm(confirmMessage)) return;

    try {
      const approval = await api.cancelCollection(caseData.id, collection.id, trimmedReason);
      alert(`Tahsilat iptal talebi onaya gönderildi. Talep: ${approval.approvalRequestId}`);
    } catch (err: any) {
      alert(`İptal hatası: ${err?.message || "Bilinmeyen hata"}`);
    }
  };

  const refreshClaimItemMetadataDependentViews = useCallback(() => {
    setFinancialSummaryRefreshKey((key) => key + 1);
  }, []);

  // Fetch address tasks and notes for OperationDeck
  const fetchAddressTasksAndNotes = useCallback(async () => {
    if (!params.id) return;
    try {
      setLoadingAddressTasks(true);
      setAddressTasksLoadError(null);
      const [tasksRes, notesRes] = await Promise.all([
        api.getAddressTasksForCase(params.id as string),
        api.getAddressNotesForCase(params.id as string),
      ]);
      
      // AddressTask'ları OperationDeck formatına dönüştür
      const formattedTasks = (tasksRes?.tasks || []).map((task: any) => ({
        id: task.id,
        title: task.title || task.taskType,
        description: task.description,
        source: 'SISTEM' as const,
        basis: task.taskType,
        taskType: task.taskType, // Backend task type
        status: task.status === 'DONE' || task.status === 'RESOLVED' ? 'YAPILDI' as const :
                task.status === 'CANCELLED' || task.status === 'FAILED' ? 'IPTAL' as const : 'BEKLIYOR' as const,
        dueDate: task.dueAt,
        priority: task.status === 'OVERDUE' ? 'HIGH' as const : 'MEDIUM' as const,
        category: 'SURE_BAGLI' as const,
      }));
      
      setAddressTasks(formattedTasks);
      setAddressNotes(notesRes?.notes || []);
    } catch (error) {
      // WSMR-A4y: eskiden yalniz console.error ile YUTULUYORDU — Operasyon
      // Masasi'nin gorev/talep/not listeleri SESSIZCE bos kaliyordu; okuma
      // hatasi gercekten-bos ile ayirt edilemiyordu.
      setAddressTasksLoadError(toActionErrorMessage(error, "Adres görevleri yüklenemedi."));
    } finally {
      setLoadingAddressTasks(false);
    }
  }, [params.id]);

  // F03-B2: dosyanın açık Task satırları. Durum başına sayfalı okunur (sunucu üst sınırı 100); sayfa sınırı aşılırsa
  // liste kısaltılmış sayılır ve ekranda yazılır (eksik liste "hepsi bu" gibi sunulmaz).
  const fetchCaseTasks = useCallback(async () => {
    if (typeof params.id !== "string" || !params.id || !taskTenantId || !taskActorId || !taskActorRole || caseTasksRequest.current.scope !== taskScope) return;
    const sequence = ++caseTasksRequest.current.sequence;
    const current = () => isMountedRef.current && caseTasksRequest.current.scope === taskScope
      && caseTasksRequest.current.sequence === sequence;
    try {
      setCaseTasksLoadError(null);
      setCaseTasksIncomplete(null);
      const collected: CaseDeckTask[] = [];
      const seen = new Set<string>();
      let truncated = false;
      for (const status of CASE_TASK_OPEN_STATUSES) {
        for (let page = 1; ; page++) {
          const response = await api.getTasks({ caseId: params.id, status, page, limit: CASE_TASK_PAGE_SIZE });
          if (!current()) return;
          const result = taskRowsFromListResponse(response, { caseId: params.id, tenantId: taskTenantId, status, page });
          if (!result || result.rows.some(row => seen.has(row.id))) {
            setTaskList(null);
            setCaseTasksIncomplete("invalid");
            return;
          }
          const { rows, totalPages } = result;
          for (const row of rows) {
            seen.add(row.id);
            const deckTask = taskRowToDeckTask(row, { id: taskActorId, role: taskActorRole });
            if (deckTask) collected.push(deckTask);
          }
          if (page >= totalPages) break;
          if (page >= CASE_TASK_MAX_PAGES) { truncated = true; break; }
        }
      }
      setTaskList({ scope: taskScope, rows: collected });
      setCaseTasksIncomplete(truncated ? "truncated" : null);
    } catch (error) {
      if (!current()) return;
      setTaskList(null);
      setCaseTasksIncomplete(null);
      setCaseTasksLoadError((error as { status?: number })?.status === 403
        ? "Dosya görevlerini görme yetkiniz yok."
        : toActionErrorMessage(error, "Dosya görevleri yüklenemedi."));
    }
  }, [params.id, taskScope, taskTenantId, taskActorId, taskActorRole]);

  useEffect(() => {
    caseTasksRequest.current.scope = taskScope;
    caseTasksRequest.current.sequence++;
    setTaskList(null);
    setCaseTasksLoadError(null);
    setCaseTasksIncomplete(null);
    setTaskCreateScope(null);
    setCancelTaskId(null);
    setTaskActionNotice(null);
    setTaskActionError(null);
  }, [taskScope]);

  // Fetch expense three-view data for OperationDeck
  const fetchExpenseThreeViewData = useCallback(async () => {
    if (!params.id) return;
    const contextKey = financeContextKey;
    // cift retry -> tek aktif istek. Yalniz AYNI baglamin (dosya + para birimi) suren istegi beklenir: baska
    // baglamin suren istegi yeni okumayi engellemez; onun gec gelen yaniti asagida belirtecle elenir.
    if (expenseThreeViewFetchInFlightRef.current && expenseThreeViewFetchKeyRef.current === contextKey) return;
    expenseThreeViewFetchInFlightRef.current = true;
    expenseThreeViewFetchKeyRef.current = contextKey;
    const token = ++expenseThreeViewFetchTokenRef.current;
    try {
      setLoadingExpenseData(true);
      setExpenseThreeViewAttemptKey(contextKey);
      const data = await api.getExpenseThreeViewForCase(params.id as string);
      if (!isMountedRef.current || token !== expenseThreeViewFetchTokenRef.current) return; // bayat/unmount
      // Govde SOZLESMEYE karsi dogrulanir: dizi DEGILSE (malformed 200 govdesi)
      // asagidaki `.map()`/`.filter()` cagirilari (tasks/muvekkilTalepleri/
      // financeItems) dogal bir TypeError firlatirdi.
      if (!Array.isArray(data)) {
        throw new Error("MALFORMED_EXPENSE_THREE_VIEW_RESPONSE");
      }
      setExpenseThreeViewData(data);
      setExpenseThreeViewLoadError(null);
      setExpenseThreeViewLoadedKey(contextKey);
    } catch (error) {
      if (!isMountedRef.current || token !== expenseThreeViewFetchTokenRef.current) return;
      // Eskiden yalniz console.error ile YUTULUYORDU (expenseThreeViewData hep
      // [] donuyordu). ONCEKI basariyla yuklenmis veri SILINMEZ — yalniz yeni
      // hata bandi eklenir; tasks/muvekkilTalepleri/financeItems'daki DIGER
      // kaynaklardan (addressTasks/addressNotes/collections) gelen ogeler bu
      // hatadan ETKILENMEZ (ayri diziler, page.tsx render'inda birlestirilir).
      setExpenseThreeViewLoadError(toActionErrorMessage(error, "Masraf görev/talep/finans verileri yüklenemedi."));
    } finally {
      if (token === expenseThreeViewFetchTokenRef.current) {
        expenseThreeViewFetchInFlightRef.current = false;
        if (isMountedRef.current) setLoadingExpenseData(false);
      }
    }
  }, [params.id, financeContextKey]);

  const retryExpenseThreeView = useCallback(async () => {
    setExpenseThreeViewRetrying(true);
    try {
      await fetchExpenseThreeViewData();
    } finally {
      if (isMountedRef.current) setExpenseThreeViewRetrying(false);
    }
  }, [fetchExpenseThreeViewData]);

  // Handle debtor row click
  //
  // WSMR-A4-AB-16 (owner GO — REMOVED): burada eskiden ayrı bir
  // `fetchDebtorDetail(debtor.caseDebtorId)` çağrısı vardı, sonucu
  // `selectedDebtorDetail`/`loadingDebtorDetail` state'lerine yazıyordu.
  // Fresh 5-kapılı erişilebilirlik analizi doğruladı: bu iki state
  // HİÇBİR render/prop/mutation tarafından tüketilmiyordu (yalnız
  // yazılıyordu) — gerçek `DebtorDetailDrawer` bileşeni kendi bağımsız
  // fetch sözleşmesini kullanıyor (bkz. render call'i aşağıda: yalnız
  // isOpen/caseId/caseDebtorId/clientId/clientEmail/onUpdate geçirilir,
  // detail/loading prop hiç yok — WSMR-A4-AB-14'te bu bileşenin kendi
  // okuma-hatası davranışı zaten ayrıca düzeltildi). Ölü kod + dead
  // import (`DebtorDetailDTO`) birlikte kaldırıldı; drawer'ın kendisi
  // hâlâ `setSelectedDebtor`/`setDebtorDrawerOpen` ile açılır.
  const handleDebtorClick = useCallback((debtor: DebtorListItemDTO) => {
    // Set basic info immediately for drawer header
    setSelectedDebtor({
      caseDebtorId: debtor.caseDebtorId,
      debtorId: debtor.id,
      name: debtor.displayName,
      displayName: debtor.displayName,
      role: debtor.role,
    });
    setDebtorDrawerOpen(true);
  }, []);

  useEffect(() => {
    if (params.id) fetchCase();
  }, [params.id, fetchCase]);

  // Fetch debtors when case is loaded
  useEffect(() => {
    if (params.id && !loading) {
      fetchCaseDebtors();
    }
  }, [params.id, loading, fetchCaseDebtors]);

  // Fetch finance data (dues & collections) when case is loaded
  useEffect(() => {
    if (params.id && !loading) {
      fetchFinanceData();
    }
  }, [params.id, loading, fetchFinanceData]);

  // Fetch address tasks and notes when case is loaded
  useEffect(() => {
    if (params.id && !loading) {
      fetchAddressTasksAndNotes();
    }
  }, [params.id, loading, fetchAddressTasksAndNotes]);

  // F03-B2: dosyaya bağlı Task satırları dosya yüklenince okunur
  useEffect(() => {
    if (params.id && !loading) {
      fetchCaseTasks();
    }
  }, [params.id, loading, fetchCaseTasks]);

  // Fetch expense three-view data when case is loaded
  useEffect(() => {
    if (params.id && !loading) {
      fetchExpenseThreeViewData();
    }
  }, [params.id, loading, fetchExpenseThreeViewData]);

  const dayCount = useMemo(() => {
    if (!caseData?.caseDate) return 0;
    return calculateDayCount(caseData.caseDate);
  }, [caseData?.caseDate]);

  const dayStyle = useMemo(() => getDayCountStyle(dayCount), [dayCount]);

  // Kalan gün hesaplama (İİK 78 - son icrai işlemden itibaren)
  const remainingDays = useMemo(() => {
    if (!caseData?.caseDate) return INACTIVITY_THRESHOLD_DAYS;
    // Öncelik: lastEnforcementActionAt > lastAutoActionAt > caseDate
    const lastAction = caseData.lastEnforcementActionAt || caseData.lastAutoActionAt;
    return calculateRemainingDays(caseData.caseDate, lastAction);
  }, [caseData?.caseDate, caseData?.lastEnforcementActionAt, caseData?.lastAutoActionAt]);

  const remainingStyle = useMemo(() => getRemainingDaysStyle(remainingDays), [remainingDays]);

  const handleFieldChange = (field: string, value: string) => {
    setEditedData(prev => ({ ...prev, [field]: value }));
  };

  // Tek alan için otomatik kaydetme - değeri doğrudan al
  const handleAutoSave = async (field: string, value: string) => {
    if (!caseData) return;
    // Boş string de geçerli bir değer olabilir (silme işlemi için)
    if (value === undefined || value === null) return;
    try {
      console.log('Auto-saving:', field, '=', value, 'for case:', caseData.id);
      const response = await api.patch(`/cases/${caseData.id}`, { [field]: value });
      console.log('Auto-save response:', response);
      await fetchCase();
    } catch (error: any) {
      console.error("Kaydetme hatası:", error);
      console.error("Error details:", error?.response?.data || error?.message);
      alert(`Kaydetme başarısız: ${error?.message || 'Bilinmeyen hata'}`);
    }
  };

  // İcra dairesi banka bilgilerini kaydet
  const handleExecutionOfficeBankSave = async (field: string, value: string) => {
    if (!caseData?.executionOffice?.id) return;
    try {
      console.log('Saving execution office bank:', field, value);
      await api.put(`/execution-offices/${caseData.executionOffice.id}`, { [field]: value });
      await fetchCase();
    } catch (error) {
      console.error("İcra dairesi kaydetme hatası:", error);
    }
  };

  const handleSave = async () => {
    if (!caseData || Object.keys(editedData).length === 0) {
      setEditMode(false);
      return;
    }
    setSaving(true);
    try {
      await api.patch(`/cases/${caseData.id}`, editedData);
      await fetchCase();
      setEditMode(false);
    } catch (error) {
      console.error("Kaydetme hatası:", error);
      alert("Kaydetme başarısız");
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    setEditedData({});
    setEditMode(false);
  };

  // Doküman indirme fonksiyonu
  const handleDownloadDocument = async (format: 'docx' | 'pdf' | 'xml') => {
    if (!caseData?.id) return;
    try {
      setDownloadingDoc(format);

      // F02 kabul UB-6: API istemcisinin dosyadan takip talebi yardımcıları (GET /api/template-engine/case/:id/…;
      // oturum anahtarı merkezi depolamadan). Eski adres (`/api` öneksiz POST /template-engine/cases/:id/documents/…)
      // API'de yoktu ve yalnız localStorage anahtarını okuyordu.
      const blob =
        format === 'pdf'
          ? await api.downloadPdfFromCase(caseData.id, 'takip-talebi')
          : format === 'docx'
            ? await api.downloadWordFromCase(caseData.id, 'takip-talebi')
            : await api.downloadXmlFromCase(caseData.id, 'takip-talebi');

      // Dosyayı indir
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `takip-talebi-${caseData.fileNumber}.${format}`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (error: any) {
      console.error('Doküman indirme hatası:', error);
      alert(error.message || 'Doküman indirilemedi');
    } finally {
      setDownloadingDoc(null);
    }
  };

  // Ekip modal açıldığında avukat ve personel listesini yükle
  const loadTeamOptions = async () => {
    setTeamOptionsLoadError(null);
    try {
      const [lawyersRes, staffRes] = await Promise.all([
        api.getLawyers(),
        api.getStaffMembers(),
      ]);

      // API response { data: [...] } formatında dönüyor
      const lawyers = (lawyersRes as any)?.data || lawyersRes || [];
      const staff = (staffRes as any)?.data || staffRes || [];

      // Zaten dosyada olan avukatları filtrele
      const existingLawyerIds = caseData?.lawyers?.map(l => l.lawyer.id) || [];
      const filteredLawyers = (Array.isArray(lawyers) ? lawyers : []).filter((l: any) => !existingLawyerIds.includes(l.id));
      setAvailableLawyers(filteredLawyers);

      // Zaten dosyada olan personelleri filtrele
      const existingStaffIds = caseData?.staff?.map(s => s.staffMember.id) || [];
      const filteredStaff = (Array.isArray(staff) ? staff : []).filter((s: any) => !existingStaffIds.includes(s.id));
      setAvailableStaff(filteredStaff);
    } catch (error) {
      // WSMR-A4z: eskiden yalniz console.error ile YUTULUYORDU — modal
      // "Eklenebilecek avukat/personel yok" diyordu; okuma hatasi gercek
      // yoklukla AYNI ekrana dusuyordu. Liste bos kaldigi icin "Ekle"
      // dugmesi zaten YOK (fail-closed yapisal olarak dogru).
      setTeamOptionsLoadError(toActionErrorMessage(error, "Ekip listesi yüklenemedi."));
    }
  };

  // Client stats fetch for work card
  const fetchClientStats = useCallback(async (clientId: string) => {
    if (clientStatsFetchInFlightRef.current) return; // çift retry -> tek aktif istek
    clientStatsFetchInFlightRef.current = true;
    const token = ++clientStatsFetchTokenRef.current;
    setLoadingClientStats(true);
    try {
      const response = await api.getCases({ clientId, limit: 500 });
      if (!isMountedRef.current || token !== clientStatsFetchTokenRef.current) return; // bayat/unmount
      // Gövde SÖZLEŞMEYE karşı doğrulanır: dizi DEĞİLSE (malformed gövde) aşağıdaki
      // .forEach/.filter doğal bir TypeError fırlatırdı — burada açıkça Error
      // fırlatılıp görünür hataya çevrilir.
      const rawCases = response?.data ?? response;
      if (!Array.isArray(rawCases)) {
        throw new Error("MALFORMED_CLIENT_STATS_RESPONSE");
      }
      const cases = rawCases as any[];

      // Calculate remaining days for each case
      const calculateRemaining = (caseDate: string, lastAction?: string) => {
        const baseDate = lastAction ? new Date(lastAction) : new Date(caseDate);
        const now = new Date();
        const diffDays = Math.floor((now.getTime() - baseDate.getTime()) / (1000 * 60 * 60 * 24));
        return INACTIVITY_THRESHOLD_DAYS - diffDays;
      };
      
      // Check if case had action in last 30 days
      const now = new Date();
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      
      // Group by currency
      const byCurrency: Record<string, { totalClaim: number; totalCollected: number; totalExpense: number; expenseCollected: number; includesSharedCase: boolean }> = {};
      
      // FINAL-R01 B13-a1: `GET /cases?clientId=` üyelik kuralını okur (birincil müvekkil YA DA alacaklı rollü CaseClient);
      // aşağıdaki DOSYA SAYILARI bu kümeden hesaplanır. TUTARLAR yalnız birincil müvekkili bu müvekkil olan dosyalardan
      // toplanır: ortak alacaklı olunan dosyanın tutarı dosyanın bütünüdür, kişiye atfedilmez (FINAL R01 D05-3, owner
      // kararı: B). Birincil müvekkil alanı hiç gelmeyen satır (eski yanıt biçimi) sayılır.
      const isPrimaryClientCase = (c: any) => {
        const primaryClientId = c.clientId !== undefined ? c.clientId : c.client?.id;
        return primaryClientId === undefined || primaryClientId === clientId;
      };

      // Çok alacaklılık sunucudaki kuralla aynı okunur: birincil müvekkil ∪ alacaklı rollü taraflar. Alan gelmezse etiket yazılmaz.
      const hasMultipleCreditors = (c: any) => (Array.isArray(c.caseClients) ? c.caseClients : []).some((link: any) =>
        link?.clientId !== clientId && ['ALACAKLI', 'ORTAK_ALACAKLI'].includes(link?.role));

      const statsOf = (currency: string) =>
        (byCurrency[currency] ??= { totalClaim: 0, totalCollected: 0, totalExpense: 0, expenseCollected: 0, includesSharedCase: false });
      // Y-4: bir dosyanın masrafı kullanıcının masraf kapsamı dışındaysa (`expenseTotals: null`) kartın toplamı eksik kalırdı;
      // hiçbir para biriminde sayı yazılmaz, yerine "—" ve neden gösterilir.
      const expenseHidden = cases.some((c: any) => isPrimaryClientCase(c) && c.expenseTotals === null);

      const recoveryHidden = cases.some((c: any) => isPrimaryClientCase(c) && c.recoveryHidden === true);

      cases.forEach((c: any) => {
        if (!isPrimaryClientCase(c)) return;
        const currency = c.currency || 'TRY';
        const caseStats = statsOf(currency);
        // Alacak da kendi para biriminde toplanır; `claimTotals` taşımayan eski yanıt biçiminde tek toplam okunur.
        const claimLines: Array<{ currency: string; total: unknown }> = c.claimTotals
          ?? [{ currency, total: Number(c.totalClaim) || Number(c.principalAmount) || 0 }];
        claimLines.forEach((line) => { statsOf(line.currency).totalClaim += Number(line.total) || 0; });
        caseStats.totalCollected += Number(c.totalCollected) || 0;
        caseStats.includesSharedCase ||= hasMultipleCreditors(c);
        // B02-EK-5: masraf, talebin kendi para biriminde toplanır (dosyanın para birimine katılmaz). `expenseTotals`
        // taşımayan eski yanıt biçiminde tek toplam dosyanın para biriminde okunur.
        const expenseLines: Array<{ currency: string; total: unknown; collected: unknown }> = expenseHidden
          ? []
          : c.expenseTotals ?? [{ currency, total: c.totalExpense, collected: c.expenseCollected }];
        expenseLines.forEach((line) => {
          const expenseStats = statsOf(line.currency);
          expenseStats.totalExpense += Number(line.total) || 0;
          expenseStats.expenseCollected += Number(line.collected) || 0;
        });
      });
      
      const stats = {
        activeCases: cases.filter((c: any) => c.status === 'ACTIVE').length,
        totalCases: cases.length,
        last30dActions: cases.filter((c: any) => {
          const lastAction = c.lastEnforcementActionAt || c.lastAutoActionAt || c.lastActionDate || c.updatedAt;
          return lastAction && new Date(lastAction) >= thirtyDaysAgo;
        }).length,
        // Finansal veriler para birimine göre gruplu
        byCurrency,
        expenseHidden,
        recoveryHidden,
        // TRY toplamları (geriye uyumluluk)
        totalReceivable: byCurrency['TRY']?.totalClaim || 0,
        totalCollected: byCurrency['TRY']?.totalCollected || 0,
        totalExpense: byCurrency['TRY']?.totalExpense || 0,
        expenseCollected: byCurrency['TRY']?.expenseCollected || 0,
        nearExpiryCases: cases.filter((c: any) => {
          if (c.status !== 'ACTIVE') return false;
          const remaining = c.daysUntilPassive ?? calculateRemaining(c.caseDate, c.lastEnforcementActionAt || c.lastAutoActionAt);
          return remaining > 0 && remaining < 60;
        }).length,
        pendingNotifications: cases.filter((c: any) => c.hasPendingNotification).length,
        staleCases30d: cases.filter((c: any) => {
          if (c.status !== 'ACTIVE') return false;
          const lastAction = c.lastActionDate || c.lastEnforcementActionAt || c.lastAutoActionAt || c.updatedAt;
          return !lastAction || new Date(lastAction) < thirtyDaysAgo;
        }).length,
        suspendedCases: cases.filter((c: any) => c.status === 'SUSPENDED').length,
      };
      setClientStats(stats);
      setClientStatsLoadError(null);
    } catch (error) {
      if (!isMountedRef.current || token !== clientStatsFetchTokenRef.current) return;
      // clientStats BİLEREK dokunulmaz — önceki başarıyla yüklenmiş stats (varsa)
      // SİLİNMEZ; yalnız bayat olduğu bantta görünür olur. Retry YALNIZ bu
      // okumayı tekrar dener, hiçbir mutation TETİKLENMEZ.
      setClientStatsLoadError(toActionErrorMessage(error, "Müvekkil istatistikleri yüklenemedi."));
    } finally {
      if (token === clientStatsFetchTokenRef.current) {
        clientStatsFetchInFlightRef.current = false;
        if (isMountedRef.current) setLoadingClientStats(false);
      }
    }
  }, []);

  const retryClientStats = useCallback(async () => {
    if (!selectedClient?.id) return;
    setClientStatsRetrying(true);
    try {
      await fetchClientStats(selectedClient.id);
    } finally {
      if (isMountedRef.current) setClientStatsRetrying(false);
    }
  }, [fetchClientStats, selectedClient?.id]);

  // Client drawer açıldığında stats fetch et
  useEffect(() => {
    const currentClientId = selectedClient?.id ?? null;
    if (clientStatsPrevClientIdRef.current !== currentClientId) {
      // Müvekkil KİMLİĞİ değişti (farklı müvekkil seçildi) — ÖNCEKİ müvekkilin
      // stats/hata durumu YENİ müvekkilin bağlamında YANLIŞLIKLA görünmez.
      // NOT: drawer'ın yalnız kapanması (AYNI müvekkil için) bu dalı TETİKLEMEZ
      // — aynı kaynak kimliği için önceki başarılı veri korunur (aşağıya bkz.).
      clientStatsPrevClientIdRef.current = currentClientId;
      setClientStats(null);
      setClientStatsLoadError(null);
    }
    if (clientDrawerOpen && selectedClient?.id) {
      // Drawer YENİDEN açıldı (aynı veya farklı müvekkil için) — ÖNCEKİ, belki
      // hâlâ in-flight bir denemenin bayrağı bu YENİ denemeyi ENGELLEMEMELİ;
      // jenerasyon token'ı ESKİ denemenin GEÇ gelen yanıtını zaten ATLAR
      // (A4-AB-8'de yakalanan aynı tasarım hatası — bkz. retryClientStats'ın
      // KENDİ çift-tıklama koruması bu sıfırlamadan ETKİLENMEZ, çünkü retry
      // doğrudan fetchClientStats'ı çağırır, bu efekti TETİKLEMEZ).
      clientStatsFetchInFlightRef.current = false;
      fetchClientStats(selectedClient.id);
    }
  }, [clientDrawerOpen, selectedClient?.id, fetchClientStats]);

  // Ekip modal açıldığında
  useEffect(() => {
    if (teamModalOpen) {
      loadTeamOptions();
    }
  }, [teamModalOpen, caseData]);

  // Avukat ekle
  const handleAddLawyer = async (lawyerId: string) => {
    if (!caseData) return;
    setAddingTeamMember(true);
    try {
      await api.addCaseLawyer(caseData.id, { lawyerId });
      await fetchCase();
      await loadTeamOptions();
    } catch (error: any) {
      // Ekip üyeliği sunucuda F01 yönetim kuralına bağlı (18.11.2026): yetkisiz ise anlaşılır mesaj.
      alert(caseTeamMembershipErrorMessage(error, error?.message || 'Avukat eklenemedi'));
    } finally {
      setAddingTeamMember(false);
    }
  };

  // Personel ekle
  const handleAddStaff = async (staffMemberId: string) => {
    if (!caseData) return;
    setAddingTeamMember(true);
    try {
      await api.addCaseStaff(caseData.id, { staffMemberId });
      await fetchCase();
      await loadTeamOptions();
    } catch (error: any) {
      alert(error.message || 'Personel eklenemedi');
    } finally {
      setAddingTeamMember(false);
    }
  };

  // İcra dairelerini yükle
  const loadExecutionOffices = async () => {
    setLoadingOffices(true);
    setExecutionOfficesLoadError(null);
    try {
      const res = await api.getExecutionOffices();
      const offices = (res as any)?.data || res || [];
      setExecutionOffices(Array.isArray(offices) ? offices : []);
    } catch (error) {
      // WSMR-A4z: eskiden yalniz console.error ile YUTULUYORDU — secici
      // acildiginda "İcra dairesi yok" render'i okuma hatasiyla AYNI
      // ekrana dusuyordu. Liste bos kaldigi icin secim yapilamiyor
      // (fail-closed zaten yapisal olarak dogru) — eksik olan GORUNURLUKTU.
      setExecutionOfficesLoadError(toActionErrorMessage(error, "İcra daireleri yüklenemedi."));
    } finally {
      setLoadingOffices(false);
    }
  };

  // Finance drawer açıldığında icra dairelerini yükle
  useEffect(() => {
    if (financeDrawerOpen && executionOffices.length === 0) {
      loadExecutionOffices();
    }
  }, [financeDrawerOpen]);

  // İcra dairesi değiştir
  const handleExecutionOfficeChange = async (officeId: string) => {
    if (!caseData) return;
    setSavingOffice(true);
    try {
      await api.patch(`/cases/${caseData.id}`, { executionOfficeId: officeId || null });
      await fetchCase();
    } catch (error: any) {
      alert(error.message || 'İcra dairesi güncellenemedi');
    } finally {
      setSavingOffice(false);
    }
  };

  // Avukat satırına tıklama
  const handleLawyerClick = (le: NonNullable<CaseDetail['lawyers']>[0]) => {
    // Sunucu kararıyla AYNI: yalnız dosyadaki casePermissions; anahtar true değilse izin yok. Büro varsayılanı / "tümü
    // açık" DÜŞÜŞÜ YOK (önceden bu gösterim kaydedilince sessizce tüm yetkileri veriyordu). Bkz. lib/case-lawyer-permissions.
    const { permissions, defined: permissionsDefined } = caseLawyerPermissionsForDisplay(
      le.casePermissions || le.permissions,
      le.receiveNotifications ?? (le.permissions as any)?.receivesNotifications,
    );
    
    // role alanını oku (API'den role olarak geliyor)
    const caseRole = le.role || le.caseRole || 'ASSIGNED';
    
    setSelectedLawyer({
      caseLawyerId: le.id,
      lawyerId: le.lawyer.id,
      name: le.lawyer.name,
      surname: le.lawyer.surname,
      barNumber: le.lawyer.barNumber,
      phone: le.lawyer.phone,
      email: le.lawyer.email,
      address: le.lawyer.address,
      bankName: le.lawyer.bankName,
      branchName: le.lawyer.branchName,
      iban: le.lawyer.iban,
      canSign: le.canSign,
      caseRole: caseRole,
      lawyerRank: le.lawyer.lawyerRank,
      permissions: permissions,
      permissionsDefined,
    });
    setLawyerEditInitial({ caseRole, canSign: le.canSign, permissions });
    setLawyerPermissions(permissions);
    setLawyerProfile({
      phone: le.lawyer.phone || '',
      email: le.lawyer.email || '',
      address: le.lawyer.address || '',
      bankName: le.lawyer.bankName || '',
      branchName: le.lawyer.branchName || '',
      // CANDIDATE-H1: no-prefill — maskeli/raw IBAN'ı edit alanına DOLDURMA (no-prefill+omit-if-empty
      // AYRILMAZ çift; prefill yapılırsa kaydetmede maskeli/eski değer gerçek IBAN üstüne yazılır).
      iban: '',
    });
    setLawyerDrawerTab('permissions');
    setLawyerDrawerOpen(true);
  };

  // Personel satırına tıklama
  const handleStaffClick = (se: NonNullable<CaseDetail['staff']>[0]) => {
    const staffEditFields = caseStaffEditFields(se);
    setStaffEditInitial(staffEditFields);
    setSelectedStaff({
      caseStaffId: se.id,
      staffId: se.staffMember.id,
      firstName: se.staffMember.firstName,
      lastName: se.staffMember.lastName,
      staffType: se.staffMember.staffType,
      phone: se.staffMember.phone,
      email: se.staffMember.email,
      // PR-ASSIGN-3b: CaseStaff modeli alanları (roleOnCase/canEdit/canApprove/canView/receiveNotifications).
      // Eski canSign + permissions{5} (lawyer drawer'ından sızmış, CaseStaff'ta yok) KALDIRILDI.
      // PR-ASSIGN-3c: `se` tipi artık CaseStaff alanlarını taşıyor → `as any` kaldırıldı (tsc-denetimli).
      ...staffEditFields,
    });
    setStaffDrawerOpen(true);
  };

  // Dosya yetkileri kaydet
  const handleSaveCasePermissions = async () => {
    if (!selectedLawyer || !caseData || !lawyerEditInitial) return;
    // A2 (owner kararı 2026-10-03, seçenek b): yalnız çekmece açıldığından beri DEĞİŞEN alanlar gönderilir;
    // değişmeyen yetki alanı gönderilmediği için yönetim yetkisi olmayan kullanıcının rol / bildirim kaydı
    // sunucu kapısına (K2) takılmaz. Değişiklik yoksa istek atılmaz.
    // WP-1d-5-6: Hukuki sorumlu avukat kaydı YALNIZ kanonik uçtan (reason zorunlu) değişir; generic
    // update'te `role: 'RESPONSIBLE'` GÖNDERİLMEZ (kural buildCaseLawyerPatch içinde).
    const patch = buildCaseLawyerPatch(lawyerEditInitial, {
      caseRole: selectedLawyer.caseRole,
      canSign: selectedLawyer.canSign,
      permissions: lawyerPermissions,
    });
    if (Object.keys(patch).length === 0) {
      setLawyerDrawerOpen(false);
      return;
    }
    try {
      await api.updateCaseLawyer(caseData.id, selectedLawyer.caseLawyerId, patch);
      await fetchCase();
      setLawyerDrawerOpen(false);
    } catch (error) {
      console.error('Yetki kaydetme hatası:', error);
      alert(caseAssignmentSaveErrorMessage(error, 'Yetki kaydetme başarısız'));
    }
  };

  // Dosya ekibinden avukat çıkar — mevcut sunucu ucu (DELETE /cases/:id/lawyers/:caseLawyerId): hukuki sorumlu avukat
  // sunucuda çıkarılamaz (önce kurallı akışla sorumlu değiştirilir); çıkarma denetim kaydı ve kapsam geri alımı sunucudadır.
  const handleRemoveCaseLawyer = async () => {
    if (!selectedLawyer || !caseData) return;
    if (selectedLawyer.caseRole === 'RESPONSIBLE') return;
    const confirmed = window.confirm(
      `Av. ${selectedLawyer.name} ${selectedLawyer.surname} bu dosyanın ekibinden çıkarılacak. ` +
        'Bu dosyadaki yetkileri kalkar; başka bir yetkisi yoksa dosyayı göremez. Devam edilsin mi?',
    );
    if (!confirmed) return;
    try {
      await api.removeCaseLawyer(caseData.id, selectedLawyer.caseLawyerId);
      await fetchCase();
      setLawyerDrawerOpen(false);
    } catch (error) {
      console.error('Dosya ekibinden çıkarma hatası:', error);
      alert(caseTeamMembershipErrorMessage(error, 'Dosya ekibinden çıkarma başarısız'));
    }
  };

  // WP-1d-5-6: sorumluluk yazımı (hukuki sorumlu / operasyon sorumlusu) sonrası panelleri yenile +
  // point-in-time panelini "şimdi"ye çek. Tek ortak helper; büyük state refactor yok.
  const refreshResponsibilityPanels = () => {
    fetchCase();
    setResponsibilityReloadToken((t) => t + 1);
    setResponsibilityAsOfNowToken((t) => t + 1);
  };

  // Avukat profili kaydet (global)
  const handleSaveLawyerProfile = async () => {
    if (!selectedLawyer) return;
    const confirmed = window.confirm('Bu değişiklikler avukatın TÜM dosyalarında görünecek. Devam etmek istiyor musunuz?');
    if (!confirmed) return;
    try {
      // CANDIDATE-H1: edit-safe. IBAN'ı YALNIZ kullanıcı yeni tam değer girdiyse gönder; boş bırakılırsa
      // payload'a EKLEME → backend omit=preserve ile mevcut değeri korur (masked round-trip önlenir).
      const { iban, ...restProfile } = lawyerProfile;
      const profilePayload = iban.trim() ? { ...restProfile, iban: iban.trim() } : restProfile;
      await api.updateLawyer(selectedLawyer.lawyerId, profilePayload);
      await fetchCase();
      setLawyerDrawerOpen(false);
    } catch (error) {
      console.error('Profil kaydetme hatası:', error);
      const refusal = (error as { body?: { code?: string; message?: string } } | null)?.body;
      // Mali yetki korumasının nedeni kullanıcıya yazılır; öteki hataların metni değişmedi.
      alert(refusal?.message && ['APPROVAL_IDENTITY_PROTECTED', 'FINANCE_AUTHORITY_ACCOUNT_PROTECTED'].includes(refusal.code ?? '') ? refusal.message : 'Profil güncelleme başarısız');
    }
  };

  // UYAP'a gönderim hazırlığı - masraf kontrolü
  const handlePrepareForUyap = async () => {
    if (!caseData) return;
    try {
      const result = await api.prepareForUyap(caseData.id);
      
      if (result.action === 'READY') {
        // READY describes the expense check only. It grants no submission authority.
        alert(`Masraf kontrolü tamamlandı. ${UYAP_SCOPE_NOTE}`);
      } else if (result.action === 'OPEN_EXPENSE_MODAL') {
        // Masraf talebi gerekiyor
        handleCreateExpenseRequest('UYAP_PRE');
      } else if (result.action === 'BLOCKED') {
        // Masraf ödenmemiş, engellendi
        alert(result.blockReason || 'Masraf avansı ödenmeden UYAP\'a gönderim yapılamaz.');
      }
    } catch (error: any) {
      console.error('UYAP hazırlık hatası:', error);
      alert(error.message || 'UYAP hazırlık işlemi başarısız');
    }
  };

  // Masraf talebi oluştur (paket ile)
  const handleCreateExpenseRequest = (packageCode?: string) => {
    if (!caseData) return;
    setExpenseClientId('');
    setExpenseClientName('');
    setExpensePackageCode(packageCode || '');
    setExpenseModalOpen(true);
  };

  const getValue = (field: keyof CaseDetail) => {
    return editedData[field] !== undefined ? editedData[field] : caseData?.[field];
  };

  // Müvekkil banka hesabı
  const clientBankAccount = useMemo(() => {
    const client = caseData?.caseClients?.[0]?.client || caseData?.client;
    return client?.bankAccounts?.find(b => b.isPrimary) || client?.bankAccounts?.[0];
  }, [caseData]);

  // Avukat banka hesabı (imza yetkili avukat öncelikli)
  const lawyerBankAccount = useMemo(() => {
    if (!caseData?.lawyers?.length) return null;
    const signingLawyer = caseData.lawyers.find(l => l.canSign)?.lawyer;
    const firstLawyer = caseData.lawyers[0]?.lawyer;
    const lawyer = signingLawyer || firstLawyer;
    if (!lawyer) return null;
    return { 
      bankName: lawyer.bankName || null, 
      branchName: lawyer.branchName || null, 
      iban: lawyer.iban || null, 
      name: `Av. ${lawyer.name} ${lawyer.surname}` 
    };
  }, [caseData?.lawyers]);

  // Avukatlı takip mi? (en az bir avukat atanmış)
  const isLawyerCase = (caseData?.lawyers?.length || 0) > 0;

  // İcra dairesi banka bilgileri
  const executionOfficeBankInfo = useMemo(() => ({
    bankName: caseData?.executionOffice?.bankName,
    branchName: caseData?.executionOffice?.branchName,
    iban: caseData?.executionOffice?.iban,
  }), [caseData?.executionOffice]);

  const hasUyap = !!caseData?.uyapBirimKodu || !!caseData?.executionOffice?.uyapCode;
  const hasExecutionOfficeBank = !!executionOfficeBankInfo.bankName && !!executionOfficeBankInfo.iban;
  // Avukatlı takipte avukat bankası, avukatsız takipte müvekkil bankası kontrol edilir
  const hasPaymentBank = isLawyerCase ? !!lawyerBankAccount?.iban : !!clientBankAccount?.iban;

  if (loading) {
    return <div className="flex items-center justify-center h-screen"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>;
  }

  if (caseLoadError && !caseData) {
    /* WSMR-A4n: okuma HATASI "Takip bulunamadı" ile AYNI görünemez. */
    return (
      <div className="text-center py-12" role="alert">
        <p className="text-red-600 font-medium">{caseLoadError}</p>
        <button
          type="button"
          onClick={fetchCase}
          className="mt-2 text-sm text-primary underline hover:no-underline"
        >
          Tekrar dene
        </button>
        <div>
          <Link href="/cases" className="text-primary hover:underline mt-2 inline-block">Takiplere dön</Link>
        </div>
      </div>
    );
  }

  if (!caseData) {
    return (
      <div className="text-center py-12">
        <p className="text-muted-foreground">Takip bulunamadı</p>
        <Link href="/cases" className="text-primary hover:underline mt-2 inline-block">Takiplere dön</Link>
      </div>
    );
  }

  const caseDebtorLinks = caseData.debtors || [];

  return (
    <div className="min-h-screen flex flex-col bg-[#F1F3F6] pb-20">

      {caseLoadError && (
        /* WSMR-A4n: dosya ZATEN yüklüyken bir YENİLEME (mutasyon-sonrası
           fetchCase çağrısı) başarısız olursa mevcut veri SİLİNMEZ — yalnızca
           bu görünür uyarı belirir; kullanıcı görüntülediği verinin bayat
           olabileceğini bilir. */
        <div className="bg-red-50 border-b border-red-200 px-4 py-2 flex-shrink-0" role="alert">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-red-800">{caseLoadError}</span>
            <button
              type="button"
              onClick={fetchCase}
              className="text-xs px-3 py-1.5 bg-red-100 text-red-800 rounded hover:bg-red-200 transition-colors shrink-0"
            >
              Tekrar dene
            </button>
          </div>
        </div>
      )}

      {/* FIX MODE BANNER - Eksiklik giderme modunda göster */}
      {fixParam && fromFilter && (
        <div className="bg-amber-50 border-b border-amber-200 px-4 py-2 flex-shrink-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="p-1.5 bg-amber-100 rounded-full">
                <AlertTriangle className="h-4 w-4 text-amber-600" />
              </div>
              <div>
                <span className="text-sm font-medium text-amber-900">Eksiklik Giderme Modu</span>
                <span className="text-xs text-amber-700 ml-2">
                  İlgili alan aşağıda vurgulanmıştır
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Link
                href={`/cases?quickFilter=${fromFilter}`}
                className="text-xs px-3 py-1.5 bg-amber-100 text-amber-800 rounded hover:bg-amber-200 transition-colors"
              >
                ← Listeye Dön
              </Link>
            </div>
          </div>
        </div>
      )}
      
      {/* HEADER */}
      <div className="bg-white border-b px-4 py-2 flex-shrink-0">
        <div data-testid="case-header-row" className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
            <Link href="/cases" className="text-gray-500 hover:text-gray-700"><ArrowLeft className="h-5 w-5" /></Link>
            <span className="text-sm text-gray-500">TAKİP:</span>
            <span className="font-bold text-gray-700">{caseData.fileNumber}</span>
            <span className={`px-2 py-0.5 rounded text-xs font-medium ${
              caseData.caseStatus === 'DERDEST' ? 'bg-blue-100 text-blue-800' :
              caseData.caseStatus === 'KAPALI' ? 'bg-gray-200 text-gray-700' :
              caseData.caseStatus === 'TAHSILAT' ? 'bg-green-100 text-green-800' : 'bg-yellow-100 text-yellow-800'
            }`}>{caseData.caseStatus}</span>
            <span className="text-sm text-gray-500">{caseTypeShort[caseData.type] || caseData.type} • {caseData.executionPath || 'HACİZ'}</span>
          </div>
          <div data-testid="case-header-actions" className="flex flex-wrap items-center gap-2">
            {editMode ? (
              <>
                <button onClick={handleCancel} className="px-3 py-1.5 text-sm border rounded hover:bg-gray-50 flex items-center gap-1"><X className="h-4 w-4" /> İptal</button>
                <button onClick={handleSave} disabled={saving} className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 flex items-center gap-1 disabled:opacity-50">
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Kaydet
                </button>
              </>
            ) : (
              <>
                <button onClick={fetchCase} className="p-2 hover:bg-gray-100 rounded" title="Yenile"><RefreshCw className="h-4 w-4" /></button>
                <button 
                  onClick={() => setPaymentModalOpen(true)} 
                  className="px-3 py-1.5 text-sm bg-green-600 text-white rounded hover:bg-green-700 flex items-center gap-1"
                  title="Ödeme Talimatı"
                >
                  <CreditCard className="h-4 w-4" /> Ödeme Talimatı
                </button>
                {/* Doküman İndirme Butonları */}
                <button 
                  onClick={() => handleDownloadDocument('docx')} 
                  disabled={downloadingDoc === 'docx'}
                  className="p-2 hover:bg-blue-50 rounded text-blue-600" 
                  title="Word İndir"
                >
                  {downloadingDoc === 'docx' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
                </button>
                <button 
                  onClick={() => handleDownloadDocument('pdf')} 
                  disabled={downloadingDoc === 'pdf'}
                  className="p-2 hover:bg-red-50 rounded text-red-600" 
                  title="PDF İndir"
                >
                  {downloadingDoc === 'pdf' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
                </button>
                <button 
                  onClick={() => handleDownloadDocument('xml')} 
                  disabled={downloadingDoc === 'xml'}
                  className="p-2 hover:bg-green-50 rounded text-green-700" 
                  title="XML İndir (UYAP dosyası değildir)"
                >
                  {downloadingDoc === 'xml' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
                </button>
                <UyapExportButton caseId={caseData.id} fileNumber={caseData.fileNumber} variant="icon" />
                {caseData.canChangeClientVisibility === true && (
                  <button
                    onClick={handleToggleClientVisibility}
                    disabled={savingClientVisibility}
                    className="px-3 py-1.5 text-sm border rounded hover:bg-gray-50 flex items-center gap-1 disabled:opacity-50"
                    title={caseData.showToClient
                      ? "Dosya müvekkil portalında görünüyor. Gizlerseniz yayımlanmış mali bildirimleri görünür kalır."
                      : "Dosya müvekkil portalında gizli."}
                  >
                    {caseData.showToClient ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    {caseData.showToClient ? "Müvekkilden gizle" : "Müvekkile göster"}
                  </button>
                )}
                <button onClick={() => setEditMode(true)} className="p-2 hover:bg-gray-100 rounded" title="Düzenle"><Edit className="h-4 w-4" /></button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* ANA PANEL - 3 BLOK KOMPAKT */}
      <div className="bg-white border-b px-3 py-2 flex-shrink-0">
        {/* Dar ekranda kartlar alt alta: yan yana sığmayan değerler komşu kartın altında kalıyordu. */}
        <div data-testid="case-top-cards" className="grid grid-cols-1 lg:grid-cols-12 gap-2">
          
          {/* KART A: İCRA MERCİİ & ENTEGRASYON (5/12) - Bulut Mavisi */}
          <div className="lg:col-span-5 bg-[#EEF4FB] border border-[#DCE6F2] rounded-lg p-2 shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
            <div className="flex items-center justify-between mb-1.5 border-b pb-1">
              <h4 className="text-[9px] font-semibold text-gray-400 uppercase tracking-wider">İcra Mercii & Entegrasyon</h4>
              <button onClick={() => setFinanceDrawerOpen(true)} className="text-blue-600 hover:text-blue-800 text-[9px] flex items-center gap-0.5">
                Detaylar <ChevronRight className="h-2.5 w-2.5" />
              </button>
            </div>
            <div className="space-y-1">
              {/* İcra Dosya No - kompakt */}
              <BlockField 
                label="İcra Dosya No" 
                value={getValue('executionFileNumber') as string || ''} 
                editable={true}
                large={true}
                onSave={(v) => handleAutoSave('executionFileNumber', v)}
                placeholder="2025/12345 E."
              />
              
              {/* İcra Dairesi - tek satır */}
              <div className="flex items-center justify-between text-xs">
                <span className="text-[9px] text-gray-500 uppercase">İcra Dairesi</span>
                <div className="flex items-center gap-1">
                  <span className="font-medium text-gray-900 text-[11px]">
                    {caseData.executionOffice?.name || '— Seçilmemiş'}
                  </span>
                  <button 
                    onClick={() => setFinanceDrawerOpen(true)}
                    className="p-1 hover:bg-purple-100 rounded"
                    title="Detaylar"
                  >
                    <Edit className="h-2.5 w-2.5 text-purple-500" />
                  </button>
                </div>
              </div>
              
              {/* Entegrasyon - sıkı grid */}
              <div className="pt-1 border-t space-y-0.5 text-[11px]">
                {/* UYAP + Kod tek satırda */}
                <div className="flex items-center justify-between">
                  <span className="text-gray-500">UYAP</span>
                  <span className={`font-medium flex items-center gap-1 ${hasUyap ? 'text-green-600' : 'text-red-500'}`}>
                    {hasUyap ? (
                      <>
                        <CheckCircle2 className="h-3 w-3" /> Bağlı 
                        <span className="text-gray-500 font-mono text-[10px]">({caseData.uyapBirimKodu || caseData.executionOffice?.uyapCode})</span>
                        <button className="text-blue-500 hover:text-blue-700 ml-1" title="Senkronize Et">
                          <RefreshCw className="h-2.5 w-2.5" />
                        </button>
                      </>
                    ) : (
                      <><XCircle className="h-3 w-3" /> Bağlı Değil</>
                    )}
                  </span>
                </div>
                <p className="text-amber-800" data-testid="poa-scope-assessment" data-scope="NOT_EVALUATED">
                  {UYAP_SCOPE_NOTE}
                </p>
                <button
                  onClick={handlePrepareForUyap}
                  disabled={!hasUyap}
                  className={`w-full mt-1 py-1 px-2 text-[10px] font-medium rounded flex items-center justify-center gap-1 transition-colors ${
                    hasUyap 
                      ? 'bg-blue-600 text-white hover:bg-blue-700' 
                      : 'bg-gray-200 text-gray-500 cursor-not-allowed'
                  }`}
                  title={hasUyap ? 'UYAP\'a gönderim hazırlığı başlat' : 'UYAP bağlantısı gerekli'}
                >
                  <FileText className="h-3 w-3" />
                  UYAP hazırlığını kontrol et
                </button>
                {/* Banka */}
                <div className="flex items-center justify-between group">
                  <span className="text-gray-500">Banka</span>
                  <div className="flex items-center gap-1">
                    <span 
                      className={`font-medium cursor-pointer hover:underline ${caseData.executionOffice?.bankName ? 'text-green-600' : 'text-orange-500'}`}
                      onClick={() => setFinanceDrawerOpen(true)}
                    >
                      {caseData.executionOffice?.bankName || '— Tanımsız'}
                    </span>
                    {caseData.executionOffice?.bankName && (
                      <button 
                        onClick={(e) => { e.stopPropagation(); copyToClipboard(caseData.executionOffice?.bankName || '', 'Banka'); }}
                        className="opacity-0 group-hover:opacity-100 hover:bg-gray-200 rounded p-0.5"
                      >
                        <Copy className="h-2.5 w-2.5 text-gray-400" />
                      </button>
                    )}
                  </div>
                </div>
                {/* IBAN */}
                <div className="flex items-center justify-between group">
                  <span className="text-gray-500">IBAN</span>
                  <div className="flex items-center gap-1">
                    <span 
                      className={`font-medium font-mono text-[10px] cursor-pointer hover:underline ${caseData.executionOffice?.iban ? 'text-green-600' : 'text-orange-500'}`}
                      onClick={() => setFinanceDrawerOpen(true)}
                      title={caseData.executionOffice?.iban || ''}
                    >
                      {caseData.executionOffice?.iban ? maskIban(caseData.executionOffice.iban) : '— Tanımsız'}
                    </span>
                    {caseData.executionOffice?.iban && (
                      <button 
                        onClick={(e) => { e.stopPropagation(); copyToClipboard(caseData.executionOffice?.iban || '', 'IBAN'); }}
                        className="opacity-0 group-hover:opacity-100 hover:bg-gray-200 rounded p-0.5"
                      >
                        <Copy className="h-2.5 w-2.5 text-gray-400" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* KART B: TAKİBİN YAŞAMI (3/12) - Açık Yeşil (risk durumuna göre değişir) */}
          <div className={`lg:col-span-3 rounded-lg p-2 shadow-[0_1px_2px_rgba(0,0,0,0.04)] ${remainingDays <= 60 ? 'bg-red-50 border border-red-200' : remainingDays <= 180 ? 'bg-yellow-50 border border-yellow-200' : 'bg-[#EDF8F1] border border-[#D7EFE2]'}`}>
            <h4 className="text-[9px] font-semibold text-gray-400 uppercase tracking-wider mb-1.5 border-b pb-1">Takibin Yaşamı</h4>
            <div className="space-y-1">
              {/* Açılış tarihi - düzenlenebilir */}
              <div id={CASE_SECTIONS.TAKIP_GUNU} className="flex items-center justify-between text-[11px]">
                <span className="text-gray-500">Açılış</span>
                <div className="flex items-center gap-1">
                  {editingCaseDate ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="date"
                        value={caseDateValue}
                        onChange={(e) => setCaseDateValue(e.target.value)}
                        className="border border-blue-400 rounded px-1.5 py-0.5 text-[11px] w-28 focus:ring-1 focus:ring-blue-300"
                        autoFocus
                      />
                      <button
                        onClick={handleSaveCaseDate}
                        disabled={savingCaseDate}
                        className="p-0.5 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                        title="Kaydet"
                      >
                        {savingCaseDate ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                      </button>
                      <button
                        onClick={() => { setEditingCaseDate(false); setCaseDateValue(caseData.caseDate?.split('T')[0] || ''); }}
                        className="p-0.5 bg-gray-200 text-gray-600 rounded hover:bg-gray-300"
                        title="İptal"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <span className="font-medium">{formatDate(caseData.caseDate)}</span>
                      <button
                        onClick={() => { setEditingCaseDate(true); setCaseDateValue(caseData.caseDate?.split('T')[0] || ''); }}
                        className="p-1 bg-purple-50 border border-purple-200 rounded hover:bg-purple-100 hover:border-purple-300 transition-colors"
                        title="Tarihi Düzenle"
                      >
                        <Edit className="h-3 w-3 text-purple-500" />
                      </button>
                    </>
                  )}
                </div>
              </div>
              
              {/* Geçen / Kalan - inline metrikler */}
              <div className="flex items-center justify-between py-1">
                <div className="text-center">
                  <span className="text-[9px] text-gray-500 uppercase block">Geçen</span>
                  <span className="text-lg font-bold text-slate-600">{dayCount}</span>
                  <span className="text-[9px] text-gray-400 ml-0.5">gün</span>
                </div>
                <div className="text-gray-300">|</div>
                <div className="text-center">
                  <span className={`text-[9px] uppercase block ${remainingStyle.text}`}>Kalan</span>
                  <span className={`text-lg font-bold ${remainingStyle.text}`}>{remainingDays}</span>
                  <span className={`text-[9px] ml-0.5 ${remainingStyle.text}`}>gün</span>
                  {remainingDays <= 60 && <AlertTriangle className={`h-3 w-3 inline ml-1 ${remainingStyle.text}`} />}
                </div>
                <span className={`text-[9px] font-medium px-1.5 py-0.5 rounded ${remainingStyle.bg} ${remainingStyle.text}`}>
                  {remainingStyle.label}
                </span>
              </div>
              
              {/* Son İşlem + Statü - sıkı */}
              <div className="pt-1 border-t space-y-0.5 text-[11px]">
                <div className="flex items-center justify-between">
                  <span className="text-gray-500">Son İşlem</span>
                  <span className="text-gray-600">
                    {caseData.lastEnforcementActionAt || caseData.lastAutoActionAt 
                      ? formatDate(caseData.lastEnforcementActionAt || caseData.lastAutoActionAt || '')
                      : <span className="text-gray-400 italic">—</span>}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-500">Statü</span>
                  <div className="flex items-center gap-1">
                    {editingCaseStatus ? (
                      <div className="flex items-center gap-1">
                        <select
                          value={caseStatusValue}
                          onChange={(e) => setCaseStatusValue(e.target.value)}
                          className="border border-blue-400 rounded px-1.5 py-0.5 text-[10px] w-32 focus:ring-1 focus:ring-blue-300"
                          autoFocus
                        >
                          {statusOptions.map(opt => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                        <button
                          onClick={handleSaveCaseStatus}
                          disabled={savingCaseStatus}
                          className="p-0.5 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                          title="Kaydet"
                        >
                          {savingCaseStatus ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                        </button>
                        <button
                          onClick={() => { setEditingCaseStatus(false); setCaseStatusValue(caseData.caseStatus || ''); }}
                          className="p-0.5 bg-gray-200 text-gray-600 rounded hover:bg-gray-300"
                          title="İptal"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <span className={`font-medium ${statusOptions.find(s => s.value === caseData.caseStatus)?.color || (caseData.caseStatus === 'DERDEST' ? 'text-blue-600' : 'text-gray-600')}`}>
                          {statusOptions.find(s => s.value === caseData.caseStatus)?.label || caseData.caseStatus}
                        </span>
                        <button
                          onClick={() => { setEditingCaseStatus(true); setCaseStatusNotice(null); setCaseStatusValue(caseData.caseStatus || ''); }}
                          className="p-1 bg-purple-50 border border-purple-200 rounded hover:bg-purple-100 hover:border-purple-300 transition-colors"
                          title="Statüyü Değiştir"
                        >
                          <Edit className="h-3 w-3 text-purple-500" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {caseStatusNotice && (
                  <p role="status" className="rounded border border-amber-200 bg-amber-50 px-1.5 py-1 text-[10px] text-amber-800">
                    {caseStatusNotice}{' '}
                    <Link href="/office-approvals?view=mine" className="underline">Taleplerim</Link>
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* KART C: TAKİP TÜRÜ (4/12) - Bulut Mavisi */}
          <div className="lg:col-span-4 bg-[#EEF4FB] border border-[#DCE6F2] rounded-lg p-2 shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
            <h4 className="text-[9px] font-semibold text-gray-400 uppercase tracking-wider mb-1.5 border-b pb-1">Takip Türü</h4>
            <div className="space-y-1 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-gray-500">Tip</span>
                <span className="font-medium text-gray-900">{caseTypeShort[caseData.type] || caseData.type}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-gray-500">Yol</span>
                <span className="font-medium text-gray-900" title={
                  (getValue('executionPath') as string) === 'HACIZ' ? 'Haciz yoluyla takip işlemleri için geçerlidir.' :
                  (getValue('executionPath') as string) === 'IFLAS' ? 'İflas yoluyla takip işlemleri için geçerlidir.' :
                  (getValue('executionPath') as string) === 'REHIN' ? 'Rehin paraya çevirme işlemleri için geçerlidir.' :
                  'Tahliye işlemleri için geçerlidir.'
                }>
                  {(getValue('executionPath') as string) || 'HACİZ'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-gray-500">Alt Tip</span>
                <span className="font-medium text-gray-900">{(getValue('subCategory') as string) || 'GENEL'}</span>
              </div>
            </div>
          </div>
        </div>

        {/* DURUM ÖZETİ - kompakt */}
        <div className="mt-1.5 pt-1.5 border-t flex items-center justify-between text-[9px]">
          <div className="flex items-center gap-2">
            <span className="text-gray-400">📌</span>
            <span className={caseData.caseStatus === 'DERDEST' ? 'text-blue-600' : 'text-gray-500'}>
              {caseData.caseStatus === 'DERDEST' ? 'Aktif' : caseData.caseStatus}
            </span>
            <span className="text-gray-300">•</span>
            <span className={hasUyap ? 'text-green-600' : 'text-red-500'}>
              UYAP {hasUyap ? '✓' : '✗'}
            </span>
            <span className="text-gray-300">•</span>
            <span className={hasExecutionOfficeBank ? 'text-green-600' : 'text-orange-500'}>
              Banka {hasExecutionOfficeBank ? '✓' : '✗'}
            </span>
            <span className="text-gray-300">•</span>
            <span className={remainingStyle.text}>{remainingStyle.label}</span>
          </div>
          <span className="text-gray-400">{caseData.fileNumber}</span>
        </div>
      </div>

      {/* ANA İÇERİK */}
      <div className="flex-1 flex flex-col bg-[#F1F3F6]">
        
        {/* DOSYA TARAFLARI - Yatay 3 Sütun */}
        <div className="mx-3 mt-3 bg-[#EDF8F1] border border-[#D7EFE2] rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)] px-3 py-2 flex-shrink-0">
          <div className="flex items-center justify-between mb-1.5">
            <h4 className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">Dosya Tarafları</h4>
            <Link href={`/cases/${caseData.id}/edit?tab=parties`} className="text-[10px] text-blue-600 hover:underline">Düzenle</Link>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs">
            {/* Yetkili Avukatlar + Stj. Avukatlar + Personel */}
            <div className="bg-white border border-[#E5E7EB] rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)] overflow-hidden">
              <div className="px-2 py-1 bg-blue-50 border-b border-blue-100 flex items-center justify-between">
                <span className="font-semibold text-blue-800 text-[11px]">Dosya Ekibi</span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setTeamModalOpen(true)}
                    className="text-[9px] text-blue-600 hover:text-blue-700 hover:bg-blue-100 px-1.5 py-0.5 rounded flex items-center gap-0.5"
                    title="Ekip Üyesi Ekle"
                  >
                    <Users className="h-3 w-3" />
                    + Ekle
                  </button>
                  <span className="text-[9px] text-blue-600">{(caseData.lawyers?.length || 0) + (caseData.staff?.length || 0)}</span>
                </div>
              </div>
              <div className="divide-y max-h-48 overflow-y-auto">
                {/* M2-G3b: Dosya Sorumlusu = gerçek kişi seçici (aday GET + mevcut GET + PATCH). A3 statik satırının yerine. */}
                <ResponsiblePersonPicker caseId={caseData.id} onChanged={refreshResponsibilityPanels} />
                {/* Yetkili Avukatlar Başlık */}
                {(caseData.lawyers?.filter(le => le.lawyer.lawyerRank !== 'INTERN' && !le.lawyer.barNumber?.startsWith('STJ'))?.length || 0) > 0 && (
                  <div className="px-2 py-1 bg-blue-50/50">
                    <span className="text-[9px] font-semibold text-blue-600 uppercase">Yetkili Avukatlar</span>
                  </div>
                )}
                {/* Avukatlar */}
                {caseData.lawyers?.filter(le => le.lawyer.lawyerRank !== 'INTERN' && !le.lawyer.barNumber?.startsWith('STJ')).map((le) => {
                  const lawyerRank = le.lawyer.lawyerRank || 'LAWYER';
                  const rankLabel = lawyerRank === 'PARTNER' ? 'Ortak' : 
                                   lawyerRank === 'MANAGER' ? 'Yönetici' : 
                                   lawyerRank === 'AUTHORIZED' ? 'Yetkili' : 'Avukat';
                  const rankColor = lawyerRank === 'PARTNER' ? 'bg-purple-100 text-purple-700' : 
                                   lawyerRank === 'MANAGER' ? 'bg-blue-100 text-blue-700' : 
                                   lawyerRank === 'AUTHORIZED' ? 'bg-green-100 text-green-700' : 
                                   'bg-gray-100 text-gray-700';
                  return (
                  <div 
                    key={le.id} 
                    className="px-2 py-1.5 hover:bg-blue-50 cursor-pointer transition-colors group"
                    onClick={() => handleLawyerClick(le)}
                  >
                    <div className="flex items-center justify-between">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-[11px] truncate group-hover:text-blue-700">Av. {le.lawyer.name} {le.lawyer.surname}{le.lawyer.isActive === false && <span className="ml-1 px-1 rounded bg-gray-200 text-gray-600 text-[9px] font-normal align-middle">Pasif</span>}</p>
                      </div>
                      <div className="flex items-center gap-1">
                        <span className={`text-[8px] ${rankColor} px-1 py-0.5 rounded font-medium`}>{rankLabel}</span>
                        {le.canSign && <span className="text-[8px] bg-blue-100 text-blue-700 px-1 py-0.5 rounded font-medium">İmza</span>}
                        <ChevronRight className="h-3 w-3 text-gray-400 opacity-0 group-hover:opacity-100" />
                      </div>
                    </div>
                  </div>
                  );
                })}
                
                {/* Stajyer Avukatlar Başlık */}
                {(caseData.lawyers?.filter(le => le.lawyer.lawyerRank === 'INTERN' || le.lawyer.barNumber?.startsWith('STJ'))?.length || 0) > 0 && (
                  <div className="px-2 py-1 bg-orange-50/50">
                    <span className="text-[9px] font-semibold text-orange-600 uppercase">Stajyer Avukatlar</span>
                  </div>
                )}
                {/* Stajyer Avukatlar */}
                {caseData.lawyers?.filter(le => le.lawyer.lawyerRank === 'INTERN' || le.lawyer.barNumber?.startsWith('STJ')).map((le) => (
                  <div 
                    key={le.id} 
                    className="px-2 py-1.5 hover:bg-orange-50 cursor-pointer transition-colors group"
                    onClick={() => handleLawyerClick(le)}
                  >
                    <div className="flex items-center justify-between">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-[11px] truncate group-hover:text-orange-700">Stj. Av. {le.lawyer.name} {le.lawyer.surname}{le.lawyer.isActive === false && <span className="ml-1 px-1 rounded bg-gray-200 text-gray-600 text-[9px] font-normal align-middle">Pasif</span>}</p>
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="text-[8px] bg-orange-100 text-orange-700 px-1 py-0.5 rounded font-medium">Stajyer</span>
                        <ChevronRight className="h-3 w-3 text-gray-400 opacity-0 group-hover:opacity-100" />
                      </div>
                    </div>
                  </div>
                ))}
                
                {/* Yetkili Personel Başlık */}
                {(caseData.staff?.length || 0) > 0 && (
                  <div className="px-2 py-1 bg-purple-50/50">
                    <span className="text-[9px] font-semibold text-purple-600 uppercase">Yetkili Personel</span>
                  </div>
                )}
                {/* Adli Personel */}
                {caseData.staff?.map((se) => (
                  <div 
                    key={se.id} 
                    className="px-2 py-1.5 hover:bg-purple-50 cursor-pointer transition-colors group"
                    onClick={() => handleStaffClick(se)}
                  >
                    <div className="flex items-center justify-between">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-[11px] truncate group-hover:text-purple-700">{se.staffMember.firstName} {se.staffMember.lastName}{se.staffMember.isActive === false && <span className="ml-1 px-1 rounded bg-gray-200 text-gray-600 text-[9px] font-normal align-middle">Pasif</span>}</p>
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="text-[8px] bg-purple-100 text-purple-700 px-1 py-0.5 rounded font-medium">{caseStaffRoleLabel(se.roleOnCase) || se.staffMember.staffType || 'Personel'}</span>
                        <ChevronRight className="h-3 w-3 text-gray-400 opacity-0 group-hover:opacity-100" />
                      </div>
                    </div>
                  </div>
                ))}
                {!caseData.lawyers?.length && !caseData.staff?.length && (
                  <p className="text-[10px] text-gray-400 text-center py-2">—</p>
                )}
              </div>
              {/* WP-1d-5-6: standalone "Hukuki Sorumlu Avukat Kaydını Değiştir" butonu KALDIRILDI.
                  Kanonik aksiyon artık ilgili avukatın drawer'ı içinde (LegalResponsibleDrawerAction);
                  drawer'dan reason zorunlu modal açılır. Ayrı full-width buton ana UX değildir. */}
            </div>

            {/* WP-1d-4a: Sorumluluk Geçmişi (read-only temporal panel; mevcut responsibility-at endpoint). */}
            <ResponsibilityAtPanel caseId={caseData.id} reloadToken={responsibilityReloadToken} asOfResetToken={responsibilityAsOfNowToken} />

            {/* WP-1d-4c-2: Sorumluluk Değişim Geçmişi (read-only timeline; responsibility-history endpoint). */}
            <ResponsibilityHistoryPanel caseId={caseData.id} reloadToken={responsibilityReloadToken} />

            {/* Müvekkiller */}
            <div className="bg-white border border-[#E5E7EB] rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)] overflow-hidden">
              <div className="px-2 py-1 bg-green-50 border-b border-green-100 flex items-center justify-between">
                <span className="font-semibold text-green-800 text-[11px]">Müvekkiller</span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => handleCreateExpenseRequest()}
                    className="text-[9px] text-amber-600 hover:text-amber-700 hover:bg-amber-50 px-1.5 py-0.5 rounded flex items-center gap-0.5"
                    title="Masraf Talebi Oluştur"
                  >
                    <Receipt className="h-3 w-3" />
                    Masraf
                  </button>
                  <span className="text-[9px] text-green-600">{caseData.caseClients?.length || (caseData.client ? 1 : 0)}</span>
                </div>
              </div>
              <div className="divide-y max-h-32 overflow-y-auto">
                {caseData.caseClients?.length ? caseData.caseClients.map((cc) => {
                  const client = cc.client;
                  // type PERSON veya INDIVIDUAL olabilir, COMPANY ve PUBLIC dışındaki her şey şahıs
                  const isIndividual = client.type !== 'COMPANY' && client.type !== 'PUBLIC';
                  const identityNo = isIndividual ? client.tckn : client.vkn;
                  const hasContact = client.phone || client.email;
                  const hasAddress = client.address || client.city;
                  return (
                    <div 
                      key={cc.id} 
                      className="px-2 py-1.5 hover:bg-green-50 cursor-pointer transition-colors group"
                      onClick={() => {
                        setSelectedClient({ ...client, role: cc.role });
                        setClientDrawerOpen(true);
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <div className="min-w-0 flex-1">
                          <p className="font-medium text-[11px] truncate group-hover:text-green-700">
                            {client.displayName || client.name}
                            {client.isActive === false && <span className="ml-1 px-1 rounded bg-gray-200 text-gray-600 text-[9px] font-normal align-middle">Pasif</span>}
                          </p>
                          <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                            {identityNo && (
                              <span className="text-[9px] text-gray-500">
                                {isIndividual ? 'TC' : 'VKN'}: {identityNo}
                              </span>
                            )}
                            {client.phone && (
                              <span className="text-[9px] text-gray-400">📞 {client.phone.slice(0, 7)}...</span>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-1">
                          {!identityNo && <span className="text-[8px] bg-amber-100 text-amber-700 px-1 py-0.5 rounded">Kimlik Eksik</span>}
                          {!hasContact && <span className="text-[8px] bg-orange-100 text-orange-700 px-1 py-0.5 rounded">İletişim Eksik</span>}
                          <ChevronRight className="h-3 w-3 text-gray-400 opacity-0 group-hover:opacity-100" />
                        </div>
                      </div>
                    </div>
                  );
                }) : caseData.client ? (
                  <div 
                    className="px-2 py-1.5 hover:bg-green-50 cursor-pointer transition-colors group"
                    onClick={() => {
                      setSelectedClient(caseData.client!);
                      setClientDrawerOpen(true);
                    }}
                  >
                    <div className="flex items-center justify-between">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-[11px] truncate group-hover:text-green-700">
                          {caseData.client.displayName || caseData.client.name}
                          {caseData.client.isActive === false && <span className="ml-1 px-1 rounded bg-gray-200 text-gray-600 text-[9px] font-normal align-middle">Pasif</span>}
                        </p>
                      </div>
                      <ChevronRight className="h-3 w-3 text-gray-400 opacity-0 group-hover:opacity-100" />
                    </div>
                  </div>
                ) : <p className="text-[10px] text-gray-400 text-center py-2">—</p>}
              </div>
            </div>

            {/* Borçlular - Yeni Tasarım (FAZ 1) */}
            <div className="bg-red-50/50 border border-red-200 rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)] overflow-hidden">
              <div className="px-2 py-1.5 bg-red-100 border-b border-red-200">
                <div className="flex items-center justify-between mb-1">
                  <span className="font-semibold text-red-800 text-[11px]">Borçlular</span>
                  {debtorsSummary && debtorsSummary.danger > 0 && (
                    <span className="text-[9px] bg-red-600 text-white px-1.5 py-0.5 rounded-full font-bold">
                      {debtorsSummary.danger} Riskli
                    </span>
                  )}
                </div>
                {debtorsSummary && (
                  <DebtorsSummaryBar summary={debtorsSummary} isLoading={loadingDebtors} />
                )}
              </div>
              <div className="p-2 space-y-2 max-h-48 overflow-y-auto">
                {loadingDebtors ? (
                  <div className="flex items-center justify-center py-4">
                    <Loader2 className="h-5 w-5 animate-spin text-red-400" />
                  </div>
                ) : caseDebtors.length > 0 ? (
                  caseDebtors.map((debtor) => (
                    <DebtorRow
                      key={debtor.caseDebtorId}
                      debtor={debtor}
                      onClick={() => handleDebtorClick(debtor)}
                    />
                  ))
                ) : caseDebtorLinks.length ? (
                  // Fallback to old data if new API not available
                  caseDebtorLinks.map((de) => (
                    <div 
                      key={de.id} 
                      className="px-2 py-1.5 hover:bg-red-100 cursor-pointer transition-colors group border-l-2 border-red-400 rounded"
                      onClick={() => {
                        setSelectedDebtor({
                          caseDebtorId: de.id,
                          debtorId: de.debtor.id,
                          name: de.debtor.name,
                          displayName: de.debtor.displayName,
                          tckn: de.debtor.tckn,
                          vkn: (de.debtor as any).vkn,
                          type: (de.debtor as any).type,
                          phone: (de.debtor as any).phone,
                          email: (de.debtor as any).email,
                          address: (de.debtor as any).address,
                          city: (de.debtor as any).city,
                          district: (de.debtor as any).district,
                          role: de.role,
                        });
                        setDebtorDrawerOpen(true);
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <div className="min-w-0 flex-1">
                          <p className="font-medium text-[11px] text-gray-900 group-hover:text-red-700">
                            {de.debtor.displayName || de.debtor.name}
                            {(de as any).lifecycleStatus === "PASSIVE" && (
                              <span className="ml-1 px-1 rounded bg-gray-200 text-gray-600 text-[9px] font-normal align-middle">Pasif</span>
                            )}
                          </p>
                          <div className="flex items-center gap-2 mt-0.5">
                            {de.debtor.tckn && <span className="text-[9px] text-gray-500">TCKN: {de.debtor.tckn}</span>}
                            <span className="text-[8px] bg-red-100 text-red-700 px-1 py-0.5 rounded font-medium">{de.role === 'ASIL_BORCLU' ? 'Asıl' : de.role}</span>
                          </div>
                        </div>
                        <ChevronRight className="h-3 w-3 text-gray-400 opacity-0 group-hover:opacity-100" />
                      </div>
                    </div>
                  ))
                ) : debtorsLoadError ? (
                  // WSMR-A4x: iki kaynak da (yeni API + fallback) bossa,
                  // okuma HATASI notr "—" ile AYNI UI DEGILDIR.
                  <div className="text-center py-2" role="alert">
                    <p className="text-[9px] text-red-600 font-medium">{debtorsLoadError}</p>
                    <button type="button" onClick={fetchCaseDebtors} className="text-[9px] text-primary underline hover:no-underline">
                      Tekrar dene
                    </button>
                  </div>
                ) : (
                  <p className="text-[10px] text-gray-400 text-center py-2">—</p>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Döviz talep biçimi ve kur bilgisi (yalnız dövizli dosyada) */}
        <div id={CASE_SECTIONS.DOVIZ} className="px-3 pt-3 empty:hidden">
          <FxClaimCard key={caseData.id} caseId={caseData.id} currency={caseData.currency} record={caseData} principal={recordedPrincipal(caseData)} onSaved={fetchCase} />
        </div>

        {/* Müvekkil Bilgi Formu Linki (Faz 4.7 PR-B) — link üret/listele/iptal */}
        <div className="px-3 pt-3">
          <IntakeLinksCard
            caseId={caseData.id}
            client={caseData.client}
            caseClients={caseData.caseClients}
          />
        </div>

        {caseData.id === params.id && <div className="px-3 pt-3">
          <ClientApprovalLedgerCard
            key={caseData.id}
            caseId={caseData.id}
            clients={(caseData.caseClients || []).map(link => ({ id: link.client.id, name: link.client.displayName || link.client.name }))}
          />
        </div>}

        {/* Müvekkil İstihbaratı (Client Intake 4.7d-1) — promote edilen ClientIntelStatement +
            lifecycle mutasyonları (4.7d-2). CLIENT-INTEL-4.7D-2B: create hedefi yalnız dosyada
            TEK borçlu varsa çözülür (createDebtorId) — birden fazla borçluda hangisi belirsiz
            olduğundan create butonu bilinçli olarak GİZLİ kalır (yanlış borçluya kayıt açma riski). */}
        <div className="px-3 pt-3">
          <IntelStatementSection
            caseId={caseData.id}
            createCaseId={caseData.id}
            createDebtorId={caseDebtorLinks.length === 1 ? caseDebtorLinks[0].debtor.id : undefined}
          />
        </div>

        {/* ALT İÇERİK - 2 Panel */}
        <div className="flex flex-col xl:flex-row gap-3 p-3 min-h-[900px]">
          {/* SOL - Finans + Notlar */}
          <div className="w-full min-w-0 xl:w-auto xl:flex-1 flex flex-col overflow-hidden gap-3">
            <UnownedExpenseSection caseId={caseData.id} />
            <ManualJournalSection caseId={caseData.id} />
            {/* Finans Paneli - 2 Sütun */}
            <div className="bg-white border border-[#E5E7EB] rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)] p-3">
              <div className="flex flex-col sm:flex-row gap-4">
                {/* Sol Sütun - Alacak Kalemleri */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between mb-2">
                    <h4 id={CASE_SECTIONS.TUTARLAR} className="text-[11px] font-semibold text-gray-700">Alacak Kalemleri</h4>
                    <button 
                      className="text-[9px] text-blue-600 hover:text-blue-800 hover:underline"
                      onClick={() => { setEditingDue(null); setDueModalOpen(true); }}
                    >
                      + Düzenle
                    </button>
                    {isNafakaCase(caseData) && (
                      <button type="button" className="text-[9px] text-blue-600 hover:text-blue-800 hover:underline" onClick={() => setNafakaMonthsOpen(true)}>
                        + Nafaka ayları
                      </button>
                    )}
                  </div>
                  <div className="bg-[#FAFAFB] border border-[#E5E7EB] rounded-lg p-2 min-h-[80px] max-h-[150px] overflow-y-auto">
                    {loadingFinance ? (
                      <p className="text-[9px] text-gray-400 text-center py-2">Yükleniyor...</p>
                    ) : financeLoadError && dues.length === 0 ? (
                      // WSMR-A4w: okuma HATASI yalniz "Asıl Alacak" ile
                      // AYNI gorunemez — diger kalemler kaybolmus OLABILIR.
                      <div className="text-center py-2" role="alert">
                        <p className="text-[9px] text-red-600 font-medium">{financeLoadError}</p>
                        <button type="button" onClick={fetchFinanceData} className="text-[9px] text-primary underline hover:no-underline">
                          Tekrar dene
                        </button>
                      </div>
                    ) : dues.length > 0 ? (
                      <div className="space-y-1">
                        {dues.map((due: any) => {
                          // Type'ı Türkçe'ye çevir
                          const typeLabels: Record<string, string> = {
                            PRINCIPAL: 'Asıl Alacak',
                            INTEREST: 'Faiz',
                            EXPENSE: 'Masraf',
                            VEKALET_UCRETI: 'Vekalet Ücreti',
                            HARC: 'Harç',
                            TAZMINAT: 'Tazminat',
                            CEZAI_SART: 'Cezai Şart',
                            NAFAKA: 'Nafaka',
                            KIRA: 'Kira Alacağı',
                            AIDAT: 'Aidat',
                            KOMISYON: 'Komisyon',
                            PRIM: 'Prim/İkramiye',
                            OTHER: 'Diğer',
                            YARGILAMA_GIDERI: 'Yargılama Gideri',
                          };
                          const displayName = due.description || typeLabels[due.type] || due.type;
                          const interestLabel = getInterestReadDisplayLabel(due);
                          
                          return (
                          <div 
                            key={due.id} 
                            className="flex justify-between text-[10px] group hover:bg-blue-50 rounded px-1 -mx-1 py-0.5 cursor-pointer"
                            onClick={(e) => { e.preventDefault(); e.stopPropagation(); setEditingDue(due); setDueModalOpen(true); }}
                          >
                            <div className="flex flex-col min-w-0 flex-1">
                              <span className="text-gray-600 truncate" title={displayName}>
                                {displayName}
                              </span>
                              {due.dueDate && (
                                <span className="text-[9px] text-gray-400">
                                  Vade: {new Date(due.dueDate).toLocaleDateString('tr-TR')}
                                </span>
                              )}
                              {/* Faiz türü bilgisi - sadece PRINCIPAL için göster */}
                              {due.type === 'PRINCIPAL' && interestLabel && (
                                <span className="text-[9px] text-purple-500 italic">
                                  Faiz: {interestLabel}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1">
                              <span className="font-medium text-right min-w-[90px]">{Number(due.amount || 0).toLocaleString('tr-TR')}{recordCurrencySuffix(due.currency)}</span>
                              <button 
                                className="opacity-0 group-hover:opacity-100 text-gray-400 hover:text-red-600 transition-opacity"
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  e.preventDefault();
                                  if (confirm('Bu alacak kalemini silmek istediğinize emin misiniz?')) {
                                    try {
                                      // Bağlı kalemi olmayan kalemin silinmesi onaya gider: kayıt yerinde kalır, ileti gösterilir.
                                      const pending = dueApprovalNotice(await api.deleteDue(caseData.id, due.id));
                                      if (pending) alert(pending);
                                      refreshCollectionDependentViews();
                                    } catch (err) {
                                      console.error('Silme hatası:', err);
                                      // Sunucunun engel reddi (bağlı etkin alacak kalemi / yetki) açıklayıcıdır ve kanonik kalem ekranına yönlendirir.
                                      alert(dueBlockNotice(err) ?? 'Silme işlemi başarısız oldu');
                                    }
                                  }
                                }}
                                title="Sil"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                          );
                        })}
                        {/* Farklı para birimleri tek toplamda birleştirilmez (REC-ALLOC-008); karma dosyada toplam yerine nedeni yazılır */}
                        <div
                          className="flex justify-between pt-1 mt-1 border-t border-dashed text-[10px] font-semibold text-blue-700"
                          title={duesSharedCurrency ? undefined : "Kalemler birden fazla para biriminde; tutarlar çevrilmez ve tek toplamda birleştirilmez."}
                        >
                          <span>
                            Toplam
                            {!duesSharedCurrency && <span className="text-[9px] font-normal text-gray-500"> (farklı para birimleri)</span>}
                          </span>
                          <div className="flex items-center gap-1">
                            {duesSharedCurrency ? (
                              <span className="text-right min-w-[90px]">{dues.reduce((sum: number, d: any) => sum + Number(d.amount || 0), 0).toLocaleString('tr-TR')}{recordCurrencySuffix(duesSharedCurrency)}</span>
                            ) : (
                              <span data-testid="dues-total-unavailable" className="text-right min-w-[90px] font-medium text-gray-500">gösterilemez</span>
                            )}
                            <span className="w-3"></span>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <div className="flex justify-between text-[10px]">
                          <span className="text-gray-600">Asıl Alacak</span>
                          <span className="font-medium">{Number(caseData.principalAmount || 0).toLocaleString('tr-TR')}{recordCurrencySuffix(caseData.currency)}</span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Sağ Sütun - Ödemeler/Tahsilatlar */}
                <div id={CASE_SECTIONS.ODEMELER} className="flex-1 min-w-0">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-[11px] font-semibold text-gray-700">Ödemeler</h4>
                    {!recoveryDenied && (
                    <button 
                      className="text-[9px] text-green-600 hover:text-green-800 hover:underline"
                      onClick={() => { setEditingCollection(null); setCollectionModalOpen(true); }}
                    >
                      + Yeni Ödeme
                    </button>
                    )}
                  </div>
                  <div className="bg-[#FAFAFB] border border-[#E5E7EB] rounded-lg p-2 min-h-[80px] max-h-[150px] overflow-y-auto">
                    {loadingFinance ? (
                      <p className="text-[9px] text-gray-400 text-center py-2">Yükleniyor...</p>
                    ) : recoveryDenied ? (
                      <p data-testid="case-payments-denied" className="text-[9px] text-gray-600 text-center py-2">{RECOVERY_HIDDEN_REASON}</p>
                    ) : financeLoadError && collections.length === 0 ? (
                      // WSMR-A4w: okuma HATASI "Henüz ödeme yok" ile AYNI UI DEGILDIR.
                      <div className="text-center py-2" role="alert">
                        <p className="text-[9px] text-red-600 font-medium">{financeLoadError}</p>
                        <button type="button" onClick={fetchFinanceData} className="text-[9px] text-primary underline hover:no-underline">
                          Tekrar dene
                        </button>
                      </div>
                    ) : collections.length > 0 ? (
                      <div className="space-y-1">
                        {[...collections]
                          .sort((a: any, b: any) => new Date(a.date || 0).getTime() - new Date(b.date || 0).getTime())
                          .map((col: any) => {
                          const typeLabels: Record<string, string> = {
                            TAHSILAT: 'Tahsilat',
                            FERAGAT: 'Feragat',
                            MAHSUP: 'Mahsup',
                            SULH: 'Sulh',
                            IADE: 'İade',
                            CASH: 'Nakit',
                            BANK_TRANSFER: 'Havale',
                            CHECK: 'Çek',
                          };
                          const colDate = col.date ? new Date(col.date).toLocaleDateString('tr-TR') : '';
                          const status = getCollectionStatus(col);
                          const cancelled = isCancelledCollection(col);
                          const draft = isDraftCollection(col);
                          const posted = isPostedCollection(col);
                          // K3-L: mahsubu bekletilen tahsilat kaydedildi ama borçtan düşülmedi → "tahsil edildi" gibi gösterilmez
                          const allocationHeld = !cancelled && isAllocationHeldCollection(col);
                          const statusLabel = cancelled
                            ? 'İptal edildi'
                            : posted
                              ? 'Dağıtım kesinleşti'
                              : allocationHeld
                                ? isPaymentRatePendingCollection(col)
                                  ? 'Ödeme günü kuru bekliyor (borçtan düşülmedi)'
                                  : 'Mahsubu bekliyor (borçtan düşülmedi)'
                                : status === 'CONFIRMED'
                                ? 'Onaylandı'
                                : status === 'PENDING'
                                  ? 'Hazırlık'
                                  : status;
                          const cancelledDate = col.cancelledAt ? new Date(col.cancelledAt).toLocaleString('tr-TR') : '';
                          return (
                          <div 
                            key={col.id} 
                            className={`flex justify-between items-center text-[10px] group hover:bg-green-50 rounded px-1 -mx-1 py-0.5 ${cancelled ? "opacity-70 bg-red-50/60" : ""}`}
                          >
                            <div 
                              className="flex flex-col min-w-0 flex-1 cursor-pointer"
                              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setEditingCollection(col); setCollectionModalOpen(true); }}
                            >
                              <span className="text-gray-600 truncate">
                                {typeLabels[col.type] || col.type}
                              </span>
                              <span className="text-[9px] text-gray-400">{colDate}</span>
                              <span
                                data-testid={allocationHeld ? "collection-row-allocation-held" : undefined}
                                className={`text-[9px] ${cancelled ? "text-red-500" : posted ? "text-amber-600" : allocationHeld ? "text-amber-700 font-medium" : "text-gray-400"}`}
                              >
                                {statusLabel}
                              </span>
                              {cancelled && (cancelledDate || col.cancelReason) && (
                                <span className="text-[9px] text-red-500 truncate">
                                  {cancelledDate ? `İptal: ${cancelledDate}` : "İptal edildi"}
                                  {col.cancelReason ? ` - ${col.cancelReason}` : ""}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1">
                              <span className={`font-medium flex-shrink-0 ${allocationHeld ? "text-amber-700" : "text-green-700"}`}>
                                {allocationHeld ? "" : "+"}{Number(col.amount || 0).toLocaleString('tr-TR')}{recordCurrencySuffix(col.currency)}
                              </span>
                              {draft ? (
                                <button
                                  type="button"
                                  disabled
                                  className="opacity-0 group-hover:opacity-100 p-0.5 text-gray-400 cursor-not-allowed rounded transition-opacity"
                                  title="Taslak tahsilat silme bu sürümde devre dışı; ayrı void/discard akışı gerekiyor."
                                >
                                  <Info className="h-3 w-3" />
                                </button>
                              ) : !cancelled ? (
                                <button
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void handleCancelCollection(col);
                                  }}
                                  className="opacity-0 group-hover:opacity-100 p-0.5 text-amber-500 hover:text-amber-700 hover:bg-amber-50 rounded transition-opacity"
                                  title={posted ? "Tahsilatı İptal Et / Reversal" : "Tahsilatı İptal Et"}
                                >
                                  <XCircle className="h-3 w-3" />
                                </button>
                              ) : null}
                            </div>
                          </div>
                        );
                        })}
                      </div>
                    ) : (
                      <p className="text-[9px] text-gray-400 text-center py-2">Henüz ödeme yok</p>
                    )}
                  </div>
                  {/* Soru 25-A: teminat ödeme değildir; ayrı listelenir */}
                  {!recoveryDenied && <SecurityDepositPanel caseId={caseData.id} currency={caseData.currency} payments={collections} />}
                </div>
              </div>
            </div>

            {/* PR-5a: Alacak Kalemleri (Kanonik) — salt görüntüleme · collapsible + lazy (kapalı gelir) */}
            <div id={CASE_SECTIONS.KALEMLER} className="bg-white border border-[#E5E7EB] rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)] p-3">
              <button
                type="button"
                onClick={() => setShowCanonicalClaims((v) => !v)}
                className="w-full flex items-center justify-between gap-2"
              >
                <div className="text-left">
                  <h4 className="text-[11px] font-semibold text-gray-700">Alacak Kalemleri (Kanonik)</h4>
                  <p className="text-[9px] text-gray-400">Tahsilat ve TBK m.100 dağıtımında kullanılan kesin alacak kalemleri. Faiz, gün ve kaynak bilgileri buradan düzenlenir; tutar ve kalem türü buradan değiştirilemez.</p>
                </div>
                <span className="text-[10px] text-blue-600 whitespace-nowrap">{showCanonicalClaims ? "▲ Gizle" : "▼ Göster"}</span>
              </button>
              {showCanonicalClaims && (
                <div className="mt-2">
                  <ClaimItemPanel
                    caseId={caseData.id}
                    fxClaimForm={caseData.fxClaimForm}
                    readOnly
                    metadataEdit
                    onMetadataEditSuccess={refreshClaimItemMetadataDependentViews}
                  />
                </div>
              )}
            </div>

            {/* CASEDETAILTABS-MIGRATION-C1: #123 Haciz Gönderim Geçmişi — collapsible + lazy (kapalı gelir; salt görüntü) */}
            <HacizHistoryCard caseId={caseData.id} />
            <ThirdPartyCard caseId={caseData.id} debtors={caseDebtorLinks} />
            <SeizureLetterCard key={`haciz-${caseData.id}`} caseId={caseData.id} debtors={caseDebtorLinks} />

            {/* CASEDETAILTABS-MIGRATION-C2b-manuel: Tebligat — manuel write açık (oluştur/gönder/PTT/MERNİS); UETS/KEP elektronik UI'ya bağlı DEĞİL (guardrail) */}
            <TebligatCard caseId={caseData.id} readOnly={false} refreshKey={tebligatRefreshKey} />

            {/* CASEDETAILTABS-MIGRATION-C3a: #116 Haciz Öncesi Risk — salt-okuma collapsible + lazy (UYAP gönderimi YOK) */}
            <CaseLimitationWarnings caseId={caseData.id} />
            <div id={CASE_SECTIONS.BELGE}><CaseBasisDocumentCard caseId={caseData.id} /></div>
            <CasePledgeCard caseId={caseData.id} />
            <CaseOutputDisputeCard caseId={caseData.id} />
            <PendingTextPreview key={caseData.id} caseId={caseData.id} />
            <PreHacizRiskCard caseId={caseData.id} />

            {/* Operasyon Masası - Accordion Paneller */}
            <div className="flex-1 overflow-hidden flex flex-col bg-white border border-[#E5E7EB] rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
              {addressTasksLoadError && (
                // WSMR-A4y: adres gorev/not okumasi basarisiz olursa
                // Operasyon Masasi'nin ilgili bolumleri SESSIZCE bos
                // gorunmez — bu bant gorevler/talepler/notlar arasinda
                // KISMEN veri eksik olabilecegini acikca bildirir.
                <div role="alert" className="m-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex items-center justify-between gap-3">
                  <span>{addressTasksLoadError}</span>
                  <button type="button" onClick={fetchAddressTasksAndNotes} className="shrink-0 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200">
                    Tekrar dene
                  </button>
                </div>
              )}
              {dispositionsLoadError && (
                // WSMR-A4-AB-1: dagitim/mutabakat okumasi basarisiz olursa
                // "Bu dosyada henüz dağıtım/mutabakat kaydı yok." (gercekten-bos
                // mesaji) ile AYNI ekrana dusmez — muhasebeKayitlari KISMEN
                // eksik olabilecegini acikca bildirir. Retry YALNIZ bu kaynagi
                // tekrar dener (dues/collections'i yeniden CEKMEZ).
                <div role="alert" className="m-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex items-center justify-between gap-3">
                  <span>{dispositionsLoadError} Toplam/dağıtım görünümü eksik olabilir.</span>
                  <button
                    type="button"
                    onClick={retryDispositions}
                    disabled={dispositionsRetrying}
                    className="shrink-0 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {dispositionsRetrying ? "Deneniyor…" : "Tekrar dene"}
                  </button>
                </div>
              )}
              {expenseThreeViewLoadError && (
                // WSMR-A4-AB-2: masraf ucclu-goruntu okumasi basarisiz olursa
                // tasks/muvekkilTalepleri/financeItems panelleri SESSIZCE eksik
                // KALMAZ — bu kaynak baska (addressTasks/addressNotes/
                // collections) kaynaklarla PAYLASILDIGI icin panel tamamen bos
                // gorunmeyebilir, ama masraf kalemleri kaybolur. Retry YALNIZ
                // bu kaynagi tekrar dener (diger okumalar/mutation'lar TETIKLENMEZ).
                <div role="alert" className="m-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex items-center justify-between gap-3">
                  <span>{expenseThreeViewLoadError} Görev/talep/finans listelerinde masraf kalemleri eksik olabilir.</span>
                  <button
                    type="button"
                    onClick={retryExpenseThreeView}
                    disabled={expenseThreeViewRetrying}
                    className="shrink-0 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {expenseThreeViewRetrying ? "Deneniyor…" : "Tekrar dene"}
                  </button>
                </div>
              )}
              {caseTasksLoadError && (
                // F03-B2: dosya görevleri okunamadıysa "Bekleyen iş yok" gerçek boş sonuç gibi görünmez. Retry yalnız bu kaynağı okur.
                <div role="alert" className="m-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex items-center justify-between gap-3">
                  <span>{caseTasksLoadError} Yapılacaklar listesinde dosya görevleri eksik olabilir.</span>
                  <button type="button" onClick={fetchCaseTasks} className="shrink-0 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200">
                    Tekrar dene
                  </button>
                </div>
              )}
              {caseTasksIncomplete === "invalid" && (
                <div role="status" className="m-2 flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  <span>Dosya görevleri doğrulanamadı. Yapılacaklar listesi eksik olabilir.</span>
                  <button type="button" onClick={fetchCaseTasks} className="shrink-0 rounded bg-amber-100 px-2 py-1 hover:bg-amber-200">
                    Dosya görevlerini yeniden yükle
                  </button>
                </div>
              )}
              {caseTasksIncomplete === "truncated" && !caseTasksLoadError && (
                <div role="status" className="m-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  Bu dosyanın açık görevlerinin tamamı burada listelenmiyor; tam liste Görevler ekranındadır.
                </div>
              )}
              {taskActionNotice && (
                <div role="status" data-testid="case-task-review-notice" className="m-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 flex items-center justify-between gap-3">
                  <span>{taskActionNotice}</span>
                  <button type="button" onClick={() => setTaskActionNotice(null)} className="shrink-0 rounded bg-blue-100 px-2 py-1 text-blue-900 hover:bg-blue-200">
                    Kapat
                  </button>
                </div>
              )}
              {taskActionError && (
                // Görev eylemi (✓ / İptal) başarısız olursa ya da görev adres görevi değilse: eskiden yalnız console.error ile
                // YUTULUYORDU; kullanıcı düğmeye bastığında hiçbir şey olmamış görünüyordu.
                <div role="alert" className="m-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex items-center justify-between gap-3">
                  <span>{taskActionError}</span>
                  <button
                    type="button"
                    onClick={() => setTaskActionError(null)}
                    className="shrink-0 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200"
                  >
                    Kapat
                  </button>
                </div>
              )}
              <OperationDeck
                caseId={caseData.id}
                muhasebeKayitlari={operationAccountingRecords}
                // WSMR-A4-AB-1: okuma hatasi varken `muhasebeKayitlari` yine BOS
                // olur (dispositionsLoadError'da collectionDispositions YAZILMAZ)
                // — OperationDeck'in varsayilan "gercekten bos" mesaji ("Bu
                // dosyada henuz dagitim/mutabakat kaydi yok.") bu durumda YANLIS
                // bir KESIN yokluk iddiasi olur. Hata zaten yukaridaki bantta
                // GORUNUR; burada notr bir yer tutucuya dusulur.
                accountingEmptyMessage={dispositionsLoadError ? "—" : operationAccountingEmptyMessage}
                eligibleDispositionClients={eligibleDispositionClients}
                postingDispositionId={postingDispositionId}
                onRecommendDisposition={handleRecommendCollectionDisposition}
                onApproveDisposition={handleApproveCollectionDisposition}
                onPostDisposition={handlePostCollectionDisposition}
                onPrepareDistributionRecommendation={handlePrepareDistributionRecommendation}
                onFetchActiveFeeAgreement={handleFetchActiveFeeAgreement}
                onCreateFeeAgreement={handleCreateFeeAgreement}
                onUpdateFeeAgreement={handleUpdateFeeAgreement}
                onTerminateFeeAgreement={handleTerminateFeeAgreement}
                // Müvekkil Talepleri - AddressAuditLog + Expense Requests
                muvekkilTalepleri={[
                  // Adres talepleri
                  ...addressNotes
                    .filter((note: any) => note.action === 'CLIENT_NOTIFICATION_SENT' || note.action === 'ADDRESS_WORKFLOW_TRIGGERED')
                    .map((note: any) => ({
                      id: note.id,
                      type: 'EVRAK_TALEBI' as const,
                      content: note.content || 'Müvekkile adres bilgisi talebi gönderildi',
                      status: 'BEKLIYOR' as const,
                      createdAt: note.createdAt,
                      createdBy: note.createdBy,
                    })),
                  // Masraf talepleri (expense three-view'dan); iptal edilmiş talep bekleyen talep DEĞİLDİR, listelenmez
                  ...expenseThreeViewData.filter((item) => item.clientRequest.status !== 'IPTAL').map((item) => ({
                    id: item.clientRequest.id,
                    type: 'MASRAF_TALEBI' as const,
                    content: item.clientRequest.content,
                    amount: item.clientRequest.amount,
                    status: item.clientRequest.status === 'TAMAMLANDI' ? 'TAMAMLANDI' as const : 'BEKLIYOR' as const,
                    createdAt: item.clientRequest.createdAt,
                  })),
                ]}
                // İcra Notları - Diğer sistem notları
                icraNotlar={addressNotes
                  .filter((note: any) => note.action !== 'CLIENT_NOTIFICATION_SENT' && note.action !== 'ADDRESS_WORKFLOW_TRIGGERED')
                  .map((note: any) => ({
                    id: note.id,
                    content: note.content,
                    createdAt: note.createdAt,
                    createdBy: note.createdBy,
                  }))}
                tasks={[
                  // Adres görevleri (API'den)
                  ...addressTasks,
                  // F03-B2: dosyaya bağlı Task satırları (GET /tasks?caseId=); eylemleri `/tasks` uçlarına gider
                  ...caseTasks,
                  // Masraf görevleri (expense three-view'dan)
                  ...expenseThreeViewData
                    .filter((item) => item.task.status !== 'YAPILDI' && item.task.status !== 'IPTAL')
                    .map((item) => ({
                      id: item.task.id,
                      title: item.task.title,
                      description: item.task.description,
                      source: 'SISTEM' as const,
                      basis: 'MASRAF_TALEBI',
                      taskType: 'EXPENSE_REQUEST',
                      status: item.task.status,
                      dueDate: item.task.dueDate,
                      // Gecikmiş talebin görevi URGENT gelir: üç kademeye indirilir, adı "Acil" yazılır (lib/case-task-deck).
                      // Diğer öncelik değerleri eskisi gibi aktarılır.
                      ...((item.task.priority === 'URGENT' ? deckPriorityOf(item.task.priority) : null) ?? { priority: item.task.priority }),
                      category: 'SURE_BAGLI' as const,
                    })),
                  // Örnek sistem önerisi - workflowStage'e göre
                  ...(caseData.workflowStage === 'ODEME_EMRI' ? [{
                    id: 'sys-1',
                    title: 'Tebligat sonucunu kontrol et',
                    description: 'Ödeme emri tebliğ edildi mi?',
                    source: 'SISTEM' as const,
                    basis: 'İİK m.60',
                    status: 'BEKLIYOR' as const,
                    category: 'SONRAKI_HAMLE' as const,
                    priority: 'HIGH' as const,
                  }] : []),
                ]}
                financeItems={[
                  // Tahsilatlar
                  ...collections.filter((c: any) => c.status !== 'CANCELLED').map((c: any) => ({
                    id: c.id,
                    type: 'TAHSILAT' as const,
                    amount: Number(c.amount || 0),
                    date: c.date || c.createdAt,
                    description: c.description || 'Tahsilat',
                    // K3-L: mahsubu bekletilen tahsilat toplamda AYRI gösterilir (borçtan düşülmedi)
                    allocationHeld: isAllocationHeldCollection(c),
                    // Tutar tahsilatın KENDİ para birimiyle yazılır; farklı para birimleri tek toplamda birleştirilmez
                    currency: c.currency,
                  })),
                  // Masraf talepleri (expense three-view'dan)
                  ...expenseThreeViewData.map((item) => ({
                    id: item.finance.id,
                    type: 'MASRAF_TALEP' as const,
                    amount: item.finance.totalAmount,
                    date: item.finance.date,
                    description: item.finance.description,
                    status: item.finance.status,
                    paidAmount: item.finance.paidAmount,
                    hasPaymentHistory: item.finance.hasPaymentHistory,
                    cancelBlock: item.finance.cancelBlock,
                    remainingAmount: item.finance.remainingAmount,
                    items: item.finance.items,
                    // F07 R03 PR-5: sunucunun okuma anında verdiği alanlar (eski yanıtta yoksa satır eski biçimde çizilir)
                    currency: item.finance.currency,
                    remaining: item.finance.remaining,
                    remainingNeedsReview: item.finance.remainingNeedsReview,
                    // FINAL R03 B02-EK-1: kesinleşmemiş dağıtıma ayrılan tutar ve takılan dağıtım uyarısı
                    reservedForDistribution: item.finance.reservedForDistribution,
                    distributionBlocked: item.finance.distributionBlocked,
                    dueDate: item.finance.dueDate,
                    pastDue: item.finance.pastDue,
                    hasSendEvidence: item.finance.hasSendEvidence,
                    lastEmailAttempt: item.finance.lastEmailAttempt,
                    auditInfoUnavailable: item.finance.auditInfoUnavailable,
                    reminderCount: item.finance.reminderCount,
                    lastReminderAt: item.finance.lastReminderAt,
                  })),
                ]}
                caseCurrency={caseData.currency}
                // Gerçek kaynağa BAĞLI iki alan: okuma durumu ayrı ayrı verilir. Okunmamış / okunamamış kaynak sıfır ya
                // da "kayıt yok" yazmaz; sekmedeki "Tekrar dene" yalnız ilgili okumayı yeniden yapar (yazma yok).
                collectionsSource={collectionsSourceStatus}
                expenseRequestsSource={expenseRequestsSourceStatus}
                onRetryCollections={fetchFinanceData}
                onRetryExpenseRequests={retryExpenseThreeView}
                canCancelExpenseRequests={!!user && user.role !== 'VIEWER'}
                // Aşağıdaki dört alan henüz bir veri kaynağına bağlı DEĞİL. Sabit 0 ya da boş liste verilmez:
                // bağlanmamış alan sıfır / "kayıt yok" değildir — bileşen "henüz bağlanmadı" yazar.
                // Hangi bakiyenin ve hangi masraf kapsamının gösterileceği seçilmedi (owner kararı 2026-10-01);
                // kaynak bağlandığında durum (LOADING / ERROR / READY) ve değer buradan verilir.
                financeCardsContext={{
                  caseId: caseData.id,
                  clients: (caseData.caseClients || []).filter(link => ['ALACAKLI', 'ORTAK_ALACAKLI'].includes(String(link.role).toUpperCase()))
                    .map(link => ({ id: link.id, name: link.client.displayName || link.client.name || 'Müvekkil' })),
                  currencies: [...new Set([caseData.currency, ...collectionDispositions.map(row => row.currency)].filter((value): value is string => typeof value === 'string' && value.length > 0))],
                  sourceStatus: dispositionsLoadError || !Array.isArray(caseData.caseClients) ? 'ERROR' : loadingFinance ? 'LOADING' : 'READY',
                }}
                actualExpenseSource="NOT_CONNECTED"
                clientBalanceSource="NOT_CONNECTED"
                uyapQueriesSource="NOT_CONNECTED"
                relatedCasesSource="NOT_CONNECTED"
                onOpenChat={() => setMessageModalOpen(true)}
                onAddNote={() => {
                  // Not ekleme modalı açılacak
                  console.log('Not ekle');
                }}
                // F03-B2 (owner kararı K2-a): gerçek görev oluşturma penceresi. VIEWER görev yazamaz (sunucu da reddeder) →
                // düğme hiç sunulmaz; API'nin reddedeceği bir eylem ekranda gösterilmez.
                caseTasksUnavailable={taskList?.scope !== taskScope || !!caseTasksLoadError}
                // Owner kararı 27.12.2026, soru 5: görev açma izni olmayana düğme yerine nedeni yazılır.
                caseTaskCreateDenied={caseTaskCreateDenied && user?.role !== 'VIEWER'}
                onAddTask={user && user.role !== 'VIEWER' && !caseTaskCreateDenied ? () => setTaskCreateScope(taskScope) : undefined}
                onTaskAction={async (taskId, action) => {
                  // F03-B2: dosyaya bağlı Task satırı kendi uçlarına gider (`/tasks`); adres görevi uçlarıyla karışmaz.
                  const task = caseTasks.find(row => row.id === taskId);
                  if (task) {
                    if (action === 'cancel') {
                      if (task.canCancel) setCancelTaskId(taskId);
                      return;
                    }
                    try {
                      const saved = await api.updateTask(taskId, { status: 'COMPLETED' });
                      if (caseTasksRequest.current.scope !== taskScope) return;
                      setTaskActionError(null);
                      // F03-C: sunucu görevi kontrole aldıysa (devam ediyor + kontrol bekliyor) "tamamlandı" denmez.
                      setTaskActionNotice(saved?.status === 'IN_PROGRESS' && saved?.reviewStatus === 'AWAITING' ? reviewSubmittedNotice(saved) : null);
                      fetchCaseTasks();
                    } catch (error) {
                      if (caseTasksRequest.current.scope !== taskScope) return;
                      setTaskActionNotice(null);
                      const reason = toActionErrorMessage(error, 'Görev tamamlanamadı.').trim();
                      setTaskActionError(`${/[.!?…]$/.test(reason) ? reason : `${reason}.`} Görev listede duruyor.`);
                    }
                    return;
                  }
                  // Görev tamamla veya iptal et. Bu uçlar YALNIZ adres görevleri içindir: masraf görevi (ExpenseRequest'ten
                  // türetilir) ve "Bir Sonraki Hamle" örneği (`sys-1`) adres görevi DEĞİLDİR — kimlikleri adres görevi
                  // ucunda 404 alırdı. İstek hiç gönderilmez; kullanıcıya nedeni yazılır.
                  if (!addressTasks.some((task) => task.id === taskId)) {
                    setTaskActionError(action === 'complete' ? 'Bu görev buradan tamamlanamaz.' : 'Bu görev buradan iptal edilemez.');
                    return;
                  }
                  try {
                    if (action === 'complete') {
                      await api.completeAddressTask(taskId, { resultType: 'POSITIVE' });
                    } else {
                      await api.cancelAddressTask(taskId, 'USER_CANCELLED');
                    }
                    setTaskActionError(null);
                    // Görevleri yenile
                    fetchAddressTasksAndNotes();
                  } catch (error) {
                    console.error('Görev işlemi başarısız:', error);
                    const reason = toActionErrorMessage(error, 'Görev işlemi tamamlanamadı.').trim();
                    setTaskActionError(`${/[.!?…]$/.test(reason) ? reason : `${reason}.`} Görev listede duruyor.`);
                  }
                }}
                onConfirmReceived={async (taskId) => {
                  // "Zaten aldık" - Adresler zaten alınmış, görevi kapat
                  try {
                    await api.confirmAddressTaskReceived(taskId, user?.id);
                    // Görevleri yenile
                    fetchAddressTasksAndNotes();
                    alert('Görev tamamlandı - adresler zaten alınmış olarak işaretlendi');
                  } catch (error) {
                    console.error('Görev tamamlama başarısız:', error);
                    alert('Görev tamamlanırken bir hata oluştu');
                  }
                }}
                onTriggerAddressWorkflow={caseTaskCreateDenied ? undefined : async () => {
                  // Adres iş akışını başlat
                  if (addressWorkflowLoading) return; // Çift tıklama koruması
                  
                  try {
                    setAddressWorkflowLoading(true);
                    // tenantId'yi user context'inden al
                    const tenantId = user?.tenantId;
                    if (!tenantId) {
                      alert('Kullanıcı bilgisi bulunamadı');
                      return;
                    }
                    const result = await api.triggerAddressWorkflow(caseData.id, tenantId);
                    console.log('Adres iş akışı başlatıldı:', result);
                    
                    // Duplicate kontrolü
                    if (result.skippedDuplicate) {
                      alert('Son 5 dakika içinde zaten e-posta gönderilmiş. Lütfen bekleyin.');
                      return;
                    }
                    
                    alert(`Adres iş akışı başlatıldı: ${result.tasksCreated} görev oluşturuldu`);
                    
                    // Görevleri ve notları yenile
                    fetchAddressTasksAndNotes();
                  } catch (error) {
                    console.error('Adres iş akışı başlatılamadı:', error);
                    alert(toActionErrorMessage(error, 'Adres iş akışı başlatılırken bir hata oluştu'));
                  } finally {
                    setAddressWorkflowLoading(false);
                  }
                }}
                addressWorkflowLoading={addressWorkflowLoading}
              />
            </div>
          </div>

          {/* SAĞ - Hesap Özeti */}
          <div className="w-full order-first xl:order-none xl:w-80 xl:flex-shrink-0 xl:sticky xl:top-4 space-y-3">
            <HesapOzetiPanel
              caseId={caseData.id}
              debtorCount={caseData.debtors?.length || 1}
              guardedPrimaryPilotEnabled={guardedPrimaryPilotEnabled}
              guardedPrimaryPilotAsOfDate={guardedPrimaryDisplayDate ?? balanceShadowDisplayDate}
              refreshKey={financialSummaryRefreshKey}
            />
            <BalanceShadowDiffPanel
              caseId={caseData.id}
              asOfDate={balanceShadowDisplayDate}
              enabled={showBalanceShadowDisplay}
              refreshKey={financialSummaryRefreshKey}
            />
          </div>
        </div>
      </div>

      {/* AVUKAT DETAY DRAWER */}
      <Drawer isOpen={lawyerDrawerOpen} onClose={() => setLawyerDrawerOpen(false)} title={selectedLawyer ? `Av. ${selectedLawyer.name} ${selectedLawyer.surname}` : 'Avukat Detayı'}>
        {selectedLawyer && (
          <div className="space-y-4">
            {/* Sekme Başlıkları */}
            <div className="flex border-b">
              <button
                onClick={() => setLawyerDrawerTab('permissions')}
                className={`flex-1 py-2 text-sm font-medium border-b-2 transition-colors ${
                  lawyerDrawerTab === 'permissions' 
                    ? 'border-blue-600 text-blue-600' 
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                <Shield className="h-4 w-4 inline mr-1" />
                Dosya Yetkileri
              </button>
              <button
                onClick={() => setLawyerDrawerTab('profile')}
                className={`flex-1 py-2 text-sm font-medium border-b-2 transition-colors ${
                  lawyerDrawerTab === 'profile' 
                    ? 'border-purple-600 text-purple-600' 
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                <User className="h-4 w-4 inline mr-1" />
                Avukat Profili
              </button>
            </div>

            {/* Kapsam Etiketi */}
            <div className={`text-xs px-2 py-1 rounded ${
              lawyerDrawerTab === 'permissions' 
                ? 'bg-blue-50 text-blue-700' 
                : 'bg-purple-50 text-purple-700'
            }`}>
              📌 Kapsam: {lawyerDrawerTab === 'permissions' ? 'Bu dosya' : 'Büro genel (tüm dosyalar)'}
            </div>

            {/* SEKME A: DOSYA YETKİLERİ */}
            {lawyerDrawerTab === 'permissions' && (
              <div className="space-y-4">
                {/* Büro Ayarlarındaki Rank - Bilgi Amaçlı */}
                {selectedLawyer.lawyerRank && (
                  <div className="p-2 bg-gray-50 border border-gray-200 rounded-lg">
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-gray-500">Büro Ayarlarındaki Yetki Durumu:</span>
                      <span className={`text-xs font-medium px-2 py-0.5 rounded ${
                        selectedLawyer.lawyerRank === 'PARTNER' ? 'bg-purple-100 text-purple-700' :
                        selectedLawyer.lawyerRank === 'MANAGER' ? 'bg-blue-100 text-blue-700' :
                        selectedLawyer.lawyerRank === 'AUTHORIZED' ? 'bg-green-100 text-green-700' :
                        selectedLawyer.lawyerRank === 'LAWYER' ? 'bg-gray-100 text-gray-700' :
                        'bg-orange-100 text-orange-700'
                      }`}>
                        {selectedLawyer.lawyerRank === 'PARTNER' ? 'Ortak Avukat' :
                         selectedLawyer.lawyerRank === 'MANAGER' ? 'Yönetici Avukat' :
                         selectedLawyer.lawyerRank === 'AUTHORIZED' ? 'Yetkili Avukat' :
                         selectedLawyer.lawyerRank === 'LAWYER' ? 'Avukat' :
                         selectedLawyer.lawyerRank === 'INTERN' ? 'Stajyer' : selectedLawyer.lawyerRank}
                      </span>
                    </div>
                  </div>
                )}

                {/* Rol Seçimi — WP-1d-5-6: generic dropdown'dan RESPONSIBLE'a GEÇİŞ kaldırıldı.
                    Mevcut hukuki sorumlu avukat salt-okunur (disabled) gösterilir; kayıt yalnız aşağıdaki kanonik aksiyonla değişir. */}
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Bu Dosyadaki Rol</label>
                  <select
                    className="w-full border rounded-lg px-3 py-2 text-sm disabled:bg-gray-50 disabled:text-gray-600"
                    value={selectedLawyer.caseRole || 'ASSIGNED'}
                    disabled={selectedLawyer.caseRole === 'RESPONSIBLE'}
                    onChange={(e) => {
                      const newRole = e.target.value as 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
                      setSelectedLawyer({...selectedLawyer, caseRole: newRole});

                      // Rol değiştiğinde varsayılan yetkileri ayarla
                      // Önce büro ayarlarındaki defaultPermissions'ı kontrol et
                      const lawyerDefaults = selectedLawyer.permissions;

                      let newPermissions = { ...lawyerPermissions };
                      switch (newRole) {
                        case 'ASSIGNED':
                          // Yetkili avukat - büro ayarlarından veya geniş yetkiler
                          newPermissions = lawyerDefaults ? {
                            canEditCase: lawyerDefaults.canEditCase ?? true,
                            canGenerateDocs: lawyerDefaults.canGenerateDocs ?? true,
                            canSyncUYAP: lawyerDefaults.canSyncUYAP ?? true,
                            canViewFinance: lawyerDefaults.canViewFinance ?? true,
                            canEditFinance: lawyerDefaults.canEditFinance ?? false,
                            canChangeStatus: lawyerDefaults.canChangeStatus ?? false,
                            canEditParties: lawyerDefaults.canEditParties ?? false,
                            receivesNotifications: lawyerPermissions.receivesNotifications,
                          } : {
                            canEditCase: true,
                            canGenerateDocs: true,
                            canSyncUYAP: true,
                            canViewFinance: true,
                            canEditFinance: false,
                            canChangeStatus: false,
                            canEditParties: false,
                            receivesNotifications: true,
                          };
                          break;
                        case 'ASSISTANT':
                          // Yardımcı avukat - temel yetkiler
                          newPermissions = {
                            canEditCase: true,
                            canGenerateDocs: true,
                            canSyncUYAP: false,
                            canViewFinance: true,
                            canEditFinance: false,
                            canChangeStatus: false,
                            canEditParties: false,
                            receivesNotifications: true,
                          };
                          break;
                        case 'INTERN':
                          // Stajyer - kısıtlı yetkiler
                          newPermissions = {
                            canEditCase: false,
                            canGenerateDocs: true,
                            canSyncUYAP: false,
                            canViewFinance: true,
                            canEditFinance: false,
                            canChangeStatus: false,
                            canEditParties: false,
                            receivesNotifications: true,
                          };
                          break;
                      }
                      setLawyerPermissions(newPermissions);
                    }}
                  >
                    {selectedLawyer.caseRole === 'RESPONSIBLE' && (
                      <option value="RESPONSIBLE" disabled>Hukuki Sorumlu Avukat</option>
                    )}
                    <option value="ASSIGNED">Yetkili Avukat</option>
                    <option value="ASSISTANT">Yardımcı Avukat</option>
                    <option value="INTERN">Stajyer Avukat</option>
                  </select>
                  <p className="text-[10px] text-gray-500 mt-1">
                    {selectedLawyer.caseRole === 'RESPONSIBLE'
                      ? 'Hukuki sorumlu avukat kaydı bu menüden değiştirilmez; aşağıdaki kurallı aksiyonla değiştirilir.'
                      : 'Rol değiştiğinde yetkiler otomatik ayarlanır. Manuel olarak da değiştirebilirsiniz.'}
                  </p>
                </div>

                {/* WP-1d-5-6 (F3): Hukuki Sorumlu Avukat kaydı KANONİK aksiyonu (ADMIN-only; reason zorunlu modal).
                    Generic "Bu dosya için kaydet" ile RESPONSIBLE yazılmaz; değişiklik yalnız buradan tetiklenir. */}
                {user?.role === 'ADMIN' && (
                  <LegalResponsibleDrawerAction
                    isCurrentResponsible={selectedLawyer.caseRole === 'RESPONSIBLE'}
                    onChangeRequest={() => {
                      setLegalResponsibleInitialLawyerId(selectedLawyer.lawyerId);
                      setLawyerDrawerOpen(false);
                      setLegalResponsibleModalOpen(true);
                    }}
                  />
                )}

                {/* Yetkiler */}
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-2">Yetkiler</label>
                  {selectedLawyer.permissionsDefined === false && (
                    <p data-testid="case-lawyer-permissions-undefined" className="mb-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                      Bu dosyada yetki tanımlı değil: sunucu bu avukatın dosya işlemlerini (mali düzenleme dahil) yetkisiz sayar.
                      Yetkileri ofis yönetimi verir.
                    </p>
                  )}
                  <div className="space-y-2 bg-gray-50 rounded-lg p-3">
                    {[
                      { key: 'canEditCase', label: 'Dosyayı düzenleme', icon: Edit },
                      { key: 'canGenerateDocs', label: 'Evrak oluşturma', icon: FileText },
                      { key: 'canSyncUYAP', label: 'UYAP senkron başlatma', icon: RefreshCw },
                      { key: 'canViewFinance', label: 'Hesap özeti görme', icon: Eye },
                      { key: 'canEditFinance', label: 'Masraf/harç düzenleme', icon: CreditCard },
                      { key: 'canChangeStatus', label: 'Statü değiştirme', icon: Settings },
                      { key: 'canEditParties', label: 'Tarafları düzenleme', icon: Users },
                    ].map(({ key, label, icon: Icon }) => (
                      <label key={key} className="flex items-center gap-2 cursor-pointer hover:bg-white p-1 rounded">
                        <input
                          type="checkbox"
                          checked={lawyerPermissions[key as keyof typeof lawyerPermissions]}
                          onChange={(e) => setLawyerPermissions({...lawyerPermissions, [key]: e.target.checked})}
                          className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <Icon className="h-4 w-4 text-gray-500" />
                        <span className="text-sm text-gray-700">{label}</span>
                      </label>
                    ))}
                  </div>
                </div>

                {/* İmza Yetkisi */}
                <div className="flex items-center justify-between p-3 bg-blue-50 rounded-lg">
                  <div className="flex items-center gap-2">
                    <Edit className="h-4 w-4 text-blue-600" />
                    <span className="text-sm font-medium text-blue-800">Bu dosyada imza yetkisi</span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input 
                      type="checkbox" 
                      checked={selectedLawyer.canSign}
                      onChange={(e) => setSelectedLawyer({...selectedLawyer, canSign: e.target.checked})}
                      className="sr-only peer" 
                    />
                    <div className="w-9 h-5 bg-gray-200 peer-focus:outline-none peer-focus:ring-2 peer-focus:ring-blue-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-blue-600"></div>
                  </label>
                </div>

                {/* Bildirim */}
                <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                  <div className="flex items-center gap-2">
                    <Bell className="h-4 w-4 text-gray-600" />
                    <span className="text-sm text-gray-700">Bildirim alsın</span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input 
                      type="checkbox" 
                      checked={lawyerPermissions.receivesNotifications}
                      onChange={(e) => setLawyerPermissions({...lawyerPermissions, receivesNotifications: e.target.checked})}
                      className="sr-only peer" 
                    />
                    <div className="w-9 h-5 bg-gray-200 peer-focus:outline-none peer-focus:ring-2 peer-focus:ring-blue-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-blue-600"></div>
                  </label>
                </div>

                {/* İşlem düğmeleri: uzun yetki listesinde kaydırmadan görünür kalır (owner 18.11.2026, U-7). */}
                <div
                  data-testid="case-lawyer-permission-actions"
                  className="sticky bottom-0 -mx-4 -mb-4 space-y-2 border-t bg-white px-4 py-3"
                >
                  {/* Kaydet Butonu */}
                  <button
                    onClick={handleSaveCasePermissions}
                    className="w-full py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 font-medium text-sm flex items-center justify-center gap-2"
                  >
                    <Save className="h-4 w-4" />
                    Bu dosya için kaydet
                  </button>

                  {/* Dosya ekibinden çıkar — hukuki sorumlu avukatta gösterilmez (sunucu da reddeder). */}
                  {selectedLawyer.caseRole !== 'RESPONSIBLE' && (
                    <button
                      type="button"
                      data-testid="case-lawyer-remove"
                      onClick={handleRemoveCaseLawyer}
                      className="w-full py-2 border border-red-300 text-red-700 rounded-lg hover:bg-red-50 font-medium text-sm flex items-center justify-center gap-2"
                    >
                      <UserMinus className="h-4 w-4" />
                      Dosya ekibinden çıkar
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* SEKME B: AVUKAT PROFİLİ */}
            {lawyerDrawerTab === 'profile' && (
              <div className="space-y-4">
                {/* Uyarı */}
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800">
                  ⚠️ Burada yaptığınız değişiklikler bu avukatın <strong>tüm dosyalarında</strong> görünür.
                </div>

                {/* Temel Bilgiler */}
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Ad Soyad</label>
                    <p className="text-sm font-semibold text-gray-900">Av. {selectedLawyer.name} {selectedLawyer.surname}</p>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Baro / Sicil No</label>
                    <p className="text-sm text-gray-900">{selectedLawyer.barNumber || '—'}</p>
                  </div>
                </div>

                {/* İletişim Bilgileri */}
                <div className="space-y-3 bg-gray-50 rounded-lg p-3">
                  <h4 className="text-xs font-semibold text-gray-600 uppercase">İletişim</h4>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1 flex items-center gap-1">
                      <Phone className="h-3 w-3" /> Telefon
                    </label>
                    <input
                      type="text"
                      value={lawyerProfile.phone}
                      onChange={(e) => setLawyerProfile({...lawyerProfile, phone: e.target.value})}
                      className="w-full border rounded px-2 py-1.5 text-sm"
                      placeholder="0532 xxx xx xx"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1 flex items-center gap-1">
                      <Mail className="h-3 w-3" /> E-posta
                    </label>
                    <input
                      type="email"
                      value={lawyerProfile.email}
                      onChange={(e) => setLawyerProfile({...lawyerProfile, email: e.target.value})}
                      className="w-full border rounded px-2 py-1.5 text-sm"
                      placeholder="avukat@email.com"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1 flex items-center gap-1">
                      <MapPin className="h-3 w-3" /> Adres
                    </label>
                    <textarea
                      value={lawyerProfile.address}
                      onChange={(e) => setLawyerProfile({...lawyerProfile, address: e.target.value})}
                      className="w-full border rounded px-2 py-1.5 text-sm"
                      rows={2}
                      placeholder="Büro adresi"
                    />
                  </div>
                </div>

                {/* Banka Bilgileri */}
                <div className="space-y-3 bg-purple-50 rounded-lg p-3">
                  <h4 className="text-xs font-semibold text-purple-700 uppercase">Banka Bilgileri</h4>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Banka Adı</label>
                    <input
                      type="text"
                      value={lawyerProfile.bankName}
                      onChange={(e) => setLawyerProfile({...lawyerProfile, bankName: e.target.value})}
                      className="w-full border rounded px-2 py-1.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Şube</label>
                    <input
                      type="text"
                      value={lawyerProfile.branchName}
                      onChange={(e) => setLawyerProfile({...lawyerProfile, branchName: e.target.value})}
                      className="w-full border rounded px-2 py-1.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">
                      IBAN
                      {/* CANDIDATE-H1: yalnız generic presence göstergesi — maskeli/raw değer GÖSTERİLMEZ */}
                      <span className={`ml-2 inline-block rounded px-1.5 py-0.5 text-[10px] font-medium ${selectedLawyer?.iban ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}`}>
                        {selectedLawyer?.iban ? 'IBAN tanımlı' : 'IBAN tanımsız'}
                      </span>
                    </label>
                    <input
                      type="text"
                      value={lawyerProfile.iban}
                      onChange={(e) => setLawyerProfile({...lawyerProfile, iban: e.target.value})}
                      className="w-full border rounded px-2 py-1.5 text-sm font-mono"
                      placeholder="Değiştirmek için yeni IBAN girin (boş bırakılırsa değişmez)"
                    />
                  </div>
                </div>

                {/* Kaydet Butonu */}
                <button
                  onClick={handleSaveLawyerProfile}
                  className="w-full py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 font-medium text-sm flex items-center justify-center gap-2"
                >
                  <Save className="h-4 w-4" />
                  Profili güncelle (Büro genel)
                </button>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* PERSONEL DETAY DRAWER */}
      <Drawer isOpen={staffDrawerOpen} onClose={() => setStaffDrawerOpen(false)} title={selectedStaff ? `${selectedStaff.firstName} ${selectedStaff.lastName}` : 'Personel Detayı'}>
        {selectedStaff && (
          <div className="space-y-4">
            {/* Personel Bilgileri */}
            <div className="space-y-3 bg-purple-50 rounded-lg p-4">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 bg-purple-200 rounded-full flex items-center justify-center">
                  <User className="h-6 w-6 text-purple-700" />
                </div>
                <div>
                  <p className="font-semibold text-gray-900">{selectedStaff.firstName} {selectedStaff.lastName}</p>
                  <span className="text-xs bg-purple-100 text-purple-700 px-2 py-0.5 rounded">
                    {selectedStaff.staffType || 'Personel'}
                  </span>
                </div>
              </div>
            </div>

            {/* Dosyadaki Rol */}
            <div className="space-y-3">
              <h4 className="text-xs font-semibold text-gray-600 uppercase">Bu Dosyadaki Bilgiler</h4>
              <div className="bg-gray-50 rounded-lg p-3 space-y-3">
                <div>
                  {/* WP-2c-1: CaseStaff.roleOnCase = "Dosya Ekibi Rolü" (shared option-list); owner DEĞİL. */}
                  <label className="block text-xs text-gray-500 mb-1">{CASE_STAFF_ROLE_GROUP_LABEL}</label>
                  <select
                    className="w-full border rounded-lg px-3 py-2 text-sm"
                    value={normalizeCaseStaffRole(selectedStaff.roleOnCase)}
                    onChange={(e) => setSelectedStaff({...selectedStaff, roleOnCase: e.target.value})}
                  >
                    <option value="">Belirtilmemiş</option>
                    {CASE_STAFF_ROLE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <p className="mt-1 text-[10px] text-gray-400">{CASE_STAFF_ROLE_HELP_TEXT}</p>
                </div>
                {/* PR-ASSIGN-3b: "İmza Yetkisi" (canSign) toggle KALDIRILDI — personel imzacı değil
                    (avukat kavramı; CaseStaff modelinde alan yok). */}
              </div>
            </div>

            {/* Dosya Yetkileri */}
            <div className="space-y-3">
              <h4 className="text-xs font-semibold text-gray-600 uppercase">Dosya Yetkileri</h4>
              <div className="space-y-2 bg-gray-50 rounded-lg p-3">
                {/* PR-ASSIGN-3b: CaseStaff modelinin 3 yetki bool'u (canEdit/canApprove/canView).
                    Eski 5 ince-taneli permissions{} (lawyer-kopyası, CaseStaff'ta yok) kaldırıldı. */}
                {([
                  { key: 'canEdit', label: 'Düzenleme', icon: Edit },
                  { key: 'canApprove', label: 'Onaylama', icon: FileText },
                  { key: 'canView', label: 'Görüntüleme', icon: Eye },
                ] as const).map(({ key, label, icon: Icon }) => (
                  <label key={key} className="flex items-center gap-2 cursor-pointer hover:bg-white p-1 rounded">
                    <input
                      type="checkbox"
                      checked={selectedStaff[key] ?? (key === 'canView')}
                      onChange={(e) => setSelectedStaff({ ...selectedStaff, [key]: e.target.checked })}
                      className="rounded border-gray-300 text-purple-600 focus:ring-purple-500"
                    />
                    <Icon className="h-4 w-4 text-gray-500" />
                    <span className="text-sm text-gray-700">{label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Bildirim */}
            <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-gray-600" />
                <span className="text-sm text-gray-700">Bildirim alsın</span>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <input 
                  type="checkbox" 
                  checked={selectedStaff.receiveNotifications ?? true}
                  onChange={(e) => setSelectedStaff({...selectedStaff, receiveNotifications: e.target.checked})}
                  className="sr-only peer" 
                />
                <div className="w-9 h-5 bg-gray-200 peer-focus:outline-none peer-focus:ring-2 peer-focus:ring-purple-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-purple-600"></div>
              </label>
            </div>

            {/* İletişim Bilgileri */}
            <div className="space-y-3">
              <h4 className="text-xs font-semibold text-gray-600 uppercase">İletişim</h4>
              <div className="bg-gray-50 rounded-lg p-3 space-y-2">
                <div className="flex items-center gap-2">
                  <Phone className="h-4 w-4 text-gray-400" />
                  <span className="text-sm">{selectedStaff.phone || '—'}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Mail className="h-4 w-4 text-gray-400" />
                  <span className="text-sm">{selectedStaff.email || '—'}</span>
                </div>
              </div>
            </div>

            {/* Kaydet Butonu */}
            <button
              onClick={async () => {
                if (!caseData || !selectedStaff || !staffEditInitial) return;
                // PR-ASSIGN-3b: yalnız CaseStaff alanları (canSign/permissions GÖNDERİLMEZ).
                // A2 (owner kararı 2026-10-03, seçenek b): yalnız çekmece açıldığından beri DEĞİŞEN alanlar;
                // değişiklik yoksa istek atılmaz.
                const patch = buildCaseStaffPatch(staffEditInitial, selectedStaff);
                if (Object.keys(patch).length === 0) {
                  setStaffDrawerOpen(false);
                  return;
                }
                try {
                  await api.patch(`/cases/${caseData.id}/staff/${selectedStaff.caseStaffId}`, patch);
                  await fetchCase();
                  setStaffDrawerOpen(false);
                } catch (error) {
                  console.error('Personel güncelleme hatası:', error);
                  alert(caseAssignmentSaveErrorMessage(error, 'Personel bilgileri güncellenemedi'));
                }
              }}
              className="w-full py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 font-medium text-sm flex items-center justify-center gap-2"
            >
              <Save className="h-4 w-4" />
              Bu dosya için kaydet
            </button>

            {/* Düzenle Linki */}
            <Link 
              href={`/settings/office?tab=staff&edit=${selectedStaff.staffId}`}
              className="w-full py-2 px-3 border border-gray-300 rounded-lg hover:bg-gray-50 text-sm font-medium flex items-center justify-center gap-1"
            >
              <Edit className="h-4 w-4" />
              Genel Bilgileri Düzenle
            </Link>
          </div>
        )}
      </Drawer>

      {/* BANKA & ENTEGRASYON DRAWER */}
      <Drawer isOpen={financeDrawerOpen} onClose={() => setFinanceDrawerOpen(false)} title="Banka & Entegrasyon Detayı">
        <div className="space-y-6">
          
          {/* İCRA DAİRESİ BANKA BİLGİLERİ */}
          <div>
            <h3 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
              <Building2 className="h-4 w-4 text-purple-600" /> İcra Dairesi Hesap Bilgileri
            </h3>
            <div className="space-y-3 bg-purple-50 p-3 rounded-lg border border-purple-200">
              <div>
                <label className="block text-xs text-gray-500 mb-1">İcra Dairesi</label>
                <ExecutionOfficeSelect
                  value={caseData.executionOffice?.id || ''}
                  offices={executionOffices}
                  loading={loadingOffices}
                  saving={savingOffice}
                  onChange={handleExecutionOfficeChange}
                  currentOfficeName={caseData.executionOffice?.name}
                  loadError={executionOfficesLoadError}
                  onRetry={loadExecutionOffices}
                />
                {savingOffice && <p className="text-xs text-purple-600 mt-1">Kaydediliyor...</p>}
              </div>
              <BlockField 
                label="Banka Adı" 
                value={caseData.executionOffice?.bankName || ''} 
                editable={!!caseData.executionOffice?.id}
                onSave={(v) => handleExecutionOfficeBankSave('bankName', v)}
                placeholder="Banka adı girin"
              />
              <BlockField 
                label="Şube" 
                value={caseData.executionOffice?.branchName || ''} 
                editable={!!caseData.executionOffice?.id}
                onSave={(v) => handleExecutionOfficeBankSave('branchName', v)}
                placeholder="Şube adı girin"
              />
              <BlockField 
                label="IBAN" 
                value={caseData.executionOffice?.iban || ''} 
                editable={!!caseData.executionOffice?.id}
                onSave={(v) => handleExecutionOfficeBankSave('iban', v)}
                placeholder="TR00 0000 0000 0000 0000 0000 00"
              />
            </div>
          </div>

          {/* MÜVEKKİL BANKA BİLGİLERİ */}
          <div>
            <h3 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
              <Building2 className="h-4 w-4 text-blue-600" /> Müvekkil Banka Hesabı
            </h3>
            <div className="space-y-3 bg-gray-50 p-3 rounded-lg border">
              <div>
                <label className="block text-xs text-gray-500 mb-1">Banka Adı</label>
                <p className="text-sm font-medium">{clientBankAccount?.bankName || '— Kayıtlı Değil'}</p>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Şube</label>
                <p className="text-sm font-medium">{clientBankAccount?.branchName || '—'}</p>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">IBAN</label>
                <p className="text-sm font-medium font-mono">{clientBankAccount?.iban || '— Kayıtlı Değil'}</p>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Hesap Sahibi</label>
                <p className="text-sm font-medium">{clientBankAccount?.accountHolder || '—'}</p>
              </div>
              {!clientBankAccount && !isLawyerCase && (
                <div className="mt-2 p-2 bg-red-50 border border-red-200 rounded text-xs text-red-700">
                  ⚠️ Avukatsız takipte müvekkil banka hesabı zorunludur.
                </div>
              )}
              {isLawyerCase && (
                <div className="mt-2 p-2 bg-blue-50 border border-blue-200 rounded text-xs text-blue-700">
                  ℹ️ Avukatlı takip - tahsilat avukat hesabına yapılacak.
                </div>
              )}
            </div>
          </div>

          {/* UYAP BİLGİLERİ */}
          <div>
            <h3 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
              <Link2 className="h-4 w-4 text-blue-600" /> UYAP & Senkron
            </h3>
            <div className="space-y-3 bg-gray-50 p-3 rounded-lg border">
              <div className="flex items-center justify-between">
                <span className="text-xs text-gray-500">UYAP Bağlantısı</span>
                <span className={`text-sm font-medium ${hasUyap ? 'text-green-600' : 'text-red-500'}`}>
                  {hasUyap ? <><CheckCircle2 className="h-4 w-4 inline mr-1" /> Bağlı</> : <><XCircle className="h-4 w-4 inline mr-1" /> Bağlı Değil</>}
                </span>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">UYAP Birim Kodu</label>
                <p className="text-sm font-medium font-mono">{caseData.uyapBirimKodu || caseData.executionOffice?.uyapCode || '—'}</p>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">İcra Dairesi</label>
                <p className="text-sm font-medium">{caseData.executionOffice?.name || '—'}</p>
              </div>
            </div>
          </div>

          {/* TAHSİLAT BİLGİLERİ */}
          <div>
            <h3 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
              <CreditCard className="h-4 w-4 text-blue-600" /> Tahsilat Özeti
            </h3>
            <div className="space-y-3 bg-gray-50 p-3 rounded-lg border">
              <div className="flex items-center justify-between">
                <span className="text-xs text-gray-500">Tahsilat Türü</span>
                <span className="text-sm font-medium">{isLawyerCase ? 'Avukat Hesabına' : 'Müvekkil Hesabına'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-gray-500">Tahsilat Hesabı</span>
                <span className={`text-sm font-medium ${hasPaymentBank ? 'text-green-600' : 'text-red-500'}`}>
                  {hasPaymentBank ? '✔ Tanımlı' : '— Eksik'}
                </span>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Banka Dosya No</label>
                <p className="text-sm font-medium">—</p>
              </div>
              {/* Ödeme Talimatı Butonu */}
              <button
                onClick={() => setPaymentModalOpen(true)}
                className="w-full mt-2 px-3 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 transition-colors flex items-center justify-center gap-2"
              >
                <CreditCard className="h-4 w-4" />
                Ödeme Talimatı Oluştur
              </button>
            </div>
          </div>

          {/* UYARI */}
          {(!hasExecutionOfficeBank || !hasPaymentBank) && (
            <div className="p-3 bg-orange-50 border border-orange-200 rounded-lg">
              <p className="text-sm font-medium text-orange-700 mb-1">⚠️ Eksik Bilgiler</p>
              <ul className="text-xs text-orange-600 space-y-1">
                {!hasExecutionOfficeBank && (
                  <li>• İcra dairesi banka bilgileri eksik - <Link href="/settings/office" className="underline">Büro Ayarları</Link>'ndan düzenleyin</li>
                )}
                {!hasPaymentBank && isLawyerCase && (
                  <li>• Avukat banka bilgileri eksik - <Link href="/settings/office" className="underline">Büro Ayarları</Link>'ndan düzenleyin</li>
                )}
                {!hasPaymentBank && !isLawyerCase && (
                  <li>• Müvekkil banka bilgileri eksik - <Link href="/settings/clients" className="underline">Müvekkil Ayarları</Link>'ndan düzenleyin</li>
                )}
              </ul>
            </div>
          )}
        </div>
      </Drawer>

      {/* Payment Instruction Modal */}
      {caseData && (
        <PaymentInstructionModal
          isOpen={paymentModalOpen}
          onClose={() => setPaymentModalOpen(false)}
          caseId={caseData.id}
          executionOfficeName={caseData.executionOffice?.name}
          executionFileNumber={caseData.executionFileNumber}
          debtorName={caseData.debtors?.[0]?.debtor?.name}
        />
      )}

      {/* MÜVEKKİL DETAY DRAWER - Work Card */}
      <Drawer isOpen={clientDrawerOpen} onClose={() => setClientDrawerOpen(false)} title={selectedClient?.displayName || selectedClient?.name || 'Müvekkil'}>
        {selectedClient && (
          <div className="space-y-4">
            {/* 1️⃣ HEADER: İsim + Statü + Kimlik */}
            <div className="pb-3 border-b">
              <div className="flex items-start justify-between gap-2 mb-2">
                <div className="flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="font-semibold text-gray-900">{selectedClient.displayName || selectedClient.name}</h3>
                    {/* Müvekkil Statüsü - otomatik hesaplama */}
                    {clientStats && (
                      <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                        clientStats.staleCases30d > 0 || clientStats.nearExpiryCases > 0 
                          ? 'bg-red-100 text-red-700' 
                          : clientStats.activeCases === 0 
                            ? 'bg-gray-100 text-gray-600'
                            : 'bg-green-100 text-green-700'
                      }`}>
                        {clientStats.staleCases30d > 0 || clientStats.nearExpiryCases > 0 
                          ? '🔴 Dikkat' 
                          : clientStats.activeCases === 0 
                            ? '🟡 Pasif'
                            : '🟢 Aktif'}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 mt-1">
                    <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${
                      selectedClient.type !== 'COMPANY' && selectedClient.type !== 'PUBLIC' ? 'bg-blue-50 text-blue-600' :
                      selectedClient.type === 'COMPANY' ? 'bg-purple-50 text-purple-600' : 'bg-gray-50 text-gray-600'
                    }`}>
                      {selectedClient.type !== 'COMPANY' && selectedClient.type !== 'PUBLIC' ? 'Gerçek Kişi' :
                       selectedClient.type === 'COMPANY' ? 'Tüzel Kişi' : 'Kamu'}
                    </span>
                    {selectedClient.role && (
                      <span className="text-[10px] text-gray-500">• {selectedClient.role === 'ALACAKLI' ? 'Alacaklı' : selectedClient.role}</span>
                    )}
                  </div>
                </div>
                <Link 
                  href={`/settings/clients?edit=${selectedClient.id}`}
                  className="p-1.5 hover:bg-gray-100 rounded text-gray-400 hover:text-gray-600"
                  title="Düzenle"
                >
                  <Edit className="h-4 w-4" />
                </Link>
              </div>
              <p className="text-xs text-gray-500 font-mono">
                {selectedClient.type !== 'COMPANY' && selectedClient.type !== 'PUBLIC' 
                  ? `TCKN: ${selectedClient.tckn || '—'}` 
                  : `VKN: ${selectedClient.vkn || '—'}`}
                {selectedClient.phone && <span className="ml-3">📞 {selectedClient.phone}</span>}
              </p>
            </div>

            {clientStatsLoadError && (
              // WSMR-A4-AB-12: okuma hatası "0 aktif dosya"/uyarı-yok GİBİ GÖRÜNMEZ —
              // aşağıdaki üç panel (Dosya Yoğunluğu/Finansal Durum/Uyarılar) hep AYNI
              // `clientStats`'ı okur; tek bant burada yeter. Retry YALNIZ bu okumayı
              // (fetchClientStats) tekrar dener.
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex items-center justify-between gap-3">
                <span>
                  {clientStatsLoadError}
                  {clientStats ? " Gösterilen istatistikler bayat olabilir." : ""}
                </span>
                <button
                  type="button"
                  onClick={retryClientStats}
                  disabled={clientStatsRetrying}
                  className="shrink-0 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {clientStatsRetrying ? "Deneniyor…" : "Tekrar dene"}
                </button>
              </div>
            )}

            {/* DOSYA YOĞUNLUĞU - 3 sütun */}
            <div className="bg-slate-50 rounded-lg p-3">
              <h4 className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide mb-2 flex items-center gap-1">
                <FolderOpen className="h-3 w-3" /> Dosya Yoğunluğu
              </h4>
              {loadingClientStats ? (
                <div className="flex items-center justify-center py-3">
                  <div className="h-5 w-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
                </div>
              ) : clientStats ? (
                <div className="grid grid-cols-3 gap-2">
                  <Link 
                    href={`/cases?clientId=${selectedClient.id}&status=ACTIVE`}
                    className="bg-white rounded-lg p-2.5 text-center hover:ring-2 hover:ring-blue-200 transition-all border border-slate-100"
                  >
                    <p className="text-2xl font-bold text-blue-600">{clientStats.activeCases}</p>
                    <p className="text-[10px] text-gray-500">Aktif</p>
                  </Link>
                  <Link 
                    href={`/cases?clientId=${selectedClient.id}`}
                    className="bg-white rounded-lg p-2.5 text-center hover:ring-2 hover:ring-gray-200 transition-all border border-slate-100"
                  >
                    <p className="text-2xl font-bold text-gray-700">{clientStats.totalCases}</p>
                    <p className="text-[10px] text-gray-500">Toplam</p>
                  </Link>
                  <div className="bg-white rounded-lg p-2.5 text-center border border-slate-100">
                    <p className="text-2xl font-bold text-indigo-600">{clientStats.last30dActions}</p>
                    <p className="text-[10px] text-gray-500">Son 30g</p>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-gray-400 text-center py-2">Veri yüklenemedi</p>
              )}
            </div>

            {/* FİNANSAL DURUM - Para birimine göre gruplu */}
            <div className="bg-emerald-50/50 rounded-lg p-3 border border-emerald-100">
              <h4 className="text-[10px] font-semibold text-emerald-700 uppercase tracking-wide mb-2">💰 Finansal Durum</h4>
              {loadingClientStats ? (
                <div className="flex items-center justify-center py-3">
                  <div className="h-5 w-5 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin" />
                </div>
              ) : clientStats ? (
                <div className="space-y-3">
                  {Object.entries(clientStats.byCurrency).map(([currency, data]) => {
                    // Masraf talebinin para birimi serbest metindir: ISO biçiminde olmayan kod Intl'e verilmez (hata bütün ekranı düşürürdü).
                    const formatCurrency = (val: number) => /^[A-Z]{3}$/.test(currency)
                      ? new Intl.NumberFormat('tr-TR', { style: 'currency', currency, maximumFractionDigits: 0 }).format(val)
                      : `${val.toLocaleString('tr-TR', { maximumFractionDigits: 0 })}${recordCurrencySuffix(currency)}`;
                    const ratio = data.totalClaim > 0 ? data.totalCollected / data.totalClaim : 0;
                    const caseTotalLabel = data.includesSharedCase && <p className="text-[8px] text-gray-500">Dosya toplamı</p>;
                    
                    return (
                      <div key={currency} className="bg-white rounded-lg p-2 border border-emerald-100">
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-[10px] font-medium text-gray-500">{currency}</span>
                          {data.totalClaim > 0 && !clientStats.recoveryHidden && (
                            <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${
                              ratio >= 0.6 ? 'bg-emerald-100 text-emerald-700' :
                              ratio >= 0.3 ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700'
                            }`}>
                              %{Math.round(ratio * 100)}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-3 gap-1 text-center">
                          <div>
                            <p className="text-xs font-bold text-gray-900">{formatCurrency(data.totalClaim)}</p>
                            <p className="text-[8px] text-gray-500">Alacak</p>
                            {caseTotalLabel}
                          </div>
                          <div>
                            <p className="text-xs font-bold text-emerald-600">{clientStats.recoveryHidden ? '—' : formatCurrency(data.totalCollected)}</p>
                            <p className="text-[8px] text-gray-500">Tahsil</p>
                            {caseTotalLabel}
                          </div>
                          <div>
                            <p className={`text-xs font-bold ${
                              data.totalExpense === 0 ? 'text-gray-400' :
                              data.expenseCollected === 0 ? 'text-red-600' :
                              data.expenseCollected >= data.totalExpense ? 'text-emerald-600' : 'text-amber-600'
                            }`}>{clientStats.expenseHidden ? '—' : formatCurrency(data.totalExpense)}</p>
                            <p className="text-[8px] text-gray-500">Masraf</p>
                            {data.totalExpense > 0 && (
                              <p className="text-[8px] text-gray-500">Ödenen: {formatCurrency(data.expenseCollected)}</p>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {Object.values(clientStats.byCurrency).some((data) => data.includesSharedCase) && (
                    <p className="text-[10px] text-gray-600">Dosya toplamı: birden çok alacaklısı olan dosyanın tutarı dosyanın bütünüdür; müvekkilin payı değildir.</p>
                  )}
                  {clientStats.expenseHidden && (
                    <p className="text-[10px] text-gray-600">Masraf toplamı gösterilmiyor: bazı masraf talepleri görüntüleme kapsamınız dışında.</p>
                  )}
                  {clientStats.recoveryHidden && (
                    <p className="text-[10px] text-gray-600">{RECOVERY_HIDDEN_REASON}</p>
                  )}
                  {Object.keys(clientStats.byCurrency).length === 0 && (
                    <p className="text-xs text-gray-400 text-center py-2">Finansal veri yok</p>
                  )}
                </div>
              ) : null}
            </div>

            {/* RİSKLER & UYARILAR - Her zaman görünür */}
            <div className={`rounded-lg p-3 border ${
              clientStats && (clientStats.nearExpiryCases > 0 || clientStats.pendingNotifications > 0 || clientStats.staleCases30d > 0)
                ? 'bg-red-50/50 border-red-200'
                : 'bg-gray-50 border-gray-100'
            }`}>
              <h4 className={`text-[10px] font-semibold uppercase tracking-wide mb-2 ${
                clientStats && (clientStats.nearExpiryCases > 0 || clientStats.pendingNotifications > 0 || clientStats.staleCases30d > 0)
                  ? 'text-red-700'
                  : 'text-gray-500'
              }`}>⚠️ Riskler & Uyarılar</h4>
              {loadingClientStats ? (
                <div className="flex items-center justify-center py-2">
                  <div className="h-4 w-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
                </div>
              ) : clientStats ? (
                <div className="space-y-1.5">
                  <Link 
                    href={`/cases?clientId=${selectedClient.id}&filter=expiring`}
                    className={`flex justify-between items-center p-2 rounded ${
                      clientStats.nearExpiryCases > 0 ? 'bg-white hover:bg-red-50' : 'bg-white/50'
                    }`}
                  >
                    <span className="text-xs text-gray-600 flex items-center gap-1.5">
                      <Clock className={`h-3.5 w-3.5 ${clientStats.nearExpiryCases > 0 ? 'text-red-500' : 'text-gray-400'}`} />
                      Zamanaşımı yaklaşan
                    </span>
                    <span className={`text-sm font-bold ${clientStats.nearExpiryCases > 0 ? 'text-red-600' : 'text-gray-400'}`}>
                      {clientStats.nearExpiryCases}
                    </span>
                  </Link>
                  <Link 
                    href={`/cases?clientId=${selectedClient.id}&filter=notification`}
                    className={`flex justify-between items-center p-2 rounded ${
                      clientStats.pendingNotifications > 0 ? 'bg-white hover:bg-amber-50' : 'bg-white/50'
                    }`}
                  >
                    <span className="text-xs text-gray-600 flex items-center gap-1.5">
                      <Bell className={`h-3.5 w-3.5 ${clientStats.pendingNotifications > 0 ? 'text-amber-500' : 'text-gray-400'}`} />
                      Tebligat bekleyen
                    </span>
                    <span className={`text-sm font-bold ${clientStats.pendingNotifications > 0 ? 'text-amber-600' : 'text-gray-400'}`}>
                      {clientStats.pendingNotifications}
                    </span>
                  </Link>
                  <Link 
                    href={`/cases?clientId=${selectedClient.id}&filter=stale`}
                    className={`flex justify-between items-center p-2 rounded ${
                      clientStats.staleCases30d > 0 ? 'bg-white hover:bg-orange-50' : 'bg-white/50'
                    }`}
                  >
                    <span className="text-xs text-gray-600 flex items-center gap-1.5">
                      <AlertTriangle className={`h-3.5 w-3.5 ${clientStats.staleCases30d > 0 ? 'text-orange-500' : 'text-gray-400'}`} />
                      30+ gündür işlem yok
                    </span>
                    <span className={`text-sm font-bold ${clientStats.staleCases30d > 0 ? 'text-orange-600' : 'text-gray-400'}`}>
                      {clientStats.staleCases30d}
                    </span>
                  </Link>
                </div>
              ) : null}
            </div>

            {/* HIZLI AKSİYONLAR - Masraf ve Yeni Takip vurgulu */}
            <div className="pt-3 border-t">
              <h4 className="text-[10px] font-semibold text-gray-500 uppercase tracking-wide mb-2">⚡ Hızlı Aksiyonlar</h4>
              <div className="grid grid-cols-2 gap-2">
                {/* Birincil Aksiyonlar */}
                <button 
                  onClick={() => {
                    setExpenseClientId(selectedClient.id);
                    setExpenseClientName(selectedClient.displayName || selectedClient.name);
                    setExpenseModalOpen(true);
                  }}
                  className="flex items-center justify-center gap-2 p-3 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-medium text-sm transition-colors"
                >
                  <Receipt className="h-4 w-4" />
                  Masraf Ekle
                </button>
                <Link 
                  href={`/cases/new?clientId=${selectedClient.id}`}
                  className="flex items-center justify-center gap-2 p-3 rounded-lg bg-indigo-500 hover:bg-indigo-600 text-white font-medium text-sm transition-colors"
                >
                  <PlusCircle className="h-4 w-4" />
                  Yeni Takip
                </Link>
                {/* İkincil Aksiyonlar */}
                <Link 
                  href={`/cases?clientId=${selectedClient.id}`}
                  className="flex items-center justify-center gap-2 p-2.5 rounded-lg border border-gray-200 hover:bg-gray-50 text-gray-700 text-sm transition-colors"
                >
                  <FolderOpen className="h-4 w-4 text-blue-500" />
                  Dosyalar
                </Link>
                <button 
                  onClick={() => setMessageModalOpen(true)}
                  className="flex items-center justify-center gap-2 p-2.5 rounded-lg border border-gray-200 hover:bg-gray-50 text-gray-700 text-sm transition-colors"
                >
                  <MessageSquare className="h-4 w-4 text-green-500" />
                  Mesaj/Not
                </button>
              </div>
            </div>

            {/* İLETİŞİM - Collapsible */}
            <details className="group">
              <summary className="flex items-center justify-between cursor-pointer text-[10px] font-semibold text-gray-500 uppercase py-2 border-t">
                <span className="flex items-center gap-1">
                  <Phone className="h-3 w-3" /> İletişim Bilgileri
                </span>
                <ChevronDown className="h-3 w-3 group-open:rotate-180 transition-transform" />
              </summary>
              <div className="pt-2 space-y-2">
                {selectedClient.email && (
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-gray-600">{selectedClient.email}</span>
                    <div className="flex gap-1">
                      <button onClick={() => copyToClipboard(selectedClient.email!, 'E-posta')} className="p-1 hover:bg-gray-100 rounded">
                        <Copy className="h-3 w-3 text-gray-400" />
                      </button>
                      <a href={`mailto:${selectedClient.email}`} className="p-1 hover:bg-gray-100 rounded">
                        <Mail className="h-3 w-3 text-gray-400" />
                      </a>
                    </div>
                  </div>
                )}
                {selectedClientAddress && (
                  <div className="text-sm text-gray-600">
                    <p>{selectedClientAddress}</p>
                  </div>
                )}
                {!selectedClient.email && !selectedClientAddress && (
                  <p className="text-xs text-gray-400 italic">İletişim bilgisi eksik</p>
                )}
              </div>
            </details>
          </div>
        )}
      </Drawer>

      {/* MASRAF TALEBİ MODAL */}
      {caseData && (
        <ExpenseRequestModal
          isOpen={expenseModalOpen}
          onClose={() => {
            setExpenseModalOpen(false);
            setExpensePackageCode('');
          }}
          caseId={caseData.id}
          clientId={expenseClientId}
          clientName={expenseClientName}
          targetClients={(caseData.caseClients || [])
            .filter(row => ['ALACAKLI', 'ORTAK_ALACAKLI'].includes(row.role ?? '') && row.client)
            .map(row => ({ clientId: row.client.id, name: row.client.displayName || row.client.name || 'Müvekkil' }))}
          caseFileNumber={caseData.fileNumber}
          executionFileNumber={caseData.executionFileNumber}
          initialPackageCode={expensePackageCode}
          onSuccess={() => {
            // Refresh case data or show success message
            fetchCase();
          }}
        />
      )}

      {caseData && nafakaMonthsOpen && (
        <NafakaMonthsDialog caseId={caseData.id} onClose={() => setNafakaMonthsOpen(false)} onChanged={refreshCollectionDependentViews} />
      )}

      {/* ALACAK KALEMİ MODAL */}
      {caseData && (
        <DueModal
          isOpen={dueModalOpen}
          onClose={() => { setDueModalOpen(false); setEditingDue(null); }}
          caseId={caseData.id}
          due={editingDue}
          onSuccess={refreshCollectionDependentViews}
          defaultCurrency={caseData.currency}
        />
      )}

      {/* ÖDEME/TAHSİLAT MODAL */}
      {caseData && (
        <CollectionModal
          isOpen={collectionModalOpen}
          onClose={() => { setCollectionModalOpen(false); setEditingCollection(null); }}
          caseId={caseData.id}
          collection={editingCollection}
          onSuccess={refreshCollectionDependentViews}
          debtors={caseData.debtors || []}
          defaultCurrency={caseData.currency}
          caseRateType={caseData.fxRateType}
          claimItems={caseData.claimItems}
        />
      )}

      {/* WP-1d-5-5: Hukuki Sorumlu Avukat kaydı değişikliği modalı (ADMIN-only; mevcut backend endpoint). */}
      {caseData && (
        <LegalResponsibleLawyerModal
          isOpen={legalResponsibleModalOpen}
          onClose={() => setLegalResponsibleModalOpen(false)}
          caseId={caseData.id}
          lawyers={caseData.lawyers || []}
          initialLawyerId={legalResponsibleInitialLawyerId}
          onSuccess={refreshResponsibilityPanels}
        />
      )}

      {/* F03-B2: DOSYADAN GÖREV OLUŞTURMA */}
      {caseData && caseData.id === params.id && taskCreateScope === taskScope && (
        <CaseTaskCreateModal
          caseId={caseData.id}
          caseLabel={caseData.fileNumber || undefined}
          onClose={() => setTaskCreateScope(null)}
          onCreated={fetchCaseTasks}
        />
      )}
      {caseData && caseData.id === params.id && cancelTask && (
        <CaseTaskCancelModal
          key={cancelTask.id}
          taskId={cancelTask.id}
          title={cancelTask.title}
          onClose={() => setCancelTaskId(null)}
          onCancelled={() => {
            setCancelTaskId(null);
            setTaskActionError(null);
            setTaskActionNotice("Görev iptal edildi.");
            setTaskList({ scope: taskScope, rows: caseTasks.filter(row => row.id !== cancelTask.id) });
            void fetchCaseTasks();
          }}
        />
      )}

      {/* MESAJ GÖNDER MODAL */}
      {caseData && selectedClient && (
        <SendMessageModal
          isOpen={messageModalOpen}
          onClose={() => setMessageModalOpen(false)}
          recipientType="CLIENT"
          recipientId={selectedClient.id}
          recipientName={selectedClient.displayName || selectedClient.name}
          recipientEmail={selectedClient.email}
          recipientPhone={selectedClient.phone}
          caseId={caseData.id}
          caseFileNumber={caseData.fileNumber}
          executionFileNumber={caseData.executionFileNumber}
          executionOfficeName={caseData.executionOffice?.name}
          onSuccess={() => {
            setClientDrawerOpen(false);
            fetchCase();
          }}
        />
      )}

      {/* EKİP EKLEME MODAL */}
      {teamModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/40" onClick={() => setTeamModalOpen(false)} />
          <div className="relative bg-white rounded-xl shadow-2xl w-full max-w-md mx-4 max-h-[80vh] overflow-hidden flex flex-col">
            {/* Header */}
            <div className="px-5 py-4 border-b bg-gradient-to-r from-blue-50 to-indigo-50">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-lg font-semibold text-gray-900">Dosya Ekibine Ekle</h2>
                  <p className="text-sm text-gray-500 mt-0.5">Avukat veya personel seçin</p>
                </div>
                <button onClick={() => setTeamModalOpen(false)} className="p-1.5 hover:bg-gray-100 rounded-lg">
                  <X className="h-5 w-5 text-gray-500" />
                </button>
              </div>
              
              {/* Tab Seçimi */}
              <div className="flex gap-2 mt-3">
                <button
                  onClick={() => setTeamModalTab('lawyers')}
                  className={`flex-1 py-2 px-3 text-sm rounded-lg border transition-colors ${
                    teamModalTab === 'lawyers'
                      ? "bg-blue-50 border-blue-300 text-blue-800"
                      : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
                  }`}
                >
                  <User className="h-4 w-4 inline mr-1.5" />
                  Avukatlar ({availableLawyers.length})
                </button>
                <button
                  onClick={() => setTeamModalTab('staff')}
                  className={`flex-1 py-2 px-3 text-sm rounded-lg border transition-colors ${
                    teamModalTab === 'staff'
                      ? "bg-purple-50 border-purple-300 text-purple-800"
                      : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
                  }`}
                >
                  <Users className="h-4 w-4 inline mr-1.5" />
                  Personel ({availableStaff.length})
                </button>
              </div>
            </div>

            {/* Content */}
            <div className="flex-1 overflow-y-auto p-4">
              {teamModalTab === 'lawyers' ? (
                <div className="space-y-2">
                  {teamOptionsLoadError && availableLawyers.length === 0 ? (
                    // WSMR-A4z: okuma HATASI "Eklenebilecek avukat yok" ile AYNI UI DEGILDIR.
                    <div className="text-center py-8" role="alert">
                      <p className="text-sm text-red-600 font-medium">{teamOptionsLoadError}</p>
                      <button type="button" onClick={loadTeamOptions} className="mt-2 text-sm text-primary underline hover:no-underline">
                        Tekrar dene
                      </button>
                    </div>
                  ) : availableLawyers.length === 0 ? (
                    <p className="text-center text-gray-500 py-8">Eklenebilecek avukat yok</p>
                  ) : (
                    availableLawyers.map((lawyer: any) => {
                      const rankLabel = lawyer.lawyerRank === 'PARTNER' ? 'Ortak' : 
                                       lawyer.lawyerRank === 'MANAGER' ? 'Yönetici' : 
                                       lawyer.lawyerRank === 'AUTHORIZED' ? 'Yetkili' : 
                                       lawyer.lawyerRank === 'INTERN' ? 'Stajyer' : 'Avukat';
                      const rankColor = lawyer.lawyerRank === 'PARTNER' ? 'bg-purple-100 text-purple-700' : 
                                       lawyer.lawyerRank === 'MANAGER' ? 'bg-blue-100 text-blue-700' : 
                                       lawyer.lawyerRank === 'AUTHORIZED' ? 'bg-green-100 text-green-700' : 
                                       lawyer.lawyerRank === 'INTERN' ? 'bg-orange-100 text-orange-700' :
                                       'bg-gray-100 text-gray-700';
                      return (
                        <div 
                          key={lawyer.id}
                          className="flex items-center justify-between p-3 border rounded-lg hover:bg-blue-50 transition-colors"
                        >
                          <div>
                            <p className="font-medium text-sm">Av. {lawyer.name} {lawyer.surname}</p>
                            <div className="flex items-center gap-2 mt-1">
                              <span className={`text-[10px] ${rankColor} px-1.5 py-0.5 rounded font-medium`}>{rankLabel}</span>
                              {lawyer.barNumber && <span className="text-[10px] text-gray-500">{lawyer.barNumber}</span>}
                            </div>
                          </div>
                          <button
                            onClick={() => handleAddLawyer(lawyer.id)}
                            disabled={addingTeamMember}
                            className="px-3 py-1.5 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 disabled:opacity-50"
                          >
                            {addingTeamMember ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Ekle'}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  {teamOptionsLoadError && availableStaff.length === 0 ? (
                    // WSMR-A4z: okuma HATASI "Eklenebilecek personel yok" ile AYNI UI DEGILDIR.
                    <div className="text-center py-8" role="alert">
                      <p className="text-sm text-red-600 font-medium">{teamOptionsLoadError}</p>
                      <button type="button" onClick={loadTeamOptions} className="mt-2 text-sm text-primary underline hover:no-underline">
                        Tekrar dene
                      </button>
                    </div>
                  ) : availableStaff.length === 0 ? (
                    <p className="text-center text-gray-500 py-8">Eklenebilecek personel yok</p>
                  ) : (
                    availableStaff.map((staff: any) => {
                      const typeLabel = staff.staffType === 'STAJYER' ? 'Stajyer' :
                                       staff.staffType === 'SEKRETER' ? 'Sekreter' :
                                       staff.staffType === 'MUHASEBE' ? 'Muhasebe' :
                                       staff.staffType === 'ARSIV' ? 'Arşiv' :
                                       staff.staffType || 'Personel';
                      return (
                        <div 
                          key={staff.id}
                          className="flex items-center justify-between p-3 border rounded-lg hover:bg-purple-50 transition-colors"
                        >
                          <div>
                            <p className="font-medium text-sm">{staff.firstName} {staff.lastName}</p>
                            <span className="text-[10px] bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded font-medium">{typeLabel}</span>
                          </div>
                          <button
                            onClick={() => handleAddStaff(staff.id)}
                            disabled={addingTeamMember}
                            className="px-3 py-1.5 bg-purple-600 text-white text-sm rounded-lg hover:bg-purple-700 disabled:opacity-50"
                          >
                            {addingTeamMember ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Ekle'}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="px-5 py-4 border-t bg-gray-50">
              <button
                onClick={() => setTeamModalOpen(false)}
                className="w-full py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-lg"
              >
                Kapat
              </button>
            </div>
          </div>
        </div>
      )}

      {/* BORÇLU DETAY DRAWER - Yeni FAZ 2 Drawer */}
      {caseData && selectedDebtor && (
        <DebtorDetailDrawer
          isOpen={debtorDrawerOpen}
          onClose={() => {
            setDebtorDrawerOpen(false);
            setSelectedDebtor(null);
            setSavedDateConflict(null);
          }}
          caseId={caseData.id}
          caseDebtorId={selectedDebtor.caseDebtorId}
          clientId={caseData.client?.id || caseData.caseClients?.[0]?.client?.id}
          clientEmail={caseData.client?.email || caseData.caseClients?.[0]?.client?.email}
          onUpdate={() => {
            fetchCaseDebtors();
            fetchCase();
            setTebligatRefreshKey((key) => key + 1);
          }}
          savedDateConflict={savedDateConflict}
          onSavedDateConflict={setSavedDateConflict}
        />
      )}

      {/* P3-2C-FE: guarded-edge confirm modalı (yalnız backend CONFIRM_REQUIRED dönerse görünür; flag OFF → null) */}
      {guardedStatusModal}
    </div>
  );
}

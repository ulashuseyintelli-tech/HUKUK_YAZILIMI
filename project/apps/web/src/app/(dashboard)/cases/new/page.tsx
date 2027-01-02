"use client";

import { NafakaMonthsForm } from "@/components/claim-item/NafakaMonthsForm";
import { claimInterestStart, nafakaClaimRaw, nafakaDueFields, type NafakaMonth } from "@/lib/nafaka-months";
import { instrumentCommissionDue } from "@/lib/instrument-commission";
import React, { type Dispatch, type SetStateAction, useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Loader2, Check, Plus, X, AlertTriangle, Calculator, TrendingUp, Receipt, Banknote, FileCheck, Calendar, XCircle, Info, Search, Users, Building2, Landmark, Edit2, Trash2, Phone, Mail, AlertCircle, Settings } from "lucide-react";
import { ProfessionalClaimItemForm } from "@/components/claim-item";
import { FxClaimFields } from "@/components/case/FxClaimFields";
import { EMPTY_FX_CLAIM, fxClaimGap, fxClaimPayload } from "@/lib/fx-claim";
import { assertCaseClaimDraftCurrencies, CASE_CLAIM_CURRENCY_MESSAGE } from "@/lib/case-claim-currency";
import { lawyerCreationReviewMessage } from "@/lib/office-lifecycle-api";
import { api } from "@/lib/api";
import { resolveApiBaseUrl } from "@/lib/api-base-url";
import { OpeningClaimPreviewCard } from "@/components/claim-item/opening/OpeningClaimPreviewCard";
import {
  buildOpeningClaimRequests,
  buildOpeningDueFields,
  describeOpeningClaimRequestsOutcome,
  formatOpeningClaimCreateError,
  openingRateScheduleError,
  listedItemOpeningChips,
  OPENING_DECLARATION_NOT_SENT_LABEL,
  type OpeningClaimPreviewDTO,
  type OpeningDueDeclaration,
  JUDGMENT_FEE_INTEREST_CHOICE_MESSAGE,
  judgmentFeeInterestUnchosen,
} from "@/lib/case-opening-claims";
import { OPENING_RATE_SCHEDULE_REMINDER } from "@/lib/claim-rate-records";
import { runMutation } from "@/lib/mutation-outcome";
import { toActionErrorMessage } from "@/lib/action-error";
import { readClientCreateResult, CLIENT_EXISTING_RETURNED_MESSAGE } from "@/lib/client-create-result";
import { withClientCreateContacts } from "@/lib/client-create-contacts";
import { documentedPresentmentDay, withoutCopiedPresentmentDay } from "@/lib/presentment-day";
import { unsavedInstrumentNotice } from "@/lib/unsaved-instrument-fields";
import { assertNafakaMonth, assertPresentmentDay, ClaimPresentmentDayError, buildCreateCaseDuesPayload, buildClaimDocumentFields, claimDescriptionOrUndefined, claimKalemTuruLabel, ClaimKalemTuruValidationError, mapClaimKalemTuruToDueType, flattenNestedYanAlacaklarRaws, formatCaseDueValidationError, formatCaseCreateAdmissionError } from "@/lib/case-due-payload";
import { buildUiInterestWriteIntent, InterestSelectionError, type InterestTypeCode as UiInterestTypeCode } from "@/lib/interest-type-resolver";
import { aggregateListedClaimItems } from "@/lib/case-claim-live-aggregate";
import { isPoaDuplicateSuppressed, hasPoaInput, buildPoaCreatePayload, stripPoaFields, poaCreateFailureMessage } from "@/lib/poa-ux";
// OWN-12 ADIM C: uc muvekkil formunun ORTAK alan modeli.
import { applyScannedClientFields, emptyClientSharedFormFields } from "@/lib/client-form-fields";
import { buildWizardClientEditPayload, readWizardClientEditDetail, seedWizardClientEditForm, wizardClientEditErrorMessage, wizardClientMaskedFieldsMessage, type WizardClientEditForm } from "@/lib/client-wizard-edit";
import { clientIdentityNo, clientResolvedAddress, partyIdentityFields } from "@/lib/client-display";
import { resolveLawyerIdsFromScan } from "@/lib/lawyer-match";
import { buildStaffPayload } from "@/lib/case-staff-payload";
import { CASE_STAFF_ROLE_OPTIONS, CASE_STAFF_ROLE_GROUP_LABEL, CASE_STAFF_ROLE_HELP_TEXT, normalizeCaseStaffRole } from "@/lib/case-staff-role";
import { FormMetadata, SubFormMetadata, FormCategory } from "@/types/form-metadata";
import { WizardAnswers } from "@/types/wizard";
import { formMetadata, filterFormsByCategory } from "@/config/form-metadata";
import { shouldShowLookupBanner, lookupBannerMessage, formToTakipTuruCode } from "./lookup-ui";
import { FormWizard } from "@/components/case/FormWizard";
import { CaseWizard } from "@/components/case/CaseWizard";
import { ResponsibleCandidateSelect, buildAssignBody, type ResponsibleSelection } from "@/components/case/responsible-candidate-select";
import { IlamsizWizard } from "@/components/case/IlamsizWizard";
import { KambiyoWizard } from "@/components/case/KambiyoWizard";
import { CategoryFilter } from "@/components/case/CategoryFilter";
import { FormCard } from "@/components/case/FormCard";
import { FormDetailModal } from "@/components/case/FormDetailModal";
import { FrequentForms } from "@/components/case/FrequentForms";
import { RecentForms } from "@/components/case/RecentForms";
import { DocumentSourceSelector, DocumentSourceType, ClassificationResult, PoaScanResult } from "@/components/case/DocumentSourceSelector";
import { WizardResultCard } from "@/components/case/WizardResultCard";
import { PoaScannerWizard } from "@/components/client/PoaScannerWizard";
import { DebtorStep } from "@/components/debtor";
import { selectedInstrumentsToPayload, routeClaimRawsForManualInstruments, CaseInstrumentPayload, INSTRUMENT_TYPE_LABELS } from "@/components/debtor/ocr-instrument";
import {
  aggregateOcrInstruments,
  findOcrDuplicateOfClaimRaw,
  ocrDuplicateMessage,
  ocrInstrumentsOf,
} from "@/lib/wizard-ocr-instruments";
import {
  OCR_DIGER_CLAIM_KINDS,
  claimKindForOcrDraft,
  claimRawFromOcrDraft,
  duplicateFaturaMessage,
  findDuplicateFaturaIndex,
  isOcrDraftPending,
  OCR_SEEDED_ITEM_NOT_ADDED_MESSAGE,
  mergeOcrClaimDrafts,
  ocrClaimDraftFromDebtInfo,
  ocrDraftCurrencyConflict,
  ocrDraftCurrencyConflictMessage,
  ocrDraftDocumentLabel,
  ocrKdvFieldsForDue,
  pendingOcrClaimDrafts,
  pendingOcrDraftsMessage,
  pendingOcrDraftsNotice,
  sanitizeOcrClaimDrafts,
  splitDetectedInstruments,
  type OcrClaimDraft,
} from "@/lib/wizard-ocr-claim-drafts";
import { FEATURE_FLAGS } from "@/lib/config/feature-flags";
import {
  buildCheckPenaltyFormationPayload,
  CHECK_PENALTY_DRAFT_NOTICE,
  describeCheckPenaltyFormationOutcome,
  isCheckPenaltyFormationAvailable,
  CHECK_PENALTY_FORMATION_UNAVAILABLE_NOTICE,
  CHECK_PENALTY_FORMATION_INCOMPLETE_NOTICE,
  CHECK_PENALTY_FORMATION_NOT_SENT_NOTICE,
  buildCaseOpenCekPreviewRequest,
  previewRequestKey,
  sanitizeAvalTargets,
  type CekFormationPreviewResult,
  type ShownCekFormationPreview,
  hasBouncedCheckItem,
  newCheckPenaltyFormationKey,
} from "@/lib/check-penalty-formation";
import { describeOpeningExpenseOutcome } from "@/lib/opening-expense-status";
import { foreignCurrencyExpenseConfirmCopy, wizardDraftForeignCurrencies } from "@/lib/wizard-expense-confirm";
import { CaseDebtor } from "@/types/debtor";
import { PeriodSelector } from "@/components/case/PeriodSelector";
import { useFormHistory } from "@/hooks/useFormHistory";
import { useUserSettings } from "@/lib/user-settings";
import { useAuth } from "@/lib/auth-context";
import {
  clearCaseWizardDraftState,
  loadCaseWizardDraftState,
  sanitizeCaseDebtorsForSubmit,
  saveCaseWizardDraftState,
} from "@/lib/case-wizard-draft";
import { draftDebtorOf, freshlySavedDebtors, withSavedDebtors } from "@/lib/draft-debtors";
import { caseDebtorIdentityFields, formatCaseDebtorNotFoundError } from "@/lib/debtor-identity-ref";
import {
  CASE_FORM_SELECTION_MISSING_MESSAGE,
  restoreCaseWizardFormSelection,
  serializeCaseWizardFormSelection,
} from "@/lib/case-wizard-form-selection";
import {
  consumeNewStartParam,
  isResponsibleStillCandidate,
  resolveFileNumberOnReopen,
  restoreResponsibleSelection,
} from "@/lib/case-wizard-reopen";
import { usePreSubmitValidation } from "@/hooks/useValidation";
import { ValidationError } from "@/lib/api";
import { linkLimitationWarnings, uncheckedLimitationInput } from "@/components/limitation/limitation-warnings";
import { useLimitationCheck, LimitationCheckResult } from "@/hooks/useLimitationCheck";
import { LimitationWarningModal, LimitationBanner } from "@/components/limitation/LimitationWarningModal";
import { isCalendarDay, turkeyToday } from "@/lib/turkey-calendar";

const steps = [
  { id: 0, title: "Form Seçimi", icon: "📋" },
  { id: 1, title: "Takip Bilgileri", icon: "📝" },
  { id: 2, title: "Avukatlar", icon: "👨‍⚖️" },
  { id: 3, title: "Müvekkiller", icon: "👥" },
  { id: 4, title: "Borçlular", icon: "💰" },
  { id: 5, title: "Alacak Kalemleri", icon: "💵" },
];

// Kalem türü etiketleri
const KALEM_TURU_LABELS: Record<string, string> = {
  ASIL_ALACAK: "Asıl Alacak",
  CEK: "Çek Alacağı",
  SENET: "Senet / Bono Alacağı",
  FATURA: "Fatura Alacağı",
  KIRA: "Kira Alacağı",
  ILAM: "İlam Alacağı",
  NAFAKA: "Nafaka",
  ISLEMIS_FAIZ: "İşlemiş Faiz",
  CEK_TAZMINATI: "Çek Tazminatı",
  KOMISYON: "Komisyon",
  IHTIYATI_HACIZ_HARCI: "İhtiyati Haciz Harcı",
  IHTIYATI_VEKALET: "İhtiyati Haciz Vekalet Ücreti",
  VEKALET_UCRETI: "Vekalet Ücreti",
  KDV: "KDV",
  BSMV: "BSMV",
  KKDF: "KKDF",
  DIGER: "Diğer",
};

interface Lawyer { 
  id?: string; 
  name: string; 
  surname: string; 
  displayName?: string; // Unvan Ad Soyad (backend'den gelir)
  title?: string; // Unvan/Sıfat (Av., Stj. Av., Huk. Müş., vb.)
  // Kimlik Bilgileri
  tckn?: string; // TC Kimlik No (zorunlu)
  gender?: "E" | "K" | "D"; // Cinsiyet
  // Mesleki Bilgiler
  barNumber?: string; // Baro Sicil No
  barCity?: string; // Kayıtlı Baro
  tbbNo?: string; // TBB No
  lawyerType?: "BARO" | "KURUM" | "SOZLESMELI"; // Vekil Tipi
  // Vergi Bilgileri
  vergiDairesi?: string; // Vergi Dairesi
  vergiNo?: string; // Vergi No (zorunlu)
  // İletişim
  phone?: string;
  email?: string;
  address?: string;
  city?: string;
  district?: string;
  // Banka Bilgileri
  bankName?: string;
  iban?: string;
  // Statü
  isInHouseCounsel?: boolean; // Kurum Avukatı
  isEmployee?: boolean; // Sigortalı (SSK'lı)
  // Sistem alanları
  role?: "OWNER" | "PARTNER" | "EMPLOYEE" | "INTERN";
  canSign: boolean; 
  isDefaultForNewCases?: boolean;
  isNew?: boolean; 
  isResponsible?: boolean; // Bu dosyada sorumlu mu
  hasSignatureAuthority?: boolean; // Bu dosyada imza yetkisi
}
interface Party { id?: string; type: "INDIVIDUAL" | "COMPANY"; name: string; identityNo?: string; taxOffice?: string; phone?: string; email?: string; address?: string; isNew?: boolean; }
interface ExecutionOffice { id: string; name: string; city: string; district?: string; uyapCode?: string; taxNumber?: string; bankName?: string; branchName?: string; iban?: string; }
interface DueItem { 
  type: "PRINCIPAL" | "INTEREST" | "EXPENSE" | "VEKALET_UCRETI" | "HARC" | "TAZMINAT" | "CEZAI_SART" | "NAFAKA" | "KIRA" | "AIDAT" | "KOMISYON" | "PRIM" | "OTHER" | "YARGILAMA_GIDERI";
  description: string; 
  amount: string; 
  dueDate: string;
  // Faiz hesaplama için ek alanlar
  interestType?: "YASAL" | "TICARI" | "SABIT" | null;
  interestTypeCode?: string | null;
  interestRate?: number | null;
  interestAccrualStatus?: "NO_INTEREST" | "UNKNOWN";
  noInterestReason?: string;
  interestAmount?: number;
  interestStartDate?: string;
  interestEndDate?: string;
  // FATURA (G2b): scan-only fatura → Due belge/KDV metadata (backend G2a → ClaimItem)
  sourceDocumentNo?: string;
  sourceDocumentType?: string;
  hasKdv?: boolean;
  kdvRate?: number;
  kdvAmount?: number;
  // PR-2c-2: belge-özel alanlar (FATURA/İLAM/KİRA) → backend DueDto (PR-2c-1) → ClaimItem
  issueDate?: string;
  ilamMahkeme?: string;
  ilamEsasNo?: string;
  ilamKararNo?: string;
  kiraDonemBaslangic?: string;
  kiraDonemBitis?: string;
  // Açılış beyanları: vekâlet ücreti kaynağı + ilam kesinleşme tarihi açılışta kaleme yazılır; `opening` GEÇİCİDİR
  // ("faiz işler" beyanı + sorumluluk seçimi) ve due gövdesiyle gönderilmez (bkz. buildOpeningClaimRequests).
  attorneyFeeBasis?: "JUDGMENT_AWARDED" | "ENFORCEMENT_TARIFF";
  commissionBasis?: "KAMBIYO_SENEDI" | "DIGER";
  nafakaPeriodKey?: string;
  ilamKesinlesmeTarihi?: string;
  opening?: OpeningDueDeclaration;
}

// ── PR-2a (CLAIM-ITEM-WIZARD-2a): çok-kalemli alacak girişi ──────────────────
// claimDraftItems[] = sihirbazda kullanıcının yönettiği alacak kalemleri listesi.
// `raw` = ProfessionalClaimItemForm'un onItemsChange ile verdiği kalem (AlacakKalemi
// + ilamYanAlacaklar + hesapOzeti). dues[] bu listeden buildDuesFromClaimItem köprüsüyle
// türetilir; createCase sözleşmesi (dues[]) DEĞİŞMEZ. Kambiyo/instruments[] PR-2a'da DOKUNULMAZ.
interface ClaimDraftItem {
  id: string;
  raw: any;
}

function genClaimDraftItemId(): string {
  return `cdi_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

// PR-2a eski-draft guard: PR-2a ÖNCESİ draft'larda claimDraftItems yok, yalnız dues var.
// Kaybı önlemek için her Due'yu BİREBİR koruyan minimal bir claimDraftItem'a sarar
// (__legacyDue passthrough; buildDuesFromClaimItem onu aynen geri verir). Belge-özel
// metadata ÜRETİLMEZ — yalnız mevcut dues korunur (silent boş gönderme engellenir).
function hydrateClaimDraftItemsFromDues(dues: DueItem[]): ClaimDraftItem[] {
  return dues.map((due) => ({
    id: genClaimDraftItemId(),
    raw: {
      __legacyDue: due,
      kalemTuru: 'ASIL_ALACAK',
      bakiyeTutar: parseFloat(due.amount) || 0,
      vadeTarihi: due.dueDate,
      currency: 'TRY',
    },
  }));
}

/** Büro avukatından dosya seçimi. Taslak tarayıcıda saklandığı için yalnız seçimde kullanılan alanlar alınır. */
function selectedLawyerOf(l: any, isResponsible: boolean) {
  return {
    id: l.id,
    name: l.name,
    surname: l.surname,
    displayName: l.displayName,
    title: l.title,
    barNumber: l.barNumber,
    barCity: l.barCity,
    role: l.role,
    canSign: l.canSign || false,
    isNew: false,
    isResponsible,
    hasSignatureAuthority: l.canSign || false,
  };
}

/** Listede gösterilen kalem adı. Türü tanınmayan kalem eklenemez ve gönderilemez; eski taslakta varsa adı yazılmaz. */
function claimItemKalemLabel(kalemTuru?: string): string {
  try {
    return claimKalemTuruLabel(kalemTuru);
  } catch {
    return 'Tür seçilmedi';
  }
}

// Tek bir alacak kalemini (form çıktısı) DueItem[]'a çevirir — MEVCUT KÖPRÜ.
// (Eski onItemsChange mantığının BİREBİR aynısı; tek-kalem → çok-kalem refactor'unda
// tekrar kullanılabilir saf fonksiyona çıkarıldı.) Çek kimliği persist EDİLMEZ (PR-2a kapsamı:
// yalnız dayanaklı ibrazTarihi → interestStartDate). startDate = caseData.startDate.
// `openingDebtorIds`: dosyanın o anki borçluları (kişi kimliği) — açılış sorumluluk seçimindeki taraflar bununla süzülür.
function buildDuesFromClaimItem(item: any, startDate: string, openingDebtorIds: readonly string[] = []): DueItem[] {
  const newDues: DueItem[] = [];
  if (!item) return newDues;
  // PR-2a eski-draft guard: hydrate edilmiş legacy Due passthrough → BİREBİR korunur
  // (type/amount/description/dueDate/interest), normal köprü mantığına girmeden.
  if (item.__legacyDue) return [item.__legacyDue as DueItem];
  const kalemTuru = item.kalemTuru as string;
  assertPresentmentDay(item);
  assertNafakaMonth(item);

  // 1. Ana Alacak Kalemi
  if (item.bakiyeTutar && item.bakiyeTutar > 0) {
    // PR-i1: fer'i/masraf kalemTuru → doğru DueType; bilinmeyen/boş değer fail-closed.
    const anaDueType = mapClaimKalemTuruToDueType(kalemTuru);
    const interestIntent = anaDueType === 'INTEREST'
      ? null
      : buildUiInterestWriteIntent(
          item.takipOncesiFaiz as UiInterestTypeCode,
          item.faizOrani,
          item.faizsizGerekce,
          item.takipSonrasiFaiz as UiInterestTypeCode | undefined,
        );
    // Açılış beyanları: yalnız kullanıcının açıkça girdiği bilgi. "Faiz işler" beyanı varsa kaleme açılışta faiz
    // başlangıç / bitiş tarihi YAZILMAZ (beyan edilen başlangıç onaya gider; onay beklenirken başka tarih hesaba girmesin).
    const opening = buildOpeningDueFields(item, { debtorIds: openingDebtorIds, interestIsNone: item.takipOncesiFaiz === "YOK" });
    newDues.push({
      type: anaDueType,
      description: claimKalemTuruLabel(kalemTuru),
      amount: item.bakiyeTutar.toString(),
      dueDate: item.vadeTarihi || startDate,
      interestType: interestIntent?.interestType,
      interestTypeCode: interestIntent?.interestTypeCode,
      interestRate: interestIntent?.interestRate,
      interestAccrualStatus: interestIntent?.interestAccrualStatus,
      noInterestReason: interestIntent?.noInterestReason,
      interestAmount: 0,
      interestStartDate: opening.omitInterestDates || item.takipOncesiFaiz === "YOK" // faizsiz kaleme faiz tarihi yazılmaz
        ? undefined
        // S41: çekte başlangıç yalnız dayanaklı ibraz günüdür; yoksa boş kalır ve faiz hesaplanmaz
        : kalemTuru === 'CEK'
          ? documentedPresentmentDay(item.cekBilgileri)
          : claimInterestStart(item),
      interestEndDate: opening.omitInterestDates || item.takipOncesiFaiz === "YOK" ? undefined : startDate,
      // PR-2c-2: belge-özel alanlar (FATURA/İLAM/KİRA) → PRINCIPAL due (kambiyo-dışı; CEK/SENET → {})
      ...buildClaimDocumentFields(item),
      // K3-L KP-8: taramadan gelen fatura KDV bilgisi — yalnız kalem tutarı taramadaki tutarla aynı kaldıysa
      ...ocrKdvFieldsForDue(item),
      // S27: aylık nafakanın ay anahtarı ve adı
      ...nafakaDueFields(item),
      // Açılış beyanları: ilamdan doğan fer'i kalemin ilam bilgisi, kesinleşme tarihi, vekâlet ücreti kaynağı
      ...(opening.sourceDocumentType ? { sourceDocumentType: opening.sourceDocumentType } : {}),
      ...(opening.ilamMahkeme ? { ilamMahkeme: opening.ilamMahkeme } : {}),
      ...(opening.ilamEsasNo ? { ilamEsasNo: opening.ilamEsasNo } : {}),
      ...(opening.ilamKararNo ? { ilamKararNo: opening.ilamKararNo } : {}),
      ...(opening.issueDate ? { issueDate: opening.issueDate } : {}),
      ...(opening.ilamKesinlesmeTarihi ? { ilamKesinlesmeTarihi: opening.ilamKesinlesmeTarihi } : {}),
      ...(opening.attorneyFeeBasis ? { attorneyFeeBasis: opening.attorneyFeeBasis } : {}),
      ...(opening.opening ? { opening: opening.opening } : {}),
    });
  }

  // 2. İlamlı Takip Yan Alacakları — PR-i3: LEGACY/DEFANSİF. Yeni UI nested ÜRETMEZ (kaldırıldı);
  // eski draft'lar restore'da flattenNestedYanAlacaklarRaws ile düzleştirilir (parent.ilamYanAlacaklar
  // temizlenir → bu dal fire ETMEZ). Yalnız göç-dışı residual veri için güvenlik ağı (Due kaybı yok).
  if (item.ilamYanAlacaklar && Array.isArray(item.ilamYanAlacaklar)) {
    item.ilamYanAlacaklar.forEach((yan: { tur: string; tutar: number; aciklama: string }) => {
      if (yan.tutar > 0) {
        let yanDueType: DueItem['type'] = 'PRINCIPAL';
        let yanLabel = yan.aciklama;
        if (yan.tur === 'ILAM_YARGILAMA_GIDERI') {
          // Yargılama gideri kendi türüne gider (EXPENSE = motor için tebligat masrafı; owner 12.11.2026).
          yanDueType = 'YARGILAMA_GIDERI';
          yanLabel = 'Yargılama Giderleri';
        } else if (yan.tur === 'ILAM_VEKALET_UCRETI') {
          yanDueType = 'VEKALET_UCRETI';
          yanLabel = 'Karşı Taraf Vekalet Ücreti';
        } else if (yan.tur === 'ILAM_ISLEMIS_FAIZ') {
          yanDueType = 'INTEREST';
          yanLabel = 'İşlemiş Faiz (Dava-İlam Arası)';
        }
        newDues.push({
          type: yanDueType,
          description: yanLabel,
          amount: yan.tutar.toString(),
          dueDate: item.vadeTarihi || startDate,
          interestType: yanDueType === 'INTEREST' ? undefined : 'YASAL',
          interestTypeCode: yanDueType === 'INTEREST' ? undefined : 'LEGAL_3095',
          interestRate: null,
          interestAccrualStatus: yanDueType === 'INTEREST' ? undefined : 'UNKNOWN',
          interestAmount: 0,
          interestStartDate: item.vadeTarihi,
          interestEndDate: startDate,
        });
      }
    });
  }

  return newDues;
}

// ── PR-2b-2: kambiyo (CEK/SENET) routing — tek karar routeClaimRawsForManualInstruments (ocr-instrument, saf+testable) ──
// Flag ON: TAM kambiyo → instruments[] (source:MANUAL), dues'a DEĞİL (K1); eksik kambiyo → dues fallback.
// Flag OFF: hepsi dues (PR-2a).
function claimItemsToDues(
  items: ClaimDraftItem[],
  startDate: string,
  manualInstrumentsEnabled: boolean,
  openingDebtorIds: readonly string[] = [],
): DueItem[] {
  // Batch preflight: legacy passthrough veya instrument routing dahil hiçbir dal invalid
  // classification'ı mapper'dan kaçıramaz. Tek invalid item bütün submit'i durdurur.
  for (const item of items) {
    mapClaimKalemTuruToDueType(item.raw?.kalemTuru);
  }
  const { remainingForDues } = routeClaimRawsForManualInstruments(items.map(ci => ci.raw), manualInstrumentsEnabled);
  // S25: istenen kambiyo komisyonu, çek / senet evrak olarak gitse de dosyaya kendi kalemiyle yazılır (sona eklenir: sıra değişmez)
  const komisyonlar = items.flatMap(ci => (ci.raw?.__legacyDue ? [] : instrumentCommissionDue(ci.raw, startDate) ?? []));
  return [...remainingForDues.flatMap(raw => buildDuesFromClaimItem(raw, startDate, openingDebtorIds)), ...komisyonlar];
}

// Açılış önizlemesi isteği (SAF): dosya açılış isteğiyle AYNI kalem ve beyan kurucularını kullanır; sunucunun önizleme
// özeti bu girdiye bağlıdır. İstek metni aynı zamanda "gösterilen önizleme güncel mi" anahtarıdır.
function buildOpeningPreviewRequest(duesList: DueItem[], currency: string, debtorIds: readonly string[]) {
  const openingClaimRequests = buildOpeningClaimRequests(duesList);
  return {
    currency: currency || "TRY",
    dues: buildCreateCaseDuesPayload(duesList),
    caseDebtors: debtorIds.map((debtorId) => ({ debtorId })),
    ...(openingClaimRequests ? { openingClaimRequests } : {}),
  };
}

// Evrak kaydına (çek / senet) yönlenen kalem alacak kalemi satırı (due) üretmez; açılış beyanı sıra numarasına bağlanamaz.
const openingUnavailableReason = (kalemTuru: string): string | null =>
  FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS && (kalemTuru === "CEK" || kalemTuru === "SENET")
    ? "Çek / senet kalemi evrak kaydı olarak açılır. Bu kalemde faiz beyanı ve borçlu sorumluluğu seçimi dosya açıldıktan sonra Alacak Kalemleri bölümünden yapılır."
    : null;

function claimItemsToManualInstruments(items: ClaimDraftItem[], manualInstrumentsEnabled: boolean): CaseInstrumentPayload[] {
  return routeClaimRawsForManualInstruments(items.map(ci => ci.raw), manualInstrumentsEnabled).manualInstruments;
}

interface LookupItem { id: string; code: string; name: string; description?: string; color?: string; uyapCode?: string; sortOrder: number; }
interface TakipTuruItem extends LookupItem { defaultMahiyetTipiId?: string; }
interface Lookups { takipTuru: TakipTuruItem[]; asama: LookupItem[]; risk: LookupItem[]; durumEtiketi: LookupItem[]; mahiyetTipi: LookupItem[]; }

export default function NewCasePage() {
  const router = useRouter();
  const { recordUsage, recentForms, frequentForms } = useFormHistory();
  const { settings, loaded: settingsLoaded } = useUserSettings();
  const { user, tenant, loading: authLoading } = useAuth();
  const wizardTenantId = tenant?.id || user?.tenantId || null;
  const wizardUserId = user?.id || null;
  const { errors: validationErrors, warnings: validationWarnings, validateCaseCreation, clearValidation, hasErrors: hasValidationErrors } = usePreSubmitValidation();
  const { checkLimitation, result: limitationResult, logRisk } = useLimitationCheck();
  const [currentStep, setCurrentStep] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showValidationPanel, setShowValidationPanel] = useState(false);
  const [showLimitationModal, setShowLimitationModal] = useState(false);
  const [limitationCheckResult, setLimitationCheckResult] = useState<LimitationCheckResult | null>(null);
  const [showWizard, setShowWizard] = useState(true);
  const [showDocumentSelector, setShowDocumentSelector] = useState(true);
  const [documentSource, setDocumentSource] = useState<DocumentSourceType>(null);
  const [lastWizardStep, setLastWizardStep] = useState<number>(1); // Wizard'ın son kaldığı adım
  const [wizardAnswersCache, setWizardAnswersCache] = useState<{ isKira: boolean | null }>({ isKira: null }); // Wizard cevapları
  const [ocrResult, setOcrResult] = useState<ClassificationResult | null>(null);
  const [wizardResult, setWizardResult] = useState<{
    subCategory: "GENEL" | "NAFAKA" | "DOVIZ"; currency: string; interestRateType: string;
    interestDescription: string; recommendation: string; explanation: string;
  } | null>(null);
  
  useEffect(() => {
    if (settingsLoaded) {
      setShowWizard(settings.showWizardOnNewCase);
      if (!settings.showWizardOnNewCase) setShowDocumentSelector(false);
      if (settings.defaultExecutionPath) setCaseData(prev => ({ ...prev, executionPath: settings.defaultExecutionPath }));
    }
  }, [settingsLoaded, settings.showWizardOnNewCase, settings.defaultExecutionPath]);

  const [wizardAnswers, setWizardAnswers] = useState<WizardAnswers | null>(null);
  const [recommendedForm, setRecommendedForm] = useState<FormMetadata | null>(null);
  const [selectedForm, setSelectedForm] = useState<FormMetadata | null>(null);
  const [selectedSubForm, setSelectedSubForm] = useState<SubFormMetadata | null>(null);
  // Takip formu bilinmeden (eski taslak / katalogda olmayan kod / adım atlama) dosya oluşturulmaz ve belge üretilmez;
  // seçim bu pencereden tamamlanır — adım, takip türü ve diğer taslak verileri DEĞİŞMEZ.
  const [showFormSelectionPicker, setShowFormSelectionPicker] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<FormCategory | "ALL">("ALL");
  const [detailModalForm, setDetailModalForm] = useState<FormMetadata | null>(null);
  const [existingLawyers, setExistingLawyers] = useState<any[]>([]);
  const [existingClients, setExistingClients] = useState<any[]>([]);
  const [existingDebtors, setExistingDebtors] = useState<any[]>([]);
  const [existingStaff, setExistingStaff] = useState<any[]>([]);
  const [selectedStaff, setSelectedStaff] = useState<any[]>([]);
  // PR-ASSIGN-2b: /staff listesi başarıyla yüklendi mi? Payload'da undefined-vs-[] ayrımı için
  // şart — yüklendiyse seçim DAİMA dizi (deselection korunur), yüklenmediyse undefined (default).
  const [staffListLoaded, setStaffListLoaded] = useState(false);
  const [teamTab, setTeamTab] = useState<"lawyers" | "staff">("lawyers");
  const [showNewClientModal, setShowNewClientModal] = useState(false);
  const [savingClient, setSavingClient] = useState(false);
  const [caseData, setCaseData] = useState({ 
    fileNumber: "", executionFileNumber: "", startDate: turkeyToday(), // K3-L KP-11: Türkiye takvimine göre bugün
    notes: "", executionPath: "HACIZ", executionOfficeId: "", uyapBirimKodu: "",
    caseStatus: "DERDEST", hasArticle4Request: false,
    subCategory: "GENEL" as "GENEL" | "NAFAKA" | "DOVIZ" | "CEK" | "SENET" | "FATURA" | "KIRA",
    currency: "TRY" as "TRY" | "USD" | "EUR" | "GBP" | "CHF",
    // K3-L KP-2 (owner kararı 2026-10-01): yeni dosyada faiz türü KULLANICI seçmeden atanmaz (sessiz YASAL yok). Belge/akış
    // önerisi ayrı tutulur; kullanıcı seçimi `interestTypeSelected` ile işaretlenir (taslakta ayırt edilir).
    interestType: "" as "" | "YASAL" | "TICARI" | "SABIT",
    interestTypeSuggestion: "" as "" | "YASAL" | "TICARI" | "SABIT", interestTypeSelected: false,
    nafakaStartDate: "", monthlyNafakaAmount: "",
    ...EMPTY_FX_CLAIM, // K-20: döviz talep biçimi ve kur günü kendiliğinden seçilmez
    // Yeni lookup alanları
    takipTuruId: "", asamaId: "", riskId: "", durumEtiketiId: "",
    mahiyetTipiId: "", mahiyetKodu: "",
    sorumluPersonelId: "", dahiliNot: "", muvekkilNotu: "",
  });
  const [executionOffices, setExecutionOffices] = useState<ExecutionOffice[]>([]);
  const [selectedCity, setSelectedCity] = useState("");
  const [detectedCity, setDetectedCity] = useState<string>(""); // Konum tespiti ile bulunan il
  const [lawyers, setLawyers] = useState<Lawyer[]>([]);
  const [creditors, setCreditors] = useState<Party[]>([]);
  const [debtors, setDebtors] = useState<Party[]>([]); // Eski format (geriye uyumluluk)
  const [caseDebtors, setCaseDebtors] = useState<CaseDebtor[]>([]); // Yeni format
  const [dues, setDues] = useState<DueItem[]>([]);
  const [instruments, setInstruments] = useState<CaseInstrumentPayload[]>([]); // PR-N4b: OCR kambiyo evrakları → createCase payload instruments[]
  // PR-2a: çok-kalemli alacak girişi. claimDraftItems[] tek otorite; dues[] bundan türetilir.
  const [claimDraftItems, setClaimDraftItems] = useState<ClaimDraftItem[]>([]);
  const [editingItemIndex, setEditingItemIndex] = useState<number | null>(null); // null = yeni kalem ekleme
  const [claimEditorKey, setClaimEditorKey] = useState(0); // editör formunu reset/yükle için remount anahtarı
  const [claimFormBuffer, setClaimFormBuffer] = useState<any | null>(null); // editördeki güncel (henüz eklenmemiş) kalem
  // K3-L KP-8: evrak taramasından gelen ve kullanıcı kararı bekleyen kayıtlar. Tarama kendiliğinden kalem / due
  // OLUŞTURMAZ; kalem yalnız kullanıcı kaydı formda inceleyip "Kalemi Listeye Ekle" dediğinde oluşur.
  const [ocrClaimDrafts, setOcrClaimDrafts] = useState<OcrClaimDraft[]>([]);
  const [ocrDraftKinds, setOcrDraftKinds] = useState<Record<string, string>>({}); // DİĞER belgede kullanıcının seçtiği kalem türü
  const [claimFormSeed, setClaimFormSeed] = useState<any | null>(null); // incelenmek üzere forma yüklenen tarama kaydı
  // K3-L KP-11: alacak kalemi hesabının hesap tarihi sayfa düzeyinde tutulur ve taslağa yazılır — taslak ya da kalem
  // editörü yeniden açıldığında kendi tarihi korunur (bugüne taşınmaz). Yeni hesapta varsayılan Türkiye takvimine göre bugün.
  const [hesapTarihi, setHesapTarihi] = useState<string>(() => turkeyToday());
  const [hesapTarihiNotice, setHesapTarihiNotice] = useState<string | null>(null);
  const handleHesapTarihiChange = useCallback((value: string) => {
    setHesapTarihi(value);
    setHesapTarihiNotice(null);
  }, []);
  // K3-L Faz 2b: çek tazminatı K3 onay talebi — yalnız kullanıcının AÇIK seçimiyle; anahtar taslakta saklanır (kararlı)
  const [checkPenaltyFormationRequested, setCheckPenaltyFormationRequested] = useState(false);
  const [checkPenaltyFormationKey, setCheckPenaltyFormationKey] = useState<string>(() => newCheckPenaltyFormationKey());
  const [lookups, setLookups] = useState<Lookups>({ takipTuru: [], asama: [], risk: [], durumEtiketi: [], mahiyetTipi: [] });
  const [lookupsLoadFailed, setLookupsLoadFailed] = useState(false); // PR-D: /lookups fetch hatası → açık uyarı banner'ı (boş veriden ayrı)
  
  // Vekalet kontrolü state'leri
  const [poaWarnings, setPoaWarnings] = useState<{ clientId: string; clientName: string; lawyerId: string; lawyerName: string; message: string; }[]>([]);
  
  // Masraf mail onay modalı
  const [showExpenseConfirmModal, setShowExpenseConfirmModal] = useState(false);
  // K3-L Faz 2b: masraf penceresi yolunda DOĞRULANAN dues/çek kaydı birebir gönderilir. Pencere yolu eskiden `dues`
  // durumunu kullanıyordu; manuel kambiyo kaydı kapalıyken kaydedilen taslak açıkken gönderilince çek bedeli hem
  // due hem çek kaydı olarak iki kez yazılıyordu (ölçüldü: aynı çek için iki PRINCIPAL kalem).
  const pendingSubmissionRef = useRef<{ dues: DueItem[]; manualInstruments: CaseInstrumentPayload[] } | null>(null);

  // K3-L Faz 2b (inceleme r2): talep YALNIZ kullanıcıya GÖSTERİLEN birleşik önizlemeyle (açılışta oluşacak TÜM çek
  // kayıtları + gönderilecek borçlular) açılır. Seçim, seçildiği andaki önizleme hash'ine bağlıdır; önizleme değişirse
  // (çek/borçlu/rol/lehine aval değişimi) seçim düşer, kullanıcı yeniden onaylar.
  const [shownCekPreview, setShownCekPreview] = useState<
    (ShownCekFormationPreview & { aciklama: string; tazminat: CekFormationPreviewResult["tazminat"] }) | null
  >(null);
  const [checkedCekPreviewHash, setCheckedCekPreviewHash] = useState<string | null>(null);
  const submitCaseDebtors = useMemo(
    () => sanitizeAvalTargets(sanitizeCaseDebtorsForSubmit(caseDebtors, existingDebtors.length > 0 ? (existingDebtors as any) : undefined)),
    [caseDebtors, existingDebtors],
  );
  const caseOpenInstruments = useMemo<CaseInstrumentPayload[]>(() => {
    if (!FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS) return instruments;
    try {
      return [...instruments, ...claimItemsToManualInstruments(claimDraftItems, true)];
    } catch {
      return instruments;
    }
  }, [instruments, claimDraftItems]);
  // Listeye alınmış asıl alacak (evraklar dahil); döviz karşılığı bununla karşılaştırılır
  const draftPrincipal = [...dues.filter((due) => due.type === "PRINCIPAL"), ...caseOpenInstruments].reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const cekFormationAvailable = isCheckPenaltyFormationAvailable({ instrumentsToCreate: caseOpenInstruments });
  const caseOpenCekPreviewRequest = useMemo(
    () => (cekFormationAvailable ? buildCaseOpenCekPreviewRequest(caseOpenInstruments, submitCaseDebtors) : null),
    [cekFormationAvailable, caseOpenInstruments, submitCaseDebtors],
  );
  const caseOpenCekPreviewKey = previewRequestKey(caseOpenCekPreviewRequest);
  useEffect(() => {
    if (!caseOpenCekPreviewRequest || !caseOpenCekPreviewKey) {
      setShownCekPreview(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const result = await api.previewCekFormation(caseOpenCekPreviewRequest);
        if (!cancelled) {
          setShownCekPreview({
            requestKey: caseOpenCekPreviewKey,
            durum: result.durum,
            previewHash: result.previewHash,
            aciklama: result.aciklama,
            tazminat: result.tazminat,
          });
        }
      } catch {
        if (!cancelled) {
          setShownCekPreview({
            requestKey: caseOpenCekPreviewKey,
            durum: "HATA",
            previewHash: "",
            aciklama: "Taslak tazminat önizlemesi alınamadı (sunucuya ulaşılamadı).",
            tazminat: null,
          });
        }
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [caseOpenCekPreviewKey, caseOpenCekPreviewRequest]);
  const cekPreviewCurrent =
    !!shownCekPreview && !!caseOpenCekPreviewKey && shownCekPreview.requestKey === caseOpenCekPreviewKey;
  // Seçenek kalkınca ya da gösterilen önizleme seçildiği andakinden farklılaşınca seçim DÜŞER (askıda kalmaz)
  useEffect(() => {
    if (!checkPenaltyFormationRequested) return;
    if (!cekFormationAvailable || (shownCekPreview && shownCekPreview.previewHash !== checkedCekPreviewHash)) {
      setCheckPenaltyFormationRequested(false);
    }
  }, [cekFormationAvailable, shownCekPreview, checkedCekPreviewHash, checkPenaltyFormationRequested]);
  // Borçlu adımında kaydedilen kart (ör. yeni eklenen adres) sayfanın listesine de işlenir; yoksa seçilen yeni adres
  // istekte "borçlunun adresi değil" sayılıp düşerdi.
  const handleCaseDebtorsChange: Dispatch<SetStateAction<CaseDebtor[]>> = (change) => {
    const saved = freshlySavedDebtors(caseDebtors, typeof change === "function" ? change(caseDebtors) : change);
    if (saved.length > 0) setExistingDebtors((known) => withSavedDebtors(known, saved));
    setCaseDebtors(change);
  };
  const claimFormCaseDebtors = useMemo(
    () => caseDebtors.map((cd) => ({ debtorId: cd.debtorId, role: cd.role, avalForDebtorId: cd.avalForDebtorId })),
    [caseDebtors],
  );
  // ── Açılış kalem beyanları (owner talimatı 2026-11-18) ────────────────────────────────────────────────────────────
  // Önizleme sunucuda hesaplanır ve kayıt oluşturmaz. Onaya gidecek beyan ("faiz işler" / sorumluluk seçimi) varsa dosya
  // yalnız GÖSTERİLEN güncel önizlemenin özetiyle açılır; girdi değiştiyse sunucu açılışı reddeder.
  const openingDebtorOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: Array<{ debtorId: string; name: string }> = [];
    for (const cd of submitCaseDebtors) {
      if (!cd.debtorId || seen.has(cd.debtorId)) continue;
      seen.add(cd.debtorId);
      const known = existingDebtors.find((d: any) => d.id === cd.debtorId);
      options.push({ debtorId: cd.debtorId, name: known?.displayName || known?.name || cd.debtor?.name || "" });
    }
    return options;
  }, [submitCaseDebtors, existingDebtors]);
  const openingDebtorIds = useMemo(() => submitCaseDebtors.map((cd) => cd.debtorId), [submitCaseDebtors]);
  const openingDebtorNames = useMemo(
    () => Object.fromEntries(openingDebtorOptions.map((option) => [option.debtorId, option.name])),
    [openingDebtorOptions],
  );
  // Gönderimle AYNI küme: listedeki kalemler + editörde bekleyen geçerli yeni kalem (gönderimde listeye alınır).
  const openingPreviewDues = useMemo<DueItem[] | null>(() => {
    const pendingRaw =
      editingItemIndex === null && claimFormBuffer && Number(claimFormBuffer.bakiyeTutar) > 0 && !claimFormBuffer.ocrDraftId
        ? claimFormBuffer
        : null;
    const items = pendingRaw ? [...claimDraftItems, { id: "__pending__", raw: pendingRaw }] : claimDraftItems;
    try {
      return claimItemsToDues(items, caseData.startDate, FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS, openingDebtorIds);
    } catch {
      return null; // tür seçilmemiş kalem: gönderim de aynı nedenle durur
    }
  }, [claimDraftItems, claimFormBuffer, editingItemIndex, caseData.startDate, openingDebtorIds]);
  const openingPreviewRequest = useMemo(
    () => (openingPreviewDues ? buildOpeningPreviewRequest(openingPreviewDues, caseData.currency, openingDebtorIds) : null),
    [openingPreviewDues, caseData.currency, openingDebtorIds],
  );
  const openingPreviewKey = openingPreviewRequest ? JSON.stringify(openingPreviewRequest) : "";
  const [openingPreview, setOpeningPreview] = useState<{ key: string; data: OpeningClaimPreviewDTO } | null>(null);
  const [openingPreviewError, setOpeningPreviewError] = useState<{ key: string; message: string } | null>(null);
  const [openingPreviewLoading, setOpeningPreviewLoading] = useState(false);
  const [openingPreviewNonce, setOpeningPreviewNonce] = useState(0);
  useEffect(() => {
    if (currentStep !== 5 || !openingPreviewRequest || openingPreviewRequest.dues.length === 0) {
      setOpeningPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setOpeningPreviewLoading(true);
    const timer = setTimeout(async () => {
      try {
        const data = await api.previewCaseOpeningClaims(openingPreviewRequest);
        if (!cancelled) {
          setOpeningPreview({ key: openingPreviewKey, data });
          setOpeningPreviewError(null);
        }
      } catch (err) {
        if (!cancelled) setOpeningPreviewError({ key: openingPreviewKey, message: toActionErrorMessage(err, "sunucuya ulaşılamadı.") });
      } finally {
        if (!cancelled) setOpeningPreviewLoading(false);
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- istek, anahtarıyla (metniyle) aynı içeriktir
  }, [currentStep, openingPreviewKey, openingPreviewNonce]);
  const openingPreviewCurrent = !!openingPreview && !!openingPreviewKey && openingPreview.key === openingPreviewKey;
  const openingHasDeclarations = !!openingPreviewRequest && "openingClaimRequests" in openingPreviewRequest;
  /**
   * Gönderim kapısı: onaya gidecek beyan varsa dosya yalnız gösterilen güncel ve uygulanabilir önizlemeyle açılır.
   * Engel varsa okunur metin, yoksa null. Beyan yoksa kapı uygulanmaz (açılış bugünkü gibidir).
   */
  const openingPreviewGate = (duesList: DueItem[]): string | null => {
    const rateError = openingRateScheduleError(duesList);
    if (rateError) return rateError;
    const declarations = buildOpeningClaimRequests(duesList);
    if (!declarations) return null;
    const key = JSON.stringify(buildOpeningPreviewRequest(duesList, caseData.currency, openingDebtorIds));
    if (!openingPreview || openingPreview.key !== key) {
      setOpeningPreviewNonce((n) => n + 1);
      return "Açılış önizlemesi güncel değil. Önizleme yenileniyor; faiz beyanlarını ve borçlu sorumluluğu seçimlerini önizlemede kontrol edip yeniden gönderin.";
    }
    if (!openingPreview.data.uygulanabilir) {
      return "Açılış beyanlarında düzeltilmesi gereken girdiler var; açılış önizlemesindeki uyarılara bakın.";
    }
    if (!openingPreview.data.secimYazmaAcik && (declarations.liabilitySelections?.length ?? 0) > 0) {
      return "Borçlu sorumluluğu seçimi bu ortamda kapalı. Seçimi kaldırıp yeniden gönderin; seçim dosya açıldıktan sonra yapılabilir.";
    }
    return null;
  };
  // Listedeki son kalem (düzenlenen kalem hariç): kullanıcı isterse beyanı oradan kopyalar.
  const openingCopySource = useMemo(() => {
    const candidates = claimDraftItems.filter((_, index) => index !== editingItemIndex);
    const last = candidates[candidates.length - 1]?.raw;
    if (!last || last.__legacyDue || (!last.acilisBeyani && !last.ilamBilgileri)) return null;
    return { label: claimItemKalemLabel(last.kalemTuru), kalemTuru: last.kalemTuru, acilisBeyani: last.acilisBeyani, ilamBilgileri: last.ilamBilgileri ?? null };
  }, [claimDraftItems, editingItemIndex]);
  const openingDeclarationsProp = useMemo(
    () => ({ debtors: openingDebtorOptions, unavailableReason: openingUnavailableReason, copySource: openingCopySource }),
    [openingDebtorOptions, openingCopySource],
  );
  // Kararlı referans: her render'da yeni fonksiyon, formun hesap döngüsünü (ve önizleme isteklerini) sonsuz tetikliyordu
  const handleClaimFormItemsChange = useCallback((items: any[]) => setClaimFormBuffer(items[0] ?? null), []);
  const [pendingSubmit, setPendingSubmit] = useState(false);
  const [checkingPoa, setCheckingPoa] = useState(false);
  const [users, setUsers] = useState<{ id: string; name: string; surname: string; role?: string; isActive?: boolean; }[]>([]);
  // M2-G3c: Dosya Sorumlusu = gerçek kişi (Lawyer/StaffMember) seçimi. Zorunlu; create sonrası PATCH ile yazılır.
  const [responsiblePerson, setResponsiblePerson] = useState<ResponsibleSelection | null>(null);
  const [draftLoaded, setDraftLoaded] = useState(false);
  // Son otomatik dosya no önerisi: taslaktaki değer buna eşitse kullanıcı değiştirmemiştir (yeniden açılışta tazelenir);
  // farklıysa elle girilmiştir ve EZİLMEZ. undefined = bu alanı taşımayan eski taslak. Bkz. lib/case-wizard-reopen.
  const draftAutoFileNumberRef = useRef<string | null | undefined>(undefined);
  const draftFileNumberRef = useRef<string>("");
  const [autoFileNumber, setAutoFileNumber] = useState<string | null>(null);
  // Taslaktan geri yüklenen dosya sorumlusu güncel aday listesinde doğrulanana kadar işaretli
  const [responsibleNeedsCheck, setResponsibleNeedsCheck] = useState(false);
  const [dataLoaded, setDataLoaded] = useState(false);
  // WSMR-A4l: dogrulanamayan kaynaklar ISIMLE gorunur; bos havuz "kayit yok"
  // olarak yorumlanamaz. Yeni denemede bayat hata TEMIZLENIR.
  const [loadFailures, setLoadFailures] = useState<string[]>([]);

  // LocalStorage'dan taslak yükle (sayfa yenilendiğinde) - EN ÖNCE ÇALIŞMALI
  useEffect(() => {
    // URL'de ?new=true varsa taslağı yükleme, sıfırdan başla
    if (authLoading) return;

    const draftScope = { tenantId: wizardTenantId, userId: wizardUserId };
    const { isNewStart, remainingSearch } = consumeNewStartParam(window.location.search);
    
    if (isNewStart) {
      // Yeni başlangıç - taslağı temizle ve sıfırdan başla. Talep BİR KEZ işlenir: parametre adresten kaldırılır, böylece
      // sonraki F5 kullanıcının bu arada girdiği taslağı SİLMEZ (menüden yeniden "Yeni Takip" yine yeni başlangıçtır).
      clearCaseWizardDraftState(draftScope);
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${remainingSearch}${window.location.hash}`);
      setDraftLoaded(true);
      return;
    }
    
    const savedState = loadCaseWizardDraftState(draftScope);
    if (savedState) {
      console.log("📦 Taslak yükleniyor:", savedState.savedAt);
      console.log("📦 Kaydedilmiş avukatlar:", savedState.lawyers?.length || 0);
      
      // State'leri geri yükle
      if (savedState.currentStep !== undefined) setCurrentStep(savedState.currentStep);
      if (savedState.lawyers?.length > 0) {
        console.log("📦 Avukatlar yükleniyor:", savedState.lawyers);
        setLawyers(savedState.lawyers);
      }
      if (savedState.creditors?.length > 0) setCreditors(savedState.creditors);
      if (savedState.caseDebtors?.length > 0) setCaseDebtors(savedState.caseDebtors);
      if (typeof savedState.checkPenaltyFormationRequested === "boolean") setCheckPenaltyFormationRequested(savedState.checkPenaltyFormationRequested);
      if (typeof savedState.checkPenaltyFormationKey === "string" && savedState.checkPenaltyFormationKey) setCheckPenaltyFormationKey(savedState.checkPenaltyFormationKey);
      // K3 seçimi, seçildiği andaki önizleme özetine bağlıdır: girdiler değişmediyse aynı özet yeniden hesaplanır ve seçim
      // KORUNUR; değiştiyse mevcut kural seçimi düşürür.
      if (typeof savedState.checkedCekPreviewHash === "string" && savedState.checkedCekPreviewHash) setCheckedCekPreviewHash(savedState.checkedCekPreviewHash);
      const restoredResponsible = restoreResponsibleSelection(savedState.responsiblePerson);
      if (restoredResponsible) {
        setResponsiblePerson(restoredResponsible);
        setResponsibleNeedsCheck(true);
      }
      draftFileNumberRef.current = typeof savedState.caseData?.fileNumber === "string" ? savedState.caseData.fileNumber : "";
      draftAutoFileNumberRef.current = "autoFileNumber" in savedState
        ? (typeof savedState.autoFileNumber === "string" ? savedState.autoFileNumber : null)
        : undefined;
      if (savedState.selectedStaff?.length > 0) setSelectedStaff(savedState.selectedStaff);
      if (savedState.dues?.length > 0) setDues(savedState.dues);
      // PR-2a + eski-draft guard: claimDraftItems varsa onu kullan; yoksa ama dues varsa
      // (PR-2a öncesi draft) dues'tan minimal hydrate et → liste boş kalmaz, kalem kaybı önlenir.
      if (savedState.claimDraftItems?.length > 0) {
        // PR-i3: eski draft'taki nested ilamYanAlacaklar'ı AYRI fer'i kalemlere düzleştir (göç; kayıp yok).
        setClaimDraftItems(
          flattenNestedYanAlacaklarRaws(savedState.claimDraftItems.map((i: any) => withoutCopiedPresentmentDay(i.raw)))
            .map((raw: any) => ({ id: genClaimDraftItemId(), raw })),
        );
      } else if (savedState.dues?.length > 0) {
        setClaimDraftItems(hydrateClaimDraftItemsFromDues(savedState.dues));
      }
      // PR-N4b/S4: taslaktan kambiyo evrakları. K3-L KP-8: `instruments` yalnız kambiyo taşır — eski taslakta taramadan
      // gelmiş fatura / diğer belge varsa karar bekleyen kayda çevrilir (sunucu bunları evrak olarak kabul etmez;
      // sessizce de düşürülmez).
      const savedInstrumentSplit = splitDetectedInstruments<CaseInstrumentPayload>(
        Array.isArray(savedState.instruments) ? savedState.instruments : [],
      );
      if (savedInstrumentSplit.kambiyo.length > 0) setInstruments(savedInstrumentSplit.kambiyo);
      const restoredOcrDrafts = mergeOcrClaimDrafts(sanitizeOcrClaimDrafts(savedState.ocrClaimDrafts), savedInstrumentSplit.drafts, {
        listedItems: Array.isArray(savedState.claimDraftItems) ? savedState.claimDraftItems : [],
      });
      if (restoredOcrDrafts.length > 0) setOcrClaimDrafts(restoredOcrDrafts);
      if (savedState.caseData) {
        const restoredCaseData = { ...savedState.caseData };
        // K3-L KP-2: kullanıcı seçimi işaretli olmayan (eski) taslaktaki faiz türü varsayılan olabilir — seçim sayılmaz,
        // öneri olarak gösterilir; kullanıcı yeniden seçer.
        if (restoredCaseData.interestTypeSelected !== true && restoredCaseData.interestType) {
          restoredCaseData.interestTypeSuggestion = restoredCaseData.interestTypeSuggestion || restoredCaseData.interestType;
          restoredCaseData.interestType = "";
        }
        setCaseData(prev => ({ ...prev, ...restoredCaseData }));
      }
      if (savedState.selectedCity) setSelectedCity(savedState.selectedCity);
      if (savedState.documentSource) setDocumentSource(savedState.documentSource);
      if (savedState.showWizard !== undefined) setShowWizard(savedState.showWizard);
      if (savedState.showDocumentSelector !== undefined) setShowDocumentSelector(savedState.showDocumentSelector);
      // K3-L KP-11: taslağın hesap tarihi AYNEN geri yüklenir (bugüne taşınmaz). Alanı olmayan eski taslakta tarih bilinmiyor:
      // Türkiye takvimine göre bugün kullanılır ve kullanıcıya AÇIKÇA söylenir (sessiz taşıma yok).
      if (isCalendarDay(savedState.hesapTarihi)) {
        setHesapTarihi(savedState.hesapTarihi);
      } else if ((savedState.claimDraftItems?.length ?? 0) > 0 || (savedState.dues?.length ?? 0) > 0) {
        // Yalnız hesaplanmış kalem taşıyan eski taslakta söylenir (kalemsiz taslakta tarih henüz kullanılmadı)
        setHesapTarihiNotice(
          "Bu taslakta hesap tarihi kayıtlı değildi; Türkiye takvimine göre bugünün tarihi kullanıldı. Gerekirse hesap özetindeki tarihi değiştirin.",
        );
      }
      // Takip formu (form + alt form) kayıtlı koddan AYNEN; bilinemiyorsa tahmin/varsayılan YOK (eksik seçim bandı)
      const restoredForm = restoreCaseWizardFormSelection(savedState, formMetadata);
      if (restoredForm.status === "RESTORED") {
        setSelectedForm(restoredForm.form);
        setSelectedSubForm(restoredForm.subForm);
      } else if (restoredForm.status === "MISSING") {
        console.warn(`[taslak] takip formu geri yüklenemedi (${restoredForm.reason}) — gönderimden önce seçim istenecek`);
      }
    }
    setDraftLoaded(true);
  }, [authLoading, wizardTenantId, wizardUserId]);

  // State değişikliklerini localStorage'a kaydet
  useEffect(() => {
    // Hem draft hem data yüklenmeden kaydetme
    if (!draftLoaded || !dataLoaded || authLoading) return;
    
    console.log("💾 Taslak kaydediliyor, avukat sayısı:", lawyers.length);
    
    const stateToSave = {
      currentStep,
      lawyers,
      creditors,
      caseDebtors,
      selectedStaff,
      dues,
      claimDraftItems,
      instruments,
      ocrClaimDrafts,
      caseData,
      selectedCity,
      documentSource,
      showWizard,
      showDocumentSelector,
      checkPenaltyFormationRequested,
      checkPenaltyFormationKey,
      checkedCekPreviewHash,
      // Seçilen takip formu (yalnız kodlar) — yeniden açılışta aynen yüklenir
      formSelection: serializeCaseWizardFormSelection(selectedForm, selectedSubForm),
      // Dosya sorumlusu (tip + kimlik; geri yüklemede güncel aday listesinde doğrulanır)
      responsiblePerson,
      // Son otomatik dosya no önerisi (elle girilen numarayı ayırt etmek için)
      autoFileNumber,
      // K3-L KP-11: alacak kalemi hesabının hesap tarihi (yeniden açılışta korunur)
      hesapTarihi,
    };

    saveCaseWizardDraftState(stateToSave, { tenantId: wizardTenantId, userId: wizardUserId });
  }, [currentStep, lawyers, creditors, caseDebtors, selectedStaff, dues, claimDraftItems, instruments, ocrClaimDrafts, caseData, selectedCity, documentSource, showWizard, showDocumentSelector, checkPenaltyFormationRequested, checkPenaltyFormationKey, checkedCekPreviewHash, selectedForm, selectedSubForm, responsiblePerson, autoFileNumber, hesapTarihi, draftLoaded, dataLoaded, authLoading, wizardTenantId, wizardUserId]);

  // Mevcut verileri yükle - draftLoaded olduktan sonra
  useEffect(() => {
    if (draftLoaded) {
      loadExistingData();
    }
  }, [draftLoaded]);

  // A2: Dosya Sorumlusu varsayılanı = oturum açan kullanıcı. Draft uygulandıktan (draftLoaded) SONRA
  // çalışır ve YALNIZ alan boşsa doldurur → kayıtlı draft / elle seçim ezilmez (yeni dosya sahipsiz kalmasın).
  useEffect(() => {
    if (draftLoaded && user?.id) {
      setCaseData(prev => prev.sorumluPersonelId ? prev : { ...prev, sorumluPersonelId: user.id });
    }
  }, [draftLoaded, user?.id]);
  
  // Taslaktan geri yüklenen Dosya Sorumlusu: güncel aday listesinde (aynı büro, aktif, sorumlu olabilir) yoksa seçim
  // DÜŞER ve kullanıcıya söylenir. Liste okunamazsa seçim korunur; sunucu gönderimde ayrıca doğrular (400, dosya oluşmaz).
  useEffect(() => {
    if (!draftLoaded || !responsibleNeedsCheck || !responsiblePerson) return;
    let active = true;
    const restored = responsiblePerson;
    api
      .get<{ data: { type: string; id: string }[] }>("/cases/responsible-candidates")
      .then((res) => {
        if (!active) return;
        if (!isResponsibleStillCandidate(restored, res?.data?.data)) {
          setResponsiblePerson((current) => (current === restored ? null : current));
          setError("Taslaktaki dosya operasyon sorumlusu artık seçilebilir değil (pasif veya uygun değil); lütfen yeniden seçin.");
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setResponsibleNeedsCheck(false);
      });
    return () => {
      active = false;
    };
  }, [draftLoaded, responsibleNeedsCheck, responsiblePerson]);

  // Varsayılan il ayarını uygula
  useEffect(() => {
    if (settingsLoaded && settings.defaultCity && !selectedCity) {
      setSelectedCity(settings.defaultCity);
    }
  }, [settingsLoaded, settings.defaultCity]);
  
  // Konum tespiti ile il belirleme (opsiyonel)
  useEffect(() => {
    if (!settings.defaultCity && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        async (position) => {
          try {
            // Koordinatlardan il bulmak için reverse geocoding
            const { latitude, longitude } = position.coords;
            const response = await fetch(
              `https://nominatim.openstreetmap.org/reverse?lat=${latitude}&lon=${longitude}&format=json&accept-language=tr`
            );
            const data = await response.json();
            const city = data.address?.province || data.address?.city || data.address?.state;
            if (city) {
              // Türkçe il adını normalize et
              const normalizedCity = city.replace(' Province', '').replace(' İli', '').trim();
              setDetectedCity(normalizedCity);
            }
          } catch (e) {
            console.log('Konum tespiti yapılamadı');
          }
        },
        () => { /* Konum izni verilmedi */ },
        { timeout: 5000 }
      );
    }
  }, [settings.defaultCity]);

  // Lookups yüklendiğinde ve documentSource seçildiğinde mahiyet tipini otomatik ayarla
  useEffect(() => {
    if (lookups.mahiyetTipi.length === 0) return; // Lookups henüz yüklenmedi
    if (!documentSource) return; // Document source henüz seçilmedi
    if (caseData.takipTuruId) return; // PR-D (D4): takip türü zaten ATANMIŞ ise dokunma. Guard mahiyetTipiId yerine takipTuruId'ye taşındı → draft rehydration'da mahiyetTipiId dolu/takipTuruId boş edge'inde takip türü yeniden atanabilir; kullanıcı seçimini ezmez (yalnız boşken atar).
    
    // Document source'a göre varsayılan mahiyet tipini belirle
    // Veritabanındaki mahiyet kodları: PARA, KIRA, AIDAT, KREDI, NAFAKA, KIRA_FARK, FATURA, CEK, SENET, TAZMINAT, ICRA_INKAR, ISCILIK, DIGER
    let mahiyetCode: string | null = null;
    let takipTuruCode: string | null = null;
    
    if (documentSource === "ILAM") {
      mahiyetCode = "TAZMINAT";
      takipTuruCode = "ILAMLI";
    } else if (documentSource === "KAMBIYO") {
      // Kambiyo için subCategory'ye göre belirle (CEK veya SENET)
      mahiyetCode = caseData.subCategory === "CEK" ? "CEK" : "SENET";
      takipTuruCode = caseData.subCategory === "CEK" ? "KAMBIYO_CEK" : "KAMBIYO_SENET";
    } else if (documentSource === "SOZLESME") {
      // Sözleşme/Fatura/Diğer için varsayılan olarak PARA (Genel Para Alacağı) kullan
      // Kullanıcı wizard'dan farklı bir mahiyet seçerse o kullanılır (FATURA, AIDAT vb.)
      mahiyetCode = "PARA";
      takipTuruCode = "ILAMSIZ_GENEL";
    }
    
    if (mahiyetCode) {
      const mahiyet = lookups.mahiyetTipi.find(m => m.code === mahiyetCode);
      const takipTuru = lookups.takipTuru.find(t => t.code === takipTuruCode);

      // PR-D (D3): lookups yüklü ama beklenen takip türü kodu yoksa = katalog/seed drift.
      // Sessiz kalma → gözlemlenebilir yap. Banner DEĞİL (banner yalnız boş/yüklenememiş lookup için).
      if (takipTuruCode && !takipTuru) {
        console.warn(`[lookup] beklenen takip türü kodu katalogda yok: ${takipTuruCode} (documentSource=${documentSource}) — seed/katalog drift olabilir`);
      }
      console.log(`[useEffect] Mahiyet tipi ayarlanıyor: ${mahiyetCode} -> ${mahiyet?.id}`);
      
      if (mahiyet || takipTuru) {
        setCaseData(prev => ({
          ...prev,
          mahiyetTipiId: mahiyet?.id || prev.mahiyetTipiId,
          mahiyetKodu: mahiyet?.code || mahiyetCode || prev.mahiyetKodu,
          takipTuruId: takipTuru?.id || prev.takipTuruId,
        }));
      }
    }
  }, [lookups.mahiyetTipi, lookups.takipTuru, documentSource, caseData.subCategory]);

  const loadExistingData = async () => {
    setLoadFailures([]);
    try {
      /**
       * WSMR-A4l · YEDİ KAYNAK BAĞIMSIZ DEĞERLENDİRİLİR.
       *
       * Eski hâlde her çağrı kendi `.catch(...)` ile sessizce boş değere
       * düşüyordu; sihirbaz bu boşluğu GERÇEK veri gibi kullanıyordu. Sonuç:
       * okunamayan avukat/müvekkil/borçlu/daire/kullanıcı havuzları ekranda
       * "kayıt yok" gibi görünüyor, kullanıcı var olan bir müvekkili seçemeyip
       * yenisini oluşturmaya yönelebiliyordu.
       *
       * Dosyada ZATEN iki kaynak için doğru desen kuruluydu ve KORUNDU:
       *  · PR-ASSIGN-2b — `/staff` yüklenemediyse payload'da `staff` alanı
       *    `undefined` gider (boş `[]` GÖNDERİLMEZ), böylece backend
       *    varsayılan personeli EZİLMEZ.
       *  · PR-D — `/lookups` fetch hatası boş veriden AYRI banner'a bağlıdır.
       * Aynı ilke kalan beş kaynağa da genişletildi: doğrulanmayan kaynak için
       * setter HİÇ çağrılmaz — önceki (doğrulanmış) veri korunur ve durum
       * `loadFailures` üzerinden GÖRÜNÜR olur.
       */
      const settled = await Promise.allSettled([
        // Büro yönetimi listesi (`GET /lawyers`) yönetici / delege olmayan avukata kapalıdır (403). Dosya açabilen
        // kullanıcı ekibi yine seçebilmeli: 403'te yalnız seçim alanlarını döndüren dar aday ucu kullanılır. Başka
        // hata (ağ, 5xx) yedeğe DÜŞMEZ; "Avukatlar" yükleme hatası olarak görünür kalır.
        api.getLawyers().catch((error: unknown) => {
          if ((error as { status?: number } | null)?.status === 403) return api.getCaseLawyerCandidates();
          throw error;
        }),
        api.get('/clients'),
        api.searchDebtors(),
        api.get('/execution-offices'),
        api.get('/lookups'),
        api.get('/users'),
        api.get('/staff'),
      ]);
      const [lawyersOut, clientsOut, debtorsOut, officesOut, lookupsOut, usersOut, staffOut] = settled;

      const failures: string[] = [];
      /** Doğrulanan değeri döner; rejected/malformed ise `null` + hata kaydı. */
      const take = (
        outcome: PromiseSettledResult<unknown>,
        label: string,
        pick: (value: any) => any,
        isValid: (value: any) => boolean,
      ): any => {
        if (outcome.status === 'rejected') { failures.push(label); return null; }
        const picked = pick(outcome.value);
        if (!isValid(picked)) { failures.push(label); return null; }
        return picked;
      };
      const isArr = (v: unknown) => Array.isArray(v);

      const allLawyers = take(lawyersOut, 'Avukatlar', (v) => v, isArr);
      if (allLawyers) setExistingLawyers(allLawyers);

      const clientsList = take(clientsOut, 'Müvekkiller', (v) => v?.data?.data, isArr);
      if (clientsList) setExistingClients(clientsList);

      const debtorsList = take(debtorsOut, 'Borçlular', (v) => v?.data ?? v, isArr);
      if (debtorsList) setExistingDebtors(debtorsList);

      const offices = take(officesOut, 'İcra daireleri', (v) => v?.data?.data, isArr);
      if (offices) setExecutionOffices(offices);

      const lookupsData = take(
        lookupsOut,
        'Takip türü/aşama tanımları',
        (v) => v?.data?.data,
        (v) => !!v && isArr(v.takipTuru) && isArr(v.asama),
      );
      if (lookupsData) setLookups(lookupsData);
      // PR-D KORUNDU: fetch hatası vs boş veri ayrımı.
      const lookupsFetchFailed = lookupsData === null;
      setLookupsLoadFailed(lookupsFetchFailed);

      const usersList = take(usersOut, 'Kullanıcılar', (v) => v?.data?.data, isArr);
      if (usersList) setUsers(usersList);

      const allStaff = take(staffOut, 'Personel', (v) => v?.data?.data, isArr);
      if (allStaff) setExistingStaff(allStaff);
      // PR-ASSIGN-2b KORUNDU: yalnız /staff DOĞRULANDIYSA payload'da staff[] gider
      // (aksi hâlde undefined → backend default personel). Boş [] gönderip
      // backend'deki mevcut veriyi EZMEYİZ.
      setStaffListLoaded(allStaff !== null);

      setLoadFailures(failures);
      
      // Varsayılan avukatları otomatik seç (localStorage'dan veya mevcut seçimden yüklenmemişse)
      // lawyers state'i zaten localStorage'dan yüklendiyse dokunma
      setLawyers(currentLawyers => {
        if (currentLawyers.length > 0) {
          console.log("✅ Mevcut avukatlar korunuyor:", currentLawyers.length);
          return currentLawyers;
        }
        
        // Mevcut avukat yoksa varsayılanları yükle
        // WSMR-A4l: kaynak DOGRULANMADIYSA `allLawyers` null olur — varsayilan
        // secim yapilmaz, mevcut secim KORUNUR. Bos listeyle "varsayilan yok"
        // sonucuna VARILMAZ.
        const defaultLawyers = (allLawyers ?? []).filter((l: any) => l.isDefaultForNewCases && l.isActive);
        console.log("🔍 Varsayılan avukatlar:", defaultLawyers.length);
        
        if (defaultLawyers.length > 0) {
          const selectedLawyers = defaultLawyers.map((l: any, index: number) => selectedLawyerOf(l, index === 0));
          console.log("✅ Varsayılan avukatlar yüklendi:", selectedLawyers.length);
          return selectedLawyers;
        }
        
        return currentLawyers;
      });
      
      // Varsayılan personelleri otomatik seç (localStorage'dan veya mevcut seçimden yüklenmemişse)
      setSelectedStaff(currentStaff => {
        if (currentStaff.length > 0) {
          console.log("✅ Mevcut personeller korunuyor:", currentStaff.length);
          return currentStaff;
        }
        
        // Mevcut personel yoksa varsayılanları yükle
        // WSMR-A4l: ayni kural personel icin de gecerli (bkz. PR-ASSIGN-2b).
        const defaultStaff = (allStaff ?? []).filter((s: any) => s.isDefaultForNewCases && s.isActive !== false);
        console.log("🔍 Varsayılan personeller:", defaultStaff.length);
        
        if (defaultStaff.length > 0) {
          const selectedStaffList = defaultStaff.map((s: any) => ({
            id: s.id,
            firstName: s.firstName,
            lastName: s.lastName,
            staffType: s.staffType,
            roleOnCase: s.staffType,
            canEdit: s.canEditCase || false,
            canApprove: s.canApproveDocuments || false,
            canView: true,
          }));
          console.log("✅ Varsayılan personeller yüklendi:", selectedStaffList.length);
          return selectedStaffList;
        }
        
        return currentStaff;
      });
      
      // Varsayılan aşama: "Dosya Açıldı"
      const defaultAsama = lookupsData?.asama?.find((a: LookupItem) => a.code === 'DOSYA_ACILDI');
      // Varsayılan durum etiketi: "Yeni Dosya"
      const defaultDurumEtiketi = lookupsData?.durumEtiketi?.find((d: LookupItem) => d.code === 'YENI_DOSYA' || d.name?.toLowerCase().includes('yeni'));
      if (defaultAsama || defaultDurumEtiketi) {
        setCaseData(prev => ({ 
          ...prev, 
          asamaId: defaultAsama?.id || prev.asamaId,
          durumEtiketiId: defaultDurumEtiketi?.id || prev.durumEtiketiId
        }));
      }
      try {
        const nextFileNumber = await api.getNextFileNumber();
        if (nextFileNumber) {
          // Elle girilmiş dosya no EZİLMEZ; otomatik öneri tazelenir (öneri numara ayırmaz, benzersizlik açılışta 409)
          const resolved = resolveFileNumberOnReopen({
            draftFileNumber: draftFileNumberRef.current,
            draftAutoFileNumber: draftAutoFileNumberRef.current,
            suggestion: nextFileNumber,
          });
          setAutoFileNumber(resolved.autoFileNumber);
          // Kullanıcı bu arada numarayı değiştirdiyse (taslak değerinden farklı) ona da dokunulmaz
          setCaseData(prev => ((prev.fileNumber ?? "") === draftFileNumberRef.current ? { ...prev, fileNumber: resolved.fileNumber } : prev));
        }
      } catch {
        // WSMR-A4l: sira numarasi alinamadiysa UYDURULMAZ ve sessiz de kalmaz.
        // Alan bos kalir (kullanici elle girebilir) ve eksiklik bandinda gorunur.
        setLoadFailures((prev) => (prev.includes('Sıradaki dosya no') ? prev : [...prev, 'Sıradaki dosya no']));
      }
      
      // Data yükleme tamamlandı
      setDataLoaded(true);
    } catch (err) {
      // WSMR-A4l: yedi kaynak artik allSettled ile TEK TEK ele aliniyor; bu dis
      // catch yalnizca beklenmeyen bir son-islem hatasinda calisir. Sihirbazi
      // kilitlememek icin `dataLoaded` yine set edilir (mevcut davranis
      // KORUNDU) ama durum artik SESSIZ degil: eksiklik bandinda gorunur.
      setLoadFailures((prev) =>
        prev.includes('Sihirbaz hazırlığı') ? prev : [...prev, 'Sihirbaz hazırlığı'],
      );
      setDataLoaded(true);
    }
  };

  const handleDocumentSourceSelect = (sourceType: DocumentSourceType, ocrResultData?: ClassificationResult) => {
    setDocumentSource(sourceType);
    setShowDocumentSelector(false);
    if (ocrResultData) {
      setOcrResult(ocrResultData);
      if (ocrResultData.detectedSubCategory === "NAFAKA") setCaseData(prev => ({ ...prev, subCategory: "NAFAKA", currency: "TRY" }));
      else if (ocrResultData.detectedSubCategory === "DOVIZ") setCaseData(prev => ({ ...prev, subCategory: "DOVIZ", currency: "USD" }));
    }
    
    // Belge türüne göre temel ayarları yap (mahiyet tipi useEffect ile otomatik ayarlanacak)
    if (sourceType === "ILAM") {
      setCaseData(prev => ({ ...prev, executionPath: "HACIZ" }));
      setShowWizard(true);
      const ilamliForm = formMetadata.find(f => f.code === "FORM_2_3_4_5");
      if (ilamliForm) setSelectedForm(ilamliForm);
    } else if (sourceType === "KAMBIYO") {
      setCaseData(prev => ({ ...prev, executionPath: "HACIZ", subCategory: "SENET" })); // Varsayılan SENET, wizard'da değişebilir
      setShowWizard(true);
    } else if (sourceType === "SOZLESME") {
      setCaseData(prev => ({ ...prev, executionPath: "HACIZ" }));
      setShowWizard(true);
    }
  };

  // Vekaletname tarama sonucunu işle - müvekkil ve vekalet oluştur
  const handlePoaScan = async (result: PoaScanResult) => {
    try {
      // 1. Müvekkil oluştur
      const clientData = {
        type: result.clientType,
        firstName: result.firstName,
        lastName: result.lastName,
        companyName: result.companyName,
        tckn: result.tckn,
        vkn: result.vkn,
        taxOffice: result.taxOffice,
        phone: result.phone,
        email: result.email,
        address: result.address,
        city: result.city,
        district: result.district,
        canCollect: result.canCollect,
        canWaive: result.canWaive,
        canSettle: result.canSettle,
        canRelease: result.canRelease,
      };
      
      const clientResponse = await api.post("/clients", withClientCreateContacts(clientData));
      const savedClient = readClientCreateResult(clientResponse);
      if (savedClient._existingReturned) alert(CLIENT_EXISTING_RETURNED_MESSAGE);
      
      console.log("Müvekkil kaydedildi:", savedClient.id, savedClient.displayName);
      
      // 2. Vekalet oluştur
      const poaData = {
        clientId: savedClient.id,
        notaryName: result.notaryName,
        notaryCity: result.notaryCity,
        journalNo: result.poaNumber,
        poaNumber: result.poaNumber,
        dateIssued: result.poaDate ? new Date(result.poaDate) : undefined,
        isLimited: result.isLimited || false,
        validUntil: result.validUntil ? new Date(result.validUntil) : undefined,
        scopeType: result.scopeType || "GENEL",
        scopeDescription: result.scopeDescription,
        canCollect: result.canCollect,
        canWaive: result.canWaive,
        canSettle: result.canSettle,
        canRelease: result.canRelease,
        // Avukatları bul ve ekle
        lawyerIds: [] as string[],
      };
      
      // Avukatları eşleştir: tam-ad normalize + TCKN/baro sinyali + mükerrer
      // kayıtlarda kanonik tercih. Saf/test edilebilir mantık: lib/lawyer-match.ts
      poaData.lawyerIds = resolveLawyerIdsFromScan(result, existingLawyers);

      // D-4: vekalet yazimi yetki ister (ADMIN/onaylayici). Musteri ZATEN kaydedildi; vekalet reddi
      // musteri adimini geri almaz ve yeniden denemede mukerrer musteri uretmez (musteri secili kalir).
      let poaSuppressed = false;
      let poaFailure: unknown = null;
      try {
        const poaRes = await api.post("/poa", poaData);
        // PR-2a: aynı vekalet zaten kayıtlıysa backend yeni açmaz; mesajı buna göre ver.
        poaSuppressed = isPoaDuplicateSuppressed(poaRes);
      } catch (poaErr) {
        poaFailure = poaErr;
      }

      // Client sonucu kesindir; sonraki okuma hatasi yeni POST gerektirmez.
      addExistingCreditor(savedClient);
      try {
        const clientsRes = await api.get("/clients");
        setExistingClients(clientsRes.data?.data || []);
      } catch (refreshErr: any) {
        alert(`Müvekkil işlemi tamamlandı, ancak liste yenilenemedi: ${refreshErr.message || "Bilinmeyen hata"}`);
      }

      // 4. Bilgi mesajı göster — vekalet reddi SESSİZ geçilmez
      if (poaFailure) {
        alert(poaCreateFailureMessage(poaFailure, savedClient.displayName));
        return;
      }
      alert(savedClient._existingReturned
        ? (poaSuppressed
          ? "Mevcut müvekkil kullanıldı. Bu vekalet zaten kayıtlıydı; yeni vekalet açılmadı."
          : "Mevcut müvekkil kullanıldı; vekalet kaydı başarıyla oluşturuldu.")
        : poaSuppressed
        ? `✅ Müvekkil "${savedClient.displayName}" kaydedildi.\n\nBu vekalet zaten kayıtlıydı; yeni kayıt açılmadı, mevcut kayıt kullanıldı.\n\nŞimdi takip türünü seçebilirsiniz.`
        : `✅ Müvekkil "${savedClient.displayName}" ve vekalet kaydı başarıyla oluşturuldu!\n\nŞimdi takip türünü seçebilirsiniz.`);
      
    } catch (err: any) {
      alert(`Hata: ${err.message || "Müvekkil veya vekalet oluşturulamadı"}`);
    }
  };

  // Vekalet kontrolü - müvekkil ve avukat kombinasyonları için
  // Seçili avukatlardan herhangi birine verilmiş vekalet varsa geçerli sayılır
  const checkPoaValidity = async () => {
    if (creditors.length === 0 || lawyers.length === 0) {
      setPoaWarnings([]);
      return;
    }

    setCheckingPoa(true);
    const warnings: typeof poaWarnings = [];

    try {
      // Seçili avukatların ID'lerini al
      const lawyerIds = lawyers.filter(l => l.id).map(l => l.id as string);
      
      if (lawyerIds.length === 0) {
        setPoaWarnings([]);
        return;
      }

      for (const creditor of creditors) {
        if (!creditor.id) continue; // Yeni eklenen müvekkiller için kontrol yapma
        
        try {
          // Yeni endpoint: Seçili avukatlardan herhangi birine verilmiş vekalet var mı?
          const response = await api.post('/poa/check/valid-for-lawyers', {
            clientId: creditor.id,
            lawyerIds: lawyerIds,
          });
          const result = response.data;
          
          if (!result.isValid) {
            warnings.push({
              clientId: creditor.id,
              clientName: creditor.name,
              lawyerId: "", // Artık tek avukat değil
              lawyerName: "Seçili avukatlar",
              message: `${result.message || "Seçili avukatlardan hiçbirine verilmiş geçerli vekalet bulunamadı"} ${result.scopeMessage || "İşlem/dosya kapsamı doğrulanmadı."}`,
            });
          } else {
            const recordMessage = result.daysRemaining !== undefined && result.daysRemaining <= 30
              ? result.message || `Vekalet ${result.daysRemaining} gün içinde sona erecek`
              : 'Etkin vekalet kaydı bulundu.';
            warnings.push({
              clientId: creditor.id,
              clientName: creditor.name,
              lawyerId: "",
              lawyerName: "Seçili avukatlar",
              message: `${recordMessage} ${result.scopeMessage || "İşlem/dosya kapsamı doğrulanmadı."}`,
            });
          }
        } catch {
          warnings.push({
            clientId: creditor.id,
            clientName: creditor.name,
            lawyerId: "",
            lawyerName: "Seçili avukatlar",
            message: "Vekalet kaydı kontrol edilemedi; işlem/dosya kapsamı doğrulanmadı.",
          });
        }
      }
      
      setPoaWarnings(warnings);
    } finally {
      setCheckingPoa(false);
    }
  };

  // Müvekkil veya avukat değiştiğinde vekalet kontrolü yap
  useEffect(() => {
    if (currentStep >= 2) {
      checkPoaValidity();
    }
  }, [creditors, lawyers, currentStep]);

  const handleWizardComplete = (recommendedFormCode: string) => {
    const recommended = formMetadata.find(f => f.code === recommendedFormCode) || null;
    setRecommendedForm(recommended); setShowWizard(false);
    if (recommended) setSelectedForm(recommended);
  };

  const handleFormSelect = (form: FormMetadata, subForm?: SubFormMetadata) => {
    setSelectedForm(form); setSelectedSubForm(subForm || null); setError("");
    // PR-2: Manuel form seçimi de (sihirbaz gibi) 2. adım Sınıflandırma'sını ÖN-doldursun.
    // Önceden yalnız documentSource'a bağlı useEffect seed ederdi; "Manuel Takip Aç" yolunda
    // documentSource=null kaldığı için Sınıflandırma BOŞ geliyordu. Form → kanonik takipTürü
    // kodu (formToTakipTuruCode) → mevcut handleTakipTuruChange ile mahiyet + borçlu tipi türetilir
    // (kod tekrarı yok). Sihirbaz yolları (CaseWizard/Kambiyo/Ilamsiz) handleFormSelect KULLANMAZ,
    // kendi seed'ini yapar → çift-seed yok.
    const takipTuruCode = formToTakipTuruCode(form.code, subForm?.code);
    if (takipTuruCode) {
      const takipTuru = lookups.takipTuru.find(t => t.code === takipTuruCode);
      if (takipTuru) {
        handleTakipTuruChange(takipTuru.id);
      } else {
        console.warn(`[form-seed] beklenen takip türü kodu katalogda yok: ${takipTuruCode} (form=${form.code}) — seed/katalog drift olabilir`);
      }
    }
    if (!form.subForms || form.subForms.length === 0 || subForm) setCurrentStep(1);
  };

  const handleCaseDataChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const { name, value, type } = e.target;
    const newValue = type === 'checkbox' ? (e.target as HTMLInputElement).checked : value;
    setCaseData(prev => ({ ...prev, [name]: newValue }));
  };

  // Takip türü seçildiğinde otomatik doldurma (Risk hariç - manuel belirlenir)
  const handleTakipTuruChange = (takipTuruId: string) => {
    const selectedTakipTuru = lookups.takipTuru.find(t => t.id === takipTuruId);
    
    console.log(`[TakipTuru] Değişti: ${selectedTakipTuru?.code} (${selectedTakipTuru?.name})`);
    
    setCaseData(prev => {
      const updates: Partial<typeof prev> = { takipTuruId };
      
      if (selectedTakipTuru) {
        // Takip türüne göre mahiyet kodunu otomatik ayarla
        // Veritabanındaki mahiyet kodları: PARA, KIRA, AIDAT, KREDI, NAFAKA, KIRA_FARK, FATURA, CEK, SENET, TAZMINAT, ICRA_INKAR, ISCILIK, TAHLIYE, DIGER
        // PR-D (D5): yalnız kanonik takip türü kodları (lookup-catalog.ts ile hizalı).
        // Ölü anahtarlar kaldırıldı: ILAMSIZ_KAMBIYO, ILAMSIZ_FATURA, KIRA, TAHLIYE (kanonik değil → asla eşleşmezdi).
        const takipTuruMahiyetMap: Record<string, string> = {
          KAMBIYO_CEK: "CEK",
          KAMBIYO_SENET: "SENET",
          ILAMSIZ_GENEL: "PARA",
          ILAMSIZ_KIRA: "KIRA",
          ILAMSIZ_TAHLIYE: "TAHLIYE",
          ILAMLI: "TAZMINAT",
          NAFAKA: "NAFAKA",
          REHIN_TASINIR: "REHIN",
          REHIN_TASINMAZ: "IPOTEK",
          IFLAS_ADI: "PARA",
          IFLAS_KAMBIYO: "SENET",
        };
        
        const mahiyetKodu = takipTuruMahiyetMap[selectedTakipTuru.code];
        if (mahiyetKodu) {
          const mahiyet = lookups.mahiyetTipi.find(m => m.code === mahiyetKodu);
          if (mahiyet) {
            updates.mahiyetTipiId = mahiyet.id;
            updates.mahiyetKodu = mahiyet.code;
          }
        } else if (selectedTakipTuru.defaultMahiyetTipiId) {
          // Varsayılan Mahiyet Tipi (map'te yoksa)
          updates.mahiyetTipiId = selectedTakipTuru.defaultMahiyetTipiId;
          const mahiyet = lookups.mahiyetTipi.find(m => m.id === selectedTakipTuru.defaultMahiyetTipiId);
          if (mahiyet) updates.mahiyetKodu = mahiyet.code;
        }
        
        // Risk durumu otomatik atanmaz - dosya açıldıktan sonra manuel belirlenir
      }
      
      return { ...prev, ...updates };
    });
  };

  const [uyapWarning, setUyapWarning] = useState(false);
  const [selectedOffice, setSelectedOffice] = useState<ExecutionOffice | null>(null);
  
  const handleOfficeChange = (officeId: string) => {
    setCaseData(prev => ({ ...prev, executionOfficeId: officeId }));
    const office = executionOffices.find(o => o.id === officeId);
    setSelectedOffice(office || null);
    if (office?.uyapCode) { setCaseData(prev => ({ ...prev, uyapBirimKodu: office.uyapCode || '' })); setUyapWarning(false); }
    else if (officeId) { setCaseData(prev => ({ ...prev, uyapBirimKodu: '' })); setUyapWarning(true); }
    else setUyapWarning(false);
  };

  const filteredOffices = selectedCity ? executionOffices.filter(o => o.city.toLowerCase() === selectedCity.toLowerCase()) : executionOffices;
  
  // İl isimlerini normalize et (İSTANBUL -> İstanbul)
  const normalizeCity = (city: string) => city.charAt(0).toUpperCase() + city.slice(1).toLowerCase();
  const allCities = [...new Set(executionOffices.map(o => normalizeCity(o.city)))];
  
  // Sıralama: 1) Varsayılan/Tespit edilen il, 2) İstanbul, Ankara, İzmir, 3) Alfabetik
  const userCity = settings.defaultCity || detectedCity;
  const bigCities = ['İstanbul', 'Ankara', 'İzmir'];
  const cities = [
    // Kullanıcının ili (varsa ve listede varsa)
    ...(userCity && allCities.some(c => c.toLowerCase() === userCity.toLowerCase()) && !bigCities.some(b => b.toLowerCase() === userCity.toLowerCase()) ? [userCity] : []),
    // Üç büyük il
    ...bigCities.filter(c => allCities.some(a => a.toLowerCase() === c.toLowerCase())),
    // Geri kalanı alfabetik
    ...allCities.filter(c => !bigCities.some(b => b.toLowerCase() === c.toLowerCase()) && c.toLowerCase() !== userCity?.toLowerCase()).sort((a, b) => a.localeCompare(b, 'tr'))
  ];

  // İlk eklenen avukat sorumlu olur
  const addExistingLawyer = (lawyer: any) => {
    if (!lawyers.find(l => l.id === lawyer.id)) setLawyers([...lawyers, selectedLawyerOf(lawyer, lawyers.length === 0)]);
  };
  const selectableLawyers = existingLawyers.filter((l: any) => l.isActive !== false && !lawyers.some((s) => s.id === l.id));
  const addNewLawyer = () => setLawyers([...lawyers, { name: "", surname: "", barNumber: "", canSign: false, isNew: true }]);
  const updateLawyer = (index: number, field: keyof Lawyer, value: any) => { const updated = [...lawyers]; updated[index] = { ...updated[index], [field]: value }; setLawyers(updated); };
  const removeLawyer = (index: number) => setLawyers(lawyers.filter((_, i) => i !== index));

  const addExistingCreditor = (client: any) => { if (!creditors.find(c => c.id === client.id)) setCreditors([...creditors, { ...client, isNew: false }]); };
  // FINAL-R01 B15-7: müvekkil penceresinde kayıt başarılı olunca rehber listesi yeniden okunur (mevcut GET /clients).
  // Okuma başarısızsa ya da gövde liste değilse eldeki liste korunur; kayıt sonucu kesindir, geri alınmaz.
  const refreshExistingClientsAfterSave = async () => {
    try {
      const clientsRes = await api.get("/clients");
      const refreshed = clientsRes.data?.data;
      if (!Array.isArray(refreshed)) throw new Error("Müvekkil listesi okunamadı");
      setExistingClients(refreshed);
      // İnceleme sonrası (T-01): kayıt SEÇİLİ karttan yapıldıysa karttaki kopya da aynı kimlikli taze liste satırıyla
      // eşitlenir (rehberden çıkarıp yeniden eklemenin vereceği değerler). Mevcut müvekkilde dosya açılışı yalnız
      // kimliği (id) kullanır; diğer alanlar gösterim / önizleme içindir. Kopyaya özgü alan (liste satırında olmayan,
      // ör. adres) korunur. "Yeni" işaretli kopyanın alanları sunucuya gönderildiği için o kopya EZİLMEZ; kayıt taze
      // listede yoksa kopya olduğu gibi kalır.
      setCreditors(prev => prev.map(c => {
        if (!c.id || c.isNew) return c;
        const fresh = refreshed.find((row: any) => row?.id === c.id);
        return fresh ? { ...c, ...fresh, isNew: false } : c;
      }));
    } catch (refreshErr: any) {
      alert(`Müvekkil bilgileri güncellendi, ancak liste yenilenemedi: ${refreshErr?.message || "Bilinmeyen hata"}`);
    }
  };
  const addNewCreditor = () => setCreditors([...creditors, { type: "INDIVIDUAL", name: "", isNew: true }]);
  const updateCreditor = (index: number, field: keyof Party, value: any) => { const updated = [...creditors]; updated[index] = { ...updated[index], [field]: value }; setCreditors(updated); };
  const removeCreditor = (index: number) => setCreditors(creditors.filter((_, i) => i !== index));

  const addExistingDebtor = (debtor: any) => { if (!debtors.find(d => d.id === debtor.id)) setDebtors([...debtors, { ...debtor, isNew: false }]); };
  const addNewDebtor = () => setDebtors([...debtors, { type: "INDIVIDUAL", name: "", isNew: true }]);
  const updateDebtor = (index: number, field: keyof Party, value: any) => { const updated = [...debtors]; updated[index] = { ...updated[index], [field]: value }; setDebtors(updated); };
  const removeDebtor = (index: number) => setDebtors(debtors.filter((_, i) => i !== index));

  const addNewDue = () => setDues([...dues, { type: "PRINCIPAL", description: "", amount: "", dueDate: new Date().toISOString().split("T")[0] }]);
  const updateDue = (index: number, field: keyof DueItem, value: any) => { const updated = [...dues]; updated[index] = { ...updated[index], [field]: value }; setDues(updated); };
  const removeDue = (index: number) => setDues(dues.filter((_, i) => i !== index));

  // ── PR-2a: çok-kalemli alacak girişi yönetimi ───────────────────────────────
  // claimDraftItems[] tek otorite; her mutasyonda dues[] buildDuesFromClaimItem köprüsüyle
  // yeniden türetilir (createCase yine dues[] gönderir). instruments[] DOKUNULMAZ.
  const applyClaimDraftItems = (next: ClaimDraftItem[]) => {
    const allDues = claimItemsToDues(next, caseData.startDate, FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS, openingDebtorIds);
    // Mapping tamamen başarılı olmadan state'i değiştirme; invalid batch UI'da da atomiktir.
    setClaimDraftItems(next);
    setDues(allDues);
    const principalTotal = allDues
      .filter(d => d.type === 'PRINCIPAL')
      .reduce((sum, d) => sum + parseFloat(d.amount || '0'), 0);
    if (principalTotal > 0) setCaseData(prev => ({ ...prev, principalAmount: principalTotal }));
  };
  // S27: nafaka ay ay ayrı kalemdir
  const nafakaCase = caseData.subCategory === "NAFAKA" || caseData.mahiyetKodu === "NAFAKA" || lookups.takipTuru.find(t => t.id === caseData.takipTuruId)?.code === "NAFAKA"
    || String(claimFormBuffer?.kalemTuru ?? "").startsWith("NAFAKA");
  const addNafakaMonths = (rows: NafakaMonth[]) => {
    try {
      assertCaseClaimDraftCurrencies(caseData.currency, rows.map(nafakaClaimRaw));
      applyClaimDraftItems([...claimDraftItems, ...rows.map((row) => ({ id: genClaimDraftItemId(), raw: { id: row.key, ...nafakaClaimRaw(row) } }))]);
      setError("");
      return true;
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : "Nafaka ayları eklenemedi.");
      return false;
    }
  };
  const resetClaimEditor = () => {
    setEditingItemIndex(null);
    setClaimFormBuffer(null);
    setClaimFormSeed(null);
    setClaimEditorKey(k => k + 1);
  };
  const handleAddOrUpdateClaimItem = () => {
    if (!claimFormBuffer || !(Number(claimFormBuffer.bakiyeTutar) > 0)) {
      setError("Alacak kalemi eklemek için geçerli bir bakiye tutarı girin");
      return;
    }
    try {
      mapClaimKalemTuruToDueType(claimFormBuffer.kalemTuru);
    } catch (classificationError) {
      if (classificationError instanceof ClaimKalemTuruValidationError) {
        setError(classificationError.message);
        return;
      }
      throw classificationError;
    }
    if (judgmentFeeInterestUnchosen(claimFormBuffer)) {
      setError(JUDGMENT_FEE_INTEREST_CHOICE_MESSAGE);
      return;
    }
    // K3-L: evrak taramasından zaten eklenmiş evrak elle ikinci kez eklenmez (iki anapara kaydı oluşurdu)
    const ocrDuplicate = findOcrDuplicateOfClaimRaw(claimFormBuffer, instruments);
    if (ocrDuplicate) {
      setError(ocrDuplicateMessage(ocrDuplicate));
      return;
    }
    // K3-L KP-8: aynı fatura (no + tutar + para birimi) ikinci kez eklenmez (iki anapara kaydı oluşurdu)
    if (findDuplicateFaturaIndex(claimFormBuffer, claimDraftItems, editingItemIndex) >= 0) {
      setError(duplicateFaturaMessage(claimFormBuffer));
      return;
    }
    setError("");
    // PR-2a eski-draft guard: düzenlenen kalem artık birebir-legacy passthrough değildir;
    // __legacyDue'yu temizle ki edit, form değerlerinden yeniden türetilsin (sessiz no-op olmasın).
    const cleanRaw = { ...claimFormBuffer };
    delete cleanRaw.__legacyDue;
    const entry: ClaimDraftItem = {
      id: editingItemIndex !== null ? claimDraftItems[editingItemIndex].id : genClaimDraftItemId(),
      raw: cleanRaw,
    };
    try {
      if (editingItemIndex !== null) {
        const updated = [...claimDraftItems];
        updated[editingItemIndex] = entry;
        applyClaimDraftItems(updated);
      } else {
        applyClaimDraftItems([...claimDraftItems, entry]);
      }
    } catch (classificationError) {
      if (classificationError instanceof ClaimKalemTuruValidationError || classificationError instanceof InterestSelectionError || classificationError instanceof ClaimPresentmentDayError) {
        setError(classificationError.message);
        return;
      }
      throw classificationError;
    }
    // K3-L KP-8: taramadan gelen kayıt kullanıcı tarafından incelenip kaleme çevrildi → karar verildi, kuyruktan düşer
    if (cleanRaw.ocrDraftId) setOcrClaimDrafts(prev => prev.filter(d => d.id !== cleanRaw.ocrDraftId));
    resetClaimEditor();
  };
  // ── K3-L KP-8: evrak taramasından gelen, karar bekleyen kayıtlar ────────────────────────────────────────
  // İncele: kayıt alacak kalemi formuna yüklenir; kalem yalnız "Kalemi Listeye Ekle" ile oluşur (kayıt o ana kadar bekler).
  const reviewOcrDraft = (draft: OcrClaimDraft) => {
    const kalemTuru = claimKindForOcrDraft(draft, ocrDraftKinds[draft.id]);
    if (!kalemTuru) {
      setError("Bu belge için önce alacak türünü seçin (varsayılan tür uygulanmaz).");
      return;
    }
    if (ocrDraftCurrencyConflict(draft, caseData.currency)) {
      setError(ocrDraftCurrencyConflictMessage(draft, caseData.currency));
      return;
    }
    setError("");
    setEditingItemIndex(null);
    setClaimFormBuffer(null);
    setClaimFormSeed(claimRawFromOcrDraft(draft, kalemTuru));
    setClaimEditorKey(k => k + 1);
  };
  // Kayıt formdayken çıkarılır / ek belgeye çevrilirse form da boşaltılır (taramadan gelen değer onaysız kaleme dönüşmesin)
  const releaseOcrDraftFromEditor = (draftId: string) => {
    if (claimFormSeed?.ocrDraftId === draftId || (editingItemIndex === null && claimFormBuffer?.ocrDraftId === draftId)) resetClaimEditor();
  };
  // Güvence: formdaki kalem artık karar bekleyen bir tarama kaydına ait değilse (yeniden taramada seçilmedi, çıkarıldı,
  // ek belgeye çevrildi) form boşaltılır. Aksi hâlde gönderimdeki "formda bekleyen kalemi listeye al" kolaylığı
  // taramadan gelen değeri kullanıcı eklemeden kaleme çevirebilirdi.
  useEffect(() => {
    const editorDraftId = claimFormSeed?.ocrDraftId ?? (editingItemIndex === null ? claimFormBuffer?.ocrDraftId : undefined);
    if (editorDraftId && !isOcrDraftPending(ocrClaimDrafts, editorDraftId)) resetClaimEditor();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetClaimEditor her render yenilenir; tetikleyiciler aşağıdakiler
  }, [ocrClaimDrafts, claimFormSeed, claimFormBuffer, editingItemIndex]);
  const keepOcrDraftAsDocumentOnly = (draftId: string) => {
    releaseOcrDraftFromEditor(draftId);
    setOcrClaimDrafts(prev => prev.map(d => (d.id === draftId ? { ...d, status: "DOCUMENT_ONLY" } : d)));
  };
  const reopenOcrDraft = (draftId: string) =>
    setOcrClaimDrafts(prev => prev.map(d => (d.id === draftId ? { ...d, status: "PENDING" } : d)));
  const removeOcrDraft = (draftId: string) => {
    releaseOcrDraftFromEditor(draftId);
    setOcrClaimDrafts(prev => prev.filter(d => d.id !== draftId));
  };
  const handleEditClaimItem = (index: number) => {
    setClaimFormSeed(null);
    setEditingItemIndex(index);
    setClaimFormBuffer(claimDraftItems[index]?.raw ?? null);
    setClaimEditorKey(k => k + 1); // formu initialItems ile yeniden mount et
  };
  const handleDeleteClaimItem = (index: number) => {
    const updated = claimDraftItems.filter((_, i) => i !== index);
    applyClaimDraftItems(updated);
    if (editingItemIndex === index) {
      resetClaimEditor();
    } else if (editingItemIndex !== null && index < editingItemIndex) {
      setEditingItemIndex(editingItemIndex - 1);
    }
  };
  const getTotalDues = () => dues.reduce((sum, d) => sum + (parseFloat(d.amount) || 0), 0);

  const nextStep = () => {
    if (currentStep === 0 && !selectedForm) { setError("Lütfen bir form türü seçin"); return; }
    if (currentStep === 0 && selectedForm?.subForms?.length && !selectedSubForm) { setError("Lütfen bir alt form türü seçin"); return; }
    if (currentStep === 1 && !caseData.fileNumber.trim()) { setError("Takip No zorunludur"); return; }
    if (currentStep === 1 && !caseData.takipTuruId) { setError("Takip türü zorunludur"); return; }
    // K3-L KP-2: dosya faiz türü açıkça seçilmeden ilerlenmez (varsayılan uygulanmaz)
    if (currentStep === 1 && !caseData.interestType) { setError("Dosya faiz türü seçilmelidir (varsayılan uygulanmaz)"); return; }
    // M2-G3c: Dosya Sorumlusu (gerçek kişi) zorunlu — adım-1 İleri'de de enforce (eskiden yalnız
    // final-submit validateCaseCreation/MISSING_RESPONSIBLE bloklıyordu; * işaretiyle tutarsızdı).
    if (currentStep === 1 && !responsiblePerson) { setError("Dosya Operasyon Sorumlusu seçilmelidir"); return; }
    setError(""); setCurrentStep(prev => Math.min(prev + 1, steps.length - 1));
  };

  // B2: Adım-bazlı yumuşak uyarı (ilerlemeyi engellemez). Girdiler submit
  // validasyonuyla (handleSubmitClick → validateCaseCreation) birebir aynıdır;
  // amaç eksiği son adım yerine ilgili adımda erken sinyallemektir.
  const getStepSoftNotice = (): { message: string; severity: "warning" | "info" } | null => {
    // K3-L KP-8: taramadan gelen kayıt karar bekliyorsa önce o söylenir
    if ((currentStep === 4 || currentStep === 5) && pendingOcrClaimDrafts(ocrClaimDrafts).length > 0)
      return { message: pendingOcrDraftsNotice(pendingOcrClaimDrafts(ocrClaimDrafts).length), severity: "warning" };
    if (currentStep === 2 && lawyers.filter(l => l.name && l.surname).length === 0)
      return { message: "Bu adımda henüz avukat eklemediniz. Şimdi ekleyebilir ya da sonra tamamlayabilirsiniz.", severity: "warning" };
    if (currentStep === 3 && creditors.filter(c => c.name).length === 0)
      return { message: "Bu adımda henüz müvekkil eklemediniz. Şimdi ekleyebilir ya da sonra tamamlayabilirsiniz.", severity: "warning" };
    if (currentStep === 4 && caseDebtors.length === 0)
      return { message: "Bu adımda henüz borçlu eklemediniz. Şimdi ekleyebilir ya da sonra tamamlayabilirsiniz.", severity: "warning" };
    if (currentStep === 5 && dues.filter(d => d.amount && parseFloat(d.amount) > 0).length === 0)
      return { message: "Alacak kalemi eklemediniz — dosya oluşturulduktan sonra ekleyebilirsiniz.", severity: "info" };
    return null;
  };

  const goToStep = (stepId: number) => {
    setError("");
    if (stepId === 0) {
      // Step 0'a gidince belge seçiciye dön
      setShowDocumentSelector(true);
      setShowWizard(false);
      setDocumentSource(null);
      setOcrResult(null);
      setSelectedForm(null);
      setSelectedSubForm(null);
    }
    setCurrentStep(stepId);
  };

  const prevStep = () => { 
    setError(""); 
    if (currentStep === 0) {
      // Step 0'da geri akışı:
      // 1. Form listesi görünüyorsa -> belge seçiciye dön
      // 2. Sihirbaz açıksa -> belge seçiciye dön
      // 3. Belge seçici açıksa -> takipler sayfasına dön
      if (!showDocumentSelector && !showWizard) {
        // Form listesi görünüyor - belge seçiciye dön
        setShowDocumentSelector(true);
        setDocumentSource(null);
        setSelectedForm(null);
        setSelectedSubForm(null);
      } else if (showWizard) {
        // Sihirbazdan geri: belge seçiciye dön (belge türü korunur)
        setShowWizard(false);
        setShowDocumentSelector(true);
      } else if (showDocumentSelector) {
        // Belge seçiciden çık - takipler sayfasına dön
        window.history.back();
      }
    } else if (currentStep === 1) {
      // Step 1'den geri: Sihirbaza veya belge seçiciye dön
      if (documentSource) {
        // Belge türü seçilmişse sihirbazı tekrar aç
        setShowWizard(true);
        setShowDocumentSelector(false);
        setSelectedForm(null);
        setSelectedSubForm(null);
      } else {
        // Belge türü seçilmemişse belge seçiciye dön
        setShowDocumentSelector(true);
        setShowWizard(false);
      }
      setCurrentStep(0);
    } else {
      setCurrentStep(prev => Math.max(prev - 1, 0)); 
    }
  };

  const mapCategoryToCaseType = (category: string | undefined): string => {
    // KAMBIYO kategorisi için subCategory'ye göre CHECK veya BOND belirle
    if (category === "KAMBIYO") {
      // subCategory: CEK -> CHECK, SENET -> BOND
      if (caseData.subCategory === "CEK") return "CHECK";
      if (caseData.subCategory === "SENET") return "BOND";
      // Varsayılan: dues'dan belirle
      const firstDue = dues[0];
      if (firstDue?.description?.toLowerCase().includes("çek")) return "CHECK";
      if (firstDue?.description?.toLowerCase().includes("senet") || firstDue?.description?.toLowerCase().includes("bono")) return "BOND";
      return "CHECK"; // Varsayılan
    }
    const mapping: Record<string, string> = { GENEL_ICRA: "GENERAL_EXECUTION", IPOTEK_REHIN: "MORTGAGE", IFLAS: "BANKRUPTCY", KIRA: "RENTAL" };
    return mapping[category || ""] || "GENERAL_EXECUTION";
  };

  // subCategory mapping - Frontend değerlerini Backend enum'una çevir
  const mapSubCategoryToBackend = (subCat: string): "GENEL" | "NAFAKA" | "DOVIZ" | "KIRA" | "CEZA" => {
    switch (subCat) {
      case "NAFAKA": return "NAFAKA";
      case "DOVIZ": return "DOVIZ";
      case "KIRA": return "KIRA";
      case "CEZA": return "CEZA";
      // CEK, SENET, FATURA, ASIL_ALACAK, ILAM -> GENEL
      default: return "GENEL";
    }
  };

  const unsavedInstrumentText = unsavedInstrumentNotice([...claimDraftItems.map((item) => item.raw), claimFormBuffer], FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS);

  // Takip oluştur butonuna basınca - önce validasyon, sonra modal
  const handleSubmitClick = () => {
    setError("");
    // Takip formu bilinmiyorsa dosya türü/alt türü TAHMİN EDİLMEZ (önceden sessizce GENERAL_EXECUTION) → seçim istenir
    if (!selectedForm) {
      setError(CASE_FORM_SELECTION_MISSING_MESSAGE);
      setShowFormSelectionPicker(true);
      return;
    }

    // K3-L KP-8: taramadan gelen kayıt karar beklerken dosya açılmaz — tarama kendiliğinden borç yaratmaz, kayıt da
    // sessizce düşürülmez. Kullanıcı her kaydı kaleme çevirir, yalnız ek belge olarak tutar ya da çıkarır.
    const pendingOcrDrafts = pendingOcrClaimDrafts(ocrClaimDrafts);
    if (pendingOcrDrafts.length > 0) {
      setError(pendingOcrDraftsMessage(pendingOcrDrafts.length));
      setCurrentStep(5);
      return;
    }

    const fxClaimError = caseData.currency !== "TRY" ? fxClaimGap(caseData, draftPrincipal) : null;
    if (fxClaimError) {
      setError(fxClaimError);
      setCurrentStep(1);
      return;
    }

    // Backend'e gönderilecek subCategory değerini hesapla
    const backendSubCategory = mapSubCategoryToBackend(caseData.subCategory);

    // PR-2a: düzenleyicide bekleyen geçerli kalemi (henüz "Listeye Ekle" denmemiş) tek-kalem
    // kolaylığı için listeye dahil et. dues[] daima claimDraftItems[]'tan türetilir; createCase
    // sözleşmesi (dues[]) değişmez. Modal yolunda da listeye işlendiği için state taze kalır.
    let effClaimItems = claimDraftItems;
    let effDues: DueItem[];
    let manualInstruments: CaseInstrumentPayload[];
    // K3-L: taramadan gelen evrakla AYNI evrak elle de listedeyse (ör. eski taslak) açılış yapılmaz — iki anapara kaydı
    const pendingRaw = editingItemIndex === null && claimFormBuffer && Number(claimFormBuffer.bakiyeTutar) > 0 ? claimFormBuffer : null;
    // K3-L KP-8: "formda bekleyen kalemi listeye al" kolaylığı taramadan yüklenen kayıt için GEÇERSİZDİR — o kalem yalnız
    // kullanıcı "Kalemi Listeye Ekle" dediğinde oluşur.
    if (pendingRaw?.ocrDraftId) {
      setError(OCR_SEEDED_ITEM_NOT_ADDED_MESSAGE);
      setCurrentStep(5);
      return;
    }
    for (const raw of [...claimDraftItems.map((ci) => ci.raw), ...(pendingRaw ? [pendingRaw] : [])]) {
      if (judgmentFeeInterestUnchosen(raw)) {
        setError(JUDGMENT_FEE_INTEREST_CHOICE_MESSAGE);
        return;
      }
      const ocrDuplicate = findOcrDuplicateOfClaimRaw(raw, instruments);
      if (ocrDuplicate) {
        setError(ocrDuplicateMessage(ocrDuplicate));
        return;
      }
    }
    // K3-L KP-8: aynı fatura listede iki kez varsa (ör. eski taslak) açılış yapılmaz — iki anapara kaydı
    const listedAndPending = [...claimDraftItems, ...(pendingRaw ? [{ raw: pendingRaw }] : [])];
    for (let i = 0; i < listedAndPending.length; i++) {
      if (findDuplicateFaturaIndex(listedAndPending[i].raw, listedAndPending, i) >= 0) {
        setError(duplicateFaturaMessage(listedAndPending[i].raw));
        return;
      }
    }
    try {
      assertCaseClaimDraftCurrencies(caseData.currency, instruments);
      if (editingItemIndex === null && claimFormBuffer && Number(claimFormBuffer.bakiyeTutar) > 0) {
        assertCaseClaimDraftCurrencies(caseData.currency, [...claimDraftItems.map(item => item.raw), claimFormBuffer]);
        effClaimItems = [...claimDraftItems, { id: genClaimDraftItemId(), raw: claimFormBuffer }];
        applyClaimDraftItems(effClaimItems);
        resetClaimEditor();
      }
      assertCaseClaimDraftCurrencies(caseData.currency, effClaimItems.map(item => item.raw));
      effDues = claimItemsToDues(effClaimItems, caseData.startDate, FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS, openingDebtorIds);
      // PR-2b-2: manuel kambiyo (CEK/SENET) → instruments[] (source:MANUAL). Flag ON'da dues'tan ÇIKARILDI (K1);
      // OFF'ta boş (kambiyo dues'a gitti = PR-2a). createCase'e effDues ile birlikte taşınır.
      manualInstruments = claimItemsToManualInstruments(effClaimItems, FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS);
    } catch (classificationError) {
      if (classificationError instanceof ClaimKalemTuruValidationError
        || classificationError instanceof InterestSelectionError
        || classificationError instanceof ClaimPresentmentDayError
        || (classificationError instanceof Error && classificationError.message === CASE_CLAIM_CURRENCY_MESSAGE)) {
        setError(classificationError.message);
        return;
      }
      throw classificationError;
    }
    // Eski-draft güvenliği: claimDraftItems boş ama dues doluysa (PR-2a öncesi draft / hydrate
    // edilmemiş durum) mevcut dues'u kullan — eski draft SESSİZCE boş gönderilmesin.
    // Yalnız kalem listesi GERÇEKTEN boşken (PR-2a öncesi taslak). Kalemler çek kaydına yönlendiği için dues boş
    // kaldıysa eski `dues` durumuna DÜŞÜLMEZ (düşülseydi aynı çek iki kez yazılırdı).
    if (effDues.length === 0 && effClaimItems.length === 0 && dues.length > 0) {
      effDues = dues;
    }
    // Açılış kalem beyanları: onaya gidecek beyan varsa dosya yalnız GÖSTERİLEN güncel önizlemeyle açılır.
    const openingGateMessage = openingPreviewGate(effDues);
    if (openingGateMessage) {
      setError(openingGateMessage);
      setCurrentStep(5);
      return;
    }
    // Pre-submit validasyon
    const validation = validateCaseCreation({
      takipTuruId: caseData.takipTuruId,
      sorumluPersonelId: responsiblePerson?.id ?? "", // M2-G3c: zorunluluk artık gerçek kişi seçimine bağlı
      mahiyetKodu: caseData.mahiyetKodu,
      lawyers: lawyers.filter(l => l.name && l.surname),
      creditors: creditors.filter(c => c.name),
      caseDebtors: caseDebtors,
      dues: effDues.filter(d => d.amount && parseFloat(d.amount) > 0),
      subCategory: backendSubCategory,
      currency: caseData.currency,
    });

    // Hata varsa goster ve durdur
    if (!validation.valid) {
      setShowValidationPanel(true);
      setError("Lütfen zorunlu alanları doldurun");
      return;
    }

    // Uyari varsa goster ama devam et
    if (validation.warnings.length > 0) {
      setShowValidationPanel(true);
    }

    // Müvekkil seçilmişse masraf mail modalını göster
    const hasClient = creditors.some(c => c.name);
    if (hasClient) {
      pendingSubmissionRef.current = { dues: effDues, manualInstruments };
      setShowExpenseConfirmModal(true);
    } else {
      // Müvekkil yoksa direkt oluştur
      doCreateCase(false, effDues, manualInstruments);
    }
  };

  // Gerçek takip oluşturma fonksiyonu
  const doCreateCase = async (sendExpenseEmail: boolean, duesToSubmit?: DueItem[], manualInstrumentsToSubmit?: CaseInstrumentPayload[]) => {
    setShowExpenseConfirmModal(false);
    if (!selectedForm) {
      // Savunma: hiçbir yol form bilinmeden istek göndermez (mapCategoryToCaseType varsayılanına düşülmez)
      setError(CASE_FORM_SELECTION_MISSING_MESSAGE);
      setShowFormSelectionPicker(true);
      return;
    }
    // K3-L KP-2: dosya faiz türü açıkça seçilmeden dosya açılmaz (adım atlanmış olsa da)
    if (!caseData.interestType) { setError("Dosya faiz türü seçilmelidir (varsayılan uygulanmaz)"); setCurrentStep(1); return; }
    // K3-L KP-8: masraf penceresi yolundan da gelinse, karar bekleyen tarama kaydı varken dosya açılmaz
    if (pendingOcrClaimDrafts(ocrClaimDrafts).length > 0) {
      setError(pendingOcrDraftsMessage(pendingOcrClaimDrafts(ocrClaimDrafts).length));
      setCurrentStep(5);
      return;
    }
    setLoading(true);
    
    // Backend'e gönderilecek subCategory değerini hesapla
    const backendSubCategory = mapSubCategoryToBackend(caseData.subCategory);
    // Lehine aval hedefi yalnız rol AVAL + hedef istekte varken gönderilir (bayat seçim gitmez)
    const sanitizedCaseDebtors = sanitizeAvalTargets(sanitizeCaseDebtorsForSubmit(
      caseDebtors,
      existingDebtors.length > 0 ? existingDebtors as any : undefined
    ));

    try {
      // (try içinde: manuel kambiyo doğrulama hatası eskisi gibi catch'te gösterilir)
      const instrumentsToSubmit: CaseInstrumentPayload[] = FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS
        ? [...instruments, ...(manualInstrumentsToSubmit ?? claimItemsToManualInstruments(claimDraftItems, true))]
        : instruments;
      // Talep yalnız seçildiği andaki önizleme hâlâ gösteriliyorsa VE girdisi gönderilen çek/borçlu girdisiyle aynıysa gider
      const checkPenaltyFormation = buildCheckPenaltyFormationPayload({
        requested: checkPenaltyFormationRequested,
        idempotencyKey: checkPenaltyFormationKey,
        caseDebtors: sanitizedCaseDebtors,
        shownPreview: shownCekPreview && shownCekPreview.previewHash === checkedCekPreviewHash ? shownCekPreview : null,
        currentRequestKey: previewRequestKey(buildCaseOpenCekPreviewRequest(instrumentsToSubmit, sanitizedCaseDebtors)),
      });
      assertCaseClaimDraftCurrencies(caseData.currency, claimDraftItems.map(item => item.raw));
      assertCaseClaimDraftCurrencies(caseData.currency, instrumentsToSubmit);
      // Açılış kalem beyanları: gönderilen kalemlerle AYNI listeden kurulur; önizleme özeti gösterilen önizlemeden gelir.
      const duesForSubmit = duesToSubmit ?? dues;
      const openingDeclarations = buildOpeningClaimRequests(duesForSubmit);
      const openingGateMessage = openingPreviewGate(duesForSubmit);
      if (openingGateMessage) {
        setError(openingGateMessage);
        setCurrentStep(5);
        return;
      }
      const openingClaimRequests = openingDeclarations && openingPreview
        ? { ...openingDeclarations, previewHash: openingPreview.data.onizlemeOzeti }
        : null;
      const response = await api.createCase({
        fileNumber: caseData.fileNumber, executionFileNumber: caseData.executionFileNumber || undefined,
        type: mapCategoryToCaseType(selectedForm?.category), subType: selectedSubForm?.code || selectedForm?.code,
        startDate: caseData.startDate || undefined, notes: caseData.notes || undefined,
        executionPath: caseData.executionPath, caseStatus: caseData.caseStatus,
        executionOfficeId: caseData.executionOfficeId || undefined, uyapBirimKodu: caseData.uyapBirimKodu || undefined,
        hasArticle4Request: caseData.hasArticle4Request, subCategory: backendSubCategory, currency: caseData.currency,
        interestType: caseData.interestType || undefined, nafakaStartDate: caseData.nafakaStartDate || undefined,
        monthlyNafakaAmount: caseData.monthlyNafakaAmount ? parseFloat(caseData.monthlyNafakaAmount) : undefined,
        ...(caseData.currency !== "TRY" ? fxClaimPayload(caseData) : {}),
        // Yeni lookup alanları
        takipTuruId: caseData.takipTuruId || undefined, asamaId: caseData.asamaId || undefined,
        riskId: caseData.riskId || undefined,
        durumEtiketiId: caseData.durumEtiketiId || undefined, mahiyetTipiId: caseData.mahiyetTipiId || undefined,
        mahiyetKodu: caseData.mahiyetKodu || undefined, sorumluPersonelId: caseData.sorumluPersonelId || undefined,
        dahiliNot: caseData.dahiliNot || undefined, muvekkilNotu: caseData.muvekkilNotu || undefined,
        // Masraf mail gönderimi seçeneği
        sendExpenseEmail: sendExpenseEmail,
        // PR-ASSIGN-2b: seçilen personel → backend kanonik kayıt. Yüklendiyse DAİMA dizi (boş []
        // = deselection); /staff yüklenemediyse undefined → backend isDefaultForNewCases'e döner.
        staff: buildStaffPayload(selectedStaff, staffListLoaded),
        lawyers: lawyers.filter(l => l.name && l.surname).map(l => ({ 
          id: l.isNew ? undefined : l.id, 
          name: l.name, 
          surname: l.surname, 
          tckn: l.tckn,
          gender: l.gender,
          barNumber: l.barNumber,
          barCity: l.barCity,
          tbbNo: l.tbbNo,
          vergiDairesi: l.vergiDairesi,
          vergiNo: l.vergiNo,
          phone: l.phone,
          email: l.email,
          bankName: l.bankName,
          iban: l.iban,
          isInHouseCounsel: l.isInHouseCounsel,
          isEmployee: l.isEmployee,
          canSign: l.canSign,
          isResponsible: l.isResponsible || false,
          hasSignatureAuthority: l.hasSignatureAuthority || false,
        })),
        creditors: creditors.filter(c => c.name).map(c => ({ id: c.isNew ? undefined : c.id, type: c.type, name: c.name, identityNo: c.identityNo, taxOffice: c.taxOffice, phone: c.phone, email: c.email, address: c.address })),
        // Yeni CaseDebtor formatı
        caseDebtors: sanitizedCaseDebtors.map(cd => ({
          debtorId: cd.debtorId,
          ...caseDebtorIdentityFields(cd),
          role: cd.role,
          ...(cd.avalForDebtorId ? { avalForDebtorId: cd.avalForDebtorId } : {}),
          liabilityAmount: cd.liabilityAmount,
          liabilityType: cd.liabilityType,
          notificationMode: cd.notificationMode,
          selectedAddressId: cd.selectedAddressId,
          selectedAddressSource: cd.selectedAddressSource,
          addressReason: cd.addressReason,
          addressBasis: cd.addressBasis,
          prepareNotification: cd.prepareNotification,
          ilanenJustification: cd.ilanenJustification,
          caseNote: cd.caseNote,
        })),
        // Eski format (geriye uyumluluk)
        debtors: debtors.filter(d => d.name).map(d => ({ id: d.isNew ? undefined : d.id, type: d.type, name: d.name, identityNo: d.identityNo, taxOffice: d.taxOffice, phone: d.phone, email: d.email, address: d.address })),
        dues: buildCreateCaseDuesPayload(duesForSubmit),
        // "Faiz işler" beyanı + borçlu sorumluluğu seçimi: kaleme yazılmaz; dosya oluşunca ikinci kişinin onayına gider.
        ...(openingClaimRequests ? { openingClaimRequests } : {}),
        // PR-2b-2: OCR instruments[] (source yok=OCR) + manuel kambiyo (source:MANUAL). Flag OFF → yalnız OCR (PR-2a).
        // Modal yolunda manualInstrumentsToSubmit gelmez → claimDraftItems state'ten türetilir (oturmuş).
        instruments: instrumentsToSubmit, // PR-N4b/PR-2b-2: OCR + (bayrak açıkken) manuel kambiyo (CaseInstrumentInputDto[])
        // M2-A3b: gerçek kişi Dosya Sorumlusu create payload'ında — ayrı PATCH YOK (tek atomik istek).
        // Backend A3a tx-İÇİNDE validate+yazar → geçersizse dosya HİÇ oluşmaz (orphan imkânsız);
        // create başarısızsa aşağıdaki catch setError gösterir.
        ...(responsiblePerson ? buildAssignBody(responsiblePerson) : {}),
        // K3-L Faz 2b: çek tazminatı K3 onay talebi — yalnız açık seçim + GÖSTERİLEN güncel önizlemeyle
        ...(checkPenaltyFormation ? { checkPenaltyFormation } : {}),
      });
      const formationMessage = checkPenaltyFormationRequested && !checkPenaltyFormation
        ? CHECK_PENALTY_FORMATION_NOT_SENT_NOTICE
        : describeCheckPenaltyFormationOutcome(response?.checkPenaltyFormation);
      if (formationMessage) alert(formationMessage);
      // Dövizli / karma dosyada otomatik açılış masraf talebi oluşturulmaz: sunucunun nedeni ve gereken bilgi gösterilir
      const openingExpenseMessage = describeOpeningExpenseOutcome(response?.openingExpenseRequest);
      if (openingExpenseMessage) alert(openingExpenseMessage);
      // Açılış kalem beyanlarının sonucu: açılan onay talepleri ve (varsa) açılamayanların nedeni
      const openingClaimMessage = describeOpeningClaimRequestsOutcome(response?.openingClaimRequests);
      if (openingClaimMessage) alert(openingClaimMessage);
      // R06 / S30: kalemlerin zamanaşımı uyarıları ve denetlenmemiş kalemler açılan dosyaya bağlanır; "gördüm" yoksa takip görevi açılır
      const limitationMessage = await linkLimitationWarnings(response.id, [...claimDraftItems.map((item) => item.raw), editingItemIndex === null && Number(claimFormBuffer?.bakiyeTutar) > 0 ? claimFormBuffer : null]); // düzenlenip kaydedilmemiş kopya dosyaya girmez
      if (limitationMessage) alert(limitationMessage);
      const formdaCizelge = editingItemIndex === null && Number(claimFormBuffer?.bakiyeTutar) > 0 && claimFormBuffer?.oranCizelgesi?.length > 0;
      const cizelgeSayisi = claimDraftItems.filter((item) => item.raw?.oranCizelgesi?.length > 0).length + (formdaCizelge ? 1 : 0);
      if (cizelgeSayisi > (openingDeclarations?.rateSchedules?.length ?? 0)) alert(OPENING_RATE_SCHEDULE_REMINDER);
      if (selectedForm) recordUsage(selectedForm.code);
      // Başarılı kayıt sonrası taslağı temizle
      clearCaseWizardDraftState({ tenantId: wizardTenantId, userId: wizardUserId });
      // Yeni takip oluşturuldu - belgeler sekmesine yönlendir
      router.push(`/cases/${response.id}?tab=documents`);
    } catch (err: any) {
      // Evrak kabul reddi (MANUAL/OCR kaynağı kapalı, işlenemeyen evrak) koda göre kaynağa uygun mesaja çevrilir.
      // Taslak (localStorage) ve tarama sonucu (instruments) TEMİZLENMEZ; kaynak değiştirilmez → yeniden giriş yok.
      const lawyerReview = lawyerCreationReviewMessage(err);
      if (lawyerReview) {
        setError(lawyerReview);
        return;
      }
      const debtorNotFoundError = formatCaseDebtorNotFoundError(err);
      if (debtorNotFoundError) {
        setError(debtorNotFoundError);
        return;
      }
      const openingClaimError = formatOpeningClaimCreateError(err);
      if (openingClaimError) {
        // Dosya oluşmadı: taslak korunur, önizleme yenilenir ve kullanıcı kalemler adımına döner.
        setOpeningPreviewNonce((n) => n + 1);
        setCurrentStep(5);
      }
      if (openingClaimError && !formatCaseCreateAdmissionError(err)) {
        // Açılış beyanı reddi (geçersiz beyan / bayat önizleme / kapalı seçim): kendi mesajı; evrak kabul reddi önceliklidir.
        setError(openingClaimError);
        return;
      }
      setError(formatCaseCreateAdmissionError(err) || formatCaseDueValidationError(err) || err.message || "Takip oluşturulurken bir hata oluştu");
    } finally { setLoading(false); }
  };

  const filteredForms = filterFormsByCategory(categoryFilter === "ALL" ? null : categoryFilter);
  const listedClaimItemAggregates = aggregateListedClaimItems(claimDraftItems, caseData.currency);
  // K3-L: taramadan gelen kambiyo kayıtları — kaynak `instruments` durumu; kalem listesi toplamından AYRI gösterilir
  const ocrInstruments = ocrInstrumentsOf(instruments);
  const ocrInstrumentAggregates = aggregateOcrInstruments(instruments);
  // Taslakta TL dışı para birimi varken masraf penceresi "masraflar hesaplanacak / mail gönder" vaadini vermez: otomatik
  // açılış masraf talebine sunucu karar verir ve sonuç dosya oluşturulduktan sonra gösterilir. TL taslakta null.
  const foreignExpenseConfirmCopy = foreignCurrencyExpenseConfirmCopy(
    wizardDraftForeignCurrencies({
      caseCurrency: caseData.currency,
      listedItemCurrencies: listedClaimItemAggregates.map((aggregate) => aggregate.currency),
      instrumentCurrencies: ocrInstrumentAggregates.map((aggregate) => aggregate.currency),
    }),
  );

  return (
    // En az yükseklik: alçak ekranda (yatay telefon) form alanı sıfıra inmez, sayfa kayar.
    <div className="flex min-h-[540px] flex-col" style={{ height: 'calc(100vh - 120px)' }}>
      {loadFailures.length > 0 && (
        /* WSMR-A4l: dogrulanamayan kaynaklar ISIMLE gorunur ve HER adimda
           gorunur kalir. Bos secim havuzu "kayit yok" olarak yorumlanamaz;
           tekrar deneme SALT-OKUMADIR ve hicbir mutasyon uretmez. */
        <div role="alert" className="mb-2 p-2 rounded-lg border border-amber-200 bg-amber-50 text-xs text-amber-800 flex-shrink-0">
          <span className="font-medium">{loadFailures.join(', ')}</span> yüklenemedi;
          ilgili seçim listeleri EKSİK. Boş görünmesi kayıt olmadığı anlamına gelmez.
          <button
            type="button"
            onClick={loadExistingData}
            className="ml-2 underline hover:text-amber-900"
          >
            Tekrar dene
          </button>
        </div>
      )}
      <div className="flex items-center justify-between mb-1 flex-shrink-0">
        <Link href="/cases" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-3 w-3" /> Takiplere Dön
        </Link>
        <div className="flex items-center gap-3">
          {draftLoaded && (lawyers.length > 0 || creditors.length > 0 || caseDebtors.length > 0) && (
            <button
              type="button"
              onClick={() => {
                if (confirm("Taslak silinecek ve tüm girilen bilgiler kaybolacak. Emin misiniz?")) {
                  clearCaseWizardDraftState({ tenantId: wizardTenantId, userId: wizardUserId });
                  window.location.reload();
                }
              }}
              className="text-xs text-orange-600 hover:text-orange-700 hover:underline"
            >
              Taslağı Temizle
            </button>
          )}
          <span className="text-xs text-muted-foreground">{currentStep + 1} / {steps.length}</span>
        </div>
      </div>

      <div className="mb-2 p-2 bg-gradient-to-r from-slate-50 to-gray-50 rounded-lg border flex-shrink-0">
        {/* Stepper - Kompakt */}
        <div className="flex items-center">
          {steps.map((step, index) => (
            <div key={step.id} className="flex items-center flex-1 max-lg:last:flex-none">
              {/* Step Circle */}
              <button
                type="button"
                onClick={() => goToStep(step.id)}
                className={`relative flex flex-col items-center group transition-all ${
                  currentStep === step.id ? 'scale-105' : ''
                }`}
              >
                <div className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold transition-all shadow-sm ${
                  currentStep > step.id 
                    ? 'bg-gradient-to-br from-green-500 to-emerald-600 text-white shadow-green-200' 
                    : currentStep === step.id 
                      ? 'bg-gradient-to-br from-primary to-blue-600 text-white shadow-blue-200 ring-2 ring-primary/20' 
                      : 'bg-white border-2 border-gray-300 text-gray-400 group-hover:border-primary/50'
                }`}>
                  {currentStep > step.id ? (
                    <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" /></svg>
                  ) : (
                    <span>{step.id + 1}</span>
                  )}
                </div>
                {/* Altı ad telefona sığmaz: orada yalnız etkin adımın adı yazar, ötekiler ekran okuyucuya kalır. */}
                <span className={`mt-1 text-[10px] font-medium whitespace-nowrap transition-colors ${currentStep === step.id ? '' : 'max-md:sr-only'} ${
                  currentStep === step.id 
                    ? 'text-primary' 
                    : currentStep > step.id 
                      ? 'text-green-600' 
                      : 'text-gray-500 group-hover:text-gray-700'
                }`}>
                  {step.title}
                </span>
              </button>
              
              {/* Connector Line */}
              {index < steps.length - 1 && (
                <div className="flex-1 mx-1">
                  <div className={`h-0.5 rounded-full transition-all ${
                    currentStep > step.id 
                      ? 'bg-gradient-to-r from-green-500 to-emerald-500' 
                      : 'bg-gray-200'
                  }`} />
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="flex-1 bg-white rounded-lg border p-2 overflow-hidden flex flex-col min-h-0">
        {error && <div className="mb-2 p-2 bg-red-50 border border-red-200 text-red-700 rounded-lg text-xs">{error}</div>}
        {draftLoaded && currentStep >= 1 && !selectedForm && (
          <div role="status" data-testid="form-selection-missing" className="mb-2 p-2 bg-amber-50 border border-amber-300 text-amber-900 rounded-lg text-xs flex flex-wrap items-center justify-between gap-2">
            <span>{CASE_FORM_SELECTION_MISSING_MESSAGE}</span>
            <button type="button" onClick={() => setShowFormSelectionPicker(true)} className="px-2 py-1 bg-amber-600 text-white rounded hover:bg-amber-700 font-medium">
              Takip türünü seç
            </button>
          </div>
        )}

        {currentStep === 0 && (
          // PR-1 layout fix: step-0 kendi içinde scroll'lansın. Ebeveyn (flex-1 ... overflow-hidden
          // flex flex-col min-h-0) yüksekliği sabit; bu sarmalayıcı düz <div> olduğunda uzun form
          // listesi + footer taşıp KESİLİYORDU (son form yarım, Geri/İleri görünmez). flex-1 min-h-0
          // overflow-y-auto ile içerik kayar, footer altta sabit kalır. Adım 1-5 kendi scroll'unu
          // yönetir; bu className yalnız currentStep===0'ı etkiler.
          <div className="flex-1 min-h-0 overflow-y-auto">
            {showDocumentSelector ? (
              <DocumentSourceSelector onSelect={handleDocumentSourceSelect} onSkip={() => { setShowDocumentSelector(false); setShowWizard(false); }} onPoaScan={handlePoaScan} />
            ) : wizardResult ? (
              <WizardResultCard result={wizardResult} onAccept={() => {
                setCaseData(prev => ({ ...prev, subCategory: wizardResult.subCategory, currency: wizardResult.currency as any, interestTypeSuggestion: wizardResult.interestRateType === "DEGISKEN" ? "YASAL" : "SABIT" }));
                setWizardResult(null); if (selectedForm) setCurrentStep(1);
              }} onRestart={() => { setWizardResult(null); setShowWizard(true); }} />
            ) : showWizard && documentSource === "ILAM" ? (
              <CaseWizard onComplete={(result) => { 
                // İlamlı takiplerde öneri sayfasını atla, direkt Takip Bilgileri'ne geç
                const ilamliForm = formMetadata.find(f => f.code === "FORM_2_3_4_5");
                if (ilamliForm) setSelectedForm(ilamliForm);
                
                // İlamlı takip türüne göre mahiyet kodu belirle
                const ilamliMahiyetMap: Record<string, string> = {
                  PARA_ALACAGI: "TAZMINAT",
                  NAFAKA: "NAFAKA",
                  IPOTEK: "IPOTEK",
                  TASINIR_REHNI: "REHIN",
                  TASINIR: "DIGER",      // Taşınır teslimi - para alacağı değil
                  TASINMAZ: "DIGER",     // Taşınmaz teslimi - para alacağı değil
                  TAHLIYE: "TAHLIYE",
                  IS_YAPILMASI: "DIGER", // İşin yapılması - para alacağı değil
                  IRTIFAK: "DIGER",      // İrtifak hakkı - para alacağı değil
                  TEMINAT: "PARA",       // Teminat alacağı
                };
                
                const mahiyetKodu = result.ilamliTakipType 
                  ? ilamliMahiyetMap[result.ilamliTakipType] || "TAZMINAT"
                  : "TAZMINAT";
                
                // Takip türü ve mahiyet ayarla
                const takipTuru = lookups.takipTuru.find(t => t.code === "ILAMLI");
                const mahiyet = lookups.mahiyetTipi.find(m => m.code === mahiyetKodu);
                
                setCaseData(prev => ({ 
                  ...prev, 
                  subCategory: result.subCategory, 
                  currency: result.currency as any, 
                  interestTypeSuggestion: result.interestRateType === "DEGISKEN" ? "YASAL" : "SABIT", 
                  takipTuruId: takipTuru?.id || prev.takipTuruId,
                  mahiyetTipiId: mahiyet?.id || prev.mahiyetTipiId,
                  mahiyetKodu: mahiyetKodu,
                }));
                
                setShowWizard(false); 
                setCurrentStep(1); // Direkt Takip Bilgileri adımına geç
              }} onSkip={() => setShowWizard(false)} />
            ) : showWizard && documentSource === "KAMBIYO" ? (
              <KambiyoWizard 
                onComplete={(result) => { 
                  const kambiyoForm = formMetadata.find(f => f.code === result.suggestedFormCode); 
                  if (kambiyoForm) setSelectedForm(kambiyoForm); 
                  
                  // Senet türüne göre takip türü ve mahiyet güncelle
                  const isCek = result.senetType === "CEK";
                  const takipTuruCode = isCek ? "KAMBIYO_CEK" : "KAMBIYO_SENET";
                  const mahiyetCode = isCek ? "CEK" : "SENET";
                  
                  const takipTuru = lookups.takipTuru.find(t => t.code === takipTuruCode);
                  // PR-D (D5/D3): kanonik KAMBIYO_CEK/KAMBIYO_SENET artık her zaman var → ölü
                  // ILAMSIZ_KAMBIYO + ad-içeren fallback'ler kaldırıldı; miss artık gözlemlenebilir.
                  if (!takipTuru) {
                    console.warn(`[lookup] beklenen takip türü kodu katalogda yok: ${takipTuruCode} (KambiyoWizard) — seed/katalog drift olabilir`);
                  }
                  
                  // Mahiyet tipi - birden fazla fallback ile
                  const mahiyet = lookups.mahiyetTipi.find(m => m.code === mahiyetCode) ||
                                 lookups.mahiyetTipi.find(m => m.name?.toLowerCase().includes(isCek ? "çek" : "senet"));
                  
                  console.log(`[KambiyoWizard] Seçilen: ${result.senetType}`);
                  console.log(`[KambiyoWizard] lookups.mahiyetTipi:`, lookups.mahiyetTipi);
                  console.log(`[KambiyoWizard] Aranan mahiyetCode: ${mahiyetCode}, Bulunan:`, mahiyet);
                  console.log(`[KambiyoWizard] takipTuru:`, takipTuru);
                  
                  setCaseData(prev => ({
                    ...prev,
                    takipTuruId: takipTuru?.id || prev.takipTuruId,
                    mahiyetTipiId: mahiyet?.id || prev.mahiyetTipiId,
                    mahiyetKodu: mahiyetCode,
                    subCategory: isCek ? "CEK" : "SENET",
                    interestTypeSuggestion: "TICARI", // K3-L KP-2: kambiyo için ÖNERİ (kullanıcı seçer)
                  }));
                  
                  // Çek için otomatik alacak kalemleri oluştur (ana para + %10 tazminat)
                  if (isCek) {
                    // Boş ana para kalemi ekle - kullanıcı tutarı girecek
                    setDues([
                      { 
                        type: "PRINCIPAL", 
                        description: "Çek Bedeli", 
                        amount: "", 
                        dueDate: new Date().toISOString().split("T")[0],
                        interestType: "TICARI",
                      },
                    ]);
                  } else {
                    // Senet/Bono için ana para kalemi
                    setDues([
                      { 
                        type: "PRINCIPAL", 
                        description: result.senetType === "BONO" ? "Bono Bedeli" : "Poliçe Bedeli", 
                        amount: "", 
                        dueDate: new Date().toISOString().split("T")[0],
                        interestType: "TICARI",
                      },
                    ]);
                  }
                  
                  setShowWizard(false); 
                  setCurrentStep(1); 
                }} 
                onSkip={() => { setShowWizard(false); const kambiyoForm = formMetadata.find(f => f.code === "FORM_10"); if (kambiyoForm) setSelectedForm(kambiyoForm); }}
                onBack={() => { setShowWizard(false); setShowDocumentSelector(true); }}
              />
            ) : showWizard && documentSource === "SOZLESME" ? (
              <IlamsizWizard 
                initialStep={lastWizardStep}
                onStepChange={(step) => setLastWizardStep(step)}
                initialAnswers={wizardAnswersCache}
                onAnswersChange={(ans) => setWizardAnswersCache(ans)}
                onComplete={(result) => { 
                  const ilamsizForm = formMetadata.find(f => f.code === result.suggestedFormCode); 
                  if (ilamsizForm) setSelectedForm(ilamsizForm); 
                  
                  // Mahiyet ve Takip Türü ayarla
                  const updates: Partial<typeof caseData> = {};
                  
                  if (result.mahiyetCode) {
                    const mahiyet = lookups.mahiyetTipi.find(m => m.code === result.mahiyetCode);
                    if (mahiyet) {
                      updates.mahiyetTipiId = mahiyet.id;
                      updates.mahiyetKodu = result.mahiyetCode;
                    }
                  }
                  
                  if (result.takipTuruCode) {
                    const takipTuru = lookups.takipTuru.find(t => t.code === result.takipTuruCode);
                    if (takipTuru) {
                      updates.takipTuruId = takipTuru.id;
                    }
                  }
                  
                  if (Object.keys(updates).length > 0) {
                    setCaseData(prev => ({ ...prev, ...updates }));
                  }
                  
                  setShowWizard(false); 
                  setCurrentStep(1); 
                }} 
                onSkip={() => { setShowWizard(false); setLastWizardStep(1); setWizardAnswersCache({ isKira: null }); const ilamsizForm = formMetadata.find(f => f.code === "FORM_7"); if (ilamsizForm) setSelectedForm(ilamsizForm); }}
                onBack={() => { setShowWizard(false); setShowDocumentSelector(true); setLastWizardStep(1); setWizardAnswersCache({ isKira: null }); }}
              />
            ) : showWizard ? (
              <FormWizard onComplete={handleWizardComplete} onSkip={() => setShowWizard(false)} />
            ) : (
              <>
                <h2 className="text-xl font-semibold mb-2">İcra Takip Formu Seçin</h2>
                <p className="text-muted-foreground mb-4">Durumunuza uygun formu seçin veya sihirbazı kullanın</p>
                {ocrResult && <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg"><p className="text-sm text-blue-800"><span className="font-medium">🎯 Belge Analizi:</span> {ocrResult.explanation}</p></div>}
                {documentSource && (
                  <div className="mb-4 p-3 bg-gray-50 border rounded-lg flex items-center justify-between">
                    <div className="text-sm"><span className="text-muted-foreground">Dayanak Belge: </span><span className="font-medium">{documentSource === "ILAM" ? "Mahkeme Kararı / İlam" : documentSource === "KAMBIYO" ? "Senet / Bono / Çek" : "Sözleşme / Fatura"}</span></div>
                    <button onClick={() => { setShowDocumentSelector(true); setDocumentSource(null); setOcrResult(null); }} className="text-xs text-primary hover:underline">Değiştir</button>
                  </div>
                )}
                {selectedForm && (
                  <div className="mb-6 p-4 bg-green-50 border border-green-200 rounded-lg">
                    <p className="text-sm text-green-800 font-medium mb-1">✓ Seçilen Form</p>
                    <p className="text-green-900 font-semibold">{selectedForm.title}</p>
                    {selectedSubForm && <p className="text-sm text-green-700">Alt Tür: {selectedSubForm.title}</p>}
                    <button onClick={() => { setSelectedForm(null); setSelectedSubForm(null); }} className="mt-2 text-sm text-green-600 hover:text-green-800 underline">Değiştir</button>
                  </div>
                )}
                {recommendedForm && <div className="mb-6 p-4 bg-yellow-50 border border-yellow-200 rounded-lg"><p className="text-sm text-yellow-800 mb-2 font-medium">🎯 Sihirbaz Önerisi</p><FormCard form={recommendedForm} isSelected={selectedForm?.code === recommendedForm.code} isRecommended onSelect={handleFormSelect} onInfoClick={setDetailModalForm} /></div>}
                <FrequentForms frequentForms={frequentForms} onSelectForm={(code) => { const form = formMetadata.find(f => f.code === code); if (form) handleFormSelect(form); }} selectedFormCode={selectedForm?.code} />
                {recentForms.length > 0 && <RecentForms recentForms={recentForms} onSelectForm={(code) => { const form = formMetadata.find(f => f.code === code); if (form) handleFormSelect(form); }} selectedFormCode={selectedForm?.code} />}
                <div className="mb-4"><CategoryFilter selectedCategory={categoryFilter} onCategoryChange={setCategoryFilter} /></div>
                <div className="space-y-3">{filteredForms.filter(f => f.code !== recommendedForm?.code).map(form => <FormCard key={form.code} form={form} isSelected={selectedForm?.code === form.code} onSelect={handleFormSelect} onInfoClick={setDetailModalForm} />)}</div>
              </>
            )}
          </div>
        )}

        {currentStep === 1 && (
          <div className="space-y-3">
            <div className="flex items-center justify-between mb-2">
              <h2 className="text-base font-semibold">Takip Bilgileri</h2>
              <span className="text-xs bg-primary/10 text-primary px-2 py-0.5 rounded-full">{selectedSubForm?.title || selectedForm?.title}</span>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div><label className="block text-xs font-medium mb-0.5">Takip No <span className="text-red-500">*</span></label><input type="text" name="fileNumber" value={caseData.fileNumber} onChange={handleCaseDataChange} placeholder="2024/1001" className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary" /></div>
              <div><label className="block text-xs font-medium mb-0.5">Takip Tarihi <span className="text-red-500">*</span></label><input type="date" name="startDate" value={caseData.startDate} onChange={handleCaseDataChange} className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary" /></div>
              <div><label className="block text-xs font-medium mb-0.5">Takip Yolu <span className="text-red-500">*</span></label><select name="executionPath" value={caseData.executionPath} onChange={handleCaseDataChange} className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"><option value="HACIZ">Haciz</option><option value="IFLAS">İflas</option><option value="REHIN">Rehin</option><option value="IPOTEK">İpotek</option><option value="TAHLIYE">Tahliye</option></select></div>
              <div><label className="block text-xs font-medium mb-0.5">Statü</label><select name="caseStatus" value={caseData.caseStatus} onChange={handleCaseDataChange} className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"><option value="DERDEST">Derdest</option><option value="ISLEMDE">İşlemde</option><option value="DERKENAR">Derkenar</option></select></div>
              {/* K3-L KP-2: dosya faiz türü AÇIK seçim — varsayılan yok; belge/akış önerisi yalnız ipucu */}
              <div>
                <label htmlFor="case-interest-type" className="block text-xs font-medium mb-0.5">Dosya Faiz Türü <span className="text-red-500">*</span></label>
                <select
                  id="case-interest-type"
                  data-testid="case-interest-type"
                  value={caseData.interestType}
                  onChange={(e) => {
                    const value = e.target.value as "" | "YASAL" | "TICARI" | "SABIT";
                    setCaseData(prev => ({ ...prev, interestType: value, interestTypeSelected: value !== "" }));
                  }}
                  className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"
                >
                  <option value="">Seçiniz</option>
                  <option value="YASAL">Yasal faiz</option>
                  <option value="TICARI">Ticari (avans) faiz</option>
                  <option value="SABIT">Sabit / sözleşme oranı</option>
                </select>
                {!caseData.interestType && caseData.interestTypeSuggestion && (
                  <p data-testid="case-interest-type-suggestion" className="mt-0.5 text-[10px] text-amber-700">
                    Öneri: {caseData.interestTypeSuggestion === "YASAL" ? "Yasal faiz" : caseData.interestTypeSuggestion === "TICARI" ? "Ticari (avans) faiz" : "Sabit / sözleşme oranı"} — seçiminizi yapın
                  </p>
                )}
              </div>
            </div>
            <div className="p-2 bg-gray-50 rounded-lg">
              <label htmlFor="case-currency" className="block text-xs font-medium mb-0.5">Alacağın para birimi</label>
              <select
                id="case-currency"
                value={caseData.currency}
                onChange={(e) => {
                  const currency = e.target.value as typeof caseData.currency;
                  setCaseData(prev => ({
                    ...prev,
                    currency,
                    subCategory: currency === "TRY"
                      ? (prev.subCategory === "DOVIZ" ? "GENEL" : prev.subCategory)
                      : (prev.subCategory === "GENEL" ? "DOVIZ" : prev.subCategory),
                  }));
                }}
                className="w-full max-w-xs rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"
              >
                {["TRY", "USD", "EUR", "GBP", "CHF"].map(code => <option key={code} value={code}>{code === "TRY" ? "TRY (Türk Lirası)" : code}</option>)}
              </select>
              {caseData.currency !== "TRY" && (
                <FxClaimFields value={caseData} currency={caseData.currency} principal={draftPrincipal} onChange={(patch) => setCaseData(prev => ({ ...prev, ...patch }))} />
              )}
            </div>
            <div className="p-2 bg-gray-50 rounded-lg">
              <h3 className="text-xs font-semibold mb-2">İcra Dairesi</h3>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                <div><label className="block text-xs font-medium mb-0.5">İl</label><select value={selectedCity} onChange={e => setSelectedCity(e.target.value)} className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"><option value="">Tüm İller</option>{cities.map(city => <option key={city} value={city}>{city}</option>)}</select></div>
                <div><label className="block text-xs font-medium mb-0.5">İcra Dairesi</label><select value={caseData.executionOfficeId} onChange={e => handleOfficeChange(e.target.value)} className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"><option value="">Seçiniz</option>{filteredOffices.map(office => <option key={office.id} value={office.id}>{office.name}</option>)}</select></div>
                <div><label className="block text-xs font-medium mb-0.5">UYAP Kodu</label><input type="text" name="uyapBirimKodu" value={caseData.uyapBirimKodu} onChange={handleCaseDataChange} placeholder="Otomatik" className={`w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary ${uyapWarning ? 'border-amber-500' : ''}`} /></div>
                <div><label className="block text-xs font-medium mb-0.5">İcra Dosya No</label><input type="text" name="executionFileNumber" value={caseData.executionFileNumber} onChange={handleCaseDataChange} placeholder="2024/12345 E." className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary" /></div>
              </div>
              {selectedOffice && <OfficeBankInfo office={selectedOffice} onUpdate={(updated) => setSelectedOffice({ ...selectedOffice, ...updated })} />}
            </div>
            <div className="p-2 bg-amber-50 rounded-lg"><label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" name="hasArticle4Request" checked={caseData.hasArticle4Request} onChange={handleCaseDataChange} className="w-4 h-4 rounded border-gray-300" /><span className="text-xs font-medium">4. Madde Takip Talebi (İİK m.4)</span></label></div>
            
            <div className="p-2 bg-purple-50 rounded-lg">
              <h3 className="text-xs font-semibold mb-2 text-purple-800">📊 Sınıflandırma</h3>
              {/* PR-D (D2): lookups yüklenememiş VEYA takip türü tanımı boşsa açık sistem-konfig uyarısı (sessiz "Seçiniz" yerine). */}
              {shouldShowLookupBanner(lookupsLoadFailed, lookups.takipTuru.length) && (
                <div className="mb-2 p-2 bg-red-50 border border-red-200 text-red-700 rounded-lg text-xs flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
                  <span>{lookupBannerMessage(lookupsLoadFailed)}</span>
                </div>
              )}
              <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
                <div><label className="block text-xs font-medium mb-0.5">Takip Türü <span className="text-red-500">*</span></label><select name="takipTuruId" value={caseData.takipTuruId} onChange={(e) => handleTakipTuruChange(e.target.value)} className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"><option value="">Seçiniz</option>{lookups.takipTuru.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
                {/* A4 (Dosya Sorumlusu): dropdown yalnız aktif + VIEWER olmayan kullanıcıları gösterir; zaten atanmış değer korunur */}
                {/* M2-G3c: Dosya Sorumlusu = gerçek kişi (Lawyer/StaffMember) picker. User dropdown'unun yerine; zorunlu. */}
                <div><label className="block text-xs font-medium mb-0.5">Dosya Operasyon Sorumlusu <span className="text-red-500">*</span></label><ResponsibleCandidateSelect value={responsiblePerson} onChange={setResponsiblePerson} disabled={loading} /><p className="text-[10px] text-muted-foreground mt-0.5">Dosyanın günlük takibini yürütecek gerçek kişi (avukat veya personel). Hukuki Sorumlu Avukat ile aynı kavram değildir.</p></div>
                <div><label className="block text-xs font-medium mb-0.5">Aşama</label><select name="asamaId" value={caseData.asamaId} onChange={handleCaseDataChange} className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"><option value="">Seçiniz</option>{lookups.asama.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
                <div><label className="block text-xs font-medium mb-0.5">Mahiyet Tipi</label><select name="mahiyetTipiId" value={caseData.mahiyetTipiId} onChange={(e) => { const selectedId = e.target.value; const selectedItem = lookups.mahiyetTipi.find(m => m.id === selectedId); setCaseData(prev => ({ ...prev, mahiyetTipiId: selectedId, mahiyetKodu: selectedItem?.code || '' })); }} className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"><option value="">Seçiniz</option>{lookups.mahiyetTipi.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
                <div><label className="block text-xs font-medium mb-0.5">Mahiyet Kodu</label><input type="text" name="mahiyetKodu" value={caseData.mahiyetKodu} onChange={handleCaseDataChange} placeholder="KIRA, AIDAT" className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary" /></div>
              </div>
            </div>

            <div className="p-2 bg-gray-50 rounded-lg">
              <h3 className="text-xs font-semibold mb-2">📝 Notlar</h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                <ExpandableTextarea name="dahiliNot" label="Dahili Not" value={caseData.dahiliNot} onChange={handleCaseDataChange} placeholder="Büro içi notlar..." />
                <ExpandableTextarea name="muvekkilNotu" label="Müvekkil Notu" value={caseData.muvekkilNotu} onChange={handleCaseDataChange} placeholder="Raporlarda görünür..." />
                <ExpandableTextarea name="notes" label="Genel Not" value={caseData.notes} onChange={handleCaseDataChange} placeholder="Genel notlar..." />
              </div>
            </div>
          </div>
        )}

        {currentStep === 2 && (
          // Telefonda paneller alt alta dizilir ve adımın kendisi kayar; geniş ekranda iki sütun, her panel kendi içinde kayar.
          <div data-testid="wizard-step-2" className="h-full flex flex-col overflow-y-auto md:overflow-hidden">
            {/* Header - Kompakt */}
            <div className="flex items-center justify-between mb-1 flex-shrink-0">
              <div>
                <h2 className="text-sm font-semibold">👨‍⚖️ Avukatlar & Personel</h2>
                <p className="text-[10px] text-muted-foreground">Varsayılan olarak işaretlenenler otomatik seçilir</p>
              </div>
              <a href="/settings/office" target="_blank" className="px-2 py-1 bg-primary text-white text-[10px] rounded hover:bg-primary/90 flex items-center gap-1">
                <Settings className="h-3 w-3" /> Büro Ayarları
              </a>
            </div>

            {/* İki Sütunlu Layout */}
            <div className="shrink-0 md:shrink md:flex-1 grid grid-cols-1 md:grid-cols-2 gap-2 min-h-0 md:overflow-hidden">
              {/* Sol: Seçili Avukatlar */}
              <div className="border rounded p-2 flex flex-col min-h-0 overflow-hidden">
                <h3 className="font-medium mb-1 flex items-center gap-1 text-xs flex-shrink-0">
                  <Users className="h-3 w-3" /> Seçili Avukatlar
                  {lawyers.length > 0 && <span className="text-[10px] bg-primary text-white px-1 py-0.5 rounded-full">{lawyers.length}</span>}
                </h3>

                {selectableLawyers.length > 0 && (
                  <select
                    aria-label="Bürodaki avukatlardan ekle"
                    value=""
                    onChange={(e) => {
                      const secilen = selectableLawyers.find((l: any) => l.id === e.target.value);
                      if (secilen) addExistingLawyer(secilen);
                    }}
                    className="mb-1 w-full flex-shrink-0 rounded border px-1 py-1 text-[11px]"
                  >
                    <option value="">Avukat seçin…</option>
                    {selectableLawyers.map((l: any) => (
                      <option key={l.id} value={l.id}>{l.displayName || `${l.title || "Av."} ${l.name} ${l.surname}`}</option>
                    ))}
                  </select>
                )}

                {lawyers.length === 0 ? (
                  <div className="flex-1 flex items-center justify-center border border-dashed rounded bg-amber-50 border-amber-200">
                    <div className="text-center p-2">
                      <AlertTriangle className="h-5 w-5 mx-auto text-amber-500 mb-1" />
                      <p className="text-amber-800 font-medium text-xs">Dosyaya avukat seçilmedi</p>
                      <p className="text-[10px] text-amber-600">
                        {loadFailures.includes('Avukatlar')
                          ? 'Avukat listesi yüklenemedi; sayfayı yenileyip yeniden deneyin.'
                          : !dataLoaded ? 'Avukat listesi yükleniyor…'
                          : selectableLawyers.length > 0
                            ? 'Varsayılan avukat tanımlı değil; yukarıdaki listeden seçin.'
                            : "Büroda seçilebilecek etkin avukat kaydı yok. Avukat kaydı Büro Ayarları'ndan açılır."}
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="flex-1 overflow-y-auto space-y-1 min-h-0">
                    {lawyers.map((lawyer, index) => (
                      <div key={lawyer.id || index} className={`p-1.5 border rounded text-xs ${lawyer.isResponsible ? 'bg-indigo-50 border-indigo-200' : 'bg-gray-50'}`}>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-1">
                            <Users className={`h-3 w-3 ${lawyer.isResponsible ? 'text-indigo-600' : 'text-gray-500'}`} />
                            <span className="font-medium text-[11px]">{lawyer.displayName || `${lawyer.title || "Av."} ${lawyer.name} ${lawyer.surname}`}</span>
                          </div>
                          <button type="button" onClick={() => {
                            setLawyers(prev => {
                              const removed = prev[index];
                              const updated = prev.filter((_, i) => i !== index);
                              if (removed?.isResponsible && updated.length > 0) updated[0] = { ...updated[0], isResponsible: true };
                              return updated;
                            });
                          }} className="p-0.5 text-gray-400 hover:text-red-600 rounded">
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                        <div className="flex items-center gap-2 mt-1 pt-1 border-t text-[10px]">
                          <label className="flex items-center gap-0.5 cursor-pointer">
                            <input type="radio" name="responsible" checked={lawyer.isResponsible || false} onChange={() => {
                              const updated = [...lawyers];
                              updated.forEach((l, i) => { l.isResponsible = i === index; });
                              setLawyers(updated);
                            }} className="w-2.5 h-2.5" />
                            <span className={lawyer.isResponsible ? "font-medium text-indigo-700" : ""}>Sorumlu</span>
                          </label>
                          <label className="flex items-center gap-0.5 cursor-pointer">
                            <input type="checkbox" checked={lawyer.hasSignatureAuthority || false} onChange={(e) => {
                              const updated = [...lawyers];
                              updated[index] = { ...updated[index], hasSignatureAuthority: e.target.checked };
                              setLawyers(updated);
                            }} className="w-2.5 h-2.5 rounded" />
                            <span className={lawyer.hasSignatureAuthority ? "font-medium text-amber-700" : ""}>İmza Yetkisi</span>
                          </label>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Sağ: Seçili Personel */}
              <div className="border rounded p-2 flex flex-col min-h-0 overflow-hidden bg-gray-50">
                <div className="flex items-center justify-between mb-1 flex-shrink-0">
                  <h3 className="font-medium flex items-center gap-1 text-xs">
                    👥 Seçili Personel
                    {selectedStaff.length > 0 && <span className="text-[10px] bg-orange-500 text-white px-1 py-0.5 rounded-full">{selectedStaff.length}</span>}
                  </h3>
                </div>

                {selectedStaff.length === 0 ? (
                  <div className="flex-1 flex items-center justify-center border border-dashed rounded bg-white">
                    <div className="text-center p-2">
                      <Users className="h-5 w-5 mx-auto text-gray-400 mb-1" />
                      <p className="text-gray-500 text-xs">Personel seçilmedi</p>
                      <p className="text-[10px] text-gray-400">Varsayılan personeller otomatik eklenir</p>
                    </div>
                  </div>
                ) : (
                  <div className="flex-1 overflow-y-auto space-y-1 min-h-0">
                    {selectedStaff.map((staff, index) => (
                      <div key={staff.id || index} className="p-1.5 bg-white border rounded flex items-center justify-between text-xs">
                        <div>
                          <span className="font-medium text-[11px]">{staff.firstName} {staff.lastName}</span>
                          <span className="ml-1 text-[10px] text-gray-500">({staff.staffType})</span>
                        </div>
                        <button type="button" onClick={() => setSelectedStaff(selectedStaff.filter((_, i) => i !== index))} className="p-0.5 text-gray-400 hover:text-red-600 rounded">
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <p className="text-[10px] text-amber-600 mt-1 p-1 bg-amber-50 rounded border border-amber-200 flex-shrink-0">
                  ℹ️ Personel dosyaya kaydedilir; ancak UYAP/resmi takip belgelerinde görünmez.
                </p>
              </div>
            </div>

            {/* Vekalet Uyarı Bandı */}
            {poaWarnings.length > 0 && creditors.length > 0 && (
              <div className="mt-1 p-1.5 bg-amber-50 border border-amber-300 rounded flex-shrink-0">
                <div className="flex items-center gap-1">
                  <AlertTriangle className="h-3 w-3 text-amber-600" />
                  <p className="text-[10px] text-amber-800">⚠️ Vekalet kaydı / kapsam kontrolü uyarısı</p>
                </div>
              </div>
            )}
          </div>
        )}

        {currentStep === 3 && (
          // Telefonda paneller alt alta dizilir ve adımın kendisi kayar; geniş ekranda iki sütun, her panel kendi içinde kayar.
          <div data-testid="wizard-step-3" className="h-full flex flex-col overflow-y-auto md:overflow-hidden">
            {/* Header - Kompakt */}
            <div className="flex items-center justify-between flex-shrink-0 mb-1">
              <div>
                <h2 className="text-sm font-semibold">👥 Müvekkiller / Alacaklılar</h2>
                <p className="text-[10px] text-muted-foreground">
                  Takipte yer alacak müvekkilleri seçin veya yeni ekleyin
                </p>
              </div>
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => setShowNewClientModal(true)}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[10px] bg-emerald-500 text-white rounded hover:bg-emerald-600"
                >
                  <Plus className="h-3 w-3" /> Şahıs Ekle
                </button>
                <PoaScannerWizard
                  asButton={true}
                  onScanComplete={async (result) => {
                    try {
                      // Vekaletname alanları /clients gövdesine konmaz (ClientService
                      // okumaz, ValidationPipe düşürür); vekalet müvekkil oluşturulduktan
                      // sonra kanonik POST /poa ile kaydedilir.
                      const clientData = {
                        type: result.clientType,
                        firstName: result.firstName,
                        lastName: result.lastName,
                        companyName: result.companyName,
                        tckn: result.tckn,
                        vkn: result.vkn,
                        taxOffice: result.taxOffice,
                        phone: result.phone,
                        email: result.email,
                        address: result.address,
                        city: result.city,
                        district: result.district,
                        canCollect: result.canCollect,
                        canWaive: result.canWaive,
                        canSettle: result.canSettle,
                        canRelease: result.canRelease,
                      };
                      const response = await api.post("/clients", withClientCreateContacts(clientData));
                      const savedClient = readClientCreateResult(response);
                      if (savedClient._existingReturned) alert(CLIENT_EXISTING_RETURNED_MESSAGE);
                      // Taranan vekaletname bilgisi varsa kanonik /poa ile kaydet
                      // (avukat eşleştirmesi tarama akışındaki #1 ile aynı).
                      if (savedClient?.id && hasPoaInput(result)) {
                        try {
                          await api.post("/poa", {
                            ...buildPoaCreatePayload(savedClient.id, result),
                            lawyerIds: resolveLawyerIdsFromScan(result, existingLawyers),
                          });
                        } catch (poaErr) {
                          alert(poaCreateFailureMessage(poaErr, savedClient.displayName || savedClient.name || savedClient.id));
                        }
                      }
                      // Müvekkil kaydı tamamlandı; liste yenileme reddi bu seçimi geri alamaz.
                      addExistingCreditor(savedClient);
                      try {
                        const clientsRes = await api.get("/clients");
                        setExistingClients(clientsRes.data?.data || []);
                      } catch (refreshErr: any) {
                        alert(`Müvekkil kaydedildi, ancak liste yenilenemedi: ${refreshErr.message || "Bilinmeyen hata"}`);
                      }
                    } catch (err: any) {
                      alert(err.message || "Müvekkil kaydedilemedi");
                    }
                  }}
                />
              </div>
            </div>

            <div className="shrink-0 md:shrink md:flex-1 grid grid-cols-1 md:grid-cols-2 gap-2 min-h-0 md:overflow-hidden">
              {/* Sol Panel: Müvekkil Rehberi */}
              <div className="border rounded p-2 flex flex-col min-h-0 overflow-hidden">
                <h3 className="font-medium mb-1 flex items-center gap-1 text-xs flex-shrink-0">
                  <Search className="h-3 w-3" /> Müvekkil Rehberi
                </h3>
                <div className="flex-1 overflow-hidden">
                  <CreditorDirectoryPanel
                    existingClients={existingClients}
                    selectedClients={creditors}
                    onAddClient={addExistingCreditor}
                    onEditClient={(client) => {
                      setShowNewClientModal(true);
                    }}
                    onSaved={refreshExistingClientsAfterSave}
                  />
                </div>
              </div>

              {/* Sağ Panel: Seçili Müvekkiller */}
              <div className="border rounded p-2 flex flex-col min-h-0 overflow-hidden">
                <h3 className="font-medium mb-1 flex items-center gap-1 text-xs flex-shrink-0">
                  <Users className="h-3 w-3" /> Bu Takip İçin Seçili Müvekkiller
                  {creditors.length > 0 && (
                    <span className="text-[10px] bg-primary text-white px-1 py-0.5 rounded-full">
                      {creditors.length}
                    </span>
                  )}
                </h3>

                {creditors.length === 0 ? (
                  <div className="flex-1 flex items-center justify-center border border-dashed rounded">
                    <div className="text-center p-2">
                      <AlertCircle className="h-5 w-5 mx-auto text-muted-foreground mb-1" />
                      <p className="text-muted-foreground text-xs">Henüz müvekkil seçilmedi</p>
                      <p className="text-[10px] text-muted-foreground">
                        Sol panelden mevcut müvekkil seçin
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="flex-1 overflow-y-auto space-y-1 min-h-0">
                    {creditors.map((creditor, index) => (
                      <SelectedCreditorCard
                        key={creditor.id || index}
                        creditor={creditor}
                        onRemove={() => removeCreditor(index)}
                        onSaved={refreshExistingClientsAfterSave}
                      />
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Vekalet Uyarı Bandı */}
            {poaWarnings.length > 0 && (
              <div className="mt-1 p-1.5 bg-amber-50 border border-amber-300 rounded flex-shrink-0">
                <div className="flex items-start gap-1">
                  <AlertTriangle className="h-3 w-3 text-amber-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <p className="text-[10px] font-medium text-amber-800">⚠️ Vekalet Uyarısı ({poaWarnings.length})</p>
                    <div className="space-y-0.5 mt-0.5 max-h-28 overflow-y-auto">
                      {poaWarnings.map((warning, idx) => (
                        <p key={idx} className="text-[10px] text-amber-700">
                          <span className="font-medium">{warning.clientName}</span> - {warning.lawyerName}: {warning.message}
                        </p>
                      ))}
                    </div>
                    <div className="mt-1 flex gap-1">
                      <Link
                        href="/settings/clients"
                        target="_blank"
                        className="px-2 py-0.5 bg-amber-600 text-white text-[10px] rounded hover:bg-amber-700 flex items-center gap-0.5"
                      >
                        <FileCheck className="h-2.5 w-2.5" />
                        Vekalet Ekle
                      </Link>
                      <button
                        type="button"
                        onClick={() => setPoaWarnings([])}
                        className="px-2 py-0.5 border border-amber-400 text-amber-700 text-[10px] rounded hover:bg-amber-100"
                      >
                        Devam Et
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {currentStep === 4 && (
          <div className="h-full flex flex-col overflow-hidden">
            <DebtorStep
              selectedDebtors={caseDebtors}
              onDebtorsChange={handleCaseDebtorsChange}
              creditors={creditors.map((c) => ({ name: c.name, identityNo: c.identityNo }))}
              onDebtInfoDetected={(debtInfo, documentType) => {
                // K3-L KP-8: tek belge taraması kullanıcı teyidi olmadan BORÇ YARATMAZ. Önceden burada `dues`'a doğrudan
                // anapara yazılıyordu: kalem listesinde görünmüyor, kullanıcı kalem eklemezse görünmeden gönderiliyor,
                // eklerse sessizce siliniyordu; dosya para birimi de sorulmadan değiştiriliyordu. Artık kayıt alacak
                // kalemleri adımında karar bekler; kalem yalnız kullanıcı formda inceleyip eklediğinde oluşur.
                const draft = ocrClaimDraftFromDebtInfo(debtInfo, documentType);
                if (draft) setOcrClaimDrafts(prev => mergeOcrClaimDrafts(prev, [draft], { listedItems: claimDraftItems }));
              }}
              onInstrumentsDetected={(detected) => {
                // PR-N4b: seçili kambiyo enstrümanları → instruments[] (REPLACE, S3); dues'a PRINCIPAL KONMAZ (K1).
                // Kambiyo PRINCIPAL'ı backend instruments[] üzerinden gider (N3-wire); çek dues'a yazılmaz.
                // K3-L KP-8: fatura / diğer belge `instruments[]`'a GİRMEZ (sunucu evrak olarak kabul etmez); alacak
                // kalemleri adımında karar bekleyen kayıt olur. Seçim her kabulde yenilenir (REPLACE'in eşi).
                const { kambiyo, drafts } = splitDetectedInstruments(detected);
                setInstruments(selectedInstrumentsToPayload(kambiyo));
                setOcrClaimDrafts(prev => mergeOcrClaimDrafts(prev, drafts, { replacePendingMulti: true, listedItems: claimDraftItems }));
              }}
            />
          </div>
        )}

        {currentStep === 5 && (
          // Adım 0 ile aynı yerleşim kuralı: ebeveyn sabit yükseklikli ve overflow-hidden. Önceden bu sarmalayıcı
          // min-h-[600px] düz <div> olduğundan kalemler ekliyken içerik (taslak belge düğmeleri dahil) footer altında
          // KESİLİYOR, kaydırılamıyordu. Artık bu alan kendi içinde kayar; footer altta görünür kalır.
          // `overflow-x-hidden`: kalem editöründen gelen birkaç piksellik yatay taşma, dikey alanı daraltan bir yatay kaydırma
          // çubuğu çıkarıyordu (tarayıcıda ölçüldü: 1105 / 1103 px).
          <div data-testid="wizard-claims-step-scroll" className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden space-y-3">
            {ocrInstruments.length > 0 && (
              <div className="border rounded-lg p-3 bg-emerald-50/40" data-testid="wizard-ocr-instruments">
                <h3 className="text-sm font-semibold mb-1">Evrak Taramasından Gelen Kayıtlar ({ocrInstruments.length})</h3>
                <p className="text-[11px] text-slate-600 mb-2">
                  Dosya açılışında her biri evrak kaydı ve tek anapara kalemi olarak oluşur; aşağıdaki alacak kalemlerine ayrıca
                  eklemeyin. Değiştirmek için borçlular adımındaki evrak taramasını kullanın.
                </p>
                <ul className="space-y-1">
                  {ocrInstruments.map((ins, i) => (
                    <li
                      key={`${ins.type}-${ins.documentNo}-${i}`}
                      className="rounded border px-2 py-1.5 text-sm bg-white"
                      data-testid="wizard-ocr-instrument-row"
                    >
                      <span className="font-medium">{INSTRUMENT_TYPE_LABELS[ins.type] ?? "Evrak"}</span>
                      {ins.documentNo ? ` ${ins.documentNo}` : ""}
                      {` — ${Number(ins.amount).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${ins.currency || "TRY"}`}
                      {ins.issueDate ? ` · ${ins.issueDate}` : ""}
                      {ins.bankName ? ` · ${ins.bankName}` : ""}
                      <span className="ml-2 text-[11px] text-emerald-700">Kaynak: evrak tarama</span>
                    </li>
                  ))}
                </ul>
                {ocrInstrumentAggregates.length > 0 && (
                  <div className="mt-3 border-t border-emerald-200 pt-3">
                    <p className="text-xs font-medium text-emerald-800">Evrak Taramasından Gelen Kayıtlar Toplamı</p>
                    <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1" data-testid="wizard-ocr-instruments-aggregate">
                      {ocrInstrumentAggregates.map((aggregate) => (
                        <div key={aggregate.currency} className="flex items-baseline gap-1 text-sm">
                          <dt className="font-medium text-emerald-700">{aggregate.currency}</dt>
                          <dd className="font-semibold text-emerald-950">
                            {aggregate.amount.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            )}
            {ocrClaimDrafts.length > 0 && (
              <div className="border border-amber-300 rounded-lg p-3 bg-amber-50/60" data-testid="wizard-ocr-claim-drafts">
                <h3 className="text-sm font-semibold mb-1">
                  Evrak Taramasından Gelen, Karar Bekleyen Kayıtlar ({pendingOcrClaimDrafts(ocrClaimDrafts).length})
                </h3>
                <p className="text-[11px] text-slate-700 mb-2">
                  Tarama sonucu kendiliğinden alacak kalemi oluşturmaz. Her kaydı inceleyip kalem olarak ekleyin, yalnız ek
                  belge olarak tutun ya da çıkarın. Karar bekleyen kayıt varken dosya açılmaz.
                </p>
                <ul className="space-y-1">
                  {ocrClaimDrafts.map((draft) => {
                    const pending = draft.status === "PENDING";
                    const currencyConflict = ocrDraftCurrencyConflict(draft, caseData.currency);
                    const kindReady = claimKindForOcrDraft(draft, ocrDraftKinds[draft.id]) !== null;
                    const inEditor = claimFormSeed?.ocrDraftId === draft.id;
                    return (
                      <li
                        key={draft.id}
                        className="rounded border px-2 py-1.5 text-sm bg-white"
                        data-testid="wizard-ocr-claim-draft-row"
                        data-status={draft.status}
                        data-kind={draft.kind}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span>
                            <span className="font-medium">{ocrDraftDocumentLabel(draft)}</span>
                            {draft.documentNo ? ` ${draft.documentNo}` : ""}
                            {draft.amount !== null
                              ? ` — ${draft.amount.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${draft.currency}`
                              : " — tutar okunamadı"}
                            {draft.issueDate ? ` · düzenleme ${draft.issueDate}` : ""}
                            {draft.dueDate ? ` · vade ${draft.dueDate}` : ""}
                            <span className="ml-2 text-[11px] text-amber-800">Kaynak: evrak tarama</span>
                          </span>
                          <span className="flex flex-wrap items-center gap-2 shrink-0">
                            {pending && draft.kind === "DIGER" && (
                              <select
                                data-testid="ocr-draft-kind"
                                aria-label="Belgenin alacak türü"
                                className="border rounded px-1.5 py-0.5 text-xs"
                                value={ocrDraftKinds[draft.id] ?? ""}
                                onChange={(e) => setOcrDraftKinds(prev => ({ ...prev, [draft.id]: e.target.value }))}
                              >
                                <option value="">Alacak türünü seçin</option>
                                {OCR_DIGER_CLAIM_KINDS.map((option) => (
                                  <option key={option.value} value={option.value}>{option.label}</option>
                                ))}
                              </select>
                            )}
                            {pending && (
                              <button
                                type="button"
                                data-testid="ocr-draft-review"
                                disabled={!kindReady || currencyConflict}
                                onClick={() => reviewOcrDraft(draft)}
                                className="text-xs text-blue-700 hover:underline disabled:text-slate-400 disabled:no-underline"
                              >
                                İncele ve kalem olarak ekle
                              </button>
                            )}
                            {pending && (
                              <button
                                type="button"
                                data-testid="ocr-draft-document-only"
                                onClick={() => keepOcrDraftAsDocumentOnly(draft.id)}
                                className="text-xs text-slate-700 hover:underline"
                              >
                                Yalnız ek belge (borç oluşturma)
                              </button>
                            )}
                            {!pending && (
                              <button
                                type="button"
                                data-testid="ocr-draft-reopen"
                                onClick={() => reopenOcrDraft(draft.id)}
                                className="text-xs text-slate-700 hover:underline"
                              >
                                Kararı geri al
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid="ocr-draft-remove"
                              onClick={() => removeOcrDraft(draft.id)}
                              className="text-xs text-red-500 hover:underline"
                            >
                              Çıkar
                            </button>
                          </span>
                        </div>
                        {pending && currencyConflict && (
                          <p className="mt-1 text-[11px] text-red-700" data-testid="ocr-draft-currency-conflict">
                            {ocrDraftCurrencyConflictMessage(draft, caseData.currency)}
                          </p>
                        )}
                        {pending && inEditor && (
                          <p className="mt-1 text-[11px] text-blue-800" data-testid="ocr-draft-in-editor">
                            Aşağıdaki formda inceleniyor. Kalem, &quot;Kalemi Listeye Ekle&quot; dediğinizde oluşur.
                          </p>
                        )}
                        {!pending && (
                          <p className="mt-1 text-[11px] text-slate-700" data-testid="ocr-draft-document-only-note">
                            Yalnız ek belge: bu kayıt alacak kalemi oluşturmaz. Belgeyi dosya açıldıktan sonra Belgeler
                            sekmesinden yükleyin.
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {claimDraftItems.length > 0 && (
              <div className="border rounded-lg p-3 bg-blue-50/40">
                <h3 className="text-sm font-semibold mb-2">Eklenen Alacak Kalemleri ({claimDraftItems.length})</h3>
                <ul className="space-y-1">
                  {claimDraftItems.map((ci, i) => (
                    <li
                      key={ci.id}
                      className={`flex items-center justify-between gap-2 rounded border px-2 py-1.5 text-sm bg-white ${editingItemIndex === i ? 'ring-2 ring-blue-400' : ''}`}
                    >
                      <span className="truncate">
                        <span className="font-medium">{claimDescriptionOrUndefined(ci.raw?.__legacyDue?.description) || nafakaDueFields(ci.raw).description || claimItemKalemLabel(ci.raw?.kalemTuru)}</span>
                        {ci.raw?.bakiyeTutar ? ` — ${Number(ci.raw.bakiyeTutar).toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ${ci.raw?.currency || 'TRY'}` : ''}
                        {ci.raw?.vadeTarihi ? ` · ${ci.raw.vadeTarihi}` : ''}
                        {uncheckedLimitationInput(ci.raw) ? <span className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800" data-testid="claim-item-limitation-unchecked">Zamanaşımı denetlenemedi</span> : null}
                        {ci.raw?.ocrDraftId ? <span className="ml-2 text-[11px] text-emerald-700" data-testid="claim-item-ocr-source">Kaynak: evrak tarama (incelendi)</span> : null}
                        {/* Evrak kaydına yönlenen kalemde (çek / senet) açılış beyanı GÖNDERİLMEZ: önceki türde girilmiş beyan "onaya gidecek" diye gösterilmez. */}
                        {(() => {
                          const chips = listedItemOpeningChips(ci.raw, openingUnavailableReason(String(ci.raw?.kalemTuru ?? "")) !== null);
                          return (
                            <>
                              {chips.labels.map((etiket) => (
                                <span key={etiket} data-testid="claim-item-opening-chip" className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-700">{etiket}</span>
                              ))}
                              {chips.notSent && (
                                <span data-testid="claim-item-opening-chip-not-sent" className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800">{OPENING_DECLARATION_NOT_SENT_LABEL}</span>
                              )}
                            </>
                          );
                        })()}
                      </span>
                      <span className="flex items-center gap-2 shrink-0">
                        <button type="button" onClick={() => handleEditClaimItem(i)} className="text-xs text-blue-600 hover:underline">Düzenle</button>
                        <button type="button" onClick={() => handleDeleteClaimItem(i)} className="text-xs text-red-500 hover:underline">Sil</button>
                      </span>
                    </li>
                  ))}
                </ul>
                {listedClaimItemAggregates.length > 0 && (
                  <div className="mt-3 border-t border-blue-200 pt-3">
                    <p className="text-xs font-medium text-blue-800">Listelenen Alacak Kalemleri Toplamı</p>
                    <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1" data-testid="listed-claim-items-live-aggregate">
                      {listedClaimItemAggregates.map((aggregate) => (
                        <div key={aggregate.currency} className="flex items-baseline gap-1 text-sm">
                          <dt className="font-medium text-blue-700">{aggregate.currency}</dt>
                          <dd className="font-semibold text-blue-950">
                            {aggregate.amount.toLocaleString("tr-TR", {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            })}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            )}
            {nafakaCase && (
              <NafakaMonthsForm existingKeys={claimDraftItems.flatMap((ci) => ci.raw?.nafakaAnahtari ?? [])} onSubmit={addNafakaMonths} />
            )}
            {hasBouncedCheckItem(claimDraftItems.map((ci) => ci.raw)) && !cekFormationAvailable && (
              <p
                data-testid="check-penalty-formation-unavailable"
                className="rounded border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-700"
              >
                {FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS ? CHECK_PENALTY_FORMATION_INCOMPLETE_NOTICE : CHECK_PENALTY_FORMATION_UNAVAILABLE_NOTICE}
              </p>
            )}
            {cekFormationAvailable && (
              <label
                data-testid="check-penalty-formation-option"
                className="flex items-start gap-2 rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900"
              >
                <input
                  type="checkbox"
                  data-testid="check-penalty-formation-checkbox"
                  className="mt-0.5"
                  checked={checkPenaltyFormationRequested}
                  disabled={!cekPreviewCurrent || shownCekPreview?.durum !== "HESAPLANDI"}
                  onChange={(e) => {
                    setCheckedCekPreviewHash(e.target.checked ? shownCekPreview?.previewHash ?? null : null);
                    setCheckPenaltyFormationRequested(e.target.checked);
                  }}
                />
                <span>
                  <span className="font-medium">Karşılıksız çek tazminatı için onay talebi aç</span>
                  <span className="block text-[11px] font-medium" data-testid="check-penalty-formation-preview">
                    {!cekPreviewCurrent
                      ? "Taslak tazminat sunucuda hesaplanıyor…"
                      : shownCekPreview?.durum === "HESAPLANDI" && shownCekPreview.tazminat
                        ? `Sunucu taslak tutarı: ${shownCekPreview.tazminat.tutar.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${shownCekPreview.tazminat.paraBirimi} — sorumlu: ${shownCekPreview.tazminat.sorumluTempIds
                            .map((id) => submitCaseDebtors.find((cd) => cd.debtorId === id)?.debtor?.name || id)
                            .join(", ")}`
                        : shownCekPreview?.aciklama}
                  </span>
                  <span className="block text-[11px]">
                    {CHECK_PENALTY_DRAFT_NOTICE}. Tazminat sunucuda hesaplanır; dosya açıldıktan sonra ikinci avukat onayına
                    gider ve kalem yalnız onayla oluşur. Talep, dosyada mali düzenleme yetkiniz varsa açılır (dosya
                    yetkileri ofis yönetimince verilir); açılamazsa nedeni gösterilir ve dosya yine oluşturulur. Bu iç onay,
                    icra dairesine / UYAP'a gönderim değildir.
                  </span>
                </span>
              </label>
            )}
            {hesapTarihiNotice && (
              <div
                data-testid="wizard-hesap-tarihi-notice"
                className="mb-2 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-900"
              >
                {hesapTarihiNotice}
              </div>
            )}
            <ProfessionalClaimItemForm
              key={claimEditorKey}
              initialItems={editingItemIndex !== null && claimDraftItems[editingItemIndex] ? [claimDraftItems[editingItemIndex].raw] : claimFormSeed ? [claimFormSeed] : undefined}
              caseType={selectedForm?.category}
              formCode={selectedForm?.code}
              currency={caseData.currency || "TRY"}
              takipTuruCode={lookups.takipTuru.find(t => t.id === caseData.takipTuruId)?.code}
              mahiyetKodu={caseData.mahiyetKodu}
              documentSource={documentSource}
              borcluSayisi={caseDebtors.length || 1}
              caseDebtors={claimFormCaseDebtors}
              fileNumber={caseData.fileNumber}
              takipTarihi={caseData.startDate}
              hesapTarihi={hesapTarihi}
              onHesapTarihiChange={handleHesapTarihiChange}
              executionOffice={executionOffices.find(o => o.id === caseData.executionOfficeId) ? {
                name: executionOffices.find(o => o.id === caseData.executionOfficeId)!.name,
                city: executionOffices.find(o => o.id === caseData.executionOfficeId)!.city,
                uyapCode: executionOffices.find(o => o.id === caseData.executionOfficeId)!.uyapCode,
              } : undefined}
              creditors={creditors.map(c => ({
                clientId: c.isNew ? undefined : c.id,
                type: c.type,
                name: c.name,
                ...partyIdentityFields(c),
                taxOffice: c.taxOffice,
                address: c.address,
              }))}
              lawyers={lawyers.map(l => ({
                name: `${l.name} ${l.surname}`,
                barNumber: l.barNumber || '',
                barCity: l.barCity || '',
              }))}
              debtors={caseDebtors.map(cd => draftDebtorOf(cd, existingDebtors) as any)}
              onItemsChange={handleClaimFormItemsChange}
              openingDeclarations={openingDeclarationsProp}
            />
            {/* "Kalemi Listeye Ekle / Güncelle" düğmesi kaydırma alanında DEĞİL, alttaki düğme satırındadır: uzun kalem formu
                ve önizleme kaydırılırken de görünür kalır (tarayıcıda 1440x900 ve 1366x768 ölçüldü). */}
            {/* Açılış önizlemesi: dosya toplamı + borçlu başına dağılım + onaya gidecek beyanlar (kayıt oluşturmaz) */}
            {openingPreviewRequest && openingPreviewRequest.dues.length > 0 && (
              <OpeningClaimPreviewCard
                preview={openingPreview?.data ?? null}
                loading={openingPreviewLoading}
                error={openingPreviewError && openingPreviewError.key === openingPreviewKey ? openingPreviewError.message : null}
                stale={!!openingPreview && !openingPreviewCurrent}
                debtorNames={openingDebtorNames}
                hasDeclarations={openingHasDeclarations}
                excludedInstrumentCount={caseOpenInstruments.length}
                onRefresh={() => setOpeningPreviewNonce((n) => n + 1)}
              />
            )}
          </div>
        )}

        {/* Validasyon Paneli - Son adimda goster */}
        {currentStep === steps.length - 1 && showValidationPanel && (validationErrors.length > 0 || validationWarnings.length > 0) && (
          <div className={`mt-4 p-4 rounded-lg border ${validationErrors.length > 0 ? 'bg-red-50 border-red-200' : 'bg-amber-50 border-amber-200'}`}>
            <div className="flex items-center justify-between mb-2">
              <h4 className={`text-sm font-medium flex items-center gap-2 ${validationErrors.length > 0 ? 'text-red-700' : 'text-amber-700'}`}>
                {validationErrors.length > 0 ? (
                  <><XCircle className="h-4 w-4" /> Eksik Alanlar</>
                ) : (
                  <><AlertTriangle className="h-4 w-4" /> Uyarilar</>
                )}
              </h4>
              <button type="button" onClick={() => setShowValidationPanel(false)} className="text-gray-400 hover:text-gray-600">
                <X className="h-4 w-4" />
              </button>
            </div>
            <ul className="space-y-1">
              {validationErrors.map((err, i) => (
                <li key={`err-${i}`} className="text-sm text-red-600 flex items-start gap-2">
                  <XCircle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
                  {err.message}
                </li>
              ))}
              {validationWarnings.map((warn, i) => (
                <li key={`warn-${i}`} className={`text-sm flex items-start gap-2 ${warn.severity === 'info' ? 'text-blue-600' : 'text-amber-600'}`}>
                  {warn.severity === 'info' ? <Info className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" /> : <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />}
                  {warn.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* B2: Adım-bazlı yumuşak uyarı (adım 2-5) — ilerlemeyi engellemez, yalnız erken bilgilendirir */}
        {(() => {
          const notice = getStepSoftNotice();
          if (!notice) return null;
          const isInfo = notice.severity === "info";
          return (
            <div className={`mt-4 p-3 rounded-lg border flex items-start gap-2 ${isInfo ? 'bg-blue-50 border-blue-200' : 'bg-amber-50 border-amber-200'}`}>
              {isInfo ? <Info className="h-4 w-4 mt-0.5 flex-shrink-0 text-blue-600" /> : <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0 text-amber-600" />}
              <span className={`text-sm ${isInfo ? 'text-blue-700' : 'text-amber-700'}`}>{notice.message}</span>
            </div>
          );
        })()}

        {/* Çek / senet kaydı kapalıyken kaydedilmeyecek bilgiler: düğmenin hemen üstünde, kaydetmeden önce (henüz eklenmemiş kalem dahil) */}
        {currentStep === steps.length - 1 && unsavedInstrumentText && (
          <p role="status" data-testid="unsaved-instrument-notice" className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
            {unsavedInstrumentText}
          </p>
        )}

        {/* Wizard açıkken ana sayfa butonlarını gizle - wizard kendi butonlarını kullanır */}
        {!(currentStep === 0 && showWizard && !showDocumentSelector) && (
          // Son adımda (Alacak Kalemleri) alt boşluk kaydırma alanına geri verilir: düğme satırı sıkıştırılır ve sağ alttaki
          // yüzen "Hızlı İşlemler" düğmesinin altında kalmaması için sağdan içeri alınır (öteki adımlar aynen).
          <div
            data-testid="wizard-footer"
            className={`flex flex-col sm:flex-row justify-between gap-3 border-t ${
              currentStep === steps.length - 1 ? "mt-2 pt-2 mb-1 pr-24" : "mt-8 pt-4 mb-16"
            }`}
          >
            <button type="button" onClick={prevStep} className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-gray-100 border border-gray-300 text-gray-700 font-medium rounded-lg hover:bg-gray-200 hover:border-gray-400 transition-colors order-2 sm:order-1"><ArrowLeft className="h-4 w-4" /> Geri</button>
            {currentStep < steps.length - 1 ? (
              <button type="button" onClick={nextStep} className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary/90 order-1 sm:order-2">İleri <ArrowRight className="h-4 w-4" /></button>
            ) : (
              // Son adım: kalem işlemi (ikincil) ve dosya oluşturma (birincil) yan yana, her zaman görünür.
              <div data-testid="wizard-final-actions" className="flex flex-wrap items-center justify-end gap-2 order-1 sm:order-2">
                {editingItemIndex !== null && (
                  <button
                    type="button"
                    onClick={resetClaimEditor}
                    className="px-3 py-2 text-sm rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50"
                  >
                    Vazgeç
                  </button>
                )}
                <button
                  type="button"
                  data-testid="wizard-add-claim-item"
                  onClick={handleAddOrUpdateClaimItem}
                  className="inline-flex items-center gap-1 px-4 py-2 text-sm font-medium rounded-lg border border-primary text-primary bg-white hover:bg-primary/5"
                >
                  {editingItemIndex !== null ? 'Kalemi Güncelle' : '+ Kalemi Listeye Ekle'}
                </button>
                <button type="button" onClick={handleSubmitClick} disabled={loading} className="inline-flex items-center justify-center gap-2 px-6 py-2 bg-primary text-white rounded-lg hover:bg-primary/90 disabled:opacity-50">{loading && <Loader2 className="h-4 w-4 animate-spin" />}{loading ? "Oluşturuluyor..." : "Takibi Oluştur"}</button>
              </div>
            )}
          </div>
        )}
      </div>

      {detailModalForm && <FormDetailModal form={detailModalForm} isOpen={!!detailModalForm} onClose={() => setDetailModalForm(null)} onSelect={() => { handleFormSelect(detailModalForm); setDetailModalForm(null); }} />}

      {/* Eksik takip formu seçimi: YALNIZ form/alt form atanır — adım, takip türü/mahiyet ve diğer taslak verileri değişmez */}
      {showFormSelectionPicker && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" role="dialog" aria-label="Takip türü seçimi">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[85vh] flex flex-col">
            <div className="p-4 border-b">
              <h3 className="font-semibold text-gray-900">Takip türünü (form) seçin</h3>
              <p className="text-xs text-gray-600 mt-1">
                Dosya türü ve alt türü bu seçimden belirlenir; tahmin edilmez. Girdiğiniz diğer bilgiler korunur.
                {caseData.takipTuruId && (
                  <> Kayıtlı takip türü: <strong>{lookups.takipTuru.find(t => t.id === caseData.takipTuruId)?.name ?? "—"}</strong> (değişmez; gerekirse &quot;Takip Bilgileri&quot; adımından değiştirin).</>
                )}
              </p>
            </div>
            <div className="p-4 overflow-y-auto space-y-3">
              {formMetadata.map(form => (
                <FormCard
                  key={form.code}
                  form={form}
                  isSelected={false}
                  onSelect={(f, sub) => { setSelectedForm(f); setSelectedSubForm(sub || null); setError(""); setShowFormSelectionPicker(false); }}
                  // Detay modalının "Seç"i handleFormSelect ile takip türünü yeniden atar ve adımı değiştirir → burada kapalı
                  onInfoClick={() => undefined}
                />
              ))}
            </div>
            <div className="p-3 border-t flex justify-end">
              <button type="button" onClick={() => setShowFormSelectionPicker(false)} className="px-3 py-1.5 text-sm border rounded-lg hover:bg-gray-50">Kapat</button>
            </div>
          </div>
        </div>
      )}

      {/* Yeni Müvekkil Modal */}
      {showNewClientModal && (
        <NewClientModal
          onSave={async (data) => {
            setSavingClient(true);
            try {
              // Vekaletname alanları /clients gövdesine konmaz; vekalet ayrı
              // kanonik POST /poa ile kaydedilir (giriliyor ama düşüyor tuzağını kapatır).
              const response = await api.post("/clients", withClientCreateContacts(stripPoaFields(data)));
              const savedClient = readClientCreateResult(response);
              if (savedClient._existingReturned) alert(CLIENT_EXISTING_RETURNED_MESSAGE);
              if (savedClient?.id && hasPoaInput(data)) {
                try {
                  await api.post("/poa", buildPoaCreatePayload(savedClient.id, data));
                } catch (poaErr) {
                  // D-4: yetki reddi (veya baska hata) SESSİZ gecilmez; musteri kaydedildi, vekalet
                  // kaydedilmedi — kullanici bunu gorur; musteri secili kalir (mukerrer kayit yok).
                  alert(poaCreateFailureMessage(poaErr, savedClient.displayName));
                }
              }
              // Client secimi, bagimsiz liste yenileme hatasinda da korunur.
              addExistingCreditor(savedClient);
              setShowNewClientModal(false);
              try {
                const clientsRes = await api.get("/clients");
                setExistingClients(clientsRes.data?.data || []);
              } catch (refreshErr: any) {
                alert(`Müvekkil işlemi tamamlandı, ancak liste yenilenemedi: ${refreshErr.message || "Bilinmeyen hata"}`);
              }
            } catch (err: any) {
              alert(err.message || "Müvekkil kaydedilemedi");
            }
            setSavingClient(false);
          }}
          onClose={() => setShowNewClientModal(false)}
          saving={savingClient}
        />
      )}

      {/* Masraf Mail Onay Modalı */}
      {showExpenseConfirmModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md">
            <div className="p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="p-2 bg-blue-100 rounded-full">
                  <Mail className="h-6 w-6 text-blue-600" />
                </div>
                <h3 className="text-lg font-semibold">Masraf Talebi Gönderimi</h3>
              </div>
              
              <p className="text-gray-600 mb-6">
                {foreignExpenseConfirmCopy
                  ? foreignExpenseConfirmCopy.message
                  : "Takip oluşturulacak ve açılış masrafları hesaplanacak. Müvekkile masraf talebi e-postası için gönderim onayı istensin mi?"}
              </p>
              
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => doCreateCase(true, pendingSubmissionRef.current?.dues, pendingSubmissionRef.current?.manualInstruments)}
                  disabled={loading}
                  className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-primary text-white rounded-lg hover:bg-primary/90 disabled:opacity-50 font-medium"
                >
                  {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                  <Mail className="h-4 w-4" />
                  {foreignExpenseConfirmCopy ? foreignExpenseConfirmCopy.sendEmailLabel : "Oluştur ve Masraf Gönderim Onayı İste"}
                </button>
                
                <button
                  type="button"
                  onClick={() => doCreateCase(false, pendingSubmissionRef.current?.dues, pendingSubmissionRef.current?.manualInstruments)}
                  disabled={loading}
                  className="w-full flex items-center justify-center gap-2 px-4 py-3 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 disabled:opacity-50"
                >
                  {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                  Sadece Oluştur (Mail Sonra)
                </button>
                
                <button
                  type="button"
                  onClick={() => setShowExpenseConfirmModal(false)}
                  disabled={loading}
                  className="w-full px-4 py-2 text-gray-500 hover:text-gray-700 text-sm"
                >
                  İptal
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

function PartyForm({ party, isNew, onUpdate, onRemove }: { party: Party; isNew: boolean; onUpdate: (field: keyof Party, value: any) => void; onRemove: () => void; }) {
  return (
    <div className="border rounded-lg p-4 relative">
      <button type="button" onClick={onRemove} className="absolute top-2 right-2 text-gray-400 hover:text-red-500"><X className="h-5 w-5" /></button>
      {!isNew && <span className="text-xs bg-blue-100 text-blue-700 px-2 py-1 rounded mb-2 inline-block">Mevcut</span>}
      <div className="grid grid-cols-2 gap-3">
        <select value={party.type} onChange={e => onUpdate("type", e.target.value)} disabled={!isNew} className="rounded-lg border px-3 py-2 text-sm disabled:bg-gray-50"><option value="INDIVIDUAL">Gerçek Kişi</option><option value="COMPANY">Tüzel Kişi</option></select>
        <input type="text" value={party.name} onChange={e => onUpdate("name", e.target.value)} disabled={!isNew} placeholder={party.type === "INDIVIDUAL" ? "Ad Soyad" : "Firma Adı"} className="rounded-lg border px-3 py-2 text-sm disabled:bg-gray-50" />
        <input type="text" value={party.identityNo || ""} onChange={e => onUpdate("identityNo", e.target.value)} disabled={!isNew} placeholder={party.type === "INDIVIDUAL" ? "TC Kimlik No" : "Vergi No"} className="rounded-lg border px-3 py-2 text-sm disabled:bg-gray-50" />
        <input type="tel" value={party.phone || ""} onChange={e => onUpdate("phone", e.target.value)} disabled={!isNew} placeholder="Telefon" className="rounded-lg border px-3 py-2 text-sm disabled:bg-gray-50" />
        <textarea value={party.address || ""} onChange={e => onUpdate("address", e.target.value)} disabled={!isNew} placeholder="Adres" rows={2} className="col-span-2 rounded-lg border px-3 py-2 text-sm disabled:bg-gray-50 resize-none" />
      </div>
    </div>
  );
}

// Genişleyebilir Textarea Bileşeni
function ExpandableTextarea({ name, label, value, onChange, placeholder }: {
  name: string; label: string; value: string; onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void; placeholder?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className={expanded ? "md:col-span-3" : ""}>
      <label className="block text-xs font-medium mb-0.5">{label}</label>
      <textarea
        name={name}
        value={value}
        onChange={onChange}
        onFocus={() => setExpanded(true)}
        onBlur={() => setExpanded(false)}
        rows={expanded ? 4 : 1}
        placeholder={placeholder}
        className={`w-full rounded border px-2 py-1 text-xs outline-none focus:border-primary focus:ring-1 focus:ring-primary/20 transition-all duration-200 ${expanded ? 'resize-y' : 'resize-none'}`}
      />
    </div>
  );
}

// Avukat Seçim Adımı Bileşeni - Basitleştirilmiş versiyon
// Üstte seçilmiş avukatlar, altta eklenebilecek diğer avukatlar
function LawyerSelectionStep({
  existingLawyers,
  selectedLawyers,
  onAddLawyer,
  onRemoveLawyer,
  onUpdateLawyer,
  onAddNewLawyer,
  onDeleteFromDatabase,
  onSaveNewLawyer,
  onRefreshLawyers,
}: {
  existingLawyers: any[];
  selectedLawyers: Lawyer[];
  onAddLawyer: (lawyer: any) => void;
  onRemoveLawyer: (index: number) => void;
  onUpdateLawyer: (index: number, field: keyof Lawyer, value: any) => void;
  onAddNewLawyer: () => void;
  onDeleteFromDatabase: (lawyerId: string) => Promise<void>;
  onSaveNewLawyer: (index: number) => Promise<void>;
  onRefreshLawyers: () => Promise<void>;
}) {
  const [searchTerm, setSearchTerm] = useState("");
  const [roleFilter, setRoleFilter] = useState<string>("ALL");

  const roleLabels: Record<string, string> = {
    OWNER: "Büro Sahibi",
    PARTNER: "Ortak",
    EMPLOYEE: "Avukat",
    INTERN: "Stajyer",
  };

  // Seçilmemiş avukatları filtrele
  const unselectedLawyers = existingLawyers.filter(l => 
    !selectedLawyers.find(sl => sl.id === l.id)
  );

  // Arama ve rol filtresi
  const filteredUnselected = unselectedLawyers.filter(l => {
    const matchesSearch = !searchTerm || 
      l.name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      l.surname?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      l.barNumber?.includes(searchTerm);
    const matchesRole = roleFilter === "ALL" || l.role === roleFilter;
    return matchesSearch && matchesRole;
  });

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold">Avukatlar</h2>
          <p className="text-xs text-muted-foreground">
            Takipte yer alacak avukatları seçin
          </p>
        </div>
        <a 
          href="/settings/office" 
          target="_blank" 
          className="text-xs text-primary hover:underline"
        >
          Ayarlar →
        </a>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Sol Panel: Avukat Rehberi */}
        <div className="border rounded-lg p-3">
          <h3 className="font-medium mb-2 flex items-center gap-2 text-sm">
            👨‍⚖️ Avukatlar
          </h3>

          {/* Arama */}
          <div className="mb-2">
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Ad, soyad veya sicil no..."
              className="w-full px-3 py-1.5 text-sm border rounded-lg focus:outline-none focus:border-primary"
            />
          </div>

          {/* Rol Filtreleri */}
          <div className="flex gap-1 mb-2 flex-wrap">
            {[
              { value: "ALL", label: "Tümü" },
              { value: "OWNER", label: "Büro Sahibi" },
              { value: "PARTNER", label: "Ortak" },
              { value: "EMPLOYEE", label: "Avukat" },
              { value: "INTERN", label: "Stajyer" },
            ].map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setRoleFilter(opt.value)}
                className={`px-2 py-1 text-xs rounded-full ${
                  roleFilter === opt.value
                    ? "bg-primary text-white"
                    : "bg-gray-100 hover:bg-gray-200"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Avukat Listesi */}
          <div className="max-h-[280px] overflow-y-auto space-y-1.5">
            {filteredUnselected.length === 0 ? (
              <div className="text-center py-6 text-muted-foreground text-sm">
                {searchTerm ? "Sonuç bulunamadı" : "Tüm avukatlar seçilmiş"}
              </div>
            ) : (
              filteredUnselected.map((lawyer) => (
                <div
                  key={lawyer.id}
                  className="p-2 border rounded-lg hover:border-primary hover:bg-primary/5 transition-colors"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex-1 cursor-pointer" onClick={() => onAddLawyer(lawyer)}>
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-sm">
                          {lawyer.displayName || `${lawyer.title || (lawyer.role === "INTERN" ? "Stj. Av." : "Av.")} ${lawyer.name} ${lawyer.surname}`}
                        </span>
                        {lawyer.role && (
                          <span className={`text-xs px-1.5 py-0.5 rounded ${
                            lawyer.role === "OWNER" ? "bg-purple-100 text-purple-700" : 
                            lawyer.role === "PARTNER" ? "bg-blue-100 text-blue-700" : 
                            lawyer.role === "INTERN" ? "bg-gray-100 text-gray-600" : 
                            "bg-green-100 text-green-700"
                          }`}>
                            {roleLabels[lawyer.role] || lawyer.role}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5 flex flex-wrap gap-2">
                        {lawyer.barNumber && <span>#{lawyer.barNumber}</span>}
                        {lawyer.barCity && <span>{lawyer.barCity} Barosu</span>}
                        {lawyer.canSign && <span className="text-amber-600">İmza ✓</span>}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onAddLawyer(lawyer)}
                      className="text-xs px-2 py-1 bg-primary/10 text-primary rounded hover:bg-primary hover:text-white flex items-center gap-0.5 font-medium"
                    >
                      + Ekle
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Sağ Panel: Seçili Avukatlar */}
        <div className="border rounded-lg p-3">
          <h3 className="font-medium mb-2 flex items-center gap-2 text-sm">
            ✅ Bu Takip İçin Seçili Avukatlar
            {selectedLawyers.length > 0 && (
              <span className="text-xs bg-primary text-white px-1.5 py-0.5 rounded-full">
                {selectedLawyers.length}
              </span>
            )}
          </h3>

          {selectedLawyers.length === 0 ? (
            <div className="text-center py-8 border-2 border-dashed rounded-lg">
              <p className="text-muted-foreground text-sm">Henüz avukat seçilmedi</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Sol panelden mevcut avukat seçin
              </p>
            </div>
          ) : (
            <div className="space-y-2 max-h-[280px] overflow-y-auto">
              {selectedLawyers.map((lawyer, index) => (
                <div 
                  key={lawyer.id || index} 
                  className={`p-2 border rounded-lg transition-all ${
                    lawyer.isResponsible 
                      ? 'border-primary bg-primary/5' 
                      : 'border-gray-200 hover:border-gray-300'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-sm">
                          {lawyer.displayName || `${lawyer.title || (lawyer.role === "INTERN" ? "Stj. Av." : "Av.")} ${lawyer.name} ${lawyer.surname}`}
                        </span>
                        {lawyer.role && (
                          <span className={`text-xs px-1.5 py-0.5 rounded ${
                            lawyer.role === "OWNER" ? "bg-purple-100 text-purple-700" : 
                            lawyer.role === "PARTNER" ? "bg-blue-100 text-blue-700" : 
                            lawyer.role === "INTERN" ? "bg-gray-100 text-gray-600" : 
                            "bg-green-100 text-green-700"
                          }`}>
                            {roleLabels[lawyer.role] || lawyer.role}
                          </span>
                        )}
                        {lawyer.canSign && (
                          <span className="text-xs bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded">
                            İmza ✓
                          </span>
                        )}
                      </div>
                      
                      {/* Yetkiler */}
                      <div className="flex items-center gap-3 mt-1.5">
                        <label className="flex items-center gap-1 cursor-pointer">
                          <input 
                            type="radio" 
                            name="responsibleLawyer" 
                            checked={lawyer.isResponsible || false} 
                            onChange={() => {
                              selectedLawyers.forEach((_, i) => {
                                if (i !== index) onUpdateLawyer(i, "isResponsible", false);
                              });
                              onUpdateLawyer(index, "isResponsible", true);
                            }} 
                            className="w-3 h-3 text-primary" 
                          />
                          <span className="text-xs">Sorumlu</span>
                        </label>
                        <label className="flex items-center gap-1 cursor-pointer">
                          <input 
                            type="checkbox" 
                            checked={lawyer.hasSignatureAuthority || false} 
                            onChange={(e) => onUpdateLawyer(index, "hasSignatureAuthority", e.target.checked)} 
                            className="w-3 h-3 rounded" 
                          />
                          <span className="text-xs">İmza</span>
                        </label>
                      </div>
                    </div>
                    
                    <button 
                      type="button" 
                      onClick={() => onRemoveLawyer(index)} 
                      className="p-1.5 text-red-500 hover:text-red-700 hover:bg-red-100 rounded transition-colors" 
                      title="Çıkar"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          
          {selectedLawyers.length > 0 && !selectedLawyers.some(l => l.isResponsible) && (
            <p className="text-xs text-amber-600 mt-2 flex items-center gap-1">
              ⚠️ Lütfen bir sorumlu avukat seçin
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// İcra Dairesi Banka Bilgileri Bileşeni - Kompakt
function OfficeBankInfo({ office, onUpdate }: { 
  office: ExecutionOffice; 
  onUpdate: (updated: Partial<ExecutionOffice>) => void;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [editData, setEditData] = useState({ bankName: office.bankName || '', branchName: office.branchName || '', iban: office.iban || '', taxNumber: office.taxNumber || '' });
  const handleSave = () => { onUpdate(editData); setIsEditing(false); };
  const hasBankInfo = office.bankName || office.iban || office.taxNumber;

  if (isEditing) {
    return (
      <div className="mt-2 p-2 bg-blue-50 border border-blue-200 rounded">
        <div className="flex items-center justify-between mb-1">
          <span className="text-xs font-semibold text-blue-800">📋 Hesap Bilgileri</span>
          <div className="flex gap-2"><button type="button" onClick={() => setIsEditing(false)} className="text-xs text-gray-600 hover:underline">İptal</button><button type="button" onClick={handleSave} className="text-xs bg-blue-600 text-white px-2 py-0.5 rounded hover:bg-blue-700">Kaydet</button></div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
          <input type="text" value={editData.bankName} onChange={e => setEditData({...editData, bankName: e.target.value})} placeholder="Banka" className="w-full rounded border px-2 py-1 text-xs" />
          <input type="text" value={editData.branchName} onChange={e => setEditData({...editData, branchName: e.target.value})} placeholder="Şube" className="w-full rounded border px-2 py-1 text-xs" />
          <input type="text" value={editData.taxNumber} onChange={e => setEditData({...editData, taxNumber: e.target.value})} placeholder="Vergi No" className="w-full rounded border px-2 py-1 text-xs" />
          <input type="text" value={editData.iban} onChange={e => setEditData({...editData, iban: e.target.value})} placeholder="IBAN" className="w-full rounded border px-2 py-1 text-xs font-mono" />
        </div>
      </div>
    );
  }
  
  return (
    <div className="mt-2 p-2 bg-blue-50 border border-blue-200 rounded flex items-center justify-between">
      <div className="flex items-center gap-2 text-xs">
        <span className="font-semibold text-blue-800">📋</span>
        {hasBankInfo ? (<span className="text-blue-900">{office.bankName}{office.iban ? ` • ${office.iban.slice(0,10)}...` : ''}</span>) : (<span className="text-blue-700">Banka bilgisi yok</span>)}
      </div>
      <button type="button" onClick={() => setIsEditing(true)} className="text-xs text-blue-600 hover:underline">{hasBankInfo ? 'Düzenle' : 'Ekle'}</button>
    </div>
  );
}


// Personel Seçim Adımı Bileşeni
function StaffSelectionStep({
  existingStaff,
  selectedStaff,
  onAddStaff,
  onRemoveStaff,
  onUpdateStaff,
}: {
  existingStaff: any[];
  selectedStaff: any[];
  onAddStaff: (staff: any) => void;
  onRemoveStaff: (index: number) => void;
  onUpdateStaff: (index: number, field: string, value: any) => void;
}) {
  const [searchTerm, setSearchTerm] = useState("");

  const staffTypeLabels: Record<string, string> = {
    STAJYER_AVUKAT: "Stajyer Avukat",
    OFIS_KATIBI: "Ofis Katibi",
    ADLI_KATIP: "Adli Katip",
    SEKRETER: "Sekreter",
    MUHASEBE: "Muhasebe",
    ARSIV: "Arşiv",
  };

  const filteredStaff = existingStaff.filter(s =>
    s.firstName?.toLowerCase().includes(searchTerm.toLowerCase()) ||
    s.lastName?.toLowerCase().includes(searchTerm.toLowerCase()) ||
    staffTypeLabels[s.staffType]?.toLowerCase().includes(searchTerm.toLowerCase())
  );

  return (
    <div className="space-y-4">
      <div className="mb-2">
        <h2 className="text-lg font-semibold">Bu Dosya Üzerinde Çalışacak Ekip</h2>
        <p className="text-xs text-muted-foreground">
          Stajyer, katip, sekreter ve muhasebe personelini seçin. Bu kişiler UYAP veya takip belgelerinde görünmez.
          <a href="/settings/office" target="_blank" className="ml-2 text-primary hover:underline">Ayarlar'da düzenle →</a>
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Sol: Ofis Personeli Listesi */}
        <div className="border rounded-lg p-3 bg-gray-50 space-y-3">
          <h3 className="text-sm font-semibold">Ofis Personeli</h3>
          
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Ad, soyad veya görev ile ara..."
            className="w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary"
          />
          
          <div className="max-h-64 overflow-y-auto space-y-1">
            {filteredStaff.length === 0 ? (
              <p className="text-xs text-muted-foreground text-center py-4">
                {searchTerm ? "Sonuç bulunamadı" : "Henüz personel eklenmedi. Ayarlar > Büro Ayarları'ndan ekleyebilirsiniz."}
              </p>
            ) : (
              filteredStaff.map((staff) => {
                const isSelected = selectedStaff.find(ss => ss.id === staff.id);
                return (
                  <div
                    key={staff.id}
                    className={`w-full flex items-center justify-between p-2 rounded border transition-colors ${
                      isSelected ? 'bg-green-50 border-green-300' : 'hover:bg-white border-transparent hover:border-primary/30'
                    }`}
                  >
                    <div className="flex-1">
                      <span className="text-sm font-medium">{staff.firstName} {staff.lastName}</span>
                      <span className={`ml-2 text-xs px-1.5 py-0.5 rounded ${
                        staff.staffType === "STAJYER_AVUKAT" ? "bg-purple-100 text-purple-700" :
                        staff.staffType === "MUHASEBE" ? "bg-blue-100 text-blue-700" :
                        staff.staffType === "SEKRETER" ? "bg-pink-100 text-pink-700" :
                        "bg-gray-100 text-gray-700"
                      }`}>
                        {staffTypeLabels[staff.staffType] || staff.staffType}
                      </span>
                      {isSelected && <span className="ml-2 text-xs text-green-600">✓ Seçili</span>}
                    </div>
                    <div className="flex items-center gap-1">
                      {!isSelected ? (
                        <button
                          type="button"
                          onClick={() => onAddStaff(staff)}
                          className="p-1 text-primary hover:bg-primary/10 rounded"
                          title="Dosyaya Ekle"
                        >
                          <Plus className="h-4 w-4" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            const idx = selectedStaff.findIndex(ss => ss.id === staff.id);
                            if (idx >= 0) onRemoveStaff(idx);
                          }}
                          className="p-1 text-orange-500 hover:bg-orange-100 rounded"
                          title="Dosyadan Çıkar"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Sağ: Bu Dosya İçin Seçili Personel */}
        <div className="border rounded-lg p-3">
          <h3 className="text-sm font-semibold mb-2">Bu Dosya İçin Seçili Personel</h3>
          
          {selectedStaff.length === 0 ? (
            <div className="text-center py-8 border-2 border-dashed rounded-lg">
              <p className="text-sm text-muted-foreground">Henüz personel seçilmedi</p>
              <p className="text-xs text-muted-foreground mt-1">Soldaki listeden personel ekleyin</p>
            </div>
          ) : (
            <div className="space-y-2">
              {selectedStaff.map((staff, index) => (
                <div key={index} className="p-2 rounded-lg border border-gray-200">
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium">{staff.firstName} {staff.lastName}</span>
                      <span className={`text-xs px-1.5 py-0.5 rounded ${
                        staff.staffType === "STAJYER_AVUKAT" ? "bg-purple-100 text-purple-700" :
                        staff.staffType === "MUHASEBE" ? "bg-blue-100 text-blue-700" :
                        staff.staffType === "SEKRETER" ? "bg-pink-100 text-pink-700" :
                        "bg-gray-100 text-gray-700"
                      }`}>
                        {staffTypeLabels[staff.staffType] || staff.staffType}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => onRemoveStaff(index)}
                      className="p-1 text-red-500 hover:text-red-700 hover:bg-red-100 rounded"
                      title="Listeden Çıkar"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  
                  {/* Rol ve Yetkiler */}
                  <div className="space-y-2">
                    <div>
                      {/* WP-2c-1: CaseStaff.roleOnCase = "Dosya Ekibi Rolü" (shared option-list); owner DEĞİL. */}
                      <label className="block text-xs font-medium mb-1">{CASE_STAFF_ROLE_GROUP_LABEL}</label>
                      <select
                        value={normalizeCaseStaffRole(staff.roleOnCase)}
                        onChange={(e) => onUpdateStaff(index, "roleOnCase", e.target.value)}
                        className="w-full rounded border px-2 py-1 text-xs"
                      >
                        <option value="">Seçiniz</option>
                        {CASE_STAFF_ROLE_OPTIONS.map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                      <p className="mt-1 text-[10px] text-gray-400">{CASE_STAFF_ROLE_HELP_TEXT}</p>
                    </div>
                    
                    <div className="flex flex-wrap gap-3">
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={staff.canView || false}
                          onChange={(e) => onUpdateStaff(index, "canView", e.target.checked)}
                          className="w-3.5 h-3.5 rounded"
                        />
                        <span className="text-xs">Görüntüleyebilsin</span>
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={staff.canEdit || false}
                          onChange={(e) => onUpdateStaff(index, "canEdit", e.target.checked)}
                          className="w-3.5 h-3.5 rounded"
                        />
                        <span className="text-xs">Düzenleyebilsin</span>
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={staff.canApprove || false}
                          onChange={(e) => onUpdateStaff(index, "canApprove", e.target.checked)}
                          className="w-3.5 h-3.5 rounded"
                        />
                        <span className="text-xs">Onaylayabilsin</span>
                      </label>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          
          <p className="text-xs text-muted-foreground mt-3 p-2 bg-amber-50 rounded border border-amber-200">
            ⚠️ Burada seçtiğiniz personel, bu takipte ilgili modüllere erişebilecek, görev ve kontrolleri yapabilecektir. 
            Bu kişiler UYAP veya takip belgelerinde görünmez.
          </p>
        </div>
      </div>
    </div>
  );
}


// Avukat Rehberi Paneli - DebtorStep gibi sol panel
function LawyerDirectoryPanel({
  existingLawyers, selectedLawyers, onAddLawyer
}: {
  existingLawyers: any[]; selectedLawyers: Lawyer[];
  onAddLawyer: (lawyer: any) => void;
}) {
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<string>("ALL");
  const [viewingLawyer, setViewingLawyer] = useState<any>(null);
  
  const filtered = existingLawyers.filter(l => {
    const matchesSearch = !search || 
      l.name?.toLowerCase().includes(search.toLowerCase()) || 
      l.surname?.toLowerCase().includes(search.toLowerCase()) ||
      l.barNumber?.includes(search) ||
      l.displayName?.toLowerCase().includes(search.toLowerCase());
    const matchesRole = roleFilter === "ALL" || l.role === roleFilter;
    const notSelected = !selectedLawyers.find(sl => sl.id === l.id);
    return matchesSearch && matchesRole && notSelected;
  });

  const roleLabels: Record<string, string> = { OWNER: "Büro Sahibi", PARTNER: "Ortak", EMPLOYEE: "Avukat", INTERN: "Stajyer" };

  return (
    <div className="space-y-2">
      {/* Arama */}
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Ad, soyad veya baro sicil no..."
          className="w-full pl-8 pr-3 py-1.5 text-sm border rounded-lg focus:outline-none focus:border-primary"
        />
      </div>

      {/* Rol Filtreleri */}
      <div className="flex gap-1 flex-wrap">
        {[
          { value: "ALL", label: "Tümü" },
          { value: "OWNER", label: "Sahip" },
          { value: "PARTNER", label: "Ortak" },
          { value: "EMPLOYEE", label: "Avukat" },
          { value: "INTERN", label: "Stajyer" },
        ].map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => setRoleFilter(opt.value)}
            className={`px-2 py-1 text-xs rounded-full ${
              roleFilter === opt.value
                ? "bg-primary text-white"
                : "bg-gray-100 hover:bg-gray-200"
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Avukat Listesi */}
      <div className="max-h-[280px] overflow-y-auto space-y-1.5">
        {filtered.length === 0 ? (
          <div className="text-center py-6 text-muted-foreground text-sm">
            {search ? "Sonuç bulunamadı" : "Tüm avukatlar seçilmiş"}
          </div>
        ) : (
          filtered.slice(0, 10).map((lawyer) => (
            <div
              key={lawyer.id}
              className="p-2 border rounded-lg hover:border-primary hover:bg-primary/5 transition-colors"
            >
              <div className="flex items-center justify-between">
                <div className="flex-1 cursor-pointer" onClick={() => onAddLawyer(lawyer)}>
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-sm">
                      {lawyer.displayName || `${lawyer.title || "Av."} ${lawyer.name} ${lawyer.surname}`}
                    </span>
                    {lawyer.isDefaultForNewCases && (
                      <span className="px-1.5 py-0.5 bg-green-100 text-green-700 text-xs rounded">Varsayılan</span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground mt-0.5 flex flex-wrap gap-2">
                    <span className={`px-1.5 py-0.5 rounded ${
                      lawyer.role === "OWNER" ? "bg-purple-100 text-purple-700" : 
                      lawyer.role === "PARTNER" ? "bg-blue-100 text-blue-700" : 
                      lawyer.role === "INTERN" ? "bg-gray-100 text-gray-600" : 
                      "bg-green-100 text-green-700"
                    }`}>
                      {roleLabels[lawyer.role] || "Avukat"}
                    </span>
                    {lawyer.barNumber && <span>Sicil: {lawyer.barNumber}</span>}
                    {lawyer.barCity && <span>{lawyer.barCity} Barosu</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); setViewingLawyer(lawyer); }}
                    className="p-1 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded"
                    title="Detay"
                  >
                    <Edit2 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onAddLawyer(lawyer)}
                    className="text-xs px-2 py-1 bg-primary/10 text-primary rounded hover:bg-primary hover:text-white flex items-center gap-0.5 font-medium"
                  >
                    + Ekle
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
        {filtered.length > 10 && (
          <p className="text-xs text-center text-muted-foreground py-1">
            +{filtered.length - 10} daha... (arama yapın)
          </p>
        )}
      </div>

      {/* Avukat Detay Modal */}
      {viewingLawyer && (
        <LawyerDetailModal lawyer={viewingLawyer} onClose={() => setViewingLawyer(null)} />
      )}
    </div>
  );
}

// Seçili Avukat Kartı - DebtorStep'teki SelectedDebtorCard gibi
function SelectedLawyerCard({ 
  lawyer, 
  onUpdate, 
  onRemove 
}: { 
  lawyer: Lawyer; 
  onUpdate: (field: keyof Lawyer, value: any) => void; 
  onRemove: () => void;
}) {
  const [viewingLawyer, setViewingLawyer] = useState(false);
  const roleLabels: Record<string, string> = { OWNER: "Büro Sahibi", PARTNER: "Ortak", EMPLOYEE: "Avukat", INTERN: "Stajyer" };

  return (
    <>
      <div className={`p-2.5 border rounded-lg transition-colors ${
        lawyer.isResponsible 
          ? "bg-gradient-to-r from-indigo-50/50 to-purple-50/50 border-indigo-200" 
          : "bg-gradient-to-r from-gray-50/50 to-slate-50/50 border-gray-200"
      }`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 flex-1">
            <div className={`p-1.5 rounded-lg ${lawyer.isResponsible ? 'bg-indigo-100' : 'bg-gray-100'}`}>
              <Users className={`h-4 w-4 ${lawyer.isResponsible ? 'text-indigo-600' : 'text-gray-600'}`} />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-medium text-sm truncate">
                  {lawyer.displayName || `${lawyer.title || "Av."} ${lawyer.name} ${lawyer.surname}`}
                </span>
                {lawyer.role && (
                  <span className={`px-1.5 py-0.5 rounded text-xs ${
                    lawyer.role === "OWNER" ? "bg-purple-100 text-purple-700" : 
                    lawyer.role === "PARTNER" ? "bg-blue-100 text-blue-700" : 
                    lawyer.role === "INTERN" ? "bg-gray-100 text-gray-600" : 
                    "bg-green-100 text-green-700"
                  }`}>
                    {roleLabels[lawyer.role] || "Avukat"}
                  </span>
                )}
              </div>
              {lawyer.barNumber && (
                <div className="text-xs text-muted-foreground mt-0.5">
                  Sicil: {lawyer.barNumber} {lawyer.barCity && `• ${lawyer.barCity}`}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setViewingLawyer(true)}
              className="p-1.5 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
              title="Detay"
            >
              <Edit2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onRemove}
              className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
              title="Kaldır"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Yetki Seçenekleri */}
        <div className="flex items-center gap-4 mt-2 pt-2 border-t border-gray-100">
          <label className="flex items-center gap-1.5 cursor-pointer text-xs">
            <input 
              type="radio" 
              name="responsible" 
              checked={lawyer.isResponsible || false} 
              onChange={() => onUpdate("isResponsible", true)} 
              className="w-3.5 h-3.5 text-indigo-600" 
            />
            <span className={lawyer.isResponsible ? "font-medium text-indigo-700" : ""}>Hukuki Sorumlu Avukat</span>
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer text-xs">
            <input 
              type="checkbox" 
              checked={lawyer.hasSignatureAuthority || false} 
              onChange={(e) => onUpdate("hasSignatureAuthority", e.target.checked)} 
              className="w-3.5 h-3.5 rounded text-amber-600" 
            />
            <span className={lawyer.hasSignatureAuthority ? "font-medium text-amber-700" : ""}>İmza Yetkisi</span>
          </label>
        </div>
      </div>

      {/* Avukat Detay Modal */}
      {viewingLawyer && (
        <LawyerDetailModal lawyer={lawyer} onClose={() => setViewingLawyer(false)} />
      )}
    </>
  );
}

// Kompakt Avukat Seçimi - Tek sayfada yan yana görünüm için (geriye uyumluluk)
function CompactLawyerSelection({
  existingLawyers, selectedLawyers, onAddLawyer, onRemoveLawyer, onUpdateLawyer
}: {
  existingLawyers: any[]; selectedLawyers: Lawyer[];
  onAddLawyer: (lawyer: any) => void; onRemoveLawyer: (index: number) => void;
  onUpdateLawyer: (index: number, field: keyof Lawyer, value: any) => void;
}) {
  const [search, setSearch] = useState("");
  const [viewingLawyer, setViewingLawyer] = useState<any>(null);
  const filtered = existingLawyers.filter(l => 
    l.name?.toLowerCase().includes(search.toLowerCase()) || l.surname?.toLowerCase().includes(search.toLowerCase())
  );
  const roleLabels: Record<string, string> = { OWNER: "Sahip", PARTNER: "Ortak", EMPLOYEE: "Avukat", INTERN: "Stajyer" };

  return (
    <div className="space-y-2">
      {/* Mevcut Avukatlar */}
      <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Ara..." className="w-full rounded border px-2 py-1 text-xs" />
      <div className="max-h-28 overflow-y-auto space-y-1">
        {filtered.map(lawyer => {
          const isSelected = selectedLawyers.find(sl => sl.id === lawyer.id);
          return (
            <div key={lawyer.id} className={`flex items-center justify-between p-1.5 rounded text-xs ${isSelected ? 'bg-green-50 border border-green-300' : 'hover:bg-gray-50'}`}>
              <button type="button" onClick={() => setViewingLawyer(lawyer)} className="text-left hover:text-primary hover:underline">
                {lawyer.title || "Av."} {lawyer.name} {lawyer.surname} <span className="text-muted-foreground">({roleLabels[lawyer.role] || ""})</span>
              </button>
              {!isSelected ? (
                <button type="button" onClick={() => onAddLawyer(lawyer)} className="text-primary hover:underline">Ekle</button>
              ) : (
                <span className="text-green-600">✓</span>
              )}
            </div>
          );
        })}
        {filtered.length === 0 && <p className="text-xs text-muted-foreground text-center py-2">Avukat bulunamadı</p>}
      </div>

      {/* Seçili Avukatlar */}
      {selectedLawyers.length > 0 && (
        <div className="border-t pt-2 space-y-1">
          <p className="text-xs font-medium text-muted-foreground">Seçili ({selectedLawyers.length})</p>
          {selectedLawyers.map((lawyer, index) => (
            <div key={index} className={`p-1.5 rounded text-xs border ${lawyer.isResponsible ? 'border-primary bg-primary/5' : 'border-gray-200'}`}>
              <div className="flex items-center justify-between">
                <button type="button" onClick={() => setViewingLawyer(lawyer)} className="font-medium text-left hover:text-primary hover:underline">
                  {lawyer.title || "Av."} {lawyer.name} {lawyer.surname}
                </button>
                <button type="button" onClick={() => onRemoveLawyer(index)} className="text-red-500 hover:text-red-700">✕</button>
              </div>
              <div className="flex items-center gap-3 mt-1">
                <label className="flex items-center gap-1 cursor-pointer">
                  <input type="radio" name="responsible" checked={lawyer.isResponsible || false} onChange={() => onUpdateLawyer(index, "isResponsible", true)} className="w-3 h-3" />
                  <span>Sorumlu</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={lawyer.hasSignatureAuthority || false} onChange={e => onUpdateLawyer(index, "hasSignatureAuthority", e.target.checked)} className="w-3 h-3 rounded" />
                  <span>İmza</span>
                </label>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Avukat Detay Modal */}
      {viewingLawyer && (
        <LawyerDetailModal lawyer={viewingLawyer} onClose={() => setViewingLawyer(null)} />
      )}
    </div>
  );
}

// Avukat Detay Modal
function LawyerDetailModal({ lawyer, onClose }: { lawyer: any; onClose: () => void }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ ...lawyer });
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.put(`/lawyers/${lawyer.id}`, form);
      alert("Avukat bilgileri güncellendi");
      onClose();
    } catch (err: any) {
      alert(err.message || "Güncelleme başarısız");
    }
    setSaving(false);
  };

  const roleLabels: Record<string, string> = { OWNER: "Büro Sahibi", PARTNER: "Ortak", EMPLOYEE: "Avukat", INTERN: "Stajyer" };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl w-full max-w-lg max-h-[85vh] overflow-auto shadow-2xl">
        <div className="flex justify-between items-center p-4 border-b sticky top-0 bg-white">
          <div className="flex items-center gap-2">
            <div className="p-2 bg-indigo-100 rounded-lg">
              <svg className="h-5 w-5 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" /></svg>
            </div>
            <div>
              <h3 className="font-semibold">{lawyer.title || "Av."} {lawyer.name} {lawyer.surname}</h3>
              <p className="text-xs text-muted-foreground">{roleLabels[lawyer.role] || lawyer.role}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!editing && (
              <button onClick={() => setEditing(true)} className="px-3 py-1.5 text-xs font-medium bg-gradient-to-r from-amber-500 to-orange-500 text-white rounded-lg hover:from-amber-600 hover:to-orange-600 shadow-sm hover:shadow-md transition-all flex items-center gap-1.5">
                <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                Düzenle
              </button>
            )}
            <button onClick={onClose} className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"><X className="h-5 w-5" /></button>
          </div>
        </div>
        
        <div className="p-4 space-y-4">
          {editing ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div><label className="block text-xs font-medium mb-1">Ad</label><input value={form.name || ""} onChange={e => setForm({...form, name: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">Soyad</label><input value={form.surname || ""} onChange={e => setForm({...form, surname: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">TC Kimlik No</label><input value={form.tckn || ""} onChange={e => setForm({...form, tckn: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm font-mono" /></div>
                <div><label className="block text-xs font-medium mb-1">Baro Sicil No</label><input value={form.barNumber || ""} onChange={e => setForm({...form, barNumber: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">Kayıtlı Baro</label><input value={form.barCity || ""} onChange={e => setForm({...form, barCity: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">TBB No</label><input value={form.tbbNo || ""} onChange={e => setForm({...form, tbbNo: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">Telefon</label><input value={form.phone || ""} onChange={e => setForm({...form, phone: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">E-posta</label><input value={form.email || ""} onChange={e => setForm({...form, email: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">Vergi Dairesi</label><input value={form.vergiDairesi || ""} onChange={e => setForm({...form, vergiDairesi: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">Vergi No</label><input value={form.vergiNo || ""} onChange={e => setForm({...form, vergiNo: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm font-mono" /></div>
                <div><label className="block text-xs font-medium mb-1">Banka</label><input value={form.bankName || ""} onChange={e => setForm({...form, bankName: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">IBAN</label><input value={form.iban || ""} onChange={e => setForm({...form, iban: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm font-mono" /></div>
              </div>
              <div className="flex items-center gap-4">
                <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={form.canSign || false} onChange={e => setForm({...form, canSign: e.target.checked})} className="w-4 h-4 rounded" /><span className="text-sm">İmza Yetkisi</span></label>
                <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={form.isDefaultForNewCases || false} onChange={e => setForm({...form, isDefaultForNewCases: e.target.checked})} className="w-4 h-4 rounded" /><span className="text-sm">Varsayılan Avukat</span></label>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3 text-sm">
                {lawyer.tckn && <div><span className="text-muted-foreground">TC Kimlik:</span> <span className="font-mono">{lawyer.tckn}</span></div>}
                {lawyer.barNumber && <div><span className="text-muted-foreground">Baro Sicil:</span> {lawyer.barNumber}</div>}
                {lawyer.barCity && <div><span className="text-muted-foreground">Kayıtlı Baro:</span> {lawyer.barCity}</div>}
                {lawyer.tbbNo && <div><span className="text-muted-foreground">TBB No:</span> {lawyer.tbbNo}</div>}
                {lawyer.phone && <div><span className="text-muted-foreground">Telefon:</span> {lawyer.phone}</div>}
                {lawyer.email && <div><span className="text-muted-foreground">E-posta:</span> {lawyer.email}</div>}
                {lawyer.vergiDairesi && <div><span className="text-muted-foreground">Vergi Dairesi:</span> {lawyer.vergiDairesi}</div>}
                {lawyer.vergiNo && <div><span className="text-muted-foreground">Vergi No:</span> <span className="font-mono">{lawyer.vergiNo}</span></div>}
                {lawyer.bankName && <div><span className="text-muted-foreground">Banka:</span> {lawyer.bankName}</div>}
                {lawyer.iban && <div className="col-span-2"><span className="text-muted-foreground">IBAN:</span> <span className="font-mono text-xs">{lawyer.iban}</span></div>}
              </div>
              <div className="flex gap-2 pt-2 border-t">
                {lawyer.canSign && <span className="px-2 py-1 bg-amber-100 text-amber-700 text-xs rounded">İmza Yetkisi ✓</span>}
                {lawyer.isDefaultForNewCases && <span className="px-2 py-1 bg-green-100 text-green-700 text-xs rounded">Varsayılan ✓</span>}
              </div>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 p-4 border-t sticky bottom-0 bg-white">
          {editing ? (
            <>
              <button onClick={() => setEditing(false)} className="px-4 py-2 text-sm border rounded-lg hover:bg-gray-50">İptal</button>
              <button onClick={handleSave} disabled={saving} className="px-4 py-2 text-sm bg-primary text-white rounded-lg hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1">
                {saving ? <><Loader2 className="h-4 w-4 animate-spin" /> Kaydediliyor...</> : <><Check className="h-4 w-4" /> Kaydet</>}
              </button>
            </>
          ) : (
            <button onClick={onClose} className="px-4 py-2 text-sm border rounded-lg hover:bg-gray-50">Kapat</button>
          )}
        </div>
      </div>
    </div>
  );
}

// Kompakt Personel Seçimi - Tek sayfada yan yana görünüm için
function CompactStaffSelection({
  existingStaff, selectedStaff, onAddStaff, onRemoveStaff, onUpdateStaff
}: {
  existingStaff: any[]; selectedStaff: any[];
  onAddStaff: (staff: any) => void; onRemoveStaff: (index: number) => void;
  onUpdateStaff: (index: number, field: string, value: any) => void;
}) {
  const [search, setSearch] = useState("");
  const [viewingStaff, setViewingStaff] = useState<any>(null);
  const staffTypeLabels: Record<string, string> = {
    STAJYER_AVUKAT: "Stajyer", OFIS_KATIBI: "Katip", ADLI_KATIP: "Adli Katip",
    SEKRETER: "Sekreter", MUHASEBE: "Muhasebe", ARSIV: "Arşiv"
  };
  const filtered = existingStaff.filter(s => 
    s.firstName?.toLowerCase().includes(search.toLowerCase()) || s.lastName?.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="space-y-2">
      {/* Mevcut Personel */}
      <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Ara..." className="w-full rounded border px-2 py-1 text-xs" />
      <div className="max-h-28 overflow-y-auto space-y-1">
        {filtered.map(staff => {
          const isSelected = selectedStaff.find(ss => ss.id === staff.id);
          return (
            <div key={staff.id} className={`flex items-center justify-between p-1.5 rounded text-xs ${isSelected ? 'bg-green-50 border border-green-300' : 'hover:bg-gray-50'}`}>
              <button type="button" onClick={() => setViewingStaff(staff)} className="text-left hover:text-primary hover:underline">
                {staff.firstName} {staff.lastName} <span className="text-muted-foreground">({staffTypeLabels[staff.staffType] || staff.staffType})</span>
              </button>
              {!isSelected ? (
                <button type="button" onClick={() => onAddStaff(staff)} className="text-primary hover:underline">Ekle</button>
              ) : (
                <span className="text-green-600">✓</span>
              )}
            </div>
          );
        })}
        {filtered.length === 0 && <p className="text-xs text-muted-foreground text-center py-2">Personel bulunamadı</p>}
      </div>

      {/* Seçili Personel */}
      {selectedStaff.length > 0 && (
        <div className="border-t pt-2 space-y-1">
          <p className="text-xs font-medium text-muted-foreground">Seçili ({selectedStaff.length})</p>
          {selectedStaff.map((staff, index) => (
            <div key={index} className="p-1.5 rounded text-xs border border-gray-200">
              <div className="flex items-center justify-between">
                <button type="button" onClick={() => setViewingStaff(staff)} className="font-medium text-left hover:text-primary hover:underline">
                  {staff.firstName} {staff.lastName}
                </button>
                <button type="button" onClick={() => onRemoveStaff(index)} className="text-red-500 hover:text-red-700">✕</button>
              </div>
              <div className="flex items-center gap-2 mt-1">
                <label className="flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={staff.canView || false} onChange={e => onUpdateStaff(index, "canView", e.target.checked)} className="w-3 h-3 rounded" />
                  <span>Görüntüle</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={staff.canEdit || false} onChange={e => onUpdateStaff(index, "canEdit", e.target.checked)} className="w-3 h-3 rounded" />
                  <span>Düzenle</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={staff.canApprove || false} onChange={e => onUpdateStaff(index, "canApprove", e.target.checked)} className="w-3 h-3 rounded" />
                  <span>Onayla</span>
                </label>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Personel Detay Modal */}
      {viewingStaff && (
        <StaffDetailModal staff={viewingStaff} onClose={() => setViewingStaff(null)} />
      )}
    </div>
  );
}

// Personel Detay Modal
function StaffDetailModal({ staff, onClose }: { staff: any; onClose: () => void }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ ...staff });
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.put(`/staff/${staff.id}`, form);
      alert("Personel bilgileri güncellendi");
      onClose();
    } catch (err: any) {
      alert(err.message || "Güncelleme başarısız");
    }
    setSaving(false);
  };

  const staffTypeLabels: Record<string, string> = {
    STAJYER_AVUKAT: "Stajyer Avukat", OFIS_KATIBI: "Ofis Katibi", ADLI_KATIP: "Adli Katip",
    SEKRETER: "Sekreter", MUHASEBE: "Muhasebe", ARSIV: "Arşiv", DIGER: "Diğer"
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl w-full max-w-md max-h-[85vh] overflow-auto shadow-2xl">
        <div className="flex justify-between items-center p-4 border-b sticky top-0 bg-white">
          <div className="flex items-center gap-2">
            <div className="p-2 bg-purple-100 rounded-lg">
              <svg className="h-5 w-5 text-purple-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
            </div>
            <div>
              <h3 className="font-semibold">{staff.firstName} {staff.lastName}</h3>
              <p className="text-xs text-muted-foreground">{staffTypeLabels[staff.staffType] || staff.staffType}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!editing && (
              <button onClick={() => setEditing(true)} className="px-3 py-1.5 text-xs font-medium bg-gradient-to-r from-amber-500 to-orange-500 text-white rounded-lg hover:from-amber-600 hover:to-orange-600 shadow-sm hover:shadow-md transition-all flex items-center gap-1.5">
                <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                Düzenle
              </button>
            )}
            <button onClick={onClose} className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"><X className="h-5 w-5" /></button>
          </div>
        </div>
        
        <div className="p-4 space-y-4">
          {editing ? (
            <div className="grid grid-cols-2 gap-3">
              <div><label className="block text-xs font-medium mb-1">Ad</label><input value={form.firstName || ""} onChange={e => setForm({...form, firstName: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
              <div><label className="block text-xs font-medium mb-1">Soyad</label><input value={form.lastName || ""} onChange={e => setForm({...form, lastName: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
              <div className="col-span-2">
                <label className="block text-xs font-medium mb-1">Görev</label>
                <select value={form.staffType || ""} onChange={e => setForm({...form, staffType: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm">
                  <option value="STAJYER_AVUKAT">Stajyer Avukat</option>
                  <option value="OFIS_KATIBI">Ofis Katibi</option>
                  <option value="ADLI_KATIP">Adli Katip</option>
                  <option value="SEKRETER">Sekreter</option>
                  <option value="MUHASEBE">Muhasebe</option>
                  <option value="ARSIV">Arşiv</option>
                  <option value="DIGER">Diğer</option>
                </select>
              </div>
              <div><label className="block text-xs font-medium mb-1">Telefon</label><input value={form.phone || ""} onChange={e => setForm({...form, phone: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
              <div><label className="block text-xs font-medium mb-1">E-posta</label><input value={form.email || ""} onChange={e => setForm({...form, email: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
            </div>
          ) : (
            <div className="space-y-2 text-sm">
              {staff.phone && <div><span className="text-muted-foreground">Telefon:</span> {staff.phone}</div>}
              {staff.email && <div><span className="text-muted-foreground">E-posta:</span> {staff.email}</div>}
              {staff.isActive !== undefined && (
                <div className="pt-2 border-t">
                  <span className={`px-2 py-1 rounded text-xs ${staff.isActive ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                    {staff.isActive ? 'Aktif' : 'Pasif'}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 p-4 border-t sticky bottom-0 bg-white">
          {editing ? (
            <>
              <button onClick={() => setEditing(false)} className="px-4 py-2 text-sm border rounded-lg hover:bg-gray-50">İptal</button>
              <button onClick={handleSave} disabled={saving} className="px-4 py-2 text-sm bg-primary text-white rounded-lg hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1">
                {saving ? <><Loader2 className="h-4 w-4 animate-spin" /> Kaydediliyor...</> : <><Check className="h-4 w-4" /> Kaydet</>}
              </button>
            </>
          ) : (
            <button onClick={onClose} className="px-4 py-2 text-sm border rounded-lg hover:bg-gray-50">Kapat</button>
          )}
        </div>
      </div>
    </div>
  );
}


// Kompakt Müvekkil Seçimi
function CompactClientSelection({
  existingClients, selectedClients, onAddClient, onRemoveClient
}: {
  existingClients: any[]; selectedClients: any[];
  onAddClient: (client: any) => void; onRemoveClient: (index: number) => void;
}) {
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("ALL");
  const [viewingClient, setViewingClient] = useState<any>(null);
  
  const filtered = existingClients.filter(c => {
    const matchesSearch = c.name?.toLowerCase().includes(search.toLowerCase()) || 
                          c.identityNo?.includes(search);
    const matchesType = typeFilter === "ALL" || c.type === typeFilter;
    return matchesSearch && matchesType;
  });

  const typeLabels: Record<string, string> = { INDIVIDUAL: "Şahıs", PERSON: "Şahıs", COMPANY: "Kurum", PUBLIC: "Kamu" };

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Ad veya TCKN/VKN ile ara..." className="flex-1 rounded border px-2 py-1 text-xs" />
        <select value={typeFilter} onChange={e => setTypeFilter(e.target.value)} className="rounded border px-2 py-1 text-xs">
          <option value="ALL">Tümü</option>
          <option value="PERSON">Şahıs</option>
          <option value="INDIVIDUAL">Şahıs</option>
          <option value="COMPANY">Kurum</option>
          <option value="PUBLIC">Kamu</option>
        </select>
      </div>
      <div className="max-h-48 overflow-y-auto space-y-1">
        {filtered.map(client => {
          const isSelected = selectedClients.find(sc => sc.id === client.id);
          return (
            <div key={client.id} className={`flex items-center justify-between p-1.5 rounded text-xs ${isSelected ? 'bg-green-50 border border-green-300' : 'hover:bg-gray-100'}`}>
              <div className="flex-1">
                <button type="button" onClick={() => setViewingClient(client)} className="font-medium text-left hover:text-primary hover:underline">
                  {client.name}
                </button>
                <span className={`ml-2 px-1 py-0.5 rounded text-xs ${client.type === 'COMPANY' ? 'bg-blue-100 text-blue-700' : client.type === 'PUBLIC' ? 'bg-purple-100 text-purple-700' : 'bg-gray-100 text-gray-600'}`}>
                  {typeLabels[client.type] || 'Şahıs'}
                </span>
                {client.identityNo && <span className="ml-2 text-muted-foreground">{client.identityNo}</span>}
              </div>
              {!isSelected ? (
                <button type="button" onClick={() => onAddClient(client)} className="text-primary hover:underline text-xs">Ekle</button>
              ) : (
                <span className="text-green-600 text-xs">✓ Seçili</span>
              )}
            </div>
          );
        })}
        {filtered.length === 0 && <p className="text-xs text-muted-foreground text-center py-4">Müvekkil bulunamadı</p>}
      </div>

      {/* Müvekkil Detay Modal */}
      {viewingClient && (
        <ClientDetailModal client={viewingClient} onClose={() => setViewingClient(null)} />
      )}
    </div>
  );
}

// Müvekkil Detay Modal
function ClientDetailModal({ client, onClose, onSaved }: { client: any; onClose: () => void; onSaved?: () => void | Promise<void> }) {
  // F08 R03 PR-9 (§3.17): `client` propu çoğu yerde MASKELİ liste satırıdır; kaynak değer değildir.
  // Düzenleme yalnız yetkili tekil okumadan (GET /clients/:id) kurulur; okuma başarısızsa kip açılmaz.
  const [editing, setEditing] = useState(false);
  const [editDetail, setEditDetail] = useState<Record<string, any> | null>(null);
  const [editSeed, setEditSeed] = useState<WizardClientEditForm | null>(null);
  const [form, setForm] = useState<WizardClientEditForm>(() => seedWizardClientEditForm({ type: client.type }));
  const [editLoading, setEditLoading] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const startEditing = async () => {
    setEditError(null);
    setEditLoading(true);
    try {
      const detail = readWizardClientEditDetail(await api.get(`/clients/${client.id}`), client.id);
      const seed = seedWizardClientEditForm(detail);
      setEditDetail(detail);
      setEditSeed(seed);
      setForm(seed);
      setEditing(true);
    } catch (err) {
      setEditing(false);
      setEditError(toActionErrorMessage(err, "Müvekkil kaydı okunamadı; düzenleme açılamadı."));
    }
    setEditLoading(false);
  };

  const handleSave = async () => {
    if (!editDetail || !editSeed) return;
    // Yalnız değişen ve sunucunun yazdığı alanlar gider; maske kalıbı taşıyan değer gönderilmez.
    const { changes, maskedFields } = buildWizardClientEditPayload(form, editSeed);
    if (maskedFields.length > 0) {
      alert(wizardClientMaskedFieldsMessage(maskedFields));
      return;
    }
    if (Object.keys(changes).length === 0) {
      alert("Değişiklik yapılmadı; kaydedilecek bir şey yok.");
      return;
    }
    setSaving(true);
    try {
      await api.put(`/clients/${client.id}`, { ...changes, expectedVersion: editDetail.version });
      alert("Müvekkil bilgileri güncellendi");
      // FINAL-R01 B15-7: yalnız BAŞARILI kayıtta üst bileşene haber verilir (liste yeniden okunur).
      void onSaved?.();
      onClose();
    } catch (err: any) {
      alert(wizardClientEditErrorMessage(err));
    }
    setSaving(false);
  };
  const editAddress = editDetail ? clientResolvedAddress(editDetail as any).text : null;

  const isPerson = client.type === "PERSON" || client.type === "INDIVIDUAL";
  const typeLabels: Record<string, string> = { INDIVIDUAL: "Şahıs", PERSON: "Şahıs", COMPANY: "Kurum", PUBLIC: "Kamu" };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl w-full max-w-lg max-h-[85vh] overflow-auto shadow-2xl">
        <div className="flex justify-between items-center p-4 border-b sticky top-0 bg-white">
          <div className="flex items-center gap-2">
            <div className={`p-2 rounded-lg ${client.type === 'COMPANY' ? 'bg-blue-100' : client.type === 'PUBLIC' ? 'bg-purple-100' : 'bg-emerald-100'}`}>
              <svg className={`h-5 w-5 ${client.type === 'COMPANY' ? 'text-blue-600' : client.type === 'PUBLIC' ? 'text-purple-600' : 'text-emerald-600'}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                {client.type === 'COMPANY' || client.type === 'PUBLIC' ? (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
                ) : (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                )}
              </svg>
            </div>
            <div>
              <h3 className="font-semibold">
                {editing 
                  ? (isPerson 
                      ? `${form.firstName || ''} ${form.lastName || ''}`.trim() || client.name 
                      : form.companyName || client.name)
                  : (isPerson 
                      ? `${client.firstName || ''} ${client.lastName || ''}`.trim() || client.name || client.displayName
                      : client.companyName || client.name || client.displayName)}
              </h3>
              <p className="text-xs text-muted-foreground">{typeLabels[client.type] || client.type}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!editing && (
              <button onClick={() => void startEditing()} disabled={editLoading} className="px-3 py-1.5 text-xs font-medium bg-gradient-to-r from-amber-500 to-orange-500 text-white rounded-lg hover:from-amber-600 hover:to-orange-600 shadow-sm hover:shadow-md transition-all flex items-center gap-1.5 disabled:opacity-50">
                <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                Düzenle
              </button>
            )}
            <button onClick={onClose} className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"><X className="h-5 w-5" /></button>
          </div>
        </div>
        
        <div className="p-4 space-y-4">
          {editError && !editing && (
            <div role="alert" className="p-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">{editError}</div>
          )}
          {editing ? (
            <div className="space-y-3">
              {isPerson ? (
                <div className="grid grid-cols-2 gap-3">
                  <div><label className="block text-xs font-medium mb-1">Ad</label><input value={form.firstName || ""} onChange={e => setForm({...form, firstName: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                  <div><label className="block text-xs font-medium mb-1">Soyad</label><input value={form.lastName || ""} onChange={e => setForm({...form, lastName: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                  <div className="col-span-2"><label className="block text-xs font-medium mb-1">TC Kimlik No</label><input value={form.tckn || ""} onChange={e => setForm({...form, tckn: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm font-mono" /></div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div><label className="block text-xs font-medium mb-1">Kurum Adı</label><input value={form.companyName || ""} onChange={e => setForm({...form, companyName: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                  <div className="grid grid-cols-2 gap-3">
                    <div><label className="block text-xs font-medium mb-1">VKN</label><input value={form.vkn || ""} onChange={e => setForm({...form, vkn: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm font-mono" /></div>
                    <div><label className="block text-xs font-medium mb-1">Vergi Dairesi</label><input value={form.taxOffice || ""} onChange={e => setForm({...form, taxOffice: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div><label className="block text-xs font-medium mb-1">Telefon</label><input value={form.phone || ""} onChange={e => setForm({...form, phone: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
                <div><label className="block text-xs font-medium mb-1">E-posta</label><input value={form.email || ""} onChange={e => setForm({...form, email: e.target.value})} className="w-full border rounded px-2 py-1.5 text-sm" /></div>
              </div>
              {/* F08 R03 PR-9: PUT /clients/:id düz adres alanlarını yazmaz → burada salt okunur. */}
              <div className="text-sm">
                <span className="text-xs font-medium">Adres</span>
                <p className="mt-1">{editAddress || "Kayıtlı adres yok"}</p>
                <p className="mt-1 text-xs text-muted-foreground">Adres bu pencereden değiştirilemez; müvekkil kartındaki Adres bölümünü kullanın.</p>
              </div>
              
              {/* Vekalet Bilgileri - Düzenleme */}
              <div className="pt-3 border-t">
                <p className="text-xs font-semibold text-indigo-700 mb-2 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 bg-indigo-500 rounded-full"></span>
                  Vekalet Bilgileri
                </p>
                {/* F08 R03 PR-9: vekâletname kaydı müvekkil güncellemesiyle yazılmaz → girdi sunulmaz. */}
                <p className="text-xs text-muted-foreground">Yevmiye no, tarih, noter ve süre bilgileri bu pencereden değiştirilemez; müvekkil kartındaki vekâletname kaydını kullanın.</p>
                
                {/* Vekalet Yetkileri - Düzenleme */}
                <div className="mt-3">
                  <p className="text-xs font-medium text-muted-foreground mb-2">Vekalet Yetkileri</p>
                  <div className="flex flex-wrap gap-3">
                    <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={form.canCollect || false} onChange={e => setForm({...form, canCollect: e.target.checked})} className="rounded border-gray-300 text-green-600 focus:ring-green-500" /> Ahzu Kabza</label>
                    <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={form.canWaive || false} onChange={e => setForm({...form, canWaive: e.target.checked})} className="rounded border-gray-300 text-green-600 focus:ring-green-500" /> Feragat</label>
                    <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={form.canSettle || false} onChange={e => setForm({...form, canSettle: e.target.checked})} className="rounded border-gray-300 text-green-600 focus:ring-green-500" /> Sulh</label>
                    <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={form.canRelease || false} onChange={e => setForm({...form, canRelease: e.target.checked})} className="rounded border-gray-300 text-green-600 focus:ring-green-500" /> İbra</label>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3 text-sm">
                {isPerson && client.firstName && <div><span className="text-muted-foreground">Ad:</span> {client.firstName}</div>}
                {isPerson && client.lastName && <div><span className="text-muted-foreground">Soyad:</span> {client.lastName}</div>}
                {!isPerson && client.companyName && <div className="col-span-2"><span className="text-muted-foreground">Kurum:</span> {client.companyName}</div>}
                {clientIdentityNo(client) && <div><span className="text-muted-foreground">{partyIdentityFields(client).identityNo ? 'TCKN:' : 'VKN:'}</span> <span className="font-mono">{clientIdentityNo(client)}</span></div>}
                {client.taxOffice && <div><span className="text-muted-foreground">Vergi Dairesi:</span> {client.taxOffice}</div>}
                {client.phone && <div><span className="text-muted-foreground">Telefon:</span> {client.phone}</div>}
                {client.email && <div><span className="text-muted-foreground">E-posta:</span> {client.email}</div>}
                {client.city && <div><span className="text-muted-foreground">İl:</span> {client.city}</div>}
                {client.district && <div><span className="text-muted-foreground">İlçe:</span> {client.district}</div>}
              </div>
              {client.address && (
                <div className="text-sm pt-2 border-t">
                  <span className="text-muted-foreground">Adres:</span>
                  <p className="mt-1">{client.address}</p>
                </div>
              )}
              {/* Vekalet Bilgileri */}
              {(client.poaNumber || client.poaDate || client.notaryName) && (
                <div className="pt-2 border-t">
                  <p className="text-xs font-semibold text-indigo-700 mb-2 flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 bg-indigo-500 rounded-full"></span>
                    Vekalet Bilgileri
                  </p>
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    {client.poaNumber && <div><span className="text-muted-foreground">Yevmiye No:</span> {client.poaNumber}</div>}
                    {client.poaDate && <div><span className="text-muted-foreground">Tarih:</span> {new Date(client.poaDate).toLocaleDateString('tr-TR')}</div>}
                    {client.notaryName && <div><span className="text-muted-foreground">Noter:</span> {client.notaryName}</div>}
                    {client.notaryCity && <div><span className="text-muted-foreground">Noter İli:</span> {client.notaryCity}</div>}
                  </div>
                  
                  {/* Süreli Vekalet Uyarısı */}
                  {client.isLimitedPoa && (
                    <div className="mt-2 p-2 bg-amber-50 border border-amber-200 rounded-lg">
                      <div className="flex items-center gap-2">
                        <span className="text-amber-600">⏰</span>
                        <div className="text-xs">
                          <span className="font-medium text-amber-800">Süreli Vekalet</span>
                          {client.poaValidUntil && (
                            <span className="text-amber-700 ml-1">
                              - {new Date(client.poaValidUntil).toLocaleDateString('tr-TR')}&apos;e kadar geçerli
                            </span>
                          )}
                        </div>
                      </div>
                      {client.poaScopeType && client.poaScopeType !== 'GENEL' && (
                        <div className="mt-1 text-xs text-amber-600">
                          Kapsam: {client.poaScopeType === 'ICRA_TAKIP' ? 'İcra Takipleri' : client.poaScopeType === 'BU_DOSYA' ? 'Bu Dosya İçin' : 'Özel'}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              
              {/* Vekalet Yetkileri */}
              <div className="pt-2 border-t">
                <p className="text-xs font-medium text-muted-foreground mb-2">Vekalet Yetkileri</p>
                <div className="flex flex-wrap gap-2">
                  {client.canCollect && <span className="px-2 py-1 bg-green-100 text-green-700 text-xs rounded">Ahzu Kabza ✓</span>}
                  {client.canWaive && <span className="px-2 py-1 bg-green-100 text-green-700 text-xs rounded">Feragat ✓</span>}
                  {client.canSettle && <span className="px-2 py-1 bg-green-100 text-green-700 text-xs rounded">Sulh ✓</span>}
                  {client.canRelease && <span className="px-2 py-1 bg-green-100 text-green-700 text-xs rounded">İbra ✓</span>}
                  {!client.canCollect && !client.canWaive && !client.canSettle && !client.canRelease && (
                    <span className="text-xs text-muted-foreground">Yetki bilgisi yok</span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 p-4 border-t sticky bottom-0 bg-white">
          {editing ? (
            <>
              <button onClick={() => setEditing(false)} className="px-4 py-2 text-sm border rounded-lg hover:bg-gray-50">İptal</button>
              <button onClick={handleSave} disabled={saving} className="px-4 py-2 text-sm bg-primary text-white rounded-lg hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1">
                {saving ? <><Loader2 className="h-4 w-4 animate-spin" /> Kaydediliyor...</> : <><Check className="h-4 w-4" /> Kaydet</>}
              </button>
            </>
          ) : (
            <button onClick={onClose} className="px-4 py-2 text-sm border rounded-lg hover:bg-gray-50">Kapat</button>
          )}
        </div>
      </div>
    </div>
  );
}

// Yeni Müvekkil Modal - Sihirbazda hızlı müvekkil ekleme + Vekaletname Tarama
function NewClientModal({ onSave, onClose, saving }: { 
  onSave: (data: any) => void; 
  onClose: () => void; 
  saving: boolean;
}) {
  // OWN-12 ADIM C: ortak alan modeli (lib/client-form-fields.ts) — alan kumesi ve
  // varsayilanlar uc formda TEK kaynaktan gelir.
  const [form, setForm] = useState(emptyClientSharedFormFields());

  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<{ confidence: number; lawyerName?: string; lawyerBarNumber?: string } | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  const isPerson = form.type === "PERSON";

  // Vekaletname tarama
  const handlePoaScan = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setScanning(true);
    setScanResult(null);

    try {
      const formData = new FormData();
      formData.append("file", file);

      // FormData için doğrudan fetch kullan
      const token = localStorage.getItem("token");
      const fetchResponse = await fetch(`${resolveApiBaseUrl()}/api/ocr/scan-poa`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      });
      
      if (!fetchResponse.ok) {
        const errorData = await fetchResponse.json().catch(() => ({}));
        throw new Error(errorData.message || "Vekaletname taranamadı");
      }
      
      const response = await fetchResponse.json();

      const data = response.data?.data || response.data;
      
      // Form alanlarini doldur — OWN-12 ADIM C: birlestirme ORTAK modelde; semantik AYNI
      // (bos tarama degeri mevcut girisi SILMEZ, acik `false` yetki KORUNUR).
      setForm(prev => applyScannedClientFields(prev, data));

      setScanResult({
        confidence: data.confidence || 0,
        lawyerName: data.lawyerName,
        lawyerBarNumber: data.lawyerBarNumber,
      });

    } catch (err: any) {
      alert(err.message || "Vekaletname taranamadı");
    } finally {
      setScanning(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleSubmit = () => {
    if (isPerson) {
      if (!form.firstName || !form.lastName) { alert("Ad ve Soyad zorunludur"); return; }
      if (!form.tckn || form.tckn.length !== 11) { alert("TCKN 11 haneli olmalıdır"); return; }
    } else {
      if (!form.companyName) { alert("Kurum adı zorunludur"); return; }
      if (!form.vkn || form.vkn.length !== 10) { alert("VKN 10 haneli olmalıdır"); return; }
    }
    onSave(form);
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg w-full max-w-2xl max-h-[90vh] overflow-auto">
        <div className="flex justify-between items-center p-3 border-b sticky top-0 bg-white">
          <h3 className="font-semibold text-sm">Yeni Müvekkil Ekle</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-700"><X className="h-4 w-4" /></button>
        </div>
        
        <div className="p-3 space-y-3">
          {/* Vekaletname Tarama */}
          <div className="p-3 bg-blue-50 rounded-lg border border-blue-200">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2">
                <span className="text-blue-700 text-lg">📄</span>
                <div>
                  <p className="text-xs font-semibold text-blue-800">Vekaletname Tara (AI)</p>
                  <p className="text-xs text-blue-600">PDF veya görüntü yükleyin, bilgiler otomatik doldurulsun</p>
                </div>
              </div>
              <label className={`px-3 py-1.5 text-xs rounded cursor-pointer flex items-center gap-1 ${scanning ? 'bg-blue-200 text-blue-600' : 'bg-blue-600 text-white hover:bg-blue-700'}`}>
                {scanning ? <><Loader2 className="h-3 w-3 animate-spin" /> Taranıyor...</> : <><Plus className="h-3 w-3" /> Vekaletname Yükle</>}
                <input ref={fileInputRef} type="file" accept=".pdf,.jpg,.jpeg,.png,.tiff,.doc,.docx" onChange={handlePoaScan} className="hidden" disabled={scanning} />
              </label>
            </div>
            {scanResult && (
              <div className="mt-2 p-2 bg-white rounded border border-blue-200 text-xs">
                <div className="flex items-center gap-2">
                  <span className={`px-1.5 py-0.5 rounded ${scanResult.confidence >= 70 ? 'bg-green-100 text-green-700' : scanResult.confidence >= 40 ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700'}`}>
                    Güven: %{scanResult.confidence}
                  </span>
                  {scanResult.lawyerName && <span className="text-muted-foreground">Vekil: {scanResult.lawyerName}</span>}
                  {scanResult.lawyerBarNumber && <span className="text-muted-foreground">#{scanResult.lawyerBarNumber}</span>}
                </div>
                <p className="text-green-600 mt-1">✓ Bilgiler forma aktarıldı. Lütfen kontrol edin.</p>
              </div>
            )}
          </div>

          {/* Tür Seçimi */}
          <div className="flex gap-2">
            {[
              { value: "PERSON", label: "Şahıs" },
              { value: "COMPANY", label: "Kurum" },
              { value: "PUBLIC", label: "Kamu" },
            ].map(t => (
              <button key={t.value} type="button" onClick={() => setForm({...form, type: t.value as any})}
                className={`flex-1 px-2 py-1.5 rounded border text-xs ${form.type === t.value ? 'border-primary bg-primary/5 font-medium' : 'border-gray-200'}`}>
                {t.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3">
            {/* Sol Kolon: Müvekkil Bilgileri */}
            <div className="space-y-2">
              <p className="text-xs font-semibold text-gray-700 border-b pb-1">Müvekkil Bilgileri</p>
              
              {/* Şahıs Alanları */}
              {isPerson ? (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-medium mb-0.5">Ad <span className="text-red-500">*</span></label>
                      <input value={form.firstName} onChange={e => setForm({...form, firstName: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                    </div>
                    <div>
                      <label className="block text-xs font-medium mb-0.5">Soyad <span className="text-red-500">*</span></label>
                      <input value={form.lastName} onChange={e => setForm({...form, lastName: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-0.5">TCKN <span className="text-red-500">*</span></label>
                    <input value={form.tckn} onChange={e => setForm({...form, tckn: e.target.value.replace(/\D/g, "")})} maxLength={11} placeholder="11 haneli" className="w-full border rounded px-2 py-1 text-xs font-mono" />
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <label className="block text-xs font-medium mb-0.5">Kurum Adı <span className="text-red-500">*</span></label>
                    <input value={form.companyName} onChange={e => setForm({...form, companyName: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-medium mb-0.5">VKN <span className="text-red-500">*</span></label>
                      <input value={form.vkn} onChange={e => setForm({...form, vkn: e.target.value.replace(/\D/g, "")})} maxLength={10} placeholder="10 haneli" className="w-full border rounded px-2 py-1 text-xs font-mono" />
                    </div>
                    <div>
                      <label className="block text-xs font-medium mb-0.5">Vergi Dairesi</label>
                      <input value={form.taxOffice} onChange={e => setForm({...form, taxOffice: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                    </div>
                  </div>
                </>
              )}

              {/* İletişim */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium mb-0.5">Telefon</label>
                  <input value={form.phone} onChange={e => setForm({...form, phone: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-0.5">E-posta</label>
                  <input type="email" value={form.email} onChange={e => setForm({...form, email: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                </div>
              </div>

              {/* Adres */}
              <div>
                <label className="block text-xs font-medium mb-0.5">Adres</label>
                <textarea value={form.address} onChange={e => setForm({...form, address: e.target.value})} rows={2} className="w-full border rounded px-2 py-1 text-xs" />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium mb-0.5">İl</label>
                  <input value={form.city} onChange={e => setForm({...form, city: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-0.5">İlçe</label>
                  <input value={form.district} onChange={e => setForm({...form, district: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                </div>
              </div>
            </div>

            {/* Sağ Kolon: Vekaletname Bilgileri */}
            <div className="space-y-2">
              <p className="text-xs font-semibold text-gray-700 border-b pb-1">Vekaletname Bilgileri</p>
              
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium mb-0.5">Yevmiye No</label>
                  <input value={form.poaNumber} onChange={e => setForm({...form, poaNumber: e.target.value})} placeholder="12345" className="w-full border rounded px-2 py-1 text-xs" />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-0.5">Tarih</label>
                  <input type="date" value={form.poaDate} onChange={e => setForm({...form, poaDate: e.target.value})} className="w-full border rounded px-2 py-1 text-xs" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium mb-0.5">Noter Adı</label>
                  <input value={form.notaryName} onChange={e => setForm({...form, notaryName: e.target.value})} placeholder="1. Noter" className="w-full border rounded px-2 py-1 text-xs" />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-0.5">Noter İli</label>
                  <input value={form.notaryCity} onChange={e => setForm({...form, notaryCity: e.target.value})} placeholder="İstanbul" className="w-full border rounded px-2 py-1 text-xs" />
                </div>
              </div>

              {/* Yetkiler */}
              <div className="p-2 bg-amber-50 rounded border border-amber-200">
                <p className="text-xs font-medium text-amber-800 mb-1.5">Vekaletname Yetkileri</p>
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input type="checkbox" checked={form.canCollect} onChange={e => setForm({...form, canCollect: e.target.checked})} className="w-3.5 h-3.5 rounded" />
                    <span className="text-xs">Ahzu Kabza</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input type="checkbox" checked={form.canWaive} onChange={e => setForm({...form, canWaive: e.target.checked})} className="w-3.5 h-3.5 rounded" />
                    <span className="text-xs">Feragat</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input type="checkbox" checked={form.canSettle} onChange={e => setForm({...form, canSettle: e.target.checked})} className="w-3.5 h-3.5 rounded" />
                    <span className="text-xs">Sulh</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input type="checkbox" checked={form.canRelease} onChange={e => setForm({...form, canRelease: e.target.checked})} className="w-3.5 h-3.5 rounded" />
                    <span className="text-xs">İbra</span>
                  </label>
                </div>
              </div>
              
              <p className="text-xs text-muted-foreground p-2 bg-gray-50 rounded">
                💡 Vekaletname yüklerseniz bu alanlar otomatik doldurulur
              </p>
            </div>
          </div>
        </div>

        <div className="flex justify-between items-center p-3 border-t sticky bottom-0 bg-white">
          <p className="text-xs text-muted-foreground">Kayıt Ayarlar &gt; Müvekkiller'e de eklenir</p>
          <div className="flex gap-2">
            <button onClick={onClose} className="px-3 py-1.5 text-xs border rounded hover:bg-gray-50">İptal</button>
            <button onClick={handleSubmit} disabled={saving} className="px-3 py-1.5 text-xs bg-primary text-white rounded hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1">
              {saving ? <><Loader2 className="h-3 w-3 animate-spin" /> Kaydediliyor...</> : <><Check className="h-3 w-3" /> Kaydet ve Ekle</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}


// Müvekkil Rehberi Paneli - DebtorStep gibi sol panel
function CreditorDirectoryPanel({
  existingClients, selectedClients, onAddClient, onEditClient, onSaved
}: {
  existingClients: any[]; selectedClients: any[];
  onAddClient: (client: any) => void; onEditClient?: (client: any) => void;
  onSaved?: () => void | Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("ALL");
  const [viewingClient, setViewingClient] = useState<any>(null);
  
  const filtered = existingClients.filter(c => {
    const matchesSearch = c.name?.toLowerCase().includes(search.toLowerCase()) || 
                          c.displayName?.toLowerCase().includes(search.toLowerCase()) ||
                          c.identityNo?.includes(search) ||
                          c.tckn?.includes(search) ||
                          c.vkn?.includes(search) ||
                          c.phone?.includes(search);
    const matchesType = typeFilter === "ALL" || c.type === typeFilter;
    const notSelected = !selectedClients.find(sc => sc.id === c.id);
    return matchesSearch && matchesType && notSelected;
  });

  const typeLabels: Record<string, string> = { INDIVIDUAL: "Şahıs", PERSON: "Şahıs", COMPANY: "Kurum", PUBLIC: "Kamu" };

  return (
    <div className="space-y-2">
      {/* Arama ve Filtre */}
      <div className="flex gap-2 mb-2">
        <div className="relative flex-1">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Ad, TCKN, VKN veya telefon..."
            className="w-full pl-8 pr-3 py-1.5 text-sm border rounded-lg focus:outline-none focus:border-primary"
          />
        </div>
      </div>

      {/* Tip Filtreleri */}
      <div className="flex gap-1 mb-2">
        {[
          { value: "ALL", label: "Tümü", icon: null },
          { value: "PERSON", label: "Şahıs", icon: Users },
          { value: "INDIVIDUAL", label: "Şahıs", icon: Users },
          { value: "COMPANY", label: "Kurum", icon: Building2 },
          { value: "PUBLIC", label: "Kamu", icon: Landmark },
        ].filter((opt, idx, arr) => {
          // PERSON ve INDIVIDUAL aynı, sadece birini göster
          if (opt.value === "INDIVIDUAL") return false;
          return true;
        }).map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => setTypeFilter(opt.value)}
            className={`px-2 py-1 text-xs rounded-full flex items-center gap-1 ${
              typeFilter === opt.value
                ? "bg-primary text-white"
                : "bg-gray-100 hover:bg-gray-200"
            }`}
          >
            {opt.icon && <opt.icon className="h-3 w-3" />}
            {opt.label}
          </button>
        ))}
      </div>

      {/* Müvekkil Listesi */}
      <div className="max-h-[280px] overflow-y-auto space-y-1.5">
        {filtered.length === 0 ? (
          <div className="text-center py-6 text-muted-foreground text-sm">
            {search ? "Sonuç bulunamadı" : "Müvekkil bulunamadı"}
          </div>
        ) : (
          filtered.slice(0, 10).map((client) => {
            const isCompany = client.type === 'COMPANY';
            const isPublic = client.type === 'PUBLIC';
            return (
              <div
                key={client.id}
                className="p-2 border rounded-lg hover:border-primary hover:bg-primary/5 transition-colors"
              >
                <div className="flex items-center justify-between">
                  <div className="flex-1 cursor-pointer" onClick={() => onAddClient(client)}>
                    <div className="flex items-center gap-2">
                      {isCompany ? (
                        <Building2 className="h-3.5 w-3.5 text-blue-500" />
                      ) : isPublic ? (
                        <Landmark className="h-3.5 w-3.5 text-purple-500" />
                      ) : (
                        <Users className="h-3.5 w-3.5 text-emerald-500" />
                      )}
                      <span className="font-medium text-sm">{client.displayName || client.name}</span>
                    </div>
                    <div className="text-xs text-muted-foreground mt-0.5 flex flex-wrap gap-2">
                      {clientIdentityNo(client) && (
                        <span className="font-mono">{clientIdentityNo(client)}</span>
                      )}
                      {client.phone && (
                        <span className="flex items-center gap-0.5">
                          <Phone className="h-3 w-3" />{client.phone}
                        </span>
                      )}
                      {client.email && (
                        <span className="flex items-center gap-0.5">
                          <Mail className="h-3 w-3" />{client.email}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setViewingClient(client); }}
                      className="p-1 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded"
                      title="Düzenle"
                    >
                      <Edit2 className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onAddClient(client)}
                      className="text-xs px-2 py-1 bg-primary/10 text-primary rounded hover:bg-primary hover:text-white flex items-center gap-0.5 font-medium"
                    >
                      + Ekle
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
        {filtered.length > 10 && (
          <p className="text-xs text-center text-muted-foreground py-1">
            +{filtered.length - 10} daha... (arama yapın)
          </p>
        )}
      </div>

      {/* Müvekkil Detay Modal */}
      {viewingClient && (
        <ClientDetailModal client={viewingClient} onClose={() => setViewingClient(null)} onSaved={onSaved} />
      )}
    </div>
  );
}

// Seçili Müvekkil Kartı - DebtorStep'teki SelectedDebtorCard gibi
function SelectedCreditorCard({ creditor, onRemove, onSaved }: { creditor: any; onRemove: () => void; onSaved?: () => void | Promise<void> }) {
  const [viewingClient, setViewingClient] = useState(false);
  const isCompany = creditor.type === 'COMPANY';
  const isPublic = creditor.type === 'PUBLIC';

  return (
    <>
      <div className="p-2.5 border rounded-lg bg-gradient-to-r from-emerald-50/50 to-teal-50/50 border-emerald-200">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 flex-1">
            <div className={`p-1.5 rounded-lg ${isCompany ? 'bg-blue-100' : isPublic ? 'bg-purple-100' : 'bg-emerald-100'}`}>
              {isCompany ? (
                <Building2 className="h-4 w-4 text-blue-600" />
              ) : isPublic ? (
                <Landmark className="h-4 w-4 text-purple-600" />
              ) : (
                <Users className="h-4 w-4 text-emerald-600" />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-medium text-sm truncate">{creditor.displayName || creditor.name}</span>
                <span className={`px-1.5 py-0.5 rounded text-xs ${
                  isCompany ? 'bg-blue-100 text-blue-700' : 
                  isPublic ? 'bg-purple-100 text-purple-700' : 
                  'bg-emerald-100 text-emerald-700'
                }`}>
                  {isCompany ? 'Kurum' : isPublic ? 'Kamu' : 'Şahıs'}
                </span>
              </div>
              <div className="text-xs text-muted-foreground flex flex-wrap gap-2 mt-0.5">
                {clientIdentityNo(creditor) && (
                  <span className="font-mono">{clientIdentityNo(creditor)}</span>
                )}
                {creditor.phone && <span>{creditor.phone}</span>}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setViewingClient(true)}
              className="p-1.5 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
              title="Düzenle"
            >
              <Edit2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onRemove}
              className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
              title="Kaldır"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Müvekkil Detay Modal */}
      {viewingClient && (
        <ClientDetailModal client={creditor} onClose={() => setViewingClient(false)} onSaved={onSaved} />
      )}
    </>
  );
}

// Seçili Müvekkiller Listesi - İsme tıklanınca detay modalı açılır (geriye uyumluluk için)
function SelectedCreditorsList({ creditors, onRemove }: { creditors: Party[]; onRemove: (index: number) => void }) {
  const [viewingClient, setViewingClient] = useState<any>(null);

  return (
    <>
      <div className="space-y-2 max-h-64 overflow-y-auto">
        {creditors.map((creditor, index) => {
          const isCompany = creditor.type === 'COMPANY';
          const isPublic = (creditor.type as string) === 'PUBLIC';
          return (
            <div key={index} className="p-2 rounded-lg border border-gray-200 text-xs">
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => setViewingClient(creditor)} className="font-medium hover:text-primary hover:underline text-left">
                    {creditor.name}
                  </button>
                  <span className={`px-1.5 py-0.5 rounded text-xs ${isCompany ? 'bg-blue-100 text-blue-700' : isPublic ? 'bg-purple-100 text-purple-700' : 'bg-gray-100 text-gray-700'}`}>
                    {isCompany ? 'Kurum' : isPublic ? 'Kamu' : 'Şahıs'}
                  </span>
                </div>
                <button type="button" onClick={() => onRemove(index)} className="text-red-500 hover:text-red-700">✕</button>
              </div>
              {creditor.identityNo && <p className="text-muted-foreground">{isCompany || isPublic ? 'VKN' : 'TCKN'}: {creditor.identityNo}</p>}
            </div>
          );
        })}
      </div>

      {/* Müvekkil Detay Modal */}
      {viewingClient && (
        <ClientDetailModal client={viewingClient} onClose={() => setViewingClient(null)} />
      )}
    </>
  );
}


// WSMR-A4l · ERISILEMEZ OLU BILESEN KALDIRILDI — UNSUPPORTED_SYNTHETIC_UI_REMOVED
//
// `DuesStep` bileseni bu dosyada bildirilmis ama HICBIR yerden tuketilmiyordu.
// Kaldirma oncesi dort kanit ayri ayri uretildi (PR govdesinde kayitli):
//   1. render consumer YOK  — `<DuesStep` tum agacta 0 eslesme
//   2. dynamic import/glob YOK — import()/import.meta.glob/require.context 0
//   3. route erisimi YOK — sembol export EDILMIYOR, route default export
//      (`NewCasePage`) onu referans etmiyor
//   4. production bundle consumer YOK — DuesStep-e OZGU dort string
//      (`Cek Tazminati (%10)`, `MALFORMED_PREVIEW_RESPONSE`, `Bu takip turu
//      icin masraf bulunamadi.`, `takip-preview-error`) `.next` ciktisinda
//      0 dosyada geciyor
//
// Icinde tasidiklari ve birlikte giden riskler: `/rule-engine/interest`
// hatasinda faizi YEREL formulle ureten fallback (WSMR-A4f`de fail-closed
// yapilmisti) ve %10 sabit cek tazminati orani.
//
// crossReference — PR-2A1 (WSMR-A1): `generateTakipTalebiPreview` imzasi bu
// bilesenin icindeydi ve A1 tarafindan remediye edilmisti. O imza burada
// YENIDEN FIXED SAYILMAZ; A1`in terminal raporundaki kaydi gecerlidir. Bu
// kaldirma yalnizca erisilemez tasiyicinin kendisini kapsar.
